import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Download,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Maximize2,
  RefreshCw,
  Wand2,
  X,
} from "lucide-react";
import { getMediaDownloadUrl, resolveMediaUrl } from "../services/api";
import type { NormalizedArtifact, NormalizedArtifactFile } from "../types/chat";

interface MediaResultCardProps {
  conversationId: string;
  artifact: NormalizedArtifact;
  isDemoConversation?: boolean;
  onRetryTurn?: () => void;
  onUseAsInput?: (artifact: NormalizedArtifact, fileIndex: number) => void;
}

function isImageAsset(artifact: NormalizedArtifact, file: NormalizedArtifactFile): boolean {
  return artifact.mediaType === "image" || file.mimeType.startsWith("image/");
}

function isVideoAsset(artifact: NormalizedArtifact, file: NormalizedArtifactFile): boolean {
  return artifact.mediaType === "video" || file.mimeType.startsWith("video/");
}

export function MediaResultCard({
  conversationId,
  artifact,
  isDemoConversation = false,
  onRetryTurn,
  onUseAsInput,
}: MediaResultCardProps) {
  const [mediaLoadError, setMediaLoadError] = useState<Record<number, boolean>>({});
  const [reloadVersion, setReloadVersion] = useState<Record<number, number>>({});
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!previewUrl) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPreviewUrl(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewUrl]);

  if (artifact.files.length === 0) {
    return null;
  }

  return (
    <>
      <div className="space-y-3">
        {artifact.files.map((file, index) => {
          const isImage = isImageAsset(artifact, file);
          const isVideo = isVideoAsset(artifact, file);
          const isDemoSample = Boolean(artifact.isDemoSample);
          const hasError = Boolean(mediaLoadError[index]);
          const downloadUrl = getMediaDownloadUrl(conversationId, artifact.id, index);
          const resolvedUrl = resolveMediaUrl(file.url);
          const mediaSrc = reloadVersion[index]
            ? `${resolvedUrl}${resolvedUrl.includes("?") ? "&" : "?"}retry=${reloadVersion[index]}`
            : resolvedUrl;

          return (
            <div
              key={`${artifact.id}-${index}`}
              className="overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950/90 shadow-lg"
            >
              <div className="relative flex min-h-[180px] items-center justify-center bg-zinc-900/70">
                {isDemoSample && !hasError ? (
                  <span className="pointer-events-none absolute left-3 top-3 z-10 rounded-full border border-indigo-400/40 bg-zinc-950/85 px-2.5 py-0.5 text-[10px] font-semibold tracking-wide text-indigo-200 shadow-sm backdrop-blur-xs">
                    Demo Sample
                  </span>
                ) : null}
                {hasError ? (
                  <div className="flex flex-col items-center justify-center gap-2 p-6 text-center">
                    <AlertTriangle className="h-6 w-6 text-amber-400" />
                    <p className="text-xs font-medium text-zinc-200">
                      Unable to load generated media preview
                    </p>
                    <div className="mt-1 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setMediaLoadError((prev) => ({ ...prev, [index]: false }));
                          setReloadVersion((prev) => ({
                            ...prev,
                            [index]: (prev[index] ?? 0) + 1,
                          }));
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
                      >
                        <RefreshCw className="h-3 w-3" />
                        Reload media
                      </button>
                      {onRetryTurn ? (
                        <button
                          type="button"
                          onClick={onRetryTurn}
                          className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 text-xs text-white hover:bg-violet-500"
                        >
                          Regenerate
                        </button>
                      ) : null}
                    </div>
                  </div>
                ) : isImage ? (
                  <div className="group relative flex w-full justify-center bg-black/40">
                    <img
                      src={mediaSrc}
                      alt={artifact.producedBy || "Generated creative image"}
                      loading="lazy"
                      onError={() => setMediaLoadError((prev) => ({ ...prev, [index]: true }))}
                      className="max-h-[480px] w-auto max-w-full object-contain"
                    />
                    <button
                      type="button"
                      onClick={() => setPreviewUrl(resolvedUrl)}
                      aria-label="Expand image preview"
                      className="absolute right-3 top-3 rounded-lg border border-white/15 bg-black/60 p-1.5 text-zinc-200 opacity-0 backdrop-blur-xs transition hover:bg-black/80 group-hover:opacity-100 focus:opacity-100"
                    >
                      <Maximize2 className="h-4 w-4" />
                    </button>
                  </div>
                ) : isVideo ? (
                  <video
                    src={mediaSrc}
                    controls
                    playsInline
                    preload="metadata"
                    onError={() => setMediaLoadError((prev) => ({ ...prev, [index]: true }))}
                    className="max-h-[480px] w-full bg-black object-contain"
                  />
                ) : (
                  <div className="flex flex-col items-center gap-2 p-6 text-xs text-zinc-300">
                    <p className="font-medium">Generated artifact ({file.mimeType})</p>
                    <a
                      href={resolvedUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-violet-300 hover:underline"
                    >
                      Open asset
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 px-3.5 py-2.5 text-xs">
                <div className="flex min-w-0 items-center gap-2 text-zinc-400">
                  {isVideo ? (
                    <Film className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                  ) : (
                    <ImageIcon className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                  )}
                  <span className="truncate font-medium text-zinc-300">
                    {artifact.producedBy || (isVideo ? "Generated video" : "Generated image")}
                  </span>
                  {isDemoSample ? (
                    <span className="rounded border border-indigo-400/35 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-200">
                      Demo Sample
                    </span>
                  ) : null}
                  {file.role && file.role !== "primary" ? (
                    <span className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400">
                      {file.role}
                    </span>
                  ) : null}
                  <span className="hidden rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400 sm:inline">
                    {file.mimeType}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  {onUseAsInput && (isImage || isVideo) && !hasError ? (
                    <button
                      type="button"
                      onClick={() => onUseAsInput(artifact, index)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/35 bg-violet-500/15 px-2.5 py-1.5 text-xs font-medium text-violet-200 transition hover:border-violet-400/50 hover:bg-violet-500/25 hover:text-white"
                    >
                      <Wand2 className="h-3.5 w-3.5" />
                      {isImage
                        ? isDemoConversation || isDemoSample
                          ? "Edit / Animate"
                          : "Edit Image"
                        : "Edit Video"}
                    </button>
                  ) : null}

                  <a
                    href={downloadUrl}
                    download
                    className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700/80 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-violet-500/40 hover:bg-zinc-800 hover:text-white"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download
                  </a>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {previewUrl ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Full resolution image preview"
          onClick={() => setPreviewUrl(null)}
        >
          <button
            type="button"
            onClick={() => setPreviewUrl(null)}
            aria-label="Close image preview"
            className="absolute right-4 top-4 rounded-xl border border-white/15 bg-zinc-900/80 p-2 text-zinc-200 hover:bg-zinc-800"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={previewUrl}
            alt="Full resolution generated preview"
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-[92vw] rounded-xl object-contain shadow-2xl"
          />
        </div>
      ) : null}
    </>
  );
}
