import type {
  AgentAuthStatus,
  AnswerSubmissionInput,
  AspectRatioPreference,
  AttachmentRef,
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

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  try {
    const data = (await response.json()) as {
      error?: { code?: string; message?: string };
    };
    const code = data.error?.code ?? `HTTP_${response.status}`;
    const message = data.error?.message ?? `Request failed with status ${response.status}`;
    return new ApiClientError(response.status, code, message);
  } catch {
    return new ApiClientError(
      response.status,
      `HTTP_${response.status}`,
      `Request failed with status ${response.status}`,
    );
  }
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthStatus> {
  const response = await fetch(`${API_BASE}/health`, { signal });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  return (await response.json()) as HealthStatus;
}

export async function fetchAgentAuthStatus(signal?: AbortSignal): Promise<AgentAuthStatus> {
  const response = await fetch(`${API_BASE}/health/agent`, { signal });
  try {
    return (await response.json()) as AgentAuthStatus;
  } catch {
    return {
      authenticated: false,
      error: {
        code: `HTTP_${response.status}`,
        message: `Agent authentication check failed with status ${response.status}.`,
      },
    };
  }
}

export async function fetchCloudflareAuthStatus(signal?: AbortSignal): Promise<AgentAuthStatus> {
  const response = await fetch(`${API_BASE}/health/cloudflare`, { signal });
  try {
    return (await response.json()) as AgentAuthStatus;
  } catch {
    return {
      authenticated: false,
      error: {
        code: `HTTP_${response.status}`,
        message: `Cloudflare Workers AI check failed with status ${response.status}.`,
      },
    };
  }
}

export async function listConversations(signal?: AbortSignal): Promise<ConversationSummary[]> {
  const response = await fetch(`${API_BASE}/conversations`, { signal });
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
  const response = await fetch(`${API_BASE}/conversations`, {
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
  const response = await fetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}${suffix}`, {
    signal: options.signal,
  });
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
  const response = await fetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}`, {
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
  const response = await fetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}`, {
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
  const response = await fetch(`${API_BASE}/responses/${encodeURIComponent(responseId)}/cancel`, {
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

export function getMediaDownloadUrl(
  conversationId: string,
  artifactId: string,
  fileIndex = 0,
): string {
  const params = new URLSearchParams({
    conversationId,
    artifactId,
    fileIndex: String(fileIndex),
  });
  return `${API_BASE}/media/download?${params.toString()}`;
}

export async function uploadMediaAttachment(
  conversationId: string,
  file: File,
  signal?: AbortSignal,
): Promise<MessageAttachment> {
  const params = new URLSearchParams({ conversationId });
  const response = await fetch(`${API_BASE}/media/upload?${params.toString()}`, {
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
    provider?: LiveProvider;
    falModel?: string;
    attachments?: AttachmentRef[];
    idempotencyKey?: string;
  },
  handlers: SseStreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}/messages`, {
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
  const response = await fetch(`${API_BASE}/responses/${encodeURIComponent(responseId)}/answer`, {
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
  const response = await fetch(`${API_BASE}/responses/${encodeURIComponent(responseId)}/stream`, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
    },
    signal,
  });

  await consumeSseResponse(response, handlers);
}
