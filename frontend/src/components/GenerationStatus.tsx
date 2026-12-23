import {
  AlertCircle,
  Ban,
  CheckCircle2,
  Clock,
  HelpCircle,
  Loader2,
  RefreshCw,
  Square,
} from "lucide-react";
import type { NormalizedAgentSnapshot } from "../types/chat";

interface GenerationStatusProps {
  snapshot?: NormalizedAgentSnapshot;
  isDemoConversation?: boolean;
  isStreaming: boolean;
  hasError?: boolean;
  isCancelling: boolean;
  onCancel?: () => void;
  onReconnect?: () => void;
}

function StatusBadge({
  status,
  phase,
  isStreaming,
  hasError,
  isDemo,
  isCloudflare,
}: {
  status?: NormalizedAgentSnapshot["status"];
  phase?: NormalizedAgentSnapshot["phase"];
  isStreaming: boolean;
  hasError?: boolean;
  isDemo?: boolean;
  isCloudflare?: boolean;
}) {
  if (hasError && status !== "cancelled" && status !== "completed") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-0.5 text-[11px] font-medium text-rose-300">
        <AlertCircle className="h-3 w-3" />
        Failed
      </span>
    );
  }

  if (!status && isStreaming) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/30 bg-violet-500/10 px-2.5 py-0.5 text-[11px] font-medium text-violet-200">
        <Loader2 className="h-3 w-3 animate-spin" />
        {isDemo
          ? "Connecting to Demo Agent..."
          : isCloudflare
            ? "Connecting to Cloudflare Workers AI..."
            : "Connecting to fal Agent..."}
      </span>
    );
  }

  if (phase === "waiting_for_input") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
        <HelpCircle className="h-3 w-3" />
        Waiting for your input
      </span>
    );
  }

  if (phase === "cancelling") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700 bg-zinc-800 px-2.5 py-0.5 text-[11px] font-medium text-zinc-300">
        <Loader2 className="h-3 w-3 animate-spin" />
        Cancelling...
      </span>
    );
  }

  switch (status) {
    case "queued":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 text-[11px] font-medium text-sky-200">
          <Clock className="h-3 w-3" />
          Queued
        </span>
      );
    case "in_progress":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-violet-500/30 bg-violet-500/10 px-2.5 py-0.5 text-[11px] font-medium text-violet-200">
          <Loader2 className="h-3 w-3 animate-spin" />
          Generating
        </span>
      );
    case "completed":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
          <CheckCircle2 className="h-3 w-3" />
          Completed
        </span>
      );
    case "incomplete":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
          <AlertCircle className="h-3 w-3" />
          Incomplete
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-0.5 text-[11px] font-medium text-rose-300">
          <AlertCircle className="h-3 w-3" />
          Failed
        </span>
      );
    case "cancelled":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700 bg-zinc-800/80 px-2.5 py-0.5 text-[11px] font-medium text-zinc-400">
          <Ban className="h-3 w-3" />
          Cancelled
        </span>
      );
    default:
      return null;
  }
}

export function GenerationStatus({
  snapshot,
  isDemoConversation,
  isStreaming,
  hasError = false,
  isCancelling,
  onCancel,
  onReconnect,
}: GenerationStatusProps) {
  const isCloudflare = Boolean(
    snapshot?.provider === "cloudflare" ||
      snapshot?.operations.some((op) => op.kind === "cloudflare.image_generation"),
  );
  const isExplicitLiveSnapshot = Boolean(
    snapshot && (snapshot.isDemo === false || isCloudflare || snapshot.provider === "fal"),
  );
  const isDemo = isExplicitLiveSnapshot ? false : Boolean(snapshot?.isDemo || isDemoConversation);
  const isDirectFalEdit = Boolean(
    !isDemo &&
      !isCloudflare &&
      snapshot?.operations.some((op) => op.kind === "fal.image_edit"),
  );
  const isFalAgentLive = Boolean(
    !isDemo &&
      !isCloudflare &&
      !isDirectFalEdit &&
      snapshot &&
      (snapshot.provider === "fal" || isExplicitLiveSnapshot),
  );
  const canCancel = Boolean(
    snapshot && !snapshot.stopped && isStreaming && !hasError && onCancel,
  );
  const canReconnect = Boolean(
    snapshot && !snapshot.stopped && !isStreaming && !hasError && onReconnect,
  );

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge
            status={snapshot?.status}
            phase={snapshot?.phase}
            isStreaming={isStreaming}
            hasError={hasError}
            isDemo={isDemo}
            isCloudflare={isCloudflare}
          />
          {isDemo ? (
            <span className="inline-flex items-center rounded-full border border-indigo-400/30 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-medium text-indigo-200">
              Demo Simulation
            </span>
          ) : isCloudflare ? (
            <span className="inline-flex items-center rounded-full border border-sky-400/30 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-200">
              Live · Cloudflare Workers AI
            </span>
          ) : isDirectFalEdit ? (
            <span className="inline-flex items-center rounded-full border border-violet-400/30 bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-200">
              Live · Direct fal Edit Endpoint
            </span>
          ) : isFalAgentLive ? (
            <span className="inline-flex items-center rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-200">
              Live · fal Agent SDK
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {canCancel ? (
            <button
              type="button"
              onClick={onCancel}
              disabled={isCancelling}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700/80 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-rose-500/40 hover:text-rose-200 disabled:opacity-50"
            >
              {isCancelling ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Square className="h-3 w-3 fill-current" />
              )}
              Cancel
            </button>
          ) : null}

          {canReconnect ? (
            <button
              type="button"
              onClick={onReconnect}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700/80 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-violet-500/40 hover:text-violet-200"
            >
              <RefreshCw className="h-3 w-3" />
              Resume stream
            </button>
          ) : null}
        </div>
      </div>

      {snapshot && snapshot.operations.length > 0 ? (
        <div className="space-y-1.5 rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-2.5">
          {snapshot.operations.map((op) => {
            const displayStatus =
              hasError && (op.status === "in_progress" || op.status === "queued")
                ? "failed"
                : op.status;
            return (
              <div
                key={op.id}
                className="flex items-center justify-between gap-3 text-xs text-zinc-300"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {displayStatus === "in_progress" || displayStatus === "queued" ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-violet-400" />
                  ) : displayStatus === "completed" ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  ) : displayStatus === "failed" ? (
                    <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                  ) : (
                    <Ban className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  )}
                  <span className="truncate font-medium">{op.name || op.kind}</span>
                </div>

                <span className="shrink-0 text-[11px] text-zinc-400">
                  {displayStatus === op.status && op.progress?.message
                    ? op.progress.message
                    : displayStatus === op.status && op.progress && op.progress.total
                      ? `${op.progress.completed}/${op.progress.total}`
                      : displayStatus.replace("_", " ")}
                </span>
              </div>
            );
          })}
        </div>
      ) : null}

      {snapshot && snapshot.activities.length > 0 && !snapshot.terminal && !hasError ? (
        <div className="flex flex-wrap gap-1.5">
          {snapshot.activities.slice(-3).map((activity) => (
            <span
              key={activity.id}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-[11px] text-zinc-400"
            >
              {activity.status === "running" ? (
                <Loader2 className="h-2.5 w-2.5 animate-spin text-violet-400" />
              ) : (
                <CheckCircle2 className="h-2.5 w-2.5 text-emerald-400" />
              )}
              <span className="max-w-[220px] truncate">{activity.label}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
