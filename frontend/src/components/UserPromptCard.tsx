import { User } from "lucide-react";
import type { ChatMessage } from "../types/chat";

interface UserPromptCardProps {
  message: ChatMessage;
}

export function UserPromptCard({ message }: UserPromptCardProps) {
  return (
    <div className="flex justify-end">
      <div className="flex max-w-2xl items-start gap-3">
        <div className="rounded-2xl rounded-tr-sm border border-violet-500/25 bg-violet-600/15 px-4 py-3 text-sm leading-relaxed text-zinc-100 shadow-sm">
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
