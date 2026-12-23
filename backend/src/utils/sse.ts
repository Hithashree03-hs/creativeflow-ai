import type { Response } from "express";
import { env } from "../config/env.js";
import { scrubErrorMessageForClient } from "../middleware/errorHandler.js";
import type { CloudflareImageService } from "../services/cloudflareImage.js";
import type { DemoAgentService } from "../services/demoAgent.js";
import { logSafeAgentError, mapSdkError, type FalAgentService } from "../services/falAgent.js";
import type { ConversationStore } from "../services/sessionStore.js";
import type { NormalizedAgentSnapshot, PendingDirectEditMetadata } from "../types/agent.js";
import type { MediaSigningService } from "./mediaSigning.js";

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

async function persistSnapshotSideEffects(params: {
  store: ConversationStore;
  userId: string;
  conversationId: string;
  assistantMessageId: string;
  snapshot: NormalizedAgentSnapshot;
  agentService?: FalAgentService;
  demoAgentService?: DemoAgentService;
  cloudflareService?: CloudflareImageService | null;
}): Promise<void> {
  const {
    store,
    userId,
    conversationId,
    assistantMessageId,
    snapshot,
    agentService,
    demoAgentService,
    cloudflareService,
  } = params;

  const demoAssetKeys: Record<string, string> = {};
  if (snapshot.isDemo && demoAgentService) {
    for (const artifact of snapshot.artifacts) {
      const key = demoAgentService.resolveArtifactAssetKey(artifact.id, 0);
      if (key) {
        demoAssetKeys[artifact.id] = key;
      }
    }
  }

  let pendingDirectEdit: PendingDirectEditMetadata | null | undefined;
  if (
    !snapshot.isDemo &&
    snapshot.responseId.startsWith("fal_edit_resp_") &&
    (agentService?.getDirectEditMetadata || agentService?.getPendingDirectEdit)
  ) {
    pendingDirectEdit =
      agentService.getDirectEditMetadata?.(snapshot.responseId) ??
      agentService.getPendingDirectEdit?.(snapshot.responseId);
  } else if (snapshot.terminal) {
    pendingDirectEdit = null;
  }

  await store.upsertAssistantSnapshot(
    conversationId,
    userId,
    assistantMessageId,
    snapshot,
    {
      ...(Object.keys(demoAssetKeys).length > 0 ? { demoAssetKeys } : {}),
      ...(pendingDirectEdit !== undefined ? { pendingDirectEdit } : {}),
    },
  );

  if (snapshot.provider === "cloudflare" && cloudflareService) {
    for (const artifact of snapshot.artifacts) {
      for (let fileIndex = 0; fileIndex < artifact.files.length; fileIndex += 1) {
        const asset = cloudflareService.resolveGeneratedAsset(
          conversationId,
          artifact.id,
          fileIndex,
        );
        if (asset) {
          await store.saveGeneratedAsset({
            conversationId,
            artifactId: artifact.id,
            fileIndex,
            userId,
            mimeType: asset.mimeType,
            sizeBytes: asset.buffer.byteLength,
            buffer: asset.buffer,
            createdAt: new Date(asset.createdAt).toISOString(),
          });
        }
      }
    }
  }
}

export async function streamResponseSnapshotsToSse(params: {
  res: Response;
  store: ConversationStore;
  userId: string;
  mediaSigner: MediaSigningService;
  agentService: FalAgentService;
  demoAgentService?: DemoAgentService;
  cloudflareService?: CloudflareImageService | null;
  conversationId: string;
  assistantMessageId: string;
  initialSnapshot: NormalizedAgentSnapshot;
  abortController: AbortController;
  requestId?: string;
}): Promise<void> {
  const {
    res,
    store,
    userId,
    mediaSigner,
    agentService,
    demoAgentService,
    cloudflareService,
    conversationId,
    assistantMessageId,
    initialSnapshot,
    abortController,
    requestId,
  } = params;

  let lastSnapshot = initialSnapshot;
  let lastSequence = initialSnapshot.sequenceNumber;

  await persistSnapshotSideEffects({
    store,
    userId,
    conversationId,
    assistantMessageId,
    snapshot: initialSnapshot,
    agentService,
    demoAgentService,
    cloudflareService,
  });

  writeSseEvent(res, "snapshot", {
    assistantMessageId,
    snapshot: mediaSigner.signSnapshot(userId, initialSnapshot),
  });

  if (initialSnapshot.stopped) {
    writeSseEvent(res, "done", {
      assistantMessageId,
      snapshot: mediaSigner.signSnapshot(userId, initialSnapshot),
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

      if (
        snapshot.sequenceNumber <= lastSequence &&
        snapshot.status === lastSnapshot.status &&
        snapshot.phase === lastSnapshot.phase
      ) {
        continue;
      }

      lastSequence = snapshot.sequenceNumber;
      lastSnapshot = snapshot;

      await persistSnapshotSideEffects({
        store,
        userId,
        conversationId,
        assistantMessageId,
        snapshot,
        agentService,
        demoAgentService,
        cloudflareService,
      });

      writeSseEvent(res, "snapshot", {
        assistantMessageId,
        snapshot: mediaSigner.signSnapshot(userId, snapshot),
      });

      if (snapshot.stopped) {
        break;
      }
    }

    if (!abortController.signal.aborted && !res.writableEnded) {
      writeSseEvent(res, "done", {
        assistantMessageId,
        snapshot: mediaSigner.signSnapshot(userId, lastSnapshot),
      });
    }
  } catch (err) {
    if (!abortController.signal.aborted && !res.writableEnded) {
      const mapped = mapSdkError(err);
      logSafeAgentError("SSE streamResponseSnapshotsToSse", mapped, requestId);
      writeSseEvent(res, "error", {
        assistantMessageId,
        responseId: lastSnapshot.responseId,
        code: mapped.code,
        message: scrubErrorMessageForClient(mapped.message),
        ...(requestId ? { requestId } : {}),
      });
    }
  } finally {
    clearInterval(keepalive);
    if (!res.writableEnded) {
      res.end();
    }
  }
}
