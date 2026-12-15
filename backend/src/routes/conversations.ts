import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { hasFalKey } from "../config/env.js";
import {
  resolveAuthorizedFalEditModel,
  resolveAuthorizedFalTextModel,
} from "../config/falModels.js";
import { HttpError } from "../middleware/errorHandler.js";
import { validateBody } from "../middleware/validate.js";
import {
  defaultCloudflareImageService,
  type CloudflareImageService,
} from "../services/cloudflareImage.js";
import { defaultDemoAgentService, type DemoAgentService } from "../services/demoAgent.js";
import { logSafeAgentError, mapSdkError, type FalAgentService } from "../services/falAgent.js";
import type { ConversationStore } from "../services/sessionStore.js";
import type {
  ConversationCategoryHint,
  LiveProvider,
  MessageAttachment,
  ResolvedTurnAttachment,
} from "../types/agent.js";
import { attachDisconnectAbort, initSse, streamResponseSnapshotsToSse, writeSseEvent } from "../utils/sse.js";

const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  categoryHint: z.enum(["image", "video", "general"]).default("general"),
  mode: z.enum(["live", "demo"]).default("live"),
  provider: z.enum(["auto", "cloudflare", "fal"]).default("auto"),
});

const updateConversationSchema = z.object({
  categoryHint: z.enum(["image", "video", "general"]),
});

const attachmentRefSchema = z.object({
  kind: z.enum(["upload", "artifact"]),
  id: z.string().min(1).max(128),
  fileIndex: z.coerce.number().int().min(0).max(20).default(0),
});

const sendMessageSchema = z.object({
  prompt: z.string().trim().min(1, "Prompt cannot be empty.").max(4000, "Prompt is too long."),
  aspectRatio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"]).optional(),
  askWhenAmbiguous: z.boolean().optional(),
  reviewBeforeGenerating: z.boolean().optional(),
  provider: z.enum(["auto", "cloudflare", "fal"]).optional(),
  falModel: z.string().trim().min(1).max(120).optional(),
  attachments: z.array(attachmentRefSchema).max(4).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const VIDEO_REQUEST_WORD_PATTERN =
  /\b(video|videos|clip|clips|footage|reel|reels|mp4|mov|webm|timelapse|time-lapse|hyperlapse|animate|animation|animated|motion\s+sequence|video\s+loop|looping\s+video|5-second|4-second|10-second)\b/i;
const EXPLICIT_IMAGE_OVERRIDE_PATTERN =
  /\b(into a|to a|as a)\s+(photo|photograph|image|still|picture|poster|illustration|painting)\b/i;

export function isVideoGenerationRequest(
  categoryHint: ConversationCategoryHint,
  prompt: string,
): boolean {
  if (categoryHint === "video") {
    return true;
  }
  const lower = prompt.toLowerCase();
  if (EXPLICIT_IMAGE_OVERRIDE_PATTERN.test(lower)) {
    return false;
  }
  return VIDEO_REQUEST_WORD_PATTERN.test(lower);
}

function deriveTitleFromPrompt(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim();
  if (cleaned.length <= 48) return cleaned;
  return `${cleaned.slice(0, 45).trimEnd()}...`;
}

export function createConversationsRouter(
  store: ConversationStore,
  agentService: FalAgentService,
  demoAgentService: DemoAgentService = defaultDemoAgentService,
  cloudflareService: CloudflareImageService | null = defaultCloudflareImageService,
) {
  const router = Router();

  function resolveLiveTurnService(
    categoryHint: ConversationCategoryHint,
    providerPref: LiveProvider,
    prompt: string,
    hasAttachments: boolean,
    hasExplicitFalModel: boolean,
  ): FalAgentService {
    // Video generation is never routed to Cloudflare; retain existing fal Agent SDK behavior.
    if (isVideoGenerationRequest(categoryHint, prompt)) {
      return agentService;
    }

    if (hasAttachments) {
      if (providerPref === "cloudflare") {
        throw new HttpError(
          400,
          "CLOUDFLARE_UNSUPPORTED_EDIT",
          "Cloudflare @cf/black-forest-labs/flux-1-schnell supports text-to-image only. Switch to Auto or fal for authorized image editing (google/nano-banana-2.1/edit or openai/gpt-image-2/edit).",
        );
      }
      return agentService;
    }

    if (providerPref === "fal") {
      return agentService;
    }

    if (providerPref === "cloudflare") {
      if (!cloudflareService) {
        throw new HttpError(
          503,
          "CLOUDFLARE_CONFIG_MISSING",
          "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be configured in backend/.env to generate images with Cloudflare Workers AI.",
        );
      }
      return cloudflareService;
    }

    if (hasExplicitFalModel) {
      return agentService;
    }

    if (cloudflareService && cloudflareService.isConfigured()) {
      return cloudflareService;
    }

    return agentService;
  }

  router.get("/", (_req, res) => {
    res.json({ conversations: store.list() });
  });

  router.post("/", validateBody(createConversationSchema), async (req, res, next) => {
    try {
      const body = req.body as z.infer<typeof createConversationSchema>;
      let falConversationId: string | null = null;

      if (body.mode === "demo") {
        falConversationId = await demoAgentService.createConversation(body.title);
      } else {
        const useCloudflareOnCreate =
          body.categoryHint !== "video" &&
          (body.provider === "cloudflare" ||
            (body.provider === "auto" && Boolean(cloudflareService?.isConfigured())));

        if (useCloudflareOnCreate && cloudflareService) {
          falConversationId = await cloudflareService.createConversation(body.title);
        } else if (
          hasFalKey() &&
          (body.categoryHint !== "video" || (agentService.isVideoSupported?.() ?? false))
        ) {
          falConversationId = await agentService.createConversation(body.title);
        }
      }

      const conversation = store.create({
        title: body.title,
        categoryHint: body.categoryHint,
        mode: body.mode,
        provider: body.provider,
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
          : conversation.activeResponseId && cloudflareService?.hasResponse(conversation.activeResponseId)
            ? cloudflareService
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

  router.patch("/:id", validateBody(updateConversationSchema), (req, res, next) => {
    const existing = store.get(req.params.id);
    if (!existing) {
      next(new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found."));
      return;
    }
    if (existing.messages.length > 0) {
      next(
        new HttpError(
          409,
          "CONVERSATION_NOT_EMPTY",
          "Cannot change category of a conversation that already has messages.",
        ),
      );
      return;
    }
    const body = req.body as z.infer<typeof updateConversationSchema>;
    const updated = store.updateCategoryHint(existing.id, body.categoryHint);
    res.json({ conversation: updated });
  });

  router.delete("/:id", (req, res, next) => {
    const existing = store.get(req.params.id);
    if (!existing) {
      next(new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found."));
      return;
    }
    if (existing.mode === "demo") {
      demoAgentService.abortConversationRuns(existing.id);
    } else {
      cloudflareService?.abortConversationRuns(existing.id);
      agentService.abortConversationRuns?.(existing.id);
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

    const body = req.body as z.infer<typeof sendMessageSchema>;
    const abortController = attachDisconnectAbort(res);

    try {
      const attachmentRefs = body.attachments ?? [];
      const resolvedAttachments: ResolvedTurnAttachment[] = [];
      const messageAttachments: MessageAttachment[] = [];

      for (const ref of attachmentRefs) {
        if (ref.kind === "upload") {
          const uploaded = store.getUpload(conversation.id, ref.id);
          if (!uploaded) {
            throw new HttpError(
              404,
              "UPLOAD_NOT_FOUND",
              "Uploaded media attachment was not found in this conversation.",
            );
          }
          resolvedAttachments.push({
            kind: "upload",
            mediaType: uploaded.mediaType,
            mimeType: uploaded.mimeType,
            label: uploaded.filename,
            uploadId: uploaded.id,
            buffer: uploaded.buffer,
            falStorageUrl: uploaded.falStorageUrl,
            onFalStorageUrl: (url) => store.setUploadFalUrl(conversation.id, uploaded.id, url),
          });
          messageAttachments.push({
            id: uploaded.id,
            kind: "upload",
            mediaType: uploaded.mediaType,
            mimeType: uploaded.mimeType,
            label: uploaded.filename,
            previewUrl: uploaded.previewUrl,
          });
        } else {
          const artifact = store.getArtifact(conversation.id, ref.id);
          if (!artifact) {
            throw new HttpError(
              404,
              "ARTIFACT_NOT_FOUND",
              "Referenced artifact was not found in this active conversation.",
            );
          }
          const file = artifact.files[ref.fileIndex];
          if (!file) {
            throw new HttpError(
              404,
              "ARTIFACT_FILE_NOT_FOUND",
              "Referenced artifact file was not found.",
            );
          }
          if (conversation.mode !== "demo" && artifact.isDemoSample) {
            throw new HttpError(
              400,
              "INVALID_ATTACHMENT",
              "Demo Sample assets cannot be edited in Live Mode. Upload or generate a real asset first.",
            );
          }

          const mediaType: "image" | "video" =
            artifact.mediaType === "video" || file.mimeType.startsWith("video/")
              ? "video"
              : "image";
          const cfAsset = cloudflareService?.resolveGeneratedAsset(
            conversation.id,
            artifact.id,
            ref.fileIndex,
          );
          if (artifact.id.startsWith("cf_art_") && !cfAsset) {
            throw new HttpError(
              410,
              "ARTIFACT_EXPIRED",
              "Generated Cloudflare image is no longer in server memory. Please regenerate or upload the image before editing.",
            );
          }

          resolvedAttachments.push({
            kind: "artifact",
            mediaType,
            mimeType: cfAsset?.mimeType ?? file.mimeType,
            label: artifact.producedBy || (mediaType === "video" ? "Generated video" : "Generated image"),
            artifactId: artifact.id,
            fileIndex: ref.fileIndex,
            fileUrl: file.url,
            urlExpiresAt: file.urlExpiresAt,
            buffer: cfAsset?.buffer,
          });
          messageAttachments.push({
            id: artifact.id,
            kind: "artifact",
            mediaType,
            mimeType: cfAsset?.mimeType ?? file.mimeType,
            label: artifact.producedBy || (mediaType === "video" ? "Generated video" : "Generated image"),
            previewUrl: file.url,
            fileIndex: ref.fileIndex,
          });
        }
      }

      const providerPref = body.provider ?? conversation.provider ?? "auto";
      const activeService =
        conversation.mode === "demo"
          ? demoAgentService
          : resolveLiveTurnService(
              conversation.categoryHint,
              providerPref,
              body.prompt,
              resolvedAttachments.length > 0,
              Boolean(body.falModel),
            );

      const isFalTurn =
        activeService !== demoAgentService && activeService !== cloudflareService;
      const hasVideoAttachment = resolvedAttachments.some((att) => att.mediaType === "video");
      const isVideoTurn =
        conversation.mode !== "demo" &&
        (isVideoGenerationRequest(conversation.categoryHint, body.prompt) || hasVideoAttachment);

      if (isFalTurn && isVideoTurn && !(activeService.isVideoSupported?.() ?? false)) {
        activeService.assertConfigured?.();
        throw new HttpError(
          403,
          "FAL_VIDEO_NOT_AUTHORIZED",
          "Live video generation and video editing are coming in Version 2. Video models are not authorized on the current GoStudio fal API key; use Image Studio or switch to Demo Mode for sample video previews.",
        );
      }

      if (isFalTurn && !isVideoTurn) {
        if (resolvedAttachments.length > 0) {
          resolveAuthorizedFalEditModel(body.falModel);
        } else {
          resolveAuthorizedFalTextModel(body.falModel);
        }
      }

      let falConversationId = conversation.falConversationId;
      if (!falConversationId || (isFalTurn && falConversationId.startsWith("cf_conv_"))) {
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
        falModel: body.falModel,
        attachments: resolvedAttachments.length > 0 ? resolvedAttachments : undefined,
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
        ...(messageAttachments.length > 0 ? { attachments: messageAttachments } : {}),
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
