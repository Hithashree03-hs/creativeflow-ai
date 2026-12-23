import { randomUUID } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { getAuthenticatedUser } from "../middleware/auth.js";
import { HttpError, scrubErrorMessageForClient } from "../middleware/errorHandler.js";
import { validateBody } from "../middleware/validate.js";
import {
  defaultCloudflareImageService,
  type CloudflareImageService,
} from "../services/cloudflareImage.js";
import { defaultDemoAgentService, type DemoAgentService } from "../services/demoAgent.js";
import { logSafeAgentError, mapSdkError, type DirectEditPersistenceHooks, type FalAgentService } from "../services/falAgent.js";
import {
  createInFlightLiveTracker,
  reconcileOrphanedActiveRuns,
  type InFlightLiveTracker,
} from "../services/liveRunGuard.js";
import { getEffectiveDirectEditState, type ConversationStore } from "../services/sessionStore.js";
import type { PendingDirectEditMetadata } from "../types/agent.js";
import type { MediaSigningService } from "../utils/mediaSigning.js";
import { attachDisconnectAbort, initSse, streamResponseSnapshotsToSse, writeSseEvent } from "../utils/sse.js";

export const MAX_CLARIFICATION_ANSWERS = 20;
export const MAX_SELECTED_OPTION_IDS = 20;
const MAX_CLARIFICATION_ID_LENGTH = 128;

const clarificationAnswerItemSchema = z
  .object({
    questionId: z.string().min(1).max(MAX_CLARIFICATION_ID_LENGTH),
    selectedOptionIds: z
      .array(z.string().min(1).max(MAX_CLARIFICATION_ID_LENGTH))
      .max(MAX_SELECTED_OPTION_IDS),
    text: z.string().max(2000).optional(),
  })
  .refine(
    (item) =>
      item.selectedOptionIds.length > 0 || Boolean(item.text && item.text.trim().length > 0),
    { message: "Each question requires at least one selected option or non-empty text." },
  );

export const answerSchema = z.object({
  inputRequestId: z
    .string()
    .min(1, "inputRequestId is required.")
    .max(MAX_CLARIFICATION_ID_LENGTH),
  idempotencyKey: z.string().min(1).max(128).optional(),
  answer: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("answers"),
      answers: z
        .array(clarificationAnswerItemSchema)
        .max(MAX_CLARIFICATION_ANSWERS)
        .min(1),
    }),
    z.object({
      kind: z.literal("approval"),
      decision: z.enum(["approve", "reject"]),
    }),
  ]),
});

export interface ResponsesRouterOptions {
  store: ConversationStore;
  agentService: FalAgentService;
  demoAgentService?: DemoAgentService;
  cloudflareService?: CloudflareImageService | null;
  mediaSigner: MediaSigningService;
  generationLimiter?: RequestHandler;
  maxConcurrentLiveRunsPerUser?: number;
  inFlightLiveTracker?: InFlightLiveTracker;
  staleRunTtlMs?: number;
}

export function createResponsesRouter(options: ResponsesRouterOptions) {
  const {
    store,
    agentService,
    demoAgentService = defaultDemoAgentService,
    cloudflareService = defaultCloudflareImageService,
    mediaSigner,
    generationLimiter = (_req, _res, next) => next(),
    maxConcurrentLiveRunsPerUser = env.maxConcurrentLiveRunsPerUser,
    inFlightLiveTracker = createInFlightLiveTracker(maxConcurrentLiveRunsPerUser),
    staleRunTtlMs = Math.max(env.requestTimeoutMs, 60_000),
  } = options;
  const router = Router();

  async function reconcileInterruptedDirectEdit(
    conversationId: string,
    userId: string,
    responseId: string,
    service: FalAgentService,
  ): Promise<PendingDirectEditMetadata | undefined> {
    if (
      !responseId.startsWith("fal_edit_resp_") ||
      service !== agentService ||
      service.hasDirectEditRun?.(responseId)
    ) {
      return undefined;
    }
    const directRecord = await store.getDirectEditRecord(responseId, userId);
    if (!directRecord) return undefined;
    const state = getEffectiveDirectEditState(directRecord.metadata);
    if (state !== "submitting" && state !== "submitted" && state !== "submission_uncertain") {
      return undefined;
    }
    const reqIdNote = directRecord.metadata.falRequestId
      ? ` (fal request_id: ${directRecord.metadata.falRequestId})`
      : "";
    const uncertainMsg =
      state === "submitted"
        ? `Previous fal.ai image edit was already submitted${reqIdNote} before the server restarted. It was not automatically resubmitted to avoid duplicate charges; please reconcile before submitting again.`
        : `Previous fal.ai image edit submission${reqIdNote} was interrupted before confirmation. It was not automatically resubmitted to avoid duplicate charges; please reconcile before submitting again.`;
    const preservedMetadata: PendingDirectEditMetadata = {
      ...directRecord.metadata,
      submissionState: state === "submitted" ? "submitted" : "submission_uncertain",
      lastErrorCode: "FAL_SUBMISSION_UNCERTAIN",
      lastErrorMessage: uncertainMsg,
      updatedAt: new Date().toISOString(),
    };
    await store.upsertAssistantSnapshot(
      conversationId,
      userId,
      directRecord.assistantMessageId,
      {
        ...directRecord.snapshot,
        status: "failed",
        phase: "finished",
        sequenceNumber: directRecord.snapshot.sequenceNumber + 1,
        pendingInputs: directRecord.snapshot.pendingInputs.map((item) =>
          item.status === "pending" ? { ...item, status: "expired" as const } : item,
        ),
        error: { code: "FAL_SUBMISSION_UNCERTAIN", message: uncertainMsg },
        stopped: true,
        terminal: true,
      },
      { pendingDirectEdit: preservedMetadata },
    );
    return preservedMetadata;
  }

  async function ensureDirectEditRestored(
    conversationId: string,
    responseId: string,
    userId: string,
    service: FalAgentService,
  ): Promise<void> {
    if (
      !responseId.startsWith("fal_edit_resp_") ||
      service !== agentService ||
      service.hasDirectEditRun?.(responseId)
    ) {
      return;
    }
    const uncertain = await reconcileInterruptedDirectEdit(
      conversationId,
      userId,
      responseId,
      service,
    );
    if (uncertain) {
      throw new HttpError(
        409,
        "FAL_SUBMISSION_UNCERTAIN",
        uncertain.lastErrorMessage ||
          "The previous fal.ai image edit submission is uncertain and was not automatically resubmitted.",
      );
    }
    const persisted = await store.getPendingDirectEdit(responseId, userId);
    if (persisted) {
      service.restoreDirectEditRun?.(persisted.metadata, persisted.snapshot);
    }
  }

  function isUpstreamUnresumableError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const status =
      "statusCode" in err
        ? Number((err as { statusCode?: unknown }).statusCode)
        : "status" in err
          ? Number((err as { status?: unknown }).status)
          : NaN;
    const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
    return (
      status === 404 ||
      status === 410 ||
      code === "RESPONSE_NOT_FOUND" ||
      code === "NOT_FOUND"
    );
  }

  async function findOwningRecord(responseId: string, userId: string) {
    const access = await store.findConversationByResponseId(responseId, userId);
    if (access.status === "not_found") {
      throw new HttpError(404, "RESPONSE_NOT_FOUND", "Response not found in active session.");
    }
    if (access.status === "forbidden") {
      throw new HttpError(403, "FORBIDDEN", "You do not have access to this response.");
    }
    const conversation = access.record;
    const assistantMessage = [...conversation.messages]
      .reverse()
      .find((m) => m.role === "assistant" && m.responseId === responseId);

    const isCloudflareSyntheticId = responseId.startsWith("cf_resp_");
    let service: FalAgentService;
    if (conversation.mode === "demo") {
      service = demoAgentService;
    } else if (isCloudflareSyntheticId) {
      service =
        cloudflareService ??
        ({
          async verifyAuth() {
            throw new HttpError(404, "RESPONSE_NOT_FOUND", "Cloudflare generation response is unavailable.");
          },
          async createConversation() {
            throw new HttpError(404, "RESPONSE_NOT_FOUND", "Cloudflare generation response is unavailable.");
          },
          async retrieveConversation() {
            throw new HttpError(404, "RESPONSE_NOT_FOUND", "Cloudflare generation response is unavailable.");
          },
          async createResponse() {
            throw new HttpError(404, "RESPONSE_NOT_FOUND", "Cloudflare generation response is unavailable.");
          },
          async *streamResponse() {
            throw new HttpError(
              404,
              "RESPONSE_NOT_FOUND",
              "Cloudflare generation response is unavailable after server restart.",
            );
          },
          async retrieveResponse() {
            throw new HttpError(
              404,
              "RESPONSE_NOT_FOUND",
              "Cloudflare generation response is unavailable after server restart.",
            );
          },
          async answerInputRequest() {
            throw new HttpError(
              409,
              "RESPONSE_UNRESUMABLE",
              "Cloudflare generation response is unavailable after server restart.",
            );
          },
          async cancelResponse() {
            throw new HttpError(
              404,
              "RESPONSE_NOT_FOUND",
              "Cloudflare generation response is unavailable after server restart.",
            );
          },
          async retrieveArtifact() {
            throw new HttpError(404, "ARTIFACT_NOT_FOUND", "Cloudflare artifact is unavailable.");
          },
        } satisfies FalAgentService);
    } else if (cloudflareService?.hasResponse(responseId)) {
      service = cloudflareService;
    } else {
      service = agentService;
    }

    return {
      conversation,
      service,
      assistantMessageId: assistantMessage?.id ?? randomUUID(),
    };
  }

  router.get("/:responseId", async (req, res, next) => {
    try {
      const user = getAuthenticatedUser(res);
      const { conversation, service, assistantMessageId } = await findOwningRecord(
        req.params.responseId,
        user.id,
      );

      let snapshot;
      try {
        await ensureDirectEditRestored(conversation.id, req.params.responseId, user.id, service);
        snapshot = await service.retrieveResponse(req.params.responseId, conversation.id);
        await store.upsertAssistantSnapshot(
          conversation.id,
          user.id,
          assistantMessageId,
          snapshot,
        );
      } catch (retrieveErr) {
        // Recover terminal or interrupted persisted snapshot from Postgres if in-memory service lost run after restart.
        const persisted = await store.getResponseSnapshot(req.params.responseId, user.id);
        if (persisted?.snapshot.terminal) {
          return res.json({
            assistantMessageId: persisted.assistantMessageId,
            snapshot: mediaSigner.signSnapshot(user.id, persisted.snapshot),
          });
        }
        throw retrieveErr;
      }

      return res.json({
        assistantMessageId,
        snapshot: mediaSigner.signSnapshot(user.id, snapshot),
      });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError(
        "GET /api/responses/:responseId",
        mapped,
        res.locals.requestId as string | undefined,
      );
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
      return;
    }
  });

  router.get("/:responseId/stream", async (req, res, next) => {
    const requestId = res.locals.requestId as string | undefined;
    try {
      const user = getAuthenticatedUser(res);
      const { conversation, service, assistantMessageId } = await findOwningRecord(
        req.params.responseId,
        user.id,
      );
      const abortController = attachDisconnectAbort(res);
      await ensureDirectEditRestored(conversation.id, req.params.responseId, user.id, service);
      const initialSnapshot = await service.retrieveResponse(
        req.params.responseId,
        conversation.id,
        abortController.signal,
      );

      initSse(res);
      await streamResponseSnapshotsToSse({
        res,
        store,
        userId: user.id,
        mediaSigner,
        agentService: service,
        demoAgentService,
        cloudflareService: conversation.mode === "demo" ? null : cloudflareService,
        conversationId: conversation.id,
        assistantMessageId,
        initialSnapshot,
        abortController,
        requestId,
      });
    } catch (err) {
      if (!res.headersSent) {
        const mapped = mapSdkError(err);
        logSafeAgentError("GET /api/responses/:responseId/stream", mapped, requestId);
        next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
      } else if (!res.writableEnded) {
        const mapped = mapSdkError(err);
        logSafeAgentError("GET /api/responses/:responseId/stream (SSE)", mapped, requestId);
        writeSseEvent(res, "error", {
          code: mapped.code,
          message: scrubErrorMessageForClient(mapped.message),
          ...(requestId ? { requestId } : {}),
        });
        res.end();
      }
    }
  });

  router.post(
    "/:responseId/answer",
    generationLimiter,
    validateBody(answerSchema),
    async (req, res, next) => {
      const requestId = res.locals.requestId as string | undefined;
      let acquiredLiveSlot = false;
      let authedUserId: string | undefined;
      try {
        const user = getAuthenticatedUser(res);
        authedUserId = user.id;
        const { conversation, service, assistantMessageId } = await findOwningRecord(
          req.params.responseId,
          user.id,
        );
        const body = req.body as z.infer<typeof answerSchema>;
        const isDirectEditResponse =
          req.params.responseId.startsWith("fal_edit_resp_") && service === agentService;
        if (req.params.responseId.startsWith("fal_edit_resp_")) {
          const directRecord = await store.getDirectEditRecord(req.params.responseId, user.id);
          const directState = directRecord
            ? getEffectiveDirectEditState(directRecord.metadata)
            : undefined;
          if (
            directRecord &&
            (directState === "submitting" ||
              directState === "submitted" ||
              directState === "submission_uncertain")
          ) {
            if (isDirectEditResponse && service.hasDirectEditRun?.(req.params.responseId) && directState === "submitting") {
              throw new HttpError(
                409,
                "INPUT_REQUEST_NOT_PENDING",
                "This image edit approval request is already being processed.",
              );
            }
            if (isDirectEditResponse && !service.hasDirectEditRun?.(req.params.responseId)) {
              await reconcileInterruptedDirectEdit(
                conversation.id,
                user.id,
                req.params.responseId,
                service,
              );
            }
            throw new HttpError(
              409,
              "FAL_SUBMISSION_UNCERTAIN",
              directRecord.metadata.lastErrorMessage ||
                "This fal.ai image edit submission is already in flight, submitted, or uncertain and cannot be approved again.",
            );
          }

          const persisted = await store.getResponseSnapshot(req.params.responseId, user.id);
          if (persisted?.snapshot) {
            const isTerminal =
              persisted.snapshot.terminal ||
              persisted.snapshot.status === "completed" ||
              persisted.snapshot.status === "failed" ||
              persisted.snapshot.status === "cancelled";
            const hasMatchingPendingInput =
              persisted.snapshot.pendingInputs.length > 0 &&
              persisted.snapshot.pendingInputs.some(
                (item) => item.id === body.inputRequestId && item.status === "pending",
              );
            if (
              isTerminal ||
              (directState !== undefined && directState !== "pending") ||
              (persisted.snapshot.pendingInputs.length > 0 && !hasMatchingPendingInput)
            ) {
              throw new HttpError(
                409,
                "INPUT_REQUEST_NOT_PENDING",
                "This image edit approval request is no longer pending.",
              );
            }
          }
        }
        if (
          conversation.mode === "live" &&
          (body.answer.kind === "answers" || body.answer.decision === "approve")
        ) {
          if (!inFlightLiveTracker.tryAcquire(user.id)) {
            throw new HttpError(
              429,
              "CONCURRENT_GENERATION_LIMIT",
              "Another live generation is already running for your account. Wait for it to finish before continuing.",
            );
          }
          acquiredLiveSlot = true;

          await reconcileOrphanedActiveRuns({
            userId: user.id,
            excludeResponseId: req.params.responseId,
            store,
            agentService,
            cloudflareService,
            staleRunTtlMs,
          });

          const activeLive = await store.countActiveLiveRuns(user.id, {
            excludeResponseId: req.params.responseId,
            staleBeforeIso: new Date(Date.now() - staleRunTtlMs).toISOString(),
            reservationStaleBeforeIso: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
          });
          if (activeLive >= maxConcurrentLiveRunsPerUser) {
            throw new HttpError(
              429,
              "CONCURRENT_GENERATION_LIMIT",
              "Another live generation is already running for your account. Wait for it to finish before continuing.",
            );
          }
        }
        const abortController = attachDisconnectAbort(res);

        await ensureDirectEditRestored(conversation.id, req.params.responseId, user.id, service);

        let durableClaimed = false;
        if (isDirectEditResponse && body.answer.kind === "approval") {
          const existingRecord = await store.getDirectEditRecord(req.params.responseId, user.id);
          if (existingRecord) {
            if (body.answer.decision === "approve") {
              service.assertConfigured?.();
              const claim = await store.claimPendingDirectEditApproval({
                responseId: req.params.responseId,
                conversationId: conversation.id,
                userId: user.id,
                inputRequestId: body.inputRequestId,
              });
              if (!claim.ok) {
                if (claim.reason === "submission_uncertain" || claim.reason === "already_claimed") {
                  throw new HttpError(
                    409,
                    "FAL_SUBMISSION_UNCERTAIN",
                    "This fal.ai image edit approval has already been claimed or its submission outcome is uncertain. It will not be resubmitted automatically.",
                  );
                }
                throw new HttpError(
                  409,
                  "INPUT_REQUEST_NOT_PENDING",
                  "This image edit approval request is no longer pending.",
                );
              }
              durableClaimed = true;
            } else {
              const markedCancelled = await store.updateDirectEditSubmissionState({
                responseId: req.params.responseId,
                conversationId: conversation.id,
                userId: user.id,
                nextState: "cancelled",
                expectedStates: ["pending"],
              });
              if (!markedCancelled) {
                throw new HttpError(
                  409,
                  "INPUT_REQUEST_NOT_PENDING",
                  "This image edit approval request is no longer pending.",
                );
              }
            }
          }
        }

        const directEditHooks: DirectEditPersistenceHooks | undefined = isDirectEditResponse
          ? {
              onBeforeSubmit: async (metadata) => {
                await store.updateDirectEditSubmissionState({
                  responseId: req.params.responseId,
                  conversationId: conversation.id,
                  userId: user.id,
                  nextState: "submitting",
                  metadata,
                });
              },
              onSubmitted: async (requestId, metadata) => {
                await store.updateDirectEditSubmissionState({
                  responseId: req.params.responseId,
                  conversationId: conversation.id,
                  userId: user.id,
                  nextState: "submitted",
                  falRequestId: requestId,
                  metadata,
                });
              },
              onStateChange: async (metadata, snapshot) => {
                await store.upsertAssistantSnapshot(
                  conversation.id,
                  user.id,
                  assistantMessageId,
                  snapshot,
                  { pendingDirectEdit: metadata },
                );
              },
            }
          : undefined;

        let answeredSnapshot;
        try {
          answeredSnapshot = await service.answerInputRequest(
            req.params.responseId,
            conversation.id,
            {
              inputRequestId: body.inputRequestId,
              answer: body.answer,
            },
            {
              idempotencyKey: body.idempotencyKey,
              signal: abortController.signal,
              ...(directEditHooks ? { directEditHooks } : {}),
            },
          );
        } catch (answerErr) {
          if (durableClaimed) {
            const mappedLocal = mapSdkError(answerErr);
            await store
              .updateDirectEditSubmissionState({
                responseId: req.params.responseId,
                conversationId: conversation.id,
                userId: user.id,
                nextState: "failed",
                expectedStates: ["submitting"],
                errorCode: mappedLocal.code,
                errorMessage: mappedLocal.message,
              })
              .catch(() => undefined);
          }
          if (isUpstreamUnresumableError(answerErr)) {
            const persisted = await store.getResponseSnapshot(req.params.responseId, user.id);
            const recoverableMsg =
              "This pending creative interaction expired or can no longer be resumed after a restart. Click Retry or submit a new prompt to continue.";
            if (persisted?.snapshot && !persisted.snapshot.terminal) {
              await store.upsertAssistantSnapshot(
                conversation.id,
                user.id,
                persisted.assistantMessageId,
                {
                  ...persisted.snapshot,
                  status: "failed",
                  phase: "finished",
                  sequenceNumber: persisted.snapshot.sequenceNumber + 1,
                  pendingInputs: persisted.snapshot.pendingInputs.map((reqItem) =>
                    reqItem.status === "pending"
                      ? { ...reqItem, status: "expired" as const }
                      : reqItem,
                  ),
                  error: { code: "RESPONSE_UNRESUMABLE", message: recoverableMsg },
                  stopped: true,
                  terminal: true,
                },
                { pendingDirectEdit: null },
              );
            }
            throw new HttpError(409, "RESPONSE_UNRESUMABLE", recoverableMsg);
          }
          throw answerErr;
        }

        initSse(res);
        await streamResponseSnapshotsToSse({
          res,
          store,
          userId: user.id,
          mediaSigner,
          agentService: service,
          demoAgentService,
          cloudflareService: conversation.mode === "demo" ? null : cloudflareService,
          conversationId: conversation.id,
          assistantMessageId,
          initialSnapshot: answeredSnapshot,
          abortController,
          requestId,
        });
      } catch (err) {
        if (!res.headersSent) {
          const mapped = mapSdkError(err);
          logSafeAgentError("POST /api/responses/:responseId/answer", mapped, requestId);
          next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
        } else if (!res.writableEnded) {
          const mapped = mapSdkError(err);
          logSafeAgentError("POST /api/responses/:responseId/answer (SSE)", mapped, requestId);
          writeSseEvent(res, "error", {
            code: mapped.code,
            message: scrubErrorMessageForClient(mapped.message),
            ...(requestId ? { requestId } : {}),
          });
          res.end();
        }
      } finally {
        if (acquiredLiveSlot && authedUserId) {
          inFlightLiveTracker.release(authedUserId);
        }
      }
    },
  );

  router.post("/:responseId/cancel", async (req, res, next) => {
    try {
      const user = getAuthenticatedUser(res);
      const { conversation, service, assistantMessageId } = await findOwningRecord(
        req.params.responseId,
        user.id,
      );
      await ensureDirectEditRestored(conversation.id, req.params.responseId, user.id, service);

      let snapshot;
      try {
        snapshot = await service.cancelResponse(req.params.responseId, conversation.id);
      } catch (cancelErr) {
        if (isUpstreamUnresumableError(cancelErr)) {
          const persisted = await store.getResponseSnapshot(req.params.responseId, user.id);
          if (persisted?.snapshot) {
            snapshot = {
              ...persisted.snapshot,
              status: "cancelled" as const,
              phase: "finished" as const,
              sequenceNumber: persisted.snapshot.sequenceNumber + 1,
              pendingInputs: persisted.snapshot.pendingInputs.map((reqItem) =>
                reqItem.status === "pending"
                  ? { ...reqItem, status: "cancelled" as const }
                  : reqItem,
              ),
              stopped: true,
              terminal: true,
            };
          } else {
            throw cancelErr;
          }
        } else {
          throw cancelErr;
        }
      }

      const directMeta = req.params.responseId.startsWith("fal_edit_resp_")
        ? service.getDirectEditMetadata?.(req.params.responseId)
        : undefined;
      await store.upsertAssistantSnapshot(
        conversation.id,
        user.id,
        assistantMessageId,
        snapshot,
        { pendingDirectEdit: directMeta ?? null },
      );
      res.json({
        assistantMessageId,
        snapshot: mediaSigner.signSnapshot(user.id, snapshot),
      });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError(
        "POST /api/responses/:responseId/cancel",
        mapped,
        res.locals.requestId as string | undefined,
      );
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  return router;
}
