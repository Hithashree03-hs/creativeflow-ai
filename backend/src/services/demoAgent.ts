import { randomUUID } from "node:crypto";
import { HttpError } from "../middleware/errorHandler.js";
import type {
  AnswerSubmissionInput,
  AspectRatioPreference,
  ConversationCategoryHint,
  NormalizedActivity,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
  NormalizedInputRequest,
  NormalizedOperation,
} from "../types/agent.js";
import {
  DEMO_ASSET_KEY_PATTERN,
  getDemoAssetByKey,
  isPromptUnderspecified,
  matchDemoAsset,
  type DemoAssetKey,
  type DemoAssetMetadata,
  type DemoMatchTier,
  type DemoPromptMatchResult,
} from "./demoPromptMatcher.js";
import type { CreateTurnParams, FalAgentService } from "./falAgent.js";

export {
  DEMO_ASSET_KEY_PATTERN,
  getDemoAssetByKey,
  matchDemoAsset,
  type DemoAssetKey,
  type DemoAssetMetadata,
  type DemoMatchTier,
  type DemoPromptMatchResult,
};

export interface DemoAgentOptions {
  stepDelayMs?: number;
  maxEntries?: number;
  ttlMs?: number;
}

const DEFAULT_DEMO_MAX_ENTRIES = 200;
const DEFAULT_DEMO_TTL_MS = 60 * 60 * 1000;

export interface DemoAgentService extends FalAgentService {
  resolveArtifactAsset(artifactId: string, fileIndex?: number): DemoAssetMetadata | undefined;
  resolveArtifactAssetKey(artifactId: string, fileIndex?: number): DemoAssetKey | undefined;
  abortConversationRuns(conversationId: string): void;
}

interface DemoConversationState {
  id: string;
  title: string;
  turnCount: number;
  createdAt: number;
  lastAssetKey?: DemoAssetKey;
  lastMediaType?: "image" | "video";
  lastMatchTier?: DemoMatchTier;
  lastPrompt?: string;
  lastCategoryLabel?: string;
  needsPlanAfterReject?: boolean;
}

interface DemoArtifactAssetEntry {
  assetKey: DemoAssetKey;
  matchTier: DemoMatchTier;
  categoryLabel: string;
  conversationId: string;
  storedAt: number;
}

interface DemoRunState {
  responseId: string;
  conversationId: string;
  falConversationId: string;
  prompt: string;
  aspectRatio?: AspectRatioPreference;
  categoryHint?: ConversationCategoryHint;
  attachmentLabels: string[];
  askWhenAmbiguous: boolean;
  reviewBeforeGenerating: boolean;
  matchResult: DemoPromptMatchResult;
  turnNumber: number;
  clarifiedNotes: string[];
  clarificationRequestId: string;
  approvalRequestId: string;
  snapshot: NormalizedAgentSnapshot;
  cancelled: boolean;
  finishedAt?: number;
  activeTimer: ReturnType<typeof setTimeout> | null;
  pendingWaitResolve: (() => void) | null;
  progressionTask: Promise<void> | null;
  listeners: Set<() => void>;
}

function formatProducedByLabel(
  asset: DemoAssetMetadata,
  matchTier: DemoMatchTier,
  categoryLabel?: string,
): string {
  if (asset.isNeutralPlaceholder || asset.key === "neutral-placeholder") {
    return categoryLabel
      ? `Neutral Demo Placeholder · ${categoryLabel}`
      : "Neutral Demo Placeholder";
  }
  if (matchTier === "strong") {
    return asset.producedByLabel;
  }
  if (matchTier === "partial") {
    const shortTitle = asset.producedByLabel.replace(/^Demo Sample · /, "");
    return `Demo Sample (Closest Thematic Match) · ${shortTitle}`;
  }
  if (asset.mediaType === "video") {
    return categoryLabel
      ? `Generic Demo Sample (No prompt match) · ${categoryLabel} (Motion Video Placeholder)`
      : "Generic Demo Sample (No prompt match) · Motion Video Placeholder";
  }
  return categoryLabel
    ? `Neutral Demo Placeholder · ${categoryLabel}`
    : "Neutral Demo Placeholder";
}

function buildClarificationRequest(
  requestId: string,
  matchResult: DemoPromptMatchResult,
): NormalizedInputRequest {
  const { asset, isGenericFallback, categoryLabel } = matchResult;

  if (isGenericFallback) {
    return {
      id: requestId,
      kind: "clarification",
      status: "pending",
      prompt: `No locally bundled Demo Sample matches "${categoryLabel}", so Demo Mode will use a neutral placeholder instead of an unrelated image. Which format & creative direction should the simulated plan emphasize?`,
      questions: [
        {
          id: "q_generic_direction",
          text: "Which neutral Demo Mode placeholder format would you like to preview?",
          multiple: false,
          allowText: true,
          options: [
            {
              id: "opt_generic_still",
              label: "Neutral still image placeholder",
              description: "Preview and download a neutral SVG placeholder (no matching bundled sample)",
            },
            {
              id: "opt_generic_motion",
              label: "Generic motion video placeholder",
              description: "Preview and download a generic 4s MP4 sample (not matched to prompt)",
            },
          ],
        },
      ],
    };
  }

  if (asset.key === "football-video") {
    return {
      id: requestId,
      kind: "clarification",
      status: "pending",
      prompt: "Before preparing the Demo Mode storyboard, confirm the match style and camera pacing:",
      questions: [
        {
          id: "q_football_style",
          text: "Which match atmosphere & camera angle should guide the simulated storyboard?",
          multiple: false,
          allowText: true,
          options: [
            {
              id: "opt_stadium_floodlights",
              label: "Night stadium floodlights",
              description: "Dramatic evening pitch lighting with dynamic broadcast tracking",
            },
            {
              id: "opt_daylight_pitch",
              label: "Crisp daylight match action",
              description: "Bright green turf with smooth sideline tracking toward the goal",
            },
          ],
        },
      ],
    };
  }

  if (asset.mediaType === "video") {
    return {
      id: requestId,
      kind: "clarification",
      status: "pending",
      prompt: "Before preparing the Demo Mode storyboard, confirm the visual mood and pacing:",
      questions: [
        {
          id: "q_motion_style",
          text: "Which lighting & camera style should guide the simulated storyboard?",
          multiple: false,
          allowText: true,
          options: [
            {
              id: "opt_golden_aerial",
              label: "Golden hour aerial glide",
              description: "Warm sunset beam over misty sea cliffs, slow smooth reveal",
            },
            {
              id: "opt_crisp_coastal",
              label: "Crisp daylight coastal sweep",
              description: "Bright natural ocean contrast with steady horizon framing",
            },
          ],
        },
      ],
    };
  }

  if (asset.key === "cyberpunk-portrait") {
    return {
      id: requestId,
      kind: "clarification",
      status: "pending",
      prompt: "Refine the framing and atmosphere for the Demo Mode portrait direction:",
      questions: [
        {
          id: "q_portrait_mood",
          text: "Which lighting palette fits your brief best?",
          multiple: false,
          allowText: true,
          options: [
            {
              id: "opt_blue_hour_neon",
              label: "Blue-hour rain & neon",
              description: "Magenta/cyan reflections on wet pavement, 35mm editorial grain",
            },
            {
              id: "opt_studio_editorial",
              label: "Clean studio contrast",
              description: "Controlled rim lighting highlighting fabric iridescence",
            },
          ],
        },
      ],
    };
  }

  if (asset.key === "studio-mug" || asset.key === "studio-mug-warm") {
    return {
      id: requestId,
      kind: "clarification",
      status: "pending",
      prompt: "Help narrow down the lighting and styling before we finalize the Demo Mode plan:",
      questions: [
        {
          id: "q_studio_lighting",
          text: "Which lighting direction do you prefer?",
          multiple: false,
          allowText: true,
          options: [
            {
              id: "opt_morning_minimal",
              label: "Soft morning window light",
              description: "Clean travertine surface with gentle diagonal shadows",
            },
            {
              id: "opt_golden_warm",
              label: "Warm golden-hour rim light",
              description: "Rich sunset amber tones with subtle steam atmosphere",
            },
          ],
        },
      ],
    };
  }

  return {
    id: requestId,
    kind: "clarification",
    status: "pending",
    prompt: `Clarify the creative direction for "${matchResult.categoryLabel}" before building the Demo Mode plan:`,
    questions: [
      {
        id: "q_general_direction",
        text: "Which visual mood should the simulated plan emphasize?",
        multiple: false,
        allowText: true,
        options: [
          {
            id: "opt_clean_balanced",
            label: "Balanced natural framing",
            description: "Clean lighting and composition aligned with your prompt",
          },
          {
            id: "opt_dramatic_contrast",
            label: "High-contrast cinematic lighting",
            description: "Richer shadows and stylized focal emphasis",
          },
        ],
      },
    ],
  };
}

function formatClarifiedSelectionText(
  clarification: NormalizedInputRequest | undefined,
  answer: Extract<AnswerSubmissionInput, { kind: "answers" }>,
): string[] {
  const summaries: string[] = [];
  if (!clarification || clarification.kind !== "clarification") {
    return summaries;
  }

  for (const item of answer.answers) {
    const question = clarification.questions.find((q) => q.id === item.questionId);
    const optionLabels = item.selectedOptionIds
      .map((optId) => question?.options.find((o) => o.id === optId)?.label ?? optId)
      .filter(Boolean);
    const parts = [...optionLabels];
    if (item.text?.trim()) {
      parts.push(item.text.trim());
    }
    if (parts.length > 0) {
      summaries.push(parts.join(" · "));
    }
  }
  return summaries;
}

function buildPlanSummary(run: DemoRunState): string {
  const { asset, matchTier, isGenericFallback, interpretation, categoryLabel, reason } =
    run.matchResult;
  const ratio = run.aspectRatio ?? asset.aspectRatioHint;
  const mediaDesc =
    asset.mediaType === "video"
      ? "Sample Motion Sequence (4s MP4 preview)"
      : asset.isNeutralPlaceholder
        ? "Neutral Image Placeholder (SVG preview — no matching bundled sample)"
        : "Sample Still Frame (studio JPEG preview)";
  const directionNotes =
    isGenericFallback && asset.isNeutralPlaceholder
      ? "Fallback: Neutral placeholder (not a generated AI image)."
      : run.clarifiedNotes.length > 0
        ? `Selected direction: ${run.clarifiedNotes.join("; ")}`
        : "Direction inferred from prompt";

  const outputLine = isGenericFallback
    ? asset.isNeutralPlaceholder
      ? `Output: ${formatProducedByLabel(asset, matchTier, categoryLabel)} — No matching bundled Demo Sample was available. A neutral placeholder is shown instead. (Not a generated AI image; not generated via fal.ai or Cloudflare Workers AI.)`
      : `Output: Generic Demo Sample fallback (${formatProducedByLabel(asset, matchTier, categoryLabel)} — ${reason}; not newly generated via fal.ai or Cloudflare Workers AI)`
    : matchTier === "partial"
      ? `Output: Closest locally bundled ${asset.producedByLabel} (Category: ${categoryLabel} — ${reason}; thematic demo preview, not newly generated)`
      : `Output: Locally bundled ${asset.producedByLabel} (Category: ${categoryLabel} — ${reason})`;

  const attachmentLine =
    run.attachmentLabels.length > 0
      ? `Attached references (Demo Mode simulated input): ${run.attachmentLabels.join(", ")}`
      : null;

  return [
    `Mode: Explicit Demo Mode (simulated studio workflow — no Cloudflare Workers AI or fal.ai inference)`,
    `Brief: "${run.prompt}"`,
    ...(attachmentLine ? [attachmentLine] : []),
    `Category: ${categoryLabel}`,
    `Interpreted request: ${interpretation.summary}`,
    directionNotes,
    `Target format: ${mediaDesc} · Aspect ratio ${ratio}`,
    outputLine,
  ].join("\n");
}

function buildApprovalRequest(requestId: string, responseId: string): NormalizedInputRequest {
  return {
    id: requestId,
    kind: "approval",
    status: "pending",
    prompt:
      "Review this simulated creative plan above. Approve to run simulated progress and reveal the locally bundled Demo Sample, or reject to revise your direction.",
    target: {
      itemId: `demo_plan_${responseId}`,
      revision: 1,
    },
    acceptedAnswers: ["approve", "reject"],
  };
}

function markPendingInputs(
  inputs: NormalizedInputRequest[],
  requestId: string,
  newStatus: "answered" | "rejected" | "cancelled",
): NormalizedInputRequest[] {
  return inputs.map((req) =>
    req.id === requestId || newStatus === "cancelled"
      ? { ...req, status: newStatus }
      : req,
  );
}

/**
 * Explicit server-side Demo Agent implementing the same FalAgentService interface
 * without touching fal.ai credentials or calling fal models.
 */
export function createDemoAgentService(options: DemoAgentOptions = {}): DemoAgentService {
  const stepDelayMs = options.stepDelayMs ?? 320;
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_DEMO_MAX_ENTRIES);
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_DEMO_TTL_MS);
  const conversations = new Map<string, DemoConversationState>();
  const runs = new Map<string, DemoRunState>();
  const artifactAssetMap = new Map<string, DemoArtifactAssetEntry>();

  function isTerminalRun(run: DemoRunState): boolean {
    return run.cancelled || run.snapshot.terminal;
  }

  function pruneCaches(now = Date.now()): void {
    // 1. Evict terminal/cancelled runs past TTL or exceeding maxEntries; never evict active or waiting_for_input runs.
    for (const [responseId, run] of runs.entries()) {
      if (!isTerminalRun(run)) continue;
      const finishedAt = run.finishedAt ?? now;
      if (now - finishedAt >= ttlMs) {
        runs.delete(responseId);
      }
    }
    while (runs.size > maxEntries) {
      let oldestId: string | undefined;
      let oldestFinishedAt = Number.POSITIVE_INFINITY;
      for (const [responseId, run] of runs.entries()) {
        if (!isTerminalRun(run)) continue;
        const finishedAt = run.finishedAt ?? now;
        if (finishedAt < oldestFinishedAt) {
          oldestFinishedAt = finishedAt;
          oldestId = responseId;
        }
      }
      if (!oldestId) break;
      runs.delete(oldestId);
    }

    const activeDemoConvIds = new Set<string>();
    const protectedArtifactIds = new Set<string>();
    for (const run of runs.values()) {
      if (isTerminalRun(run)) continue;
      activeDemoConvIds.add(run.falConversationId);
      for (const id of run.snapshot.finalArtifactIds) protectedArtifactIds.add(id);
      for (const art of run.snapshot.artifacts) protectedArtifactIds.add(art.id);
    }

    // 2. Evict unreferenced conversations past TTL or exceeding maxEntries.
    for (const [convId, conv] of conversations.entries()) {
      if (activeDemoConvIds.has(convId)) continue;
      if (now - conv.createdAt >= ttlMs) {
        conversations.delete(convId);
      }
    }
    while (conversations.size > maxEntries) {
      let oldestConvId: string | undefined;
      let oldestCreatedAt = Number.POSITIVE_INFINITY;
      for (const [convId, conv] of conversations.entries()) {
        if (activeDemoConvIds.has(convId)) continue;
        if (conv.createdAt < oldestCreatedAt) {
          oldestCreatedAt = conv.createdAt;
          oldestConvId = convId;
        }
      }
      if (!oldestConvId) break;
      conversations.delete(oldestConvId);
    }

    // 3. Evict unreferenced artifactAssetMap entries past TTL or exceeding maxEntries.
    for (const [artifactId, entry] of artifactAssetMap.entries()) {
      if (protectedArtifactIds.has(artifactId)) continue;
      if (now - entry.storedAt >= ttlMs) {
        artifactAssetMap.delete(artifactId);
      }
    }
    while (artifactAssetMap.size > maxEntries) {
      let oldestArtifactId: string | undefined;
      let oldestStoredAt = Number.POSITIVE_INFINITY;
      for (const [artifactId, entry] of artifactAssetMap.entries()) {
        if (protectedArtifactIds.has(artifactId)) continue;
        if (entry.storedAt < oldestStoredAt) {
          oldestStoredAt = entry.storedAt;
          oldestArtifactId = artifactId;
        }
      }
      if (!oldestArtifactId) break;
      artifactAssetMap.delete(oldestArtifactId);
    }
  }

  function notifyListeners(run: DemoRunState): void {
    for (const listener of run.listeners) {
      listener();
    }
  }

  function clearRunTimer(run: DemoRunState): void {
    if (run.activeTimer) {
      clearTimeout(run.activeTimer);
      run.activeTimer = null;
    }
    if (run.pendingWaitResolve) {
      const resolve = run.pendingWaitResolve;
      run.pendingWaitResolve = null;
      resolve();
    }
  }

  function waitStep(run: DemoRunState, ms: number): Promise<void> {
    if (run.cancelled || ms <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      run.pendingWaitResolve = resolve;
      run.activeTimer = setTimeout(() => {
        run.activeTimer = null;
        run.pendingWaitResolve = null;
        resolve();
      }, ms);
    });
  }

  function updateSnapshot(
    run: DemoRunState,
    patch: Partial<NormalizedAgentSnapshot>,
  ): void {
    run.snapshot = {
      ...run.snapshot,
      ...patch,
      sequenceNumber: run.snapshot.sequenceNumber + 1,
      isDemo: true,
      provider: "demo",
    };
    if (run.snapshot.terminal && run.finishedAt === undefined) {
      run.finishedAt = Date.now();
      pruneCaches(run.finishedAt);
    }
    notifyListeners(run);
  }

  function buildDemoArtifact(run: DemoRunState): NormalizedArtifact {
    const { asset, matchTier, categoryLabel } = run.matchResult;
    const artifactId = `demo_art_${randomUUID()}`;
    const now = Date.now();
    artifactAssetMap.set(artifactId, {
      assetKey: asset.key,
      matchTier,
      categoryLabel,
      conversationId: run.conversationId,
      storedAt: now,
    });
    pruneCaches(now);

    return {
      id: artifactId,
      kind: "media",
      mediaType: asset.mediaType,
      producedBy: formatProducedByLabel(asset, matchTier, categoryLabel),
      isDemoSample: true,
      ...(asset.isNeutralPlaceholder ? { isDemoPlaceholder: true } : {}),
      demoCategory: categoryLabel,
      files: [
        {
          role: "primary",
          url: `/api/demo/assets/${asset.key}`,
          mimeType: asset.mimeType,
          urlExpiresAt: null,
        },
      ],
    };
  }

  function buildCompletionOutputText(run: DemoRunState): string {
    const { asset, matchTier, isGenericFallback, categoryLabel, reason } = run.matchResult;
    const mediaWord = asset.mediaType === "video" ? "video" : "image";
    const turnPrefix =
      run.turnNumber > 1
        ? `Demo Mode (Simulated Refinement · Turn ${run.turnNumber})`
        : "Demo Mode (Simulated Preview)";
    const attachmentNotice =
      run.attachmentLabels.length > 0
        ? ` Attached inputs (${run.attachmentLabels.join(", ")}) are simulated in Demo Mode and are not processed by an image-editing model.`
        : "";

    if (isGenericFallback) {
      if (asset.isNeutralPlaceholder) {
        return `${turnPrefix}: No matching bundled Demo Sample was available. A neutral placeholder is shown instead. (Category: ${categoryLabel}; not a generated AI image; not generated via fal.ai or Cloudflare Workers AI).${attachmentNotice}`;
      }
      return `${turnPrefix}: No locally bundled Demo Sample matches "${run.prompt}" (${categoryLabel} — ${reason}). Shown below is a generic Demo Sample ${mediaWord} placeholder so you can inspect preview and download (not newly generated via fal.ai or Cloudflare Workers AI).${attachmentNotice}`;
    }

    if (matchTier === "partial") {
      return `${turnPrefix}: Workflow completed for "${run.prompt}" (${categoryLabel}). Shown below is the closest matching locally bundled Demo Sample ${mediaWord} based on ${reason} (not newly generated via fal.ai or Cloudflare Workers AI).${attachmentNotice}`;
    }

    return `${turnPrefix}: Workflow completed for "${run.prompt}" (${categoryLabel}). Shown below is a locally bundled Demo Sample ${mediaWord} (not generated via fal.ai or Cloudflare Workers AI).${attachmentNotice}`;
  }

  async function runGenerationSimulation(run: DemoRunState): Promise<void> {
    const { asset, matchTier } = run.matchResult;
    const isVideo = asset.mediaType === "video";
    const opId = `demo_op_${run.snapshot.sequenceNumber}`;

    const steps: Array<{
      delay: number;
      status: NormalizedAgentSnapshot["status"];
      phase: NormalizedAgentSnapshot["phase"];
      outputText: string;
      ops: NormalizedOperation[];
      activities: NormalizedActivity[];
      completed?: boolean;
    }> = [
      {
        delay: stepDelayMs,
        status: "in_progress",
        phase: "running",
        outputText: isVideo
          ? "Demo Mode: Sequencing storyboard keyframes and motion pacing..."
          : "Demo Mode: Preparing lighting and framing brief...",
        ops: [
          {
            id: opId,
            kind: "demo.simulation",
            name: isVideo ? "Demo Video Stage" : "Demo Studio Stage",
            status: "in_progress",
            artifactIds: [],
            error: null,
            progress: { completed: 1, total: 3, message: "Step 1/3 · Brief ready" },
          },
        ],
        activities: [
          {
            id: "act_1",
            kind: "tool",
            label: "Demo workflow: Composing creative parameters",
            status: "running",
          },
        ],
      },
      {
        delay: stepDelayMs,
        status: "in_progress",
        phase: "running",
        outputText: isVideo
          ? "Demo Mode: Loading locally bundled H.264 sample video preview..."
          : asset.isNeutralPlaceholder
            ? "Demo Mode: Preparing neutral placeholder preview (no matching bundled sample)..."
            : "Demo Mode: Selecting locally bundled studio sample image...",
        ops: [
          {
            id: opId,
            kind: "demo.simulation",
            name: isVideo ? "Demo Video Stage" : "Demo Studio Stage",
            status: "in_progress",
            artifactIds: [],
            error: null,
            progress: { completed: 2, total: 3, message: "Step 2/3 · Loading local asset" },
          },
        ],
        activities: [
          {
            id: "act_1",
            kind: "tool",
            label: "Demo workflow: Composing creative parameters",
            status: "completed",
            durationMs: stepDelayMs,
          },
          {
            id: "act_2",
            kind: "tool",
            label: "Demo workflow: Preparing local sample preview",
            status: "running",
          },
        ],
      },
      {
        delay: stepDelayMs,
        status: "completed",
        phase: "finished",
        outputText: buildCompletionOutputText(run),
        ops: [],
        activities: [],
        completed: true,
      },
    ];

    for (const step of steps) {
      await waitStep(run, step.delay);
      if (run.cancelled) return;

      if (step.completed) {
        const artifact = buildDemoArtifact(run);
        const convState = conversations.get(run.falConversationId);
        if (convState) {
          convState.lastAssetKey = asset.key;
          convState.lastMediaType = asset.mediaType;
          convState.lastMatchTier = matchTier;
          convState.lastPrompt = run.prompt;
          convState.lastCategoryLabel = run.matchResult.categoryLabel;
          convState.needsPlanAfterReject = false;
        }
        updateSnapshot(run, {
          status: "completed",
          phase: "finished",
          outputText: step.outputText,
          operations: [
            {
              id: opId,
              kind: "demo.simulation",
              name: isVideo ? "Demo Video Stage" : "Demo Studio Stage",
              status: "completed",
              artifactIds: [artifact.id],
              error: null,
              progress: { completed: 3, total: 3, message: "Demo Sample ready" },
            },
          ],
          activities: [
            {
              id: "act_1",
              kind: "tool",
              label: "Demo workflow: Composing creative parameters",
              status: "completed",
              durationMs: stepDelayMs,
            },
            {
              id: "act_2",
              kind: "tool",
              label: "Demo workflow: Preparing local sample preview",
              status: "completed",
              durationMs: stepDelayMs,
            },
          ],
          artifacts: [artifact],
          finalArtifactIds: [artifact.id],
          stopped: true,
          terminal: true,
        });
      } else {
        updateSnapshot(run, {
          status: step.status,
          phase: step.phase,
          outputText: step.outputText,
          operations: step.ops,
          activities: step.activities,
          stopped: false,
          terminal: false,
        });
      }
    }
  }

  function startProgression(run: DemoRunState, task: () => Promise<void>): void {
    run.progressionTask = task().finally(() => {
      run.progressionTask = null;
    });
  }

  return {
    resolveArtifactAsset(artifactId: string, fileIndex = 0): DemoAssetMetadata | undefined {
      if (fileIndex !== 0) return undefined;
      const mapped = artifactAssetMap.get(artifactId);
      if (!mapped) return undefined;
      return getDemoAssetByKey(mapped.assetKey);
    },

    resolveArtifactAssetKey(artifactId: string, fileIndex = 0): DemoAssetKey | undefined {
      if (fileIndex !== 0) return undefined;
      return artifactAssetMap.get(artifactId)?.assetKey;
    },

    abortConversationRuns(conversationId: string): void {
      for (const [responseId, run] of runs.entries()) {
        if (run.conversationId !== conversationId) continue;
        run.cancelled = true;
        run.finishedAt = run.finishedAt ?? Date.now();
        clearRunTimer(run);
        notifyListeners(run);
        runs.delete(responseId);
      }
      for (const [artifactId, entry] of artifactAssetMap.entries()) {
        if (entry.conversationId === conversationId) {
          artifactAssetMap.delete(artifactId);
        }
      }
    },

    async verifyAuth(): Promise<{ authenticated: true }> {
      throw new HttpError(
        503,
        "DEMO_MODE_NO_FAL_AUTH",
        "Demo Mode runs locally without fal Agent SDK authentication.",
      );
    },

    async createConversation(title?: string): Promise<string> {
      const id = `demo_conv_${randomUUID()}`;
      const now = Date.now();
      conversations.set(id, {
        id,
        title: title?.slice(0, 80) || "Demo Creative Session",
        turnCount: 0,
        createdAt: now,
      });
      pruneCaches(now);
      return id;
    },

    async retrieveConversation(falConversationId: string) {
      const state = conversations.get(falConversationId);
      return {
        id: falConversationId,
        title: state?.title ?? "Demo Creative Session",
      };
    },

    async createResponse(params: CreateTurnParams): Promise<NormalizedAgentSnapshot> {
      let convState = conversations.get(params.falConversationId);
      if (!convState) {
        const now = Date.now();
        convState = {
          id: params.falConversationId,
          title: "Demo Creative Session",
          turnCount: 0,
          createdAt: now,
        };
        conversations.set(params.falConversationId, convState);
        pruneCaches(now);
      }

      convState.turnCount += 1;
      const turnNumber = convState.turnCount;
      const responseId = `demo_resp_${randomUUID()}`;
      const attachmentAssetKeys = (params.attachments ?? [])
        .filter((att) => att.kind === "artifact" && att.artifactId)
        .map((att) => artifactAssetMap.get(att.artifactId!)?.assetKey)
        .filter((key): key is DemoAssetKey => Boolean(key));

      const matchResult = matchDemoAsset(params.prompt, {
        lastAssetKey: convState.lastAssetKey,
        lastMediaType: convState.lastMediaType,
        lastMatchTier: convState.lastMatchTier,
        lastPrompt: convState.lastPrompt,
        lastCategoryLabel: convState.lastCategoryLabel,
        categoryHint: params.categoryHint,
        attachmentAssetKeys,
        hasAttachments: Boolean(params.attachments && params.attachments.length > 0),
      });
      const clarificationRequestId = `demo_clarify_${randomUUID()}`;
      const approvalRequestId = `demo_approve_${randomUUID()}`;

      const initialSnapshot: NormalizedAgentSnapshot = {
        responseId,
        conversationId: params.conversationId,
        falConversationId: params.falConversationId,
        status: "queued",
        phase: "queued",
        sequenceNumber: 1,
        outputText: "Demo Mode: Analyzing your creative brief...",
        planSummary: null,
        operations: [
          {
            id: `demo_op_init_${turnNumber}`,
            kind: "demo.analysis",
            name: "Demo Brief Analyzer",
            status: "queued",
            artifactIds: [],
            error: null,
          },
        ],
        activities: [],
        artifacts: [],
        finalArtifactIds: [],
        pendingInputs: [],
        error: null,
        isDemo: true,
        provider: "demo",
        stopped: false,
        terminal: false,
      };

      const run: DemoRunState = {
        responseId,
        conversationId: params.conversationId,
        falConversationId: params.falConversationId,
        prompt: params.prompt,
        aspectRatio: params.aspectRatio,
        categoryHint: params.categoryHint,
        attachmentLabels: (params.attachments ?? []).map((att) => att.label),
        askWhenAmbiguous: params.askWhenAmbiguous ?? true,
        reviewBeforeGenerating: params.reviewBeforeGenerating ?? false,
        matchResult,
        turnNumber,
        clarifiedNotes: [],
        clarificationRequestId,
        approvalRequestId,
        snapshot: initialSnapshot,
        cancelled: false,
        activeTimer: null,
        pendingWaitResolve: null,
        progressionTask: null,
        listeners: new Set(),
      };
      pruneCaches();
      runs.set(responseId, run);

      const shouldAskClarification =
        run.askWhenAmbiguous &&
        (turnNumber === 1 || Boolean(convState.needsPlanAfterReject) || promptIsShortFollowUp(params.prompt)) &&
        isPromptUnderspecified(params.prompt, matchResult.interpretation);

      const shouldPresentPlan =
        turnNumber === 1 || Boolean(convState.needsPlanAfterReject) || run.reviewBeforeGenerating;

      startProgression(run, async () => {
        await waitStep(run, stepDelayMs);
        if (run.cancelled) return;

        if (shouldAskClarification) {
          updateSnapshot(run, {
            status: "incomplete",
            phase: "waiting_for_input",
            outputText:
              "Demo Mode: Your prompt looks open-ended — let's lock in one creative detail before building the simulated plan.",
            operations: [
              {
                id: `demo_op_init_${turnNumber}`,
                kind: "demo.analysis",
                name: "Demo Brief Analyzer",
                status: "completed",
                artifactIds: [],
                error: null,
              },
            ],
            pendingInputs: [buildClarificationRequest(run.clarificationRequestId, run.matchResult)],
            stopped: true,
            terminal: false,
          });
          return;
        }

        if (shouldPresentPlan) {
          updateSnapshot(run, {
            status: "incomplete",
            phase: "waiting_for_input",
            outputText:
              "Demo Mode: I prepared a simulated creative plan. Review and approve to stream sample generation progress, or reject to revise your brief.",
            planSummary: buildPlanSummary(run),
            operations: [
              {
                id: `demo_op_init_${turnNumber}`,
                kind: "demo.analysis",
                name: "Demo Brief Analyzer",
                status: "completed",
                artifactIds: [],
                error: null,
              },
            ],
            pendingInputs: [buildApprovalRequest(run.approvalRequestId, run.responseId)],
            stopped: true,
            terminal: false,
          });
          return;
        }

        await runGenerationSimulation(run);
      });

      return initialSnapshot;
    },

    async *streamResponse(
      responseId: string,
      _conversationId: string,
      streamOptions: { signal?: AbortSignal } = {},
    ): AsyncGenerator<NormalizedAgentSnapshot> {
      const run = runs.get(responseId);
      if (!run) {
        throw new HttpError(404, "RESPONSE_NOT_FOUND", "Demo response not found.");
      }

      let lastYieldedSeq = run.snapshot.sequenceNumber;
      yield run.snapshot;

      while (!run.cancelled && !streamOptions.signal?.aborted) {
        if (run.snapshot.sequenceNumber > lastYieldedSeq) {
          lastYieldedSeq = run.snapshot.sequenceNumber;
          yield run.snapshot;
          continue;
        }
        if (run.snapshot.stopped) {
          break;
        }

        await new Promise<void>((resolve) => {
          const onUpdate = () => {
            cleanup();
            resolve();
          };
          const onAbort = () => {
            cleanup();
            resolve();
          };
          const cleanup = () => {
            run.listeners.delete(onUpdate);
            streamOptions.signal?.removeEventListener("abort", onAbort);
          };

          run.listeners.add(onUpdate);
          streamOptions.signal?.addEventListener("abort", onAbort, { once: true });

          if (run.snapshot.sequenceNumber > lastYieldedSeq || run.snapshot.stopped) {
            cleanup();
            resolve();
          }
        });

        if (streamOptions.signal?.aborted) {
          break;
        }

        if (run.snapshot.sequenceNumber > lastYieldedSeq) {
          lastYieldedSeq = run.snapshot.sequenceNumber;
          yield run.snapshot;
        }
      }
    },

    async retrieveResponse(responseId: string): Promise<NormalizedAgentSnapshot> {
      const run = runs.get(responseId);
      if (!run) {
        throw new HttpError(404, "RESPONSE_NOT_FOUND", "Demo response not found.");
      }
      return run.snapshot;
    },

    async answerInputRequest(
      responseId: string,
      _conversationId: string,
      input: { inputRequestId: string; answer: AnswerSubmissionInput },
    ): Promise<NormalizedAgentSnapshot> {
      const run = runs.get(responseId);
      if (!run) {
        throw new HttpError(404, "RESPONSE_NOT_FOUND", "Demo response not found.");
      }

      const targetReq = run.snapshot.pendingInputs.find(
        (req) => req.id === input.inputRequestId && req.status === "pending",
      );
      if (!targetReq) {
        throw new HttpError(
          409,
          "INPUT_REQUEST_NOT_PENDING",
          "Input request is no longer pending.",
        );
      }

      if (input.answer.kind === "answers") {
        if (targetReq.kind !== "clarification") {
          throw new HttpError(400, "INVALID_ANSWER_KIND", "Expected approval decision.");
        }
        const notes = formatClarifiedSelectionText(targetReq, input.answer);
        run.clarifiedNotes = notes;

        const selectedOptionIds = new Set(
          input.answer.answers.flatMap((ans) => ans.selectedOptionIds),
        );
        const freeText = input.answer.answers
          .map((ans) => ans.text?.trim() ?? "")
          .filter(Boolean)
          .join(" ");

        if (freeText.length > 0) {
          const textMatch = matchDemoAsset(freeText, { categoryHint: run.categoryHint });
          if (textMatch.interpretation.specificDomains.length > 0) {
            run.matchResult = textMatch;
          } else {
            const combinedMatch = matchDemoAsset(`${run.prompt}. ${freeText}`, {
              categoryHint: run.categoryHint,
            });
            run.matchResult =
              combinedMatch.interpretation.specificDomains.length > 0 ||
              !combinedMatch.isGenericFallback
                ? combinedMatch
                : matchDemoAsset(freeText, {
                    lastAssetKey: run.matchResult.asset.key,
                    lastMediaType: run.matchResult.asset.mediaType,
                    lastMatchTier: run.matchResult.matchTier,
                    lastPrompt: run.prompt,
                    lastCategoryLabel: run.matchResult.categoryLabel,
                    categoryHint: run.categoryHint,
                  });
          }
        } else if (
          selectedOptionIds.has("opt_golden_warm") &&
          run.matchResult.asset.key === "studio-mug"
        ) {
          const warmAsset = getDemoAssetByKey("studio-mug-warm");
          if (warmAsset) {
            run.matchResult = {
              ...run.matchResult,
              asset: warmAsset,
              categoryLabel: warmAsset.categoryLabel,
              reason: "clarified golden-hour lighting preference",
            };
          }
        } else if (
          selectedOptionIds.has("opt_morning_minimal") &&
          run.matchResult.asset.key === "studio-mug-warm"
        ) {
          const coolAsset = getDemoAssetByKey("studio-mug");
          if (coolAsset) {
            run.matchResult = {
              ...run.matchResult,
              asset: coolAsset,
              categoryLabel: coolAsset.categoryLabel,
              reason: "clarified soft morning daylight preference",
            };
          }
        }

        if (selectedOptionIds.has("opt_generic_motion")) {
          const motionPlaceholder = getDemoAssetByKey("coastal-video");
          if (motionPlaceholder) {
            run.matchResult = {
              ...run.matchResult,
              asset: motionPlaceholder,
              matchTier: "generic_fallback",
              isGenericFallback: true,
              reason: `${run.matchResult.reason}; generic motion video placeholder fallback`,
            };
          }
        } else if (selectedOptionIds.has("opt_generic_still")) {
          const stillPlaceholder = getDemoAssetByKey("neutral-placeholder");
          if (stillPlaceholder) {
            run.matchResult = {
              ...run.matchResult,
              asset: stillPlaceholder,
              matchTier: "generic_fallback",
              isGenericFallback: true,
              reason: "No matching bundled Demo Sample was available. A neutral placeholder is shown instead.",
            };
          }
        }

        const updatedInputs = markPendingInputs(
          run.snapshot.pendingInputs,
          input.inputRequestId,
          "answered",
        );

        const immediateSnapshot: NormalizedAgentSnapshot = {
          ...run.snapshot,
          status: "in_progress",
          phase: "running",
          sequenceNumber: run.snapshot.sequenceNumber + 1,
          outputText: "Demo Mode: Drafting your creative plan from the selected preferences...",
          pendingInputs: updatedInputs,
          isDemo: true,
          stopped: false,
          terminal: false,
        };
        run.snapshot = immediateSnapshot;

        startProgression(run, async () => {
          await waitStep(run, stepDelayMs);
          if (run.cancelled) return;

          updateSnapshot(run, {
            status: "incomplete",
            phase: "waiting_for_input",
            outputText:
              "Demo Mode: Please review the simulated creative plan below. Approve to generate the Demo Sample or reject to revise.",
            planSummary: buildPlanSummary(run),
            pendingInputs: [buildApprovalRequest(run.approvalRequestId, run.responseId)],
            stopped: true,
            terminal: false,
          });
        });

        return immediateSnapshot;
      }

      // Approval decision
      if (targetReq.kind !== "approval") {
        throw new HttpError(400, "INVALID_ANSWER_KIND", "Expected clarification answers.");
      }

      if (input.answer.decision === "reject") {
        const convState = conversations.get(run.falConversationId);
        if (convState) {
          convState.needsPlanAfterReject = true;
        }
        const rejectedSnapshot: NormalizedAgentSnapshot = {
          ...run.snapshot,
          status: "incomplete",
          phase: "finished",
          sequenceNumber: run.snapshot.sequenceNumber + 1,
          outputText:
            "Demo Mode: Plan rejected. Describe your updated lighting, subject, or framing in a new prompt below to revise the creative direction in this session.",
          pendingInputs: markPendingInputs(
            run.snapshot.pendingInputs,
            input.inputRequestId,
            "rejected",
          ),
          isDemo: true,
          stopped: true,
          terminal: true,
        };
        run.snapshot = rejectedSnapshot;
        run.finishedAt = run.finishedAt ?? Date.now();
        pruneCaches(run.finishedAt);
        notifyListeners(run);
        return rejectedSnapshot;
      }

      // Approved: transition to queued and simulate generation progress -> completed sample
      const approvedSnapshot: NormalizedAgentSnapshot = {
        ...run.snapshot,
        status: "queued",
        phase: "queued",
        sequenceNumber: run.snapshot.sequenceNumber + 1,
        outputText: "Demo Mode: Plan approved. Starting simulated workflow progress...",
        pendingInputs: markPendingInputs(
          run.snapshot.pendingInputs,
          input.inputRequestId,
          "answered",
        ),
        isDemo: true,
        stopped: false,
        terminal: false,
      };
      run.snapshot = approvedSnapshot;

      startProgression(run, () => runGenerationSimulation(run));
      return approvedSnapshot;
    },

    async cancelResponse(responseId: string): Promise<NormalizedAgentSnapshot> {
      const run = runs.get(responseId);
      if (!run) {
        throw new HttpError(404, "RESPONSE_NOT_FOUND", "Demo response not found.");
      }
      run.cancelled = true;
      run.finishedAt = run.finishedAt ?? Date.now();
      clearRunTimer(run);

      const cancelledSnapshot: NormalizedAgentSnapshot = {
        ...run.snapshot,
        status: "cancelled",
        phase: "finished",
        sequenceNumber: run.snapshot.sequenceNumber + 1,
        outputText: run.snapshot.outputText
          ? `${run.snapshot.outputText}\n\nDemo Mode: Simulation cancelled.`
          : "Demo Mode: Simulation cancelled.",
        operations: run.snapshot.operations.map((op) =>
          op.status === "queued" || op.status === "in_progress"
            ? { ...op, status: "cancelled" }
            : op,
        ),
        activities: run.snapshot.activities.map((act) =>
          act.status === "running" ? { ...act, status: "completed" } : act,
        ),
        pendingInputs: markPendingInputs(run.snapshot.pendingInputs, "", "cancelled"),
        isDemo: true,
        stopped: true,
        terminal: true,
      };
      run.snapshot = cancelledSnapshot;
      pruneCaches(run.finishedAt);
      notifyListeners(run);
      return cancelledSnapshot;
    },

    async retrieveArtifact(artifactId: string): Promise<NormalizedArtifact> {
      const mapped = artifactAssetMap.get(artifactId);
      const asset = mapped ? getDemoAssetByKey(mapped.assetKey) : undefined;
      if (!asset || !mapped) {
        throw new HttpError(404, "ARTIFACT_NOT_FOUND", "Demo artifact not found.");
      }
      return {
        id: artifactId,
        kind: "media",
        mediaType: asset.mediaType,
        producedBy: formatProducedByLabel(asset, mapped.matchTier, mapped.categoryLabel),
        isDemoSample: true,
        ...(asset.isNeutralPlaceholder ? { isDemoPlaceholder: true } : {}),
        demoCategory: mapped.categoryLabel,
        files: [
          {
            role: "primary",
            url: `/api/demo/assets/${asset.key}`,
            mimeType: asset.mimeType,
            urlExpiresAt: null,
          },
        ],
      };
    },
  };
}

function promptIsShortFollowUp(prompt: string): boolean {
  const words = prompt.trim().split(/\s+/).filter(Boolean);
  return words.length < 5;
}

export const defaultDemoAgentService: DemoAgentService = createDemoAgentService();
