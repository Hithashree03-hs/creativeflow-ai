import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiClientError,
  cancelResponse,
  createConversation,
  deleteConversation,
  fetchAgentAuthStatus,
  fetchHealth,
  getConversation,
  listConversations,
  reconnectResponseStream,
  sendMessageStream,
  submitAnswerStream,
  type SseStreamHandlers,
} from "../services/api";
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
  NormalizedAgentSnapshot,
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
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversation, setActiveConversation] = useState<ConversationDetail | null>(null);
  const [activeCategory, setActiveCategory] = useState<CategoryFilter>("general");
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("live");
  const [settings, setSettings] = useState<StudioSettings>(DEFAULT_SETTINGS);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isLoadingConversation, setIsLoadingConversation] = useState(false);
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

  const refreshHealth = useCallback(async () => {
    try {
      const data = await fetchHealth();
      setHealth(data);
      setHealthError(null);
      if (data.falConfigured) {
        void refreshAgentAuth();
      } else {
        setAgentAuth(null);
      }
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : "Backend unavailable");
      setAgentAuth(null);
    }
  }, [refreshAgentAuth]);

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

  const sendPrompt = useCallback(
    async (
      promptText: string,
      overrideAspectRatio?: "auto" | AspectRatioPreference,
    ): Promise<boolean> => {
      const trimmed = promptText.trim();
      if (!trimmed || isStreaming) return false;

      setActionError(null);
      const selectedRatio = overrideAspectRatio ?? settings.defaultAspectRatio;
      const aspectRatio = selectedRatio === "auto" ? undefined : selectedRatio;

      let targetConversation = activeConversation;
      if (!targetConversation) {
        try {
          targetConversation = await createConversation({
            categoryHint: activeCategory,
            mode: executionMode,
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

      try {
        await sendMessageStream(
          conversationId,
          {
            prompt: trimmed,
            aspectRatio,
            askWhenAmbiguous: settings.askWhenAmbiguous,
            reviewBeforeGenerating: settings.reviewBeforeGenerating,
          },
          buildStreamHandlers(conversationId, tempUserId, tempAssistantId, trimmed),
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
      isStreaming,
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
      if (!promptToRetry && idx > 0) {
        for (let i = idx - 1; i >= 0; i -= 1) {
          if (activeConversation.messages[i].role === "user") {
            promptToRetry = activeConversation.messages[i].text;
            break;
          }
        }
      }
      if (!promptToRetry) return;
      await sendPrompt(promptToRetry);
    },
    [activeConversation, isStreaming, sendPrompt],
  );

  return {
    health,
    healthError,
    agentAuth,
    isCheckingAuth,
    conversations,
    activeConversation,
    activeCategory,
    setActiveCategory,
    executionMode,
    enterDemoMode,
    enterLiveMode,
    settings,
    setSettings,
    isStreaming,
    isLoadingConversation,
    submittingInputId,
    cancellingResponseId,
    actionError,
    clearActionError: () => setActionError(null),
    refreshHealth,
    refreshAgentAuth,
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
