import { Film, Image as ImageIcon, User } from "lucide-react";
import { resolveMediaUrl } from "../services/api";
import type { ChatMessage } from "../types/chat";

interface UserPromptCardProps {
  message: ChatMessage;
}

export function UserPromptCard({ message }: UserPromptCardProps) {
  return (
    <div className="flex justify-end">
      <div className="flex max-w-2xl items-start gap-3">
        <div className="rounded-2xl rounded-tr-sm border border-violet-500/25 bg-violet-600/15 px-4 py-3 text-sm leading-relaxed text-zinc-100 shadow-sm">
          {message.attachments && message.attachments.length > 0 ? (
            <div className="mb-2.5 flex flex-wrap gap-2">
              {message.attachments.map((att) => {
                const resolved = resolveMediaUrl(att.previewUrl);
                return (
                  <div
                    key={`${att.kind}-${att.id}-${att.fileIndex ?? 0}`}
                    className="flex items-center gap-2 rounded-xl border border-violet-400/25 bg-zinc-950/60 p-1.5 pr-2.5"
                  >
                    {att.mediaType === "image" ? (
                      <img
                        src={resolved}
                        alt={att.label}
                        className="h-9 w-9 rounded-lg object-cover"
                      />
                    ) : (
                      <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-300">
                        <Film className="h-4 w-4" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="max-w-[160px] truncate text-[11px] font-medium text-zinc-200">
                        {att.label}
                      </p>
                      <p className="inline-flex items-center gap-1 text-[10px] text-zinc-400">
                        {att.mediaType === "image" ? (
                          <ImageIcon className="h-2.5 w-2.5 text-violet-300" />
                        ) : (
                          <Film className="h-2.5 w-2.5 text-cyan-300" />
                        )}
                        {att.kind === "artifact" ? "Referenced output" : "Uploaded file"}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
          <p className="whitespace-pre-wrap">{message.text}</p>
          {message.aspectRatio ? (
            <span className="mt-2 inline-block rounded-md border border-violet-400/25 bg-violet-500/10 px-2 py-0.5 text-[10px] font-medium text-violet-200">
              Aspect ratio: {message.aspectRatio}
            </span>
          ) : null}
        </div>
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-zinc-300">
          <User className="h-4 w-4" />
        </div>
      </div>
    </div>
  );
}
