import { useEffect, useState } from "react";
import { Loader2, Menu, PlayCircle, Sparkles } from "lucide-react";
import { LoginScreen } from "../components/LoginScreen";
import { MessageList } from "../components/MessageList";
import { PromptComposer } from "../components/PromptComposer";
import { SettingsModal } from "../components/SettingsModal";
import { Sidebar } from "../components/Sidebar";
import { WelcomeScreen } from "../components/WelcomeScreen";
import { useCreativeChat } from "../hooks/useCreativeChat";
import type { AspectRatioPreference } from "../types/chat";

type CreativeChatState = ReturnType<typeof useCreativeChat>;

const LOGIN_PATH = "/login";

function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

function replaceLocationPath(targetPath: string): void {
  if (typeof window === "undefined") return;
  if (normalizePathname(window.location.pathname) === targetPath) return;
  window.history.replaceState(null, "", targetPath);
}

export function StudioPage() {
  const chat = useCreativeChat();
  const [pathname, setPathname] = useState(() =>
    typeof window !== "undefined" ? normalizePathname(window.location.pathname) : "/",
  );

  useEffect(() => {
    const handlePopState = () => {
      setPathname(normalizePathname(window.location.pathname));
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  useEffect(() => {
    if (chat.authStatus === "unauthenticated" && pathname !== LOGIN_PATH) {
      replaceLocationPath(LOGIN_PATH);
      setPathname(LOGIN_PATH);
    } else if (chat.authStatus === "authenticated" && pathname === LOGIN_PATH) {
      replaceLocationPath("/");
      setPathname("/");
    }
  }, [chat.authStatus, pathname]);

  const navigateToLogin = () => {
    replaceLocationPath(LOGIN_PATH);
    setPathname(LOGIN_PATH);
  };

  if (chat.authStatus === "checking") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 text-zinc-300">
        <div className="flex items-center gap-2.5 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
          Verifying evaluator session...
        </div>
      </div>
    );
  }

  if (chat.authStatus === "unauthenticated") {
    return (
      <LoginScreen
        onLogin={chat.login}
        isSubmitting={chat.isLoggingIn}
        errorMessage={chat.authError}
        onNavigateToLogin={navigateToLogin}
      />
    );
  }

  return <AuthenticatedStudio key={chat.currentUser?.id ?? "authenticated"} chat={chat} />;
}

function AuthenticatedStudio({ chat }: { chat: CreativeChatState }) {
  const {
    currentUser,
    usageStats,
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
    clearActionError,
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
  } = chat;

  const [draftPrompt, setDraftPrompt] = useState("");
  const [composerAspectRatio, setComposerAspectRatio] = useState<"auto" | AspectRatioPreference>(
    settings.defaultAspectRatio,
  );
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const handleSubmit = async () => {
    if (!draftPrompt.trim() || isStreaming) return;
    const text = draftPrompt;
    setDraftPrompt("");
    const submitted = await sendPrompt(text, composerAspectRatio);
    if (!submitted) {
      setDraftPrompt((prev) => prev || text);
    }
  };

  const handleSelectExamplePrompt = (prompt: string) => {
    setDraftPrompt(prompt);
  };

  const activeResponseId = activeConversation?.activeResponseId ?? null;
  const effectiveMode = activeConversation?.mode ?? executionMode;
  const isVideoCategory = activeCategory === "video";
  const isCloudflareEditBlocked =
    effectiveMode === "live" &&
    !isVideoCategory &&
    pendingAttachments.length > 0 &&
    liveProvider === "cloudflare" &&
    Boolean(health?.cloudflareConfigured);
  const usesCloudflareBadge =
    effectiveMode === "live" &&
    !isVideoCategory &&
    pendingAttachments.length === 0 &&
    liveProvider !== "fal" &&
    Boolean(health?.cloudflareConfigured);

  return (
    <div className="flex h-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <Sidebar
        conversations={conversations}
        activeConversationId={activeConversation?.id ?? null}
        activeCategory={activeCategory}
        executionMode={effectiveMode}
        cloudflareConfigured={Boolean(health?.cloudflareConfigured)}
        currentUser={currentUser}
        usageStats={usageStats}
        isOpenMobile={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
        onNewConversation={(category) => startNewConversation(category)}
        onSelectConversation={(id) => void selectConversation(id)}
        onDeleteConversation={(id) => void removeConversation(id)}
        onSelectCategory={(category) => void selectCategory(category)}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onLogout={() => void logout()}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-950/80 px-3 backdrop-blur-md sm:px-4">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setIsMobileSidebarOpen(true)}
              aria-label="Open navigation menu"
              className="shrink-0 rounded-lg border border-zinc-800 p-1.5 text-zinc-300 hover:bg-zinc-900 md:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-violet-400 md:hidden" />
              <h2 className="truncate text-sm font-medium text-zinc-200">
                {activeConversation ? activeConversation.title : "New Creative Session"}
              </h2>
            </div>
          </div>

          <div className="flex max-w-[62%] shrink-0 items-center gap-1.5 text-xs sm:max-w-none sm:gap-2">
            {effectiveMode === "demo" ? (
              <>
                <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-indigo-400/40 bg-indigo-500/15 px-2.5 py-1 text-[11px] font-medium text-indigo-200">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-300" />
                  <span className="truncate">Demo Mode (Simulated)</span>
                </span>
                <button
                  type="button"
                  onClick={() => enterLiveMode(activeCategory)}
                  className="shrink-0 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-violet-500/40 hover:text-white"
                >
                  Switch to Live Mode
                </button>
              </>
            ) : (
              <>
                <span
                  title={
                    isCloudflareEditBlocked
                      ? "Cloudflare Workers AI is text-to-image only. Switch provider to Auto or fal for image editing."
                      : undefined
                  }
                  className={`inline-flex min-w-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] sm:px-2.5 sm:py-1 ${
                    !health
                      ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                      : usesCloudflareBadge
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                        : isCloudflareEditBlocked || (liveProvider === "cloudflare" && !isVideoCategory)
                          ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                          : !health.falConfigured
                            ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                            : agentAuth?.authenticated
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                              : agentAuth
                                ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
                                : "border-zinc-700 bg-zinc-900 text-zinc-300"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                      !health
                        ? "bg-rose-400"
                        : usesCloudflareBadge
                          ? "bg-emerald-400"
                          : isCloudflareEditBlocked || (liveProvider === "cloudflare" && !isVideoCategory)
                            ? "bg-amber-400"
                            : !health.falConfigured
                              ? "bg-amber-400"
                              : agentAuth?.authenticated
                                ? "bg-emerald-400"
                                : agentAuth
                                  ? "bg-rose-400"
                                  : "bg-zinc-400"
                    }`}
                  />
                  <span className="shrink-0 rounded bg-black/25 px-1 py-0.5 text-[9px] font-semibold tracking-wider uppercase">
                    Live
                  </span>
                  <span className="truncate">
                    {!health
                      ? "Offline"
                      : usesCloudflareBadge
                        ? "Cloudflare · flux-1-schnell"
                        : isCloudflareEditBlocked
                          ? "Image Editing Requires fal"
                          : liveProvider === "cloudflare" && !isVideoCategory
                            ? "Cloudflare Config Needed"
                            : !health.falConfigured
                              ? "FAL_KEY Needed"
                              : agentAuth?.authenticated
                                ? "fal Agent Connected"
                                : agentAuth
                                  ? "Agent Auth Blocked"
                                  : "Checking Auth..."}
                  </span>
                </span>
                {health?.demoAvailable ? (
                  <button
                    type="button"
                    onClick={() => enterDemoMode(activeCategory)}
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-indigo-400/35 bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-200 transition hover:bg-indigo-500/25 sm:px-2.5 sm:py-1"
                  >
                    <PlayCircle className="h-3 w-3" />
                    Switch to Demo Mode
                  </button>
                ) : null}
              </>
            )}
          </div>
        </header>

        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-[radial-gradient(ellipse_at_top,_rgba(124,58,237,0.08),_transparent_60%)]">
          {effectiveMode === "demo" && activeConversation && activeConversation.messages.length > 0 ? (
            <div className="mx-auto mt-3 flex w-full max-w-4xl px-4 sm:px-6">
              <div className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-400/30 bg-indigo-500/10 px-3.5 py-2 text-[11px] text-indigo-200">
                <span>
                  <strong>Demo Mode Active:</strong> Progress updates and Demo Sample assets are
                  simulated locally and not generated by Cloudflare Workers AI or fal.ai.
                </span>
                <button
                  type="button"
                  onClick={() => enterLiveMode(activeCategory)}
                  className="font-medium text-indigo-100 underline decoration-indigo-300/50 hover:text-white"
                >
                  New Live Session
                </button>
              </div>
            </div>
          ) : null}
          {actionError ? (
            <div className="mx-auto mt-4 flex w-full max-w-4xl items-center justify-between gap-3 px-4 sm:px-6">
              <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
                <span>{actionError}</span>
                <button
                  type="button"
                  onClick={clearActionError}
                  className="rounded-md px-2 py-0.5 text-[11px] font-medium text-rose-100 hover:bg-rose-500/20"
                >
                  Dismiss
                </button>
              </div>
            </div>
          ) : null}
          {isLoadingConversation ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm text-zinc-400">
              <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
              Loading conversation...
            </div>
          ) : activeConversation && activeConversation.messages.length > 0 ? (
            <MessageList
              conversationId={activeConversation.id}
              isDemoConversation={activeConversation.mode === "demo"}
              messages={activeConversation.messages}
              submittingInputId={submittingInputId}
              cancellingResponseId={cancellingResponseId}
              onSubmitAnswer={submitAnswer}
              onCancelResponse={cancelGeneration}
              onReconnectResponse={reconnectStream}
              onRetryTurn={retryTurn}
              onUseArtifactAsInput={(artifact, fileIndex) => {
                attachArtifactReference(artifact, fileIndex);
              }}
            />
          ) : (
            <WelcomeScreen
              activeCategory={activeCategory}
              executionMode={effectiveMode}
              liveProvider={liveProvider}
              health={health}
              healthError={healthError}
              agentAuth={agentAuth}
              onSelectCategory={(category) => void selectCategory(category)}
              onSelectPrompt={handleSelectExamplePrompt}
              onEnterDemoMode={() => enterDemoMode(activeCategory)}
              onEnterLiveMode={() => enterLiveMode(activeCategory)}
            />
          )}
        </main>

        <PromptComposer
          value={draftPrompt}
          onChange={setDraftPrompt}
          aspectRatio={composerAspectRatio}
          onAspectRatioChange={setComposerAspectRatio}
          executionMode={effectiveMode}
          liveProvider={liveProvider}
          onLiveProviderChange={setLiveProvider}
          falConfigured={Boolean(health?.falConfigured)}
          falModelCatalog={health?.falModels}
          falTextModel={falTextModel}
          onFalTextModelChange={(nextModel) => {
            setFalTextModel(nextModel);
            if (effectiveMode === "live" && liveProvider !== "fal") {
              setLiveProvider("fal");
            }
          }}
          falEditModel={falEditModel}
          onFalEditModelChange={setFalEditModel}
          cloudflareConfigured={Boolean(health?.cloudflareConfigured)}
          isVideoCategory={isVideoCategory}
          attachments={pendingAttachments}
          isUploadingAttachment={isUploadingAttachment}
          uploadLimits={health?.uploadLimits}
          onAttachFiles={(files) => void attachUploadedFiles(files)}
          onRemoveAttachment={removePendingAttachment}
          isStreaming={isStreaming}
          canCancel={Boolean(activeResponseId)}
          onSubmit={() => void handleSubmit()}
          onCancel={() => {
            if (activeResponseId) {
              void cancelGeneration(activeResponseId);
            }
          }}
          hasConversation={Boolean(activeConversation && activeConversation.messages.length > 0)}
        />
      </div>

      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        settings={settings}
        onChange={(next) => {
          setSettings(next);
          setComposerAspectRatio(next.defaultAspectRatio);
        }}
        executionMode={effectiveMode}
        liveProvider={liveProvider}
        onChangeLiveProvider={setLiveProvider}
        falTextModel={falTextModel}
        onChangeFalTextModel={setFalTextModel}
        falEditModel={falEditModel}
        onChangeFalEditModel={setFalEditModel}
        onSwitchMode={(nextMode) => {
          if (nextMode === "demo") {
            enterDemoMode(activeCategory);
          } else {
            enterLiveMode(activeCategory);
          }
        }}
        health={health}
        agentAuth={agentAuth}
        isCheckingAuth={isCheckingAuth}
        onVerifyAgentAuth={() => void refreshAgentAuth()}
        cloudflareAuth={cloudflareAuth}
        isCheckingCloudflareAuth={isCheckingCloudflareAuth}
        onVerifyCloudflareAuth={() => void refreshCloudflareAuth()}
      />
    </div>
  );
}
