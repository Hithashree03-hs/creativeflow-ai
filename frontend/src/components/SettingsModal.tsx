import { useEffect } from "react";
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, X } from "lucide-react";
import {
  DEFAULT_FAL_EDIT_MODEL,
  DEFAULT_FAL_TEXT_MODEL,
  resolveFalCatalog,
} from "../config/falModels";
import type {
  AgentAuthStatus,
  AspectRatioPreference,
  ExecutionMode,
  HealthStatus,
  LiveProvider,
  StudioSettings,
} from "../types/chat";

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: StudioSettings;
  onChange: (next: StudioSettings) => void;
  executionMode: ExecutionMode;
  liveProvider?: LiveProvider;
  onChangeLiveProvider?: (provider: LiveProvider) => void;
  falTextModel?: string;
  onChangeFalTextModel?: (modelId: string) => void;
  falEditModel?: string;
  onChangeFalEditModel?: (modelId: string) => void;
  onSwitchMode: (mode: ExecutionMode) => void;
  health: HealthStatus | null;
  agentAuth: AgentAuthStatus | null;
  isCheckingAuth: boolean;
  onVerifyAgentAuth: () => void;
  cloudflareAuth?: AgentAuthStatus | null;
  isCheckingCloudflareAuth?: boolean;
  onVerifyCloudflareAuth?: () => void;
}

const ASPECT_OPTIONS: Array<"auto" | AspectRatioPreference> = [
  "auto",
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "21:9",
];

export function SettingsModal({
  isOpen,
  onClose,
  settings,
  onChange,
  executionMode,
  liveProvider = "auto",
  onChangeLiveProvider,
  falTextModel = DEFAULT_FAL_TEXT_MODEL,
  onChangeFalTextModel,
  falEditModel = DEFAULT_FAL_EDIT_MODEL,
  onChangeFalEditModel,
  onSwitchMode,
  health,
  agentAuth,
  isCheckingAuth,
  onVerifyAgentAuth,
  cloudflareAuth,
  isCheckingCloudflareAuth = false,
  onVerifyCloudflareAuth,
}: SettingsModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const falCatalog = resolveFalCatalog(health?.falModels);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
    >
      <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800/80 pb-4">
          <h2 id="settings-modal-title" className="text-base font-semibold text-zinc-100">
            Studio Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5 space-y-5 text-sm">
          <div>
            <label
              htmlFor="settings-aspect-ratio"
              className="block text-xs font-medium text-zinc-300"
            >
              Default Aspect Ratio
            </label>
            <select
              id="settings-aspect-ratio"
              value={settings.defaultAspectRatio}
              onChange={(e) =>
                onChange({
                  ...settings,
                  defaultAspectRatio: e.target.value as StudioSettings["defaultAspectRatio"],
                })
              }
              className="mt-1.5 w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 focus:border-violet-500 focus:outline-none"
            >
              {ASPECT_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt === "auto" ? "Auto (let agent decide)" : opt}
                </option>
              ))}
            </select>
          </div>

          <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-3.5">
            <div>
              <span className="block text-xs font-medium text-zinc-200">
                Ask clarifying questions on ambiguity
              </span>
              <span className="mt-0.5 block text-[11px] text-zinc-400">
                Sends <code className="text-zinc-300">on_ambiguity: &quot;ask&quot;</code> so the
                agent confirms missing creative details before running models.
              </span>
            </div>
            <input
              type="checkbox"
              checked={settings.askWhenAmbiguous}
              onChange={(e) => onChange({ ...settings, askWhenAmbiguous: e.target.checked })}
              className="mt-1 h-4 w-4 accent-violet-500"
            />
          </label>

          <label className="flex cursor-pointer items-start justify-between gap-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-3.5">
            <div>
              <span className="block text-xs font-medium text-zinc-200">
                Review plan before generating
              </span>
              <span className="mt-0.5 block text-[11px] text-zinc-400">
                Requests approval before executing generation steps when supported.
              </span>
            </div>
            <input
              type="checkbox"
              checked={settings.reviewBeforeGenerating}
              onChange={(e) =>
                onChange({ ...settings, reviewBeforeGenerating: e.target.checked })
              }
              className="mt-1 h-4 w-4 accent-violet-500"
            />
          </label>

          {health?.demoAvailable ? (
            <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <p className="font-medium text-zinc-300">Execution Mode</p>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                    executionMode === "demo"
                      ? "border-indigo-400/40 bg-indigo-500/15 text-indigo-200"
                      : "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                  }`}
                >
                  {executionMode === "demo" ? "Active: Demo Mode" : "Active: Live Mode"}
                </span>
              </div>
              <p className="text-[11px] text-zinc-400">
                Live Mode executes real requests via Cloudflare Workers AI or{" "}
                <code className="text-zinc-300">@fal-ai/client</code>. Demo Mode starts a new
                isolated simulated session with locally bundled samples without calling Cloudflare
                Workers AI or fal.ai, and never fakes fal.ai auth.
              </p>
              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => onSwitchMode("live")}
                  className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                    executionMode === "live"
                      ? "border-violet-400 bg-violet-600/25 text-white"
                      : "border-zinc-700 bg-zinc-950 text-zinc-300 hover:border-zinc-600"
                  }`}
                >
                  Live Mode (fal SDK)
                </button>
                <button
                  type="button"
                  onClick={() => onSwitchMode("demo")}
                  className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                    executionMode === "demo"
                      ? "border-indigo-400 bg-indigo-500/25 text-indigo-100"
                      : "border-zinc-700 bg-zinc-950 text-zinc-300 hover:border-zinc-600"
                  }`}
                >
                  Demo Mode
                </button>
              </div>
            </div>
          ) : null}

          {executionMode === "live" && onChangeLiveProvider ? (
            <div>
              <label
                htmlFor="settings-live-provider"
                className="block text-xs font-medium text-zinc-300"
              >
                Live Image Provider
              </label>
              <select
                id="settings-live-provider"
                value={liveProvider}
                onChange={(e) => onChangeLiveProvider(e.target.value as LiveProvider)}
                className="mt-1.5 w-full rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 focus:border-violet-500 focus:outline-none"
              >
                <option value="auto">Auto (Cloudflare for images when configured, fal for edits)</option>
                <option value="cloudflare">Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell)</option>
                <option value="fal">fal Agent SDK</option>
              </select>
            </div>
          ) : null}

          {executionMode === "live" && onChangeFalTextModel && onChangeFalEditModel ? (
            <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5 text-xs">
              <div>
                <p className="font-medium text-zinc-200">Authorized fal Image Models &amp; Pricing</p>
                <p className="mt-0.5 text-[11px] text-zinc-400">
                  Restricted to the six GoStudio-authorized endpoints.{" "}
                  <code>fal-ai/flux/schnell</code> is the economical default; other models carry
                  higher per-image or token-based costs. Video models remain{" "}
                  <span className="text-cyan-300">Version 2 · Coming Soon</span>.
                </p>
              </div>

              <div>
                <label
                  htmlFor="settings-fal-text-model"
                  className="block text-[11px] font-medium text-zinc-300"
                >
                  Text-to-Image Model (fal Agent SDK)
                </label>
                <select
                  id="settings-fal-text-model"
                  value={falTextModel}
                  onChange={(e) => onChangeFalTextModel(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 focus:border-violet-500 focus:outline-none"
                >
                  {falCatalog.textModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label} ({model.id}) · {model.pricingSummary}
                      {model.isDefault ? " (Economical default)" : " (Higher cost)"}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] text-zinc-400">
                  {(
                    falCatalog.textModels.find((m) => m.id === falTextModel) ??
                    falCatalog.textModels[0]
                  )?.pricingDisclosure}
                  {falTextModel === falCatalog.defaultTextModel
                    ? " Higher-cost alternatives: fal-ai/flux/dev ($0.025/MP, ~8.3x), google/nano-banana-2.1 (~$0.04+/img), openai/gpt-image-2 ($5–$8/1M in · $30/1M img out)."
                    : ""}
                </p>
                {health?.cloudflareConfigured && liveProvider !== "fal" ? (
                  <p className="mt-1 text-[11px] text-zinc-500">
                    Used when Live Image Provider is set to <span className="text-zinc-300">fal Agent SDK</span>{" "}
                    (currently set to <span className="text-zinc-300">{liveProvider}</span>).
                  </p>
                ) : null}
              </div>

              <div>
                <label
                  htmlFor="settings-fal-edit-model"
                  className="block text-[11px] font-medium text-zinc-300"
                >
                  Uploaded / Artifact Image Editing Model (Direct fal Endpoint)
                </label>
                <select
                  id="settings-fal-edit-model"
                  value={falEditModel}
                  onChange={(e) => onChangeFalEditModel(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 focus:border-violet-500 focus:outline-none"
                >
                  {falCatalog.editModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label} ({model.id}) · {model.pricingSummary}
                      {model.isDefault ? " (Default · higher cost)" : " (Highest cost)"}
                    </option>
                  ))}
                </select>
                <p className="mt-1 text-[11px] text-zinc-400">
                  {(
                    falCatalog.editModels.find((m) => m.id === falEditModel) ??
                    falCatalog.editModels[0]
                  )?.pricingDisclosure}{" "}
                  Runs directly via the selected authorized <code>/edit</code> endpoint inside the
                  studio workflow (not Agent SDK auto-selection).
                </p>
              </div>
            </div>
          ) : null}

          <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <p className="font-medium text-zinc-300">Cloudflare Workers AI (Free Tier Images)</p>
              {health?.cloudflareConfigured && onVerifyCloudflareAuth ? (
                <button
                  type="button"
                  disabled={isCheckingCloudflareAuth}
                  onClick={onVerifyCloudflareAuth}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-violet-500/40 hover:text-white disabled:opacity-50"
                >
                  {isCheckingCloudflareAuth ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3 w-3" />
                  )}
                  Verify Cloudflare
                </button>
              ) : null}
            </div>

            {health?.cloudflareConfigured ? (
              cloudflareAuth?.authenticated ? (
                <p className="flex items-center gap-2 text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>
                    Cloudflare Workers AI verified ({health.cloudflareModel || "@cf/black-forest-labs/flux-1-schnell"})
                  </span>
                </p>
              ) : cloudflareAuth ? (
                <p className="flex items-start gap-2 text-rose-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <span>{cloudflareAuth.error?.message || "Cloudflare token check failed."}</span>
                </p>
              ) : (
                <p className="text-zinc-400">
                  Configured for {health.cloudflareModel || "@cf/black-forest-labs/flux-1-schnell"} (10,000 Neurons/day free allowance · image-only).
                </p>
              )
            ) : (
              <p className="text-zinc-500">
                Not configured. Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in backend/.env.
              </p>
            )}
          </div>

          <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <p className="font-medium text-zinc-300">Backend &amp; fal Agent Auth</p>
              {health?.falConfigured ? (
                <button
                  type="button"
                  disabled={isCheckingAuth}
                  onClick={onVerifyAgentAuth}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-violet-500/40 hover:text-white disabled:opacity-50"
                >
                  {isCheckingAuth ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3 w-3" />
                  )}
                  Verify Auth
                </button>
              ) : null}
            </div>

            {health ? (
              health.falConfigured ? (
                agentAuth?.authenticated ? (
                  <p className="flex items-center gap-2 text-emerald-300">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                    <span>fal Agent SDK authenticated (no credits used for check)</span>
                  </p>
                ) : agentAuth ? (
                  <p className="flex items-start gap-2 text-rose-300">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                    <span>{agentAuth.error?.message || "Agent authentication failed."}</span>
                  </p>
                ) : (
                  <p className="text-zinc-400">
                    FAL_KEY present server-side. Click Verify Auth to test Agent API access.
                  </p>
                )
              ) : (
                <p className="flex items-center gap-2 text-amber-300">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>Backend connected · FAL_KEY not configured</span>
                </p>
              )
            ) : (
              <p className="text-zinc-500">Backend status unavailable.</p>
            )}
          </div>
        </div>

        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-zinc-100 px-4 py-2 text-xs font-medium text-zinc-950 transition hover:bg-white"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
