import { useState } from "react";
import { Check, HelpCircle, Loader2, ShieldAlert, X } from "lucide-react";
import type { AnswerSubmissionInput, NormalizedInputRequest } from "../types/chat";

interface ClarificationCardProps {
  request: NormalizedInputRequest;
  isSubmitting: boolean;
  onSubmit: (inputRequestId: string, answer: AnswerSubmissionInput) => Promise<void>;
}

export function ClarificationCard({
  request,
  isSubmitting,
  onSubmit,
}: ClarificationCardProps) {
  const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, string[]>>({});
  const [textByQuestion, setTextByQuestion] = useState<Record<string, string>>({});

  if (request.status !== "pending") {
    return null;
  }

  if (request.kind === "approval") {
    return (
      <div className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-4">
        <div className="flex items-start gap-2.5">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="flex-1">
            <p className="text-xs font-semibold text-amber-200">Approval Required</p>
            <p className="mt-1 text-sm text-zinc-200">{request.prompt}</p>

            <div className="mt-3 flex flex-wrap gap-2">
              {request.acceptedAnswers.includes("approve") ? (
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() =>
                    void onSubmit(request.id, { kind: "approval", decision: "approve" })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                >
                  {isSubmitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  Approve & Continue
                </button>
              ) : null}

              {request.acceptedAnswers.includes("reject") ? (
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() =>
                    void onSubmit(request.id, { kind: "approval", decision: "reject" })
                  }
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25 disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" />
                  Reject
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const toggleOption = (questionId: string, optionId: string, multiple: boolean) => {
    setSelectedByQuestion((prev) => {
      const current = prev[questionId] ?? [];
      if (multiple) {
        const exists = current.includes(optionId);
        return {
          ...prev,
          [questionId]: exists ? current.filter((id) => id !== optionId) : [...current, optionId],
        };
      }
      return {
        ...prev,
        [questionId]: [optionId],
      };
    });
  };

  const canSubmitClarification = request.questions.every((q) => {
    const selected = selectedByQuestion[q.id] ?? [];
    const freeText = (textByQuestion[q.id] ?? "").trim();
    return selected.length > 0 || (q.allowText && freeText.length > 0);
  });

  const handleClarificationSubmit = () => {
    if (!canSubmitClarification || isSubmitting) return;
    const answers = request.questions.map((q) => {
      const text = (textByQuestion[q.id] ?? "").trim();
      return {
        questionId: q.id,
        selectedOptionIds: selectedByQuestion[q.id] ?? [],
        ...(q.allowText && text.length > 0 ? { text } : {}),
      };
    });

    void onSubmit(request.id, {
      kind: "answers",
      answers,
    });
  };

  return (
    <div className="mt-3 rounded-xl border border-violet-500/30 bg-violet-500/10 p-4">
      <div className="flex items-start gap-2.5">
        <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-violet-300" />
        <div className="flex-1 space-y-4">
          <div>
            <p className="text-xs font-semibold text-violet-200">Clarifying Questions</p>
            {request.prompt ? (
              <p className="mt-1 text-sm text-zinc-200">{request.prompt}</p>
            ) : null}
          </div>

          {request.questions.map((question) => {
            const selected = selectedByQuestion[question.id] ?? [];
            return (
              <div key={question.id} className="space-y-2">
                <p className="text-xs font-medium text-zinc-100">
                  {question.text}
                  {question.multiple ? (
                    <span className="ml-1.5 text-[11px] text-zinc-400">(Select one or more)</span>
                  ) : null}
                </p>

                {question.options.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {question.options.map((opt) => {
                      const isSelected = selected.includes(opt.id);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => toggleOption(question.id, opt.id, question.multiple)}
                          title={opt.description}
                          className={`rounded-lg border px-3 py-1.5 text-left text-xs transition ${
                            isSelected
                              ? "border-violet-400 bg-violet-600/30 text-white"
                              : "border-zinc-700 bg-zinc-900/80 text-zinc-300 hover:border-zinc-600 hover:text-white"
                          }`}
                        >
                          <span className="font-medium">{opt.label}</span>
                          {opt.description ? (
                            <span className="block text-[10px] text-zinc-400">
                              {opt.description}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                {question.allowText ? (
                  <input
                    type="text"
                    disabled={isSubmitting}
                    value={textByQuestion[question.id] ?? ""}
                    onChange={(e) =>
                      setTextByQuestion((prev) => ({
                        ...prev,
                        [question.id]: e.target.value,
                      }))
                    }
                    placeholder="Or enter a custom answer..."
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none"
                  />
                ) : null}
              </div>
            );
          })}

          <div className="flex justify-end">
            <button
              type="button"
              disabled={!canSubmitClarification || isSubmitting}
              onClick={handleClarificationSubmit}
              className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-2 text-xs font-medium text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Submitting...
                </>
              ) : (
                "Continue Generation"
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
