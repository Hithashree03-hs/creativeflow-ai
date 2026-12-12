import { useEffect, useRef } from "react";
import type { AnswerSubmissionInput, ChatMessage, NormalizedArtifact } from "../types/chat";
import { AgentResponseCard } from "./AgentResponseCard";
import { UserPromptCard } from "./UserPromptCard";

interface MessageListProps {
  conversationId: string;
  isDemoConversation?: boolean;
  messages: ChatMessage[];
  submittingInputId: string | null;
  cancellingResponseId: string | null;
  onSubmitAnswer: (
    responseId: string,
    inputRequestId: string,
    answer: AnswerSubmissionInput,
  ) => Promise<void>;
  onCancelResponse: (responseId: string) => Promise<void>;
  onReconnectResponse: (responseId: string) => Promise<void>;
  onRetryTurn: (message: ChatMessage) => Promise<void>;
  onUseArtifactAsInput?: (artifact: NormalizedArtifact, fileIndex: number) => void;
}

export function MessageList({
  conversationId,
  isDemoConversation,
  messages,
  submittingInputId,
  cancellingResponseId,
  onSubmitAnswer,
  onCancelResponse,
  onReconnectResponse,
  onRetryTurn,
  onUseArtifactAsInput,
}: MessageListProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  return (
    <div className="mx-auto w-full max-w-4xl flex-1 space-y-6 px-4 py-6 sm:px-6">
      {messages.map((message) =>
        message.role === "user" ? (
          <UserPromptCard key={message.id} message={message} />
        ) : (
          <AgentResponseCard
            key={message.id}
            conversationId={conversationId}
            isDemoConversation={isDemoConversation}
            message={message}
            submittingInputId={submittingInputId}
            cancellingResponseId={cancellingResponseId}
            onSubmitAnswer={onSubmitAnswer}
            onCancelResponse={onCancelResponse}
            onReconnectResponse={onReconnectResponse}
            onRetryTurn={onRetryTurn}
            onUseArtifactAsInput={onUseArtifactAsInput}
          />
        ),
      )}
      <div ref={bottomRef} />
    </div>
  );
}
