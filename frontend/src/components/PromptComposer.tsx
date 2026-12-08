import { useEffect, useRef, type KeyboardEvent } from "react";
import { ArrowUp, Loader2, Square } from "lucide-react";
import type { AspectRatioPreference } from "../types/chat";

interface PromptComposerProps {
  value: string;
  onChange: (value: string) => void;
  aspectRatio: "auto" | AspectRatioPreference;
  onAspectRatioChange: (ratio: "auto" | AspectRatioPreference) => void;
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
  isStreaming,
  canCancel,
  onSubmit,
  onCancel,
  hasConversation,
}: PromptComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [value]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!isStreaming && value.trim().length > 0) {
        onSubmit();
      }
    }
  };

  const isSubmitDisabled = isStreaming || value.trim().length === 0;

  return (
    <div className="border-t border-zinc-800/80 bg-zinc-950/90 px-3 py-3 backdrop-blur-md sm:px-6 sm:py-4">
      <div className="mx-auto max-w-4xl">
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/80 p-3 shadow-xl transition focus-within:border-violet-500/50">
          <textarea
            ref={textareaRef}
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isStreaming}
            aria-label="Creative prompt"
            placeholder={
              hasConversation
                ? "Refine the previous result, change lighting, or animate it into a video..."
                : "Describe an image or video you want to create..."
            }
            className="max-h-44 w-full resize-none bg-transparent px-1 py-1 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2.5">
            <div className="flex items-center gap-2">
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
