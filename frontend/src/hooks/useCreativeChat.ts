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
  uploadMediaAttachment,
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
      setIsLoadingConversation(true);
      void getConversation(savedId, { sync: true })
        .then((detail) => {
          setActiveConversation(detail);
          setActiveCategory(detail.categoryHint);
          setExecutionMode(detail.mode ?? "live");
          setLiveProvider(detail.provider ?? "auto");
        })
        .catch(() => {
          saveActiveConversationId(null);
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

  const buildStreamHandlers = useCallback(
    (
      conversationId: string,
      tempUserId: string,
      tempAssistantId: string,
      originalPrompt: string,
      originalAttachments?: MessageAttachment[],
    ): SseStreamHandlers => {
      let currentAssistantId = tempAssistantId;

      return {
        onConversation: (payload) => {
          currentAssistantId = payload.assistantMessageId;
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
        onSnapshot: (payload) => {
          currentAssistantId = payload.assistantMessageId;
          upsertAssistantMessage(conversationId, currentAssistantId, payload.snapshot, true);
        },
        onDone: (payload) => {
          currentAssistantId = payload.assistantMessageId;
          upsertAssistantMessage(conversationId, currentAssistantId, payload.snapshot, false);
        },
        onError: (payload) => {
          const targetId = payload.assistantMessageId ?? currentAssistantId;
          setActiveConversation((prev) => {
            if (!prev || prev.id !== conversationId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === targetId
                  ? {
                      ...m,
                      isStreaming: false,
                      clientError: {
                        code: payload.code ?? "STREAM_ERROR",
                        message: payload.message ?? "Generation stream encountered an error.",
                        retryPrompt: originalPrompt,
                        retryAttachments: originalAttachments,
                      },
                    }
                  : m,
              ),
            };
          });
        },
      };
    },
    [upsertAssistantMessage],
  );

  const startNewConversation = useCallback(
    (category: CategoryFilter = "general", modeOverride?: ExecutionMode) => {
      streamAbortRef.current?.abort();
      setIsStreaming(false);
      setActionError(null);
      if (modeOverride) {
        setExecutionMode(modeOverride);
      }
      setActiveCategory(category);
      setActiveConversation(null);
      setPendingAttachments([]);
      saveActiveConversationId(null);
    },
    [],
  );

  const enterDemoMode = useCallback((category?: CategoryFilter) => {
    streamAbortRef.current?.abort();
    setIsStreaming(false);
    setActionError(null);
    setExecutionMode("demo");
    if (category) {
      setActiveCategory(category);
    }
    setActiveConversation(null);
    setPendingAttachments([]);
    saveActiveConversationId(null);
  }, []);

  const enterLiveMode = useCallback(
    (category?: CategoryFilter) => {
      streamAbortRef.current?.abort();
      setIsStreaming(false);
      setActionError(null);
      setExecutionMode("live");
      if (category) {
        setActiveCategory(category);
      }
      setActiveConversation(null);
      setPendingAttachments([]);
      saveActiveConversationId(null);
      void refreshHealth();
    },
    [refreshHealth],
  );

  const selectConversation = useCallback(
    async (conversationId: string) => {
      streamAbortRef.current?.abort();
      setIsStreaming(false);
      setActionError(null);
      setIsLoadingConversation(true);
      try {
        const detail = await getConversation(conversationId, { sync: true });
        setActiveConversation(detail);
        setActiveCategory(detail.categoryHint);
        setExecutionMode(detail.mode ?? "live");
        setLiveProvider(detail.provider ?? "auto");
        setPendingAttachments([]);
        saveActiveConversationId(detail.id);
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : "Failed to load conversation.",
        );
      } finally {
        setIsLoadingConversation(false);
      }
    },
    [],
  );

  const removeConversation = useCallback(
    async (conversationId: string) => {
      setActionError(null);
      try {
        await deleteConversation(conversationId);
        setConversations((prev) => prev.filter((c) => c.id !== conversationId));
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
    [],
  );

  const attachUploadedFiles = useCallback(
    async (files: FileList | File[]) => {
      const fileArray = Array.from(files);
      if (fileArray.length === 0 || isStreaming || isUploadingAttachment) return;
      if (pendingAttachments.length >= 4) {
        setActionError("You can attach up to 4 reference images or videos per prompt.");
        return;
      }

      setActionError(null);
      let targetConversation = activeConversation;
      if (!targetConversation) {
        try {
          targetConversation = await createConversation({
            categoryHint: activeCategory,
            mode: executionMode,
            ...(executionMode === "live" && liveProvider !== "auto"
              ? { provider: liveProvider }
              : {}),
          });
          setActiveConversation(targetConversation);
          setExecutionMode(targetConversation.mode ?? executionMode);
          saveActiveConversationId(targetConversation.id);
        } catch (err) {
          setActionError(
            err instanceof Error
              ? err.message
              : "Could not start a conversation for media upload.",
          );
          return;
        }
      }

      setIsUploadingAttachment(true);
      try {
        const remainingSlots = Math.max(0, 4 - pendingAttachments.length);
        const uploadedList: MessageAttachment[] = [];
        for (const file of fileArray.slice(0, remainingSlots)) {
          const uploaded = await uploadMediaAttachment(targetConversation.id, file);
          uploadedList.push(uploaded);
        }
        if (uploadedList.length > 0) {
          setPendingAttachments((prev) => [...prev, ...uploadedList].slice(0, 4));
        }
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : "Failed to upload reference image or video.",
        );
      } finally {
        setIsUploadingAttachment(false);
      }
    },
    [
      activeCategory,
      activeConversation,
      executionMode,
      isStreaming,
      isUploadingAttachment,
      liveProvider,
      pendingAttachments.length,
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
      setPendingAttachments((prev) => {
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
    [],
  );

  const removePendingAttachment = useCallback((attachmentId: string, fileIndex?: number) => {
    setPendingAttachments((prev) =>
      prev.filter(
        (item) =>
          !(item.id === attachmentId && (fileIndex === undefined || item.fileIndex === fileIndex)),
      ),
    );
  }, []);

  const sendPrompt = useCallback(
    async (
      promptText: string,
      overrideAspectRatio?: "auto" | AspectRatioPreference,
      overrideAttachments?: MessageAttachment[],
    ): Promise<boolean> => {
      const trimmed = promptText.trim();
      if (!trimmed || isStreaming) return false;

      const activeAttachments = overrideAttachments ?? pendingAttachments;
      setActionError(null);
      const selectedRatio = overrideAspectRatio ?? settings.defaultAspectRatio;
      const aspectRatio = selectedRatio === "auto" ? undefined : selectedRatio;

      let targetConversation = activeConversation;
      if (!targetConversation) {
        try {
          targetConversation = await createConversation({
            categoryHint: activeCategory,
            mode: executionMode,
            ...(executionMode === "live" && liveProvider !== "auto"
              ? { provider: liveProvider }
              : {}),
          });
          setActiveConversation(targetConversation);
          setExecutionMode(targetConversation.mode ?? executionMode);
          saveActiveConversationId(targetConversation.id);
        } catch (err) {
          setActionError(
            err instanceof Error
              ? err.message
              : "Could not start a new conversation. Check backend connection.",
          );
          return false;
        }
      }

      if (!overrideAttachments && activeAttachments.length > 0) {
        setPendingAttachments([]);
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
        (liveProvider === "fal" || !health?.cloudflareConfigured);
      const selectedFalModel =
        targetConversation.mode !== "demo" && !hasVideoAttachments
          ? hasImageAttachments
            ? falEditModel
            : isFalTextTurn
              ? falTextModel
              : undefined
          : undefined;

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
          buildStreamHandlers(
            conversationId,
            tempUserId,
            tempAssistantId,
            trimmed,
            activeAttachments.length > 0 ? activeAttachments : undefined,
          ),
          controller.signal,
        );
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          setActiveConversation((prev) => {
            if (!prev || prev.id !== conversationId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === tempAssistantId ? { ...m, isStreaming: false } : m,
              ),
            };
          });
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
              m.id === tempAssistantId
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
    },
    [
      activeCategory,
      activeConversation,
      buildStreamHandlers,
      executionMode,
      falEditModel,
      falTextModel,
      health?.cloudflareConfigured,
      isStreaming,
      liveProvider,
      pendingAttachments,
      refreshConversations,
      settings.askWhenAmbiguous,
      settings.defaultAspectRatio,
      settings.reviewBeforeGenerating,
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

      try {
        await submitAnswerStream(
          responseId,
          { inputRequestId, answer },
          {
            onSnapshot: (payload) => {
              upsertAssistantMessage(conversationId, payload.assistantMessageId, payload.snapshot, true);
            },
            onDone: (payload) => {
              upsertAssistantMessage(conversationId, payload.assistantMessageId, payload.snapshot, false);
            },
            onError: (payload) => {
              setActiveConversation((prev) => {
                if (!prev || prev.id !== conversationId) return prev;
                return {
                  ...prev,
                  messages: prev.messages.map((m) =>
                    m.id === assistantId
                      ? {
                          ...m,
                          isStreaming: false,
                          clientError: {
                            code: payload.code ?? "ANSWER_FAILED",
                            message: payload.message ?? "Failed to submit response input.",
                          },
                        }
                      : m,
                  ),
                };
              });
            },
          },
          controller.signal,
        );
      } catch (err) {
        if (!(err instanceof Error && err.name === "AbortError")) {
          const message = err instanceof Error ? err.message : "Failed to submit answer.";
          const code = err instanceof ApiClientError ? err.code : "ANSWER_FAILED";
          setActiveConversation((prev) => {
            if (!prev || prev.id !== conversationId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === assistantId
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
    [activeConversation, isStreaming, refreshConversations, upsertAssistantMessage],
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
      const controller = new AbortController();
      streamAbortRef.current = controller;
      setIsStreaming(true);

      try {
        await reconnectResponseStream(
          responseId,
          {
            onSnapshot: (payload) => {
              upsertAssistantMessage(conversationId, payload.assistantMessageId, payload.snapshot, true);
            },
            onDone: (payload) => {
              upsertAssistantMessage(conversationId, payload.assistantMessageId, payload.snapshot, false);
            },
            onError: (payload) => {
              setActiveConversation((prev) => {
                if (!prev || prev.id !== conversationId) return prev;
                return {
                  ...prev,
                  messages: prev.messages.map((m) =>
                    m.responseId === responseId
                      ? {
                          ...m,
                          isStreaming: false,
                          clientError: {
                            code: payload.code ?? "RECONNECT_FAILED",
                            message: payload.message ?? "Could not reconnect stream.",
                          },
                        }
                      : m,
                  ),
                };
              });
            },
          },
          controller.signal,
        );
      } catch (err) {
        if (!(err instanceof Error && err.name === "AbortError")) {
          const message = err instanceof Error ? err.message : "Could not reconnect stream.";
          const code = err instanceof ApiClientError ? err.code : "RECONNECT_FAILED";
          setActiveConversation((prev) => {
            if (!prev || prev.id !== conversationId) return prev;
            return {
              ...prev,
              messages: prev.messages.map((m) =>
                m.responseId === responseId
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
    [activeConversation, isStreaming, refreshConversations, upsertAssistantMessage],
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
