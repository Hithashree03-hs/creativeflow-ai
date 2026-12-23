import { useEffect, useRef, type ChangeEvent, type DragEvent, type KeyboardEvent } from "react";
import { AlertTriangle, ArrowUp, Film, Info, Loader2, Paperclip, Square, X } from "lucide-react";
import {
  DEFAULT_FAL_EDIT_MODEL,
  DEFAULT_FAL_TEXT_MODEL,
  resolveFalCatalog,
} from "../config/falModels";
import { resolveMediaUrl } from "../services/api";
import type {
  AspectRatioPreference,
  ExecutionMode,
  FalModelCatalog,
  LiveProvider,
  MessageAttachment,
  UploadLimits,
} from "../types/chat";

const DEFAULT_MAX_IMAGE_UPLOAD_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_VIDEO_UPLOAD_BYTES = 5 * 1024 * 1024;

function formatLimitLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${bytes / (1024 * 1024)} MiB`;
  }
  if (bytes >= 1024 && bytes % 1024 === 0) {
    return `${bytes / 1024} KiB`;
  }
  return `${bytes} bytes`;
}

interface PromptComposerProps {
  value: string;
  onChange: (value: string) => void;
  aspectRatio: "auto" | AspectRatioPreference;
  onAspectRatioChange: (ratio: "auto" | AspectRatioPreference) => void;
  executionMode?: ExecutionMode;
  liveProvider?: LiveProvider;
  onLiveProviderChange?: (provider: LiveProvider) => void;
  falConfigured?: boolean;
  falModelCatalog?: FalModelCatalog;
  falTextModel?: string;
  onFalTextModelChange?: (modelId: string) => void;
  falEditModel?: string;
  onFalEditModelChange?: (modelId: string) => void;
  cloudflareConfigured?: boolean;
  isVideoCategory?: boolean;
  attachments?: MessageAttachment[];
  isUploadingAttachment?: boolean;
  uploadLimits?: UploadLimits;
  onAttachFiles?: (files: FileList | File[]) => void;
  onRemoveAttachment?: (attachmentId: string, fileIndex?: number) => void;
  isStreaming: boolean;
  canCancel: boolean;
  onSubmit: () => void;
  onCancel: () => void;
  hasConversation: boolean;
}

const ASPECT_OPTIONS: Array<{ value: "auto" | AspectRatioPreference; label: string }> = [
  { value: "auto", label: "Auto ratio" },
  { value: "1:1", label: "1:1" },
  { value: "16:9", label: "16:9" },
  { value: "9:16", label: "9:16" },
  { value: "4:3", label: "4:3" },
  { value: "3:4", label: "3:4" },
];

export function PromptComposer({
  value,
  onChange,
  aspectRatio,
  onAspectRatioChange,
  executionMode = "live",
  liveProvider = "auto",
  onLiveProviderChange,
  falConfigured = false,
  falModelCatalog,
  falTextModel = DEFAULT_FAL_TEXT_MODEL,
  onFalTextModelChange,
  falEditModel = DEFAULT_FAL_EDIT_MODEL,
  onFalEditModelChange,
  cloudflareConfigured = false,
  isVideoCategory = false,
  attachments = [],
  isUploadingAttachment = false,
  uploadLimits,
  onAttachFiles,
  onRemoveAttachment,
  isStreaming,
  canCancel,
  onSubmit,
  onCancel,
  hasConversation,
}: PromptComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [value]);

  const catalog = resolveFalCatalog(falModelCatalog);
  const videoSupported = catalog.videoSupported;
  const maxImageBytes = uploadLimits?.maxImageBytes ?? DEFAULT_MAX_IMAGE_UPLOAD_BYTES;
  const maxVideoBytes = Math.max(0, uploadLimits?.maxVideoBytes ?? DEFAULT_MAX_VIDEO_UPLOAD_BYTES);
  const imageLimitLabel = formatLimitLabel(maxImageBytes);
  const videoUploadAccept =
    maxVideoBytes > 0
      ? "image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime"
      : "image/png,image/jpeg,image/webp,image/gif";
  const attachButtonTitle =
    maxVideoBytes > 0
      ? `Attach an image (up to ${imageLimitLabel}) or video (up to ${formatLimitLabel(maxVideoBytes)}; Video Studio V2 coming soon)`
      : `Attach an image (up to ${imageLimitLabel}; video uploads disabled while Video Studio V2 is coming soon)`;
  const hasAttachments = attachments.length > 0;
  const hasVideoAttachment = attachments.some((att) => att.mediaType === "video");
  const isVideoLiveBlocked =
    executionMode === "live" && !videoSupported && (isVideoCategory || hasVideoAttachment);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!isStreaming && !isUploadingAttachment && !isVideoLiveBlocked && value.trim().length > 0) {
        onSubmit();
      }
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files && event.target.files.length > 0) {
      onAttachFiles?.(event.target.files);
      event.target.value = "";
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!onAttachFiles || isStreaming || isUploadingAttachment) return;
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      event.preventDefault();
      onAttachFiles(event.dataTransfer.files);
    }
  };

  const isSubmitDisabled =
    isStreaming || isUploadingAttachment || isVideoLiveBlocked || value.trim().length === 0;

  const isCloudflareFollowUp =
    executionMode === "live" &&
    !isVideoCategory &&
    !hasAttachments &&
    liveProvider !== "fal" &&
    cloudflareConfigured &&
    hasConversation;

  const showFalTextSelector =
    executionMode === "live" &&
    !isVideoCategory &&
    !hasAttachments &&
    Boolean(onFalTextModelChange) &&
    (liveProvider === "fal" || (liveProvider === "auto" && !cloudflareConfigured && falConfigured));

  const showFalEditSelector =
    executionMode === "live" &&
    !isVideoCategory &&
    hasAttachments &&
    !hasVideoAttachment &&
    Boolean(onFalEditModelChange);

  const selectedTextModelInfo =
    catalog.textModels.find((m) => m.id === falTextModel) ?? catalog.textModels[0];
  const selectedEditModelInfo =
    catalog.editModels.find((m) => m.id === falEditModel) ?? catalog.editModels[0];

  return (
    <div className="border-t border-zinc-800/80 bg-zinc-950/90 px-3 py-3 backdrop-blur-md sm:px-6 sm:py-4">
      <div className="mx-auto max-w-4xl">
        <div
          onDragOver={(e) => {
            if (onAttachFiles && e.dataTransfer?.types?.includes("Files")) {
              e.preventDefault();
            }
          }}
          onDrop={handleDrop}
          className="rounded-2xl border border-zinc-800 bg-zinc-900/80 p-3 shadow-xl transition focus-within:border-violet-500/50"
        >
          {hasAttachments ? (
            <div className="mb-2.5 flex flex-wrap gap-2 border-b border-zinc-800/80 pb-2.5">
              {attachments.map((att) => (
                <div
                  key={`${att.kind}-${att.id}-${att.fileIndex ?? 0}`}
                  className="flex items-center gap-2 rounded-xl border border-zinc-700/80 bg-zinc-950/80 p-1.5 pr-2"
                >
                  {att.mediaType === "image" ? (
                    <img
                      src={resolveMediaUrl(att.previewUrl)}
                      alt={att.label}
                      className="h-8 w-8 rounded-lg object-cover"
                    />
                  ) : (
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-300">
                      <Film className="h-4 w-4" />
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="max-w-[140px] truncate text-[11px] font-medium text-zinc-200">
                      {att.label}
                    </p>
                    <p className="text-[10px] text-zinc-400">
                      {att.kind === "artifact" ? "Generated reference" : "Uploaded file"}
                    </p>
                  </div>
                  {onRemoveAttachment ? (
                    <button
                      type="button"
                      disabled={isStreaming}
                      onClick={() => onRemoveAttachment(att.id, att.fileIndex)}
                      aria-label={`Remove attachment ${att.label}`}
                      className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isStreaming}
            aria-label="Creative prompt"
            placeholder={
              isVideoLiveBlocked
                ? "Video generation is coming in Version 2 (try Demo Mode to preview sample video workflows)..."
                : hasAttachments
                  ? "Describe how to edit or restyle your attached image..."
                  : isCloudflareFollowUp
                    ? "Describe a new image for Cloudflare, or attach / click Edit Image on an image to edit via fal..."
                    : hasConversation
                      ? "Refine your creative direction or generate another image..."
                      : executionMode === "demo"
                        ? "Describe an image or video sample to preview in Demo Mode..."
                        : "Describe an image you want to create (video coming in Version 2)..."
            }
            className="max-h-44 w-full resize-none bg-transparent px-1 py-1 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {onAttachFiles ? (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={videoUploadAccept}
                    multiple
                    aria-label="Upload reference image or video"
                    onChange={handleFileChange}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={isStreaming || isUploadingAttachment || attachments.length >= 4}
                    onClick={() => fileInputRef.current?.click()}
                    aria-label="Attach image or video"
                    title={attachButtonTitle}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-300 transition hover:border-violet-500/40 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isUploadingAttachment ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
                    ) : (
                      <Paperclip className="h-3.5 w-3.5" />
                    )}
                    <span>{isUploadingAttachment ? "Uploading..." : "Attach"}</span>
                  </button>
                </>
              ) : null}

              <label htmlFor="aspect-ratio-select" className="sr-only">
                Preferred aspect ratio
              </label>
              <select
                id="aspect-ratio-select"
                value={aspectRatio}
                disabled={isStreaming}
                onChange={(e) =>
                  onAspectRatioChange(e.target.value as "auto" | AspectRatioPreference)
                }
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-300 focus:border-violet-500 focus:outline-none disabled:opacity-60"
              >
                {ASPECT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              {executionMode === "live" ? (
                isVideoCategory ? (
                  <span className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1.5 text-[11px] text-cyan-200">
                    {videoSupported ? "Video: fal Agent SDK" : "Video: Version 2 · Coming Soon"}
                  </span>
                ) : hasVideoAttachment ? (
                  <span className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                    Video Editing: Version 2 · Coming Soon
                  </span>
                ) : hasAttachments ? (
                  <>
                    <span
                      title="Uploaded/artifact image edits execute directly on the selected authorized fal /edit endpoint inside the studio workflow."
                      className="rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-1.5 text-[11px] text-violet-200"
                    >
                      Edit: Direct fal Model
                    </span>
                    {showFalEditSelector ? (
                      <>
                        <label htmlFor="fal-edit-model-select" className="sr-only">
                          fal image editing model
                        </label>
                        <select
                          id="fal-edit-model-select"
                          aria-label="fal image editing model"
                          value={falEditModel}
                          disabled={isStreaming}
                          onChange={(e) => onFalEditModelChange?.(e.target.value)}
                          className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-violet-500 focus:outline-none disabled:opacity-60"
                        >
                          {catalog.editModels.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.label} · {model.pricingSummary}
                              {model.isDefault ? " (Default)" : " (Highest cost)"}
                            </option>
                          ))}
                        </select>
                      </>
                    ) : null}
                    {liveProvider === "cloudflare" && cloudflareConfigured && onLiveProviderChange ? (
                      <button
                        type="button"
                        disabled={isStreaming}
                        onClick={() => onLiveProviderChange("auto")}
                        className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-200 transition hover:bg-amber-500/20 disabled:opacity-60"
                      >
                        Switch from Cloudflare to Auto for edits
                      </button>
                    ) : null}
                  </>
                ) : (
                  <>
                    {cloudflareConfigured && onLiveProviderChange ? (
                      <>
                        <label htmlFor="live-provider-select" className="sr-only">
                          Image generation provider
                        </label>
                        <select
                          id="live-provider-select"
                          aria-label="Image generation provider"
                          value={liveProvider}
                          disabled={isStreaming}
                          onChange={(e) => onLiveProviderChange(e.target.value as LiveProvider)}
                          className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-300 focus:border-violet-500 focus:outline-none disabled:opacity-60"
                        >
                          <option value="auto">Auto (Cloudflare Images)</option>
                          <option value="cloudflare">Cloudflare (flux-1-schnell)</option>
                          <option value="fal">fal Agent SDK</option>
                        </select>
                      </>
                    ) : null}

                    {showFalTextSelector ? (
                      <>
                        <label htmlFor="fal-text-model-select" className="sr-only">
                          fal text-to-image model
                        </label>
                        <select
                          id="fal-text-model-select"
                          aria-label="fal text-to-image model"
                          value={falTextModel}
                          disabled={isStreaming}
                          onChange={(e) => onFalTextModelChange?.(e.target.value)}
                          className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 focus:border-violet-500 focus:outline-none disabled:opacity-60"
                        >
                          {catalog.textModels.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.label} · {model.pricingSummary}
                              {model.isDefault ? " (Economical default)" : " (Higher cost)"}
                            </option>
                          ))}
                        </select>
                      </>
                    ) : null}
                  </>
                )
              ) : (
                <span className="rounded-lg border border-indigo-400/35 bg-indigo-500/15 px-2.5 py-1.5 text-[11px] font-medium text-indigo-200">
                  Demo Mode · Simulated (no Cloudflare or fal calls)
                </span>
              )}

              <span className="hidden text-[11px] text-zinc-500 sm:inline">
                Enter to send · Shift+Enter for new line
              </span>
            </div>

            <div className="flex items-center gap-2">
              {isStreaming && canCancel ? (
                <button
                  type="button"
                  onClick={onCancel}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25"
                >
                  <Square className="h-3 w-3 fill-current" />
                  Stop
                </button>
              ) : null}

              <button
                type="button"
                onClick={onSubmit}
                disabled={isSubmitDisabled}
                aria-label="Send prompt"
                className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-violet-600 px-3.5 text-xs font-medium text-white shadow-sm transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
              >
                {isStreaming ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Generating
                  </>
                ) : isVideoLiveBlocked ? (
                  <span>Coming Soon (V2)</span>
                ) : (
                  <>
                    Send
                    <ArrowUp className="h-3.5 w-3.5" />
                  </>
                )}
              </button>
            </div>
          </div>

          {isVideoLiveBlocked ? (
            <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-cyan-500/25 bg-cyan-500/10 px-3 py-2 text-[11px] text-cyan-200">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-400" />
              <span>
                Live video generation and video editing are coming in <strong>Version 2</strong>{" "}
                (video endpoints are not authorized on this fal API key). Switch to Image Studio or
                try <strong>Demo Mode</strong> to preview sample video workflows.
              </span>
            </div>
          ) : showFalEditSelector && selectedEditModelInfo ? (
            <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span>
                <strong>Authorized edit model ({selectedEditModelInfo.id}):</strong>{" "}
                {selectedEditModelInfo.pricingDisclosure} Economical text-to-image baseline is{" "}
                <code>fal-ai/flux/schnell</code> ($0.003/MP).
              </span>
            </div>
          ) : showFalTextSelector && selectedTextModelInfo ? (
            <div
              className={`mt-2.5 flex items-start gap-2 rounded-xl border px-3 py-2 text-[11px] ${
                selectedTextModelInfo.pricingTier === "higher"
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                  : "border-emerald-500/25 bg-emerald-500/10 text-emerald-200"
              }`}
            >
              {selectedTextModelInfo.pricingTier === "higher" ? (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
              ) : (
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
              )}
              <span>
                {selectedTextModelInfo.pricingTier === "higher" ? (
                  <>
                    <strong>Higher-cost model selected ({selectedTextModelInfo.id}):</strong>{" "}
                    {selectedTextModelInfo.pricingDisclosure} Economical default is{" "}
                    <code>fal-ai/flux/schnell</code> ($0.003/MP).
                  </>
                ) : (
                  <>
                    <strong>Economical default ({selectedTextModelInfo.id}):</strong> $0.003/MP.
                    Higher-cost options before switching: <code>fal-ai/flux/dev</code> ($0.025/MP,
                    ~8.3x), <code>google/nano-banana-2.1</code> (~$0.04+/img, token-billed),{" "}
                    <code>openai/gpt-image-2</code> ($5–$8/1M in · $30/1M img out, high quality).
                  </>
                )}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
