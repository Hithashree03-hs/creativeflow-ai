import { randomUUID } from "node:crypto";
import {
  env,
  normalizeCloudflareAccountId,
  normalizeCloudflareApiToken,
} from "../config/env.js";
import { HttpError, scrubErrorMessageForClient } from "../middleware/errorHandler.js";
import type {
  AnswerSubmissionInput,
  NormalizedActivity,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
  NormalizedOperation,
} from "../types/agent.js";
import {
  logSafeAgentError,
  mapSdkError,
  sanitizeErrorMessage,
  type CreateTurnParams,
  type FalAgentService,
} from "./falAgent.js";

export const CLOUDFLARE_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
export const CLOUDFLARE_MAX_PROMPT_LENGTH = 2048;
export const CLOUDFLARE_DEFAULT_STEPS = 4;
export const CLOUDFLARE_MAX_STEPS = 8;
export const CLOUDFLARE_MAX_GENERATED_BYTES = 25 * 1024 * 1024;
export const CLOUDFLARE_MAX_STORED_ASSETS = 100;

export type SupportedImageMimeType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

export interface CloudflareGeneratedAsset {
  conversationId: string;
  artifactId: string;
  fileIndex: number;
  mimeType: SupportedImageMimeType;
  buffer: Buffer;
  createdAt: number;
}

export interface CloudflareImageServiceOptions {
  accountId?: string;
  apiToken?: string;
  credentialProvider?: () => { accountId?: string; apiToken?: string };
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  steps?: number;
  maxEntries?: number;
  ttlMs?: number;
}

const DEFAULT_CLOUDFLARE_MAX_ENTRIES = 200;
const DEFAULT_CLOUDFLARE_TTL_MS = 60 * 60 * 1000;

export interface CloudflareImageService extends FalAgentService {
  isConfigured(): boolean;
  hasResponse(responseId: string): boolean;
  resolveGeneratedAsset(
    conversationId: string,
    artifactId: string,
    fileIndex?: number,
  ): CloudflareGeneratedAsset | undefined;
  abortConversationRuns(conversationId: string): void;
}

interface CloudflareConversationState {
  id: string;
  title: string;
  createdAt: number;
}

interface CloudflareArtifactEntry {
  artifact: NormalizedArtifact;
  conversationId: string;
  storedAt: number;
}

interface CloudflareRunState {
  responseId: string;
  conversationId: string;
  cfConversationId: string;
  prompt: string;
  snapshot: NormalizedAgentSnapshot;
  cancelled: boolean;
  finishedAt?: number;
  fetchAbortController: AbortController;
  listeners: Set<() => void>;
}

interface CloudflareApiEnvelope {
  success?: boolean;
  errors?: Array<{ code?: number | string; message?: string }>;
  messages?: Array<{ code?: number | string; message?: string }>;
  result?: {
    image?: unknown;
  } | null;
}

export function buildCloudflareRunUrl(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${CLOUDFLARE_IMAGE_MODEL}`;
}

export function buildCloudflareModelsSearchUrl(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/models/search?search=flux-1-schnell`;
}

export function detectImageMimeType(buf: Buffer): SupportedImageMimeType | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString("ascii") === "GIF87a" ||
      buf.subarray(0, 6).toString("ascii") === "GIF89a")
  ) {
    return "image/gif";
  }
  return null;
}

export function decodeCloudflareImageBase64(rawImage: string): {
  buffer: Buffer;
  mimeType: SupportedImageMimeType;
} {
  let payload = rawImage.trim();
  const dataUriMatch = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(payload);
  if (dataUriMatch) {
    payload = dataUriMatch[1].trim();
  }

  payload = payload.replace(/\s+/g, "");
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    throw new HttpError(
      502,
      "CLOUDFLARE_INVALID_IMAGE_PAYLOAD",
      "Cloudflare Workers AI returned an invalid base64 image payload.",
    );
  }

  const maxBase64Chars = Math.ceil((CLOUDFLARE_MAX_GENERATED_BYTES * 4) / 3) + 4;
  if (payload.length > maxBase64Chars) {
    throw new HttpError(
      502,
      "CLOUDFLARE_IMAGE_TOO_LARGE",
      "Cloudflare Workers AI image exceeded the maximum allowed response size.",
    );
  }

  const buffer = Buffer.from(payload, "base64");
  if (buffer.byteLength === 0 || buffer.byteLength > CLOUDFLARE_MAX_GENERATED_BYTES) {
    throw new HttpError(
      502,
      "CLOUDFLARE_INVALID_IMAGE_PAYLOAD",
      "Cloudflare Workers AI returned an empty or oversized image payload.",
    );
  }

  const mimeType = detectImageMimeType(buffer);
  if (!mimeType) {
    throw new HttpError(
      502,
      "CLOUDFLARE_INVALID_IMAGE_PAYLOAD",
      "Cloudflare Workers AI returned image bytes with an unrecognized format.",
    );
  }

  return { buffer, mimeType };
}

function redactSecretValues(text: string, accountId?: string, apiToken?: string): string {
  let safe = sanitizeErrorMessage(text);
  if (apiToken) {
    safe = safe.replaceAll(apiToken, "[REDACTED]");
  }
  if (accountId) {
    safe = safe.replaceAll(accountId, "[REDACTED]");
  }
  return safe;
}

function extractCloudflareApiErrorDetail(
  body: CloudflareApiEnvelope | null,
  accountId?: string,
  apiToken?: string,
): string {
  if (!body || !Array.isArray(body.errors) || body.errors.length === 0) {
    return "";
  }
  const first = body.errors[0];
  if (!first || typeof first.message !== "string") {
    return "";
  }
  return redactSecretValues(first.message.trim(), accountId, apiToken);
}

function mapCloudflareHttpError(
  status: number,
  body: CloudflareApiEnvelope | null,
  accountId?: string,
  apiToken?: string,
): HttpError {
  const detail = extractCloudflareApiErrorDetail(body, accountId, apiToken);
  const suffix = detail ? ` (${detail})` : "";

  if (status === 401) {
    return new HttpError(
      401,
      "CLOUDFLARE_AUTH_INVALID",
      `Cloudflare Workers AI rejected CLOUDFLARE_API_TOKEN (HTTP 401)${suffix}. Verify CLOUDFLARE_API_TOKEN in backend/.env.`,
    );
  }

  if (status === 403) {
    return new HttpError(
      403,
      "CLOUDFLARE_FORBIDDEN",
      `Cloudflare Workers AI denied access (HTTP 403)${suffix}. Ensure CLOUDFLARE_API_TOKEN has Workers AI Read and Edit permissions.`,
    );
  }

  if (status === 404) {
    return new HttpError(
      404,
      "CLOUDFLARE_ENDPOINT_NOT_FOUND",
      `Cloudflare Workers AI account or model endpoint was not found (HTTP 404)${suffix}. Verify CLOUDFLARE_ACCOUNT_ID in backend/.env.`,
    );
  }

  if (status === 429) {
    return new HttpError(
      429,
      "CLOUDFLARE_RATE_LIMITED",
      `Cloudflare Workers AI rate limit or daily free allowance (10,000 neurons/day) reached (HTTP 429)${suffix}. Please wait before retrying to avoid unnecessary usage.`,
    );
  }

  if (status === 400 || status === 422) {
    return new HttpError(
      400,
      "CLOUDFLARE_BAD_REQUEST",
      `Cloudflare Workers AI rejected the image generation request (HTTP ${status})${suffix}.`,
    );
  }

  return new HttpError(
    502,
    "CLOUDFLARE_UPSTREAM_ERROR",
    `Cloudflare Workers AI returned an upstream error (HTTP ${status})${suffix}.`,
  );
}

function mapCloudflareThrownError(
  err: unknown,
  timeoutTriggered: boolean,
  timeoutMs: number,
  accountId?: string,
  apiToken?: string,
): HttpError {
  if (err instanceof HttpError) {
    return new HttpError(
      err.statusCode,
      err.code,
      redactSecretValues(err.message, accountId, apiToken),
    );
  }

  if (timeoutTriggered) {
    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
    return new HttpError(
      504,
      "CLOUDFLARE_TIMEOUT",
      `Cloudflare Workers AI image generation timed out after ${seconds}s.`,
    );
  }

  if (err instanceof Error && err.name === "AbortError") {
    return new HttpError(499, "CLIENT_ABORTED", "Image generation request was cancelled.");
  }

  const rawMsg = err instanceof Error ? err.message : "Cloudflare Workers AI request failed.";
  const safeMsg = redactSecretValues(rawMsg, accountId, apiToken);
  const lower = safeMsg.toLowerCase();
  if (
    lower.includes("fetch failed") ||
    lower.includes("enotfound") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("network")
  ) {
    return new HttpError(
      502,
      "CLOUDFLARE_NETWORK_ERROR",
      `Unable to reach Cloudflare Workers AI REST API (${safeMsg}). Check outbound internet connectivity.`,
    );
  }

  return new HttpError(502, "CLOUDFLARE_REQUEST_ERROR", safeMsg);
}

/**
 * Cloudflare Workers AI image-generation provider implementing FalAgentService
 * for @cf/black-forest-labs/flux-1-schnell via the REST API.
 * Strictly read-only credentials from backend env, single-attempt (no automatic retries),
 * and image-only (video remains on fal Agent SDK).
 */
export function createCloudflareImageService(
  options: CloudflareImageServiceOptions = {},
): CloudflareImageService {
  const hasExplicitCreds = "accountId" in options || "apiToken" in options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1000, options.timeoutMs ?? env.cloudflareRequestTimeoutMs);
  const steps = Math.min(
    CLOUDFLARE_MAX_STEPS,
    Math.max(1, Math.trunc(options.steps ?? CLOUDFLARE_DEFAULT_STEPS)),
  );

  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_CLOUDFLARE_MAX_ENTRIES);
  const maxStoredAssets = Math.max(1, Math.min(CLOUDFLARE_MAX_STORED_ASSETS, maxEntries));
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_CLOUDFLARE_TTL_MS);

  const conversations = new Map<string, CloudflareConversationState>();
  const runs = new Map<string, CloudflareRunState>();
  const artifacts = new Map<string, CloudflareArtifactEntry>();
  const generatedAssets = new Map<string, CloudflareGeneratedAsset>();

  function isTerminalRun(run: CloudflareRunState): boolean {
    return run.cancelled || run.snapshot.terminal;
  }

  function pruneCaches(now = Date.now()): void {
    // 1. Evict terminal/cancelled runs past TTL or exceeding maxEntries; never evict active runs.
    for (const [responseId, run] of runs.entries()) {
      if (!isTerminalRun(run)) continue;
      const finishedAt = run.finishedAt ?? now;
      if (now - finishedAt >= ttlMs) {
        runs.delete(responseId);
      }
    }
    while (runs.size > maxEntries) {
      let oldestId: string | undefined;
      let oldestFinishedAt = Number.POSITIVE_INFINITY;
      for (const [responseId, run] of runs.entries()) {
        if (!isTerminalRun(run)) continue;
        const finishedAt = run.finishedAt ?? now;
        if (finishedAt < oldestFinishedAt) {
          oldestFinishedAt = finishedAt;
          oldestId = responseId;
        }
      }
      if (!oldestId) break;
      runs.delete(oldestId);
    }

    const activeCfConversationIds = new Set<string>();
    const protectedArtifactIds = new Set<string>();
    for (const run of runs.values()) {
      if (isTerminalRun(run)) continue;
      activeCfConversationIds.add(run.cfConversationId);
      for (const id of run.snapshot.finalArtifactIds) protectedArtifactIds.add(id);
      for (const art of run.snapshot.artifacts) protectedArtifactIds.add(art.id);
    }

    // 2. Evict unreferenced conversations past TTL or exceeding maxEntries.
    for (const [cfConvId, conv] of conversations.entries()) {
      if (activeCfConversationIds.has(cfConvId)) continue;
      if (now - conv.createdAt >= ttlMs) {
        conversations.delete(cfConvId);
      }
    }
    while (conversations.size > maxEntries) {
      let oldestConvId: string | undefined;
      let oldestCreatedAt = Number.POSITIVE_INFINITY;
      for (const [cfConvId, conv] of conversations.entries()) {
        if (activeCfConversationIds.has(cfConvId)) continue;
        if (conv.createdAt < oldestCreatedAt) {
          oldestCreatedAt = conv.createdAt;
          oldestConvId = cfConvId;
        }
      }
      if (!oldestConvId) break;
      conversations.delete(oldestConvId);
    }

    // 3. Evict generatedAssets past TTL or exceeding maxStoredAssets.
    for (const [key, asset] of generatedAssets.entries()) {
      if (protectedArtifactIds.has(asset.artifactId)) continue;
      if (now - asset.createdAt >= ttlMs) {
        generatedAssets.delete(key);
      }
    }
    while (generatedAssets.size > maxStoredAssets) {
      let oldestKey: string | undefined;
      for (const [key, asset] of generatedAssets.entries()) {
        if (protectedArtifactIds.has(asset.artifactId)) continue;
        oldestKey = key;
        break;
      }
      if (!oldestKey) break;
      generatedAssets.delete(oldestKey);
    }

    for (const asset of generatedAssets.values()) {
      protectedArtifactIds.add(asset.artifactId);
    }

    // 4. Evict unreferenced artifacts past TTL or exceeding maxEntries.
    for (const [artifactId, entry] of artifacts.entries()) {
      if (protectedArtifactIds.has(artifactId)) continue;
      if (now - entry.storedAt >= ttlMs) {
        artifacts.delete(artifactId);
      }
    }
    while (artifacts.size > maxEntries) {
      let oldestArtifactId: string | undefined;
      let oldestStoredAt = Number.POSITIVE_INFINITY;
      for (const [artifactId, entry] of artifacts.entries()) {
        if (protectedArtifactIds.has(artifactId)) continue;
        if (entry.storedAt < oldestStoredAt) {
          oldestStoredAt = entry.storedAt;
          oldestArtifactId = artifactId;
        }
      }
      if (!oldestArtifactId) break;
      artifacts.delete(oldestArtifactId);
    }
  }

  function getCredentials(): { accountId?: string; apiToken?: string } {
    if (options.credentialProvider) {
      const creds = options.credentialProvider();
      return {
        accountId: normalizeCloudflareAccountId(creds.accountId),
        apiToken: normalizeCloudflareApiToken(creds.apiToken),
      };
    }
    if (hasExplicitCreds) {
      return {
        accountId: normalizeCloudflareAccountId(options.accountId),
        apiToken: normalizeCloudflareApiToken(options.apiToken),
      };
    }
    return {
      accountId: env.cloudflareAccountId,
      apiToken: env.cloudflareApiToken,
    };
  }

  function requireCredentials(): { accountId: string; apiToken: string } {
    const { accountId, apiToken } = getCredentials();
    if (!accountId || !apiToken) {
      throw new HttpError(
        503,
        "CLOUDFLARE_CONFIG_MISSING",
        "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be configured in backend/.env to generate images with Cloudflare Workers AI.",
      );
    }
    return { accountId, apiToken };
  }

  function makeAssetKey(conversationId: string, artifactId: string, fileIndex: number): string {
    return `${conversationId}:${artifactId}:${fileIndex}`;
  }

  function storeGeneratedAsset(asset: CloudflareGeneratedAsset): void {
    const key = makeAssetKey(asset.conversationId, asset.artifactId, asset.fileIndex);
    generatedAssets.set(key, asset);
    pruneCaches(asset.createdAt);
  }

  function notifyListeners(run: CloudflareRunState): void {
    for (const listener of run.listeners) {
      listener();
    }
  }

  function updateSnapshot(
    run: CloudflareRunState,
    patch: Partial<NormalizedAgentSnapshot>,
  ): void {
    run.snapshot = {
      ...run.snapshot,
      ...patch,
      provider: "cloudflare",
      isDemo: false,
      sequenceNumber: run.snapshot.sequenceNumber + 1,
    };
    if (run.snapshot.terminal && run.finishedAt === undefined) {
      run.finishedAt = Date.now();
      pruneCaches(run.finishedAt);
    }
    notifyListeners(run);
  }

  async function executeCloudflareGeneration(run: CloudflareRunState): Promise<void> {
    // Allow SSE stream consumer to attach and receive the initial queued snapshot first.
    await Promise.resolve();
    if (run.cancelled) return;

    const opId = run.snapshot.operations[0]?.id ?? `cf_op_${randomUUID()}`;
    const activityId = `cf_act_${randomUUID()}`;
    const startedAt = Date.now();
    let accountId: string | undefined;
    let apiToken: string | undefined;

    const runningOp: NormalizedOperation = {
      id: opId,
      kind: "cloudflare.image_generation",
      name: CLOUDFLARE_IMAGE_MODEL,
      status: "in_progress",
      artifactIds: [],
      error: null,
      progress: {
        completed: 1,
        total: 2,
        message: "Generating image on Cloudflare Workers AI",
      },
    };

    const runningActivity: NormalizedActivity = {
      id: activityId,
      kind: "tool",
      label: `Cloudflare Workers AI · ${CLOUDFLARE_IMAGE_MODEL}`,
      status: "running",
    };

    updateSnapshot(run, {
      status: "in_progress",
      phase: "running",
      outputText: `Generating image with Cloudflare Workers AI (${CLOUDFLARE_IMAGE_MODEL})...`,
      operations: [runningOp],
      activities: [runningActivity],
      stopped: false,
      terminal: false,
    });

    let timeoutTriggered = false;
    const timeoutHandle = setTimeout(() => {
      timeoutTriggered = true;
      run.fetchAbortController.abort();
    }, timeoutMs);

    try {
      const creds = requireCredentials();
      accountId = creds.accountId;
      apiToken = creds.apiToken;

      // Single-attempt request: never auto-retry to protect daily free neuron allowance.
      const upstream = await fetchImpl(buildCloudflareRunUrl(accountId), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          prompt: run.prompt,
          steps,
        }),
        signal: run.fetchAbortController.signal,
      });

      if (run.cancelled) return;

      const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
      let decoded: { buffer: Buffer; mimeType: SupportedImageMimeType };

      if (upstream.ok && contentType.startsWith("image/")) {
        const rawBytes = Buffer.from(await upstream.arrayBuffer());
        if (rawBytes.byteLength === 0 || rawBytes.byteLength > CLOUDFLARE_MAX_GENERATED_BYTES) {
          throw new HttpError(
            502,
            "CLOUDFLARE_INVALID_IMAGE_PAYLOAD",
            "Cloudflare Workers AI returned an empty or oversized image response.",
          );
        }
        const detected = detectImageMimeType(rawBytes);
        if (!detected) {
          throw new HttpError(
            502,
            "CLOUDFLARE_INVALID_IMAGE_PAYLOAD",
            "Cloudflare Workers AI returned image bytes with an unrecognized format.",
          );
        }
        decoded = { buffer: rawBytes, mimeType: detected };
      } else {
        let envelope: CloudflareApiEnvelope | null = null;
        try {
          envelope = (await upstream.json()) as CloudflareApiEnvelope;
        } catch {
          envelope = null;
        }

        if (!upstream.ok) {
          throw mapCloudflareHttpError(upstream.status, envelope, accountId, apiToken);
        }

        if (!envelope || envelope.success === false) {
          const detail = extractCloudflareApiErrorDetail(envelope, accountId, apiToken);
          throw new HttpError(
            502,
            "CLOUDFLARE_API_ERROR",
            detail
              ? `Cloudflare Workers AI generation failed: ${detail}.`
              : "Cloudflare Workers AI returned an unsuccessful response.",
          );
        }

        const rawImage = envelope.result?.image;
        if (typeof rawImage !== "string" || rawImage.trim().length === 0) {
          throw new HttpError(
            502,
            "CLOUDFLARE_MISSING_IMAGE",
            "Cloudflare Workers AI response did not include generated image data.",
          );
        }

        decoded = decodeCloudflareImageBase64(rawImage);
      }

      if (run.cancelled) return;

      const artifactId = `cf_art_${randomUUID()}`;
      const artifactUrl = `/api/media/assets/${run.conversationId}/${artifactId}/0`;

      storeGeneratedAsset({
        conversationId: run.conversationId,
        artifactId,
        fileIndex: 0,
        mimeType: decoded.mimeType,
        buffer: decoded.buffer,
        createdAt: Date.now(),
      });

      const artifact: NormalizedArtifact = {
        id: artifactId,
        kind: "media",
        mediaType: "image",
        producedBy: CLOUDFLARE_IMAGE_MODEL,
        isDemoSample: false,
        files: [
          {
            role: "primary",
            url: artifactUrl,
            mimeType: decoded.mimeType,
            urlExpiresAt: null,
          },
        ],
      };
      artifacts.set(artifactId, {
        artifact,
        conversationId: run.conversationId,
        storedAt: Date.now(),
      });
      pruneCaches();

      const durationMs = Math.max(1, Date.now() - startedAt);
      updateSnapshot(run, {
        status: "completed",
        phase: "finished",
        outputText: `Generated image using Cloudflare Workers AI (${CLOUDFLARE_IMAGE_MODEL}).`,
        operations: [
          {
            ...runningOp,
            status: "completed",
            artifactIds: [artifactId],
            progress: {
              completed: 2,
              total: 2,
              message: "Image ready",
            },
          },
        ],
        activities: [
          {
            ...runningActivity,
            status: "completed",
            durationMs,
          },
        ],
        artifacts: [artifact],
        finalArtifactIds: [artifactId],
        error: null,
        stopped: true,
        terminal: true,
      });
    } catch (err) {
      if (run.cancelled) return;

      const mappedHttpErr = mapCloudflareThrownError(
        err,
        timeoutTriggered,
        timeoutMs,
        accountId,
        apiToken,
      );
      const mapped = mapSdkError(mappedHttpErr);
      const safeClientMessage = scrubErrorMessageForClient(mapped.message);
      logSafeAgentError("Cloudflare Workers AI image generation", mapped);

      const durationMs = Math.max(1, Date.now() - startedAt);
      updateSnapshot(run, {
        status: "failed",
        phase: "finished",
        outputText: "",
        operations: [
          {
            ...runningOp,
            status: "failed",
            error: { code: mapped.code, message: safeClientMessage },
            progress: {
              completed: 1,
              total: 2,
              message: "Failed",
            },
          },
        ],
        activities: [
          {
            ...runningActivity,
            status: "completed",
            durationMs,
          },
        ],
        error: { code: mapped.code, message: safeClientMessage },
        stopped: true,
        terminal: true,
      });
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  return {
    isConfigured(): boolean {
      const { accountId, apiToken } = getCredentials();
      return Boolean(accountId && apiToken);
    },

    hasResponse(responseId: string): boolean {
      return runs.has(responseId);
    },

    resolveGeneratedAsset(
      conversationId: string,
      artifactId: string,
      fileIndex = 0,
    ): CloudflareGeneratedAsset | undefined {
      return generatedAssets.get(makeAssetKey(conversationId, artifactId, fileIndex));
    },

    abortConversationRuns(conversationId: string): void {
      for (const [responseId, run] of runs.entries()) {
        if (run.conversationId !== conversationId) continue;
        run.cancelled = true;
        run.finishedAt = run.finishedAt ?? Date.now();
        run.fetchAbortController.abort();
        notifyListeners(run);
        runs.delete(responseId);
      }

      for (const [key, asset] of generatedAssets.entries()) {
        if (asset.conversationId === conversationId) {
          generatedAssets.delete(key);
          artifacts.delete(asset.artifactId);
        }
      }
      for (const [artifactId, entry] of artifacts.entries()) {
        if (entry.conversationId === conversationId) {
          artifacts.delete(artifactId);
        }
      }
    },

    async verifyAuth(signal?: AbortSignal): Promise<{ authenticated: true }> {
      const { accountId, apiToken } = requireCredentials();
      const controller = new AbortController();
      let timeoutTriggered = false;
      const authTimeoutMs = Math.min(timeoutMs, 15000);
      const timer = setTimeout(() => {
        timeoutTriggered = true;
        controller.abort();
      }, authTimeoutMs);

      const onCallerAbort = () => controller.abort();
      signal?.addEventListener("abort", onCallerAbort, { once: true });

      try {
        // Read-only Workers AI catalog check (consumes zero neurons).
        const res = await fetchImpl(buildCloudflareModelsSearchUrl(accountId), {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiToken}`,
          },
          signal: controller.signal,
        });

        let envelope: CloudflareApiEnvelope | null = null;
        try {
          envelope = (await res.json()) as CloudflareApiEnvelope;
        } catch {
          envelope = null;
        }

        if (!res.ok) {
          throw mapCloudflareHttpError(res.status, envelope, accountId, apiToken);
        }
        if (envelope && envelope.success === false) {
          const detail = extractCloudflareApiErrorDetail(envelope, accountId, apiToken);
          throw new HttpError(
            403,
            "CLOUDFLARE_AUTH_FAILED",
            detail || "Cloudflare Workers AI token verification failed.",
          );
        }

        return { authenticated: true };
      } catch (err) {
        throw mapCloudflareThrownError(err, timeoutTriggered, authTimeoutMs, accountId, apiToken);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onCallerAbort);
      }
    },

    async createConversation(title?: string): Promise<string> {
      const id = `cf_conv_${randomUUID()}`;
      const now = Date.now();
      conversations.set(id, {
        id,
        title: title?.slice(0, 80) || "Cloudflare Image Studio",
        createdAt: now,
      });
      pruneCaches(now);
      return id;
    },

    async retrieveConversation(cfConversationId: string) {
      const state = conversations.get(cfConversationId);
      return {
        id: cfConversationId,
        title: state?.title ?? "Cloudflare Image Studio",
      };
    },

    async createResponse(params: CreateTurnParams): Promise<NormalizedAgentSnapshot> {
      requireCredentials();

      const prompt = params.prompt.trim();
      if (!prompt) {
        throw new HttpError(400, "VALIDATION_ERROR", "Prompt cannot be empty.");
      }
      if (prompt.length > CLOUDFLARE_MAX_PROMPT_LENGTH) {
        throw new HttpError(
          400,
          "CLOUDFLARE_PROMPT_TOO_LONG",
          `Cloudflare ${CLOUDFLARE_IMAGE_MODEL} prompts must be ${CLOUDFLARE_MAX_PROMPT_LENGTH} characters or fewer.`,
        );
      }
      if (params.signal?.aborted) {
        throw new HttpError(499, "CLIENT_ABORTED", "Request stream closed by client.");
      }

      const responseId = `cf_resp_${randomUUID()}`;
      const opId = `cf_op_${randomUUID()}`;

      const initialSnapshot: NormalizedAgentSnapshot = {
        responseId,
        conversationId: params.conversationId,
        falConversationId: params.falConversationId,
        status: "queued",
        phase: "queued",
        sequenceNumber: 1,
        outputText: `Submitting image prompt to Cloudflare Workers AI (${CLOUDFLARE_IMAGE_MODEL})...`,
        planSummary: null,
        operations: [
          {
            id: opId,
            kind: "cloudflare.image_generation",
            name: CLOUDFLARE_IMAGE_MODEL,
            status: "queued",
            artifactIds: [],
            error: null,
            progress: {
              completed: 0,
              total: 2,
              message: "Queued",
            },
          },
        ],
        activities: [],
        artifacts: [],
        finalArtifactIds: [],
        pendingInputs: [],
        error: null,
        isDemo: false,
        provider: "cloudflare",
        stopped: false,
        terminal: false,
      };

      const run: CloudflareRunState = {
        responseId,
        conversationId: params.conversationId,
        cfConversationId: params.falConversationId,
        prompt,
        snapshot: initialSnapshot,
        cancelled: false,
        fetchAbortController: new AbortController(),
        listeners: new Set(),
      };
      pruneCaches();
      runs.set(responseId, run);

      void executeCloudflareGeneration(run);

      return initialSnapshot;
    },

    async *streamResponse(
      responseId: string,
      _conversationId: string,
      streamOptions: { signal?: AbortSignal } = {},
    ): AsyncGenerator<NormalizedAgentSnapshot> {
      const run = runs.get(responseId);
      if (!run) {
        throw new HttpError(404, "RESPONSE_NOT_FOUND", "Cloudflare generation response not found.");
      }

      let lastYieldedSeq = run.snapshot.sequenceNumber;
      yield run.snapshot;

      while (!run.cancelled && !streamOptions.signal?.aborted) {
        if (run.snapshot.sequenceNumber > lastYieldedSeq) {
          lastYieldedSeq = run.snapshot.sequenceNumber;
          yield run.snapshot;
          continue;
        }
        if (run.snapshot.stopped) {
          break;
        }

        await new Promise<void>((resolve) => {
          const onUpdate = () => {
            cleanup();
            resolve();
          };
          const onAbort = () => {
            cleanup();
            resolve();
          };
          const cleanup = () => {
            run.listeners.delete(onUpdate);
            streamOptions.signal?.removeEventListener("abort", onAbort);
          };

          run.listeners.add(onUpdate);
          streamOptions.signal?.addEventListener("abort", onAbort, { once: true });

          if (run.snapshot.sequenceNumber > lastYieldedSeq || run.snapshot.stopped) {
            cleanup();
            resolve();
          }
        });

        if (streamOptions.signal?.aborted) {
          break;
        }

        if (run.snapshot.sequenceNumber > lastYieldedSeq) {
          lastYieldedSeq = run.snapshot.sequenceNumber;
          yield run.snapshot;
        }
      }
    },

    async retrieveResponse(responseId: string): Promise<NormalizedAgentSnapshot> {
      const run = runs.get(responseId);
      if (!run) {
        throw new HttpError(404, "RESPONSE_NOT_FOUND", "Cloudflare generation response not found.");
      }
      return run.snapshot;
    },

    async answerInputRequest(): Promise<NormalizedAgentSnapshot> {
      throw new HttpError(
        409,
        "INPUT_REQUEST_NOT_PENDING",
        "Cloudflare image generation does not use pending input requests.",
      );
    },

    async cancelResponse(responseId: string): Promise<NormalizedAgentSnapshot> {
      const run = runs.get(responseId);
      if (!run) {
        throw new HttpError(404, "RESPONSE_NOT_FOUND", "Cloudflare generation response not found.");
      }

      if (run.snapshot.terminal) {
        return run.snapshot;
      }

      run.cancelled = true;
      run.finishedAt = run.finishedAt ?? Date.now();
      run.fetchAbortController.abort();

      const cancelledSnapshot: NormalizedAgentSnapshot = {
        ...run.snapshot,
        status: "cancelled",
        phase: "finished",
        sequenceNumber: run.snapshot.sequenceNumber + 1,
        outputText: "Cloudflare image generation cancelled.",
        operations: run.snapshot.operations.map((op) =>
          op.status === "queued" || op.status === "in_progress"
            ? { ...op, status: "cancelled" }
            : op,
        ),
        activities: run.snapshot.activities.map((act) =>
          act.status === "running" ? { ...act, status: "completed" } : act,
        ),
        provider: "cloudflare",
        isDemo: false,
        stopped: true,
        terminal: true,
      };

      run.snapshot = cancelledSnapshot;
      pruneCaches(run.finishedAt);
      notifyListeners(run);
      return cancelledSnapshot;
    },

    async retrieveArtifact(artifactId: string): Promise<NormalizedArtifact> {
      const entry = artifacts.get(artifactId);
      if (!entry) {
        throw new HttpError(404, "ARTIFACT_NOT_FOUND", "Cloudflare image artifact not found.");
      }
      return entry.artifact;
    },
  };
}

export const defaultCloudflareImageService: CloudflareImageService = createCloudflareImageService();
