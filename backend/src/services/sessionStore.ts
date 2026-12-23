import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { EvaluatorAccountConfig } from "../config/env.js";
import type {
  AuthSessionRecord,
  AuthUserRecord,
  ChatMessageRecord,
  ConversationCategoryHint,
  ConversationRecord,
  ConversationSummary,
  DirectEditSubmissionState,
  EvaluatorUser,
  ExecutionMode,
  LiveProvider,
  NormalizedAgentSnapshot,
  NormalizedArtifact,
  PendingDirectEditMetadata,
  StoredArtifactRecord,
  StoredDirectEditRecord,
  StoredGeneratedAsset,
  StoredPendingDirectEdit,
  UploadedMediaRecord,
} from "../types/agent.js";

export interface CreateConversationInput {
  title?: string;
  categoryHint?: ConversationCategoryHint;
  mode?: ExecutionMode;
  provider?: LiveProvider;
  falConversationId?: string | null;
}

export interface UsageLedgerInput {
  userId: string;
  conversationId: string;
  responseId: string;
  provider: "fal" | "cloudflare";
  modelId: string;
}

export type ResourceAccessResult<T> =
  | { status: "ok"; record: T }
  | { status: "forbidden" }
  | { status: "not_found" };

export interface SyncEvaluatorsOptions {
  disableMissing?: boolean;
}

export interface AuthStore {
  syncEvaluatorAccounts(
    accounts: readonly EvaluatorAccountConfig[],
    bcryptRounds?: number,
    options?: SyncEvaluatorsOptions,
  ): Promise<void>;
  findUserByUsername(username: string): Promise<AuthUserRecord | undefined>;
  findUserById(userId: string): Promise<AuthUserRecord | undefined>;
  countActiveUsers(): Promise<number>;
  createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: string;
  }): Promise<AuthSessionRecord>;
  findValidSessionByTokenHash(
    tokenHash: string,
  ): Promise<{ session: AuthSessionRecord; user: EvaluatorUser } | undefined>;
  revokeSessionByTokenHash(tokenHash: string): Promise<boolean>;
  revokeAllUserSessions(userId: string): Promise<void>;
  cleanupExpiredSessions?(batchLimit?: number): Promise<number>;
}

export interface ReserveLiveGenerationInput {
  userId: string;
  conversationId: string;
  provider: "fal" | "cloudflare";
  modelId: string;
  dailyLiveLimit: number;
  maxConcurrentLiveRuns: number;
  staleBeforeIso: string;
  reservationStaleBeforeIso: string;
}

export type ReserveLiveGenerationResult =
  | { ok: true; reservationId: string; usedToday: number }
  | { ok: false; reason: "CONCURRENT_GENERATION_LIMIT" | "DAILY_QUOTA_EXCEEDED" };

export interface ActiveLiveRunSummary {
  conversationId: string;
  responseId: string;
  provider: "fal" | "cloudflare" | "demo";
  status: string;
  phase: string | null;
  updatedAt: string;
}

export interface CountActiveLiveRunsOptions {
  excludeResponseId?: string;
  staleBeforeIso?: string;
  reservationStaleBeforeIso?: string;
}

export type SaveUploadResult =
  | { ok: true }
  | { ok: false; reason: "CONVERSATION_NOT_FOUND" | "STORAGE_QUOTA_EXCEEDED" };

export interface ClaimDirectEditApprovalInput {
  responseId: string;
  conversationId: string;
  userId: string;
  inputRequestId: string;
}

export type ClaimDirectEditApprovalResult =
  | {
      ok: true;
      assistantMessageId: string;
      metadata: PendingDirectEditMetadata;
      snapshot: NormalizedAgentSnapshot;
    }
  | {
      ok: false;
      reason: "not_found" | "submission_uncertain" | "already_claimed" | "not_pending";
      currentState?: DirectEditSubmissionState;
    };

export interface UpdateDirectEditStateInput {
  responseId: string;
  conversationId: string;
  userId: string;
  nextState: DirectEditSubmissionState;
  expectedStates?: readonly DirectEditSubmissionState[];
  falRequestId?: string;
  errorCode?: string;
  errorMessage?: string;
  snapshot?: NormalizedAgentSnapshot;
  metadata?: PendingDirectEditMetadata;
}

export function getEffectiveDirectEditState(
  metadata: PendingDirectEditMetadata | undefined,
): DirectEditSubmissionState {
  return metadata?.submissionState ?? "pending";
}

function getDirectEditStateRank(state: DirectEditSubmissionState): number {
  switch (state) {
    case "pending":
      return 0;
    case "submitting":
      return 1;
    case "submitted":
    case "submission_uncertain":
      return 2;
    case "completed":
    case "failed":
    case "cancelled":
      return 3;
  }
}

export function getValidFalRequestId(
  value: string | undefined | null,
): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().length > 0 ? value : undefined;
}

export function canApplyDirectEditMetadata(
  existing: PendingDirectEditMetadata | undefined,
  incoming: PendingDirectEditMetadata,
): boolean {
  if (!existing) return true;
  const existingState = getEffectiveDirectEditState(existing);
  const incomingState = getEffectiveDirectEditState(incoming);
  const existingRank = getDirectEditStateRank(existingState);
  const incomingRank = getDirectEditStateRank(incomingState);
  if (incomingRank < existingRank) {
    return false;
  }
  if (existingRank >= 3 && incomingState !== existingState) {
    return false;
  }
  if (existingState === "submitted" && incomingState === "submission_uncertain") {
    return false;
  }
  return true;
}

export function mergeDirectEditMetadata(
  existing: PendingDirectEditMetadata | undefined,
  incoming: PendingDirectEditMetadata,
): PendingDirectEditMetadata {
  if (!existing) {
    return incoming;
  }
  if (!canApplyDirectEditMetadata(existing, incoming)) {
    return existing;
  }
  const existingReqId = getValidFalRequestId(existing.falRequestId);
  const incomingReqId = getValidFalRequestId(incoming.falRequestId);
  if (!incomingReqId && existingReqId) {
    return {
      ...incoming,
      falRequestId: existingReqId,
    };
  }
  return incoming;
}

/**
 * Storage abstraction backed by Neon PostgreSQL in production and
 * deterministic in-memory storage in isolated offline unit tests.
 * Every conversation, response, upload, artifact, and quota query is scoped by userId.
 */
export interface ConversationStore {
  list(userId: string): Promise<ConversationSummary[]>;
  get(id: string, userId: string): Promise<ConversationRecord | undefined>;
  getAccess(id: string, userId: string): Promise<ResourceAccessResult<ConversationRecord>>;
  create(userId: string, input?: CreateConversationInput): Promise<ConversationRecord>;
  setFalConversationId(
    id: string,
    userId: string,
    falConversationId: string,
  ): Promise<ConversationRecord | undefined>;
  updateTitle(id: string, userId: string, title: string): Promise<ConversationRecord | undefined>;
  updateCategoryHint(
    id: string,
    userId: string,
    categoryHint: ConversationCategoryHint,
  ): Promise<ConversationRecord | undefined>;
  appendMessage(
    id: string,
    userId: string,
    message: ChatMessageRecord,
  ): Promise<ConversationRecord | undefined>;
  upsertAssistantSnapshot(
    conversationId: string,
    userId: string,
    assistantMessageId: string,
    snapshot: NormalizedAgentSnapshot,
    extras?: {
      demoAssetKeys?: Record<string, string>;
      modelId?: string;
      pendingDirectEdit?: PendingDirectEditMetadata | null;
    },
  ): Promise<ConversationRecord | undefined>;
  getPendingDirectEdit(
    responseId: string,
    userId: string,
  ): Promise<StoredPendingDirectEdit | undefined>;
  getDirectEditRecord(
    responseId: string,
    userId: string,
  ): Promise<StoredDirectEditRecord | undefined>;
  claimPendingDirectEditApproval(
    input: ClaimDirectEditApprovalInput,
  ): Promise<ClaimDirectEditApprovalResult>;
  updateDirectEditSubmissionState(
    input: UpdateDirectEditStateInput,
  ): Promise<boolean>;
  setActiveResponse(conversationId: string, userId: string, responseId: string | null): Promise<void>;
  findConversationByResponseId(
    responseId: string,
    userId: string,
  ): Promise<ResourceAccessResult<ConversationRecord>>;
  getResponseSnapshot(
    responseId: string,
    userId: string,
  ): Promise<{ assistantMessageId: string; snapshot: NormalizedAgentSnapshot } | undefined>;
  getArtifact(
    conversationId: string,
    userId: string,
    artifactId: string,
  ): Promise<StoredArtifactRecord | undefined>;
  upsertArtifact(
    conversationId: string,
    userId: string,
    artifact: NormalizedArtifact,
    demoAssetKey?: string,
  ): Promise<void>;
  saveUpload(upload: UploadedMediaRecord): Promise<void>;
  saveUploadWithQuota(
    upload: UploadedMediaRecord,
    maxUserUploadStorageBytes: number,
  ): Promise<SaveUploadResult>;
  getUpload(
    conversationId: string,
    userId: string,
    uploadId: string,
  ): Promise<UploadedMediaRecord | undefined>;
  getUserUploadTotalBytes(userId: string): Promise<number>;
  setUploadFalUrl(
    conversationId: string,
    userId: string,
    uploadId: string,
    falStorageUrl: string,
  ): Promise<void>;
  saveGeneratedAsset(asset: StoredGeneratedAsset): Promise<void>;
  getGeneratedAsset(
    conversationId: string,
    userId: string,
    artifactId: string,
    fileIndex?: number,
  ): Promise<StoredGeneratedAsset | undefined>;
  listActiveLiveRuns(userId: string): Promise<ActiveLiveRunSummary[]>;
  countActiveLiveRuns(userId: string, options?: CountActiveLiveRunsOptions): Promise<number>;
  countDailyLiveGenerations(userId: string): Promise<number>;
  reserveLiveGenerationSlot(input: ReserveLiveGenerationInput): Promise<ReserveLiveGenerationResult>;
  commitLiveGenerationReservation(
    reservationId: string,
    userId: string,
    responseId: string,
  ): Promise<void>;
  releaseLiveGenerationReservation(reservationId: string, userId: string): Promise<void>;
  recordLiveGenerationUsage(entry: UsageLedgerInput): Promise<void>;
  delete(id: string, userId: string): Promise<"deleted" | "forbidden" | "not_found">;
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

function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}

export class InMemoryAuthStore implements AuthStore {
  private readonly usersById = new Map<string, AuthUserRecord>();
  private readonly userIdByUsername = new Map<string, string>();
  private readonly sessionsByTokenHash = new Map<string, AuthSessionRecord>();

  async syncEvaluatorAccounts(
    accounts: readonly EvaluatorAccountConfig[],
    bcryptRounds = 12,
    options: SyncEvaluatorsOptions = { disableMissing: true },
  ): Promise<void> {
    if (accounts.length === 0) {
      return;
    }

    const now = new Date().toISOString();
    const configuredUsernames = new Set<string>();
    const seenIds = new Set<string>();
    const disableMissing = options.disableMissing ?? true;

    for (const account of accounts) {
      if (seenIds.has(account.id)) {
        const err = new Error(`Duplicate evaluator user ID "${account.id}" in account configuration.`) as Error & {
          statusCode?: number;
          code?: string;
        };
        err.statusCode = 409;
        err.code = "EVALUATOR_ID_CONFLICT";
        throw err;
      }
      seenIds.add(account.id);
      configuredUsernames.add(account.username.trim().toLowerCase());
    }

    for (const account of accounts) {
      const normalizedUsername = account.username.trim().toLowerCase();
      const existingIdByUsername = this.userIdByUsername.get(normalizedUsername);
      const existingByUsername = existingIdByUsername
        ? this.usersById.get(existingIdByUsername)
        : undefined;
      const existingById = this.usersById.get(account.id);

      if (existingByUsername && existingById && existingByUsername.id !== existingById.id) {
        const err = new Error(`Evaluator account "${normalizedUsername}" conflicts with an existing user ID.`) as Error & {
          statusCode?: number;
          code?: string;
        };
        err.statusCode = 409;
        err.code = "EVALUATOR_ID_CONFLICT";
        throw err;
      }
      if (!existingByUsername && existingById && configuredUsernames.has(existingById.username)) {
        const err = new Error(`Evaluator account "${normalizedUsername}" reuses user ID "${account.id}" owned by "${existingById.username}".`) as Error & {
          statusCode?: number;
          code?: string;
        };
        err.statusCode = 409;
        err.code = "EVALUATOR_ID_CONFLICT";
        throw err;
      }

      const existing = existingByUsername ?? existingById;
      const userId = existing?.id ?? account.id;

      let passwordHash = account.passwordHash;
      let passwordChanged = false;
      if (passwordHash) {
        passwordChanged = Boolean(existing && existing.passwordHash !== passwordHash);
      } else if (account.password) {
        if (existing?.passwordHash && (await bcrypt.compare(account.password, existing.passwordHash))) {
          passwordHash = existing.passwordHash;
          passwordChanged = false;
        } else {
          passwordHash = await bcrypt.hash(account.password, bcryptRounds);
          passwordChanged = Boolean(existing);
        }
      }

      if (!passwordHash) {
        continue;
      }

      if (existing && existing.username !== normalizedUsername) {
        this.userIdByUsername.delete(existing.username);
      }

      const becameDisabled = Boolean(existing && existing.isActive && !account.isActive);
      const nextRecord: AuthUserRecord = {
        id: userId,
        username: normalizedUsername,
        displayName: account.displayName.trim() || normalizedUsername,
        passwordHash,
        role: account.role,
        dailyLiveLimit: account.dailyLiveLimit,
        isActive: account.isActive,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      this.usersById.set(userId, nextRecord);
      this.userIdByUsername.set(normalizedUsername, userId);

      if (passwordChanged || becameDisabled || !account.isActive) {
        await this.revokeAllUserSessions(userId);
      }
    }

    if (disableMissing) {
      for (const user of this.usersById.values()) {
        if (!configuredUsernames.has(user.username)) {
          if (user.isActive) {
            user.isActive = false;
            user.updatedAt = now;
          }
          await this.revokeAllUserSessions(user.id);
        }
      }
    }
  }

  async findUserByUsername(username: string): Promise<AuthUserRecord | undefined> {
    const id = this.userIdByUsername.get(username.trim().toLowerCase());
    if (!id) return undefined;
    const user = this.usersById.get(id);
    return user ? { ...user } : undefined;
  }

  async findUserById(userId: string): Promise<AuthUserRecord | undefined> {
    const user = this.usersById.get(userId);
    return user ? { ...user } : undefined;
  }

  async countActiveUsers(): Promise<number> {
    let count = 0;
    for (const user of this.usersById.values()) {
      if (user.isActive) count += 1;
    }
    return count;
  }

  async createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: string;
  }): Promise<AuthSessionRecord> {
    const now = new Date().toISOString();
    const record: AuthSessionRecord = {
      id: randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt: now,
      lastSeenAt: now,
    };
    this.sessionsByTokenHash.set(input.tokenHash, record);
    if (this.sessionsByTokenHash.size > 100) {
      await this.cleanupExpiredSessions(500);
    }
    return { ...record };
  }

  async findValidSessionByTokenHash(
    tokenHash: string,
  ): Promise<{ session: AuthSessionRecord; user: EvaluatorUser } | undefined> {
    const session = this.sessionsByTokenHash.get(tokenHash);
    if (!session || session.revokedAt) {
      return undefined;
    }
    if (Date.parse(session.expiresAt) <= Date.now()) {
      return undefined;
    }
    const user = this.usersById.get(session.userId);
    if (!user || !user.isActive) {
      return undefined;
    }
    session.lastSeenAt = new Date().toISOString();
    return {
      session: { ...session },
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        dailyLiveLimit: user.dailyLiveLimit,
        isActive: user.isActive,
      },
    };
  }

  async revokeSessionByTokenHash(tokenHash: string): Promise<boolean> {
    const session = this.sessionsByTokenHash.get(tokenHash);
    if (!session || session.revokedAt) return false;
    session.revokedAt = new Date().toISOString();
    return true;
  }

  async revokeAllUserSessions(userId: string): Promise<void> {
    const now = new Date().toISOString();
    for (const session of this.sessionsByTokenHash.values()) {
      if (session.userId === userId && !session.revokedAt) {
        session.revokedAt = now;
      }
    }
  }

  async cleanupExpiredSessions(batchLimit = 500): Promise<number> {
    const safeLimit = Math.max(1, Math.min(5000, Math.trunc(batchLimit)));
    const nowMs = Date.now();
    const revokedCutoffMs = nowMs - 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const [tokenHash, session] of this.sessionsByTokenHash.entries()) {
      if (removed >= safeLimit) break;
      const expired = Date.parse(session.expiresAt) < nowMs;
      const revokedOld =
        session.revokedAt !== null && Date.parse(session.revokedAt) < revokedCutoffMs;
      if (expired || revokedOld) {
        this.sessionsByTokenHash.delete(tokenHash);
        removed += 1;
      }
    }
    return removed;
  }
}

export class InMemoryConversationStore implements ConversationStore {
  private readonly conversations = new Map<string, ConversationRecord>();
  private readonly responseToConversation = new Map<string, string>();
  private readonly responseRuns = new Map<
    string,
    {
      conversationId: string;
      userId: string;
      assistantMessageId: string;
      provider: "fal" | "cloudflare" | "demo";
      snapshot: NormalizedAgentSnapshot;
      updatedAt: string;
      pendingDirectEdit?: PendingDirectEditMetadata;
    }
  >();
  private readonly artifactsByConversation = new Map<string, Map<string, StoredArtifactRecord>>();
  private readonly uploadsByConversation = new Map<string, Map<string, UploadedMediaRecord>>();
  private readonly generatedAssets = new Map<string, StoredGeneratedAsset>();
  private readonly usageLedger: Array<
    UsageLedgerInput & {
      id: string;
      createdAt: string;
      status: "reserved" | "committed" | "released";
    }
  > = [];

  async list(userId: string): Promise<ConversationSummary[]> {
    return Array.from(this.conversations.values())
      .filter((record) => record.userId === userId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(summarizeConversation);
  }

  async get(id: string, userId: string): Promise<ConversationRecord | undefined> {
    const record = this.conversations.get(id);
    if (!record || record.userId !== userId) {
      return undefined;
    }
    return cloneRecord(record);
  }

  async getAccess(id: string, userId: string): Promise<ResourceAccessResult<ConversationRecord>> {
    const record = this.conversations.get(id);
    if (!record) return { status: "not_found" };
    if (record.userId !== userId) return { status: "forbidden" };
    return { status: "ok", record: cloneRecord(record) };
  }

  async create(userId: string, input: CreateConversationInput = {}): Promise<ConversationRecord> {
    const now = new Date().toISOString();
    const record: ConversationRecord = {
      id: randomUUID(),
      userId,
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
    return cloneRecord(record);
  }

  async setFalConversationId(
    id: string,
    userId: string,
    falConversationId: string,
  ): Promise<ConversationRecord | undefined> {
    const record = this.conversations.get(id);
    if (!record || record.userId !== userId) return undefined;
    record.falConversationId = falConversationId;
    record.updatedAt = new Date().toISOString();
    return cloneRecord(record);
  }

  async updateTitle(
    id: string,
    userId: string,
    title: string,
  ): Promise<ConversationRecord | undefined> {
    const record = this.conversations.get(id);
    if (!record || record.userId !== userId) return undefined;
    const clean = title.trim();
    if (clean.length > 0) {
      record.title = clean.slice(0, 80);
      record.updatedAt = new Date().toISOString();
    }
    return cloneRecord(record);
  }

  async updateCategoryHint(
    id: string,
    userId: string,
    categoryHint: ConversationCategoryHint,
  ): Promise<ConversationRecord | undefined> {
    const record = this.conversations.get(id);
    if (!record || record.userId !== userId) return undefined;
    record.categoryHint = categoryHint;
    record.updatedAt = new Date().toISOString();
    return cloneRecord(record);
  }

  async appendMessage(
    id: string,
    userId: string,
    message: ChatMessageRecord,
  ): Promise<ConversationRecord | undefined> {
    const record = this.conversations.get(id);
    if (!record || record.userId !== userId) return undefined;
    record.messages.push(cloneRecord(message));
    if (message.responseId) {
      this.responseToConversation.set(message.responseId, id);
    }
    record.updatedAt = new Date().toISOString();
    return cloneRecord(record);
  }

  async upsertAssistantSnapshot(
    conversationId: string,
    userId: string,
    assistantMessageId: string,
    snapshot: NormalizedAgentSnapshot,
    extras?: {
      demoAssetKeys?: Record<string, string>;
      modelId?: string;
      pendingDirectEdit?: PendingDirectEditMetadata | null;
    },
  ): Promise<ConversationRecord | undefined> {
    const record = this.conversations.get(conversationId);
    if (!record || record.userId !== userId) return undefined;

    const existingRun = this.responseRuns.get(snapshot.responseId);
    if (existingRun) {
      if (existingRun.conversationId !== conversationId || existingRun.userId !== userId) {
        return cloneRecord(record);
      }
      if (existingRun.snapshot.terminal && !snapshot.terminal) {
        return cloneRecord(record);
      }
      if (
        extras?.pendingDirectEdit !== null &&
        extras?.pendingDirectEdit !== undefined &&
        !canApplyDirectEditMetadata(existingRun.pendingDirectEdit, extras.pendingDirectEdit)
      ) {
        return cloneRecord(record);
      }
    }

    this.responseToConversation.set(snapshot.responseId, conversationId);
    const runProvider: "fal" | "cloudflare" | "demo" = snapshot.isDemo
      ? "demo"
      : snapshot.provider === "cloudflare"
        ? "cloudflare"
        : "fal";
    let nextPendingDirectEdit: PendingDirectEditMetadata | undefined;
    if (
      extras?.pendingDirectEdit === null ||
      (snapshot.terminal && extras?.pendingDirectEdit === undefined)
    ) {
      nextPendingDirectEdit =
        existingRun?.pendingDirectEdit &&
        getEffectiveDirectEditState(existingRun.pendingDirectEdit) !== "pending"
          ? existingRun.pendingDirectEdit
          : undefined;
    } else if (extras?.pendingDirectEdit !== undefined) {
      nextPendingDirectEdit = mergeDirectEditMetadata(
        existingRun?.pendingDirectEdit,
        extras.pendingDirectEdit,
      );
    } else {
      nextPendingDirectEdit = existingRun?.pendingDirectEdit;
    }
    this.responseRuns.set(snapshot.responseId, {
      conversationId,
      userId,
      assistantMessageId,
      provider: runProvider,
      snapshot: cloneRecord(snapshot),
      updatedAt: new Date().toISOString(),
      ...(nextPendingDirectEdit ? { pendingDirectEdit: cloneRecord(nextPendingDirectEdit) } : {}),
    });

    if (!record.falConversationId && snapshot.falConversationId) {
      record.falConversationId = snapshot.falConversationId;
    }

    for (const artifact of snapshot.artifacts) {
      await this.upsertArtifact(
        conversationId,
        userId,
        artifact,
        extras?.demoAssetKeys?.[artifact.id],
      );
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
        snapshot: cloneRecord(snapshot),
      };
    } else {
      record.messages.push({
        id: assistantMessageId,
        role: "assistant",
        text: snapshot.outputText,
        createdAt: new Date().toISOString(),
        responseId: snapshot.responseId,
        snapshot: cloneRecord(snapshot),
      });
    }

    record.activeResponseId = snapshot.terminal ? null : snapshot.responseId;
    record.updatedAt = new Date().toISOString();
    return cloneRecord(record);
  }

  async setActiveResponse(
    conversationId: string,
    userId: string,
    responseId: string | null,
  ): Promise<void> {
    const record = this.conversations.get(conversationId);
    if (!record || record.userId !== userId) return;
    record.activeResponseId = responseId;
    if (responseId) {
      this.responseToConversation.set(responseId, conversationId);
    }
    record.updatedAt = new Date().toISOString();
  }

  async findConversationByResponseId(
    responseId: string,
    userId: string,
  ): Promise<ResourceAccessResult<ConversationRecord>> {
    const conversationId = this.responseToConversation.get(responseId);
    if (!conversationId) return { status: "not_found" };
    const record = this.conversations.get(conversationId);
    if (!record) return { status: "not_found" };
    if (record.userId !== userId) return { status: "forbidden" };
    return { status: "ok", record: cloneRecord(record) };
  }

  async getResponseSnapshot(
    responseId: string,
    userId: string,
  ): Promise<{ assistantMessageId: string; snapshot: NormalizedAgentSnapshot } | undefined> {
    const run = this.responseRuns.get(responseId);
    if (!run || run.userId !== userId) return undefined;
    return {
      assistantMessageId: run.assistantMessageId,
      snapshot: cloneRecord(run.snapshot),
    };
  }

  async getPendingDirectEdit(
    responseId: string,
    userId: string,
  ): Promise<StoredPendingDirectEdit | undefined> {
    const run = this.responseRuns.get(responseId);
    if (!run || run.userId !== userId || run.snapshot.terminal || !run.pendingDirectEdit) {
      return undefined;
    }
    if (getEffectiveDirectEditState(run.pendingDirectEdit) !== "pending") {
      return undefined;
    }
    return {
      metadata: cloneRecord(run.pendingDirectEdit),
      assistantMessageId: run.assistantMessageId,
      snapshot: cloneRecord(run.snapshot),
    };
  }

  async getDirectEditRecord(
    responseId: string,
    userId: string,
  ): Promise<StoredDirectEditRecord | undefined> {
    const run = this.responseRuns.get(responseId);
    if (!run || run.userId !== userId || !run.pendingDirectEdit) {
      return undefined;
    }
    return {
      metadata: cloneRecord(run.pendingDirectEdit),
      assistantMessageId: run.assistantMessageId,
      snapshot: cloneRecord(run.snapshot),
      isTerminal: run.snapshot.terminal,
    };
  }

  async claimPendingDirectEditApproval(
    input: ClaimDirectEditApprovalInput,
  ): Promise<ClaimDirectEditApprovalResult> {
    const run = this.responseRuns.get(input.responseId);
    if (
      !run ||
      run.userId !== input.userId ||
      run.conversationId !== input.conversationId ||
      !run.pendingDirectEdit
    ) {
      return { ok: false, reason: "not_found" };
    }
    const currentState = getEffectiveDirectEditState(run.pendingDirectEdit);
    if (currentState === "submitting" || currentState === "submission_uncertain") {
      return { ok: false, reason: "submission_uncertain", currentState };
    }
    if (currentState === "submitted") {
      return { ok: false, reason: "already_claimed", currentState };
    }
    const matchingInput = run.snapshot.pendingInputs.find(
      (item) => item.id === input.inputRequestId,
    );
    if (
      run.snapshot.terminal ||
      currentState !== "pending" ||
      run.pendingDirectEdit.approvalRequestId !== input.inputRequestId ||
      !matchingInput ||
      matchingInput.kind !== "approval" ||
      matchingInput.status !== "pending"
    ) {
      return { ok: false, reason: "not_pending", currentState };
    }

    const now = new Date().toISOString();
    const nextMetadata: PendingDirectEditMetadata = {
      ...run.pendingDirectEdit,
      submissionState: "submitting",
      claimedAt: now,
      updatedAt: now,
    };
    const nextSnapshot: NormalizedAgentSnapshot = {
      ...run.snapshot,
      status: "in_progress",
      phase: "running",
      sequenceNumber: run.snapshot.sequenceNumber + 1,
      outputText: `Approved image edit with ${nextMetadata.editModel}. Submitting...`,
      pendingInputs: run.snapshot.pendingInputs.map((item) =>
        item.id === input.inputRequestId ? { ...item, status: "answered" as const } : item,
      ),
      stopped: false,
      terminal: false,
    };

    run.pendingDirectEdit = nextMetadata;
    run.snapshot = nextSnapshot;
    run.updatedAt = now;

    const conv = this.conversations.get(input.conversationId);
    if (conv && conv.userId === input.userId) {
      conv.activeResponseId = input.responseId;
      conv.updatedAt = now;
      const msgIdx = conv.messages.findIndex(
        (msg) => msg.role === "assistant" && msg.responseId === input.responseId,
      );
      if (msgIdx >= 0) {
        conv.messages[msgIdx] = {
          ...conv.messages[msgIdx],
          text: nextSnapshot.outputText,
          snapshot: cloneRecord(nextSnapshot),
        };
      }
    }

    return {
      ok: true,
      assistantMessageId: run.assistantMessageId,
      metadata: cloneRecord(nextMetadata),
      snapshot: cloneRecord(nextSnapshot),
    };
  }

  async updateDirectEditSubmissionState(
    input: UpdateDirectEditStateInput,
  ): Promise<boolean> {
    const run = this.responseRuns.get(input.responseId);
    if (
      !run ||
      run.userId !== input.userId ||
      run.conversationId !== input.conversationId
    ) {
      return false;
    }
    const baseMetadata = run.pendingDirectEdit ?? input.metadata;
    if (!baseMetadata) {
      return false;
    }
    const currentState = getEffectiveDirectEditState(run.pendingDirectEdit);
    if (
      run.pendingDirectEdit &&
      input.expectedStates &&
      !input.expectedStates.includes(currentState)
    ) {
      return false;
    }
    if (run.snapshot.terminal && input.snapshot && !input.snapshot.terminal) {
      return false;
    }
    const now = new Date().toISOString();
    const preservedFalRequestId =
      getValidFalRequestId(input.falRequestId) ??
      getValidFalRequestId(input.metadata?.falRequestId) ??
      getValidFalRequestId(run.pendingDirectEdit?.falRequestId) ??
      getValidFalRequestId(baseMetadata.falRequestId);
    const { falRequestId: _ignoredBaseReqId, ...baseWithoutReqId } = baseMetadata;
    const { falRequestId: _ignoredIncomingReqId, ...incomingWithoutReqId } = input.metadata ?? {};
    const nextMetadata: PendingDirectEditMetadata = {
      ...baseWithoutReqId,
      ...incomingWithoutReqId,
      submissionState: input.nextState,
      ...(preservedFalRequestId ? { falRequestId: preservedFalRequestId } : {}),
      ...(input.nextState === "submitting" && !baseMetadata.claimedAt
        ? { claimedAt: now }
        : {}),
      ...(input.nextState === "submitted" && !baseMetadata.submittedAt
        ? { submittedAt: now }
        : {}),
      ...(input.errorCode ? { lastErrorCode: input.errorCode } : {}),
      ...(input.errorMessage ? { lastErrorMessage: input.errorMessage } : {}),
      updatedAt: now,
    };
    if (!canApplyDirectEditMetadata(run.pendingDirectEdit, nextMetadata)) {
      return false;
    }
    run.pendingDirectEdit = nextMetadata;
    if (input.snapshot) {
      run.snapshot = cloneRecord(input.snapshot);
    }
    run.updatedAt = now;

    const conv = this.conversations.get(input.conversationId);
    if (conv && conv.userId === input.userId && input.snapshot) {
      conv.activeResponseId = input.snapshot.terminal ? null : input.snapshot.responseId;
      conv.updatedAt = now;
      const msgIdx = conv.messages.findIndex(
        (msg) => msg.role === "assistant" && msg.responseId === input.responseId,
      );
      if (msgIdx >= 0) {
        conv.messages[msgIdx] = {
          ...conv.messages[msgIdx],
          text: input.snapshot.outputText,
          snapshot: cloneRecord(input.snapshot),
        };
      }
    }
    return true;
  }

  async getArtifact(
    conversationId: string,
    userId: string,
    artifactId: string,
  ): Promise<StoredArtifactRecord | undefined> {
    const conv = this.conversations.get(conversationId);
    if (!conv || conv.userId !== userId) return undefined;
    const stored = this.artifactsByConversation.get(conversationId)?.get(artifactId);
    return stored ? cloneRecord(stored) : undefined;
  }

  async upsertArtifact(
    conversationId: string,
    userId: string,
    artifact: NormalizedArtifact,
    demoAssetKey?: string,
  ): Promise<void> {
    const conv = this.conversations.get(conversationId);
    if (!conv || conv.userId !== userId) return;
    let artifacts = this.artifactsByConversation.get(conversationId);
    if (!artifacts) {
      artifacts = new Map();
      this.artifactsByConversation.set(conversationId, artifacts);
    }
    const existing = artifacts.get(artifact.id);
    artifacts.set(artifact.id, {
      artifact: cloneRecord(artifact),
      demoAssetKey: demoAssetKey ?? existing?.demoAssetKey,
    });
  }

  private pruneUnreferencedUploadsInMemory(conv: ConversationRecord, uploads: Map<string, UploadedMediaRecord>): void {
    const referencedUploadIds = new Set<string>();
    for (const msg of conv.messages) {
      for (const att of msg.attachments ?? []) {
        if (att.kind === "upload") {
          referencedUploadIds.add(att.id);
        }
      }
    }

    const unreferencedKeys: string[] = [];
    for (const [id] of uploads.entries()) {
      if (!referencedUploadIds.has(id)) {
        unreferencedKeys.push(id);
      }
    }
    while (unreferencedKeys.length > 20) {
      const oldest = unreferencedKeys.shift();
      if (oldest) {
        uploads.delete(oldest);
      }
    }
  }

  async saveUpload(upload: UploadedMediaRecord): Promise<void> {
    const conv = this.conversations.get(upload.conversationId);
    if (!conv || conv.userId !== upload.userId) return;
    let uploads = this.uploadsByConversation.get(upload.conversationId);
    if (!uploads) {
      uploads = new Map();
      this.uploadsByConversation.set(upload.conversationId, uploads);
    }
    uploads.set(upload.id, {
      ...upload,
      buffer: Buffer.from(upload.buffer),
    });
    this.pruneUnreferencedUploadsInMemory(conv, uploads);
  }

  async saveUploadWithQuota(
    upload: UploadedMediaRecord,
    maxUserUploadStorageBytes: number,
  ): Promise<SaveUploadResult> {
    const conv = this.conversations.get(upload.conversationId);
    if (!conv || conv.userId !== upload.userId) {
      return { ok: false, reason: "CONVERSATION_NOT_FOUND" };
    }
    const existingBytes = await this.getUserUploadTotalBytes(upload.userId);
    if (existingBytes + upload.sizeBytes > maxUserUploadStorageBytes) {
      return { ok: false, reason: "STORAGE_QUOTA_EXCEEDED" };
    }
    await this.saveUpload(upload);
    return { ok: true };
  }

  async getUpload(
    conversationId: string,
    userId: string,
    uploadId: string,
  ): Promise<UploadedMediaRecord | undefined> {
    const conv = this.conversations.get(conversationId);
    if (!conv || conv.userId !== userId) return undefined;
    const upload = this.uploadsByConversation.get(conversationId)?.get(uploadId);
    return upload ? { ...upload, buffer: Buffer.from(upload.buffer) } : undefined;
  }

  async getUserUploadTotalBytes(userId: string): Promise<number> {
    let total = 0;
    for (const [convId, uploads] of this.uploadsByConversation.entries()) {
      const conv = this.conversations.get(convId);
      if (!conv || conv.userId !== userId) continue;
      for (const item of uploads.values()) {
        total += item.sizeBytes;
      }
    }
    return total;
  }

  async setUploadFalUrl(
    conversationId: string,
    userId: string,
    uploadId: string,
    falStorageUrl: string,
  ): Promise<void> {
    const conv = this.conversations.get(conversationId);
    if (!conv || conv.userId !== userId) return;
    const upload = this.uploadsByConversation.get(conversationId)?.get(uploadId);
    if (upload) {
      upload.falStorageUrl = falStorageUrl;
    }
  }

  async saveGeneratedAsset(asset: StoredGeneratedAsset): Promise<void> {
    const key = `${asset.conversationId}:${asset.artifactId}:${asset.fileIndex}`;
    this.generatedAssets.set(key, {
      ...asset,
      buffer: Buffer.from(asset.buffer),
    });
  }

  async getGeneratedAsset(
    conversationId: string,
    userId: string,
    artifactId: string,
    fileIndex = 0,
  ): Promise<StoredGeneratedAsset | undefined> {
    const conv = this.conversations.get(conversationId);
    if (!conv || conv.userId !== userId) return undefined;
    const item = this.generatedAssets.get(`${conversationId}:${artifactId}:${fileIndex}`);
    if (!item || item.userId !== userId) return undefined;
    return {
      ...item,
      buffer: Buffer.from(item.buffer),
    };
  }

  async listActiveLiveRuns(userId: string): Promise<ActiveLiveRunSummary[]> {
    const list: ActiveLiveRunSummary[] = [];
    for (const conv of this.conversations.values()) {
      if (conv.userId !== userId || conv.mode !== "live" || !conv.activeResponseId) continue;
      const run = this.responseRuns.get(conv.activeResponseId);
      if (!run || run.userId !== userId) continue;
      if (
        run.snapshot.terminal ||
        run.snapshot.phase === "waiting_for_input" ||
        (run.snapshot.status !== "queued" && run.snapshot.status !== "in_progress")
      ) {
        continue;
      }
      list.push({
        conversationId: conv.id,
        responseId: conv.activeResponseId,
        provider: run.provider,
        status: run.snapshot.status,
        phase: run.snapshot.phase,
        updatedAt: run.updatedAt,
      });
    }
    return list;
  }

  async countActiveLiveRuns(
    userId: string,
    options: CountActiveLiveRunsOptions = {},
  ): Promise<number> {
    const staleBeforeMs = options.staleBeforeIso ? Date.parse(options.staleBeforeIso) : undefined;
    let active = 0;
    for (const conv of this.conversations.values()) {
      if (conv.userId !== userId || conv.mode !== "live" || !conv.activeResponseId) continue;
      if (options.excludeResponseId && conv.activeResponseId === options.excludeResponseId) {
        continue;
      }
      const run = this.responseRuns.get(conv.activeResponseId);
      if (!run || run.userId !== userId) continue;
      if (
        run.snapshot.terminal ||
        run.snapshot.phase === "waiting_for_input" ||
        (run.snapshot.status !== "queued" && run.snapshot.status !== "in_progress")
      ) {
        continue;
      }
      if (staleBeforeMs !== undefined && Number.isFinite(staleBeforeMs)) {
        const updatedMs = Date.parse(run.updatedAt);
        if (Number.isFinite(updatedMs) && updatedMs < staleBeforeMs) {
          continue;
        }
      }
      active += 1;
    }
    if (options.reservationStaleBeforeIso) {
      const reservationStaleMs = Date.parse(options.reservationStaleBeforeIso);
      if (Number.isFinite(reservationStaleMs)) {
        active += this.usageLedger.filter(
          (entry) =>
            entry.userId === userId &&
            entry.status === "reserved" &&
            Date.parse(entry.createdAt) >= reservationStaleMs,
        ).length;
      }
    }
    return active;
  }

  async countDailyLiveGenerations(userId: string): Promise<number> {
    const utcDayStart = new Date();
    utcDayStart.setUTCHours(0, 0, 0, 0);
    const startMs = utcDayStart.getTime();
    const reservationStaleCutoff = Date.now() - 5 * 60 * 1000;
    return this.usageLedger.filter((entry) => {
      if (entry.userId !== userId) return false;
      const createdMs = Date.parse(entry.createdAt);
      if (entry.status === "committed") return createdMs >= startMs;
      if (entry.status === "reserved") return createdMs >= reservationStaleCutoff;
      return false;
    }).length;
  }

  async reserveLiveGenerationSlot(
    input: ReserveLiveGenerationInput,
  ): Promise<ReserveLiveGenerationResult> {
    const staleBeforeMs = Date.parse(input.staleBeforeIso);
    const reservationStaleMs = Date.parse(input.reservationStaleBeforeIso);

    const activeRunCount = await this.countActiveLiveRuns(input.userId, {
      staleBeforeIso: input.staleBeforeIso,
    });
    const activeReservations = this.usageLedger.filter(
      (entry) =>
        entry.userId === input.userId &&
        entry.status === "reserved" &&
        Date.parse(entry.createdAt) >= reservationStaleMs,
    ).length;

    if (activeRunCount + activeReservations >= input.maxConcurrentLiveRuns) {
      return { ok: false, reason: "CONCURRENT_GENERATION_LIMIT" };
    }

    const utcDayStart = new Date();
    utcDayStart.setUTCHours(0, 0, 0, 0);
    const startMs = utcDayStart.getTime();
    const usedToday = this.usageLedger.filter((entry) => {
      if (entry.userId !== input.userId) return false;
      const createdMs = Date.parse(entry.createdAt);
      if (entry.status === "committed") return createdMs >= startMs;
      if (entry.status === "reserved") return createdMs >= reservationStaleMs;
      return false;
    }).length;

    if (usedToday >= input.dailyLiveLimit) {
      return { ok: false, reason: "DAILY_QUOTA_EXCEEDED" };
    }

    void staleBeforeMs;
    const reservationId = randomUUID();
    this.usageLedger.push({
      id: reservationId,
      userId: input.userId,
      conversationId: input.conversationId,
      responseId: `res_${reservationId}`,
      provider: input.provider,
      modelId: input.modelId,
      status: "reserved",
      createdAt: new Date().toISOString(),
    });

    return { ok: true, reservationId, usedToday: usedToday + 1 };
  }

  async commitLiveGenerationReservation(
    reservationId: string,
    userId: string,
    responseId: string,
  ): Promise<void> {
    const row = this.usageLedger.find((e) => e.id === reservationId && e.userId === userId);
    if (row) {
      row.status = "committed";
      row.responseId = responseId;
    }
  }

  async releaseLiveGenerationReservation(reservationId: string, userId: string): Promise<void> {
    const row = this.usageLedger.find((e) => e.id === reservationId && e.userId === userId);
    if (row && row.status === "reserved") {
      row.status = "released";
    }
  }

  async recordLiveGenerationUsage(entry: UsageLedgerInput): Promise<void> {
    this.usageLedger.push({
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      status: "committed",
      ...entry,
    });
  }

  async delete(id: string, userId: string): Promise<"deleted" | "forbidden" | "not_found"> {
    const record = this.conversations.get(id);
    if (!record) return "not_found";
    if (record.userId !== userId) return "forbidden";

    for (const message of record.messages) {
      if (message.responseId) {
        this.responseToConversation.delete(message.responseId);
        this.responseRuns.delete(message.responseId);
      }
    }
    if (record.activeResponseId) {
      this.responseToConversation.delete(record.activeResponseId);
      this.responseRuns.delete(record.activeResponseId);
    }
    for (const [key, asset] of this.generatedAssets.entries()) {
      if (asset.conversationId === id) {
        this.generatedAssets.delete(key);
      }
    }
    this.artifactsByConversation.delete(id);
    this.uploadsByConversation.delete(id);
    this.conversations.delete(id);
    return "deleted";
  }
}

export const defaultAuthStore: AuthStore = new InMemoryAuthStore();
export const defaultConversationStore: ConversationStore = new InMemoryConversationStore();
