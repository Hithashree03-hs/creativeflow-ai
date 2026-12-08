import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { hasFalKey } from "../config/env.js";
import { HttpError } from "../middleware/errorHandler.js";
import { validateBody } from "../middleware/validate.js";
import { defaultDemoAgentService, type DemoAgentService } from "../services/demoAgent.js";
import { logSafeAgentError, mapSdkError, type FalAgentService } from "../services/falAgent.js";
import type { ConversationStore } from "../services/sessionStore.js";
import { attachDisconnectAbort, initSse, streamResponseSnapshotsToSse, writeSseEvent } from "../utils/sse.js";

const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  categoryHint: z.enum(["image", "video", "general"]).default("general"),
  mode: z.enum(["live", "demo"]).default("live"),
});

const sendMessageSchema = z.object({
  prompt: z.string().trim().min(1, "Prompt cannot be empty.").max(4000, "Prompt is too long."),
  aspectRatio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"]).optional(),
  askWhenAmbiguous: z.boolean().optional(),
  reviewBeforeGenerating: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

function deriveTitleFromPrompt(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim();
  if (cleaned.length <= 48) return cleaned;
  return `${cleaned.slice(0, 45).trimEnd()}...`;
}

export function createConversationsRouter(
  store: ConversationStore,
  agentService: FalAgentService,
  demoAgentService: DemoAgentService = defaultDemoAgentService,
) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json({ conversations: store.list() });
  });

  router.post("/", validateBody(createConversationSchema), async (req, res, next) => {
    try {
      const body = req.body as z.infer<typeof createConversationSchema>;
      let falConversationId: string | null = null;

      if (body.mode === "demo") {
        falConversationId = await demoAgentService.createConversation(body.title);
      } else if (hasFalKey()) {
        falConversationId = await agentService.createConversation(body.title);
      }

      const conversation = store.create({
        title: body.title,
        categoryHint: body.categoryHint,
        mode: body.mode,
        falConversationId,
      });

      res.status(201).json({ conversation });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError("POST /api/conversations", mapped);
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      const conversation = store.get(req.params.id);
      if (!conversation) {
        throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
      }

      // Optionally reconcile active response status if ?sync=true is requested.
      const syncService =
        conversation.mode === "demo"
          ? demoAgentService
          : hasFalKey()
            ? agentService
            : null;
      if (req.query.sync === "true" && conversation.activeResponseId && syncService) {
        try {
          const snapshot = await syncService.retrieveResponse(
            conversation.activeResponseId,
            conversation.id,
          );
          const existingAssistant = [...conversation.messages]
            .reverse()
            .find((m) => m.role === "assistant" && m.responseId === snapshot.responseId);
          if (existingAssistant) {
            store.upsertAssistantSnapshot(conversation.id, existingAssistant.id, snapshot);
          }
        } catch (syncErr) {
          const mapped = mapSdkError(syncErr);
          console.warn(`[backend] Active response sync skipped (${mapped.code}): ${mapped.message}`);
        }
      }

      res.json({ conversation: store.get(conversation.id) });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError("GET /api/conversations/:id", mapped);
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  router.delete("/:id", (req, res, next) => {
    const existing = store.get(req.params.id);
    if (!existing) {
      next(new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found."));
      return;
    }
    if (existing.mode === "demo") {
      demoAgentService.abortConversationRuns(existing.id);
    }
    store.delete(existing.id);
    res.status(200).json({ id: existing.id, deleted: true });
  });

  router.post("/:id/messages", validateBody(sendMessageSchema), async (req, res, next) => {
    const conversation = store.get(req.params.id);
    if (!conversation) {
      next(new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found."));
      return;
    }

    const activeService = conversation.mode === "demo" ? demoAgentService : agentService;
    const body = req.body as z.infer<typeof sendMessageSchema>;
    const abortController = attachDisconnectAbort(res);

    try {
      let falConversationId = conversation.falConversationId;
      if (!falConversationId) {
        falConversationId = await activeService.createConversation(
          conversation.title === "New Creative Session"
            ? deriveTitleFromPrompt(body.prompt)
            : conversation.title,
          abortController.signal,
        );
        store.setFalConversationId(conversation.id, falConversationId);
      }

      const initialSnapshot = await activeService.createResponse({
        conversationId: conversation.id,
        falConversationId,
        prompt: body.prompt,
        aspectRatio: body.aspectRatio,
        askWhenAmbiguous: body.askWhenAmbiguous,
        reviewBeforeGenerating: body.reviewBeforeGenerating,
        idempotencyKey: body.idempotencyKey,
        signal: abortController.signal,
      });

      if (conversation.messages.length === 0 && conversation.title === "New Creative Session") {
        store.updateTitle(conversation.id, deriveTitleFromPrompt(body.prompt));
      }

      const userMessage = {
        id: randomUUID(),
        role: "user" as const,
        text: body.prompt,
        createdAt: new Date().toISOString(),
        aspectRatio: body.aspectRatio,
      };
      const assistantMessageId = randomUUID();

      store.appendMessage(conversation.id, userMessage);

      initSse(res);
      writeSseEvent(res, "conversation", {
        conversationId: conversation.id,
        falConversationId,
        title: store.get(conversation.id)?.title ?? conversation.title,
        userMessage,
        assistantMessageId,
      });

      await streamResponseSnapshotsToSse({
        res,
        store,
        agentService: activeService,
        conversationId: conversation.id,
        assistantMessageId,
        initialSnapshot,
        abortController,
      });
    } catch (err) {
      if (res.headersSent) {
        if (!abortController.signal.aborted && !res.writableEnded) {
          const mapped = mapSdkError(err);
          writeSseEvent(res, "error", mapped);
          res.end();
        }
        return;
      }

      const mapped = mapSdkError(err);
      logSafeAgentError("POST /api/conversations/:id/messages", mapped);
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  return router;
}
