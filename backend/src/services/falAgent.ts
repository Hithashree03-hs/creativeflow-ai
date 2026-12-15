import { randomUUID } from "node:crypto";
import {
  AgentProtocolError,
  AgentRequestError,
  ApiError,
  createFalClient,
  isAgentStopped,
  isAgentTerminal,
  type AgentAnswer,
  type AgentArtifact,
  type AgentClient,
  type AgentInputContent,
  type AgentInputRequest,
  type AgentOperation,
  type AgentRequest,
  type AgentResponseView,
  type FalClient,
} from "@fal-ai/client";
import { env } from "../config/env.js";
import {
  AUTHORIZED_FAL_EDIT_MODELS,
  isAuthorizedFalModel,
  resolveAuthorizedFalEditModel,
  resolveAuthorizedFalTextModel,
  type AuthorizedFalEditModelId,
} from "../config/falModels.js";
import { HttpError } from "../middleware/errorHandler.js";
import type {
  AnswerSubmissionInput,
  AspectRatioPreference,
  NormalizedActivity,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
  NormalizedInputRequest,
  NormalizedOperation,
  ResolvedTurnAttachment,
} from "../types/agent.js";

export type {
  AgentClient,
  AgentResponseView,
  AgentArtifact,
  AgentInputRequest,
  AgentOperation,
  AgentAnswer,
  AgentRequest,
};

let cachedFalClient: FalClient | null = null;
let cachedCredentialKey: string | undefined;

export function getFalClientForKey(key: string | undefined): FalClient {
  if (!key) {
    throw new HttpError(
      503,
      "FAL_KEY_MISSING",
      "FAL_KEY is not configured on the backend. Add an AGENT-preset fal API key to backend/.env.",
    );
  }

  if (!cachedFalClient || cachedCredentialKey !== key) {
    cachedFalClient = createFalClient({
      credentials: key,
      retry: { maxRetries: 3 },
    });
    cachedCredentialKey = key;
  }

  return cachedFalClient;
}

export function getFalAgentClientForKey(key: string | undefined): AgentClient {
  return getFalClientForKey(key).agent;
}

/**
 * Returns the singleton fal Agent SDK client (`createFalClient().agent`).
 * Keeps FAL_KEY exclusively on the backend.
 */
export function getFalAgentClient(): AgentClient {
  return getFalAgentClientForKey(env.falKey);
}

export type StorageUploadFn = (file: Blob) => Promise<string>;

export function getFalStorageUpload(): StorageUploadFn {
  const client = getFalClientForKey(env.falKey);
  return (file: Blob) => client.storage.upload(file);
}

export type FalSubscribeFn = (
  endpointId: string,
  options: {
    input: Record<string, unknown>;
    abortSignal?: AbortSignal;
    logs?: boolean;
  },
) => Promise<{ data: unknown; requestId: string }>;

export function getFalSubscribe(): FalSubscribeFn {
  const client = getFalClientForKey(env.falKey);
  return (endpointId, options) =>
    client.subscribe(endpointId as never, options as never) as Promise<{
      data: unknown;
      requestId: string;
    }>;
}

export function normalizeArtifact(artifact: AgentArtifact): NormalizedArtifact {
  return {
    id: artifact.id,
    kind: artifact.kind,
    mediaType: artifact.media_type,
    producedBy: artifact.produced_by,
    files: (artifact.files ?? []).map((file) => ({
      role: file.role,
      url: file.url,
      mimeType: file.mime_type,
      urlExpiresAt: file.url_expires_at ?? null,
    })),
  };
}

function normalizeOperation(op: AgentOperation): NormalizedOperation {
  return {
    id: op.id,
    kind: op.kind,
    name: op.name,
    status: op.status,
    artifactIds: op.artifact_ids,
    error: op.error ? { code: op.error.code, message: op.error.message } : null,
    progress: op.progress,
  };
}

function normalizeInputRequest(req: AgentInputRequest): NormalizedInputRequest {
  if (req.kind === "clarification") {
    return {
      id: req.id,
      kind: "clarification",
      status: req.status,
      prompt: req.prompt,
      expiresAt: req.expires_at,
      questions: req.questions.map((q) => ({
        id: q.id,
        text: q.text,
        multiple: q.multiple,
        allowText: q.allow_text,
        options: q.options.map((opt) => ({
          id: opt.id,
          label: opt.label,
          description: opt.description,
        })),
      })),
    };
  }

  return {
    id: req.id,
    kind: "approval",
    status: req.status,
    prompt: req.prompt,
    expiresAt: req.expires_at,
    target: {
      itemId: req.target.item_id,
      revision: req.target.revision,
    },
    acceptedAnswers: req.accepted_answers,
  };
}

function extractPlanSummary(response: AgentResponseView): string | null {
  const summaries: string[] = [];
  for (const item of response.output) {
    if (item.type !== "message") continue;
    for (const part of item.content) {
      if (part.type === "fal.block" && part.fallback_text.trim().length > 0) {
        summaries.push(part.fallback_text.trim());
      }
    }
  }
  return summaries.length > 0 ? summaries.join("\n\n") : null;
}

export function normalizeResponseView(
  response: AgentResponseView,
  conversationId: string,
): NormalizedAgentSnapshot {
  const operations: NormalizedOperation[] = [];
  for (const item of response.output) {
    if (item.type === "fal.operation") {
      operations.push(normalizeOperation(item));
    }
  }

  const activities: NormalizedActivity[] = (response.fal.activities ?? []).map((act) => ({
    id: act.id,
    kind: act.kind,
    label: act.label,
    status: act.status,
    durationMs: act.duration_ms,
    content: act.kind === "reasoning" ? act.content : undefined,
  }));

  const sourceArtifacts = (
    response.final_artifacts.length > 0 ? response.final_artifacts : response.artifacts
  ).filter((item): item is AgentArtifact => Boolean(item));
  const artifacts = sourceArtifacts.map(normalizeArtifact);

  return {
    responseId: response.id,
    conversationId,
    falConversationId: response.fal.conversation_id,
    status: response.status,
    phase: response.fal.phase,
    sequenceNumber: response.fal.sequence_number,
    outputText: response.output_text,
    planSummary: extractPlanSummary(response),
    operations,
    activities,
    artifacts,
    finalArtifactIds: response.fal.final_artifact_ids,
    pendingInputs: response.pending_inputs.map(normalizeInputRequest),
    pendingSubmission: response.fal.pending_submission
      ? {
          inputRequestId: response.fal.pending_submission.input_request_id,
          action: response.fal.pending_submission.action,
          error: response.fal.pending_submission.error,
        }
      : undefined,
    error: response.error ? { code: response.error.code, message: response.error.message } : null,
    provider: "fal",
    stopped: isAgentStopped(response),
    terminal: isAgentTerminal(response),
  };
}

export function toSdkAnswer(input: AnswerSubmissionInput): AgentAnswer {
  if (input.kind === "approval") {
    return {
      kind: "approval",
      decision: input.decision,
    };
  }

  return {
    kind: "answers",
    answers: input.answers.map((ans) => ({
      question_id: ans.questionId,
      selected_option_ids: ans.selectedOptionIds,
      ...(ans.text && ans.text.trim().length > 0 ? { text: ans.text.trim() } : {}),
    })),
  };
}

export function sanitizeErrorMessage(message: string): string {
  // Only redact credential-shaped tokens (colon-separated key:secret or 16+ char tokens for Key,
  // or 6+ char bearer tokens), avoiding false positives on normal English phrases like "key requires" or "key to".
  let safe = message.replace(
    /\b(Key|Bearer)\s+(?=[A-Za-z0-9._-]+:[A-Za-z0-9._-]+|[A-Za-z0-9:._-]{16,})[A-Za-z0-9:._-]+/gi,
    "$1 [REDACTED]",
  );
  safe = safe.replace(/\bBearer\s+[A-Za-z0-9:._-]{6,}/gi, "Bearer [REDACTED]");
  safe = safe.replace(/(\/accounts\/)([^/\s?#]+)(\/ai\/)/gi, "$1[REDACTED]$3");
  if (env.falKey) {
    safe = safe.replaceAll(env.falKey, "[REDACTED]");
  }
  if (env.cloudflareApiToken) {
    safe = safe.replaceAll(env.cloudflareApiToken, "[REDACTED]");
  }
  if (env.cloudflareAccountId) {
    safe = safe.replaceAll(env.cloudflareAccountId, "[REDACTED]");
  }
  return safe;
}

function formatDetailSentence(detail: string): string {
  return detail.replace(/\.+$/, "");
}

function extractBodyDetail(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const nestedError =
    record.error && typeof record.error === "object"
      ? (record.error as Record<string, unknown>)
      : undefined;
  const candidate =
    (nestedError && typeof nestedError.message === "string" && nestedError.message) ||
    (typeof record.detail === "string" && record.detail) ||
    (typeof record.message === "string" && record.message);
  return candidate && candidate.trim() ? candidate.trim() : undefined;
}

function extractUpstreamHttpDetail(err: AgentRequestError | ApiError<unknown>): {
  status: number | undefined;
  detail: string;
  requestId?: string;
} {
  let detail = err.message || "";
  let requestId: string | undefined;

  if (err instanceof ApiError) {
    requestId = err.requestId?.trim() || undefined;
    detail = extractBodyDetail(err.body) || detail;
    return {
      status: err.status,
      detail: sanitizeErrorMessage(detail),
      requestId,
    };
  }

  const cause = err.cause;
  if (cause && typeof cause === "object") {
    if ("requestId" in cause && typeof cause.requestId === "string" && cause.requestId.trim()) {
      requestId = cause.requestId.trim();
    }
    if ("body" in cause) {
      detail = extractBodyDetail(cause.body) || detail;
    }
  }

  return {
    status: err.status,
    detail: sanitizeErrorMessage(detail),
    requestId,
  };
}

export function mapSdkError(err: unknown): {
  statusCode: number;
  code: string;
  message: string;
  requestId?: string;
} {
  if (err instanceof HttpError) {
    return {
      statusCode: err.statusCode,
      code: err.code,
      message: sanitizeErrorMessage(err.message),
    };
  }

  if (err instanceof AgentRequestError || err instanceof ApiError) {
    const { status, detail, requestId } = extractUpstreamHttpDetail(err);
    const lower = detail.toLowerCase();

    if (status === 401) {
      const reason = detail ? ` (${detail})` : "";
      return {
        statusCode: 401,
        code: "FAL_AUTH_INVALID",
        requestId,
        message: `fal Agent API rejected FAL_KEY with HTTP 401${reason}. Verify that FAL_KEY in backend/.env is valid and not expired.`,
      };
    }

    if (status === 403) {
      const cleanDetail = formatDetailSentence(detail);
      if (
        lower.includes("agent") &&
        (lower.includes("preset") || lower.includes("permission") || lower.includes("scope"))
      ) {
        return {
          statusCode: 403,
          code: "FAL_AGENT_PERMISSION_REQUIRED",
          requestId,
          message: `fal Agent API rejected FAL_KEY (HTTP 403): ${cleanDetail}. Generate a new key at https://fal.ai/dashboard/keys with the AGENT permission preset.`,
        };
      }

      if (
        lower.includes("not have access to model") ||
        lower.includes("restricted from accessing this model") ||
        lower.includes("resource_restricted")
      ) {
        return {
          statusCode: 403,
          code: "FAL_MODEL_NOT_AUTHORIZED",
          requestId,
          message: `fal rejected model execution (HTTP 403): ${cleanDetail}. Only the six GoStudio-authorized models are permitted.`,
        };
      }

      if (
        lower.includes("credit") ||
        lower.includes("balance") ||
        lower.includes("exhausted") ||
        lower.includes("billing") ||
        lower.includes("locked") ||
        lower.includes("insufficient") ||
        lower.includes("payment")
      ) {
        return {
          statusCode: 403,
          code: "FAL_CREDITS_EXHAUSTED",
          requestId,
          message: `fal account balance or billing restriction (HTTP 403): ${cleanDetail}.`,
        };
      }

      return {
        statusCode: 403,
        code: "FAL_FORBIDDEN",
        requestId,
        message: cleanDetail
          ? `fal Agent API denied access (HTTP 403): ${cleanDetail}.`
          : "fal Agent API denied access (HTTP 403). Verify your FAL_KEY permissions and account status.",
      };
    }

    if (status === 402) {
      const cleanDetail = formatDetailSentence(detail);
      return {
        statusCode: 402,
        code: "FAL_CREDITS_EXHAUSTED",
        requestId,
        message: cleanDetail
          ? `fal account credits or billing limit reached (HTTP 402): ${cleanDetail}.`
          : "fal account credits or billing limit reached. Check your fal billing balance.",
      };
    }

    if (status === 429) {
      return {
        statusCode: 429,
        code: "FAL_RATE_LIMITED",
        requestId,
        message: "fal Agent API rate limit reached (HTTP 429). Please wait briefly and retry.",
      };
    }

    if (
      status === undefined &&
      (lower.includes("fetch failed") ||
        lower.includes("enotfound") ||
        lower.includes("econnrefused") ||
        lower.includes("etimedout"))
    ) {
      return {
        statusCode: 502,
        code: "FAL_NETWORK_ERROR",
        requestId,
        message: `Unable to reach fal Agent API (${detail || "network error"}). Check outbound internet connectivity.`,
      };
    }

    return {
      statusCode: status && status >= 400 && status < 600 ? status : 502,
      code: "FAL_AGENT_REQUEST_ERROR",
      requestId,
      message: detail || "The fal Agent API request failed.",
    };
  }

  if (err instanceof AgentProtocolError) {
    return {
      statusCode: 502,
      code: "FAL_PROTOCOL_ERROR",
      message: sanitizeErrorMessage(
        err.message || "Unexpected response envelope from fal Agent SDK.",
      ),
    };
  }

  if (err instanceof Error && err.name === "AbortError") {
    return {
      statusCode: 499,
      code: "CLIENT_ABORTED",
      message: "Request stream closed by client.",
    };
  }

  const fallback = err instanceof Error ? err.message : "Unexpected fal Agent SDK error.";
  return {
    statusCode: 502,
    code: "FAL_AGENT_ERROR",
    message: sanitizeErrorMessage(fallback),
  };
}

export function logSafeAgentError(
  context: string,
  mapped: { statusCode: number; code: string; message: string; requestId?: string },
): void {
  const reqIdPart = mapped.requestId ? ` requestId=${mapped.requestId}` : "";
  console.error(
    `[backend] ${context}: status=${mapped.statusCode} code=${mapped.code}${reqIdPart} message="${mapped.message}"`,
  );
}

export interface CreateTurnParams {
  conversationId: string;
  falConversationId: string;
  prompt: string;
  aspectRatio?: AspectRatioPreference;
  askWhenAmbiguous?: boolean;
  reviewBeforeGenerating?: boolean;
  falModel?: string;
  attachments?: ResolvedTurnAttachment[];
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface FalAgentService {
  isVideoSupported?(): boolean;
  assertConfigured?(): void;
  abortConversationRuns?(conversationId: string): void;
  verifyAuth(signal?: AbortSignal): Promise<{ authenticated: true }>;
  createConversation(title?: string, signal?: AbortSignal): Promise<string>;
  retrieveConversation(
    falConversationId: string,
    signal?: AbortSignal,
  ): Promise<{ id: string; title: string | null }>;
  createResponse(params: CreateTurnParams): Promise<NormalizedAgentSnapshot>;
  streamResponse(
    responseId: string,
    conversationId: string,
    options?: { signal?: AbortSignal; maxReconnects?: number; reconnectDelayMs?: number },
  ): AsyncGenerator<NormalizedAgentSnapshot>;
  retrieveResponse(
    responseId: string,
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<NormalizedAgentSnapshot>;
  answerInputRequest(
    responseId: string,
    conversationId: string,
    input: { inputRequestId: string; answer: AnswerSubmissionInput },
    options?: { idempotencyKey?: string; signal?: AbortSignal },
  ): Promise<NormalizedAgentSnapshot>;
  cancelResponse(
    responseId: string,
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<NormalizedAgentSnapshot>;
  retrieveArtifact(artifactId: string, signal?: AbortSignal): Promise<NormalizedArtifact>;
}

export interface CreateFalAgentServiceOptions {
  videoEnabled?: boolean;
}

interface DirectEditRunState {
  responseId: string;
  conversationId: string;
  falConversationId: string;
  editModel: AuthorizedFalEditModelId;
  prompt: string;
  aspectRatio?: AspectRatioPreference;
  imageUrls: string[];
  approvalRequestId: string;
  snapshot: NormalizedAgentSnapshot;
  cancelled: boolean;
  abortController: AbortController;
  listeners: Set<() => void>;
}

const GPT_IMAGE_2_SIZE_MAP: Partial<Record<AspectRatioPreference, string>> = {
  "1:1": "square_hd",
  "4:3": "landscape_4_3",
  "3:4": "portrait_4_3",
  "16:9": "landscape_16_9",
  "9:16": "portrait_16_9",
};

function buildDirectEditInput(
  editModel: AuthorizedFalEditModelId,
  prompt: string,
  imageUrls: string[],
  aspectRatio?: AspectRatioPreference,
): Record<string, unknown> {
  if (editModel === "google/nano-banana-2.1/edit") {
    return {
      prompt,
      image_urls: imageUrls,
      num_images: 1,
      resolution: "1K",
      ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    };
  }

  const mappedSize = aspectRatio ? GPT_IMAGE_2_SIZE_MAP[aspectRatio] : undefined;
  return {
    prompt,
    image_urls: imageUrls,
    num_images: 1,
    ...(mappedSize ? { image_size: mappedSize } : {}),
  };
}

function isUrlExpiredOrExpiring(urlExpiresAt?: string | null): boolean {
  if (!urlExpiresAt) return false;
  const expiresMs = Date.parse(urlExpiresAt);
  if (Number.isNaN(expiresMs)) return false;
  return expiresMs <= Date.now() + 15000;
}

function extractEditedImages(
  rawData: unknown,
): Array<{ url: string; mimeType: string }> {
  if (!rawData || typeof rawData !== "object") {
    return [];
  }
  const images = (rawData as { images?: unknown }).images;
  if (!Array.isArray(images)) {
    return [];
  }
  const results: Array<{ url: string; mimeType: string }> = [];
  for (const item of images) {
    if (!item || typeof item !== "object") continue;
    const record = item as { url?: unknown; content_type?: unknown };
    if (typeof record.url === "string" && record.url.startsWith("https://")) {
      results.push({
        url: record.url,
        mimeType:
          typeof record.content_type === "string" && record.content_type.startsWith("image/")
            ? record.content_type
            : "image/png",
      });
    }
  }
  return results;
}

async function assertAuthorizedOperationsInView(
  view: AgentResponseView,
  agent: AgentClient,
  signal?: AbortSignal,
): Promise<void> {
  for (const item of view.output) {
    if (item.type !== "fal.operation") continue;
    const isModelOperation = item.kind === "generation" || item.name.includes("/");
    if (!isModelOperation) continue;
    if (!isAuthorizedFalModel(item.name)) {
      await agent.responses
        .cancel(view.id, { idempotencyKey: randomUUID(), signal })
        .catch(() => undefined);
      throw new HttpError(
        403,
        "FAL_MODEL_NOT_AUTHORIZED",
        `fal Agent SDK attempted to select unauthorized model "${item.name}". Blocked to ensure only the six authorized fal models are used.`,
      );
    }
  }
}

export function createFalAgentService(
  clientProvider: () => AgentClient = getFalAgentClient,
  storageUploadProvider: () => StorageUploadFn = getFalStorageUpload,
  subscribeProvider?: () => FalSubscribeFn,
  options: CreateFalAgentServiceOptions = {},
): FalAgentService {
  const videoEnabled = options.videoEnabled ?? false;
  const resolveSubscribeProvider: () => FalSubscribeFn =
    subscribeProvider ??
    (clientProvider === getFalAgentClient
      ? getFalSubscribe
      : () => {
          throw new HttpError(
            500,
            "FAL_SUBSCRIBE_NOT_CONFIGURED",
            "Injected fal test client does not provide a subscribe handler.",
          );
        });
  const directEditRuns = new Map<string, DirectEditRunState>();
  const directEditArtifacts = new Map<string, NormalizedArtifact>();

  function notifyEditListeners(run: DirectEditRunState): void {
    for (const listener of run.listeners) {
      listener();
    }
  }

  function updateEditSnapshot(
    run: DirectEditRunState,
    patch: Partial<NormalizedAgentSnapshot>,
  ): void {
    run.snapshot = {
      ...run.snapshot,
      ...patch,
      provider: "fal",
      isDemo: false,
      sequenceNumber: run.snapshot.sequenceNumber + 1,
    };
    notifyEditListeners(run);
  }

  async function executeDirectEditRun(run: DirectEditRunState): Promise<void> {
    await Promise.resolve();
    if (run.cancelled) return;

    const opId = run.snapshot.operations[0]?.id ?? `fal_edit_op_${randomUUID()}`;
    const activityId = `fal_edit_act_${randomUUID()}`;
    const startedAt = Date.now();

    const runningOp: NormalizedOperation = {
      id: opId,
      kind: "fal.image_edit",
      name: run.editModel,
      status: "in_progress",
      artifactIds: [],
      error: null,
      progress: {
        completed: 1,
        total: 2,
        message: `Editing image with ${run.editModel}`,
      },
    };

    const runningActivity: NormalizedActivity = {
      id: activityId,
      kind: "tool",
      label: `fal Image Edit · ${run.editModel}`,
      status: "running",
    };

    updateEditSnapshot(run, {
      status: "in_progress",
      phase: "running",
      outputText: `Editing image with ${run.editModel}...`,
      operations: [runningOp],
      activities: [runningActivity],
      stopped: false,
      terminal: false,
    });

    try {
      const subscribe = resolveSubscribeProvider();
      const result = await subscribe(run.editModel, {
        input: buildDirectEditInput(run.editModel, run.prompt, run.imageUrls, run.aspectRatio),
        abortSignal: run.abortController.signal,
        logs: true,
      });

      if (run.cancelled) return;

      const editedImages = extractEditedImages(result.data);
      if (editedImages.length === 0) {
        throw new HttpError(
          502,
          "FAL_EMPTY_EDIT_OUTPUT",
          `Model ${run.editModel} completed without returning an image URL.`,
        );
      }

      const artifactId = `fal_edit_art_${randomUUID()}`;
      const artifact: NormalizedArtifact = {
        id: artifactId,
        kind: "media",
        mediaType: "image",
        producedBy: run.editModel,
        isDemoSample: false,
        files: editedImages.map((img, idx) => ({
          role: idx === 0 ? "primary" : `variant_${idx + 1}`,
          url: img.url,
          mimeType: img.mimeType,
          urlExpiresAt: null,
        })),
      };
      directEditArtifacts.set(artifactId, artifact);

      const durationMs = Math.max(1, Date.now() - startedAt);
      updateEditSnapshot(run, {
        status: "completed",
        phase: "finished",
        outputText: `Edited image using ${run.editModel}.`,
        operations: [
          {
            ...runningOp,
            status: "completed",
            artifactIds: [artifactId],
            progress: {
              completed: 2,
              total: 2,
              message: "Image edit ready",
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
      const mapped = mapSdkError(err);
      logSafeAgentError(`Direct fal image edit (${run.editModel})`, mapped);
      const durationMs = Math.max(1, Date.now() - startedAt);

      updateEditSnapshot(run, {
        status: "failed",
        phase: "finished",
        outputText: "",
        operations: [
          {
            ...runningOp,
            status: "failed",
            error: { code: mapped.code, message: mapped.message },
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
        error: { code: mapped.code, message: mapped.message },
        stopped: true,
        terminal: true,
      });
    }
  }

  async function resolveEditImageUrls(
    attachments: ResolvedTurnAttachment[],
    agent: AgentClient,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const imageUrls: string[] = [];
    for (const attachment of attachments) {
      if (attachment.falStorageUrl) {
        imageUrls.push(attachment.falStorageUrl);
        continue;
      }

      if (attachment.buffer) {
        const uploadFn = storageUploadProvider();
        const blobBytes = new Uint8Array(attachment.buffer);
        const uploadedUrl = await uploadFn(new Blob([blobBytes], { type: attachment.mimeType }));
        attachment.onFalStorageUrl?.(uploadedUrl);
        imageUrls.push(uploadedUrl);
        continue;
      }

      if (
        attachment.kind === "artifact" &&
        attachment.fileUrl &&
        attachment.fileUrl.startsWith("https://") &&
        !isUrlExpiredOrExpiring(attachment.urlExpiresAt)
      ) {
        imageUrls.push(attachment.fileUrl);
        continue;
      }

      if (attachment.kind === "artifact" && attachment.artifactId) {
        const cached = directEditArtifacts.get(attachment.artifactId);
        const fileIdx = attachment.fileIndex ?? 0;
        if (cached?.files[fileIdx]?.url) {
          imageUrls.push(cached.files[fileIdx].url);
          continue;
        }
        const refreshed = await agent.artifacts.retrieve(attachment.artifactId, { signal });
        const refreshedUrl = refreshed.files?.[fileIdx]?.url;
        if (!refreshedUrl || !refreshedUrl.startsWith("https://")) {
          throw new HttpError(
            400,
            "INVALID_ATTACHMENT",
            "Referenced image artifact URL could not be resolved for editing.",
          );
        }
        imageUrls.push(refreshedUrl);
        continue;
      }

      throw new HttpError(
        400,
        "INVALID_ATTACHMENT",
        "Attached file payload is unavailable.",
      );
    }
    return imageUrls;
  }

  return {
    isVideoSupported(): boolean {
      return videoEnabled;
    },

    assertConfigured(): void {
      clientProvider();
    },

    async verifyAuth(signal?: AbortSignal): Promise<{ authenticated: true }> {
      const agent = clientProvider();
      // Read-only metadata query; does not trigger model inference or spend credits.
      await agent.conversations.list({ limit: 1, signal });
      return { authenticated: true };
    },

    async createConversation(title?: string, signal?: AbortSignal): Promise<string> {
      const agent = clientProvider();
      const conversation = await agent.conversations.create(
        title ? { title: title.slice(0, 80) } : {},
        { signal },
      );
      return conversation.id;
    },

    async retrieveConversation(falConversationId: string, signal?: AbortSignal) {
      const agent = clientProvider();
      const conversation = await agent.conversations.retrieve(falConversationId, { signal });
      return { id: conversation.id, title: conversation.title };
    },

    async createResponse(params: CreateTurnParams): Promise<NormalizedAgentSnapshot> {
      const agent = clientProvider();
      const attachments = params.attachments ?? [];

      const hasVideoAttachment = attachments.some((att) => att.mediaType === "video");
      if (hasVideoAttachment && !videoEnabled) {
        throw new HttpError(
          403,
          "FAL_VIDEO_NOT_AUTHORIZED",
          "Live video editing and animation are coming in Version 2. Video models are not authorized on the current fal API key.",
        );
      }

      // Uploaded or referenced image editing uses ONLY the two authorized editing endpoints directly
      // because fal Agent SDK's preferredModels has no image-to-image task slot and defaults to google/nano-banana-3/edit.
      if (attachments.length > 0 && !hasVideoAttachment) {
        const selectedEditModel = resolveAuthorizedFalEditModel(params.falModel);
        const imageUrls = await resolveEditImageUrls(attachments, agent, params.signal);

        const responseId = `fal_edit_resp_${randomUUID()}`;
        const opId = `fal_edit_op_${randomUUID()}`;
        const approvalRequestId = `fal_edit_approve_${randomUUID()}`;
        const modelInfo = AUTHORIZED_FAL_EDIT_MODELS.find((m) => m.id === selectedEditModel);

        const initialSnapshot: NormalizedAgentSnapshot = {
          responseId,
          conversationId: params.conversationId,
          falConversationId: params.falConversationId,
          status: "queued",
          phase: "queued",
          sequenceNumber: 1,
          outputText: `Submitting image edit to ${selectedEditModel}...`,
          planSummary: null,
          operations: [
            {
              id: opId,
              kind: "fal.image_edit",
              name: selectedEditModel,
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
          provider: "fal",
          stopped: false,
          terminal: false,
        };

        const run: DirectEditRunState = {
          responseId,
          conversationId: params.conversationId,
          falConversationId: params.falConversationId,
          editModel: selectedEditModel,
          prompt: params.prompt,
          aspectRatio: params.aspectRatio,
          imageUrls,
          approvalRequestId,
          snapshot: initialSnapshot,
          cancelled: false,
          abortController: new AbortController(),
          listeners: new Set(),
        };
        directEditRuns.set(responseId, run);

        if (params.reviewBeforeGenerating) {
          const disclosure = modelInfo?.pricingDisclosure ?? "Higher cost than FLUX.1 [schnell].";
          void Promise.resolve().then(() => {
            if (run.cancelled) return;
            updateEditSnapshot(run, {
              status: "incomplete",
              phase: "waiting_for_input",
              outputText: `Prepared image edit with ${selectedEditModel}. Review and approve before running.`,
              planSummary: `Endpoint: ${selectedEditModel}\nInputs: ${imageUrls.length} image(s)\nPricing: ${disclosure}`,
              pendingInputs: [
                {
                  id: approvalRequestId,
                  kind: "approval",
                  status: "pending",
                  prompt: `Approve image edit using ${selectedEditModel}? (${disclosure})`,
                  target: { itemId: opId, revision: 1 },
                  acceptedAnswers: ["approve", "reject"],
                },
              ],
              stopped: true,
              terminal: false,
            });
          });
        } else {
          void executeDirectEditRun(run);
        }

        return initialSnapshot;
      }

      if (hasVideoAttachment && videoEnabled) {
        const contentItems: AgentInputContent[] = [];
        for (const attachment of attachments) {
          if (attachment.kind === "artifact" && attachment.artifactId && !attachment.buffer) {
            contentItems.push({
              type: "fal.input_artifact",
              artifact_id: attachment.artifactId,
              revision: 1,
            });
            continue;
          }

          let mediaUrl = attachment.falStorageUrl;
          if (!mediaUrl) {
            if (!attachment.buffer) {
              throw new HttpError(400, "INVALID_ATTACHMENT", "Attached file payload is unavailable.");
            }
            const uploadFn = storageUploadProvider();
            mediaUrl = await uploadFn(
              new Blob([new Uint8Array(attachment.buffer)], { type: attachment.mimeType }),
            );
            attachment.onFalStorageUrl?.(mediaUrl);
          }

          if (attachment.mediaType === "image") {
            contentItems.push({ type: "input_image", image_url: mediaUrl });
          } else {
            contentItems.push({
              type: "input_file",
              file_url: mediaUrl,
              mime_type: attachment.mimeType,
            });
          }
        }

        contentItems.push({ type: "input_text", text: params.prompt });

        const request: AgentRequest = {
          input: [{ role: "user", content: contentItems }],
          conversation: params.falConversationId,
          ...(params.askWhenAmbiguous || params.aspectRatio || params.reviewBeforeGenerating !== undefined
            ? {
                fal: {
                  ...(params.askWhenAmbiguous ? { on_ambiguity: "ask" as const } : {}),
                  ...(params.aspectRatio || params.reviewBeforeGenerating !== undefined
                    ? {
                        generation_settings_overrides: {
                          ...(params.aspectRatio
                            ? { preferences: { aspect_ratio: params.aspectRatio } }
                            : {}),
                          ...(params.reviewBeforeGenerating !== undefined
                            ? { reviewBeforeGenerating: params.reviewBeforeGenerating }
                            : {}),
                        },
                      }
                    : {}),
                },
              }
            : {}),
        };

        const view = await agent.responses.create(request, {
          idempotencyKey: params.idempotencyKey ?? randomUUID(),
          signal: params.signal,
        });
        return normalizeResponseView(view, params.conversationId);
      }

      // Text-to-image Agent SDK path: always pin preferredModels["text-to-image"] to an authorized endpoint
      // (defaulting to economical fal-ai/flux/schnell) so the SDK never defaults to google/nano-banana-3.
      const selectedTextModel = resolveAuthorizedFalTextModel(params.falModel);

      const falConfig: NonNullable<AgentRequest["fal"]> = {
        ...(params.askWhenAmbiguous ? { on_ambiguity: "ask" } : {}),
        generation_settings_overrides: {
          preferredModels: {
            "text-to-image": selectedTextModel,
          },
          ...(params.aspectRatio ? { preferences: { aspect_ratio: params.aspectRatio } } : {}),
          ...(params.reviewBeforeGenerating !== undefined
            ? { reviewBeforeGenerating: params.reviewBeforeGenerating }
            : {}),
        },
      };

      const request: AgentRequest = {
        input: params.prompt,
        conversation: params.falConversationId,
        fal: falConfig,
      };

      const view = await agent.responses.create(request, {
        idempotencyKey: params.idempotencyKey ?? randomUUID(),
        signal: params.signal,
      });

      await assertAuthorizedOperationsInView(view, agent, params.signal);
      return normalizeResponseView(view, params.conversationId);
    },

    async *streamResponse(
      responseId: string,
      conversationId: string,
      streamOptions: { signal?: AbortSignal; maxReconnects?: number; reconnectDelayMs?: number } = {},
    ): AsyncGenerator<NormalizedAgentSnapshot> {
      const directRun = directEditRuns.get(responseId);
      if (directRun) {
        let lastSeq = directRun.snapshot.sequenceNumber;
        yield directRun.snapshot;

        while (!directRun.cancelled && !streamOptions.signal?.aborted) {
          if (directRun.snapshot.sequenceNumber > lastSeq) {
            lastSeq = directRun.snapshot.sequenceNumber;
            yield directRun.snapshot;
            continue;
          }
          if (directRun.snapshot.stopped) {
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
              directRun.listeners.delete(onUpdate);
              streamOptions.signal?.removeEventListener("abort", onAbort);
            };

            directRun.listeners.add(onUpdate);
            streamOptions.signal?.addEventListener("abort", onAbort, { once: true });

            if (directRun.snapshot.sequenceNumber > lastSeq || directRun.snapshot.stopped) {
              cleanup();
              resolve();
            }
          });

          if (streamOptions.signal?.aborted) {
            break;
          }

          if (directRun.snapshot.sequenceNumber > lastSeq) {
            lastSeq = directRun.snapshot.sequenceNumber;
            yield directRun.snapshot;
          }
        }
        return;
      }

      const agent = clientProvider();
      const stream = agent.responses.stream(responseId, {
        signal: streamOptions.signal,
        maxReconnects: streamOptions.maxReconnects ?? 3,
        reconnectDelayMs: streamOptions.reconnectDelayMs ?? 500,
      });

      for await (const view of stream) {
        await assertAuthorizedOperationsInView(view, agent, streamOptions.signal);
        yield normalizeResponseView(view, conversationId);
      }
    },

    async retrieveResponse(
      responseId: string,
      conversationId: string,
      signal?: AbortSignal,
    ): Promise<NormalizedAgentSnapshot> {
      const directRun = directEditRuns.get(responseId);
      if (directRun) {
        return directRun.snapshot;
      }

      const agent = clientProvider();
      const view = await agent.responses.retrieve(responseId, { signal });
      await assertAuthorizedOperationsInView(view, agent, signal);
      return normalizeResponseView(view, conversationId);
    },

    async answerInputRequest(
      responseId: string,
      conversationId: string,
      input: { inputRequestId: string; answer: AnswerSubmissionInput },
      answerOptions: { idempotencyKey?: string; signal?: AbortSignal } = {},
    ): Promise<NormalizedAgentSnapshot> {
      const directRun = directEditRuns.get(responseId);
      if (directRun) {
        if (
          input.answer.kind !== "approval" ||
          input.inputRequestId !== directRun.approvalRequestId
        ) {
          throw new HttpError(400, "INVALID_INPUT_REQUEST", "Approval request was not found.");
        }

        const updatedInputs = directRun.snapshot.pendingInputs.map((req) =>
          req.id === input.inputRequestId
            ? {
                ...req,
                status:
                  input.answer.kind === "approval" && input.answer.decision === "approve"
                    ? ("answered" as const)
                    : ("rejected" as const),
              }
            : req,
        );

        if (input.answer.decision === "reject") {
          updateEditSnapshot(directRun, {
            status: "completed",
            phase: "finished",
            outputText: `Image edit with ${directRun.editModel} was not run (cancelled by user).`,
            pendingInputs: updatedInputs,
            operations: directRun.snapshot.operations.map((op) => ({
              ...op,
              status: "cancelled",
            })),
            stopped: true,
            terminal: true,
          });
          return directRun.snapshot;
        }

        updateEditSnapshot(directRun, {
          status: "in_progress",
          phase: "running",
          outputText: `Approved image edit with ${directRun.editModel}. Starting...`,
          pendingInputs: updatedInputs,
          stopped: false,
          terminal: false,
        });
        void executeDirectEditRun(directRun);
        return directRun.snapshot;
      }

      const agent = clientProvider();
      const view = await agent.responses.answer(
        responseId,
        {
          input_request_id: input.inputRequestId,
          answer: toSdkAnswer(input.answer),
        },
        {
          idempotencyKey: answerOptions.idempotencyKey ?? randomUUID(),
          signal: answerOptions.signal,
        },
      );
      await assertAuthorizedOperationsInView(view, agent, answerOptions.signal);
      return normalizeResponseView(view, conversationId);
    },

    async cancelResponse(
      responseId: string,
      conversationId: string,
      signal?: AbortSignal,
    ): Promise<NormalizedAgentSnapshot> {
      const directRun = directEditRuns.get(responseId);
      if (directRun) {
        directRun.cancelled = true;
        directRun.abortController.abort();
        updateEditSnapshot(directRun, {
          status: "cancelled",
          phase: "finished",
          outputText: "Image edit cancelled.",
          operations: directRun.snapshot.operations.map((op) => ({
            ...op,
            status: op.status === "completed" ? "completed" : "cancelled",
          })),
          pendingInputs: directRun.snapshot.pendingInputs.map((req) => ({
            ...req,
            status: "cancelled",
          })),
          stopped: true,
          terminal: true,
        });
        return directRun.snapshot;
      }

      const agent = clientProvider();
      const view = await agent.responses.cancel(responseId, {
        idempotencyKey: randomUUID(),
        signal,
      });
      return normalizeResponseView(view, conversationId);
    },

    async retrieveArtifact(artifactId: string, signal?: AbortSignal): Promise<NormalizedArtifact> {
      const directArtifact = directEditArtifacts.get(artifactId);
      if (directArtifact) {
        return directArtifact;
      }
      const agent = clientProvider();
      const artifact = await agent.artifacts.retrieve(artifactId, { signal });
      return normalizeArtifact(artifact);
    },

    abortConversationRuns(conversationId: string): void {
      for (const [responseId, run] of directEditRuns.entries()) {
        if (run.conversationId !== conversationId) continue;
        run.cancelled = true;
        run.abortController.abort();
        notifyEditListeners(run);
        directEditRuns.delete(responseId);
      }
    },
  };
}

export const defaultFalAgentService = createFalAgentService();
