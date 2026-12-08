import { useState } from "react";
import { Loader2, Menu, Sparkles } from "lucide-react";
import { MessageList } from "../components/MessageList";
import { PromptComposer } from "../components/PromptComposer";
import { SettingsModal } from "../components/SettingsModal";
import { Sidebar } from "../components/Sidebar";
import { WelcomeScreen } from "../components/WelcomeScreen";
import { useCreativeChat } from "../hooks/useCreativeChat";
import type { AspectRatioPreference } from "../types/chat";

export function StudioPage() {
  const {
    health,
    healthError,
    agentAuth,
    isCheckingAuth,
    conversations,
    activeConversation,
    activeCategory,
    setActiveCategory,
    settings,
    setSettings,
    isStreaming,
    isLoadingConversation,
    submittingInputId,
    cancellingResponseId,
    actionError,
    clearActionError,
    refreshAgentAuth,
    startNewConversation,
    selectConversation,
    removeConversation,
    sendPrompt,
    submitAnswer,
    cancelGeneration,
    reconnectStream,
    retryTurn,
  } = useCreativeChat();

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

  return (
    <div className="flex h-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <Sidebar
        conversations={conversations}
        activeConversationId={activeConversation?.id ?? null}
        activeCategory={activeCategory}
        isOpenMobile={isMobileSidebarOpen}
        onCloseMobile={() => setIsMobileSidebarOpen(false)}
        onNewConversation={(category) => startNewConversation(category)}
        onSelectConversation={(id) => void selectConversation(id)}
        onDeleteConversation={(id) => void removeConversation(id)}
        onSelectCategory={(category) => startNewConversation(category)}
        onOpenSettings={() => setIsSettingsOpen(true)}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-zinc-800/80 bg-zinc-950/80 px-4 backdrop-blur-md">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setIsMobileSidebarOpen(true)}
              aria-label="Open navigation menu"
              className="rounded-lg border border-zinc-800 p-1.5 text-zinc-300 hover:bg-zinc-900 md:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>
            <div className="flex min-w-0 items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-violet-400 md:hidden" />
              <h2 className="truncate text-sm font-medium text-zinc-200">
                {activeConversation ? activeConversation.title : "New Creative Session"}
              </h2>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${
                !health
                  ? "border-rose-500/30 bg-rose-500/10 text-rose-300"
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
                className={`h-1.5 w-1.5 rounded-full ${
                  !health
                    ? "bg-rose-400"
                    : !health.falConfigured
                      ? "bg-amber-400"
                      : agentAuth?.authenticated
                        ? "bg-emerald-400"
                        : agentAuth
                          ? "bg-rose-400"
                          : "bg-zinc-400"
                }`}
              />
              {!health
                ? "Offline"
                : !health.falConfigured
                  ? "FAL_KEY Needed"
                  : agentAuth?.authenticated
                    ? "fal Agent Connected"
                    : agentAuth
                      ? "Agent Auth Blocked"
                      : "Checking Auth..."}
            </span>
          </div>
        </header>

        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-[radial-gradient(ellipse_at_top,_rgba(124,58,237,0.08),_transparent_60%)]">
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
              messages={activeConversation.messages}
              submittingInputId={submittingInputId}
              cancellingResponseId={cancellingResponseId}
              onSubmitAnswer={submitAnswer}
              onCancelResponse={cancelGeneration}
              onReconnectResponse={reconnectStream}
              onRetryTurn={retryTurn}
            />
          ) : (
            <WelcomeScreen
              activeCategory={activeCategory}
              health={health}
              healthError={healthError}
              agentAuth={agentAuth}
              onSelectCategory={setActiveCategory}
              onSelectPrompt={handleSelectExamplePrompt}
            />
          )}
        </main>

        <PromptComposer
          value={draftPrompt}
          onChange={setDraftPrompt}
          aspectRatio={composerAspectRatio}
          onAspectRatioChange={setComposerAspectRatio}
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
        health={health}
        agentAuth={agentAuth}
        isCheckingAuth={isCheckingAuth}
        onVerifyAgentAuth={() => void refreshAgentAuth()}
      />
    </div>
  );
}
