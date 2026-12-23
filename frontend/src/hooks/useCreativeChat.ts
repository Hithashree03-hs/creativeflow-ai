import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiClientError,
  cancelResponse,
  createConversation,
  deleteConversation,
  fetchAgentAuthStatus,
  fetchAuthSession,
  fetchCloudflareAuthStatus,
  fetchHealth,
  getAuthToken,
  getConversation,
  listConversations,
  loginEvaluator,
  logoutEvaluator,
  reconnectResponseStream,
  sendMessageStream,
  setAuthToken,
  setOnUnauthorizedHandler,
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
  AuthSessionUsage,
  CategoryFilter,
  ChatMessage,
  ConversationDetail,
  ConversationSummary,
  EvaluatorUser,
  ExecutionMode,
  HealthStatus,
  LiveProvider,
  MessageAttachment,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
  StudioSettings,
} from "../types/chat";

export type AuthStatus = "checking" | "authenticated" | "unauthenticated";

const ACTIVE_CONVERSATION_STORAGE_KEY = "creativeflow_active_conversation_id";
const DEFAULT_MAX_IMAGE_UPLOAD_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_VIDEO_UPLOAD_BYTES = 5 * 1024 * 1024;
const VIDEO_FILENAME_EXTENSION_PATTERN = /\.(mp4|webm|mov|qt)$/i;

function isVideoFileCandidate(file: File): boolean {
  const normalizedType = file.type.trim().toLowerCase();
  if (normalizedType.startsWith("video/")) {
    return true;
  }
  return VIDEO_FILENAME_EXTENSION_PATTERN.test(file.name);
}

function formatUploadLimitLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MiB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KiB`;
  }
  return `${bytes} bytes`;
}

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

function buildFailedSnapshotOnError(
  snapshot: NormalizedAgentSnapshot | undefined,
): NormalizedAgentSnapshot | undefined {
  if (!snapshot) return undefined;
  return {
    ...snapshot,
    status: "failed",
    phase: "finished",
    stopped: true,
    terminal: true,
    operations: snapshot.operations.map((op) =>
      op.status === "in_progress" || op.status === "queued"
        ? { ...op, status: "failed" }
        : op,
    ),
    activities: snapshot.activities.map((act) =>
      act.status === "running" ? { ...act, status: "completed" } : act,
    ),
  };
}

export function useCreativeChat() {
  const [authStatus, setAuthStatus] = useState<AuthStatus>(() =>
    getAuthToken() ? "checking" : "unauthenticated",
  );
  const [currentUser, setCurrentUser] = useState<EvaluatorUser | null>(null);
  const [usageStats, setUsageStats] = useState<AuthSessionUsage | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);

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
  const executionModeRef = useRef<ExecutionMode>("live");
  const pendingAttachmentsRef = useRef<MessageAttachment[]>([]);
  const activeUploadsCountRef = useRef(0);
  const isUploadingRef = useRef(false);
  const isSubmittingPromptRef = useRef(false);
  const sessionEpochRef = useRef(0);
  const authSessionEpochRef = useRef(0);
  const submitSeqRef = useRef(0);
  const uploadSeqRef = useRef(0);
  const currentUserIdRef = useRef<string | null>(null);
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
    executionModeRef.current = executionMode;
  }, [executionMode]);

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
    const epoch = sessionEpochRef.current;
    setIsCheckingAuth(true);
    try {
      const authStatus = await fetchAgentAuthStatus();
      if (sessionEpochRef.current !== epoch) return;
      setAgentAuth(authStatus);
    } catch (err) {
      if (sessionEpochRef.current !== epoch) return;
      setAgentAuth({
        authenticated: false,
        error: {
          code: "AUTH_CHECK_FAILED",
          message: err instanceof Error ? err.message : "Failed to verify fal Agent authentication.",
        },
      });
    } finally {
      if (sessionEpochRef.current === epoch) {
        setIsCheckingAuth(false);
      }
    }
  }, []);

  const refreshCloudflareAuth = useCallback(async () => {
    const epoch = sessionEpochRef.current;
    setIsCheckingCloudflareAuth(true);
    try {
      const authStatus = await fetchCloudflareAuthStatus();
      if (sessionEpochRef.current !== epoch) return;
      setCloudflareAuth(authStatus);
    } catch (err) {
      if (sessionEpochRef.current !== epoch) return;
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
      if (sessionEpochRef.current === epoch) {
        setIsCheckingCloudflareAuth(false);
      }
    }
  }, []);

  const refreshHealth = useCallback(async () => {
    const epoch = sessionEpochRef.current;
    try {
      const data = await fetchHealth();
      if (sessionEpochRef.current !== epoch) return;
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
      if (sessionEpochRef.current !== epoch) return;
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
    const epoch = sessionEpochRef.current;
    try {
      const list = await listConversations();
      if (sessionEpochRef.current !== epoch) return;
      setConversations(list);
    } catch {
      // Health check already reports backend connectivity issues.
    }
  }, []);

  const resetWorkspaceState = useCallback(() => {
    sessionEpochRef.current += 1;
    authSessionEpochRef.current += 1;
    submitSeqRef.current += 1;
    uploadSeqRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    activeUploadsCountRef.current = 0;
    isUploadingRef.current = false;
    isSubmittingPromptRef.current = false;
    categorySyncSeqRef.current += 1;
    categorySyncQueueRef.current = Promise.resolve(true);
    activeCategoryRef.current = "general";
    executionModeRef.current = "live";
    activeConversationRef.current = null;
    lastConfirmedCategoryRef.current = null;
    pendingCategorySyncRef.current = null;
    setIsStreaming(false);
    setIsLoadingConversation(false);
    setIsUploadingAttachment(false);
    setIsCheckingAuth(false);
    setIsCheckingCloudflareAuth(false);
    setSubmittingInputId(null);
    setCancellingResponseId(null);
    setActiveConversation(null);
    setConversations([]);
    setActiveCategory("general");
    setExecutionMode("live");
    setLiveProvider("auto");
    setFalTextModelState(DEFAULT_FAL_TEXT_MODEL);
    setFalEditModelState(DEFAULT_FAL_EDIT_MODEL);
    setSettings(DEFAULT_SETTINGS);
    setHealth(null);
    setHealthError(null);
    setAgentAuth(null);
    setCloudflareAuth(null);
    setActionError(null);
    updatePendingAttachments([]);
    saveActiveConversationId(null);
  }, [updatePendingAttachments]);

  const resetAuthenticatedState = useCallback(
    (reason?: string) => {
      resetWorkspaceState();
      currentUserIdRef.current = null;
      setCurrentUser(null);
      setUsageStats(null);
      setAuthStatus("unauthenticated");
      setAuthError(reason ?? null);
    },
    [resetWorkspaceState],
  );

  const loadAuthenticatedWorkspace = useCallback(() => {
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
          const restoredMode = detail.mode ?? "live";
          executionModeRef.current = restoredMode;
          setExecutionMode(restoredMode);
          setLiveProvider(detail.provider ?? "auto");
        })
        .catch(() => {
          if (sessionEpochRef.current === mountEpoch) {
            saveActiveConversationId(null);
          }
        })
        .finally(() => {
          if (sessionEpochRef.current === mountEpoch) {
            setIsLoadingConversation(false);
          }
        });
    }
  }, [refreshHealth, refreshConversations]);

  useEffect(() => {
    setOnUnauthorizedHandler((reason) => {
      resetAuthenticatedState(reason || "Your session has expired. Please sign in again.");
    });

    const token = getAuthToken();
    if (!token) {
      setAuthStatus("unauthenticated");
      return () => {
        setOnUnauthorizedHandler(null);
        streamAbortRef.current?.abort();
      };
    }

    const mountEpoch = sessionEpochRef.current;
    void fetchAuthSession()
      .then((session) => {
        if (sessionEpochRef.current !== mountEpoch) return;
        currentUserIdRef.current = session.user.id;
        setCurrentUser(session.user);
        setUsageStats(session.usage);
        setAuthError(null);
        setAuthStatus("authenticated");
        loadAuthenticatedWorkspace();
      })
      .catch((err) => {
        if (sessionEpochRef.current !== mountEpoch) return;
        setAuthToken(null);
        const expiredMsg =
          err instanceof ApiClientError && err.status === 401
            ? "Your session has expired. Please sign in again."
            : null;
        resetAuthenticatedState(expiredMsg ?? undefined);
      });

    return () => {
      setOnUnauthorizedHandler(null);
      streamAbortRef.current?.abort();
    };
  }, [loadAuthenticatedWorkspace, resetAuthenticatedState]);

  const login = useCallback(
    async (username: string, password: string): Promise<boolean> => {
      if (isLoggingIn) return false;
      setIsLoggingIn(true);
      setAuthError(null);
      try {
        const session = await loginEvaluator(username, password);
        resetWorkspaceState();
        currentUserIdRef.current = session.user.id;
        setCurrentUser(session.user);
        setUsageStats(session.usage);
        setAuthError(null);
        setAuthStatus("authenticated");
        loadAuthenticatedWorkspace();
        return true;
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : "Failed to sign in.");
        return false;
      } finally {
        setIsLoggingIn(false);
      }
    },
    [isLoggingIn, loadAuthenticatedWorkspace, resetWorkspaceState],
  );

  const logout = useCallback(async () => {
    sessionEpochRef.current += 1;
    authSessionEpochRef.current += 1;
    submitSeqRef.current += 1;
    uploadSeqRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    try {
      await logoutEvaluator();
    } finally {
      resetAuthenticatedState();
    }
  }, [resetAuthenticatedState]);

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

  const markAssistantStreamFailed = useCallback(
    (
      targetConversationId: string,
      targetAssistantId: string,
      targetResponseId: string | undefined,
      error: {
        code: string;
        message: string;
        retryPrompt?: string;
        retryAttachments?: MessageAttachment[];
      },
    ) => {
      setActiveConversation((prev) => {
        if (!prev || prev.id !== targetConversationId) return prev;
        const clearedActiveResponse =
          prev.activeResponseId !== null && prev.activeResponseId === targetResponseId;
        return {
          ...prev,
          activeResponseId: clearedActiveResponse ? null : prev.activeResponseId,
          messages: prev.messages.map((m) => {
            const matches =
              m.id === targetAssistantId ||
              (targetResponseId !== undefined &&
                m.role === "assistant" &&
                m.responseId === targetResponseId);
            if (!matches) return m;
            const failedSnapshot = buildFailedSnapshotOnError(m.snapshot);
            return {
              ...m,
              isStreaming: false,
              ...(failedSnapshot ? { snapshot: failedSnapshot } : {}),
              clientError: {
                code: error.code,
                message: error.message,
                ...(error.retryPrompt ? { retryPrompt: error.retryPrompt } : {}),
                ...(error.retryAttachments ? { retryAttachments: error.retryAttachments } : {}),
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
      epoch?: number;
      retryPrompt?: string;
      retryAttachments?: MessageAttachment[];
      onConversation?: (payload: SseConversationPayload) => void;
    }) => {
      const state = {
        settled: false,
        assistantId: params.initialAssistantId,
        responseId: params.initialResponseId,
      };
      const isStale = () => params.epoch !== undefined && sessionEpochRef.current !== params.epoch;

      const handlers: SseStreamHandlers = {
        onConversation: (payload) => {
          if (isStale()) return;
          state.assistantId = payload.assistantMessageId;
          params.onConversation?.(payload);
        },
        onSnapshot: (payload) => {
          if (isStale()) return;
          state.assistantId = payload.assistantMessageId;
          state.responseId = payload.snapshot.responseId;
          upsertAssistantMessage(params.conversationId, state.assistantId, payload.snapshot, true);
        },
        onDone: (payload) => {
          if (isStale()) return;
          state.settled = true;
          state.assistantId = payload.assistantMessageId;
          state.responseId = payload.snapshot.responseId;
          upsertAssistantMessage(params.conversationId, state.assistantId, payload.snapshot, false);
        },
        onError: (payload) => {
          if (isStale()) return;
          state.settled = true;
          const targetId = payload.assistantMessageId ?? state.assistantId;
          state.assistantId = targetId;
          state.responseId = payload.responseId ?? state.responseId;
          markAssistantStreamFailed(params.conversationId, targetId, state.responseId, {
            code: payload.code ?? "STREAM_ERROR",
            message: payload.message ?? "Generation stream encountered an error.",
            retryPrompt: params.retryPrompt,
            retryAttachments: params.retryAttachments,
          });
        },
      };

      return { handlers, state };
    },
    [markAssistantStreamFailed, upsertAssistantMessage],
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
        executionModeRef.current = modeOverride;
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
      executionModeRef.current = "demo";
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
      executionModeRef.current = "live";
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
        const selectedMode = detail.mode ?? "live";
        executionModeRef.current = selectedMode;
        setExecutionMode(selectedMode);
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
        if (sessionEpochRef.current === selectEpoch) {
          setIsLoadingConversation(false);
        }
      }
    },
    [updatePendingAttachments],
  );

  const removeConversation = useCallback(
    async (conversationId: string) => {
      const requestEpoch = sessionEpochRef.current;
      setActionError(null);
      try {
        await deleteConversation(conversationId);
        if (sessionEpochRef.current !== requestEpoch) return;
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
        if (sessionEpochRef.current !== requestEpoch) return;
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

      const remainingSlotsPrecheck = Math.max(0, 4 - pendingAttachmentsRef.current.length);
      const maxImageBytes = health?.uploadLimits?.maxImageBytes ?? DEFAULT_MAX_IMAGE_UPLOAD_BYTES;
      const maxVideoBytes = Math.max(
        0,
        health?.uploadLimits?.maxVideoBytes ?? DEFAULT_MAX_VIDEO_UPLOAD_BYTES,
      );
      for (const file of fileArray.slice(0, remainingSlotsPrecheck)) {
        if (isVideoFileCandidate(file)) {
          if (maxVideoBytes === 0) {
            setActionError("Video uploads are disabled while Video Studio V2 is coming soon.");
            return;
          }
          if (file.size > maxVideoBytes) {
            setActionError(
              `Uploaded video exceeds the ${formatUploadLimitLabel(maxVideoBytes)} limit while Video Studio V2 is coming soon.`,
            );
            return;
          }
        } else if (file.size > maxImageBytes) {
          setActionError(
            `Uploaded image exceeds the ${formatUploadLimitLabel(maxImageBytes)} limit.`,
          );
          return;
        }
      }

      const uploadEpoch = sessionEpochRef.current;
      const uploadAuthEpoch = authSessionEpochRef.current;
      const uploadSeq = ++uploadSeqRef.current;
      const uploadUserId = currentUserIdRef.current;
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
        let createdConversationId: string | null = null;
        let uploadedValidInTurn = false;

        if (!targetConversation) {
          const initialCategory = activeCategoryRef.current;
          const requestedMode = executionModeRef.current;
          const created = await createConversation({
            categoryHint: initialCategory,
            mode: requestedMode,
            ...(requestedMode === "live" && liveProvider !== "auto"
              ? { provider: liveProvider }
              : {}),
          });
          if (sessionEpochRef.current !== uploadEpoch) {
            if (
              authSessionEpochRef.current === uploadAuthEpoch &&
              currentUserIdRef.current === uploadUserId
            ) {
              await deleteConversation(created.id).catch(() => undefined);
            }
            return;
          }

          createdConversationId = created.id;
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
          const createdMode = created.mode ?? requestedMode;
          executionModeRef.current = createdMode;
          setExecutionMode(createdMode);
          saveActiveConversationId(created.id);

          if (latestCategory !== created.categoryHint) {
            postCreateSyncPromise = enqueueConversationCategorySync(created.id, latestCategory);
          }
        }

        try {
          const remainingSlots = Math.max(0, 4 - pendingAttachmentsRef.current.length);
          for (const file of fileArray.slice(0, remainingSlots)) {
            const uploaded = await uploadMediaAttachment(targetConversation.id, file);
            if (sessionEpochRef.current !== uploadEpoch) {
              if (
                authSessionEpochRef.current === uploadAuthEpoch &&
                currentUserIdRef.current === uploadUserId &&
                createdConversationId !== null &&
                !uploadedValidInTurn &&
                pendingAttachmentsRef.current.length === 0
              ) {
                await deleteConversation(createdConversationId).catch(() => undefined);
              }
              return;
            }
            uploadedValidInTurn = true;
            updatePendingAttachments((prev) => [...prev, uploaded].slice(0, 4));
          }
          if (postCreateSyncPromise) {
            await postCreateSyncPromise;
          }
        } catch (uploadErr) {
          const uploadErrorMessage =
            uploadErr instanceof Error
              ? uploadErr.message
              : "Failed to upload reference image or video.";
          const syncInFlight = postCreateSyncPromise ?? pendingCategorySyncRef.current;
          if (syncInFlight) {
            await syncInFlight.catch(() => false);
          }

          const sameAuthSession =
            authSessionEpochRef.current === uploadAuthEpoch &&
            currentUserIdRef.current === uploadUserId;
          const activeNow = activeConversationRef.current;
          const shouldCleanupOrphan =
            sameAuthSession &&
            createdConversationId !== null &&
            !uploadedValidInTurn &&
            pendingAttachmentsRef.current.length === 0 &&
            (activeNow?.id !== createdConversationId || activeNow.messages.length === 0);

          if (shouldCleanupOrphan && createdConversationId) {
            if (sessionEpochRef.current === uploadEpoch) {
              if (activeConversationRef.current?.id === createdConversationId) {
                activeConversationRef.current = null;
                lastConfirmedCategoryRef.current = null;
                pendingCategorySyncRef.current = null;
                setActiveConversation(null);
                saveActiveConversationId(null);
              }
              setConversations((prev) => prev.filter((c) => c.id !== createdConversationId));
            }
            await deleteConversation(createdConversationId).catch(() => undefined);
          }

          if (sessionEpochRef.current === uploadEpoch) {
            setActionError(uploadErrorMessage);
          }
        }
      } catch (err) {
        if (sessionEpochRef.current === uploadEpoch) {
          setActionError(
            err instanceof Error ? err.message : "Failed to upload reference image or video.",
          );
        }
      } finally {
        if (authSessionEpochRef.current === uploadAuthEpoch) {
          activeUploadsCountRef.current = Math.max(0, activeUploadsCountRef.current - 1);
        }
        if (uploadSeqRef.current === uploadSeq) {
          isUploadingRef.current = false;
          setIsUploadingAttachment(false);
        }
      }
    },
    [
      activeConversation,
      enqueueConversationCategorySync,
      executionMode,
      health?.uploadLimits,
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
      const submitAuthEpoch = authSessionEpochRef.current;
      const submitSeq = ++submitSeqRef.current;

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
        const requestedMode = executionModeRef.current;
        if (
          targetConversation &&
          targetConversation.mode &&
          targetConversation.mode !== requestedMode
        ) {
          setActionError(
            `Active session is in ${targetConversation.mode === "demo" ? "Demo" : "Live"} Mode, which does not match the selected ${requestedMode === "demo" ? "Demo" : "Live"} Mode. Start a new session before sending.`,
          );
          return false;
        }
        if (!targetConversation) {
          try {
            const createCategory = activeCategoryRef.current;
            const created = await createConversation({
              categoryHint: createCategory,
              mode: requestedMode,
              ...(requestedMode === "live" && liveProvider !== "auto"
                ? { provider: liveProvider }
                : {}),
            });
            if (sessionEpochRef.current !== submitEpoch) {
              return false;
            }
            if (created.mode && created.mode !== requestedMode) {
              setActionError(
                `Server returned a ${created.mode === "demo" ? "Demo" : "Live"} Mode session instead of ${requestedMode === "demo" ? "Demo" : "Live"} Mode. Prompt was not submitted.`,
              );
              return false;
            }
            lastConfirmedCategoryRef.current = {
              conversationId: created.id,
              categoryHint: created.categoryHint,
            };
            targetConversation = created;
            activeConversationRef.current = targetConversation;
            setActiveConversation(targetConversation);
            const createdMode = targetConversation.mode ?? requestedMode;
            executionModeRef.current = createdMode;
            setExecutionMode(createdMode);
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
        const effectiveSendMode: ExecutionMode = targetConversation.mode ?? requestedMode;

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
          effectiveSendMode !== "demo" && !hasVideoAttachments
            ? hasImageAttachments
              ? falEditModel
              : isFalTextTurn
                ? falTextModel
                : undefined
            : undefined;

        const { handlers, state: streamState } = createTrackedStreamHandlers({
          conversationId,
          initialAssistantId: tempAssistantId,
          epoch: submitEpoch,
          retryPrompt: trimmed,
          retryAttachments: activeAttachments.length > 0 ? activeAttachments : undefined,
          onConversation: (payload) => {
            if (sessionEpochRef.current !== submitEpoch) return;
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
              mode: effectiveSendMode,
              ...(effectiveSendMode !== "demo" ? { provider: liveProvider } : {}),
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

          if (
            sessionEpochRef.current === submitEpoch &&
            !streamState.settled &&
            !controller.signal.aborted
          ) {
            finalizeUnexpectedSseEof(
              conversationId,
              streamState.assistantId,
              streamState.responseId,
              trimmed,
              activeAttachments.length > 0 ? activeAttachments : undefined,
            );
          }
        } catch (err) {
          if (sessionEpochRef.current !== submitEpoch) {
            return false;
          }
          if (err instanceof Error && err.name === "AbortError") {
            markAssistantStreamSettled(conversationId, streamState.assistantId, streamState.responseId);
            return true;
          }

          const code = err instanceof ApiClientError ? err.code : "REQUEST_FAILED";
          const message =
            err instanceof Error ? err.message : "Failed to send creative request.";

          markAssistantStreamFailed(conversationId, streamState.assistantId, streamState.responseId, {
            code,
            message,
            retryPrompt: trimmed,
            retryAttachments: activeAttachments.length > 0 ? activeAttachments : undefined,
          });
        } finally {
          if (streamAbortRef.current === controller) {
            streamAbortRef.current = null;
          }
          if (sessionEpochRef.current === submitEpoch) {
            setIsStreaming(false);
            void refreshConversations();
          }
          if (authSessionEpochRef.current === submitAuthEpoch) {
            void fetchAuthSession()
              .then((s) => {
                if (authSessionEpochRef.current === submitAuthEpoch) {
                  setUsageStats(s.usage);
                }
              })
              .catch(() => undefined);
          }
        }
        return true;
      } finally {
        if (submitSeqRef.current === submitSeq) {
          isSubmittingPromptRef.current = false;
        }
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
      markAssistantStreamFailed,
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

      const answerEpoch = sessionEpochRef.current;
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
        epoch: answerEpoch,
      });

      try {
        await submitAnswerStream(
          responseId,
          { inputRequestId, answer },
          handlers,
          controller.signal,
        );

        if (
          sessionEpochRef.current === answerEpoch &&
          !streamState.settled &&
          !controller.signal.aborted
        ) {
          finalizeUnexpectedSseEof(
            conversationId,
            streamState.assistantId,
            streamState.responseId,
          );
        }
      } catch (err) {
        if (sessionEpochRef.current !== answerEpoch) return;
        if (err instanceof Error && err.name === "AbortError") {
          markAssistantStreamSettled(conversationId, streamState.assistantId, streamState.responseId);
        } else {
          const message = err instanceof Error ? err.message : "Failed to submit answer.";
          const code = err instanceof ApiClientError ? err.code : "ANSWER_FAILED";
          markAssistantStreamFailed(conversationId, streamState.assistantId, streamState.responseId, {
            code,
            message,
          });
        }
      } finally {
        if (streamAbortRef.current === controller) {
          streamAbortRef.current = null;
        }
        if (sessionEpochRef.current === answerEpoch) {
          setSubmittingInputId(null);
          setIsStreaming(false);
          void refreshConversations();
        }
      }
    },
    [
      activeConversation,
      createTrackedStreamHandlers,
      finalizeUnexpectedSseEof,
      isStreaming,
      markAssistantStreamFailed,
      markAssistantStreamSettled,
      refreshConversations,
    ],
  );

  const cancelGeneration = useCallback(
    async (responseId: string) => {
      if (!activeConversation) return;
      const cancelEpoch = sessionEpochRef.current;
      const conversationId = activeConversation.id;
      setCancellingResponseId(responseId);
      try {
        const { assistantMessageId, snapshot } = await cancelResponse(responseId);
        if (sessionEpochRef.current !== cancelEpoch) return;
        streamAbortRef.current?.abort();
        upsertAssistantMessage(conversationId, assistantMessageId, snapshot, false);
        setIsStreaming(false);
        void refreshConversations();
      } catch (err) {
        if (sessionEpochRef.current !== cancelEpoch) return;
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
        if (sessionEpochRef.current === cancelEpoch) {
          setCancellingResponseId(null);
        }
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

      const reconnectEpoch = sessionEpochRef.current;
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
        epoch: reconnectEpoch,
      });

      try {
        await reconnectResponseStream(responseId, handlers, controller.signal);

        if (
          sessionEpochRef.current === reconnectEpoch &&
          !streamState.settled &&
          !controller.signal.aborted
        ) {
          finalizeUnexpectedSseEof(
            conversationId,
            streamState.assistantId,
            streamState.responseId,
          );
        }
      } catch (err) {
        if (sessionEpochRef.current !== reconnectEpoch) return;
        if (err instanceof Error && err.name === "AbortError") {
          markAssistantStreamSettled(conversationId, streamState.assistantId, streamState.responseId);
        } else {
          const message = err instanceof Error ? err.message : "Could not reconnect stream.";
          const code = err instanceof ApiClientError ? err.code : "RECONNECT_FAILED";
          markAssistantStreamFailed(conversationId, streamState.assistantId, streamState.responseId, {
            code,
            message,
          });
        }
      } finally {
        if (streamAbortRef.current === controller) {
          streamAbortRef.current = null;
        }
        if (sessionEpochRef.current === reconnectEpoch) {
          setIsStreaming(false);
          void refreshConversations();
        }
      }
    },
    [
      activeConversation,
      createTrackedStreamHandlers,
      finalizeUnexpectedSseEof,
      isStreaming,
      markAssistantStreamFailed,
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
    authStatus,
    currentUser,
    usageStats,
    authError,
    isLoggingIn,
    login,
    logout,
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
