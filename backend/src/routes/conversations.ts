import { randomUUID } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { env, hasFalKey } from "../config/env.js";
import {
  resolveAuthorizedFalEditModel,
  resolveAuthorizedFalTextModel,
} from "../config/falModels.js";
import { getAuthenticatedUser } from "../middleware/auth.js";
import { HttpError, scrubErrorMessageForClient } from "../middleware/errorHandler.js";
import { validateBody } from "../middleware/validate.js";
import {
  CLOUDFLARE_IMAGE_MODEL,
  CLOUDFLARE_MAX_PROMPT_LENGTH,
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
import type {
  ConversationCategoryHint,
  LiveProvider,
  MessageAttachment,
  PendingDirectEditMetadata,
  ResolvedTurnAttachment,
} from "../types/agent.js";
import type { MediaSigningService } from "../utils/mediaSigning.js";
import { isAllowedArtifactMediaUrl } from "../utils/mediaUrl.js";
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

export const MAX_MESSAGE_ATTACHMENTS = 4;

export const sendMessageSchema = z.object({
  prompt: z.string().trim().min(1, "Prompt cannot be empty.").max(4000, "Prompt is too long."),
  aspectRatio: z.enum(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"]).optional(),
  askWhenAmbiguous: z.boolean().optional(),
  reviewBeforeGenerating: z.boolean().optional(),
  mode: z.enum(["live", "demo"]).optional(),
  provider: z.enum(["auto", "cloudflare", "fal"]).optional(),
  falModel: z.string().trim().min(1).max(120).optional(),
  attachments: z.array(attachmentRefSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const uuidParamSchema = z.uuid("Invalid conversation identifier.");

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

export interface ConversationsRouterOptions {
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

export function createConversationsRouter(options: ConversationsRouterOptions) {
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
          "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be configured on the backend to generate images with Cloudflare Workers AI.",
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

  async function requireOwnedConversation(conversationId: string, userId: string) {
    const idCheck = uuidParamSchema.safeParse(conversationId);
    if (!idCheck.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Invalid conversation identifier.");
    }
    const access = await store.getAccess(idCheck.data, userId);
    if (access.status === "not_found") {
      throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
    }
    if (access.status === "forbidden") {
      throw new HttpError(403, "FORBIDDEN", "You do not have access to this conversation.");
    }
    return access.record;
  }

  router.get("/", async (_req, res, next) => {
    try {
      const user = getAuthenticatedUser(res);
      const list = await store.list(user.id);
      res.json({ conversations: list });
    } catch (err) {
      next(err);
    }
  });

  router.post("/", validateBody(createConversationSchema), async (req, res, next) => {
    try {
      const user = getAuthenticatedUser(res);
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
        }
        // Defer remote fal agent conversation creation until the first live fal prompt is sent
        // so creating/abandoning an empty session makes zero upstream fal API calls.
      }

      const conversation = await store.create(user.id, {
        title: body.title,
        categoryHint: body.categoryHint,
        mode: body.mode,
        // Demo Mode never routes to Cloudflare or fal; persist neutral provider.
        provider: body.mode === "demo" ? "auto" : body.provider,
        falConversationId,
      });

      res.status(201).json({ conversation: mediaSigner.signConversation(conversation) });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError(
        "POST /api/conversations",
        mapped,
        res.locals.requestId as string | undefined,
      );
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      const user = getAuthenticatedUser(res);
      const conversation = await requireOwnedConversation(req.params.id, user.id);

      // Optionally reconcile active response status if ?sync=true is requested.
      if (req.query.sync === "true" && conversation.activeResponseId) {
        const activeResponseId = conversation.activeResponseId;
        const isCloudflareActiveResponse = activeResponseId.startsWith("cf_resp_");
        const isDirectEditActiveResponse =
          conversation.mode !== "demo" && activeResponseId.startsWith("fal_edit_resp_");
        try {
          if (isDirectEditActiveResponse) {
            // Synthetic fal_edit_resp_* runs are purely local and do not exist on fal's
            // remote Responses API; crash reconciliation must run even without FAL_KEY.
            if (!(agentService.hasDirectEditRun?.(activeResponseId) ?? false)) {
              const directRecord = await store.getDirectEditRecord(
                activeResponseId,
                user.id,
              );
              if (
                directRecord &&
                directRecord.metadata.conversationId === conversation.id
              ) {
                const directState = getEffectiveDirectEditState(directRecord.metadata);
                if (
                  directState === "submitting" ||
                  directState === "submitted" ||
                  directState === "submission_uncertain"
                ) {
                  const alreadyTerminalReconciled =
                    directRecord.isTerminal &&
                    directRecord.snapshot.terminal &&
                    directState !== "submitting";
                  if (!alreadyTerminalReconciled) {
                    const reqIdNote = directRecord.metadata.falRequestId
                      ? ` (fal request_id: ${directRecord.metadata.falRequestId})`
                      : "";
                    const uncertainMsg =
                      directState === "submitted"
                        ? `Previous fal.ai image edit was already submitted${reqIdNote} before the server restarted. It was not automatically resubmitted to avoid duplicate charges; please reconcile before submitting again.`
                        : `Previous fal.ai image edit submission${reqIdNote} was interrupted before confirmation. It was not automatically resubmitted to avoid duplicate charges; please reconcile before submitting again.`;
                    const preservedMetadata: PendingDirectEditMetadata = {
                      ...directRecord.metadata,
                      submissionState:
                        directState === "submitted" ? "submitted" : "submission_uncertain",
                      lastErrorCode: "FAL_SUBMISSION_UNCERTAIN",
                      lastErrorMessage: uncertainMsg,
                      updatedAt: new Date().toISOString(),
                    };
                    await store.upsertAssistantSnapshot(
                      conversation.id,
                      user.id,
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
                  }
                } else if (directState === "pending" && !directRecord.isTerminal) {
                  agentService.restoreDirectEditRun?.(
                    directRecord.metadata,
                    directRecord.snapshot,
                  );
                }
              }
            }

            // Retrieve only from local in-memory direct-edit state; never fall through
            // to fal's remote Responses API for synthetic fal_edit_resp_* IDs.
            if (agentService.hasDirectEditRun?.(activeResponseId)) {
              const snapshot = await agentService.retrieveResponse(
                activeResponseId,
                conversation.id,
              );
              const existingAssistant = [...conversation.messages]
                .reverse()
                .find((m) => m.role === "assistant" && m.responseId === snapshot.responseId);
              if (existingAssistant) {
                await store.upsertAssistantSnapshot(
                  conversation.id,
                  user.id,
                  existingAssistant.id,
                  snapshot,
                );
              }
            }
          } else {
            // Remote fal Responses API sync remains strictly gated behind hasFalKey().
            const syncService =
              conversation.mode === "demo"
                ? demoAgentService
                : isCloudflareActiveResponse
                  ? cloudflareService?.hasResponse(activeResponseId)
                    ? cloudflareService
                    : null
                  : cloudflareService?.hasResponse(activeResponseId)
                    ? cloudflareService
                    : hasFalKey()
                      ? agentService
                      : null;
            if (syncService) {
              const snapshot = await syncService.retrieveResponse(
                activeResponseId,
                conversation.id,
              );
              const existingAssistant = [...conversation.messages]
                .reverse()
                .find((m) => m.role === "assistant" && m.responseId === snapshot.responseId);
              if (existingAssistant) {
                await store.upsertAssistantSnapshot(
                  conversation.id,
                  user.id,
                  existingAssistant.id,
                  snapshot,
                );
              }
            }
          }
        } catch (syncErr) {
          const mapped = mapSdkError(syncErr);
          console.warn(`[backend] Active response sync skipped (${mapped.code}): ${mapped.message}`);
        }
      }

      const refreshed = await store.get(conversation.id, user.id);
      if (!refreshed) {
        throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
      }
      res.json({ conversation: mediaSigner.signConversation(refreshed) });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError(
        "GET /api/conversations/:id",
        mapped,
        res.locals.requestId as string | undefined,
      );
      next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
    }
  });

  router.patch("/:id", validateBody(updateConversationSchema), async (req, res, next) => {
    try {
      const user = getAuthenticatedUser(res);
      const existing = await requireOwnedConversation(req.params.id, user.id);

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
      const updated = await store.updateCategoryHint(existing.id, user.id, body.categoryHint);
      if (!updated) {
        throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
      }
      res.json({ conversation: mediaSigner.signConversation(updated) });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/:id", async (req, res, next) => {
    try {
      const user = getAuthenticatedUser(res);
      const idCheck = uuidParamSchema.safeParse(req.params.id);
      if (!idCheck.success) {
        throw new HttpError(400, "VALIDATION_ERROR", "Invalid conversation identifier.");
      }

      const existing = await requireOwnedConversation(idCheck.data, user.id);
      if (existing.mode === "demo") {
        demoAgentService.abortConversationRuns(existing.id);
      } else {
        cloudflareService?.abortConversationRuns(existing.id);
        agentService.abortConversationRuns?.(existing.id);
      }

      const deletedStatus = await store.delete(existing.id, user.id);
      if (deletedStatus === "forbidden") {
        throw new HttpError(403, "FORBIDDEN", "You do not have access to delete this conversation.");
      }
      if (deletedStatus === "not_found") {
        throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Conversation not found.");
      }

      res.status(200).json({ id: existing.id, deleted: true });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    "/:id/messages",
    generationLimiter,
    validateBody(sendMessageSchema),
    async (req, res, next) => {
      const requestId = res.locals.requestId as string | undefined;
      let userId: string;
      let conversation;
      try {
        const user = getAuthenticatedUser(res);
        userId = user.id;
        conversation = await requireOwnedConversation(req.params.id, user.id);
      } catch (err) {
        next(err);
        return;
      }

      const user = getAuthenticatedUser(res);
      const body = req.body as z.infer<typeof sendMessageSchema>;
      const abortController = attachDisconnectAbort(res);
      let acquiredLiveSlot = false;
      let pendingReservationId: string | null = null;

      try {
        // Server-side mode enforcement: never execute a live provider turn when the
        // caller thinks it is in Demo Mode, and never silently mix modes on a conversation.
        if (body.mode !== undefined && body.mode !== conversation.mode) {
          throw new HttpError(
            409,
            "MODE_MISMATCH",
            `Requested mode (${body.mode}) does not match this conversation's mode (${conversation.mode}). Start a new session in the desired mode.`,
          );
        }
        if (
          conversation.mode === "demo" &&
          (body.provider === "cloudflare" ||
            body.provider === "fal" ||
            Boolean(body.falModel))
        ) {
          throw new HttpError(
            400,
            "DEMO_PROVIDER_NOT_ALLOWED",
            "Demo Mode uses locally bundled simulated samples only and cannot call Cloudflare Workers AI or fal.ai.",
          );
        }

        const attachmentRefs = body.attachments ?? [];
        const resolvedAttachments: ResolvedTurnAttachment[] = [];
        const messageAttachments: MessageAttachment[] = [];

        for (const ref of attachmentRefs) {
          if (ref.kind === "upload") {
            const uploaded = await store.getUpload(conversation.id, user.id, ref.id);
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
              onFalStorageUrl: (url) => {
                if (isAllowedArtifactMediaUrl(url)) {
                  void store.setUploadFalUrl(conversation.id, user.id, uploaded.id, url);
                }
              },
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
            const storedArtifact = await store.getArtifact(conversation.id, user.id, ref.id);
            if (!storedArtifact) {
              throw new HttpError(
                404,
                "ARTIFACT_NOT_FOUND",
                "Referenced artifact was not found in this active conversation.",
              );
            }
            const artifact = storedArtifact.artifact;
            const file = artifact.files[ref.fileIndex];
            if (!file) {
              throw new HttpError(
                404,
                "ARTIFACT_FILE_NOT_FOUND",
                "Referenced artifact file was not found.",
              );
            }
            if (conversation.mode === "demo" && (artifact.id.startsWith("cf_art_") || !artifact.isDemoSample)) {
              throw new HttpError(
                400,
                "INVALID_ATTACHMENT",
                "Live provider assets cannot be attached inside Demo Mode. Switch to Live Mode or use a Demo Sample asset.",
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
            const cfMemoryAsset =
              conversation.mode === "demo"
                ? undefined
                : cloudflareService?.resolveGeneratedAsset(
                    conversation.id,
                    artifact.id,
                    ref.fileIndex,
                  );
            const cfDbAsset =
              conversation.mode !== "demo" && !cfMemoryAsset && artifact.id.startsWith("cf_art_")
                ? await store.getGeneratedAsset(conversation.id, user.id, artifact.id, ref.fileIndex)
                : undefined;
            const cfAsset = cfMemoryAsset ?? cfDbAsset;

            if (artifact.id.startsWith("cf_art_") && !cfAsset) {
              throw new HttpError(
                410,
                "ARTIFACT_EXPIRED",
                "Generated Cloudflare image is no longer available in storage. Please regenerate or upload the image before editing.",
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

        let resolvedModelId = "demo";
        if (conversation.mode !== "demo") {
          if (isFalTurn) {
            resolvedModelId =
              resolvedAttachments.length > 0
                ? resolveAuthorizedFalEditModel(body.falModel)
                : resolveAuthorizedFalTextModel(body.falModel);
            activeService.assertConfigured?.();
          } else {
            resolvedModelId = CLOUDFLARE_IMAGE_MODEL;
            if (!cloudflareService?.isConfigured()) {
              throw new HttpError(
                503,
                "CLOUDFLARE_CONFIG_MISSING",
                "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be configured on the backend to generate images with Cloudflare Workers AI.",
              );
            }
            if (body.prompt.trim().length > CLOUDFLARE_MAX_PROMPT_LENGTH) {
              throw new HttpError(
                400,
                "CLOUDFLARE_PROMPT_TOO_LONG",
                `Cloudflare ${CLOUDFLARE_IMAGE_MODEL} prompts must be ${CLOUDFLARE_MAX_PROMPT_LENGTH} characters or fewer.`,
              );
            }
          }

          if (!inFlightLiveTracker.tryAcquire(user.id)) {
            throw new HttpError(
              429,
              "CONCURRENT_GENERATION_LIMIT",
              "Another live generation is already running for your account. Wait for it to finish or cancel it first.",
            );
          }
          acquiredLiveSlot = true;

          await reconcileOrphanedActiveRuns({
            userId: user.id,
            store,
            agentService,
            cloudflareService,
            staleRunTtlMs,
          });

          const reservation = await store.reserveLiveGenerationSlot({
            userId: user.id,
            conversationId: conversation.id,
            provider: activeService === cloudflareService ? "cloudflare" : "fal",
            modelId: resolvedModelId,
            dailyLiveLimit: user.dailyLiveLimit,
            maxConcurrentLiveRuns: maxConcurrentLiveRunsPerUser,
            staleBeforeIso: new Date(Date.now() - staleRunTtlMs).toISOString(),
            reservationStaleBeforeIso: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
          });

          if (!reservation.ok) {
            if (reservation.reason === "CONCURRENT_GENERATION_LIMIT") {
              throw new HttpError(
                429,
                "CONCURRENT_GENERATION_LIMIT",
                "Another live generation is already in progress for your account. Please wait or cancel the active run.",
              );
            }
            throw new HttpError(
              429,
              "DAILY_QUOTA_EXCEEDED",
              `Daily live generation limit (${user.dailyLiveLimit}) reached for this evaluator account. Demo Mode remains available.`,
            );
          }

          pendingReservationId = reservation.reservationId;
        }

        let falConversationId = conversation.falConversationId;
        let initialSnapshot;
        const assistantMessageId = randomUUID();
        const directEditHooks: DirectEditPersistenceHooks | undefined =
          isFalTurn && resolvedAttachments.length > 0
            ? {
                onBeforeSubmit: async (metadata) => {
                  const snapshotForPersist =
                    activeService.retrieveResponse
                      ? await activeService
                          .retrieveResponse(metadata.responseId, conversation.id)
                          .catch(() => undefined)
                      : undefined;
                  if (snapshotForPersist) {
                    await store.upsertAssistantSnapshot(
                      conversation.id,
                      user.id,
                      assistantMessageId,
                      snapshotForPersist,
                      { pendingDirectEdit: metadata },
                    );
                  } else {
                    await store.updateDirectEditSubmissionState({
                      responseId: metadata.responseId,
                      conversationId: conversation.id,
                      userId: user.id,
                      nextState: "submitting",
                      metadata,
                    });
                  }
                },
                onSubmitted: async (requestId, metadata) => {
                  await store.updateDirectEditSubmissionState({
                    responseId: metadata.responseId,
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
        try {
          if (!falConversationId || (isFalTurn && falConversationId.startsWith("cf_conv_"))) {
            falConversationId = await activeService.createConversation(
              conversation.title === "New Creative Session"
                ? deriveTitleFromPrompt(body.prompt)
                : conversation.title,
              abortController.signal,
            );
            await store.setFalConversationId(conversation.id, user.id, falConversationId);
          }

          initialSnapshot = await activeService.createResponse({
            conversationId: conversation.id,
            falConversationId,
            prompt: body.prompt,
            aspectRatio: body.aspectRatio,
            askWhenAmbiguous: body.askWhenAmbiguous,
            reviewBeforeGenerating: body.reviewBeforeGenerating,
            falModel: body.falModel,
            ...(conversation.mode === "demo" ? { categoryHint: conversation.categoryHint } : {}),
            attachments: resolvedAttachments.length > 0 ? resolvedAttachments : undefined,
            idempotencyKey: body.idempotencyKey,
            signal: abortController.signal,
            ...(directEditHooks ? { directEditHooks } : {}),
          });
        } catch (createErr) {
          if (pendingReservationId) {
            await store
              .releaseLiveGenerationReservation(pendingReservationId, user.id)
              .catch(() => undefined);
            pendingReservationId = null;
          }
          throw createErr;
        }

        if (pendingReservationId) {
          await store.commitLiveGenerationReservation(
            pendingReservationId,
            user.id,
            initialSnapshot.responseId,
          );
          pendingReservationId = null;
        }

        if (conversation.messages.length === 0 && conversation.title === "New Creative Session") {
          await store.updateTitle(conversation.id, user.id, deriveTitleFromPrompt(body.prompt));
        }

        const userMessage = {
          id: randomUUID(),
          role: "user" as const,
          text: body.prompt,
          createdAt: new Date().toISOString(),
          aspectRatio: body.aspectRatio,
          ...(messageAttachments.length > 0 ? { attachments: messageAttachments } : {}),
        };

        await store.appendMessage(conversation.id, user.id, userMessage);

        const signedUserMessage = {
          ...userMessage,
          ...(userMessage.attachments
            ? {
                attachments: userMessage.attachments.map((att) =>
                  mediaSigner.signAttachment(user.id, conversation.id, att),
                ),
              }
            : {}),
        };

        const currentTitle =
          (await store.get(conversation.id, user.id))?.title ?? conversation.title;

        initSse(res);
        writeSseEvent(res, "conversation", {
          conversationId: conversation.id,
          falConversationId,
          title: currentTitle,
          userMessage: signedUserMessage,
          assistantMessageId,
        });

        await streamResponseSnapshotsToSse({
          res,
          store,
          userId: user.id,
          mediaSigner,
          agentService: activeService,
          demoAgentService,
          cloudflareService: conversation.mode === "demo" ? null : cloudflareService,
          conversationId: conversation.id,
          assistantMessageId,
          initialSnapshot,
          abortController,
          requestId,
        });
      } catch (err) {
        if (res.headersSent) {
          if (!abortController.signal.aborted && !res.writableEnded) {
            const mapped = mapSdkError(err);
            logSafeAgentError("POST /api/conversations/:id/messages (SSE)", mapped, requestId);
            writeSseEvent(res, "error", {
              code: mapped.code,
              message: scrubErrorMessageForClient(mapped.message),
              ...(requestId ? { requestId } : {}),
            });
            res.end();
          }
          return;
        }

        const mapped = mapSdkError(err);
        logSafeAgentError("POST /api/conversations/:id/messages", mapped, requestId);
        next(new HttpError(mapped.statusCode, mapped.code, mapped.message));
      } finally {
        if (pendingReservationId) {
          await store
            .releaseLiveGenerationReservation(pendingReservationId, user.id)
            .catch(() => undefined);
        }
        if (acquiredLiveSlot) {
          inFlightLiveTracker.release(user.id);
        }
      }
    },
  );

  return router;
}
