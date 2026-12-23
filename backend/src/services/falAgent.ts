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
  isAuthorizedFalEditModel,
  isAuthorizedFalModel,
  resolveAuthorizedFalEditModel,
  resolveAuthorizedFalTextModel,
  type AuthorizedFalEditModelId,
} from "../config/falModels.js";
import { HttpError, scrubErrorMessageForClient } from "../middleware/errorHandler.js";
import { isAllowedArtifactMediaUrl } from "../utils/mediaUrl.js";
import { redactSecrets } from "../utils/redact.js";
import type {
  AnswerSubmissionInput,
  AspectRatioPreference,
  ConversationCategoryHint,
  DirectEditSubmissionState,
  NormalizedActivity,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
  NormalizedInputRequest,
  NormalizedOperation,
  PendingDirectEditMetadata,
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
    onBeforeSubmit?: () => void | Promise<void>;
    onSubmitted?: (requestId: string) => void | Promise<void>;
  },
) => Promise<{ data: unknown; requestId: string }>;

export interface SingleAttemptFalSubscribeOptions {
  key: string;
  queue: Pick<FalClient["queue"], "subscribeToStatus" | "result">;
  fetchImpl?: typeof fetch;
}

const FAL_SUBMISSION_UNCERTAIN_MESSAGE =
  "The fal.ai image edit submission timed out or lost connection before confirmation. It was not automatically retried to avoid duplicate charges; please verify before submitting again.";

/**
 * Submits a direct fal.ai image-edit queue request exactly once (no internal retries on
 * 429/502/503/504 or transport failures), then delegates read-only status polling and
 * result retrieval to the official SDK queue client using the returned request_id.
 */
export function createSingleAttemptFalSubscribe({
  key,
  queue,
  fetchImpl = fetch,
}: SingleAttemptFalSubscribeOptions): FalSubscribeFn {
  return async (endpointId, options) => {
    if (!isAuthorizedFalEditModel(endpointId)) {
      throw new HttpError(
        403,
        "FAL_MODEL_NOT_AUTHORIZED",
        `Model "${endpointId}" is not authorized for direct image editing. Only the six GoStudio-authorized models are permitted.`,
      );
    }

    if (options.abortSignal?.aborted) {
      const abortErr = new Error("Request aborted before submission.");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    await options.onBeforeSubmit?.();

    const targetUrl = `https://queue.fal.run/${endpointId}`;
    let response: Response;
    try {
      response = await fetchImpl(targetUrl, {
        method: "POST",
        headers: {
          Authorization: `Key ${key}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(options.input),
        signal: options.abortSignal,
      });
    } catch (err) {
      if (options.abortSignal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      throw new HttpError(504, "FAL_SUBMISSION_UNCERTAIN", FAL_SUBMISSION_UNCERTAIN_MESSAGE);
    }

    const contentType = response.headers.get("content-type") ?? "";
    const requestIdHeader = response.headers.get("x-fal-request-id") || undefined;
    const timeoutTypeHeader = response.headers.get("x-fal-request-timeout-type") || undefined;

    if (!response.ok) {
      let body: unknown;
      if (contentType.includes("application/json")) {
        body = await response.json().catch(() => undefined);
      } else {
        body = await response.text().catch(() => undefined);
      }
      const message =
        extractBodyDetail(body) || `HTTP ${response.status}: ${response.statusText || "Request failed"}`;
      throw new ApiError({
        message,
        status: response.status,
        body,
        requestId: requestIdHeader,
        timeoutType: timeoutTypeHeader,
      });
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new HttpError(
        502,
        "FAL_SUBMISSION_UNCERTAIN",
        "The fal.ai image edit submission returned an unreadable confirmation response. It was not automatically retried to avoid duplicate charges; please verify before submitting again.",
      );
    }

    const submittedRequestId =
      payload && typeof payload === "object" && "request_id" in payload
        ? (payload as { request_id?: unknown }).request_id
        : undefined;
    if (typeof submittedRequestId !== "string" || submittedRequestId.trim().length === 0) {
      throw new HttpError(
        502,
        "FAL_SUBMISSION_UNCERTAIN",
        "The fal.ai image edit submission did not return a request_id. It was not automatically retried to avoid duplicate charges; please verify before submitting again.",
      );
    }

    const requestId = submittedRequestId.trim();
    await options.onSubmitted?.(requestId);
    await queue.subscribeToStatus(endpointId as never, {
      requestId,
      logs: options.logs,
      abortSignal: options.abortSignal,
    });
    return (await queue.result(endpointId as never, {
      requestId,
      abortSignal: options.abortSignal,
    })) as { data: unknown; requestId: string };
  };
}

export function getFalSubscribe(): FalSubscribeFn {
  const key = env.falKey;
  const client = getFalClientForKey(key);
  return createSingleAttemptFalSubscribe({
    key: key!,
    queue: client.queue,
  });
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
  return redactSecrets(message, {
    secrets: [env.falKey, env.cloudflareApiToken, env.cloudflareAccountId, env.authSecret, env.databaseUrl],
  });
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
      message: scrubErrorMessageForClient(err.message),
    };
  }

  if (err instanceof AgentRequestError || err instanceof ApiError) {
    const { status, detail, requestId } = extractUpstreamHttpDetail(err);
    const lower = detail.toLowerCase();

    if (status === 401) {
      const reason = detail && env.nodeEnv !== "production" ? ` (${detail})` : "";
      const setupHint =
        env.nodeEnv === "production"
          ? "Check the server FAL_KEY configuration."
          : "Verify that FAL_KEY in backend/.env is valid and not expired.";
      return {
        statusCode: 401,
        code: "FAL_AUTH_INVALID",
        requestId,
        message: `fal Agent API rejected FAL_KEY with HTTP 401${reason}. ${setupHint}`,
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
  httpRequestId?: string,
): void {
  const reqIdPart = httpRequestId
    ? ` httpRequestId=${httpRequestId}`
    : "";
  const upstreamIdPart = mapped.requestId ? ` requestId=${mapped.requestId}` : "";
  console.error(
    `[backend] ${context}: status=${mapped.statusCode} code=${mapped.code}${reqIdPart}${upstreamIdPart} message="${sanitizeErrorMessage(mapped.message)}"`,
  );
}

export interface DirectEditPersistenceHooks {
  onBeforeSubmit?: (metadata: PendingDirectEditMetadata) => void | Promise<void>;
  onSubmitted?: (
    requestId: string,
    metadata: PendingDirectEditMetadata,
  ) => void | Promise<void>;
  onStateChange?: (
    metadata: PendingDirectEditMetadata,
    snapshot: NormalizedAgentSnapshot,
  ) => void | Promise<void>;
}

export interface CreateTurnParams {
  conversationId: string;
  falConversationId: string;
  prompt: string;
  aspectRatio?: AspectRatioPreference;
  askWhenAmbiguous?: boolean;
  reviewBeforeGenerating?: boolean;
  falModel?: string;
  categoryHint?: ConversationCategoryHint;
  attachments?: ResolvedTurnAttachment[];
  idempotencyKey?: string;
  signal?: AbortSignal;
  directEditHooks?: DirectEditPersistenceHooks;
}

export interface FalAgentService {
  isVideoSupported?(): boolean;
  assertConfigured?(): void;
  abortConversationRuns?(conversationId: string): void;
  hasDirectEditRun?(responseId: string): boolean;
  getPendingDirectEdit?(responseId: string): PendingDirectEditMetadata | undefined;
  getDirectEditMetadata?(responseId: string): PendingDirectEditMetadata | undefined;
  restoreDirectEditRun?(
    metadata: PendingDirectEditMetadata,
    snapshot: NormalizedAgentSnapshot,
  ): void;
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
    options?: {
      idempotencyKey?: string;
      signal?: AbortSignal;
      directEditHooks?: DirectEditPersistenceHooks;
    },
  ): Promise<NormalizedAgentSnapshot>;
  cancelResponse(
    responseId: string,
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<NormalizedAgentSnapshot>;
  retrieveArtifact(artifactId: string, signal?: AbortSignal): Promise<NormalizedArtifact>;
}

const DEFAULT_DIRECT_EDIT_MAX_ENTRIES = 200;
const DEFAULT_DIRECT_EDIT_TTL_MS = 60 * 60 * 1000;

export interface CreateFalAgentServiceOptions {
  videoEnabled?: boolean;
  directEditMaxEntries?: number;
  directEditTtlMs?: number;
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
  submissionState: DirectEditSubmissionState;
  claimedAt?: string;
  submittedAt?: string;
  updatedAt?: string;
  falRequestId?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  hooks?: DirectEditPersistenceHooks;
  snapshot: NormalizedAgentSnapshot;
  cancelled: boolean;
  executionInFlight: boolean;
  abortController: AbortController;
  listeners: Set<() => void>;
  finishedAt?: number;
}

interface DirectEditArtifactEntry {
  artifact: NormalizedArtifact;
  conversationId: string;
  storedAt: number;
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
    if (typeof record.url === "string" && isAllowedArtifactMediaUrl(record.url)) {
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
  const directEditMaxEntries = Math.max(1, options.directEditMaxEntries ?? DEFAULT_DIRECT_EDIT_MAX_ENTRIES);
  const directEditTtlMs = Math.max(1, options.directEditTtlMs ?? DEFAULT_DIRECT_EDIT_TTL_MS);
  const directEditRuns = new Map<string, DirectEditRunState>();
  const directEditArtifacts = new Map<string, DirectEditArtifactEntry>();

  function isTerminalDirectEditRun(run: DirectEditRunState): boolean {
    return run.cancelled || run.snapshot.terminal;
  }

  function getActiveArtifactIds(): Set<string> {
    const protectedIds = new Set<string>();
    for (const run of directEditRuns.values()) {
      if (isTerminalDirectEditRun(run)) continue;
      for (const id of run.snapshot.finalArtifactIds) {
        protectedIds.add(id);
      }
      for (const artifact of run.snapshot.artifacts) {
        protectedIds.add(artifact.id);
      }
    }
    return protectedIds;
  }

  function pruneDirectEditCaches(now = Date.now()): void {
    // 1. Evict terminal runs past TTL; never evict active or waiting_for_input pending edits.
    for (const [responseId, run] of directEditRuns.entries()) {
      if (!isTerminalDirectEditRun(run)) continue;
      const finishedAt = run.finishedAt ?? now;
      if (now - finishedAt >= directEditTtlMs) {
        directEditRuns.delete(responseId);
      }
    }

    // 2. Bound total directEditRuns map size by evicting oldest terminal entries only.
    while (directEditRuns.size > directEditMaxEntries) {
      let oldestId: string | undefined;
      let oldestFinishedAt = Number.POSITIVE_INFINITY;
      for (const [responseId, run] of directEditRuns.entries()) {
        if (!isTerminalDirectEditRun(run)) continue;
        const finishedAt = run.finishedAt ?? now;
        if (finishedAt < oldestFinishedAt) {
          oldestFinishedAt = finishedAt;
          oldestId = responseId;
        }
      }
      if (!oldestId) break;
      directEditRuns.delete(oldestId);
    }

    // 3. Evict artifacts past TTL and bound map size, preserving artifacts referenced by active runs.
    const protectedArtifactIds = getActiveArtifactIds();
    for (const [artifactId, entry] of directEditArtifacts.entries()) {
      if (protectedArtifactIds.has(artifactId)) continue;
      if (now - entry.storedAt >= directEditTtlMs) {
        directEditArtifacts.delete(artifactId);
      }
    }
    while (directEditArtifacts.size > directEditMaxEntries) {
      let oldestArtifactId: string | undefined;
      let oldestStoredAt = Number.POSITIVE_INFINITY;
      for (const [artifactId, entry] of directEditArtifacts.entries()) {
        if (protectedArtifactIds.has(artifactId)) continue;
        if (entry.storedAt < oldestStoredAt) {
          oldestStoredAt = entry.storedAt;
          oldestArtifactId = artifactId;
        }
      }
      if (!oldestArtifactId) break;
      directEditArtifacts.delete(oldestArtifactId);
    }
  }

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
    if (run.snapshot.terminal && run.finishedAt === undefined) {
      run.finishedAt = Date.now();
      pruneDirectEditCaches(run.finishedAt);
    }
    notifyEditListeners(run);
  }

  function buildDirectEditMetadata(run: DirectEditRunState): PendingDirectEditMetadata {
    return {
      responseId: run.responseId,
      conversationId: run.conversationId,
      falConversationId: run.falConversationId,
      editModel: run.editModel,
      prompt: run.prompt,
      ...(run.aspectRatio ? { aspectRatio: run.aspectRatio } : {}),
      imageUrls: [...run.imageUrls],
      approvalRequestId: run.approvalRequestId,
      submissionState: run.submissionState,
      ...(run.claimedAt ? { claimedAt: run.claimedAt } : {}),
      ...(run.submittedAt ? { submittedAt: run.submittedAt } : {}),
      ...(run.updatedAt ? { updatedAt: run.updatedAt } : {}),
      ...(run.falRequestId ? { falRequestId: run.falRequestId } : {}),
      ...(run.lastErrorCode ? { lastErrorCode: run.lastErrorCode } : {}),
      ...(run.lastErrorMessage ? { lastErrorMessage: run.lastErrorMessage } : {}),
    };
  }

  function isUncertainDirectEditError(
    err: unknown,
    mapped: { statusCode: number; code: string },
    submitAttempted: boolean,
    hasRequestId: boolean,
  ): boolean {
    if (hasRequestId) return false;
    if (!submitAttempted) return false;
    if (mapped.code === "FAL_SUBMISSION_UNCERTAIN") return true;
    if (err instanceof ApiError) {
      return err.status === 500 || err.status === 502 || err.status === 503 || err.status === 504;
    }
    if (err instanceof Error && err.name === "AbortError") {
      return true;
    }
    return mapped.code === "FAL_NETWORK_ERROR" || mapped.code === "FAL_PROTOCOL_ERROR";
  }

  async function executeDirectEditRun(run: DirectEditRunState): Promise<void> {
    if (
      run.cancelled ||
      run.snapshot.terminal ||
      run.executionInFlight ||
      run.submissionState === "submitted" ||
      run.submissionState === "submission_uncertain" ||
      run.submissionState === "completed" ||
      run.submissionState === "failed" ||
      run.submissionState === "cancelled"
    ) {
      return;
    }
    run.executionInFlight = true;
    const nowIso = new Date().toISOString();
    run.submissionState = "submitting";
    run.claimedAt = run.claimedAt ?? nowIso;
    run.updatedAt = nowIso;

    try {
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

      let beforeSubmitPersisted = false;
      let submitAttempted = false;

      const persistBeforeSubmit = async () => {
        if (beforeSubmitPersisted) return;
        if (!isAuthorizedFalEditModel(run.editModel)) {
          throw new HttpError(
            403,
            "FAL_MODEL_NOT_AUTHORIZED",
            `Model "${run.editModel}" is not authorized for direct image editing.`,
          );
        }
        beforeSubmitPersisted = true;
        run.updatedAt = new Date().toISOString();
        await run.hooks?.onBeforeSubmit?.(buildDirectEditMetadata(run));
        submitAttempted = true;
      };

      const persistSubmitted = async (requestId: string) => {
        if (!requestId || run.falRequestId === requestId) return;
        run.falRequestId = requestId;
        run.submissionState = "submitted";
        const ts = new Date().toISOString();
        run.submittedAt = run.submittedAt ?? ts;
        run.updatedAt = ts;
        await run.hooks?.onSubmitted?.(requestId, buildDirectEditMetadata(run));
      };

      try {
        const subscribe = resolveSubscribeProvider();
        await persistBeforeSubmit();
        if (run.cancelled) {
          run.submissionState = "cancelled";
          run.updatedAt = new Date().toISOString();
          await run.hooks?.onStateChange?.(buildDirectEditMetadata(run), run.snapshot);
          return;
        }
        const result = await subscribe(run.editModel, {
          input: buildDirectEditInput(run.editModel, run.prompt, run.imageUrls, run.aspectRatio),
          abortSignal: run.abortController.signal,
          logs: true,
          onBeforeSubmit: persistBeforeSubmit,
          onSubmitted: persistSubmitted,
        });

        if (result.requestId && !run.falRequestId) {
          await persistSubmitted(result.requestId);
        }

        if (run.cancelled) {
          await run.hooks?.onStateChange?.(buildDirectEditMetadata(run), run.snapshot);
          return;
        }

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
        const storedAt = Date.now();
        directEditArtifacts.set(artifactId, {
          artifact,
          conversationId: run.conversationId,
          storedAt,
        });
        pruneDirectEditCaches(storedAt);

        const durationMs = Math.max(1, Date.now() - startedAt);
        run.submissionState = "completed";
        run.updatedAt = new Date().toISOString();
        run.lastErrorCode = undefined;
        run.lastErrorMessage = undefined;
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
        await run.hooks?.onStateChange?.(buildDirectEditMetadata(run), run.snapshot);
      } catch (err) {
        if (run.cancelled) {
          if (submitAttempted && !run.falRequestId) {
            run.submissionState = "submission_uncertain";
            run.lastErrorCode = "FAL_SUBMISSION_UNCERTAIN";
            run.lastErrorMessage = FAL_SUBMISSION_UNCERTAIN_MESSAGE;
          }
          run.updatedAt = new Date().toISOString();
          await run.hooks?.onStateChange?.(buildDirectEditMetadata(run), run.snapshot);
          return;
        }
        const mapped = mapSdkError(err);
        const uncertain = isUncertainDirectEditError(
          err,
          mapped,
          submitAttempted,
          Boolean(run.falRequestId),
        );
        const errorCode = uncertain ? "FAL_SUBMISSION_UNCERTAIN" : mapped.code;
        const errorMessage = uncertain ? FAL_SUBMISSION_UNCERTAIN_MESSAGE : mapped.message;
        logSafeAgentError(`Direct fal image edit (${run.editModel})`, {
          ...mapped,
          code: errorCode,
          message: errorMessage,
        });
        const durationMs = Math.max(1, Date.now() - startedAt);

        // Preserve `submitted` + `falRequestId` if fal already accepted the job and polling failed later.
        run.submissionState = run.falRequestId
          ? "submitted"
          : uncertain
            ? "submission_uncertain"
            : "failed";
        run.lastErrorCode = errorCode;
        run.lastErrorMessage = errorMessage;
        run.updatedAt = new Date().toISOString();

        updateEditSnapshot(run, {
          status: "failed",
          phase: "finished",
          outputText: "",
          operations: [
            {
              ...runningOp,
              status: "failed",
              error: { code: errorCode, message: errorMessage },
              progress: {
                completed: 1,
                total: 2,
                message: uncertain ? "Submission uncertain" : "Failed",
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
          error: { code: errorCode, message: errorMessage },
          stopped: true,
          terminal: true,
        });
        await run.hooks?.onStateChange?.(buildDirectEditMetadata(run), run.snapshot);
      }
    } finally {
      run.executionInFlight = false;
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
        if (!isAllowedArtifactMediaUrl(attachment.falStorageUrl)) {
          throw new HttpError(
            400,
            "INVALID_ATTACHMENT",
            "Cached attachment storage URL references a disallowed host or protocol.",
          );
        }
        imageUrls.push(attachment.falStorageUrl);
        continue;
      }

      if (attachment.buffer) {
        const uploadFn = storageUploadProvider();
        const blobBytes = new Uint8Array(attachment.buffer);
        const uploadedUrl = await uploadFn(new Blob([blobBytes], { type: attachment.mimeType }));
        if (typeof uploadedUrl !== "string" || !isAllowedArtifactMediaUrl(uploadedUrl)) {
          throw new HttpError(
            502,
            "INVALID_MEDIA_URL",
            "Media storage returned an invalid or disallowed upload URL.",
          );
        }
        attachment.onFalStorageUrl?.(uploadedUrl);
        imageUrls.push(uploadedUrl);
        continue;
      }

      if (
        attachment.kind === "artifact" &&
        attachment.fileUrl &&
        isAllowedArtifactMediaUrl(attachment.fileUrl) &&
        !isUrlExpiredOrExpiring(attachment.urlExpiresAt)
      ) {
        imageUrls.push(attachment.fileUrl);
        continue;
      }

      if (attachment.kind === "artifact" && attachment.artifactId) {
        const cached = directEditArtifacts.get(attachment.artifactId)?.artifact;
        const fileIdx = attachment.fileIndex ?? 0;
        const cachedUrl = cached?.files[fileIdx]?.url;
        if (cachedUrl && isAllowedArtifactMediaUrl(cachedUrl)) {
          imageUrls.push(cachedUrl);
          continue;
        }
        const refreshed = await agent.artifacts.retrieve(attachment.artifactId, { signal });
        const refreshedUrl = refreshed.files?.[fileIdx]?.url;
        if (!refreshedUrl || !isAllowedArtifactMediaUrl(refreshedUrl)) {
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
          submissionState: "pending",
          updatedAt: new Date().toISOString(),
          hooks: params.directEditHooks,
          snapshot: initialSnapshot,
          cancelled: false,
          executionInFlight: false,
          abortController: new AbortController(),
          listeners: new Set(),
        };
        pruneDirectEditCaches();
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
          if (mediaUrl && !isAllowedArtifactMediaUrl(mediaUrl)) {
            throw new HttpError(
              400,
              "INVALID_ATTACHMENT",
              "Cached attachment storage URL references a disallowed host or protocol.",
            );
          }
          if (!mediaUrl) {
            if (!attachment.buffer) {
              throw new HttpError(400, "INVALID_ATTACHMENT", "Attached file payload is unavailable.");
            }
            const uploadFn = storageUploadProvider();
            mediaUrl = await uploadFn(
              new Blob([new Uint8Array(attachment.buffer)], { type: attachment.mimeType }),
            );
            if (typeof mediaUrl !== "string" || !isAllowedArtifactMediaUrl(mediaUrl)) {
              throw new HttpError(
                502,
                "INVALID_MEDIA_URL",
                "Media storage returned an invalid or disallowed upload URL.",
              );
            }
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
      answerOptions: {
        idempotencyKey?: string;
        signal?: AbortSignal;
        directEditHooks?: DirectEditPersistenceHooks;
      } = {},
    ): Promise<NormalizedAgentSnapshot> {
      const directRun = directEditRuns.get(responseId);
      if (directRun) {
        if (directRun.executionInFlight) {
          throw new HttpError(
            409,
            "INPUT_REQUEST_NOT_PENDING",
            "This image edit is already executing.",
          );
        }
        if (
          directRun.submissionState === "submitting" ||
          directRun.submissionState === "submitted" ||
          directRun.submissionState === "submission_uncertain"
        ) {
          throw new HttpError(
            409,
            "FAL_SUBMISSION_UNCERTAIN",
            FAL_SUBMISSION_UNCERTAIN_MESSAGE,
          );
        }

        if (
          directRun.cancelled ||
          directRun.snapshot.terminal ||
          directRun.snapshot.status === "completed" ||
          directRun.snapshot.status === "failed" ||
          directRun.snapshot.status === "cancelled" ||
          directRun.submissionState !== "pending"
        ) {
          throw new HttpError(
            409,
            "INPUT_REQUEST_NOT_PENDING",
            "This image edit approval request is no longer pending.",
          );
        }

        const targetReq = directRun.snapshot.pendingInputs.find(
          (req) => req.id === input.inputRequestId,
        );
        if (
          input.inputRequestId !== directRun.approvalRequestId ||
          !targetReq ||
          targetReq.kind !== "approval" ||
          targetReq.status !== "pending"
        ) {
          throw new HttpError(
            409,
            "INPUT_REQUEST_NOT_PENDING",
            "Approval request was not found or is no longer pending.",
          );
        }

        if (input.answer.kind !== "approval") {
          throw new HttpError(400, "INVALID_ANSWER_KIND", "Expected approval decision.");
        }

        if (answerOptions.directEditHooks) {
          directRun.hooks = answerOptions.directEditHooks;
        }

        const approvalDecision = input.answer.decision;
        const updatedInputs = directRun.snapshot.pendingInputs.map((req) =>
          req.id === input.inputRequestId
            ? {
                ...req,
                status:
                  approvalDecision === "approve"
                    ? ("answered" as const)
                    : ("rejected" as const),
              }
            : req,
        );

        if (approvalDecision === "reject") {
          directRun.submissionState = "cancelled";
          directRun.updatedAt = new Date().toISOString();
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
          await directRun.hooks?.onStateChange?.(
            buildDirectEditMetadata(directRun),
            directRun.snapshot,
          );
          return directRun.snapshot;
        }

        directRun.submissionState = "submitting";
        const claimTs = new Date().toISOString();
        directRun.claimedAt = directRun.claimedAt ?? claimTs;
        directRun.updatedAt = claimTs;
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
        directRun.finishedAt = directRun.finishedAt ?? Date.now();
        if (directRun.submissionState === "pending") {
          directRun.submissionState = "cancelled";
        } else if (directRun.submissionState === "submitting" && !directRun.falRequestId) {
          directRun.submissionState = "submission_uncertain";
          directRun.lastErrorCode = "FAL_SUBMISSION_UNCERTAIN";
          directRun.lastErrorMessage = FAL_SUBMISSION_UNCERTAIN_MESSAGE;
        }
        directRun.updatedAt = new Date().toISOString();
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
        return directArtifact.artifact;
      }
      const agent = clientProvider();
      const artifact = await agent.artifacts.retrieve(artifactId, { signal });
      return normalizeArtifact(artifact);
    },

    abortConversationRuns(conversationId: string): void {
      for (const [responseId, run] of directEditRuns.entries()) {
        if (run.conversationId !== conversationId) continue;
        run.cancelled = true;
        run.finishedAt = run.finishedAt ?? Date.now();
        run.abortController.abort();
        notifyEditListeners(run);
        directEditRuns.delete(responseId);
      }
      for (const [artifactId, entry] of directEditArtifacts.entries()) {
        if (entry.conversationId === conversationId) {
          directEditArtifacts.delete(artifactId);
        }
      }
    },

    hasDirectEditRun(responseId: string): boolean {
      const run = directEditRuns.get(responseId);
      return Boolean(run && !run.cancelled && !run.snapshot.terminal);
    },

    getPendingDirectEdit(responseId: string): PendingDirectEditMetadata | undefined {
      const run = directEditRuns.get(responseId);
      if (
        !run ||
        run.cancelled ||
        run.snapshot.terminal ||
        run.executionInFlight ||
        run.submissionState !== "pending"
      ) {
        return undefined;
      }
      if (
        run.snapshot.pendingInputs.some(
          (req) => req.kind === "approval" && req.status !== "pending",
        )
      ) {
        return undefined;
      }
      return buildDirectEditMetadata(run);
    },

    getDirectEditMetadata(responseId: string): PendingDirectEditMetadata | undefined {
      const run = directEditRuns.get(responseId);
      if (!run) {
        return undefined;
      }
      return buildDirectEditMetadata(run);
    },

    restoreDirectEditRun(
      metadata: PendingDirectEditMetadata,
      snapshot: NormalizedAgentSnapshot,
    ): void {
      if (directEditRuns.has(metadata.responseId)) {
        return;
      }
      const submissionState = metadata.submissionState ?? "pending";
      if (
        submissionState === "submitting" ||
        submissionState === "submitted" ||
        submissionState === "submission_uncertain"
      ) {
        throw new HttpError(
          409,
          "FAL_SUBMISSION_UNCERTAIN",
          FAL_SUBMISSION_UNCERTAIN_MESSAGE,
        );
      }
      if (submissionState !== "pending" || snapshot.terminal) {
        throw new HttpError(
          409,
          "INPUT_REQUEST_NOT_PENDING",
          "This image edit approval request is no longer pending.",
        );
      }
      const validatedModel = resolveAuthorizedFalEditModel(metadata.editModel);
      const allValid =
        metadata.imageUrls.length > 0 &&
        metadata.imageUrls.every((u) => typeof u === "string" && isAllowedArtifactMediaUrl(u));
      if (!allValid) {
        throw new HttpError(
          400,
          "INVALID_ATTACHMENT",
          "Restored image edit inputs are unavailable or reference a disallowed host. Please attach the image and retry.",
        );
      }
      const validUrls = [...metadata.imageUrls];
      pruneDirectEditCaches();
      directEditRuns.set(metadata.responseId, {
        responseId: metadata.responseId,
        conversationId: metadata.conversationId,
        falConversationId: metadata.falConversationId,
        editModel: validatedModel,
        prompt: metadata.prompt,
        aspectRatio: metadata.aspectRatio,
        imageUrls: validUrls,
        approvalRequestId: metadata.approvalRequestId,
        submissionState: "pending",
        claimedAt: metadata.claimedAt,
        submittedAt: metadata.submittedAt,
        updatedAt: metadata.updatedAt ?? new Date().toISOString(),
        falRequestId: metadata.falRequestId,
        lastErrorCode: metadata.lastErrorCode,
        lastErrorMessage: metadata.lastErrorMessage,
        snapshot: structuredClone(snapshot),
        cancelled: false,
        executionInFlight: false,
        abortController: new AbortController(),
        listeners: new Set(),
      });
    },
  };
}

export const defaultFalAgentService = createFalAgentService();
