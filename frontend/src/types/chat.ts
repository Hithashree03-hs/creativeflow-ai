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

export type ExecutionMode = "live" | "demo";

export type CategoryFilter = "general" | "image" | "video";

export interface HealthStatus {
  status: string;
  service: string;
  falConfigured: boolean;
  demoAvailable?: boolean;
  nodeVersion: string;
  timestamp: string;
}

export interface AgentAuthStatus {
  authenticated: boolean;
  service?: string;
  error?: {
    code: string;
    message: string;
  };
}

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
}

export interface NormalizedArtifact {
  id: string;
  kind: "media" | "file" | "data" | "composition";
  mediaType?: "image" | "video" | "audio" | "3d";
  producedBy?: string;
  isDemoSample?: boolean;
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
  stopped: boolean;
  terminal: boolean;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  aspectRatio?: AspectRatioPreference;
  responseId?: string;
  snapshot?: NormalizedAgentSnapshot;
  clientError?: {
    code: string;
    message: string;
    retryPrompt?: string;
  };
  isStreaming?: boolean;
}

export interface ConversationSummary {
  id: string;
  mode?: ExecutionMode;
  falConversationId: string | null;
  title: string;
  categoryHint: CategoryFilter;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastMessagePreview: string | null;
  activeResponseId: string | null;
}

export interface ConversationDetail {
  id: string;
  mode?: ExecutionMode;
  falConversationId: string | null;
  title: string;
  categoryHint: CategoryFilter;
  createdAt: string;
  updatedAt: string;
  activeResponseId: string | null;
  messages: ChatMessage[];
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

export interface StudioSettings {
  defaultAspectRatio: "auto" | AspectRatioPreference;
  askWhenAmbiguous: boolean;
  reviewBeforeGenerating: boolean;
}
