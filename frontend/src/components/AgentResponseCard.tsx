import { AlertTriangle, RefreshCw, Sparkles } from "lucide-react";
import type { AnswerSubmissionInput, ChatMessage, NormalizedArtifact } from "../types/chat";
import { ClarificationCard } from "./ClarificationCard";
import { GenerationStatus } from "./GenerationStatus";
import { MediaResultCard } from "./MediaResultCard";

interface AgentResponseCardProps {
  conversationId: string;
  isDemoConversation?: boolean;
  message: ChatMessage;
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

export function AgentResponseCard({
  conversationId,
  isDemoConversation,
  message,
  submittingInputId,
  cancellingResponseId,
  onSubmitAnswer,
  onCancelResponse,
  onReconnectResponse,
  onRetryTurn,
  onUseArtifactAsInput,
}: AgentResponseCardProps) {
  const snapshot = message.snapshot;
  const isExplicitLiveSnapshot = Boolean(
    snapshot &&
      (snapshot.isDemo === false ||
        snapshot.provider === "cloudflare" ||
        snapshot.provider === "fal"),
  );
  const isDemoResult = isExplicitLiveSnapshot
    ? false
    : Boolean(snapshot?.isDemo || isDemoConversation);
  const responseId = snapshot?.responseId ?? message.responseId;
  const errorMessage =
    message.clientError?.message ??
    snapshot?.pendingSubmission?.error?.message ??
    snapshot?.error?.message;
  const isFailure =
    Boolean(errorMessage) ||
    snapshot?.status === "failed" ||
    Boolean(snapshot?.pendingSubmission);
  const hasPendingInput = Boolean(
    snapshot?.pendingInputs.some((req) => req.status === "pending"),
  );
  const hasTerminalStreamError =
    Boolean(message.clientError && message.clientError.code !== "CANCEL_FAILED") ||
    snapshot?.status === "failed";
  const canRetryPrompt =
    !hasPendingInput && (Boolean(message.clientError?.retryPrompt) || snapshot?.status === "failed");

  return (
    <div className="flex items-start gap-3">
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-indigo-600 text-white shadow-md shadow-violet-950/50">
        <Sparkles className="h-4 w-4" />
      </div>

      <div className="min-w-0 flex-1 space-y-3 rounded-2xl rounded-tl-sm border border-zinc-800/90 bg-zinc-900/50 p-4">
        <GenerationStatus
          snapshot={snapshot}
          isDemoConversation={isDemoConversation}
          isStreaming={Boolean(message.isStreaming)}
          hasError={hasTerminalStreamError}
          isCancelling={Boolean(responseId && cancellingResponseId === responseId)}
          onCancel={responseId ? () => void onCancelResponse(responseId) : undefined}
          onReconnect={responseId ? () => void onReconnectResponse(responseId) : undefined}
        />

        {snapshot?.outputText || message.text ? (
          <div className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-200">
            {snapshot?.outputText || message.text}
          </div>
        ) : null}

        {snapshot?.planSummary ? (
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-xs leading-relaxed text-zinc-300">
            <p className="mb-1 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">
              Creative Plan
            </p>
            <p className="whitespace-pre-wrap">{snapshot.planSummary}</p>
          </div>
        ) : null}

        {snapshot && responseId && snapshot.pendingInputs.length > 0 ? (
          <div className="space-y-3">
            {snapshot.pendingInputs.map((req) => (
              <ClarificationCard
                key={req.id}
                request={req}
                isSubmitting={submittingInputId === req.id}
                onSubmit={(inputRequestId, answer) =>
                  onSubmitAnswer(responseId, inputRequestId, answer)
                }
              />
            ))}
          </div>
        ) : null}

        {snapshot && snapshot.artifacts.length > 0 ? (
          <div className="grid gap-3 pt-1">
            {snapshot.artifacts.map((artifact) => (
              <MediaResultCard
                key={artifact.id}
                conversationId={conversationId}
                artifact={artifact}
                isDemoConversation={isDemoResult}
                onRetryTurn={() => void onRetryTurn(message)}
                onUseAsInput={onUseArtifactAsInput}
              />
            ))}
          </div>
        ) : null}

        {isFailure ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <span>{errorMessage || "Generation failed. You can retry this request."}</span>
            </div>
            {canRetryPrompt ? (
              <button
                type="button"
                onClick={() => void onRetryTurn(message)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/40 bg-rose-500/20 px-2.5 py-1 font-medium text-rose-100 transition hover:bg-rose-500/30"
              >
                <RefreshCw className="h-3 w-3" />
                Retry
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
