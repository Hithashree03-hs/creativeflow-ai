import type { CloudflareImageService } from "./cloudflareImage.js";
import type { FalAgentService } from "./falAgent.js";
import { getEffectiveDirectEditState, type ConversationStore } from "./sessionStore.js";
import type { NormalizedAgentSnapshot, PendingDirectEditMetadata } from "../types/agent.js";

export interface InFlightLiveTracker {
  tryAcquire(userId: string): boolean;
  release(userId: string): void;
  getCount(userId: string): number;
}

export function createInFlightLiveTracker(maxConcurrent: number): InFlightLiveTracker {
  const counts = new Map<string, number>();

  return {
    tryAcquire(userId: string): boolean {
      const current = counts.get(userId) ?? 0;
      if (current >= maxConcurrent) {
        return false;
      }
      counts.set(userId, current + 1);
      return true;
    },

    release(userId: string): void {
      const current = counts.get(userId) ?? 0;
      if (current <= 1) {
        counts.delete(userId);
      } else {
        counts.set(userId, current - 1);
      }
    },

    getCount(userId: string): number {
      return counts.get(userId) ?? 0;
    },
  };
}

function buildInterruptedSnapshot(
  existing: NormalizedAgentSnapshot | undefined,
  responseId: string,
  conversationId: string,
  provider: "fal" | "cloudflare" | "demo",
  message: string,
  errorCode = "RUN_INTERRUPTED",
): NormalizedAgentSnapshot {
  return {
    responseId,
    conversationId,
    falConversationId: existing?.falConversationId ?? "",
    status: "failed",
    phase: "finished",
    sequenceNumber: (existing?.sequenceNumber ?? 1) + 1,
    outputText: existing?.outputText ?? "",
    planSummary: existing?.planSummary ?? null,
    operations: (existing?.operations ?? []).map((op) =>
      op.status === "queued" || op.status === "in_progress"
        ? {
            ...op,
            status: "failed" as const,
            error: { code: errorCode, message },
          }
        : op,
    ),
    activities: (existing?.activities ?? []).map((act) =>
      act.status === "running" ? { ...act, status: "completed" as const } : act,
    ),
    artifacts: existing?.artifacts ?? [],
    finalArtifactIds: existing?.finalArtifactIds ?? [],
    pendingInputs: (existing?.pendingInputs ?? []).map((input) =>
      input.status === "pending" ? { ...input, status: "cancelled" as const } : input,
    ),
    error: { code: errorCode, message },
    isDemo: provider === "demo",
    provider,
    stopped: true,
    terminal: true,
  };
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const statusCode =
    "statusCode" in err
      ? Number((err as { statusCode?: unknown }).statusCode)
      : "status" in err
        ? Number((err as { status?: unknown }).status)
        : NaN;
  if (statusCode === 404 || statusCode === 410) {
    return true;
  }
  const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  return code === "RESPONSE_NOT_FOUND" || code === "NOT_FOUND";
}

function isMissingMockMethod(err: unknown): boolean {
  return (
    err instanceof TypeError &&
    /is not a function|Cannot read properties of undefined/i.test(err.message)
  );
}

/**
 * Cleans up orphaned/interrupted live runs (from server restarts, crashed streams,
 * or stale runs past timeout) so they cannot permanently block a user's quota/slots.
 */
export async function reconcileOrphanedActiveRuns(params: {
  userId: string;
  excludeResponseId?: string;
  store: ConversationStore;
  agentService: FalAgentService;
  cloudflareService?: CloudflareImageService | null;
  staleRunTtlMs: number;
}): Promise<void> {
  const { userId, excludeResponseId, store, agentService, cloudflareService, staleRunTtlMs } = params;
  const activeRuns = await store.listActiveLiveRuns(userId);
  if (activeRuns.length === 0) return;

  const now = Date.now();

  for (const run of activeRuns) {
    if (excludeResponseId && run.responseId === excludeResponseId) {
      continue;
    }

    const updatedAtMs = Date.parse(run.updatedAt);
    const isStale = Number.isFinite(updatedAtMs) && now - updatedAtMs >= staleRunTtlMs;

    const isOrphanedCloudflare =
      run.provider === "cloudflare" && !cloudflareService?.hasResponse(run.responseId);
    const isOrphanedDirectEdit =
      run.responseId.startsWith("fal_edit_resp_") &&
      !(agentService.hasDirectEditRun?.(run.responseId) ?? false);

    if (isOrphanedCloudflare || isOrphanedDirectEdit || isStale) {
      const persisted = await store.getResponseSnapshot(run.responseId, userId);
      const directRecord = isOrphanedDirectEdit
        ? await store.getDirectEditRecord(run.responseId, userId)
        : undefined;
      const directState = directRecord
        ? getEffectiveDirectEditState(directRecord.metadata)
        : undefined;
      const isUncertainOrSubmitted =
        directState === "submitting" ||
        directState === "submitted" ||
        directState === "submission_uncertain";

      if (isUncertainOrSubmitted && directRecord) {
        const reqIdNote = directRecord.metadata.falRequestId
          ? ` (fal request_id: ${directRecord.metadata.falRequestId})`
          : "";
        const uncertainMsg =
          directState === "submitted"
            ? `Previous fal.ai image edit was already submitted${reqIdNote} before the server restarted. It was not automatically resubmitted to avoid duplicate charges; please reconcile before submitting again.`
            : `Previous fal.ai image edit submission${reqIdNote} was interrupted before confirmation. It was not automatically resubmitted to avoid duplicate charges; please reconcile before submitting again.`;
        const preservedMetadata: PendingDirectEditMetadata = {
          ...directRecord.metadata,
          submissionState: directState === "submitted" ? "submitted" : "submission_uncertain",
          lastErrorCode: "FAL_SUBMISSION_UNCERTAIN",
          lastErrorMessage: uncertainMsg,
          updatedAt: new Date().toISOString(),
        };
        const uncertainSnapshot = buildInterruptedSnapshot(
          persisted?.snapshot ?? directRecord.snapshot,
          run.responseId,
          run.conversationId,
          run.provider,
          uncertainMsg,
          "FAL_SUBMISSION_UNCERTAIN",
        );
        await store.upsertAssistantSnapshot(
          run.conversationId,
          userId,
          persisted?.assistantMessageId ?? directRecord.assistantMessageId,
          uncertainSnapshot,
          { pendingDirectEdit: preservedMetadata },
        );
        continue;
      }

      const reasonMessage = isStale
        ? "Previous generation timed out without completing cleanly."
        : "Previous generation was interrupted by a server restart.";
      const failedSnapshot = buildInterruptedSnapshot(
        persisted?.snapshot,
        run.responseId,
        run.conversationId,
        run.provider,
        reasonMessage,
      );
      await store.upsertAssistantSnapshot(
        run.conversationId,
        userId,
        persisted?.assistantMessageId ?? run.responseId,
        failedSnapshot,
        { pendingDirectEdit: null },
      );
      continue;
    }

    if (run.provider === "fal" && !run.responseId.startsWith("fal_edit_resp_")) {
      try {
        const remote = await agentService.retrieveResponse(run.responseId, run.conversationId);
        if (remote.terminal || remote.phase === "waiting_for_input") {
          const persisted = await store.getResponseSnapshot(run.responseId, userId);
          await store.upsertAssistantSnapshot(
            run.conversationId,
            userId,
            persisted?.assistantMessageId ?? run.responseId,
            remote,
          );
        }
      } catch (err) {
        if (isNotFoundError(err)) {
          const persisted = await store.getResponseSnapshot(run.responseId, userId);
          const failedSnapshot = buildInterruptedSnapshot(
            persisted?.snapshot,
            run.responseId,
            run.conversationId,
            "fal",
            "Previous generation could no longer be found upstream.",
          );
          await store.upsertAssistantSnapshot(
            run.conversationId,
            userId,
            persisted?.assistantMessageId ?? run.responseId,
            failedSnapshot,
            { pendingDirectEdit: null },
          );
        } else if (!isMissingMockMethod(err)) {
          // Transient error or missing FAL_KEY; leave active status untouched.
        }
      }
    }
  }
}
