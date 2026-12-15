import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiClientError,
  cancelResponse,
  createConversation,
  deleteConversation,
  fetchAgentAuthStatus,
  fetchCloudflareAuthStatus,
  fetchHealth,
  getConversation,
  listConversations,
  reconnectResponseStream,
  sendMessageStream,
  submitAnswerStream,
  updateConversationCategory,
  uploadMediaAttachment,
  type SseConversationPayload,
  type SseStreamHandlers,
} from "../services/api";
import {
  DEFAULT_FAL_EDIT_MODEL,
  DEFAULT_FAL_TEXT_MODEL,
  resolveFalCatalog,
} from "../config/falModels";
import type {
  AgentAuthStatus,
  AnswerSubmissionInput,
  AspectRatioPreference,
  CategoryFilter,
  ChatMessage,
  ConversationDetail,
  ConversationSummary,
  ExecutionMode,
  HealthStatus,
  LiveProvider,
  MessageAttachment,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
  StudioSettings,
} from "../types/chat";

const ACTIVE_CONVERSATION_STORAGE_KEY = "creativeflow_active_conversation_id";

function saveActiveConversationId(id: string | null): void {
  try {
    if (id) {
      window.sessionStorage.setItem(ACTIVE_CONVERSATION_STORAGE_KEY, id);
    } else {
      window.sessionStorage.removeItem(ACTIVE_CONVERSATION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors in restricted browser contexts.
  }
}

function readSavedConversationId(): string | null {
  try {
    return window.sessionStorage.getItem(ACTIVE_CONVERSATION_STORAGE_KEY);
  } catch {
    return null;
  }
}

const DEFAULT_SETTINGS: StudioSettings = {
  defaultAspectRatio: "auto",
  askWhenAmbiguous: true,
  reviewBeforeGenerating: false,
};

function createClientId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function useCreativeChat() {
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [agentAuth, setAgentAuth] = useState<AgentAuthStatus | null>(null);
  const [isCheckingAuth, setIsCheckingAuth] = useState(false);
  const [cloudflareAuth, setCloudflareAuth] = useState<AgentAuthStatus | null>(null);
  const [isCheckingCloudflareAuth, setIsCheckingCloudflareAuth] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversation, setActiveConversation] = useState<ConversationDetail | null>(null);
  const [activeCategory, setActiveCategory] = useState<CategoryFilter>("general");
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("live");
  const [liveProvider, setLiveProvider] = useState<LiveProvider>("auto");
  const [falTextModel, setFalTextModelState] = useState<string>(DEFAULT_FAL_TEXT_MODEL);
  const [falEditModel, setFalEditModelState] = useState<string>(DEFAULT_FAL_EDIT_MODEL);
  const [settings, setSettings] = useState<StudioSettings>(DEFAULT_SETTINGS);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isLoadingConversation, setIsLoadingConversation] = useState(false);
  const [isUploadingAttachment, setIsUploadingAttachment] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<MessageAttachment[]>([]);
  const [submittingInputId, setSubmittingInputId] = useState<string | null>(null);
  const [cancellingResponseId, setCancellingResponseId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const streamAbortRef = useRef<AbortController | null>(null);
  const activeConversationRef = useRef<ConversationDetail | null>(null);
  const activeCategoryRef = useRef<CategoryFilter>("general");
  const pendingAttachmentsRef = useRef<MessageAttachment[]>([]);
  const activeUploadsCountRef = useRef(0);
  const isUploadingRef = useRef(false);
  const isSubmittingPromptRef = useRef(false);
  const sessionEpochRef = useRef(0);
  const lastConfirmedCategoryRef = useRef<{
    conversationId: string;
    categoryHint: CategoryFilter;
  } | null>(null);
  const categorySyncSeqRef = useRef(0);
  const categorySyncQueueRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const pendingCategorySyncRef = useRef<Promise<boolean> | null>(null);

  useEffect(() => {
    activeConversationRef.current = activeConversation;
  }, [activeConversation]);

  useEffect(() => {
    activeCategoryRef.current = activeCategory;
  }, [activeCategory]);

  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments;
  }, [pendingAttachments]);

  const updatePendingAttachments = useCallback(
    (updater: MessageAttachment[] | ((prev: MessageAttachment[]) => MessageAttachment[])) => {
      setPendingAttachments((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        pendingAttachmentsRef.current = next;
        return next;
      });
    },
    [],
  );

  const refreshAgentAuth = useCallback(async () => {
    setIsCheckingAuth(true);
    try {
      const authStatus = await fetchAgentAuthStatus();
      setAgentAuth(authStatus);
    } catch (err) {
      setAgentAuth({
        authenticated: false,
        error: {
          code: "AUTH_CHECK_FAILED",
          message: err instanceof Error ? err.message : "Failed to verify fal Agent authentication.",
        },
      });
    } finally {
      setIsCheckingAuth(false);
    }
  }, []);

  const refreshCloudflareAuth = useCallback(async () => {
    setIsCheckingCloudflareAuth(true);
    try {
      const authStatus = await fetchCloudflareAuthStatus();
      setCloudflareAuth(authStatus);
    } catch (err) {
      setCloudflareAuth({
        authenticated: false,
        error: {
          code: "CLOUDFLARE_CHECK_FAILED",
          message:
            err instanceof Error
              ? err.message
              : "Failed to verify Cloudflare Workers AI credentials.",
        },
      });
    } finally {
      setIsCheckingCloudflareAuth(false);
    }
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      const data = await fetchHealth();
      setHealth(data);
      setHealthError(null);
      if (data.falModels) {
        const textIds = new Set(data.falModels.textModels.map((m) => m.id));
        const editIds = new Set(data.falModels.editModels.map((m) => m.id));
        setFalTextModelState((prev) =>
          textIds.has(prev) ? prev : data.falModels!.defaultTextModel || DEFAULT_FAL_TEXT_MODEL,
        );
        setFalEditModelState((prev) =>
          editIds.has(prev) ? prev : data.falModels!.defaultEditModel || DEFAULT_FAL_EDIT_MODEL,
        );
      }
      if (data.falConfigured) {
        void refreshAgentAuth();
      } else {
        setAgentAuth(null);
      }
      if (!data.cloudflareConfigured) {
        setCloudflareAuth(null);
      }
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : "Backend unavailable");
      setAgentAuth(null);
      setCloudflareAuth(null);
    }
  }, [refreshAgentAuth]);

  const setFalTextModel = useCallback(
    (modelId: string) => {
      const catalog = resolveFalCatalog(health?.falModels);
      if (catalog.textModels.some((m) => m.id === modelId)) {
        setFalTextModelState(modelId);
      }
    },
    [health?.falModels],
  );

  const setFalEditModel = useCallback(
    (modelId: string) => {
      const catalog = resolveFalCatalog(health?.falModels);
      if (catalog.editModels.some((m) => m.id === modelId)) {
        setFalEditModelState(modelId);
      }
    },
    [health?.falModels],
  );

  const refreshConversations = useCallback(async () => {
    try {
      const list = await listConversations();
      setConversations(list);
    } catch {
      // Health check already reports backend connectivity issues.
    }
  }, []);

  useEffect(() => {
    void refreshHealth();
    void refreshConversations();
    const savedId = readSavedConversationId();
    if (savedId) {
      const mountEpoch = sessionEpochRef.current;
      setIsLoadingConversation(true);
      void getConversation(savedId, { sync: true })
        .then((detail) => {
          if (sessionEpochRef.current !== mountEpoch) return;
          activeConversationRef.current = detail;
          activeCategoryRef.current = detail.categoryHint;
          lastConfirmedCategoryRef.current = {
            conversationId: detail.id,
            categoryHint: detail.categoryHint,
          };
          setActiveConversation(detail);
          setActiveCategory(detail.categoryHint);
          setExecutionMode(detail.mode ?? "live");
          setLiveProvider(detail.provider ?? "auto");
        })
        .catch(() => {
          if (sessionEpochRef.current === mountEpoch) {
            saveActiveConversationId(null);
          }
        })
        .finally(() => {
          setIsLoadingConversation(false);
        });
    }
    return () => {
      streamAbortRef.current?.abort();
    };
  }, [refreshHealth, refreshConversations]);

  const upsertAssistantMessage = useCallback(
    (
      targetConversationId: string,
      assistantMessageId: string,
      snapshot: NormalizedAgentSnapshot,
      isStillStreaming: boolean,
    ) => {
      setActiveConversation((prev) => {
        if (!prev || prev.id !== targetConversationId) return prev;
        const idx = prev.messages.findIndex(
          (m) =>
            m.id === assistantMessageId ||
            (m.role === "assistant" && m.responseId === snapshot.responseId),
        );

        const nextMessage: ChatMessage = {
          id: assistantMessageId,
          role: "assistant",
          text: snapshot.outputText,
          createdAt: idx >= 0 ? prev.messages[idx].createdAt : new Date().toISOString(),
          responseId: snapshot.responseId,
          snapshot,
          isStreaming: isStillStreaming && !snapshot.stopped,
        };

        const messages =
          idx >= 0
            ? prev.messages.map((m, i) => (i === idx ? nextMessage : m))
            : [...prev.messages, nextMessage];

        return {
          ...prev,
          falConversationId: prev.falConversationId ?? snapshot.falConversationId,
          activeResponseId: snapshot.terminal ? null : snapshot.responseId,
          updatedAt: new Date().toISOString(),
          messages,
        };
      });
    },
    [],
  );

  const markAssistantStreamSettled = useCallback(
    (targetConversationId: string, targetAssistantId: string, targetResponseId?: string) => {
      setActiveConversation((prev) => {
        if (!prev || prev.id !== targetConversationId) return prev;
        return {
          ...prev,
          messages: prev.messages.map((m) => {
            const matches =
              m.id === targetAssistantId ||
              (targetResponseId !== undefined &&
                m.role === "assistant" &&
                m.responseId === targetResponseId);
            return matches && m.isStreaming ? { ...m, isStreaming: false } : m;
          }),
        };
      });
    },
    [],
  );

  const finalizeUnexpectedSseEof = useCallback(
    (
      targetConversationId: string,
      targetAssistantId: string,
      targetResponseId: string | undefined,
      retryPrompt?: string,
      retryAttachments?: MessageAttachment[],
    ) => {
      setActiveConversation((prev) => {
        if (!prev || prev.id !== targetConversationId) return prev;
        return {
          ...prev,
          messages: prev.messages.map((m) => {
            const matches =
              m.id === targetAssistantId ||
              (targetResponseId !== undefined &&
                m.role === "assistant" &&
                m.responseId === targetResponseId);
            if (!matches) return m;

            if (m.snapshot) {
              return m.isStreaming ? { ...m, isStreaming: false } : m;
            }

            return {
              ...m,
              isStreaming: false,
              clientError: {
                code: "STREAM_ENDED_UNEXPECTEDLY",
                message: "Generation stream ended unexpectedly before receiving a status snapshot.",
                ...(retryPrompt ? { retryPrompt } : {}),
                ...(retryAttachments ? { retryAttachments } : {}),
              },
            };
          }),
        };
      });
    },
    [],
  );

  const createTrackedStreamHandlers = useCallback(
    (params: {
      conversationId: string;
      initialAssistantId: string;
      initialResponseId?: string;
      retryPrompt?: string;
      retryAttachments?: MessageAttachment[];
      onConversation?: (payload: SseConversationPayload) => void;
    }) => {
      const state = {
        settled: false,
        assistantId: params.initialAssistantId,
        responseId: params.initialResponseId,
      };

      const handlers: SseStreamHandlers = {
        onConversation: (payload) => {
          state.assistantId = payload.assistantMessageId;
          params.onConversation?.(payload);
        },
        onSnapshot: (payload) => {
          state.assistantId = payload.assistantMessageId;
          state.responseId = payload.snapshot.responseId;
          upsertAssistantMessage(params.conversationId, state.assistantId, payload.snapshot, true);
        },
        onDone: (payload) => {
          state.settled = true;
          state.assistantId = payload.assistantMessageId;
          state.responseId = payload.snapshot.responseId;
          upsertAssistantMessage(params.conversationId, state.assistantId, payload.snapshot, false);
        },
        onError: (payload) => {
          state.settled = true;
          const targetId = payload.assistantMessageId ?? state.assistantId;
          state.assistantId = targetId;
          state.responseId = payload.responseId ?? state.responseId;
          setActiveConversation((prev) => {
            if (!prev || prev.id !== params.conversationId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((m) => {
                const matches =
                  m.id === targetId ||
                  (state.responseId !== undefined &&
                    m.role === "assistant" &&
                    m.responseId === state.responseId);
                return matches
                  ? {
                      ...m,
                      isStreaming: false,
                      clientError: {
                        code: payload.code ?? "STREAM_ERROR",
                        message: payload.message ?? "Generation stream encountered an error.",
                        ...(params.retryPrompt ? { retryPrompt: params.retryPrompt } : {}),
                        ...(params.retryAttachments
                          ? { retryAttachments: params.retryAttachments }
                          : {}),
                      },
                    }
                  : m;
              }),
            };
          });
        },
      };

      return { handlers, state };
    },
    [upsertAssistantMessage],
  );

  const enqueueConversationCategorySync = useCallback(
    (conversationId: string, category: CategoryFilter): Promise<boolean> => {
      const requestEpoch = sessionEpochRef.current;
      const requestSeq = ++categorySyncSeqRef.current;

      if (activeConversationRef.current?.id === conversationId) {
        activeConversationRef.current = {
          ...activeConversationRef.current,
          categoryHint: category,
        };
      }
      setActiveConversation((prev) =>
        prev && prev.id === conversationId ? { ...prev, categoryHint: category } : prev,
      );

      const previousQueue = categorySyncQueueRef.current;
      const nextTask: Promise<boolean> = previousQueue
        .catch(() => true)
        .then(async () => {
          if (
            sessionEpochRef.current !== requestEpoch ||
            activeConversationRef.current?.id !== conversationId
          ) {
            return true;
          }

          const confirmed = lastConfirmedCategoryRef.current;
          if (
            confirmed &&
            confirmed.conversationId === conversationId &&
            confirmed.categoryHint === category
          ) {
            const isLatestNoop = categorySyncSeqRef.current === requestSeq;
            if (isLatestNoop && activeConversationRef.current?.id === conversationId) {
              activeCategoryRef.current = category;
              setActiveCategory(category);
              activeConversationRef.current = {
                ...activeConversationRef.current,
                categoryHint: category,
              };
              setActiveConversation((prev) =>
                prev && prev.id === conversationId ? { ...prev, categoryHint: category } : prev,
              );
            }
            return true;
          }

          try {
            const updated = await updateConversationCategory(conversationId, category);
            if (sessionEpochRef.current !== requestEpoch) {
              return true;
            }

            lastConfirmedCategoryRef.current = {
              conversationId: updated.id,
              categoryHint: updated.categoryHint,
            };

            const isLatestRequest = categorySyncSeqRef.current === requestSeq;
            if (isLatestRequest && activeConversationRef.current?.id === updated.id) {
              activeCategoryRef.current = updated.categoryHint;
              setActiveCategory(updated.categoryHint);
              activeConversationRef.current = {
                ...activeConversationRef.current,
                categoryHint: updated.categoryHint,
                updatedAt: updated.updatedAt,
              };
              setActiveConversation((prev) =>
                prev && prev.id === updated.id
                  ? { ...prev, categoryHint: updated.categoryHint, updatedAt: updated.updatedAt }
                  : prev,
              );
            }
            return true;
          } catch (err) {
            if (sessionEpochRef.current !== requestEpoch) {
              return true;
            }

            setActionError(
              err instanceof Error
                ? err.message
                : "Could not update studio category for the pending attachments.",
            );

            const isLatestRequest = categorySyncSeqRef.current === requestSeq;
            if (isLatestRequest && activeConversationRef.current?.id === conversationId) {
              const fallbackCategory =
                lastConfirmedCategoryRef.current?.conversationId === conversationId
                  ? lastConfirmedCategoryRef.current.categoryHint
                  : "general";
              activeCategoryRef.current = fallbackCategory;
              setActiveCategory(fallbackCategory);
              activeConversationRef.current = {
                ...activeConversationRef.current,
                categoryHint: fallbackCategory,
              };
              setActiveConversation((prev) =>
                prev && prev.id === conversationId
                  ? { ...prev, categoryHint: fallbackCategory }
                  : prev,
              );
            }
            return false;
          }
        });

      const settledTask = nextTask.finally(() => {
        if (pendingCategorySyncRef.current === settledTask) {
          pendingCategorySyncRef.current = null;
        }
      });

      categorySyncQueueRef.current = settledTask;
      pendingCategorySyncRef.current = settledTask;
      return settledTask;
    },
    [],
  );

  const startNewConversation = useCallback(
    (category: CategoryFilter = "general", modeOverride?: ExecutionMode) => {
      sessionEpochRef.current += 1;
      streamAbortRef.current?.abort();
      setIsStreaming(false);
      setActionError(null);
      if (modeOverride) {
        setExecutionMode(modeOverride);
      }
      activeCategoryRef.current = category;
      setActiveCategory(category);
      activeConversationRef.current = null;
      lastConfirmedCategoryRef.current = null;
      pendingCategorySyncRef.current = null;
      setActiveConversation(null);
      updatePendingAttachments([]);
      saveActiveConversationId(null);
    },
    [updatePendingAttachments],
  );

  const selectCategory = useCallback(
    async (category: CategoryFilter) => {
      activeCategoryRef.current = category;
      setActiveCategory(category);
      setActionError(null);

      const current = activeConversationRef.current;
      if (!current) {
        return;
      }

      if (current.messages.length > 0) {
        return;
      }

      const hasPendingOrInFlightUpload =
        pendingAttachmentsRef.current.length > 0 || activeUploadsCountRef.current > 0;
      if (!hasPendingOrInFlightUpload) {
        activeConversationRef.current = null;
        lastConfirmedCategoryRef.current = null;
        pendingCategorySyncRef.current = null;
        setActiveConversation(null);
        saveActiveConversationId(null);
        return;
      }

      const confirmedForCurrent = lastConfirmedCategoryRef.current;
      const alreadySyncedToTarget =
        current.categoryHint === category &&
        confirmedForCurrent?.conversationId === current.id &&
        confirmedForCurrent.categoryHint === category &&
        !pendingCategorySyncRef.current;
      if (alreadySyncedToTarget) {
        return;
      }

      await enqueueConversationCategorySync(current.id, category);
    },
    [enqueueConversationCategorySync],
  );

  const enterDemoMode = useCallback(
    (category?: CategoryFilter) => {
      sessionEpochRef.current += 1;
      streamAbortRef.current?.abort();
      setIsStreaming(false);
      setActionError(null);
      setExecutionMode("demo");
      if (category) {
        activeCategoryRef.current = category;
        setActiveCategory(category);
      }
      activeConversationRef.current = null;
      lastConfirmedCategoryRef.current = null;
      pendingCategorySyncRef.current = null;
      setActiveConversation(null);
      updatePendingAttachments([]);
      saveActiveConversationId(null);
    },
    [updatePendingAttachments],
  );

  const enterLiveMode = useCallback(
    (category?: CategoryFilter) => {
      sessionEpochRef.current += 1;
      streamAbortRef.current?.abort();
      setIsStreaming(false);
      setActionError(null);
      setExecutionMode("live");
      if (category) {
        activeCategoryRef.current = category;
        setActiveCategory(category);
      }
      activeConversationRef.current = null;
      lastConfirmedCategoryRef.current = null;
      pendingCategorySyncRef.current = null;
      setActiveConversation(null);
      updatePendingAttachments([]);
      saveActiveConversationId(null);
      void refreshHealth();
    },
    [refreshHealth, updatePendingAttachments],
  );

  const selectConversation = useCallback(
    async (conversationId: string) => {
      const selectEpoch = ++sessionEpochRef.current;
      streamAbortRef.current?.abort();
      setIsStreaming(false);
      setActionError(null);
      pendingCategorySyncRef.current = null;
      setIsLoadingConversation(true);
      try {
        const detail = await getConversation(conversationId, { sync: true });
        if (sessionEpochRef.current !== selectEpoch) return;
        activeConversationRef.current = detail;
        activeCategoryRef.current = detail.categoryHint;
        lastConfirmedCategoryRef.current = {
          conversationId: detail.id,
          categoryHint: detail.categoryHint,
        };
        setActiveConversation(detail);
        setActiveCategory(detail.categoryHint);
        setExecutionMode(detail.mode ?? "live");
        setLiveProvider(detail.provider ?? "auto");
        updatePendingAttachments([]);
        saveActiveConversationId(detail.id);
      } catch (err) {
        if (sessionEpochRef.current === selectEpoch) {
          setActionError(
            err instanceof Error ? err.message : "Failed to load conversation.",
          );
        }
      } finally {
        setIsLoadingConversation(false);
      }
    },
    [updatePendingAttachments],
  );

  const removeConversation = useCallback(
    async (conversationId: string) => {
      setActionError(null);
      try {
        await deleteConversation(conversationId);
        setConversations((prev) => prev.filter((c) => c.id !== conversationId));
        if (activeConversationRef.current?.id === conversationId) {
          sessionEpochRef.current += 1;
          activeConversationRef.current = null;
          lastConfirmedCategoryRef.current = null;
          pendingCategorySyncRef.current = null;
          updatePendingAttachments([]);
          saveActiveConversationId(null);
        }
        setActiveConversation((prev) => {
          if (prev?.id === conversationId) {
            saveActiveConversationId(null);
            return null;
          }
          return prev;
        });
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : "Failed to delete conversation.",
        );
      }
    },
    [updatePendingAttachments],
  );

  const attachUploadedFiles = useCallback(
    async (files: FileList | File[]) => {
      const fileArray = Array.from(files);
      if (
        fileArray.length === 0 ||
        isStreaming ||
        isUploadingAttachment ||
        isUploadingRef.current
      ) {
        return;
      }
      if (pendingAttachmentsRef.current.length >= 4) {
        setActionError("You can attach up to 4 reference images or videos per prompt.");
        return;
      }

      const uploadEpoch = sessionEpochRef.current;
      isUploadingRef.current = true;
      activeUploadsCountRef.current += 1;
      setIsUploadingAttachment(true);
      setActionError(null);

      try {
        if (pendingCategorySyncRef.current) {
          await pendingCategorySyncRef.current;
        }
        if (sessionEpochRef.current !== uploadEpoch) {
          return;
        }

        let targetConversation = activeConversationRef.current ?? activeConversation;
        let postCreateSyncPromise: Promise<boolean> | null = null;

        if (!targetConversation) {
          const initialCategory = activeCategoryRef.current;
          const created = await createConversation({
            categoryHint: initialCategory,
            mode: executionMode,
            ...(executionMode === "live" && liveProvider !== "auto"
              ? { provider: liveProvider }
              : {}),
          });
          if (sessionEpochRef.current !== uploadEpoch) {
            return;
          }

          lastConfirmedCategoryRef.current = {
            conversationId: created.id,
            categoryHint: created.categoryHint,
          };

          const latestCategory = activeCategoryRef.current;
          targetConversation =
            latestCategory !== created.categoryHint
              ? { ...created, categoryHint: latestCategory }
              : created;

          activeConversationRef.current = targetConversation;
          setActiveConversation(targetConversation);
          setExecutionMode(created.mode ?? executionMode);
          saveActiveConversationId(created.id);

          if (latestCategory !== created.categoryHint) {
            postCreateSyncPromise = enqueueConversationCategorySync(created.id, latestCategory);
          }
        }

        const remainingSlots = Math.max(0, 4 - pendingAttachmentsRef.current.length);
        const uploadedList: MessageAttachment[] = [];
        for (const file of fileArray.slice(0, remainingSlots)) {
          const uploaded = await uploadMediaAttachment(targetConversation.id, file);
          if (sessionEpochRef.current !== uploadEpoch) {
            return;
          }
          uploadedList.push(uploaded);
        }
        if (uploadedList.length > 0) {
          updatePendingAttachments((prev) => [...prev, ...uploadedList].slice(0, 4));
        }
        if (postCreateSyncPromise) {
          await postCreateSyncPromise;
        }
      } catch (err) {
        if (sessionEpochRef.current === uploadEpoch) {
          setActionError(
            err instanceof Error ? err.message : "Failed to upload reference image or video.",
          );
        }
      } finally {
        activeUploadsCountRef.current = Math.max(0, activeUploadsCountRef.current - 1);
        isUploadingRef.current = false;
        setIsUploadingAttachment(false);
      }
    },
    [
      activeConversation,
      enqueueConversationCategorySync,
      executionMode,
      isStreaming,
      isUploadingAttachment,
      liveProvider,
      updatePendingAttachments,
    ],
  );

  const attachArtifactReference = useCallback(
    (artifact: NormalizedArtifact, fileIndex = 0) => {
      const file = artifact.files[fileIndex];
      if (!file) return;
      const mediaType: "image" | "video" | null =
        artifact.mediaType === "video" || file.mimeType.startsWith("video/")
          ? "video"
          : artifact.mediaType === "image" || file.mimeType.startsWith("image/")
            ? "image"
            : null;
      if (!mediaType) return;

      setActionError(null);
      updatePendingAttachments((prev) => {
        if (prev.length >= 4) {
          setActionError("You can attach up to 4 reference images or videos per prompt.");
          return prev;
        }
        if (
          prev.some(
            (item) =>
              item.kind === "artifact" &&
              item.id === artifact.id &&
              (item.fileIndex ?? 0) === fileIndex,
          )
        ) {
          return prev;
        }
        return [
          ...prev,
          {
            id: artifact.id,
            kind: "artifact",
            mediaType,
            mimeType: file.mimeType,
            label: artifact.producedBy || (mediaType === "video" ? "Generated video" : "Generated image"),
            previewUrl: file.url,
            fileIndex,
          },
        ];
      });
    },
    [updatePendingAttachments],
  );

  const removePendingAttachment = useCallback(
    (attachmentId: string, fileIndex?: number) => {
      updatePendingAttachments((prev) =>
        prev.filter(
          (item) =>
            !(item.id === attachmentId && (fileIndex === undefined || item.fileIndex === fileIndex)),
        ),
      );
    },
    [updatePendingAttachments],
  );

  const sendPrompt = useCallback(
    async (
      promptText: string,
      overrideAspectRatio?: "auto" | AspectRatioPreference,
      overrideAttachments?: MessageAttachment[],
    ): Promise<boolean> => {
      const trimmed = promptText.trim();
      if (!trimmed || isStreaming || isSubmittingPromptRef.current) return false;
      isSubmittingPromptRef.current = true;
      const submitEpoch = sessionEpochRef.current;

      setActionError(null);
      try {
        while (pendingCategorySyncRef.current) {
          const syncOk = await pendingCategorySyncRef.current;
          if (!syncOk || sessionEpochRef.current !== submitEpoch) {
            return false;
          }
        }

        const activeAttachments = overrideAttachments ?? pendingAttachmentsRef.current;
        const selectedRatio = overrideAspectRatio ?? settings.defaultAspectRatio;
        const aspectRatio = selectedRatio === "auto" ? undefined : selectedRatio;

        let targetConversation = activeConversationRef.current ?? activeConversation;
        if (!targetConversation) {
          try {
            const createCategory = activeCategoryRef.current;
            const created = await createConversation({
              categoryHint: createCategory,
              mode: executionMode,
              ...(executionMode === "live" && liveProvider !== "auto"
                ? { provider: liveProvider }
                : {}),
            });
            if (sessionEpochRef.current !== submitEpoch) {
              return false;
            }
            lastConfirmedCategoryRef.current = {
              conversationId: created.id,
              categoryHint: created.categoryHint,
            };
            targetConversation = created;
            activeConversationRef.current = targetConversation;
            setActiveConversation(targetConversation);
            setExecutionMode(targetConversation.mode ?? executionMode);
            saveActiveConversationId(targetConversation.id);
          } catch (err) {
            if (sessionEpochRef.current === submitEpoch) {
              setActionError(
                err instanceof Error
                  ? err.message
                  : "Could not start a new conversation. Check backend connection.",
              );
            }
            return false;
          }
        }

        if (!overrideAttachments && activeAttachments.length > 0) {
          updatePendingAttachments([]);
        }

        const conversationId = targetConversation.id;
        const tempUserId = createClientId("user");
        const tempAssistantId = createClientId("assistant");
        const now = new Date().toISOString();

        const optimisticUser: ChatMessage = {
          id: tempUserId,
          role: "user",
          text: trimmed,
          createdAt: now,
          aspectRatio,
          ...(activeAttachments.length > 0 ? { attachments: activeAttachments } : {}),
        };
        const optimisticAssistant: ChatMessage = {
          id: tempAssistantId,
          role: "assistant",
          text: "",
          createdAt: now,
          isStreaming: true,
        };

        if (activeConversationRef.current?.id === conversationId) {
          activeConversationRef.current = {
            ...activeConversationRef.current,
            messages: [...activeConversationRef.current.messages, optimisticUser, optimisticAssistant],
          };
        }
        setActiveConversation((prev) => {
          if (!prev || prev.id !== conversationId) return prev;
          return {
            ...prev,
            messages: [...prev.messages, optimisticUser, optimisticAssistant],
          };
        });

        const controller = new AbortController();
        streamAbortRef.current = controller;
        setIsStreaming(true);

        const hasImageAttachments = activeAttachments.some((item) => item.mediaType === "image");
        const hasVideoAttachments = activeAttachments.some((item) => item.mediaType === "video");
        const isFalTextTurn =
          activeAttachments.length === 0 &&
          (liveProvider === "fal" ||
            (liveProvider === "auto" &&
              health !== null &&
              !health.cloudflareConfigured &&
              Boolean(health.falConfigured)));
        const selectedFalModel =
          targetConversation.mode !== "demo" && !hasVideoAttachments
            ? hasImageAttachments
              ? falEditModel
              : isFalTextTurn
                ? falTextModel
                : undefined
            : undefined;

        const { handlers, state: streamState } = createTrackedStreamHandlers({
          conversationId,
          initialAssistantId: tempAssistantId,
          retryPrompt: trimmed,
          retryAttachments: activeAttachments.length > 0 ? activeAttachments : undefined,
          onConversation: (payload) => {
            setActiveConversation((prev) => {
              if (!prev || prev.id !== conversationId) return prev;
              const updatedMessages = prev.messages.map((m) => {
                if (m.id === tempUserId) return payload.userMessage;
                if (m.id === tempAssistantId) {
                  return { ...m, id: payload.assistantMessageId };
                }
                return m;
              });
              return {
                ...prev,
                falConversationId: payload.falConversationId,
                title: payload.title,
                messages: updatedMessages,
              };
            });
          },
        });

        try {
          await sendMessageStream(
            conversationId,
            {
              prompt: trimmed,
              aspectRatio,
              askWhenAmbiguous: settings.askWhenAmbiguous,
              reviewBeforeGenerating: settings.reviewBeforeGenerating,
              ...(targetConversation.mode !== "demo" ? { provider: liveProvider } : {}),
              ...(selectedFalModel ? { falModel: selectedFalModel } : {}),
              ...(activeAttachments.length > 0
                ? {
                    attachments: activeAttachments.map((item) => ({
                      kind: item.kind,
                      id: item.id,
                      ...(item.fileIndex !== undefined ? { fileIndex: item.fileIndex } : {}),
                    })),
                  }
                : {}),
            },
            handlers,
            controller.signal,
          );

          if (!streamState.settled && !controller.signal.aborted) {
            finalizeUnexpectedSseEof(
              conversationId,
              streamState.assistantId,
              streamState.responseId,
              trimmed,
              activeAttachments.length > 0 ? activeAttachments : undefined,
            );
          }
        } catch (err) {
          if (err instanceof Error && err.name === "AbortError") {
            markAssistantStreamSettled(conversationId, streamState.assistantId, streamState.responseId);
            return true;
          }

          const code = err instanceof ApiClientError ? err.code : "REQUEST_FAILED";
          const message =
            err instanceof Error ? err.message : "Failed to send creative request.";

          setActiveConversation((prev) => {
            if (!prev || prev.id !== conversationId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === streamState.assistantId ||
                (streamState.responseId !== undefined &&
                  m.role === "assistant" &&
                  m.responseId === streamState.responseId)
                  ? {
                      ...m,
                      isStreaming: false,
                      clientError: {
                        code,
                        message,
                        retryPrompt: trimmed,
                        ...(activeAttachments.length > 0
                          ? { retryAttachments: activeAttachments }
                          : {}),
                      },
                    }
                  : m,
              ),
            };
          });
        } finally {
          setIsStreaming(false);
          if (streamAbortRef.current === controller) {
            streamAbortRef.current = null;
          }
          void refreshConversations();
        }
        return true;
      } finally {
        isSubmittingPromptRef.current = false;
      }
    },
    [
      activeConversation,
      createTrackedStreamHandlers,
      executionMode,
      falEditModel,
      falTextModel,
      finalizeUnexpectedSseEof,
      health,
      isStreaming,
      liveProvider,
      markAssistantStreamSettled,
      refreshConversations,
      settings.askWhenAmbiguous,
      settings.defaultAspectRatio,
      settings.reviewBeforeGenerating,
      updatePendingAttachments,
    ],
  );

  const submitAnswer = useCallback(
    async (
      responseId: string,
      inputRequestId: string,
      answer: AnswerSubmissionInput,
    ) => {
      if (!activeConversation || isStreaming) return;
      const conversationId = activeConversation.id;
      const targetAssistant = [...activeConversation.messages]
        .reverse()
        .find((m) => m.role === "assistant" && m.responseId === responseId);
      const assistantId = targetAssistant?.id ?? createClientId("assistant");

      const controller = new AbortController();
      streamAbortRef.current = controller;
      setSubmittingInputId(inputRequestId);
      setIsStreaming(true);

      setActiveConversation((prev) => {
        if (!prev || prev.id !== conversationId) return prev;
        return {
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === assistantId ? { ...m, isStreaming: true, clientError: undefined } : m,
          ),
        };
      });

      const { handlers, state: streamState } = createTrackedStreamHandlers({
        conversationId,
        initialAssistantId: assistantId,
        initialResponseId: responseId,
      });

      try {
        await submitAnswerStream(
          responseId,
          { inputRequestId, answer },
          handlers,
          controller.signal,
        );

        if (!streamState.settled && !controller.signal.aborted) {
          finalizeUnexpectedSseEof(
            conversationId,
            streamState.assistantId,
            streamState.responseId,
          );
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          markAssistantStreamSettled(conversationId, streamState.assistantId, streamState.responseId);
        } else {
          const message = err instanceof Error ? err.message : "Failed to submit answer.";
          const code = err instanceof ApiClientError ? err.code : "ANSWER_FAILED";
          setActiveConversation((prev) => {
            if (!prev || prev.id !== conversationId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === streamState.assistantId ||
                (streamState.responseId !== undefined &&
                  m.role === "assistant" &&
                  m.responseId === streamState.responseId)
                  ? {
                      ...m,
                      isStreaming: false,
                      clientError: { code, message },
                    }
                  : m,
              ),
            };
          });
        }
      } finally {
        setSubmittingInputId(null);
        setIsStreaming(false);
        if (streamAbortRef.current === controller) {
          streamAbortRef.current = null;
        }
        void refreshConversations();
      }
    },
    [
      activeConversation,
      createTrackedStreamHandlers,
      finalizeUnexpectedSseEof,
      isStreaming,
      markAssistantStreamSettled,
      refreshConversations,
    ],
  );

  const cancelGeneration = useCallback(
    async (responseId: string) => {
      if (!activeConversation) return;
      const conversationId = activeConversation.id;
      setCancellingResponseId(responseId);
      try {
        const { assistantMessageId, snapshot } = await cancelResponse(responseId);
        streamAbortRef.current?.abort();
        upsertAssistantMessage(conversationId, assistantMessageId, snapshot, false);
        setIsStreaming(false);
        void refreshConversations();
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to cancel generation.";
        setActiveConversation((prev) => {
          if (!prev || prev.id !== conversationId) return prev;
          return {
            ...prev,
            messages: prev.messages.map((m) =>
              m.responseId === responseId
                ? {
                    ...m,
                    clientError: { code: "CANCEL_FAILED", message },
                  }
                : m,
            ),
          };
        });
      } finally {
        setCancellingResponseId(null);
      }
    },
    [activeConversation, refreshConversations, upsertAssistantMessage],
  );

  const reconnectStream = useCallback(
    async (responseId: string) => {
      if (!activeConversation || isStreaming) return;
      const conversationId = activeConversation.id;
      const targetAssistant = [...activeConversation.messages]
        .reverse()
        .find((m) => m.role === "assistant" && m.responseId === responseId);
      const assistantId = targetAssistant?.id ?? createClientId("assistant");

      const controller = new AbortController();
      streamAbortRef.current = controller;
      setIsStreaming(true);

      setActiveConversation((prev) => {
        if (!prev || prev.id !== conversationId) return prev;
        return {
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === assistantId || (m.role === "assistant" && m.responseId === responseId)
              ? { ...m, isStreaming: true, clientError: undefined }
              : m,
          ),
        };
      });

      const { handlers, state: streamState } = createTrackedStreamHandlers({
        conversationId,
        initialAssistantId: assistantId,
        initialResponseId: responseId,
      });

      try {
        await reconnectResponseStream(responseId, handlers, controller.signal);

        if (!streamState.settled && !controller.signal.aborted) {
          finalizeUnexpectedSseEof(
            conversationId,
            streamState.assistantId,
            streamState.responseId,
          );
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          markAssistantStreamSettled(conversationId, streamState.assistantId, streamState.responseId);
        } else {
          const message = err instanceof Error ? err.message : "Could not reconnect stream.";
          const code = err instanceof ApiClientError ? err.code : "RECONNECT_FAILED";
          setActiveConversation((prev) => {
            if (!prev || prev.id !== conversationId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === streamState.assistantId ||
                (streamState.responseId !== undefined &&
                  m.role === "assistant" &&
                  m.responseId === streamState.responseId)
                  ? {
                      ...m,
                      isStreaming: false,
                      clientError: { code, message },
                    }
                  : m,
              ),
            };
          });
        }
      } finally {
        setIsStreaming(false);
        if (streamAbortRef.current === controller) {
          streamAbortRef.current = null;
        }
        void refreshConversations();
      }
    },
    [
      activeConversation,
      createTrackedStreamHandlers,
      finalizeUnexpectedSseEof,
      isStreaming,
      markAssistantStreamSettled,
      refreshConversations,
    ],
  );

  const retryTurn = useCallback(
    async (assistantMessage: ChatMessage) => {
      if (!activeConversation || isStreaming) return;

      const idx = activeConversation.messages.findIndex((m) => m.id === assistantMessage.id);
      let promptToRetry = assistantMessage.clientError?.retryPrompt;
      let attachmentsToRetry = assistantMessage.clientError?.retryAttachments;
      if ((!promptToRetry || !attachmentsToRetry) && idx > 0) {
        for (let i = idx - 1; i >= 0; i -= 1) {
          if (activeConversation.messages[i].role === "user") {
            promptToRetry = promptToRetry ?? activeConversation.messages[i].text;
            attachmentsToRetry = attachmentsToRetry ?? activeConversation.messages[i].attachments;
            break;
          }
        }
      }
      if (!promptToRetry) return;
      await sendPrompt(promptToRetry, undefined, attachmentsToRetry);
    },
    [activeConversation, isStreaming, sendPrompt],
  );

  return {
    health,
    healthError,
    agentAuth,
    isCheckingAuth,
    cloudflareAuth,
    isCheckingCloudflareAuth,
    conversations,
    activeConversation,
    activeCategory,
    setActiveCategory,
    executionMode,
    liveProvider,
    setLiveProvider,
    falTextModel,
    setFalTextModel,
    falEditModel,
    setFalEditModel,
    enterDemoMode,
    enterLiveMode,
    settings,
    setSettings,
    isStreaming,
    isLoadingConversation,
    isUploadingAttachment,
    pendingAttachments,
    attachUploadedFiles,
    attachArtifactReference,
    removePendingAttachment,
    submittingInputId,
    cancellingResponseId,
    actionError,
    clearActionError: () => setActionError(null),
    refreshHealth,
    refreshAgentAuth,
    refreshCloudflareAuth,
    selectCategory,
    startNewConversation,
    selectConversation,
    removeConversation,
    sendPrompt,
    submitAnswer,
    cancelGeneration,
    reconnectStream,
    retryTurn,
  };
}
