import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { HttpError } from "../middleware/errorHandler.js";
import { validateBody } from "../middleware/validate.js";
import {
  defaultCloudflareImageService,
  type CloudflareImageService,
} from "../services/cloudflareImage.js";
import { defaultDemoAgentService, type DemoAgentService } from "../services/demoAgent.js";
import { logSafeAgentError, mapSdkError, type FalAgentService } from "../services/falAgent.js";
import type { ConversationStore } from "../services/sessionStore.js";
import { attachDisconnectAbort, initSse, streamResponseSnapshotsToSse, writeSseEvent } from "../utils/sse.js";

const answerSchema = z.object({
  inputRequestId: z.string().min(1, "inputRequestId is required."),
  idempotencyKey: z.string().min(1).max(128).optional(),
  answer: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("answers"),
      answers: z
        .array(
          z
            .object({
              questionId: z.string().min(1),
              selectedOptionIds: z.array(z.string().min(1)),
              text: z.string().max(2000).optional(),
            })
            .refine(
              (item) =>
                item.selectedOptionIds.length > 0 || Boolean(item.text && item.text.trim().length > 0),
              { message: "Each question requires at least one selected option or non-empty text." },
            ),
        )
        .min(1),
    }),
    z.object({
      kind: z.literal("approval"),
      decision: z.enum(["approve", "reject"]),
    }),
  ]),
});

export function createResponsesRouter(
  store: ConversationStore,
  agentService: FalAgentService,
  demoAgentService: DemoAgentService = defaultDemoAgentService,
  cloudflareService: CloudflareImageService | null = defaultCloudflareImageService,
) {
  const router = Router();

  function findOwningRecord(responseId: string) {
    const conversation = store.findConversationByResponseId(responseId);
    if (!conversation) {
      throw new HttpError(404, "RESPONSE_NOT_FOUND", "Response not found in active session.");
    }
    const assistantMessage = [...conversation.messages]
      .reverse()
      .find((m) => m.role === "assistant" && m.responseId === responseId);

    const service =
      conversation.mode === "demo"
        ? demoAgentService
        : cloudflareService?.hasResponse(responseId)
          ? cloudflareService
          : agentService;

    return {
      conversation,
      service,
      assistantMessageId: assistantMessage?.id ?? randomUUID(),
    };
  }

  router.get("/:responseId", async (req, res, next) => {
    try {
      const { conversation, service, assistantMessageId } = findOwningRecord(req.params.responseId);
      const snapshot = await service.retrieveResponse(req.params.responseId, conversation.id);
      store.upsertAssistantSnapshot(conversation.id, assistantMessageId, snapshot);
      res.json({ assistantMessageId, snapshot });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError("GET /api/responses/:responseId", mapped);
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  router.get("/:responseId/stream", async (req, res, next) => {
    try {
      const { conversation, service, assistantMessageId } = findOwningRecord(req.params.responseId);
      const abortController = attachDisconnectAbort(res);
      const initialSnapshot = await service.retrieveResponse(
        req.params.responseId,
        conversation.id,
        abortController.signal,
      );

      initSse(res);
      await streamResponseSnapshotsToSse({
        res,
        store,
        agentService: service,
        conversationId: conversation.id,
        assistantMessageId,
        initialSnapshot,
        abortController,
      });
    } catch (err) {
      if (!res.headersSent) {
        const mapped = mapSdkError(err);
        logSafeAgentError("GET /api/responses/:responseId/stream", mapped);
        next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
      } else if (!res.writableEnded) {
        const mapped = mapSdkError(err);
        logSafeAgentError("GET /api/responses/:responseId/stream (SSE)", mapped);
        writeSseEvent(res, "error", mapped);
        res.end();
      }
    }
  });

  router.post("/:responseId/answer", validateBody(answerSchema), async (req, res, next) => {
    try {
      const { conversation, service, assistantMessageId } = findOwningRecord(req.params.responseId);
      const body = req.body as z.infer<typeof answerSchema>;
      const abortController = attachDisconnectAbort(res);

      const answeredSnapshot = await service.answerInputRequest(
        req.params.responseId,
        conversation.id,
        {
          inputRequestId: body.inputRequestId,
          answer: body.answer,
        },
        {
          idempotencyKey: body.idempotencyKey,
          signal: abortController.signal,
        },
      );

      initSse(res);
      await streamResponseSnapshotsToSse({
        res,
        store,
        agentService: service,
        conversationId: conversation.id,
        assistantMessageId,
        initialSnapshot: answeredSnapshot,
        abortController,
      });
    } catch (err) {
      if (!res.headersSent) {
        const mapped = mapSdkError(err);
        logSafeAgentError("POST /api/responses/:responseId/answer", mapped);
        next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
      } else if (!res.writableEnded) {
        const mapped = mapSdkError(err);
        logSafeAgentError("POST /api/responses/:responseId/answer (SSE)", mapped);
        writeSseEvent(res, "error", mapped);
        res.end();
      }
    }
  });

  router.post("/:responseId/cancel", async (req, res, next) => {
    try {
      const { conversation, service, assistantMessageId } = findOwningRecord(req.params.responseId);
      const snapshot = await service.cancelResponse(req.params.responseId, conversation.id);
      store.upsertAssistantSnapshot(conversation.id, assistantMessageId, snapshot);
      res.json({ assistantMessageId, snapshot });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError("POST /api/responses/:responseId/cancel", mapped);
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  return router;
}
