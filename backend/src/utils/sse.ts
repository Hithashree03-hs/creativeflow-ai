import type { Response } from "express";
import { env } from "../config/env.js";
import { logSafeAgentError, mapSdkError, type FalAgentService } from "../services/falAgent.js";
import type { ConversationStore } from "../services/sessionStore.js";
import type { NormalizedAgentSnapshot } from "../types/agent.js";

const KEEPALIVE_INTERVAL_MS = 15000;

export function initSse(res: Response): void {
  res.setTimeout?.(env.requestTimeoutMs);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
}

export function writeSseEvent(res: Response, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

export function attachDisconnectAbort(res: Response): AbortController {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });
  return controller;
}

export async function streamResponseSnapshotsToSse(params: {
  res: Response;
  store: ConversationStore;
  agentService: FalAgentService;
  conversationId: string;
  assistantMessageId: string;
  initialSnapshot: NormalizedAgentSnapshot;
  abortController: AbortController;
}): Promise<void> {
  const {
    res,
    store,
    agentService,
    conversationId,
    assistantMessageId,
    initialSnapshot,
    abortController,
  } = params;

  let lastSnapshot = initialSnapshot;
  let lastSequence = initialSnapshot.sequenceNumber;

  store.upsertAssistantSnapshot(conversationId, assistantMessageId, initialSnapshot);
  writeSseEvent(res, "snapshot", {
    assistantMessageId,
    snapshot: initialSnapshot,
  });

  if (initialSnapshot.stopped) {
    writeSseEvent(res, "done", {
      assistantMessageId,
      snapshot: initialSnapshot,
    });
    if (!res.writableEnded) res.end();
    return;
  }

  const keepalive = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": keepalive\n\n");
    }
  }, KEEPALIVE_INTERVAL_MS);

  try {
    const stream = agentService.streamResponse(initialSnapshot.responseId, conversationId, {
      signal: abortController.signal,
    });

    for await (const snapshot of stream) {
      if (abortController.signal.aborted || res.writableEnded) {
        break;
      }

      if (snapshot.sequenceNumber <= lastSequence && snapshot.status === lastSnapshot.status && snapshot.phase === lastSnapshot.phase) {
        continue;
      }

      lastSequence = snapshot.sequenceNumber;
      lastSnapshot = snapshot;
      store.upsertAssistantSnapshot(conversationId, assistantMessageId, snapshot);

      writeSseEvent(res, "snapshot", {
        assistantMessageId,
        snapshot,
      });

      if (snapshot.stopped) {
        break;
      }
    }

    if (!abortController.signal.aborted && !res.writableEnded) {
      writeSseEvent(res, "done", {
        assistantMessageId,
        snapshot: lastSnapshot,
      });
    }
  } catch (err) {
    if (!abortController.signal.aborted && !res.writableEnded) {
      const mapped = mapSdkError(err);
      logSafeAgentError("SSE streamResponseSnapshotsToSse", mapped);
      writeSseEvent(res, "error", {
        assistantMessageId,
        responseId: lastSnapshot.responseId,
        ...mapped,
      });
    }
  } finally {
    clearInterval(keepalive);
    if (!res.writableEnded) {
      res.end();
    }
  }
}
