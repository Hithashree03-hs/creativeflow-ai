import type {
  AgentAuthStatus,
  AnswerSubmissionInput,
  AspectRatioPreference,
  AttachmentRef,
  AuthSessionResponse,
  CategoryFilter,
  ChatMessage,
  ConversationDetail,
  ConversationSummary,
  ExecutionMode,
  HealthStatus,
  LiveProvider,
  MessageAttachment,
  NormalizedAgentSnapshot,
} from "../types/chat";

const rawApiBase = (import.meta.env.VITE_API_BASE_URL ?? "").trim().replace(/\/+$/, "");
const API_BASE = rawApiBase || "/api";

const AUTH_TOKEN_STORAGE_KEY = "creativeflow_auth_token";
let inMemoryAuthToken: string | null = null;
let unauthorizedHandler: ((reason?: string) => void) | null = null;

export function getAuthToken(): string | null {
  try {
    return window.sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    return inMemoryAuthToken;
  }
}

export function setAuthToken(token: string | null): void {
  try {
    if (token) {
      window.sessionStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
    inMemoryAuthToken = token;
  } catch {
    inMemoryAuthToken = token;
  }
}

export function setOnUnauthorizedHandler(handler: ((reason?: string) => void) | null): void {
  unauthorizedHandler = handler;
}

/**
 * Resolves backend-hosted /api asset paths cleanly for both local Vite proxy
 * (/api/...) and cross-origin production deployments (VITE_API_BASE_URL).
 */
export function resolveMediaUrl(rawUrl: string): string {
  if (!rawUrl.startsWith("/api/")) {
    return rawUrl;
  }
  if (API_BASE === "/api") {
    return rawUrl;
  }
  if (API_BASE.endsWith("/api")) {
    return `${API_BASE}${rawUrl.slice(4)}`;
  }
  return `${API_BASE}${rawUrl}`;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "ApiClientError";
  }
}

// 401 error codes that originate from upstream AI providers, login credential checks,
// or signed media URLs rather than an expired/invalid evaluator session.
const PROVIDER_AUTH_401_CODES = new Set(["FAL_AUTH_INVALID", "CLOUDFLARE_AUTH_INVALID"]);
const NON_SESSION_401_CODES = new Set([
  ...PROVIDER_AUTH_401_CODES,
  "INVALID_CREDENTIALS",
  "MEDIA_URL_EXPIRED",
]);

function extractErrorFields(payload: unknown): { code?: string; message?: string } {
  if (!payload || typeof payload !== "object" || !("error" in payload)) {
    return {};
  }
  const err = (payload as { error?: { code?: unknown; message?: unknown } }).error;
  return {
    code: typeof err?.code === "string" ? err.code : undefined,
    message: typeof err?.message === "string" ? err.message : undefined,
  };
}

async function parseErrorResponse(
  response: Response,
  options: { triggerUnauthorizedHandler?: boolean } = {},
): Promise<ApiClientError> {
  let code = `HTTP_${response.status}`;
  let message = `Request failed with status ${response.status}`;

  try {
    const data = await response.json();
    const extracted = extractErrorFields(data);
    code = extracted.code ?? code;
    message = extracted.message ?? message;
  } catch {
    // Keep default HTTP error status fallback.
  }

  if (
    response.status === 401 &&
    options.triggerUnauthorizedHandler !== false &&
    !NON_SESSION_401_CODES.has(code)
  ) {
    setAuthToken(null);
    unauthorizedHandler?.(message);
  }

  return new ApiClientError(response.status, code, message);
}

async function parseProviderAuthStatus(
  response: Response,
  fallbackMessage: string,
): Promise<AgentAuthStatus> {
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  const { code: errorCode, message: errorMessage } = extractErrorFields(payload);

  if (response.status === 401 && (!errorCode || !PROVIDER_AUTH_401_CODES.has(errorCode))) {
    const message = errorMessage ?? `Request failed with status ${response.status}`;
    setAuthToken(null);
    unauthorizedHandler?.(message);
    throw new ApiClientError(401, errorCode ?? "HTTP_401", message);
  }

  if (payload && typeof payload === "object" && "authenticated" in payload) {
    return payload as AgentAuthStatus;
  }

  return {
    authenticated: false,
    error: {
      code: errorCode ?? `HTTP_${response.status}`,
      message: errorMessage ?? fallbackMessage,
    },
  };
}

async function authorizedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = getAuthToken();
  const headers = new Headers(init.headers);
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
  });
}

export async function loginEvaluator(
  username: string,
  password: string,
  signal?: AbortSignal,
): Promise<AuthSessionResponse> {
  const response = await fetch(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
    signal,
  });

  if (!response.ok) {
    throw await parseErrorResponse(response, { triggerUnauthorizedHandler: false });
  }

  const data = (await response.json()) as AuthSessionResponse;
  if (data.token) {
    setAuthToken(data.token);
  }
  return data;
}

export async function logoutEvaluator(): Promise<void> {
  try {
    await authorizedFetch("/auth/logout", {
      method: "POST",
    });
  } catch {
    // Ignore network errors while clearing local session token.
  } finally {
    setAuthToken(null);
  }
}

export async function fetchAuthSession(signal?: AbortSignal): Promise<AuthSessionResponse> {
  const response = await authorizedFetch("/auth/me", { signal });
  if (!response.ok) {
    throw await parseErrorResponse(response, { triggerUnauthorizedHandler: false });
  }
  return (await response.json()) as AuthSessionResponse;
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthStatus> {
  const response = await authorizedFetch("/health/status", { signal });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return (await response.json()) as HealthStatus;
}

export async function fetchAgentAuthStatus(signal?: AbortSignal): Promise<AgentAuthStatus> {
  const response = await authorizedFetch("/health/agent", { signal });
  return parseProviderAuthStatus(
    response,
    `Agent authentication check failed with status ${response.status}.`,
  );
}

export async function fetchCloudflareAuthStatus(signal?: AbortSignal): Promise<AgentAuthStatus> {
  const response = await authorizedFetch("/health/cloudflare", { signal });
  return parseProviderAuthStatus(
    response,
    `Cloudflare Workers AI check failed with status ${response.status}.`,
  );
}

export async function listConversations(signal?: AbortSignal): Promise<ConversationSummary[]> {
  const response = await authorizedFetch("/conversations", { signal });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  const data = (await response.json()) as { conversations: ConversationSummary[] };
  return data.conversations;
}

export async function createConversation(
  input: {
    title?: string;
    categoryHint?: CategoryFilter;
    mode?: ExecutionMode;
    provider?: LiveProvider;
  } = {},
  signal?: AbortSignal,
): Promise<ConversationDetail> {
  const response = await authorizedFetch("/conversations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  const data = (await response.json()) as { conversation: ConversationDetail };
  return data.conversation;
}

export async function getConversation(
  conversationId: string,
  options: { sync?: boolean; signal?: AbortSignal } = {},
): Promise<ConversationDetail> {
  const suffix = options.sync ? "?sync=true" : "";
  const response = await authorizedFetch(
    `/conversations/${encodeURIComponent(conversationId)}${suffix}`,
    {
      signal: options.signal,
    },
  );
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  const data = (await response.json()) as { conversation: ConversationDetail };
  return data.conversation;
}

export async function updateConversationCategory(
  conversationId: string,
  categoryHint: CategoryFilter,
): Promise<ConversationDetail> {
  const response = await authorizedFetch(`/conversations/${encodeURIComponent(conversationId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ categoryHint }),
  });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  const data = (await response.json()) as { conversation: ConversationDetail };
  return data.conversation;
}

export async function deleteConversation(conversationId: string): Promise<void> {
  const response = await authorizedFetch(`/conversations/${encodeURIComponent(conversationId)}`, {
    method: "DELETE",
  });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
}

export async function cancelResponse(responseId: string): Promise<{
  assistantMessageId: string;
  snapshot: NormalizedAgentSnapshot;
}> {
  const response = await authorizedFetch(`/responses/${encodeURIComponent(responseId)}/cancel`, {
    method: "POST",
  });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return (await response.json()) as {
    assistantMessageId: string;
    snapshot: NormalizedAgentSnapshot;
  };
}

export function isSignedMediaUrlExpiredOrExpiring(
  rawUrl: string | undefined,
  bufferSeconds = 15,
): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    const expParam = parsed.searchParams.get("exp");
    if (!expParam) return false;
    const expNum = Number(expParam);
    if (!Number.isFinite(expNum) || expNum <= 0) return true;
    return expNum <= Math.floor(Date.now() / 1000) + bufferSeconds;
  } catch {
    return false;
  }
}

export async function refreshMediaUrls(
  params: {
    conversationId: string;
    artifactId?: string;
    uploadId?: string;
    fileIndex?: number;
  },
  signal?: AbortSignal,
): Promise<{ previewUrl: string; downloadUrl?: string }> {
  const response = await authorizedFetch("/media/refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal,
  });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return (await response.json()) as { previewUrl: string; downloadUrl?: string };
}

export async function uploadMediaAttachment(
  conversationId: string,
  file: File,
  signal?: AbortSignal,
): Promise<MessageAttachment> {
  const params = new URLSearchParams({ conversationId });
  const response = await authorizedFetch(`/media/upload?${params.toString()}`, {
    method: "POST",
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      "X-Filename": encodeURIComponent(file.name || "upload"),
    },
    body: file,
    signal,
  });

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  const data = (await response.json()) as { attachment: MessageAttachment };
  return data.attachment;
}

export type SseConversationPayload = {
  conversationId: string;
  falConversationId: string;
  title: string;
  userMessage: ChatMessage;
  assistantMessageId: string;
};

export type SseSnapshotPayload = {
  assistantMessageId: string;
  snapshot: NormalizedAgentSnapshot;
};

export type SseErrorPayload = {
  code?: string;
  message?: string;
  assistantMessageId?: string;
  responseId?: string;
};

export interface SseStreamHandlers {
  onConversation?: (payload: SseConversationPayload) => void;
  onSnapshot?: (payload: SseSnapshotPayload) => void;
  onDone?: (payload: SseSnapshotPayload) => void;
  onError?: (payload: SseErrorPayload) => void;
}

async function consumeSseResponse(response: Response, handlers: SseStreamHandlers): Promise<void> {
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  if (!response.body) {
    throw new ApiClientError(502, "EMPTY_STREAM", "Server returned an empty response stream.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const processFrame = (rawFrame: string) => {
    const lines = rawFrame.split("\n");
    let eventName = "message";
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join("\n");
    const parsed = JSON.parse(rawData) as unknown;

    switch (eventName) {
      case "conversation":
        handlers.onConversation?.(parsed as SseConversationPayload);
        break;
      case "snapshot":
        handlers.onSnapshot?.(parsed as SseSnapshotPayload);
        break;
      case "done":
        handlers.onDone?.(parsed as SseSnapshotPayload);
        break;
      case "error":
        handlers.onError?.(parsed as SseErrorPayload);
        break;
      default:
        break;
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true }).replace(/\r\n|\r/g, "\n");

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (frame.trim().length > 0) {
          processFrame(frame);
        }
        boundary = buffer.indexOf("\n\n");
      }
    }

    if (buffer.trim().length > 0) {
      processFrame(buffer);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function sendMessageStream(
  conversationId: string,
  input: {
    prompt: string;
    aspectRatio?: AspectRatioPreference;
    askWhenAmbiguous?: boolean;
    reviewBeforeGenerating?: boolean;
    mode?: ExecutionMode;
    provider?: LiveProvider;
    falModel?: string;
    attachments?: AttachmentRef[];
    idempotencyKey?: string;
  },
  handlers: SseStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const response = await authorizedFetch(`/conversations/${encodeURIComponent(conversationId)}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(input),
    signal,
  });

  await consumeSseResponse(response, handlers);
}

export async function submitAnswerStream(
  responseId: string,
  input: {
    inputRequestId: string;
    answer: AnswerSubmissionInput;
    idempotencyKey?: string;
  },
  handlers: SseStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const response = await authorizedFetch(`/responses/${encodeURIComponent(responseId)}/answer`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(input),
    signal,
  });

  await consumeSseResponse(response, handlers);
}

export async function reconnectResponseStream(
  responseId: string,
  handlers: SseStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const response = await authorizedFetch(`/responses/${encodeURIComponent(responseId)}/stream`, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
    },
    signal,
  });

  await consumeSseResponse(response, handlers);
}
