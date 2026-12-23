import {
  Image as ImageIcon,
  LogOut,
  MessageSquare,
  Plus,
  Settings,
  Sparkles,
  Trash2,
  UserCheck,
  Video,
  X,
} from "lucide-react";
import type {
  AuthSessionUsage,
  CategoryFilter,
  ConversationSummary,
  EvaluatorUser,
  ExecutionMode,
} from "../types/chat";

interface SidebarProps {
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  activeCategory: CategoryFilter;
  executionMode: ExecutionMode;
  cloudflareConfigured?: boolean;
  currentUser?: EvaluatorUser | null;
  usageStats?: AuthSessionUsage | null;
  isOpenMobile: boolean;
  onCloseMobile: () => void;
  onNewConversation: (category?: CategoryFilter) => void;
  onSelectConversation: (id: string) => void;
  onDeleteConversation: (id: string) => void;
  onSelectCategory: (category: CategoryFilter) => void;
  onOpenSettings: () => void;
  onLogout?: () => void;
}

export function Sidebar({
  conversations,
  activeConversationId,
  activeCategory,
  executionMode,
  cloudflareConfigured = false,
  currentUser = null,
  usageStats = null,
  isOpenMobile,
  onCloseMobile,
  onNewConversation,
  onSelectConversation,
  onDeleteConversation,
  onSelectCategory,
  onOpenSettings,
  onLogout,
}: SidebarProps) {
  return (
    <>
      {isOpenMobile ? (
        <div
          className="fixed inset-0 z-40 bg-black/70 backdrop-blur-xs md:hidden"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      ) : null}

      <aside
        aria-label="Workspace navigation"
        className={`fixed inset-y-0 left-0 z-50 flex h-full w-72 shrink-0 flex-col border-r border-zinc-800/80 bg-zinc-950/95 p-4 backdrop-blur-xl transition-transform duration-200 md:static md:w-64 md:translate-x-0 lg:w-72 ${
          isOpenMobile ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="flex items-center justify-between gap-2 px-1 py-1">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 via-indigo-500 to-cyan-500 shadow-lg shadow-violet-950/50">
              <Sparkles className="h-4 w-4 text-white" />
            </div>
            <div>
              <p className="text-sm font-semibold tracking-tight text-zinc-50">CreativeFlow AI</p>
              <p className="text-[11px] text-zinc-400">
                {executionMode === "demo"
                  ? "Explicit Demo Mode (Simulated)"
                  : cloudflareConfigured
                    ? "Live · Cloudflare + fal"
                    : "Live · fal Agent SDK"}
              </p>
            </div>
          </div>

          {isOpenMobile ? (
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="Close navigation menu"
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 md:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => {
            onNewConversation("general");
            onCloseMobile();
          }}
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl border border-violet-500/30 bg-violet-600/15 px-3 py-2.5 text-sm font-medium text-violet-100 transition hover:border-violet-400/50 hover:bg-violet-600/25"
        >
          <Plus className="h-4 w-4" />
          New conversation
        </button>

        <div className="mt-6">
          <p className="px-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">
            Studio Modes
          </p>
          <nav className="mt-2 space-y-1" aria-label="Generation categories">
            <button
              type="button"
              onClick={() => {
                onSelectCategory("image");
                onCloseMobile();
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition ${
                activeCategory === "image" && !activeConversationId
                  ? "bg-zinc-800/90 text-zinc-100"
                  : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              }`}
            >
              <ImageIcon className="h-4 w-4 text-violet-400" />
              <span>Image generation</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onSelectCategory("video");
                onCloseMobile();
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition ${
                activeCategory === "video" && !activeConversationId
                  ? "bg-zinc-800/90 text-zinc-100"
                  : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              }`}
            >
              <Video className="h-4 w-4 text-cyan-400" />
              <span>Video generation</span>
              {executionMode === "live" ? (
                <span className="ml-auto rounded border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[9px] font-semibold tracking-wide text-cyan-200 uppercase">
                  V2
                </span>
              ) : null}
            </button>
          </nav>
        </div>

        <div className="mt-6 flex min-h-0 flex-1 flex-col">
          <p className="px-2 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">
            Recent Conversations
          </p>
          <div className="mt-2 flex-1 space-y-1 overflow-y-auto pr-1">
            {conversations.length === 0 ? (
              <p className="px-2 py-3 text-xs text-zinc-500">
                Your session conversations will appear here.
              </p>
            ) : (
              conversations.map((conv) => {
                const isActive = conv.id === activeConversationId;
                return (
                  <div
                    key={conv.id}
                    className={`group flex items-center gap-1 rounded-lg transition ${
                      isActive
                        ? "bg-zinc-800/90 text-zinc-100"
                        : "text-zinc-400 hover:bg-zinc-900/90 hover:text-zinc-200"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectConversation(conv.id);
                        onCloseMobile();
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left text-xs"
                    >
                      <MessageSquare className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                      <span className="truncate font-medium">{conv.title}</span>
                      {conv.mode === "demo" ? (
                        <span className="shrink-0 rounded border border-indigo-400/30 bg-indigo-500/15 px-1.5 py-0.5 text-[9px] font-semibold tracking-wide text-indigo-200 uppercase">
                          Demo
                        </span>
                      ) : (
                        <span className="shrink-0 rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-semibold tracking-wide text-emerald-300 uppercase">
                          Live
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onDeleteConversation(conv.id);
                      }}
                      onMouseDown={(event) => event.stopPropagation()}
                      onPointerDown={(event) => event.stopPropagation()}
                      aria-label={`Delete conversation ${conv.title}`}
                      className="mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-400 opacity-85 transition hover:bg-zinc-700/70 hover:text-rose-300 focus:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100 [@media(hover:hover)]:lg:opacity-0 [@media(hover:hover)]:lg:group-hover:opacity-100"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="mt-4 space-y-2 border-t border-zinc-800/80 pt-3">
          {currentUser ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/60 px-2.5 py-2 text-xs">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 truncate font-medium text-zinc-200">
                  <UserCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <span className="truncate">{currentUser.displayName}</span>
                </p>
                {usageStats ? (
                  <p className="mt-0.5 text-[10px] text-zinc-400">
                    {usageStats.liveGenerationsToday}/{usageStats.dailyLiveLimit} live runs today
                  </p>
                ) : null}
              </div>
              {onLogout ? (
                <button
                  type="button"
                  onClick={() => {
                    onLogout();
                    onCloseMobile();
                  }}
                  aria-label="Sign out"
                  title="Sign out"
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-rose-500/40 hover:text-rose-200"
                >
                  <LogOut className="h-3 w-3" />
                  <span>Sign out</span>
                </button>
              ) : null}
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => {
              onOpenSettings();
              onCloseMobile();
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-zinc-300 transition hover:bg-zinc-900 hover:text-white"
          >
            <Settings className="h-4 w-4 text-zinc-400" />
            <span>Settings</span>
          </button>
        </div>
      </aside>
    </>
  );
}
