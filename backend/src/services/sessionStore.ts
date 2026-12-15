import { randomUUID } from "node:crypto";
import type {
  ChatMessageRecord,
  ConversationCategoryHint,
  ConversationRecord,
  ConversationSummary,
  ExecutionMode,
  LiveProvider,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
  UploadedMediaRecord,
} from "../types/agent.js";

export interface CreateConversationInput {
  title?: string;
  categoryHint?: ConversationCategoryHint;
  mode?: ExecutionMode;
  provider?: LiveProvider;
  falConversationId?: string | null;
}

/**
 * Storage abstraction so Version 2 can swap in PostgreSQL or Redis
 * without changing route handlers or agent execution logic.
 */
export interface ConversationStore {
  list(): ConversationSummary[];
  get(id: string): ConversationRecord | undefined;
  create(input?: CreateConversationInput): ConversationRecord;
  setFalConversationId(id: string, falConversationId: string): ConversationRecord | undefined;
  updateTitle(id: string, title: string): ConversationRecord | undefined;
  updateCategoryHint(
    id: string,
    categoryHint: ConversationCategoryHint,
  ): ConversationRecord | undefined;
  appendMessage(id: string, message: ChatMessageRecord): ConversationRecord | undefined;
  upsertAssistantSnapshot(
    conversationId: string,
    assistantMessageId: string,
    snapshot: NormalizedAgentSnapshot,
  ): ConversationRecord | undefined;
  setActiveResponse(conversationId: string, responseId: string | null): void;
  findConversationByResponseId(responseId: string): ConversationRecord | undefined;
  getArtifact(conversationId: string, artifactId: string): NormalizedArtifact | undefined;
  upsertArtifact(conversationId: string, artifact: NormalizedArtifact): void;
  saveUpload(upload: UploadedMediaRecord): void;
  getUpload(conversationId: string, uploadId: string): UploadedMediaRecord | undefined;
  setUploadFalUrl(conversationId: string, uploadId: string, falStorageUrl: string): void;
  delete(id: string): boolean;
}

function summarizeConversation(record: ConversationRecord): ConversationSummary {
  const lastMessage = record.messages[record.messages.length - 1];
  const rawPreview = lastMessage
    ? lastMessage.role === "user"
      ? lastMessage.text
      : lastMessage.snapshot?.outputText || lastMessage.text
    : null;

  const trimmedPreview = rawPreview ? rawPreview.trim().slice(0, 120) : null;

  return {
    id: record.id,
    mode: record.mode,
    provider: record.provider,
    falConversationId: record.falConversationId,
    title: record.title,
    categoryHint: record.categoryHint,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    messageCount: record.messages.length,
    lastMessagePreview: trimmedPreview && trimmedPreview.length > 0 ? trimmedPreview : null,
    activeResponseId: record.activeResponseId,
  };
}

export class InMemoryConversationStore implements ConversationStore {
  private readonly conversations = new Map<string, ConversationRecord>();
  private readonly responseToConversation = new Map<string, string>();
  private readonly artifactsByConversation = new Map<string, Map<string, NormalizedArtifact>>();
  private readonly uploadsByConversation = new Map<string, Map<string, UploadedMediaRecord>>();

  list(): ConversationSummary[] {
    return Array.from(this.conversations.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(summarizeConversation);
  }

  get(id: string): ConversationRecord | undefined {
    return this.conversations.get(id);
  }

  create(input: CreateConversationInput = {}): ConversationRecord {
    const now = new Date().toISOString();
    const record: ConversationRecord = {
      id: randomUUID(),
      mode: input.mode ?? "live",
      provider: input.provider ?? "auto",
      falConversationId: input.falConversationId ?? null,
      title: input.title?.trim() || "New Creative Session",
      categoryHint: input.categoryHint ?? "general",
      createdAt: now,
      updatedAt: now,
      activeResponseId: null,
      messages: [],
    };
    this.conversations.set(record.id, record);
    this.artifactsByConversation.set(record.id, new Map());
    this.uploadsByConversation.set(record.id, new Map());
    return record;
  }

  setFalConversationId(id: string, falConversationId: string): ConversationRecord | undefined {
    const record = this.conversations.get(id);
    if (!record) return undefined;
    record.falConversationId = falConversationId;
    record.updatedAt = new Date().toISOString();
    return record;
  }

  updateTitle(id: string, title: string): ConversationRecord | undefined {
    const record = this.conversations.get(id);
    if (!record) return undefined;
    const clean = title.trim();
    if (clean.length > 0) {
      record.title = clean.slice(0, 80);
      record.updatedAt = new Date().toISOString();
    }
    return record;
  }

  updateCategoryHint(
    id: string,
    categoryHint: ConversationCategoryHint,
  ): ConversationRecord | undefined {
    const record = this.conversations.get(id);
    if (!record) return undefined;
    record.categoryHint = categoryHint;
    record.updatedAt = new Date().toISOString();
    return record;
  }

  appendMessage(id: string, message: ChatMessageRecord): ConversationRecord | undefined {
    const record = this.conversations.get(id);
    if (!record) return undefined;
    record.messages.push(message);
    if (message.responseId) {
      this.responseToConversation.set(message.responseId, id);
    }
    record.updatedAt = new Date().toISOString();
    return record;
  }

  upsertAssistantSnapshot(
    conversationId: string,
    assistantMessageId: string,
    snapshot: NormalizedAgentSnapshot,
  ): ConversationRecord | undefined {
    const record = this.conversations.get(conversationId);
    if (!record) return undefined;

    this.responseToConversation.set(snapshot.responseId, conversationId);
    if (!record.falConversationId && snapshot.falConversationId) {
      record.falConversationId = snapshot.falConversationId;
    }

    for (const artifact of snapshot.artifacts) {
      this.upsertArtifact(conversationId, artifact);
    }

    const existingIndex = record.messages.findIndex(
      (msg) =>
        msg.id === assistantMessageId ||
        (msg.role === "assistant" && msg.responseId === snapshot.responseId),
    );

    if (existingIndex >= 0) {
      const existing = record.messages[existingIndex];
      record.messages[existingIndex] = {
        ...existing,
        responseId: snapshot.responseId,
        text: snapshot.outputText,
        snapshot,
      };
    } else {
      record.messages.push({
        id: assistantMessageId,
        role: "assistant",
        text: snapshot.outputText,
        createdAt: new Date().toISOString(),
        responseId: snapshot.responseId,
        snapshot,
      });
    }

    record.activeResponseId = snapshot.terminal ? null : snapshot.responseId;
    record.updatedAt = new Date().toISOString();
    return record;
  }

  setActiveResponse(conversationId: string, responseId: string | null): void {
    const record = this.conversations.get(conversationId);
    if (!record) return;
    record.activeResponseId = responseId;
    if (responseId) {
      this.responseToConversation.set(responseId, conversationId);
    }
    record.updatedAt = new Date().toISOString();
  }

  findConversationByResponseId(responseId: string): ConversationRecord | undefined {
    const conversationId = this.responseToConversation.get(responseId);
    if (!conversationId) return undefined;
    return this.conversations.get(conversationId);
  }

  getArtifact(conversationId: string, artifactId: string): NormalizedArtifact | undefined {
    return this.artifactsByConversation.get(conversationId)?.get(artifactId);
  }

  upsertArtifact(conversationId: string, artifact: NormalizedArtifact): void {
    let artifacts = this.artifactsByConversation.get(conversationId);
    if (!artifacts) {
      artifacts = new Map();
      this.artifactsByConversation.set(conversationId, artifacts);
    }
    artifacts.set(artifact.id, artifact);
  }

  saveUpload(upload: UploadedMediaRecord): void {
    let uploads = this.uploadsByConversation.get(upload.conversationId);
    if (!uploads) {
      uploads = new Map();
      this.uploadsByConversation.set(upload.conversationId, uploads);
    }
    uploads.set(upload.id, upload);
    if (uploads.size > 20) {
      const oldestKey = uploads.keys().next().value;
      if (oldestKey) {
        uploads.delete(oldestKey);
      }
    }
  }

  getUpload(conversationId: string, uploadId: string): UploadedMediaRecord | undefined {
    return this.uploadsByConversation.get(conversationId)?.get(uploadId);
  }

  setUploadFalUrl(conversationId: string, uploadId: string, falStorageUrl: string): void {
    const upload = this.uploadsByConversation.get(conversationId)?.get(uploadId);
    if (upload) {
      upload.falStorageUrl = falStorageUrl;
    }
  }

  delete(id: string): boolean {
    const record = this.conversations.get(id);
    if (!record) return false;
    for (const message of record.messages) {
      if (message.responseId) {
        this.responseToConversation.delete(message.responseId);
      }
    }
    if (record.activeResponseId) {
      this.responseToConversation.delete(record.activeResponseId);
    }
    this.artifactsByConversation.delete(id);
    this.uploadsByConversation.delete(id);
    return this.conversations.delete(id);
  }
}

export const defaultConversationStore: ConversationStore = new InMemoryConversationStore();
