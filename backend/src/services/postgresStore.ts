import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { EvaluatorAccountConfig } from "../config/env.js";
import {
  DEFAULT_STATEMENT_TIMEOUT_MS,
  mapDatabaseError,
  setLocalStatementTimeout,
  type DatabasePool,
  type QueryClient,
} from "../db/pool.js";
import { HttpError } from "../middleware/errorHandler.js";
import type {
  AuthSessionRecord,
  AuthUserRecord,
  ChatMessageRecord,
  ConversationCategoryHint,
  ConversationRecord,
  ConversationSummary,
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
import {
  canApplyDirectEditMetadata,
  getEffectiveDirectEditState,
  getValidFalRequestId,
  type ActiveLiveRunSummary,
  type AuthStore,
  type ClaimDirectEditApprovalInput,
  type ClaimDirectEditApprovalResult,
  type ConversationStore,
  type CountActiveLiveRunsOptions,
  type CreateConversationInput,
  type ReserveLiveGenerationInput,
  type ReserveLiveGenerationResult,
  type ResourceAccessResult,
  type SaveUploadResult,
  type SyncEvaluatorsOptions,
  type UpdateDirectEditStateInput,
  type UsageLedgerInput,
} from "./sessionStore.js";

function toIso(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function parseJsonColumn<T>(value: unknown): T | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    return JSON.parse(value) as T;
  }
  return value as T;
}

function summarizeMessagePreview(message: ChatMessageRecord | undefined): string | null {
  if (!message) return null;
  const raw =
    message.role === "user"
      ? message.text
      : message.snapshot?.outputText || message.text;
  const trimmed = raw ? raw.trim().slice(0, 120) : "";
  return trimmed.length > 0 ? trimmed : null;
}

interface ConversationRow {
  id: string;
  user_id: string;
  mode: ExecutionMode;
  provider: LiveProvider;
  fal_conversation_id: string | null;
  title: string;
  category_hint: ConversationCategoryHint;
  active_response_id: string | null;
  last_message_preview: string | null;
  message_count: number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MessageRow {
  id: string;
  role: "user" | "assistant";
  text: string;
  aspect_ratio: ChatMessageRecord["aspectRatio"] | null;
  attachments_json: unknown;
  response_id: string | null;
  snapshot_json: unknown;
  created_at: Date | string;
}

function mapMessageRow(row: MessageRow): ChatMessageRecord {
  const attachments = parseJsonColumn<ChatMessageRecord["attachments"]>(row.attachments_json);
  const snapshot = parseJsonColumn<NormalizedAgentSnapshot>(row.snapshot_json);
  return {
    id: row.id,
    role: row.role,
    text: row.text,
    createdAt: toIso(row.created_at),
    ...(row.aspect_ratio ? { aspectRatio: row.aspect_ratio } : {}),
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(row.response_id ? { responseId: row.response_id } : {}),
    ...(snapshot ? { snapshot } : {}),
  };
}

function mapConversationSummary(row: ConversationRow): ConversationSummary {
  return {
    id: row.id,
    mode: row.mode,
    provider: row.provider,
    falConversationId: row.fal_conversation_id,
    title: row.title,
    categoryHint: row.category_hint,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    messageCount: Number(row.message_count ?? 0),
    lastMessagePreview: row.last_message_preview ?? null,
    activeResponseId: row.active_response_id,
  };
}

function mapConversationDetail(
  row: ConversationRow,
  messageRows: MessageRow[],
): ConversationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    mode: row.mode,
    provider: row.provider,
    falConversationId: row.fal_conversation_id,
    title: row.title,
    categoryHint: row.category_hint,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    activeResponseId: row.active_response_id,
    messages: messageRows.map(mapMessageRow),
  };
}

const EVALUATOR_SYNC_ADVISORY_LOCK_KEY = "creativeflow:evaluator_sync:v1";

interface ExistingUserSyncRow {
  id: string;
  username: string;
  password_hash: string;
  is_active: boolean;
}

export class PostgresAuthStore implements AuthStore {
  constructor(private readonly pool: DatabasePool) {}

  async syncEvaluatorAccounts(
    accounts: readonly EvaluatorAccountConfig[],
    bcryptRounds = 12,
    options: SyncEvaluatorsOptions = { disableMissing: true },
  ): Promise<void> {
    if (accounts.length === 0) return;

    const disableMissing = options.disableMissing ?? true;
    const configuredUsernames: string[] = [];
    const configuredIds: string[] = [];
    const seenIds = new Set<string>();
    const normalizedAccounts = accounts.map((account) => {
      const normalizedUsername = account.username.trim().toLowerCase();
      if (seenIds.has(account.id)) {
        throw new HttpError(
          409,
          "EVALUATOR_ID_CONFLICT",
          `Duplicate evaluator user ID "${account.id}" in account configuration.`,
        );
      }
      seenIds.add(account.id);
      configuredUsernames.push(normalizedUsername);
      configuredIds.push(account.id);
      return { account, normalizedUsername };
    });
    const configuredUsernameSet = new Set(configuredUsernames);

    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      // Pre-read existing hashes and run bcrypt work outside the DB transaction so open
      // transactions and advisory locks never stall on CPU-bound password hashing.
      const preReadByUsername = new Map<string, ExistingUserSyncRow>();
      const preReadById = new Map<string, ExistingUserSyncRow>();
      try {
        const preReadRes = await this.pool.query<ExistingUserSyncRow>(
          `
          SELECT id, username, password_hash, is_active
          FROM users
          WHERE username = ANY($1::text[]) OR id = ANY($2::text[])
          `,
          [configuredUsernames, configuredIds],
        );
        for (const row of preReadRes.rows) {
          preReadByUsername.set(row.username, row);
          preReadById.set(row.id, row);
        }
      } catch (err) {
        throw mapDatabaseError(err, "syncEvaluatorAccounts");
      }

      const preparedAccounts: Array<{
        account: EvaluatorAccountConfig;
        normalizedUsername: string;
        passwordHash: string;
        preReadHash?: string;
      }> = [];

      for (const { account, normalizedUsername } of normalizedAccounts) {
        const preExisting =
          preReadByUsername.get(normalizedUsername) ?? preReadById.get(account.id);
        let passwordHash = account.passwordHash;
        if (!passwordHash && account.password) {
          if (
            preExisting?.password_hash &&
            (await bcrypt.compare(account.password, preExisting.password_hash))
          ) {
            passwordHash = preExisting.password_hash;
          } else {
            passwordHash = await bcrypt.hash(account.password, bcryptRounds);
          }
        }
        if (!passwordHash) continue;
        preparedAccounts.push({
          account,
          normalizedUsername,
          passwordHash,
          preReadHash: preExisting?.password_hash,
        });
      }

      let client;
      let retryWithFreshHashes = false;

      try {
        client = await this.pool.connect();
        await client.query("BEGIN");
        await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          EVALUATOR_SYNC_ADVISORY_LOCK_KEY,
        ]);

        const lockedRes = await client.query<ExistingUserSyncRow>(
          `
          SELECT id, username, password_hash, is_active
          FROM users
          WHERE username = ANY($1::text[]) OR id = ANY($2::text[])
          `,
          [configuredUsernames, configuredIds],
        );
        const byUsername = new Map<string, ExistingUserSyncRow>();
        const byId = new Map<string, ExistingUserSyncRow>();
        for (const row of lockedRes.rows) {
          byUsername.set(row.username, row);
          byId.set(row.id, row);
        }

        // If a concurrent sync changed a plaintext-password account's hash after pre-read,
        // abort this transaction cleanly and recompute bcrypt strictly outside the transaction.
        for (const item of preparedAccounts) {
          if (item.account.passwordHash || !item.account.password) continue;
          const existing =
            byUsername.get(item.normalizedUsername) ?? byId.get(item.account.id);
          if (existing && existing.password_hash !== item.preReadHash) {
            retryWithFreshHashes = true;
            break;
          }
        }
        if (retryWithFreshHashes) {
          await client.query("ROLLBACK").catch(() => undefined);
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new HttpError(
            409,
            "EVALUATOR_SYNC_CONFLICT",
            "Concurrent evaluator account update detected. Please retry synchronization.",
          );
        }

        for (const item of preparedAccounts) {
          const { account, normalizedUsername } = item;
          const existingByUsername = byUsername.get(normalizedUsername);
          const existingById = byId.get(account.id);

          if (existingByUsername && existingById && existingByUsername.id !== existingById.id) {
            throw new HttpError(
              409,
              "EVALUATOR_ID_CONFLICT",
              `Evaluator account "${normalizedUsername}" conflicts with an existing user ID.`,
            );
          }

          const existing = existingByUsername ?? existingById;
          if (!existingByUsername && existingById && configuredUsernameSet.has(existingById.username)) {
            throw new HttpError(
              409,
              "EVALUATOR_ID_CONFLICT",
              `Evaluator account "${normalizedUsername}" reuses user ID "${account.id}" owned by "${existingById.username}".`,
            );
          }

          const passwordHash = item.passwordHash;
          const passwordChanged = Boolean(
            existing && existing.password_hash !== passwordHash,
          );

          const displayName = account.displayName.trim() || normalizedUsername;
          let effectiveUserId: string;

          if (existing) {
            const updatedRes = await client.query<{ id: string }>(
              `
              UPDATE users SET
                username = $2,
                display_name = $3,
                password_hash = $4,
                role = $5,
                daily_live_limit = $6,
                is_active = $7,
                updated_at = NOW()
              WHERE id = $1
              RETURNING id
              `,
              [
                existing.id,
                normalizedUsername,
                displayName,
                passwordHash,
                account.role,
                account.dailyLiveLimit,
                account.isActive,
              ],
            );
            effectiveUserId = updatedRes.rows[0]?.id ?? existing.id;
            if (existing.username !== normalizedUsername) {
              byUsername.delete(existing.username);
            }
            const updatedRow: ExistingUserSyncRow = {
              id: effectiveUserId,
              username: normalizedUsername,
              password_hash: passwordHash,
              is_active: account.isActive,
            };
            byUsername.set(normalizedUsername, updatedRow);
            byId.set(effectiveUserId, updatedRow);
          } else {
            const insertedRes = await client.query<{ id: string }>(
              `
              INSERT INTO users (id, username, display_name, password_hash, role, daily_live_limit, is_active, created_at, updated_at)
              VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
              RETURNING id
              `,
              [
                account.id,
                normalizedUsername,
                displayName,
                passwordHash,
                account.role,
                account.dailyLiveLimit,
                account.isActive,
              ],
            );
            effectiveUserId = insertedRes.rows[0]?.id ?? account.id;
            const insertedRow: ExistingUserSyncRow = {
              id: effectiveUserId,
              username: normalizedUsername,
              password_hash: passwordHash,
              is_active: account.isActive,
            };
            byUsername.set(normalizedUsername, insertedRow);
            byId.set(effectiveUserId, insertedRow);
          }

          const becameDisabled = Boolean(existing && existing.is_active && !account.isActive);
          if (passwordChanged || becameDisabled || !account.isActive) {
            await client.query(
              "UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL",
              [effectiveUserId],
            );
          }
        }

        if (disableMissing && configuredUsernames.length > 0) {
          const disabledRes = await client.query<{ id: string }>(
            `
            UPDATE users
            SET is_active = FALSE, updated_at = NOW()
            WHERE NOT (username = ANY($1::text[])) AND is_active = TRUE
            RETURNING id
            `,
            [configuredUsernames],
          );
          const disabledIds = disabledRes.rows.map((r) => r.id);
          if (disabledIds.length > 0) {
            await client.query(
              "UPDATE sessions SET revoked_at = NOW() WHERE user_id = ANY($1::text[]) AND revoked_at IS NULL",
              [disabledIds],
            );
          }
        }

        await client.query("COMMIT");
        return;
      } catch (err) {
        if (client) {
          await client.query("ROLLBACK").catch(() => undefined);
        }
        throw mapDatabaseError(err, "syncEvaluatorAccounts");
      } finally {
        client?.release();
      }
    }
  }

  async findUserByUsername(username: string): Promise<AuthUserRecord | undefined> {
    try {
      const result = await this.pool.query<{
        id: string;
        username: string;
        display_name: string;
        password_hash: string;
        role: "evaluator" | "admin";
        daily_live_limit: number;
        is_active: boolean;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `
        SELECT id, username, display_name, password_hash, role, daily_live_limit, is_active, created_at, updated_at
        FROM users
        WHERE username = $1
        LIMIT 1
        `,
        [username.trim().toLowerCase()],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        passwordHash: row.password_hash,
        role: row.role,
        dailyLiveLimit: Number(row.daily_live_limit),
        isActive: Boolean(row.is_active),
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      };
    } catch (err) {
      throw mapDatabaseError(err, "findUserByUsername");
    }
  }

  async findUserById(userId: string): Promise<AuthUserRecord | undefined> {
    try {
      const result = await this.pool.query<{
        id: string;
        username: string;
        display_name: string;
        password_hash: string;
        role: "evaluator" | "admin";
        daily_live_limit: number;
        is_active: boolean;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `
        SELECT id, username, display_name, password_hash, role, daily_live_limit, is_active, created_at, updated_at
        FROM users
        WHERE id = $1
        LIMIT 1
        `,
        [userId],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        passwordHash: row.password_hash,
        role: row.role,
        dailyLiveLimit: Number(row.daily_live_limit),
        isActive: Boolean(row.is_active),
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      };
    } catch (err) {
      throw mapDatabaseError(err, "findUserById");
    }
  }

  async countActiveUsers(): Promise<number> {
    try {
      const result = await this.pool.query<{ total: string | number }>(
        "SELECT COUNT(*) AS total FROM users WHERE is_active = TRUE",
      );
      return Number(result.rows[0]?.total ?? 0);
    } catch (err) {
      throw mapDatabaseError(err, "countActiveUsers");
    }
  }

  async createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: string;
  }): Promise<AuthSessionRecord> {
    try {
      const id = randomUUID();
      const result = await this.pool.query<{
        id: string;
        user_id: string;
        token_hash: string;
        expires_at: Date | string;
        revoked_at: Date | string | null;
        created_at: Date | string;
        last_seen_at: Date | string;
      }>(
        `
        INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at)
        VALUES ($1, $2, $3, $4, NOW(), NOW())
        RETURNING id, user_id, token_hash, expires_at, revoked_at, created_at, last_seen_at
        `,
        [id, input.userId, input.tokenHash, input.expiresAt],
      );
      const row = result.rows[0];
      return {
        id: row.id,
        userId: row.user_id,
        tokenHash: row.token_hash,
        expiresAt: toIso(row.expires_at),
        revokedAt: row.revoked_at ? toIso(row.revoked_at) : null,
        createdAt: toIso(row.created_at),
        lastSeenAt: toIso(row.last_seen_at),
      };
    } catch (err) {
      throw mapDatabaseError(err, "createSession");
    }
  }

  async findValidSessionByTokenHash(
    tokenHash: string,
  ): Promise<{ session: AuthSessionRecord; user: EvaluatorUser } | undefined> {
    try {
      const result = await this.pool.query<{
        id: string;
        user_id: string;
        token_hash: string;
        expires_at: Date | string;
        revoked_at: Date | string | null;
        created_at: Date | string;
        last_seen_at: Date | string;
        username: string;
        display_name: string;
        role: "evaluator" | "admin";
        daily_live_limit: number;
        is_active: boolean;
      }>(
        `
        SELECT
          s.id, s.user_id, s.token_hash, s.expires_at, s.revoked_at, s.created_at, s.last_seen_at,
          u.username, u.display_name, u.role, u.daily_live_limit, u.is_active
        FROM sessions s
        INNER JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1
          AND s.revoked_at IS NULL
          AND s.expires_at > NOW()
          AND u.is_active = TRUE
        LIMIT 1
        `,
        [tokenHash],
      );
      const row = result.rows[0];
      if (!row) return undefined;

      await this.pool.query(
        "UPDATE sessions SET last_seen_at = NOW() WHERE id = $1 AND last_seen_at < NOW() - INTERVAL '1 minute'",
        [row.id],
      ).catch(() => undefined);

      return {
        session: {
          id: row.id,
          userId: row.user_id,
          tokenHash: row.token_hash,
          expiresAt: toIso(row.expires_at),
          revokedAt: null,
          createdAt: toIso(row.created_at),
          lastSeenAt: toIso(row.last_seen_at),
        },
        user: {
          id: row.user_id,
          username: row.username,
          displayName: row.display_name,
          role: row.role,
          dailyLiveLimit: Number(row.daily_live_limit),
          isActive: Boolean(row.is_active),
        },
      };
    } catch (err) {
      throw mapDatabaseError(err, "findValidSessionByTokenHash");
    }
  }

  async revokeSessionByTokenHash(tokenHash: string): Promise<boolean> {
    try {
      const result = await this.pool.query(
        `
        UPDATE sessions
        SET revoked_at = NOW()
        WHERE token_hash = $1 AND revoked_at IS NULL
        `,
        [tokenHash],
      );
      return (result.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapDatabaseError(err, "revokeSessionByTokenHash");
    }
  }

  async revokeAllUserSessions(userId: string): Promise<void> {
    try {
      await this.pool.query(
        "UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL",
        [userId],
      );
    } catch (err) {
      throw mapDatabaseError(err, "revokeAllUserSessions");
    }
  }

  async cleanupExpiredSessions(batchLimit = 500): Promise<number> {
    const safeLimit = Math.max(1, Math.min(5000, Math.trunc(batchLimit)));
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);
      const result = await client.query(
        `
        DELETE FROM sessions
        WHERE id IN (
          SELECT id FROM sessions
          WHERE expires_at < NOW()
             OR (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '1 day')
          ORDER BY expires_at ASC
          LIMIT $1
        )
        `,
        [safeLimit],
      );
      await client.query("COMMIT");
      return result.rowCount ?? 0;
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "cleanupExpiredSessions");
    } finally {
      client?.release();
    }
  }
}

export class PostgresConversationStore implements ConversationStore {
  constructor(private readonly pool: DatabasePool) {}

  private async fetchConversationDetail(
    client: QueryClient,
    id: string,
    userId: string,
  ): Promise<ConversationRecord | undefined> {
    const convResult = await client.query<ConversationRow>(
      `
      SELECT id, user_id, mode, provider, fal_conversation_id, title, category_hint,
             active_response_id, last_message_preview, message_count, created_at, updated_at
      FROM conversations
      WHERE id = $1 AND user_id = $2
      LIMIT 1
      `,
      [id, userId],
    );
    const convRow = convResult.rows[0];
    if (!convRow) return undefined;

    const msgResult = await client.query<MessageRow>(
      `
      SELECT id, role, text, aspect_ratio, attachments_json, response_id, snapshot_json, created_at
      FROM messages
      WHERE conversation_id = $1 AND user_id = $2
      ORDER BY seq ASC, created_at ASC
      `,
      [id, userId],
    );
    return mapConversationDetail(convRow, msgResult.rows);
  }

  async list(userId: string): Promise<ConversationSummary[]> {
    try {
      const result = await this.pool.query<ConversationRow>(
        `
        SELECT id, user_id, mode, provider, fal_conversation_id, title, category_hint,
               active_response_id, last_message_preview, message_count, created_at, updated_at
        FROM conversations
        WHERE user_id = $1
        ORDER BY updated_at DESC
        `,
        [userId],
      );
      return result.rows.map(mapConversationSummary);
    } catch (err) {
      throw mapDatabaseError(err, "listConversations");
    }
  }

  async get(id: string, userId: string): Promise<ConversationRecord | undefined> {
    try {
      return await this.fetchConversationDetail(this.pool, id, userId);
    } catch (err) {
      throw mapDatabaseError(err, "getConversation");
    }
  }

  async getAccess(id: string, userId: string): Promise<ResourceAccessResult<ConversationRecord>> {
    try {
      const ownerResult = await this.pool.query<{ user_id: string }>(
        "SELECT user_id FROM conversations WHERE id = $1 LIMIT 1",
        [id],
      );
      const ownerRow = ownerResult.rows[0];
      if (!ownerRow) {
        return { status: "not_found" };
      }
      if (ownerRow.user_id !== userId) {
        return { status: "forbidden" };
      }
      const record = await this.fetchConversationDetail(this.pool, id, userId);
      if (!record) return { status: "not_found" };
      return { status: "ok", record };
    } catch (err) {
      throw mapDatabaseError(err, "getConversationAccess");
    }
  }

  async create(userId: string, input: CreateConversationInput = {}): Promise<ConversationRecord> {
    try {
      const id = randomUUID();
      const title = input.title?.trim() || "New Creative Session";
      const result = await this.pool.query<ConversationRow>(
        `
        INSERT INTO conversations (
          id, user_id, mode, provider, fal_conversation_id, title, category_hint,
          active_response_id, last_message_preview, message_count, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL, 0, NOW(), NOW())
        RETURNING id, user_id, mode, provider, fal_conversation_id, title, category_hint,
                  active_response_id, last_message_preview, message_count, created_at, updated_at
        `,
        [
          id,
          userId,
          input.mode ?? "live",
          input.provider ?? "auto",
          input.falConversationId ?? null,
          title.slice(0, 80),
          input.categoryHint ?? "general",
        ],
      );
      return mapConversationDetail(result.rows[0], []);
    } catch (err) {
      throw mapDatabaseError(err, "createConversation");
    }
  }

  async setFalConversationId(
    id: string,
    userId: string,
    falConversationId: string,
  ): Promise<ConversationRecord | undefined> {
    try {
      await this.pool.query(
        `
        UPDATE conversations
        SET fal_conversation_id = $3, updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        `,
        [id, userId, falConversationId],
      );
      return await this.fetchConversationDetail(this.pool, id, userId);
    } catch (err) {
      throw mapDatabaseError(err, "setFalConversationId");
    }
  }

  async updateTitle(
    id: string,
    userId: string,
    title: string,
  ): Promise<ConversationRecord | undefined> {
    const clean = title.trim();
    if (!clean) {
      return this.get(id, userId);
    }
    try {
      await this.pool.query(
        `
        UPDATE conversations
        SET title = $3, updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        `,
        [id, userId, clean.slice(0, 80)],
      );
      return await this.fetchConversationDetail(this.pool, id, userId);
    } catch (err) {
      throw mapDatabaseError(err, "updateConversationTitle");
    }
  }

  async updateCategoryHint(
    id: string,
    userId: string,
    categoryHint: ConversationCategoryHint,
  ): Promise<ConversationRecord | undefined> {
    try {
      await this.pool.query(
        `
        UPDATE conversations
        SET category_hint = $3, updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        `,
        [id, userId, categoryHint],
      );
      return await this.fetchConversationDetail(this.pool, id, userId);
    } catch (err) {
      throw mapDatabaseError(err, "updateConversationCategoryHint");
    }
  }

  async appendMessage(
    id: string,
    userId: string,
    message: ChatMessageRecord,
  ): Promise<ConversationRecord | undefined> {
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);

      const convCheck = await client.query<{ id: string }>(
        "SELECT id FROM conversations WHERE id = $1 AND user_id = $2 LIMIT 1",
        [id, userId],
      );
      if (convCheck.rows.length === 0) {
        await client.query("ROLLBACK");
        return undefined;
      }

      await client.query(
        `
        INSERT INTO messages (
          id, conversation_id, user_id, role, text, aspect_ratio,
          attachments_json, response_id, snapshot_json, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10)
        `,
        [
          message.id,
          id,
          userId,
          message.role,
          message.text,
          message.aspectRatio ?? null,
          message.attachments ? JSON.stringify(message.attachments) : null,
          message.responseId ?? null,
          message.snapshot ? JSON.stringify(message.snapshot) : null,
          message.createdAt,
        ],
      );

      await client.query(
        `
        UPDATE conversations
        SET message_count = message_count + 1,
            last_message_preview = $3,
            updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        `,
        [id, userId, summarizeMessagePreview(message)],
      );

      await client.query("COMMIT");
      return await this.fetchConversationDetail(this.pool, id, userId);
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "appendMessage");
    } finally {
      client?.release();
    }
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
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);

      const convCheck = await client.query<{ fal_conversation_id: string | null }>(
        "SELECT fal_conversation_id FROM conversations WHERE id = $1 AND user_id = $2 LIMIT 1",
        [conversationId, userId],
      );
      if (convCheck.rows.length === 0) {
        await client.query("ROLLBACK");
        return undefined;
      }

      const runProvider: "fal" | "cloudflare" | "demo" = snapshot.isDemo
        ? "demo"
        : snapshot.provider === "cloudflare"
          ? "cloudflare"
          : "fal";
      const modelId = extras?.modelId ?? snapshot.operations[0]?.name ?? null;
      const clearPendingEdit =
        extras?.pendingDirectEdit === null ||
        (snapshot.terminal && extras?.pendingDirectEdit === undefined);
      const pendingEditJson =
        !clearPendingEdit && extras?.pendingDirectEdit
          ? JSON.stringify(extras.pendingDirectEdit)
          : null;

      const runRes = await client.query<{ response_id: string }>(
        `
        INSERT INTO runs (
          response_id, conversation_id, user_id, provider, model_id,
          status, phase, error_code, error_message, assistant_message_id,
          snapshot_json, is_terminal, pending_edit_json, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13::jsonb, NOW(), NOW())
        ON CONFLICT (response_id) DO UPDATE SET
          status = EXCLUDED.status,
          phase = EXCLUDED.phase,
          error_code = EXCLUDED.error_code,
          error_message = EXCLUDED.error_message,
          assistant_message_id = EXCLUDED.assistant_message_id,
          snapshot_json = EXCLUDED.snapshot_json,
          is_terminal = EXCLUDED.is_terminal,
          pending_edit_json = CASE
            WHEN $14 AND COALESCE(runs.pending_edit_json->>'submissionState', 'pending') = 'pending'
              THEN NULL
            WHEN EXCLUDED.pending_edit_json IS NULL
              THEN runs.pending_edit_json
            WHEN NULLIF(BTRIM(EXCLUDED.pending_edit_json->>'falRequestId'), '') IS NULL
                 AND NULLIF(BTRIM(runs.pending_edit_json->>'falRequestId'), '') IS NOT NULL
              THEN jsonb_set(
                EXCLUDED.pending_edit_json,
                '{falRequestId}',
                to_jsonb(runs.pending_edit_json->>'falRequestId'),
                true
              )
            ELSE EXCLUDED.pending_edit_json
          END,
          updated_at = NOW()
        WHERE runs.conversation_id = $2
          AND runs.user_id = $3
          AND NOT (runs.is_terminal = TRUE AND EXCLUDED.is_terminal = FALSE)
          AND (
            runs.pending_edit_json IS NULL
            OR EXCLUDED.pending_edit_json IS NULL
            OR (
              (
                CASE COALESCE(EXCLUDED.pending_edit_json->>'submissionState', 'pending')
                  WHEN 'pending' THEN 0
                  WHEN 'submitting' THEN 1
                  WHEN 'submitted' THEN 2
                  WHEN 'submission_uncertain' THEN 2
                  WHEN 'completed' THEN 3
                  WHEN 'failed' THEN 3
                  WHEN 'cancelled' THEN 3
                  ELSE 0
                END
              ) >= (
                CASE COALESCE(runs.pending_edit_json->>'submissionState', 'pending')
                  WHEN 'pending' THEN 0
                  WHEN 'submitting' THEN 1
                  WHEN 'submitted' THEN 2
                  WHEN 'submission_uncertain' THEN 2
                  WHEN 'completed' THEN 3
                  WHEN 'failed' THEN 3
                  WHEN 'cancelled' THEN 3
                  ELSE 0
                END
              )
              AND NOT (
                COALESCE(runs.pending_edit_json->>'submissionState', 'pending') IN ('completed', 'failed', 'cancelled')
                AND COALESCE(EXCLUDED.pending_edit_json->>'submissionState', 'pending')
                  <> COALESCE(runs.pending_edit_json->>'submissionState', 'pending')
              )
              AND NOT (
                COALESCE(runs.pending_edit_json->>'submissionState', 'pending') = 'submitted'
                AND COALESCE(EXCLUDED.pending_edit_json->>'submissionState', 'pending') = 'submission_uncertain'
              )
            )
          )
        RETURNING response_id
        `,
        [
          snapshot.responseId,
          conversationId,
          userId,
          runProvider,
          modelId,
          snapshot.status,
          snapshot.phase,
          snapshot.error?.code ?? null,
          snapshot.error?.message ?? null,
          assistantMessageId,
          JSON.stringify(snapshot),
          snapshot.terminal,
          pendingEditJson,
          clearPendingEdit,
        ],
      );

      if ((runRes.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return await this.fetchConversationDetail(this.pool, conversationId, userId);
      }

      for (const artifact of snapshot.artifacts) {
        await client.query(
          `
          INSERT INTO artifacts (
            conversation_id, id, user_id, kind, media_type, produced_by,
            is_demo_sample, is_demo_placeholder, demo_category, demo_asset_key,
            artifact_json, created_at, updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, NOW(), NOW())
          ON CONFLICT (conversation_id, id) DO UPDATE SET
            kind = EXCLUDED.kind,
            media_type = EXCLUDED.media_type,
            produced_by = EXCLUDED.produced_by,
            is_demo_sample = EXCLUDED.is_demo_sample,
            is_demo_placeholder = EXCLUDED.is_demo_placeholder,
            demo_category = EXCLUDED.demo_category,
            demo_asset_key = COALESCE(EXCLUDED.demo_asset_key, artifacts.demo_asset_key),
            artifact_json = EXCLUDED.artifact_json,
            updated_at = NOW()
          WHERE artifacts.user_id = $3
          `,
          [
            conversationId,
            artifact.id,
            userId,
            artifact.kind,
            artifact.mediaType ?? null,
            artifact.producedBy ?? null,
            Boolean(artifact.isDemoSample),
            Boolean(artifact.isDemoPlaceholder),
            artifact.demoCategory ?? null,
            extras?.demoAssetKeys?.[artifact.id] ?? null,
            JSON.stringify(artifact),
          ],
        );
      }

      const existingMsg = await client.query<{ id: string }>(
        `
        SELECT id FROM messages
        WHERE conversation_id = $1 AND user_id = $2
          AND (id = $3 OR (role = 'assistant' AND response_id = $4))
        ORDER BY seq ASC
        LIMIT 1
        `,
        [conversationId, userId, assistantMessageId, snapshot.responseId],
      );

      if (existingMsg.rows[0]) {
        await client.query(
          `
          UPDATE messages
          SET response_id = $4, text = $5, snapshot_json = $6::jsonb
          WHERE id = $1 AND conversation_id = $2 AND user_id = $3
          `,
          [
            existingMsg.rows[0].id,
            conversationId,
            userId,
            snapshot.responseId,
            snapshot.outputText,
            JSON.stringify(snapshot),
          ],
        );
      } else {
        await client.query(
          `
          INSERT INTO messages (
            id, conversation_id, user_id, role, text, response_id, snapshot_json, created_at
          )
          VALUES ($1, $2, $3, 'assistant', $4, $5, $6::jsonb, NOW())
          `,
          [
            assistantMessageId,
            conversationId,
            userId,
            snapshot.outputText,
            snapshot.responseId,
            JSON.stringify(snapshot),
          ],
        );
        await client.query(
          "UPDATE conversations SET message_count = message_count + 1 WHERE id = $1 AND user_id = $2",
          [conversationId, userId],
        );
      }

      const preview = snapshot.outputText ? snapshot.outputText.trim().slice(0, 120) : null;
      await client.query(
        `
        UPDATE conversations
        SET fal_conversation_id = COALESCE(fal_conversation_id, $3),
            active_response_id = $4,
            last_message_preview = COALESCE($5, last_message_preview),
            updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        `,
        [
          conversationId,
          userId,
          snapshot.falConversationId || null,
          snapshot.terminal ? null : snapshot.responseId,
          preview && preview.length > 0 ? preview : null,
        ],
      );

      await client.query("COMMIT");
      return await this.fetchConversationDetail(this.pool, conversationId, userId);
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "upsertAssistantSnapshot");
    } finally {
      client?.release();
    }
  }

  async setActiveResponse(
    conversationId: string,
    userId: string,
    responseId: string | null,
  ): Promise<void> {
    try {
      await this.pool.query(
        `
        UPDATE conversations
        SET active_response_id = $3, updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        `,
        [conversationId, userId, responseId],
      );
    } catch (err) {
      throw mapDatabaseError(err, "setActiveResponse");
    }
  }

  async findConversationByResponseId(
    responseId: string,
    userId: string,
  ): Promise<ResourceAccessResult<ConversationRecord>> {
    try {
      const lookup = await this.pool.query<{ conversation_id: string; user_id: string }>(
        `
        SELECT r.conversation_id, r.user_id
        FROM runs r
        WHERE r.response_id = $1
        LIMIT 1
        `,
        [responseId],
      );

      let ownerRow = lookup.rows[0];
      if (!ownerRow) {
        const msgLookup = await this.pool.query<{ conversation_id: string; user_id: string }>(
          `
          SELECT conversation_id, user_id
          FROM messages
          WHERE response_id = $1
          LIMIT 1
          `,
          [responseId],
        );
        ownerRow = msgLookup.rows[0];
      }

      if (!ownerRow) {
        return { status: "not_found" };
      }
      if (ownerRow.user_id !== userId) {
        return { status: "forbidden" };
      }

      const conv = await this.fetchConversationDetail(this.pool, ownerRow.conversation_id, userId);
      if (!conv) return { status: "not_found" };
      return { status: "ok", record: conv };
    } catch (err) {
      throw mapDatabaseError(err, "findConversationByResponseId");
    }
  }

  async getResponseSnapshot(
    responseId: string,
    userId: string,
  ): Promise<{ assistantMessageId: string; snapshot: NormalizedAgentSnapshot } | undefined> {
    try {
      const result = await this.pool.query<{
        assistant_message_id: string | null;
        snapshot_json: unknown;
      }>(
        `
        SELECT assistant_message_id, snapshot_json
        FROM runs
        WHERE response_id = $1 AND user_id = $2
        LIMIT 1
        `,
        [responseId, userId],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      const snapshot = parseJsonColumn<NormalizedAgentSnapshot>(row.snapshot_json);
      if (!snapshot) return undefined;
      return {
        assistantMessageId: row.assistant_message_id ?? randomUUID(),
        snapshot,
      };
    } catch (err) {
      throw mapDatabaseError(err, "getResponseSnapshot");
    }
  }

  async getPendingDirectEdit(
    responseId: string,
    userId: string,
  ): Promise<StoredPendingDirectEdit | undefined> {
    try {
      const result = await this.pool.query<{
        assistant_message_id: string | null;
        pending_edit_json: unknown;
        snapshot_json: unknown;
      }>(
        `
        SELECT assistant_message_id, pending_edit_json, snapshot_json
        FROM runs
        WHERE response_id = $1
          AND user_id = $2
          AND is_terminal = FALSE
          AND pending_edit_json IS NOT NULL
          AND COALESCE(pending_edit_json->>'submissionState', 'pending') = 'pending'
        LIMIT 1
        `,
        [responseId, userId],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      const metadata = parseJsonColumn<PendingDirectEditMetadata>(row.pending_edit_json);
      const snapshot = parseJsonColumn<NormalizedAgentSnapshot>(row.snapshot_json);
      if (!metadata || !snapshot) return undefined;
      if (getEffectiveDirectEditState(metadata) !== "pending") return undefined;
      return {
        metadata,
        assistantMessageId: row.assistant_message_id ?? randomUUID(),
        snapshot,
      };
    } catch (err) {
      throw mapDatabaseError(err, "getPendingDirectEdit");
    }
  }

  async getDirectEditRecord(
    responseId: string,
    userId: string,
  ): Promise<StoredDirectEditRecord | undefined> {
    try {
      const result = await this.pool.query<{
        assistant_message_id: string | null;
        pending_edit_json: unknown;
        snapshot_json: unknown;
        is_terminal: boolean;
      }>(
        `
        SELECT assistant_message_id, pending_edit_json, snapshot_json, is_terminal
        FROM runs
        WHERE response_id = $1 AND user_id = $2 AND pending_edit_json IS NOT NULL
        LIMIT 1
        `,
        [responseId, userId],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      const metadata = parseJsonColumn<PendingDirectEditMetadata>(row.pending_edit_json);
      const snapshot = parseJsonColumn<NormalizedAgentSnapshot>(row.snapshot_json);
      if (!metadata || !snapshot) return undefined;
      return {
        metadata,
        assistantMessageId: row.assistant_message_id ?? randomUUID(),
        snapshot,
        isTerminal: Boolean(row.is_terminal),
      };
    } catch (err) {
      throw mapDatabaseError(err, "getDirectEditRecord");
    }
  }

  async claimPendingDirectEditApproval(
    input: ClaimDirectEditApprovalInput,
  ): Promise<ClaimDirectEditApprovalResult> {
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);

      const lockedRes = await client.query<{
        assistant_message_id: string | null;
        is_terminal: boolean;
        pending_edit_json: unknown;
        snapshot_json: unknown;
      }>(
        `
        SELECT assistant_message_id, is_terminal, pending_edit_json, snapshot_json
        FROM runs
        WHERE response_id = $1 AND user_id = $2 AND conversation_id = $3
        FOR UPDATE
        `,
        [input.responseId, input.userId, input.conversationId],
      );
      const row = lockedRes.rows[0];
      if (!row || !row.pending_edit_json) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "not_found" };
      }

      const metadata = parseJsonColumn<PendingDirectEditMetadata>(row.pending_edit_json);
      const snapshot = parseJsonColumn<NormalizedAgentSnapshot>(row.snapshot_json);
      if (!metadata || !snapshot) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "not_found" };
      }

      const currentState = getEffectiveDirectEditState(metadata);
      if (currentState === "submitting" || currentState === "submission_uncertain") {
        await client.query("ROLLBACK");
        return { ok: false, reason: "submission_uncertain", currentState };
      }
      if (currentState === "submitted") {
        await client.query("ROLLBACK");
        return { ok: false, reason: "already_claimed", currentState };
      }
      const matchingInput = snapshot.pendingInputs.find(
        (item) => item.id === input.inputRequestId,
      );
      if (
        row.is_terminal ||
        snapshot.terminal ||
        currentState !== "pending" ||
        metadata.approvalRequestId !== input.inputRequestId ||
        !matchingInput ||
        matchingInput.kind !== "approval" ||
        matchingInput.status !== "pending"
      ) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "not_pending", currentState };
      }

      const now = new Date().toISOString();
      const nextMetadata: PendingDirectEditMetadata = {
        ...metadata,
        submissionState: "submitting",
        claimedAt: now,
        updatedAt: now,
      };
      const nextSnapshot: NormalizedAgentSnapshot = {
        ...snapshot,
        status: "in_progress",
        phase: "running",
        sequenceNumber: snapshot.sequenceNumber + 1,
        outputText: `Approved image edit with ${nextMetadata.editModel}. Submitting...`,
        pendingInputs: snapshot.pendingInputs.map((item) =>
          item.id === input.inputRequestId ? { ...item, status: "answered" as const } : item,
        ),
        stopped: false,
        terminal: false,
      };

      const updateRes = await client.query(
        `
        UPDATE runs
        SET status = $4,
            phase = $5,
            snapshot_json = $6::jsonb,
            pending_edit_json = $7::jsonb,
            updated_at = NOW()
        WHERE response_id = $1
          AND user_id = $2
          AND conversation_id = $3
          AND is_terminal = FALSE
          AND COALESCE(pending_edit_json->>'submissionState', 'pending') = 'pending'
        `,
        [
          input.responseId,
          input.userId,
          input.conversationId,
          nextSnapshot.status,
          nextSnapshot.phase,
          JSON.stringify(nextSnapshot),
          JSON.stringify(nextMetadata),
        ],
      );
      if ((updateRes.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "not_pending", currentState };
      }

      await client.query(
        `
        UPDATE messages
        SET text = $4, snapshot_json = $5::jsonb
        WHERE conversation_id = $1 AND user_id = $2 AND role = 'assistant' AND response_id = $3
        `,
        [
          input.conversationId,
          input.userId,
          input.responseId,
          nextSnapshot.outputText,
          JSON.stringify(nextSnapshot),
        ],
      );

      await client.query(
        `
        UPDATE conversations
        SET active_response_id = $3, updated_at = NOW()
        WHERE id = $1 AND user_id = $2
        `,
        [input.conversationId, input.userId, input.responseId],
      );

      await client.query("COMMIT");
      return {
        ok: true,
        assistantMessageId: row.assistant_message_id ?? randomUUID(),
        metadata: nextMetadata,
        snapshot: nextSnapshot,
      };
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "claimPendingDirectEditApproval");
    } finally {
      client?.release();
    }
  }

  async updateDirectEditSubmissionState(
    input: UpdateDirectEditStateInput,
  ): Promise<boolean> {
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);

      const lockedRes = await client.query<{
        pending_edit_json: unknown;
        is_terminal: boolean;
      }>(
        `
        SELECT pending_edit_json, is_terminal
        FROM runs
        WHERE response_id = $1 AND user_id = $2 AND conversation_id = $3
        FOR UPDATE
        `,
        [input.responseId, input.userId, input.conversationId],
      );
      const row = lockedRes.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        return false;
      }
      if (row.is_terminal && input.snapshot && !input.snapshot.terminal) {
        await client.query("ROLLBACK");
        return false;
      }
      const existingMetadata = parseJsonColumn<PendingDirectEditMetadata>(row.pending_edit_json);
      const baseMetadata = existingMetadata ?? input.metadata;
      if (!baseMetadata) {
        await client.query("ROLLBACK");
        return false;
      }
      const currentState = getEffectiveDirectEditState(existingMetadata);
      if (
        existingMetadata &&
        input.expectedStates &&
        !input.expectedStates.includes(currentState)
      ) {
        await client.query("ROLLBACK");
        return false;
      }

      const now = new Date().toISOString();
      const preservedFalRequestId =
        getValidFalRequestId(input.falRequestId) ??
        getValidFalRequestId(input.metadata?.falRequestId) ??
        getValidFalRequestId(existingMetadata?.falRequestId) ??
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
      if (!canApplyDirectEditMetadata(existingMetadata, nextMetadata)) {
        await client.query("ROLLBACK");
        return false;
      }

      if (input.snapshot) {
        const updateRes = await client.query(
          `
          UPDATE runs
          SET status = $4,
              phase = $5,
              error_code = $6,
              error_message = $7,
              snapshot_json = $8::jsonb,
              is_terminal = $9,
              pending_edit_json = $10::jsonb,
              updated_at = NOW()
          WHERE response_id = $1
            AND user_id = $2
            AND conversation_id = $3
            AND NOT (is_terminal = TRUE AND $9 = FALSE)
          `,
          [
            input.responseId,
            input.userId,
            input.conversationId,
            input.snapshot.status,
            input.snapshot.phase,
            input.snapshot.error?.code ?? null,
            input.snapshot.error?.message ?? null,
            JSON.stringify(input.snapshot),
            input.snapshot.terminal,
            JSON.stringify(nextMetadata),
          ],
        );
        if ((updateRes.rowCount ?? 0) === 0) {
          await client.query("ROLLBACK");
          return false;
        }
        await client.query(
          `
          UPDATE messages
          SET text = $4, snapshot_json = $5::jsonb
          WHERE conversation_id = $1 AND user_id = $2 AND role = 'assistant' AND response_id = $3
          `,
          [
            input.conversationId,
            input.userId,
            input.responseId,
            input.snapshot.outputText,
            JSON.stringify(input.snapshot),
          ],
        );
        await client.query(
          `
          UPDATE conversations
          SET active_response_id = $3, updated_at = NOW()
          WHERE id = $1 AND user_id = $2
          `,
          [
            input.conversationId,
            input.userId,
            input.snapshot.terminal ? null : input.snapshot.responseId,
          ],
        );
      } else {
        await client.query(
          `
          UPDATE runs
          SET pending_edit_json = $4::jsonb, updated_at = NOW()
          WHERE response_id = $1 AND user_id = $2 AND conversation_id = $3
          `,
          [input.responseId, input.userId, input.conversationId, JSON.stringify(nextMetadata)],
        );
      }

      await client.query("COMMIT");
      return true;
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "updateDirectEditSubmissionState");
    } finally {
      client?.release();
    }
  }

  async getArtifact(
    conversationId: string,
    userId: string,
    artifactId: string,
  ): Promise<StoredArtifactRecord | undefined> {
    try {
      const result = await this.pool.query<{
        artifact_json: unknown;
        demo_asset_key: string | null;
      }>(
        `
        SELECT artifact_json, demo_asset_key
        FROM artifacts
        WHERE conversation_id = $1 AND user_id = $2 AND id = $3
        LIMIT 1
        `,
        [conversationId, userId, artifactId],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      const artifact = parseJsonColumn<NormalizedArtifact>(row.artifact_json);
      if (!artifact) return undefined;
      return {
        artifact,
        ...(row.demo_asset_key ? { demoAssetKey: row.demo_asset_key } : {}),
      };
    } catch (err) {
      throw mapDatabaseError(err, "getArtifact");
    }
  }

  async upsertArtifact(
    conversationId: string,
    userId: string,
    artifact: NormalizedArtifact,
    demoAssetKey?: string,
  ): Promise<void> {
    try {
      await this.pool.query(
        `
        INSERT INTO artifacts (
          conversation_id, id, user_id, kind, media_type, produced_by,
          is_demo_sample, is_demo_placeholder, demo_category, demo_asset_key,
          artifact_json, created_at, updated_at
        )
        SELECT
          c.id, $2, c.user_id, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW(), NOW()
        FROM conversations c
        WHERE c.id = $1 AND c.user_id = $11
        ON CONFLICT (conversation_id, id) DO UPDATE SET
          kind = EXCLUDED.kind,
          media_type = EXCLUDED.media_type,
          produced_by = EXCLUDED.produced_by,
          is_demo_sample = EXCLUDED.is_demo_sample,
          is_demo_placeholder = EXCLUDED.is_demo_placeholder,
          demo_category = EXCLUDED.demo_category,
          demo_asset_key = COALESCE(EXCLUDED.demo_asset_key, artifacts.demo_asset_key),
          artifact_json = EXCLUDED.artifact_json,
          updated_at = NOW()
        WHERE artifacts.user_id = $11
        `,
        [
          conversationId,
          artifact.id,
          artifact.kind,
          artifact.mediaType ?? null,
          artifact.producedBy ?? null,
          Boolean(artifact.isDemoSample),
          Boolean(artifact.isDemoPlaceholder),
          artifact.demoCategory ?? null,
          demoAssetKey ?? null,
          JSON.stringify(artifact),
          userId,
        ],
      );
    } catch (err) {
      throw mapDatabaseError(err, "upsertArtifact");
    }
  }

  private async insertUploadAndPrune(
    client: QueryClient,
    upload: UploadedMediaRecord,
  ): Promise<void> {
    await client.query(
      `
      INSERT INTO media_uploads (
        id, conversation_id, user_id, media_type, mime_type,
        filename, size_bytes, content_bytes, preview_url, fal_storage_url, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      `,
      [
        upload.id,
        upload.conversationId,
        upload.userId,
        upload.mediaType,
        upload.mimeType,
        upload.filename,
        upload.sizeBytes,
        upload.buffer,
        upload.previewUrl,
        upload.falStorageUrl ?? null,
        upload.createdAt,
      ],
    );

    const refRows = await client.query<{ attachments_json: unknown }>(
      `
      SELECT attachments_json
      FROM messages
      WHERE conversation_id = $1 AND user_id = $2 AND attachments_json IS NOT NULL
      `,
      [upload.conversationId, upload.userId],
    );
    const referencedUploadIds = new Set<string>([upload.id]);
    for (const row of refRows.rows) {
      const attachments = parseJsonColumn<ChatMessageRecord["attachments"]>(row.attachments_json);
      if (!attachments) continue;
      for (const att of attachments) {
        if (att.kind === "upload" && att.id) {
          referencedUploadIds.add(att.id);
        }
      }
    }

    const keepIds = Array.from(referencedUploadIds);
    await client.query(
      `
      DELETE FROM media_uploads
      WHERE conversation_id = $1
        AND user_id = $2
        AND NOT (id = ANY($3::text[]))
        AND id NOT IN (
          SELECT id FROM media_uploads
          WHERE conversation_id = $1
            AND user_id = $2
            AND NOT (id = ANY($3::text[]))
          ORDER BY created_at DESC
          LIMIT 20
        )
      `,
      [upload.conversationId, upload.userId, keepIds],
    );
  }

  async saveUpload(upload: UploadedMediaRecord): Promise<void> {
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);

      const ownerCheck = await client.query<{ id: string }>(
        "SELECT id FROM conversations WHERE id = $1 AND user_id = $2 LIMIT 1",
        [upload.conversationId, upload.userId],
      );
      if (ownerCheck.rows.length === 0) {
        await client.query("ROLLBACK");
        return;
      }

      await this.insertUploadAndPrune(client, upload);
      await client.query("COMMIT");
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "saveUpload");
    } finally {
      client?.release();
    }
  }

  async saveUploadWithQuota(
    upload: UploadedMediaRecord,
    maxUserUploadStorageBytes: number,
  ): Promise<SaveUploadResult> {
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);
      await client.query("SELECT pg_advisory_xact_lock(hashtext('upload:' || $1))", [upload.userId]);

      const ownerCheck = await client.query<{ id: string }>(
        "SELECT id FROM conversations WHERE id = $1 AND user_id = $2 LIMIT 1",
        [upload.conversationId, upload.userId],
      );
      if (ownerCheck.rows.length === 0) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "CONVERSATION_NOT_FOUND" };
      }

      // Intentionally conservative: do not prune unreferenced uploads before quota rejection,
      // because recent unattached uploads may still be staged in a user's composer bar and
      // deleting them here risks data loss or concurrent upload races.
      const sumResult = await client.query<{ total: string | number }>(
        "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM media_uploads WHERE user_id = $1",
        [upload.userId],
      );
      const currentTotal = Number(sumResult.rows[0]?.total ?? 0);
      if (currentTotal + upload.sizeBytes > maxUserUploadStorageBytes) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "STORAGE_QUOTA_EXCEEDED" };
      }

      await this.insertUploadAndPrune(client, upload);
      await client.query("COMMIT");
      return { ok: true };
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "saveUploadWithQuota");
    } finally {
      client?.release();
    }
  }

  async getUpload(
    conversationId: string,
    userId: string,
    uploadId: string,
  ): Promise<UploadedMediaRecord | undefined> {
    try {
      const result = await this.pool.query<{
        id: string;
        conversation_id: string;
        user_id: string;
        media_type: "image" | "video";
        mime_type: string;
        filename: string;
        size_bytes: number;
        content_bytes: Buffer;
        preview_url: string;
        fal_storage_url: string | null;
        created_at: Date | string;
      }>(
        `
        SELECT id, conversation_id, user_id, media_type, mime_type, filename,
               size_bytes, content_bytes, preview_url, fal_storage_url, created_at
        FROM media_uploads
        WHERE conversation_id = $1 AND user_id = $2 AND id = $3
        LIMIT 1
        `,
        [conversationId, userId, uploadId],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      return {
        id: row.id,
        conversationId: row.conversation_id,
        userId: row.user_id,
        mediaType: row.media_type,
        mimeType: row.mime_type,
        filename: row.filename,
        sizeBytes: Number(row.size_bytes),
        buffer: Buffer.isBuffer(row.content_bytes)
          ? row.content_bytes
          : Buffer.from(row.content_bytes),
        previewUrl: row.preview_url,
        ...(row.fal_storage_url ? { falStorageUrl: row.fal_storage_url } : {}),
        createdAt: toIso(row.created_at),
      };
    } catch (err) {
      throw mapDatabaseError(err, "getUpload");
    }
  }

  async getUserUploadTotalBytes(userId: string): Promise<number> {
    try {
      const result = await this.pool.query<{ total: string | number }>(
        "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM media_uploads WHERE user_id = $1",
        [userId],
      );
      return Number(result.rows[0]?.total ?? 0);
    } catch (err) {
      throw mapDatabaseError(err, "getUserUploadTotalBytes");
    }
  }

  async setUploadFalUrl(
    conversationId: string,
    userId: string,
    uploadId: string,
    falStorageUrl: string,
  ): Promise<void> {
    try {
      await this.pool.query(
        `
        UPDATE media_uploads
        SET fal_storage_url = $4
        WHERE conversation_id = $1 AND user_id = $2 AND id = $3
        `,
        [conversationId, userId, uploadId, falStorageUrl],
      );
    } catch (err) {
      throw mapDatabaseError(err, "setUploadFalUrl");
    }
  }

  async saveGeneratedAsset(asset: StoredGeneratedAsset): Promise<void> {
    try {
      await this.pool.query(
        `
        INSERT INTO generated_assets (
          conversation_id, artifact_id, file_index, user_id,
          mime_type, size_bytes, content_bytes, created_at
        )
        SELECT c.id, $2, $3, c.user_id, $4, $5, $6, $7
        FROM conversations c
        WHERE c.id = $1 AND c.user_id = $8
        ON CONFLICT (conversation_id, artifact_id, file_index) DO UPDATE SET
          mime_type = EXCLUDED.mime_type,
          size_bytes = EXCLUDED.size_bytes,
          content_bytes = EXCLUDED.content_bytes
        WHERE generated_assets.user_id = $8
        `,
        [
          asset.conversationId,
          asset.artifactId,
          asset.fileIndex,
          asset.mimeType,
          asset.sizeBytes,
          asset.buffer,
          asset.createdAt,
          asset.userId,
        ],
      );
    } catch (err) {
      throw mapDatabaseError(err, "saveGeneratedAsset");
    }
  }

  async getGeneratedAsset(
    conversationId: string,
    userId: string,
    artifactId: string,
    fileIndex = 0,
  ): Promise<StoredGeneratedAsset | undefined> {
    try {
      const result = await this.pool.query<{
        conversation_id: string;
        artifact_id: string;
        file_index: number;
        user_id: string;
        mime_type: string;
        size_bytes: number;
        content_bytes: Buffer;
        created_at: Date | string;
      }>(
        `
        SELECT conversation_id, artifact_id, file_index, user_id,
               mime_type, size_bytes, content_bytes, created_at
        FROM generated_assets
        WHERE conversation_id = $1 AND user_id = $2 AND artifact_id = $3 AND file_index = $4
        LIMIT 1
        `,
        [conversationId, userId, artifactId, fileIndex],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      return {
        conversationId: row.conversation_id,
        artifactId: row.artifact_id,
        fileIndex: Number(row.file_index),
        userId: row.user_id,
        mimeType: row.mime_type,
        sizeBytes: Number(row.size_bytes),
        buffer: Buffer.isBuffer(row.content_bytes)
          ? row.content_bytes
          : Buffer.from(row.content_bytes),
        createdAt: toIso(row.created_at),
      };
    } catch (err) {
      throw mapDatabaseError(err, "getGeneratedAsset");
    }
  }

  async listActiveLiveRuns(userId: string): Promise<ActiveLiveRunSummary[]> {
    try {
      const result = await this.pool.query<{
        conversation_id: string;
        response_id: string;
        provider: "fal" | "cloudflare" | "demo";
        status: string;
        phase: string | null;
        updated_at: Date | string;
      }>(
        `
        SELECT c.id AS conversation_id, r.response_id, r.provider, r.status, r.phase, r.updated_at
        FROM conversations c
        INNER JOIN runs r ON r.response_id = c.active_response_id
        WHERE c.user_id = $1
          AND c.mode = 'live'
          AND c.active_response_id IS NOT NULL
          AND r.user_id = $1
          AND r.is_terminal = FALSE
          AND r.status IN ('queued', 'in_progress')
          AND COALESCE(r.phase, '') <> 'waiting_for_input'
        `,
        [userId],
      );
      return result.rows.map((row) => ({
        conversationId: row.conversation_id,
        responseId: row.response_id,
        provider: row.provider,
        status: row.status,
        phase: row.phase,
        updatedAt: toIso(row.updated_at),
      }));
    } catch (err) {
      throw mapDatabaseError(err, "listActiveLiveRuns");
    }
  }

  async countActiveLiveRuns(
    userId: string,
    options: CountActiveLiveRunsOptions = {},
  ): Promise<number> {
    if (options.reservationStaleBeforeIso) {
      let client;
      try {
        client = await this.pool.connect();
        await client.query("BEGIN");
        await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);
        // Reuse the same per-user advisory lock key as reserveLiveGenerationSlot to serialize
        // cross-instance active-slot checks without deadlocks or daily-quota double-counting.
        await client.query("SELECT pg_advisory_xact_lock(hashtext('quota:' || $1))", [userId]);

        const activeRunRes = await client.query<{ total: string | number }>(
          `
          SELECT COUNT(*) AS total
          FROM conversations c
          WHERE c.user_id = $1
            AND c.mode = 'live'
            AND c.active_response_id IS NOT NULL
            AND ($2::text IS NULL OR c.active_response_id <> $2)
            AND EXISTS (
              SELECT 1 FROM runs r
              WHERE r.response_id = c.active_response_id
                AND r.user_id = $1
                AND r.is_terminal = FALSE
                AND r.status IN ('queued', 'in_progress')
                AND COALESCE(r.phase, '') <> 'waiting_for_input'
                AND ($3::timestamptz IS NULL OR r.updated_at >= $3)
            )
          `,
          [userId, options.excludeResponseId ?? null, options.staleBeforeIso ?? null],
        );
        const activeReservationRes = await client.query<{ total: string | number }>(
          `
          SELECT COUNT(*) AS total
          FROM usage_ledger
          WHERE user_id = $1 AND status = 'reserved' AND created_at >= $2
          `,
          [userId, options.reservationStaleBeforeIso],
        );
        await client.query("COMMIT");
        return (
          Number(activeRunRes.rows[0]?.total ?? 0) +
          Number(activeReservationRes.rows[0]?.total ?? 0)
        );
      } catch (err) {
        if (client) {
          await client.query("ROLLBACK").catch(() => undefined);
        }
        throw mapDatabaseError(err, "countActiveLiveRuns");
      } finally {
        client?.release();
      }
    }

    // Fast indexed single-statement lookups intentionally omit BEGIN/COMMIT round-trips to
    // preserve Neon transaction-pool latency (blanket client query_timeout is also omitted).
    try {
      const result = await this.pool.query<{ total: string | number }>(
        `
        SELECT COUNT(*) AS total
        FROM conversations c
        WHERE c.user_id = $1
          AND c.mode = 'live'
          AND c.active_response_id IS NOT NULL
          AND ($2::text IS NULL OR c.active_response_id <> $2)
          AND EXISTS (
            SELECT 1 FROM runs r
            WHERE r.response_id = c.active_response_id
              AND r.user_id = $1
              AND r.is_terminal = FALSE
              AND r.status IN ('queued', 'in_progress')
              AND COALESCE(r.phase, '') <> 'waiting_for_input'
              AND ($3::timestamptz IS NULL OR r.updated_at >= $3)
          )
        `,
        [userId, options.excludeResponseId ?? null, options.staleBeforeIso ?? null],
      );
      return Number(result.rows[0]?.total ?? 0);
    } catch (err) {
      throw mapDatabaseError(err, "countActiveLiveRuns");
    }
  }

  async countDailyLiveGenerations(userId: string): Promise<number> {
    try {
      const utcDayStart = new Date();
      utcDayStart.setUTCHours(0, 0, 0, 0);
      const reservationStaleCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const result = await this.pool.query<{ total: string | number }>(
        `
        SELECT COUNT(*) AS total
        FROM usage_ledger
        WHERE user_id = $1
          AND (
            (status = 'committed' AND created_at >= $2)
            OR (status = 'reserved' AND created_at >= $3)
          )
        `,
        [userId, utcDayStart.toISOString(), reservationStaleCutoff],
      );
      return Number(result.rows[0]?.total ?? 0);
    } catch (err) {
      throw mapDatabaseError(err, "countDailyLiveGenerations");
    }
  }

  async reserveLiveGenerationSlot(
    input: ReserveLiveGenerationInput,
  ): Promise<ReserveLiveGenerationResult> {
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);
      await client.query("SELECT pg_advisory_xact_lock(hashtext('quota:' || $1))", [input.userId]);

      const activeRunRes = await client.query<{ total: string | number }>(
        `
        SELECT COUNT(*) AS total
        FROM conversations c
        WHERE c.user_id = $1
          AND c.mode = 'live'
          AND c.active_response_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM runs r
            WHERE r.response_id = c.active_response_id
              AND r.user_id = $1
              AND r.is_terminal = FALSE
              AND r.status IN ('queued', 'in_progress')
              AND COALESCE(r.phase, '') <> 'waiting_for_input'
              AND r.updated_at >= $2
          )
        `,
        [input.userId, input.staleBeforeIso],
      );
      const activeRuns = Number(activeRunRes.rows[0]?.total ?? 0);

      const activeReservationRes = await client.query<{ total: string | number }>(
        `
        SELECT COUNT(*) AS total
        FROM usage_ledger
        WHERE user_id = $1 AND status = 'reserved' AND created_at >= $2
        `,
        [input.userId, input.reservationStaleBeforeIso],
      );
      const activeReservations = Number(activeReservationRes.rows[0]?.total ?? 0);

      if (activeRuns + activeReservations >= input.maxConcurrentLiveRuns) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "CONCURRENT_GENERATION_LIMIT" };
      }

      const utcDayStart = new Date();
      utcDayStart.setUTCHours(0, 0, 0, 0);
      const dailyRes = await client.query<{ total: string | number }>(
        `
        SELECT COUNT(*) AS total
        FROM usage_ledger
        WHERE user_id = $1
          AND (
            (status = 'committed' AND created_at >= $2)
            OR (status = 'reserved' AND created_at >= $3)
          )
        `,
        [input.userId, utcDayStart.toISOString(), input.reservationStaleBeforeIso],
      );
      const usedToday = Number(dailyRes.rows[0]?.total ?? 0);
      if (usedToday >= input.dailyLiveLimit) {
        await client.query("ROLLBACK");
        return { ok: false, reason: "DAILY_QUOTA_EXCEEDED" };
      }

      const reservationId = randomUUID();
      await client.query(
        `
        INSERT INTO usage_ledger (
          id, user_id, conversation_id, response_id, provider, model_id, status, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'reserved', NOW())
        `,
        [
          reservationId,
          input.userId,
          input.conversationId,
          `res_${reservationId}`,
          input.provider,
          input.modelId,
        ],
      );

      await client.query("COMMIT");
      return { ok: true, reservationId, usedToday: usedToday + 1 };
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "reserveLiveGenerationSlot");
    } finally {
      client?.release();
    }
  }

  async commitLiveGenerationReservation(
    reservationId: string,
    userId: string,
    responseId: string,
  ): Promise<void> {
    try {
      await this.pool.query(
        `
        UPDATE usage_ledger
        SET status = 'committed', response_id = $3
        WHERE id = $1 AND user_id = $2
        `,
        [reservationId, userId, responseId],
      );
    } catch (err) {
      throw mapDatabaseError(err, "commitLiveGenerationReservation");
    }
  }

  async releaseLiveGenerationReservation(reservationId: string, userId: string): Promise<void> {
    try {
      await this.pool.query(
        `
        UPDATE usage_ledger
        SET status = 'released'
        WHERE id = $1 AND user_id = $2 AND status = 'reserved'
        `,
        [reservationId, userId],
      );
    } catch (err) {
      throw mapDatabaseError(err, "releaseLiveGenerationReservation");
    }
  }

  async recordLiveGenerationUsage(entry: UsageLedgerInput): Promise<void> {
    try {
      await this.pool.query(
        `
        INSERT INTO usage_ledger (id, user_id, conversation_id, response_id, provider, model_id, status, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, 'committed', NOW())
        `,
        [randomUUID(), entry.userId, entry.conversationId, entry.responseId, entry.provider, entry.modelId],
      );
    } catch (err) {
      throw mapDatabaseError(err, "recordLiveGenerationUsage");
    }
  }

  async delete(id: string, userId: string): Promise<"deleted" | "forbidden" | "not_found"> {
    // Wrap cascading delete in a transaction with SET LOCAL statement_timeout so multi-table
    // cascade work is bounded server-side and owner verification is atomic with deletion.
    let client;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      await setLocalStatementTimeout(client, DEFAULT_STATEMENT_TIMEOUT_MS);

      const ownerResult = await client.query<{ user_id: string }>(
        "SELECT user_id FROM conversations WHERE id = $1 LIMIT 1",
        [id],
      );
      const ownerRow = ownerResult.rows[0];
      if (!ownerRow) {
        await client.query("ROLLBACK");
        return "not_found";
      }
      if (ownerRow.user_id !== userId) {
        await client.query("ROLLBACK");
        return "forbidden";
      }

      const result = await client.query(
        "DELETE FROM conversations WHERE id = $1 AND user_id = $2",
        [id, userId],
      );
      await client.query("COMMIT");
      return (result.rowCount ?? 0) > 0 ? "deleted" : "not_found";
    } catch (err) {
      if (client) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw mapDatabaseError(err, "deleteConversation");
    } finally {
      client?.release();
    }
  }
}
