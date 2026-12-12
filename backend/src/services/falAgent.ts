import { randomUUID } from "node:crypto";
import {
  AgentProtocolError,
  AgentRequestError,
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

function extractSafeUpstreamDetail(err: AgentRequestError): {
  detail: string;
  requestId?: string;
} {
  const cause = err.cause;
  let detail = err.message || "";
  let requestId: string | undefined;

  if (cause && typeof cause === "object") {
    if ("requestId" in cause && typeof cause.requestId === "string" && cause.requestId.trim()) {
      requestId = cause.requestId.trim();
    }
    if ("body" in cause && cause.body && typeof cause.body === "object") {
      const body = cause.body as Record<string, unknown>;
      const nestedError =
        body.error && typeof body.error === "object"
          ? (body.error as Record<string, unknown>)
          : undefined;
      const candidate =
        (nestedError && typeof nestedError.message === "string" && nestedError.message) ||
        (typeof body.detail === "string" && body.detail) ||
        (typeof body.message === "string" && body.message);
      if (candidate && candidate.trim()) {
        detail = candidate.trim();
      }
    }
  }

  return {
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

  if (err instanceof AgentRequestError) {
    const { detail, requestId } = extractSafeUpstreamDetail(err);
    const lower = detail.toLowerCase();

    if (err.status === 401) {
      const reason = detail ? ` (${detail})` : "";
      return {
        statusCode: 401,
        code: "FAL_AUTH_INVALID",
        requestId,
        message: `fal Agent API rejected FAL_KEY with HTTP 401${reason}. Verify that FAL_KEY in backend/.env is valid and not expired.`,
      };
    }

    if (err.status === 403) {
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

    if (err.status === 402) {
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

    if (err.status === 429) {
      return {
        statusCode: 429,
        code: "FAL_RATE_LIMITED",
        requestId,
        message: "fal Agent API rate limit reached (HTTP 429). Please wait briefly and retry.",
      };
    }

    if (
      err.status === undefined &&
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
      statusCode: err.status && err.status >= 400 && err.status < 600 ? err.status : 502,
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
  console.error(`[backend] ${context}: status=${mapped.statusCode} code=${mapped.code}${reqIdPart} message="${mapped.message}"`);
}

export interface CreateTurnParams {
  conversationId: string;
  falConversationId: string;
  prompt: string;
  aspectRatio?: AspectRatioPreference;
  askWhenAmbiguous?: boolean;
  reviewBeforeGenerating?: boolean;
  attachments?: ResolvedTurnAttachment[];
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface FalAgentService {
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

export function createFalAgentService(
  clientProvider: () => AgentClient = getFalAgentClient,
  storageUploadProvider: () => StorageUploadFn = getFalStorageUpload,
): FalAgentService {
  return {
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
      const hasOverrides =
        params.aspectRatio !== undefined || params.reviewBeforeGenerating !== undefined;

      const falConfig: NonNullable<AgentRequest["fal"]> = {};
      if (params.askWhenAmbiguous) {
        falConfig.on_ambiguity = "ask";
      }
      if (hasOverrides) {
        falConfig.generation_settings_overrides = {
          ...(params.aspectRatio ? { preferences: { aspect_ratio: params.aspectRatio } } : {}),
          ...(params.reviewBeforeGenerating !== undefined
            ? { reviewBeforeGenerating: params.reviewBeforeGenerating }
            : {}),
        };
      }

      let requestInput: AgentRequest["input"] = params.prompt;
      if (params.attachments && params.attachments.length > 0) {
        const contentItems: AgentInputContent[] = [];
        for (const attachment of params.attachments) {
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
              throw new HttpError(
                400,
                "INVALID_ATTACHMENT",
                "Attached file payload is unavailable.",
              );
            }
            const uploadFn = storageUploadProvider();
            const blobBytes = new Uint8Array(attachment.buffer);
            mediaUrl = await uploadFn(new Blob([blobBytes], { type: attachment.mimeType }));
            attachment.onFalStorageUrl?.(mediaUrl);
          }

          if (attachment.mediaType === "image") {
            contentItems.push({
              type: "input_image",
              image_url: mediaUrl,
            });
          } else {
            contentItems.push({
              type: "input_file",
              file_url: mediaUrl,
              mime_type: attachment.mimeType,
            });
          }
        }

        contentItems.push({
          type: "input_text",
          text: params.prompt,
        });

        requestInput = [
          {
            role: "user",
            content: contentItems,
          },
        ];
      }

      const request: AgentRequest = {
        input: requestInput,
        conversation: params.falConversationId,
        ...(Object.keys(falConfig).length > 0 ? { fal: falConfig } : {}),
      };

      const view = await agent.responses.create(request, {
        idempotencyKey: params.idempotencyKey ?? randomUUID(),
        signal: params.signal,
      });

      return normalizeResponseView(view, params.conversationId);
    },

    async *streamResponse(
      responseId: string,
      conversationId: string,
      options: { signal?: AbortSignal; maxReconnects?: number; reconnectDelayMs?: number } = {},
    ): AsyncGenerator<NormalizedAgentSnapshot> {
      const agent = clientProvider();
      const stream = agent.responses.stream(responseId, {
        signal: options.signal,
        maxReconnects: options.maxReconnects ?? 3,
        reconnectDelayMs: options.reconnectDelayMs ?? 500,
      });

      for await (const view of stream) {
        yield normalizeResponseView(view, conversationId);
      }
    },

    async retrieveResponse(
      responseId: string,
      conversationId: string,
      signal?: AbortSignal,
    ): Promise<NormalizedAgentSnapshot> {
      const agent = clientProvider();
      const view = await agent.responses.retrieve(responseId, { signal });
      return normalizeResponseView(view, conversationId);
    },

    async answerInputRequest(
      responseId: string,
      conversationId: string,
      input: { inputRequestId: string; answer: AnswerSubmissionInput },
      options: { idempotencyKey?: string; signal?: AbortSignal } = {},
    ): Promise<NormalizedAgentSnapshot> {
      const agent = clientProvider();
      const view = await agent.responses.answer(
        responseId,
        {
          input_request_id: input.inputRequestId,
          answer: toSdkAnswer(input.answer),
        },
        {
          idempotencyKey: options.idempotencyKey ?? randomUUID(),
          signal: options.signal,
        },
      );
      return normalizeResponseView(view, conversationId);
    },

    async cancelResponse(
      responseId: string,
      conversationId: string,
      signal?: AbortSignal,
    ): Promise<NormalizedAgentSnapshot> {
      const agent = clientProvider();
      const view = await agent.responses.cancel(responseId, {
        idempotencyKey: randomUUID(),
        signal,
      });
      return normalizeResponseView(view, conversationId);
    },

    async retrieveArtifact(artifactId: string, signal?: AbortSignal): Promise<NormalizedArtifact> {
      const agent = clientProvider();
      const artifact = await agent.artifacts.retrieve(artifactId, { signal });
      return normalizeArtifact(artifact);
    },
  };
}

export const defaultFalAgentService = createFalAgentService();
