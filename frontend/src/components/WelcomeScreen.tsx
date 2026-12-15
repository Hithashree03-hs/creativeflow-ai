import { AlertTriangle, CheckCircle2, Film, Image as ImageIcon, PlayCircle, Sparkles, Wand2 } from "lucide-react";
import type {
  AgentAuthStatus,
  CategoryFilter,
  ExecutionMode,
  HealthStatus,
  LiveProvider,
} from "../types/chat";

interface ExamplePrompt {
  title: string;
  category: "image" | "video";
  prompt: string;
  aspectHint: string;
}

const EXAMPLE_PROMPTS: ExamplePrompt[] = [
  {
    title: "Studio Product Photography",
    category: "image",
    prompt:
      "Create a minimalist studio product photo of a matte cobalt ceramic coffee mug on warm travertine stone with soft morning window shadows.",
    aspectHint: "4:3",
  },
  {
    title: "Editorial Cyberpunk Portrait",
    category: "image",
    prompt:
      "Generate an editorial fashion photograph of a model wearing an iridescent rain jacket in Tokyo during light rain at dusk, 35mm film grain.",
    aspectHint: "3:4",
  },
  {
    title: "Coastal Drone Motion",
    category: "video",
    prompt:
      "Generate a 5-second cinematic aerial video gliding over misty emerald sea cliffs at golden hour with gentle ocean waves.",
    aspectHint: "16:9",
  },
  {
    title: "Abstract Glass Kinetic Loop",
    category: "video",
    prompt:
      "Create a smooth looping macro video of translucent glass spheres orbiting in soft studio neon rim lighting.",
    aspectHint: "1:1",
  },
];

interface WelcomeScreenProps {
  activeCategory: CategoryFilter;
  executionMode: ExecutionMode;
  liveProvider?: LiveProvider;
  health: HealthStatus | null;
  healthError: string | null;
  agentAuth: AgentAuthStatus | null;
  onSelectCategory: (category: CategoryFilter) => void;
  onSelectPrompt: (prompt: string) => void;
  onEnterDemoMode: () => void;
  onEnterLiveMode: () => void;
}

export function WelcomeScreen({
  activeCategory,
  executionMode,
  liveProvider = "auto",
  health,
  healthError,
  agentAuth,
  onSelectCategory,
  onSelectPrompt,
  onEnterDemoMode,
  onEnterLiveMode,
}: WelcomeScreenProps) {
  const visibleExamples =
    activeCategory === "general"
      ? EXAMPLE_PROMPTS
      : EXAMPLE_PROMPTS.filter((item) => item.category === activeCategory);

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center px-4 py-10 sm:px-8">
      <div className="text-center">
        <div className="mx-auto inline-flex items-center gap-2 rounded-full border border-violet-500/30 bg-violet-500/10 px-3.5 py-1 text-xs font-medium text-violet-300">
          <Sparkles className="h-3.5 w-3.5" />
          Conversational AI Creative Studio
        </div>

        <h1 className="mt-5 bg-gradient-to-b from-white to-zinc-400 bg-clip-text text-3xl font-semibold tracking-tight text-transparent sm:text-4xl">
          Describe what you want to create.
        </h1>
        <p className="mx-auto mt-3 max-w-2xl text-sm leading-relaxed text-zinc-400 sm:text-base">
          CreativeFlow AI generates and edits images via Cloudflare Workers AI or the six
          authorized fal models (with <code>fal-ai/flux/schnell</code> as the economical fal
          default); live video generation is planned for Version 2.
        </p>

        <div className="mt-6 inline-flex rounded-xl border border-zinc-800 bg-zinc-900/70 p-1 text-xs">
          {(
            [
              { id: "general", label: "All Studio" },
              { id: "image", label: "Image Studio" },
              { id: "video", label: "Video Studio" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => onSelectCategory(tab.id)}
              className={`rounded-lg px-3 py-1.5 font-medium transition ${
                activeCategory === tab.id
                  ? "bg-zinc-800 text-zinc-100 shadow-xs"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {healthError ? (
        <div className="mt-6 flex items-start gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div>
            <p className="font-medium">Backend API unreachable</p>
            <p className="mt-0.5 text-rose-300/90">{healthError}</p>
          </div>
        </div>
      ) : executionMode === "demo" ? (
        <div className="mt-6 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-indigo-400/35 bg-indigo-500/10 p-4 text-xs text-indigo-100">
          <div className="flex items-start gap-3">
            <PlayCircle className="mt-0.5 h-4 w-4 shrink-0 text-indigo-300" />
            <div>
              <p className="font-semibold">Demo Mode (Simulated Studio Workflow)</p>
              <p className="mt-1 text-indigo-200/90">
                Try an underspecified prompt (like &quot;Studio ceramic mug&quot; or &quot;Ocean
                cliff video&quot;) to walk through clarification, creative plan approval/rejection,
                simulated SSE progress, and locally bundled Demo Sample downloads — without calling
                fal.ai.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onEnterLiveMode}
            className="shrink-0 rounded-lg border border-indigo-300/40 bg-zinc-950/60 px-3 py-1.5 font-medium text-indigo-100 transition hover:bg-zinc-900"
          >
            Return to Live Mode
          </button>
        </div>
      ) : activeCategory === "video" && health && !health.falConfigured ? (
        <div className="mt-6 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium">Video generation requires FAL_KEY</p>
                <span className="rounded-full border border-cyan-500/35 bg-cyan-500/15 px-2 py-0.5 text-[10px] font-semibold text-cyan-200">
                  Version 2 · Coming Soon
                </span>
              </div>
              <p className="mt-0.5 text-amber-300/90">
                Live video generation is planned for <strong>Version 2</strong> (Cloudflare Workers AI
                is image-only and no live video endpoints are enabled without paid fal video
                access). Switch to <strong>Demo Mode</strong> to preview sample video workflows.
              </p>
            </div>
          </div>
          {health.demoAvailable ? (
            <button
              type="button"
              onClick={onEnterDemoMode}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-indigo-400/40 bg-indigo-500/20 px-3 py-1.5 font-medium text-indigo-100 transition hover:bg-indigo-500/30"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              Try Demo Mode
            </button>
          ) : null}
        </div>
      ) : activeCategory === "video" && health && !(health.falModels?.videoSupported ?? false) ? (
        <div className="mt-6 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-cyan-500/30 bg-cyan-500/10 p-4 text-xs text-cyan-100">
          <div className="flex items-start gap-3">
            <Film className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-semibold">Video Generation — Version 2 (Coming Soon)</p>
                <span className="rounded-full border border-cyan-400/35 bg-cyan-500/15 px-2 py-0.5 text-[10px] font-semibold text-cyan-200">
                  403 Restricted on Current Key
                </span>
              </div>
              <p className="mt-1 text-cyan-200/90">
                The GoStudio fal API key authorizes the six image generation/editing models only;
                video endpoints return HTTP 403 and are disabled in Live Mode (Cloudflare is never
                substituted for video). Use <strong>Image Studio</strong> for live generation/edits
                or switch to <strong>Demo Mode</strong> to walk through sample video workflows.
              </p>
            </div>
          </div>
          {health.demoAvailable ? (
            <button
              type="button"
              onClick={onEnterDemoMode}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-indigo-400/40 bg-indigo-500/20 px-3 py-1.5 font-medium text-indigo-100 transition hover:bg-indigo-500/30"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              Try Demo Mode
            </button>
          ) : null}
        </div>
      ) : health && health.cloudflareConfigured && (activeCategory !== "video" && liveProvider !== "fal") ? (
        <div className="mt-6 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs text-emerald-100">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
            <div>
              <p className="font-semibold">
                Cloudflare Workers AI Ready ({health.cloudflareModel || "@cf/black-forest-labs/flux-1-schnell"})
              </p>
              <p className="mt-1 text-emerald-200/90">
                Cloudflare image generation is ready on the free daily tier (10,000 Neurons/day
                shared allowance, no auto-retry). Video generation is planned for Version 2 and is
                currently unavailable
                {!health.falConfigured
                  ? " (FAL_KEY is not configured)."
                  : " with the current API key."}
              </p>
            </div>
          </div>
        </div>
      ) : health && !health.falConfigured ? (
        <div className="mt-6 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <p className="font-medium">FAL_KEY is not configured yet</p>
              <p className="mt-0.5 text-amber-300/90">
                Add an <code className="rounded bg-black/30 px-1 py-0.5">AGENT</code>-preset{" "}
                <code className="rounded bg-black/30 px-1 py-0.5">FAL_KEY</code> or Cloudflare
                Workers AI credentials to{" "}
                <code className="rounded bg-black/30 px-1 py-0.5">backend/.env</code> and restart
                the backend before submitting Live generation prompts.
              </p>
            </div>
          </div>
          {health.demoAvailable ? (
            <button
              type="button"
              onClick={onEnterDemoMode}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-indigo-400/40 bg-indigo-500/20 px-3 py-1.5 font-medium text-indigo-100 transition hover:bg-indigo-500/30"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              Try Demo Mode
            </button>
          ) : null}
        </div>
      ) : agentAuth && !agentAuth.authenticated ? (
        <div className="mt-6 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>
              <p className="font-medium">fal Agent API authentication failed</p>
              <p className="mt-0.5 text-rose-300/90">
                {agentAuth.error?.message ||
                  "Verify that FAL_KEY in backend/.env is valid and has AGENT permissions."}
              </p>
            </div>
          </div>
          {health?.demoAvailable ? (
            <button
              type="button"
              onClick={onEnterDemoMode}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-indigo-400/40 bg-indigo-500/20 px-3 py-1.5 font-medium text-indigo-100 transition hover:bg-indigo-500/30"
            >
              <PlayCircle className="h-3.5 w-3.5" />
              Try Demo Mode
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="mt-8 grid gap-3 sm:grid-cols-2">
        {visibleExamples.map((example) => (
          <button
            key={example.title}
            type="button"
            onClick={() => onSelectPrompt(example.prompt)}
            className="group flex flex-col justify-between rounded-2xl border border-zinc-800/90 bg-zinc-900/50 p-4 text-left transition hover:border-violet-500/40 hover:bg-zinc-900"
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-200">
                  {example.category === "image" ? (
                    <ImageIcon className="h-3.5 w-3.5 text-violet-400" />
                  ) : (
                    <Film className="h-3.5 w-3.5 text-cyan-400" />
                  )}
                  {example.title}
                </span>
                <div className="flex items-center gap-1.5">
                  {example.category === "video" &&
                  executionMode === "live" &&
                  !(health?.falModels?.videoSupported ?? false) ? (
                    <span className="rounded-md border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-medium text-cyan-200">
                      V2 · Demo
                    </span>
                  ) : null}
                  <span className="rounded-md border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-[10px] text-zinc-400">
                    {example.aspectHint}
                  </span>
                </div>
              </div>
              <p className="mt-2 line-clamp-3 text-xs leading-relaxed text-zinc-400">
                {example.prompt}
              </p>
            </div>
            <span className="mt-3 inline-flex items-center gap-1 text-[11px] font-medium text-violet-300 opacity-80 transition group-hover:opacity-100">
              <Wand2 className="h-3 w-3" />
              Try prompt
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
