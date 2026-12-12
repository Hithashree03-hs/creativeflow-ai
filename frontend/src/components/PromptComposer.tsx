import { useEffect, useRef, type ChangeEvent, type DragEvent, type KeyboardEvent } from "react";
import { ArrowUp, Film, Loader2, Paperclip, Square, X } from "lucide-react";
import { resolveMediaUrl } from "../services/api";
import type {
  AspectRatioPreference,
  ExecutionMode,
  LiveProvider,
  MessageAttachment,
} from "../types/chat";

interface PromptComposerProps {
  value: string;
  onChange: (value: string) => void;
  aspectRatio: "auto" | AspectRatioPreference;
  onAspectRatioChange: (ratio: "auto" | AspectRatioPreference) => void;
  executionMode?: ExecutionMode;
  liveProvider?: LiveProvider;
  onLiveProviderChange?: (provider: LiveProvider) => void;
  cloudflareConfigured?: boolean;
  isVideoCategory?: boolean;
  attachments?: MessageAttachment[];
  isUploadingAttachment?: boolean;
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
  cloudflareConfigured = false,
  isVideoCategory = false,
  attachments = [],
  isUploadingAttachment = false,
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

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!isStreaming && !isUploadingAttachment && value.trim().length > 0) {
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
    isStreaming || isUploadingAttachment || value.trim().length === 0;
  const hasAttachments = attachments.length > 0;
  const isCloudflareFollowUp =
    executionMode === "live" &&
    !isVideoCategory &&
    !hasAttachments &&
    liveProvider !== "fal" &&
    cloudflareConfigured &&
    hasConversation;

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
              hasAttachments
                ? "Describe how to edit, restyle, or animate your attached media..."
                : isCloudflareFollowUp
                  ? "Describe a new image for Cloudflare, or attach / click Edit on an image to edit via fal Agent SDK..."
                  : hasConversation
                    ? "Refine the previous result, change lighting, or animate it into a video..."
                    : "Describe an image or video you want to create..."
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
                    accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime"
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
                    title="Attach an image or video for editing"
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
                  <span className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-[11px] text-zinc-400">
                    Video: fal Agent SDK
                  </span>
                ) : hasAttachments ? (
                  <span className="rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-1.5 text-[11px] text-violet-200">
                    Edit: fal Agent SDK
                  </span>
                ) : cloudflareConfigured && onLiveProviderChange ? (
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
                ) : null
              ) : null}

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
                className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-violet-600 px-3.5 text-xs font-medium text-white shadow-sm transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
              >
                {isStreaming ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Generating
                  </>
                ) : (
                  <>
                    Send
                    <ArrowUp className="h-3.5 w-3.5" />
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
