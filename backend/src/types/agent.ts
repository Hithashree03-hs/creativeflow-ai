export type ExecutionMode = "live" | "demo";

export type LiveProvider = "auto" | "cloudflare" | "fal";

export type ActiveServiceProvider = "cloudflare" | "fal" | "demo";

export type NormalizedStatus =
  | "queued"
  | "in_progress"
  | "completed"
  | "incomplete"
  | "failed"
  | "cancelled";

export type NormalizedPhase =
  | "queued"
  | "running"
  | "waiting_for_input"
  | "cancelling"
  | "finished";

export type AspectRatioPreference =
  | "1:1"
  | "16:9"
  | "9:16"
  | "4:3"
  | "3:4"
  | "3:2"
  | "2:3"
  | "21:9";

export interface NormalizedOperation {
  id: string;
  kind: string;
  name: string;
  status: "queued" | "in_progress" | "completed" | "failed" | "cancelled";
  artifactIds: string[];
  error: { code: string; message: string } | null;
  progress?: {
    completed: number;
    total?: number;
    message?: string;
  };
}

export interface NormalizedActivity {
  id: string;
  kind: "tool" | "reasoning";
  label: string;
  status: "running" | "completed";
  durationMs?: number;
  content?: string;
}

export interface NormalizedArtifactFile {
  role: string;
  url: string;
  mimeType: string;
  urlExpiresAt: string | null;
  downloadUrl?: string;
}

export interface NormalizedArtifact {
  id: string;
  kind: "media" | "file" | "data" | "composition";
  mediaType?: "image" | "video" | "audio" | "3d";
  producedBy?: string;
  isDemoSample?: boolean;
  isDemoPlaceholder?: boolean;
  demoCategory?: string;
  files: NormalizedArtifactFile[];
}

export interface NormalizedQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface NormalizedQuestion {
  id: string;
  text: string;
  multiple: boolean;
  allowText: boolean;
  options: NormalizedQuestionOption[];
}

export type NormalizedInputRequest =
  | {
      id: string;
      kind: "clarification";
      status: "pending" | "answered" | "rejected" | "expired" | "cancelled";
      prompt: string;
      expiresAt?: string;
      questions: NormalizedQuestion[];
    }
  | {
      id: string;
      kind: "approval";
      status: "pending" | "answered" | "rejected" | "expired" | "cancelled";
      prompt: string;
      expiresAt?: string;
      target: {
        itemId: string;
        revision: number;
      };
      acceptedAnswers: Array<"approve" | "reject">;
    };

export interface NormalizedAgentSnapshot {
  responseId: string;
  conversationId: string;
  falConversationId: string;
  status: NormalizedStatus;
  phase: NormalizedPhase;
  sequenceNumber: number;
  outputText: string;
  planSummary: string | null;
  operations: NormalizedOperation[];
  activities: NormalizedActivity[];
  artifacts: NormalizedArtifact[];
  finalArtifactIds: string[];
  pendingInputs: NormalizedInputRequest[];
  pendingSubmission?: {
    inputRequestId: string;
    action: "retry_input";
    error: { code: string; message: string };
  };
  error: { code: string; message: string } | null;
  isDemo?: boolean;
  provider?: ActiveServiceProvider;
  stopped: boolean;
  terminal: boolean;
}

export type ConversationCategoryHint = "image" | "video" | "general";

export interface MessageAttachment {
  id: string;
  kind: "upload" | "artifact";
  mediaType: "image" | "video";
  mimeType: string;
  label: string;
  previewUrl: string;
  fileIndex?: number;
}

export interface UploadedMediaRecord {
  id: string;
  conversationId: string;
  userId: string;
  mediaType: "image" | "video";
  mimeType: string;
  filename: string;
  sizeBytes: number;
  buffer: Buffer;
  previewUrl: string;
  falStorageUrl?: string;
  createdAt: string;
}

export interface StoredGeneratedAsset {
  conversationId: string;
  artifactId: string;
  fileIndex: number;
  userId: string;
  mimeType: string;
  sizeBytes: number;
  buffer: Buffer;
  createdAt: string;
}

export interface StoredArtifactRecord {
  artifact: NormalizedArtifact;
  demoAssetKey?: string;
}

export interface EvaluatorUser {
  id: string;
  username: string;
  displayName: string;
  role: "evaluator" | "admin";
  dailyLiveLimit: number;
  isActive: boolean;
}

export interface AuthUserRecord extends EvaluatorUser {
  passwordHash: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export interface ResolvedTurnAttachment {
  kind: "upload" | "artifact";
  mediaType: "image" | "video";
  mimeType: string;
  label: string;
  artifactId?: string;
  fileIndex?: number;
  fileUrl?: string;
  urlExpiresAt?: string | null;
  uploadId?: string;
  buffer?: Buffer;
  falStorageUrl?: string;
  onFalStorageUrl?: (url: string) => void;
}

export interface ChatMessageRecord {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  aspectRatio?: AspectRatioPreference;
  attachments?: MessageAttachment[];
  responseId?: string;
  snapshot?: NormalizedAgentSnapshot;
}

export interface ConversationRecord {
  id: string;
  userId: string;
  mode: ExecutionMode;
  provider?: LiveProvider;
  falConversationId: string | null;
  title: string;
  categoryHint: ConversationCategoryHint;
  createdAt: string;
  updatedAt: string;
  activeResponseId: string | null;
  messages: ChatMessageRecord[];
}

export interface ConversationSummary {
  id: string;
  mode: ExecutionMode;
  provider?: LiveProvider;
  falConversationId: string | null;
  title: string;
  categoryHint: ConversationCategoryHint;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastMessagePreview: string | null;
  activeResponseId: string | null;
}

export type DirectEditSubmissionState =
  | "pending"
  | "submitting"
  | "submitted"
  | "completed"
  | "failed"
  | "cancelled"
  | "submission_uncertain";

export interface PendingDirectEditMetadata {
  responseId: string;
  conversationId: string;
  falConversationId: string;
  editModel: string;
  prompt: string;
  aspectRatio?: AspectRatioPreference;
  imageUrls: string[];
  approvalRequestId: string;
  submissionState?: DirectEditSubmissionState;
  claimedAt?: string;
  submittedAt?: string;
  updatedAt?: string;
  falRequestId?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
}

export interface StoredPendingDirectEdit {
  metadata: PendingDirectEditMetadata;
  assistantMessageId: string;
  snapshot: NormalizedAgentSnapshot;
}

export interface StoredDirectEditRecord extends StoredPendingDirectEdit {
  isTerminal: boolean;
}

export type AnswerSubmissionInput =
  | {
      kind: "answers";
      answers: Array<{
        questionId: string;
        selectedOptionIds: string[];
        text?: string;
      }>;
    }
  | {
      kind: "approval";
      decision: "approve" | "reject";
    };
