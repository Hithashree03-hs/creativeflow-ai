import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import type { AgentClient, AgentRequest } from "@fal-ai/client";
import type { QueryResult, QueryResultRow } from "pg";
import { z, ZodError } from "zod";
import { createApp } from "../src/app.js";
import { env, MAX_EVALUATOR_ACCOUNTS, parseBackendEnv, parseEvaluatorAccountsJson } from "../src/config/env.js";
import { formatSafeMigrationError, MIGRATION_ADVISORY_LOCK_KEY, runMigrations } from "../src/db/migrate.js";
import {
  createNeonPool,
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  preparePoolConnectionOptions,
  setLocalLockTimeout,
  setLocalStatementTimeout,
  type DatabasePool,
  type PooledConnection,
} from "../src/db/pool.js";
import { MAX_MESSAGE_ATTACHMENTS, sendMessageSchema } from "../src/routes/conversations.js";
import { createUploadInFlightTracker, detectUploadedMediaType } from "../src/routes/media.js";
import {
  answerSchema,
  MAX_CLARIFICATION_ANSWERS,
  MAX_SELECTED_OPTION_IDS,
} from "../src/routes/responses.js";
import { createMediaSigningService } from "../src/utils/mediaSigning.js";
import { createAuthService, startSessionCleanupScheduler } from "../src/services/authService.js";
import { createCloudflareImageService } from "../src/services/cloudflareImage.js";
import { createDemoAgentService } from "../src/services/demoAgent.js";
import { createFalAgentService, createSingleAttemptFalSubscribe } from "../src/services/falAgent.js";
import { PostgresAuthStore, PostgresConversationStore } from "../src/services/postgresStore.js";
import {
  canApplyDirectEditMetadata,
  InMemoryAuthStore,
  InMemoryConversationStore,
  mergeDirectEditMetadata,
} from "../src/services/sessionStore.js";
import { redactSecrets } from "../src/utils/redact.js";
import { seedAndLoginTestEvaluator } from "./testHelpers.js";

const VALID_PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const VALID_PNG_BASE64 = Buffer.from(VALID_PNG_BYTES).toString("base64");

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const chunk of raw.split("\n\n")) {
    const trimmed = chunk.trim();
    if (!trimmed || trimmed.startsWith(":")) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: JSON.parse(dataLines.join("\n")) as Record<string, unknown> });
    }
  }
  return frames;
}

/**
 * Lightweight stateful in-process PostgreSQL simulator specifically verifying the SQL
 * statements, foreign-key cascades, transactions, migrations, and restart survival
 * of PostgresAuthStore & PostgresConversationStore without needing a live database server.
 */
class FakeNeonPool implements DatabasePool {
  readonly migrations = new Map<string, { version: string; applied_at: Date }>();
  readonly users = new Map<string, Record<string, unknown>>();
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly conversations = new Map<string, Record<string, unknown>>();
  readonly messages = new Map<string, Record<string, unknown>>();
  readonly runs = new Map<string, Record<string, unknown>>();
  readonly mediaUploads = new Map<string, Record<string, unknown>>();
  readonly artifacts = new Map<string, Record<string, unknown>>();
  readonly generatedAssets = new Map<string, Record<string, unknown>>();
  readonly usageLedger = new Map<string, Record<string, unknown>>();
  readonly recordedSql: Array<{ sql: string; values: unknown[] }> = [];
  private msgSeq = 0;
  private readonly advisoryLocks = new Map<string, Promise<void>>();
  simulateConnectionFailure = false;

  private async acquireAdvisoryLock(
    heldLocks: Map<string, () => void>,
    key: string,
  ): Promise<void> {
    if (heldLocks.has(key)) return;
    while (this.advisoryLocks.has(key)) {
      await this.advisoryLocks.get(key);
    }
    let releaseFn!: () => void;
    const waitPromise = new Promise<void>((resolve) => {
      releaseFn = () => {
        if (this.advisoryLocks.get(key) === waitPromise) {
          this.advisoryLocks.delete(key);
        }
        resolve();
      };
    });
    this.advisoryLocks.set(key, waitPromise);
    heldLocks.set(key, releaseFn);
  }

  private releaseAdvisoryLocks(heldLocks: Map<string, () => void>): void {
    for (const releaseFn of heldLocks.values()) {
      releaseFn();
    }
    heldLocks.clear();
  }

  async connect(): Promise<PooledConnection> {
    if (this.simulateConnectionFailure) {
      const err = new Error("connect ECONNREFUSED 127.0.0.1:5432") as Error & { code?: string };
      err.code = "ECONNREFUSED";
      throw err;
    }
    const heldLocks = new Map<string, () => void>();
    return {
      query: async (text, values) => {
        const result = await this.query(text, values, heldLocks);
        const normalized = text.replace(/\s+/g, " ").trim().toUpperCase();
        if (normalized === "COMMIT" || normalized === "ROLLBACK") {
          this.releaseAdvisoryLocks(heldLocks);
        }
        return result;
      },
      release: () => {
        this.releaseAdvisoryLocks(heldLocks);
      },
    };
  }

  async end(): Promise<void> {
    // No-op in mock
  }

  async query<R extends QueryResultRow = Record<string, unknown>>(
    text: string,
    values: unknown[] = [],
    heldLocks?: Map<string, () => void>,
  ): Promise<QueryResult<R>> {
    if (this.simulateConnectionFailure) {
      const err = new Error("connect ECONNREFUSED 127.0.0.1:5432") as Error & { code?: string };
      err.code = "ECONNREFUSED";
      throw err;
    }

    const sql = text.replace(/\s+/g, " ").trim();
    this.recordedSql.push({ sql, values });
    const makeResult = (rows: Record<string, unknown>[], rowCount = rows.length): QueryResult<R> =>
      ({
        rows: rows as R[],
        rowCount,
        command: "",
        oid: 0,
        fields: [],
      }) as QueryResult<R>;

    if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
      const lockScope = sql.includes("'upload:'")
        ? `upload:${values[0]}`
        : sql.includes("'quota:'")
          ? `quota:${values[0]}`
          : String(values[0] ?? "").includes("evaluator_sync")
            ? `evaluator_sync:${String(values[0])}`
            : `migration:${String(values[0] ?? "default")}`;
      if (heldLocks) {
        await this.acquireAdvisoryLock(heldLocks, lockScope);
      }
      return makeResult([{ pg_advisory_xact_lock: "" }], 1);
    }

    if (sql.startsWith("SET LOCAL ")) {
      return makeResult([], 0);
    }

    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql === "SELECT 1") {
      return makeResult([], 0);
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS") || sql.startsWith("ALTER TABLE ")) {
      return makeResult([], 0);
    }
    if (sql === "SELECT version FROM schema_migrations") {
      return makeResult(Array.from(this.migrations.values()));
    }
    if (sql.startsWith("INSERT INTO schema_migrations")) {
      const version = String(values[0]);
      if (!this.migrations.has(version)) {
        this.migrations.set(version, { version, applied_at: new Date() });
      }
      return makeResult([], 1);
    }

    if (sql.includes("FROM users WHERE username = ANY($1::text[]) OR id = ANY($2::text[])")) {
      const usernames = new Set((values[0] as string[]).map((u) => String(u)));
      const ids = new Set((values[1] as string[]).map((id) => String(id)));
      const rows = Array.from(this.users.values()).filter(
        (u) => usernames.has(String(u.username)) || ids.has(String(u.id)),
      );
      return makeResult(rows);
    }
    if (sql.startsWith("UPDATE users SET username = $2")) {
      const [id, username, displayName, passwordHash, role, dailyLiveLimit, isActive] = values;
      const existing = this.users.get(String(id));
      if (!existing) return makeResult([], 0);
      existing.username = username;
      existing.display_name = displayName;
      existing.password_hash = passwordHash;
      existing.role = role;
      existing.daily_live_limit = dailyLiveLimit;
      existing.is_active = isActive;
      existing.updated_at = new Date();
      return makeResult([{ id: existing.id }], 1);
    }
    if (sql.startsWith("INSERT INTO users")) {
      const [id, username, displayName, passwordHash, role, dailyLiveLimit, isActive] = values;
      const existingByUsername = Array.from(this.users.values()).find(
        (u) => u.username === username,
      );
      const effectiveId = existingByUsername ? (existingByUsername.id as string) : String(id);
      this.users.set(effectiveId, {
        id: effectiveId,
        username,
        display_name: displayName,
        password_hash: passwordHash,
        role,
        daily_live_limit: dailyLiveLimit,
        is_active: isActive,
        created_at: existingByUsername?.created_at ?? new Date(),
        updated_at: new Date(),
      });
      return makeResult([{ id: effectiveId }], 1);
    }
    if (sql.startsWith("UPDATE users SET is_active = FALSE")) {
      const configured = new Set((values[0] as string[]).map((u) => String(u)));
      const disabledIds: string[] = [];
      for (const user of this.users.values()) {
        if (!configured.has(String(user.username)) && user.is_active === true) {
          user.is_active = false;
          user.updated_at = new Date();
          disabledIds.push(String(user.id));
        }
      }
      return makeResult(
        disabledIds.map((id) => ({ id })),
        disabledIds.length,
      );
    }
    if (sql.includes("FROM users WHERE username = $1")) {
      const row = Array.from(this.users.values()).find((u) => u.username === values[0]);
      return makeResult(row ? [row] : []);
    }
    if (sql.includes("FROM users WHERE id = $1")) {
      const row = this.users.get(String(values[0]));
      return makeResult(row ? [row] : []);
    }
    if (sql.includes("FROM users WHERE is_active = TRUE")) {
      const total = Array.from(this.users.values()).filter((u) => u.is_active === true).length;
      return makeResult([{ total }]);
    }

    if (sql.startsWith("INSERT INTO sessions")) {
      const [id, userId, tokenHash, expiresAt] = values;
      const row = {
        id,
        user_id: userId,
        token_hash: tokenHash,
        expires_at: new Date(String(expiresAt)),
        revoked_at: null,
        created_at: new Date(),
        last_seen_at: new Date(),
      };
      this.sessions.set(String(tokenHash), row);
      return makeResult([row], 1);
    }
    if (sql.includes("FROM sessions s INNER JOIN users u ON u.id = s.user_id")) {
      const session = this.sessions.get(String(values[0]));
      if (!session || session.revoked_at !== null) return makeResult([]);
      if ((session.expires_at as Date).getTime() <= Date.now()) return makeResult([]);
      const user = this.users.get(String(session.user_id));
      if (!user || user.is_active !== true) return makeResult([]);
      return makeResult([
        {
          ...session,
          username: user.username,
          display_name: user.display_name,
          role: user.role,
          daily_live_limit: user.daily_live_limit,
          is_active: user.is_active,
        },
      ]);
    }
    if (sql.startsWith("UPDATE sessions SET last_seen_at")) {
      return makeResult([], 1);
    }
    if (sql.startsWith("UPDATE sessions SET revoked_at = NOW() WHERE token_hash = $1")) {
      const session = this.sessions.get(String(values[0]));
      if (!session || session.revoked_at !== null) return makeResult([], 0);
      session.revoked_at = new Date();
      return makeResult([], 1);
    }
    if (sql.startsWith("UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1")) {
      let count = 0;
      for (const s of this.sessions.values()) {
        if (s.user_id === values[0] && s.revoked_at === null) {
          s.revoked_at = new Date();
          count += 1;
        }
      }
      return makeResult([], count);
    }
    if (sql.startsWith("UPDATE sessions SET revoked_at = NOW() WHERE user_id = ANY($1::text[])")) {
      const targetUserIds = new Set((values[0] as string[]).map((id) => String(id)));
      let count = 0;
      for (const s of this.sessions.values()) {
        if (targetUserIds.has(String(s.user_id)) && s.revoked_at === null) {
          s.revoked_at = new Date();
          count += 1;
        }
      }
      return makeResult([], count);
    }

    if (sql.startsWith("INSERT INTO conversations")) {
      const [id, userId, mode, provider, falConvId, title, categoryHint] = values;
      const now = new Date();
      const row = {
        id,
        user_id: userId,
        mode,
        provider,
        fal_conversation_id: falConvId,
        title,
        category_hint: categoryHint,
        active_response_id: null,
        last_message_preview: null,
        message_count: 0,
        created_at: now,
        updated_at: now,
      };
      this.conversations.set(String(id), row);
      return makeResult([row], 1);
    }
    if (sql === "SELECT user_id FROM conversations WHERE id = $1 LIMIT 1") {
      const conv = this.conversations.get(String(values[0]));
      return makeResult(conv ? [{ user_id: conv.user_id }] : []);
    }
    if (sql === "SELECT id FROM conversations WHERE id = $1 AND user_id = $2 LIMIT 1") {
      const conv = this.conversations.get(String(values[0]));
      return makeResult(conv && conv.user_id === values[1] ? [{ id: conv.id }] : []);
    }
    if (sql === "SELECT fal_conversation_id FROM conversations WHERE id = $1 AND user_id = $2 LIMIT 1") {
      const conv = this.conversations.get(String(values[0]));
      return makeResult(
        conv && conv.user_id === values[1]
          ? [{ fal_conversation_id: conv.fal_conversation_id }]
          : [],
      );
    }
    if (sql.includes("FROM conversations WHERE id = $1 AND user_id = $2 LIMIT 1")) {
      const conv = this.conversations.get(String(values[0]));
      return makeResult(conv && conv.user_id === values[1] ? [conv] : []);
    }
    if (sql.includes("FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC")) {
      const rows = Array.from(this.conversations.values())
        .filter((c) => c.user_id === values[0])
        .sort((a, b) => (b.updated_at as Date).getTime() - (a.updated_at as Date).getTime());
      return makeResult(rows);
    }
    if (sql.startsWith("UPDATE conversations SET fal_conversation_id = $3")) {
      const conv = this.conversations.get(String(values[0]));
      if (conv && conv.user_id === values[1]) {
        conv.fal_conversation_id = values[2];
        conv.updated_at = new Date();
      }
      return makeResult([], conv ? 1 : 0);
    }
    if (sql.startsWith("UPDATE conversations SET title")) {
      const conv = this.conversations.get(String(values[0]));
      if (conv && conv.user_id === values[1]) {
        conv.title = values[2];
        conv.updated_at = new Date();
      }
      return makeResult([], conv ? 1 : 0);
    }
    if (sql.startsWith("UPDATE conversations SET category_hint")) {
      const conv = this.conversations.get(String(values[0]));
      if (conv && conv.user_id === values[1]) {
        conv.category_hint = values[2];
        conv.updated_at = new Date();
      }
      return makeResult([], conv ? 1 : 0);
    }
    if (sql.startsWith("UPDATE conversations SET active_response_id")) {
      const conv = this.conversations.get(String(values[0]));
      if (conv && conv.user_id === values[1]) {
        conv.active_response_id = values[2];
        conv.updated_at = new Date();
      }
      return makeResult([], conv ? 1 : 0);
    }
    if (sql.startsWith("UPDATE conversations SET message_count = message_count + 1, last_message_preview")) {
      const conv = this.conversations.get(String(values[0]));
      if (conv && conv.user_id === values[1]) {
        conv.message_count = Number(conv.message_count) + 1;
        conv.last_message_preview = values[2];
        conv.updated_at = new Date();
      }
      return makeResult([], conv ? 1 : 0);
    }
    if (sql.startsWith("UPDATE conversations SET message_count = message_count + 1 WHERE")) {
      const conv = this.conversations.get(String(values[0]));
      if (conv && conv.user_id === values[1]) {
        conv.message_count = Number(conv.message_count) + 1;
      }
      return makeResult([], conv ? 1 : 0);
    }
    if (sql.startsWith("UPDATE conversations SET fal_conversation_id = COALESCE")) {
      const conv = this.conversations.get(String(values[0]));
      if (conv && conv.user_id === values[1]) {
        conv.fal_conversation_id = conv.fal_conversation_id ?? values[2];
        conv.active_response_id = values[3];
        conv.last_message_preview = values[4] ?? conv.last_message_preview;
        conv.updated_at = new Date();
      }
      return makeResult([], conv ? 1 : 0);
    }
    if (sql.startsWith("DELETE FROM conversations WHERE id = $1 AND user_id = $2")) {
      const conv = this.conversations.get(String(values[0]));
      if (!conv || conv.user_id !== values[1]) return makeResult([], 0);
      this.conversations.delete(String(values[0]));
      for (const [k, v] of this.messages) if (v.conversation_id === values[0]) this.messages.delete(k);
      for (const [k, v] of this.runs) if (v.conversation_id === values[0]) this.runs.delete(k);
      for (const [k, v] of this.mediaUploads) if (v.conversation_id === values[0]) this.mediaUploads.delete(k);
      for (const [k, v] of this.artifacts) if (v.conversation_id === values[0]) this.artifacts.delete(k);
      for (const [k, v] of this.generatedAssets) if (v.conversation_id === values[0]) this.generatedAssets.delete(k);
      for (const l of this.usageLedger.values()) {
        if (l.conversation_id === values[0]) l.conversation_id = null;
      }
      return makeResult([], 1);
    }

    if (sql.startsWith("INSERT INTO messages") && values.length === 10) {
      const [id, convId, userId, role, msgText, aspectRatio, attachmentsJson, responseId, snapshotJson, createdAt] =
        values;
      this.msgSeq += 1;
      this.messages.set(String(id), {
        id,
        conversation_id: convId,
        user_id: userId,
        seq: this.msgSeq,
        role,
        text: msgText,
        aspect_ratio: aspectRatio,
        attachments_json: attachmentsJson ? JSON.parse(String(attachmentsJson)) : null,
        response_id: responseId,
        snapshot_json: snapshotJson ? JSON.parse(String(snapshotJson)) : null,
        created_at: new Date(String(createdAt)),
      });
      return makeResult([], 1);
    }
    if (sql.startsWith("INSERT INTO messages") && values.length === 6) {
      const [id, convId, userId, msgText, responseId, snapshotJson] = values;
      this.msgSeq += 1;
      this.messages.set(String(id), {
        id,
        conversation_id: convId,
        user_id: userId,
        seq: this.msgSeq,
        role: "assistant",
        text: msgText,
        aspect_ratio: null,
        attachments_json: null,
        response_id: responseId,
        snapshot_json: JSON.parse(String(snapshotJson)),
        created_at: new Date(),
      });
      return makeResult([], 1);
    }
    if (sql.startsWith("UPDATE messages SET response_id")) {
      const [id, convId, userId, responseId, msgText, snapshotJson] = values;
      const msg = this.messages.get(String(id));
      if (msg && msg.conversation_id === convId && msg.user_id === userId) {
        msg.response_id = responseId;
        msg.text = msgText;
        msg.snapshot_json = JSON.parse(String(snapshotJson));
      }
      return makeResult([], msg ? 1 : 0);
    }
    if (sql.includes("FROM messages WHERE conversation_id = $1 AND user_id = $2 AND (id = $3")) {
      const [convId, userId, msgId, respId] = values;
      const found = Array.from(this.messages.values())
        .filter(
          (m) =>
            m.conversation_id === convId &&
            m.user_id === userId &&
            (m.id === msgId || (m.role === "assistant" && m.response_id === respId)),
        )
        .sort((a, b) => Number(a.seq) - Number(b.seq));
      return makeResult(found.slice(0, 1));
    }
    if (sql.includes("FROM messages WHERE conversation_id = $1 AND user_id = $2 ORDER BY seq ASC")) {
      const rows = Array.from(this.messages.values())
        .filter((m) => m.conversation_id === values[0] && m.user_id === values[1])
        .sort((a, b) => Number(a.seq) - Number(b.seq));
      return makeResult(rows);
    }
    if (sql === "SELECT conversation_id, user_id FROM messages WHERE response_id = $1 LIMIT 1") {
      const row = Array.from(this.messages.values()).find((m) => m.response_id === values[0]);
      return makeResult(row ? [{ conversation_id: row.conversation_id, user_id: row.user_id }] : []);
    }

    if (sql.startsWith("INSERT INTO runs")) {
      const [
        responseId,
        convId,
        userId,
        provider,
        modelId,
        status,
        phase,
        errorCode,
        errorMessage,
        assistantMessageId,
        snapshotJson,
        isTerminal,
        pendingEditJson,
        clearPendingEdit,
      ] = values;
      const existing = this.runs.get(String(responseId));
      const existingPending = existing?.pending_edit_json as
        | { submissionState?: string; falRequestId?: string }
        | null
        | undefined;
      const incomingPending =
        pendingEditJson !== null && pendingEditJson !== undefined
          ? (JSON.parse(String(pendingEditJson)) as { submissionState?: string; falRequestId?: string })
          : null;
      const rankOf = (state: string): number => {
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
          default:
            return 0;
        }
      };
      const incomingIsTerminal = Boolean(isTerminal);
      if (existing) {
        const ownerMatches =
          existing.conversation_id === convId && existing.user_id === userId;
        const wouldReopenTerminal =
          Boolean(existing.is_terminal) && !incomingIsTerminal;
        const existingState = existingPending?.submissionState ?? "pending";
        const incomingState = incomingPending?.submissionState ?? "pending";
        const violatesPendingMonotonicity =
          existingPending != null &&
          incomingPending != null &&
          (rankOf(incomingState) < rankOf(existingState) ||
            ((existingState === "completed" ||
              existingState === "failed" ||
              existingState === "cancelled") &&
              incomingState !== existingState) ||
            (existingState === "submitted" &&
              incomingState === "submission_uncertain"));
        if (!ownerMatches || wouldReopenTerminal || violatesPendingMonotonicity) {
          return makeResult([], 0);
        }
      }
      const existingState = existingPending?.submissionState ?? "pending";
      const existingReqId =
        typeof existingPending?.falRequestId === "string" &&
        existingPending.falRequestId.trim().length > 0
          ? existingPending.falRequestId
          : undefined;
      const incomingReqId =
        typeof incomingPending?.falRequestId === "string" &&
        incomingPending.falRequestId.trim().length > 0
          ? incomingPending.falRequestId
          : undefined;
      let nextPendingEdit: Record<string, unknown> | null;
      if (Boolean(clearPendingEdit) && existingState === "pending") {
        nextPendingEdit = null;
      } else if (incomingPending === null) {
        nextPendingEdit = (existing?.pending_edit_json as Record<string, unknown> | null) ?? null;
      } else if (!incomingReqId && existingReqId) {
        nextPendingEdit = {
          ...incomingPending,
          falRequestId: existingReqId,
        };
      } else {
        nextPendingEdit = incomingPending;
      }
      this.runs.set(String(responseId), {
        response_id: responseId,
        conversation_id: convId,
        user_id: userId,
        provider,
        model_id: modelId,
        status,
        phase,
        error_code: errorCode,
        error_message: errorMessage,
        assistant_message_id: assistantMessageId,
        snapshot_json: JSON.parse(String(snapshotJson)),
        is_terminal: incomingIsTerminal,
        pending_edit_json: nextPendingEdit,
        created_at: existing?.created_at ?? new Date(),
        updated_at: new Date(),
      });
      return makeResult([{ response_id: responseId }], 1);
    }
    if (sql === "SELECT r.conversation_id, r.user_id FROM runs r WHERE r.response_id = $1 LIMIT 1") {
      const run = this.runs.get(String(values[0]));
      return makeResult(run ? [{ conversation_id: run.conversation_id, user_id: run.user_id }] : []);
    }
    if (
      sql.includes("SELECT assistant_message_id, pending_edit_json, snapshot_json FROM runs") &&
      sql.includes("WHERE response_id = $1")
    ) {
      const run = this.runs.get(String(values[0]));
      const pending = run?.pending_edit_json as { submissionState?: string } | null | undefined;
      const state = pending?.submissionState ?? "pending";
      if (
        !run ||
        run.user_id !== values[1] ||
        run.is_terminal === true ||
        pending == null ||
        state !== "pending"
      ) {
        return makeResult([]);
      }
      return makeResult([
        {
          assistant_message_id: run.assistant_message_id,
          pending_edit_json: structuredClone(run.pending_edit_json),
          snapshot_json: structuredClone(run.snapshot_json),
        },
      ]);
    }
    if (
      sql.includes("SELECT assistant_message_id, pending_edit_json, snapshot_json, is_terminal FROM runs") &&
      sql.includes("WHERE response_id = $1 AND user_id = $2 AND pending_edit_json IS NOT NULL")
    ) {
      const run = this.runs.get(String(values[0]));
      if (!run || run.user_id !== values[1] || run.pending_edit_json == null) {
        return makeResult([]);
      }
      return makeResult([
        {
          assistant_message_id: run.assistant_message_id,
          pending_edit_json: structuredClone(run.pending_edit_json),
          snapshot_json: structuredClone(run.snapshot_json),
          is_terminal: Boolean(run.is_terminal),
        },
      ]);
    }
    if (
      sql.includes("SELECT assistant_message_id, is_terminal, pending_edit_json, snapshot_json FROM runs") &&
      sql.includes("FOR UPDATE")
    ) {
      const run = this.runs.get(String(values[0]));
      if (!run || run.user_id !== values[1] || run.conversation_id !== values[2]) {
        return makeResult([]);
      }
      return makeResult([
        {
          assistant_message_id: run.assistant_message_id,
          is_terminal: Boolean(run.is_terminal),
          pending_edit_json: run.pending_edit_json ? structuredClone(run.pending_edit_json) : null,
          snapshot_json: structuredClone(run.snapshot_json),
        },
      ]);
    }
    if (sql.includes("SELECT pending_edit_json, is_terminal FROM runs") && sql.includes("FOR UPDATE")) {
      const run = this.runs.get(String(values[0]));
      if (!run || run.user_id !== values[1] || run.conversation_id !== values[2]) {
        return makeResult([]);
      }
      return makeResult([
        {
          pending_edit_json: run.pending_edit_json ? structuredClone(run.pending_edit_json) : null,
          is_terminal: Boolean(run.is_terminal),
        },
      ]);
    }
    if (sql.startsWith("UPDATE runs SET status = $4, phase = $5, snapshot_json = $6::jsonb, pending_edit_json = $7::jsonb")) {
      const run = this.runs.get(String(values[0]));
      const pending = run?.pending_edit_json as { submissionState?: string } | null | undefined;
      const state = pending?.submissionState ?? "pending";
      if (
        !run ||
        run.user_id !== values[1] ||
        run.conversation_id !== values[2] ||
        run.is_terminal === true ||
        state !== "pending"
      ) {
        return makeResult([], 0);
      }
      run.status = values[3];
      run.phase = values[4];
      run.snapshot_json = JSON.parse(String(values[5]));
      run.pending_edit_json = JSON.parse(String(values[6]));
      run.updated_at = new Date();
      return makeResult([], 1);
    }
    if (sql.startsWith("UPDATE runs SET status = $4, phase = $5, error_code = $6, error_message = $7, snapshot_json = $8::jsonb, is_terminal = $9, pending_edit_json = $10::jsonb")) {
      const run = this.runs.get(String(values[0]));
      if (
        !run ||
        run.user_id !== values[1] ||
        run.conversation_id !== values[2] ||
        (Boolean(run.is_terminal) && !Boolean(values[8]))
      ) {
        return makeResult([], 0);
      }
      run.status = values[3];
      run.phase = values[4];
      run.error_code = values[5];
      run.error_message = values[6];
      run.snapshot_json = JSON.parse(String(values[7]));
      run.is_terminal = Boolean(values[8]);
      run.pending_edit_json = JSON.parse(String(values[9]));
      run.updated_at = new Date();
      return makeResult([], 1);
    }
    if (sql.startsWith("UPDATE runs SET pending_edit_json = $4::jsonb")) {
      const run = this.runs.get(String(values[0]));
      if (!run || run.user_id !== values[1] || run.conversation_id !== values[2]) {
        return makeResult([], 0);
      }
      run.pending_edit_json = JSON.parse(String(values[3]));
      run.updated_at = new Date();
      return makeResult([], 1);
    }
    if (sql.startsWith("UPDATE messages SET text = $4, snapshot_json = $5::jsonb WHERE conversation_id = $1 AND user_id = $2 AND role = 'assistant' AND response_id = $3")) {
      for (const msg of this.messages.values()) {
        if (
          msg.conversation_id === values[0] &&
          msg.user_id === values[1] &&
          msg.role === "assistant" &&
          msg.response_id === values[2]
        ) {
          msg.text = values[3];
          msg.snapshot_json = JSON.parse(String(values[4]));
        }
      }
      return makeResult([], 1);
    }
    if (sql.startsWith("UPDATE conversations SET active_response_id = $3, updated_at = NOW() WHERE id = $1 AND user_id = $2")) {
      const conv = this.conversations.get(String(values[0]));
      if (!conv || conv.user_id !== values[1]) {
        return makeResult([], 0);
      }
      conv.active_response_id = values[2];
      conv.updated_at = new Date();
      return makeResult([], 1);
    }
    if (sql.includes("FROM runs WHERE response_id = $1 AND user_id = $2 LIMIT 1")) {
      const run = this.runs.get(String(values[0]));
      return makeResult(run && run.user_id === values[1] ? [run] : []);
    }

    if (sql.startsWith("INSERT INTO artifacts")) {
      const isSelectInsert = sql.includes("FROM conversations c");
      const convId = String(values[0]);
      const artId = String(values[1]);
      if (isSelectInsert) {
        const [
          ,
          ,
          kind,
          mediaType,
          producedBy,
          isDemoSample,
          isDemoPlaceholder,
          demoCategory,
          demoAssetKey,
          artifactJson,
          userId,
        ] = values;
        const conv = this.conversations.get(convId);
        if (!conv || conv.user_id !== userId) return makeResult([], 0);
        const existing = this.artifacts.get(`${convId}:${artId}`);
        this.artifacts.set(`${convId}:${artId}`, {
          conversation_id: convId,
          id: artId,
          user_id: userId,
          kind,
          media_type: mediaType,
          produced_by: producedBy,
          is_demo_sample: isDemoSample,
          is_demo_placeholder: isDemoPlaceholder,
          demo_category: demoCategory,
          demo_asset_key: demoAssetKey ?? existing?.demo_asset_key ?? null,
          artifact_json: JSON.parse(String(artifactJson)),
        });
      } else {
        const [
          ,
          ,
          userId,
          kind,
          mediaType,
          producedBy,
          isDemoSample,
          isDemoPlaceholder,
          demoCategory,
          demoAssetKey,
          artifactJson,
        ] = values;
        const existing = this.artifacts.get(`${convId}:${artId}`);
        this.artifacts.set(`${convId}:${artId}`, {
          conversation_id: convId,
          id: artId,
          user_id: userId,
          kind,
          media_type: mediaType,
          produced_by: producedBy,
          is_demo_sample: isDemoSample,
          is_demo_placeholder: isDemoPlaceholder,
          demo_category: demoCategory,
          demo_asset_key: demoAssetKey ?? existing?.demo_asset_key ?? null,
          artifact_json: JSON.parse(String(artifactJson)),
        });
      }
      return makeResult([], 1);
    }
    if (sql.includes("FROM artifacts WHERE conversation_id = $1 AND user_id = $2 AND id = $3")) {
      const row = this.artifacts.get(`${values[0]}:${values[2]}`);
      return makeResult(row && row.user_id === values[1] ? [row] : []);
    }

    if (sql.startsWith("INSERT INTO media_uploads")) {
      const [id, convId, userId, mediaType, mimeType, filename, sizeBytes, buf, previewUrl, falUrl, createdAt] =
        values;
      this.mediaUploads.set(String(id), {
        id,
        conversation_id: convId,
        user_id: userId,
        media_type: mediaType,
        mime_type: mimeType,
        filename,
        size_bytes: sizeBytes,
        content_bytes: Buffer.from(buf as Buffer),
        preview_url: previewUrl,
        fal_storage_url: falUrl,
        created_at: new Date(String(createdAt)),
      });
      return makeResult([], 1);
    }
    if (
      sql.includes("SELECT attachments_json FROM messages WHERE conversation_id = $1 AND user_id = $2")
    ) {
      const rows = Array.from(this.messages.values())
        .filter(
          (m) =>
            m.conversation_id === values[0] &&
            m.user_id === values[1] &&
            m.attachments_json !== null &&
            m.attachments_json !== undefined,
        )
        .map((m) => ({ attachments_json: m.attachments_json }));
      return makeResult(rows);
    }
    if (sql.startsWith("DELETE FROM media_uploads")) {
      const convId = String(values[0]);
      const userId = String(values[1]);
      const keepIds = new Set(Array.isArray(values[2]) ? values[2].map(String) : []);
      const unreferenced = Array.from(this.mediaUploads.values())
        .filter(
          (u) =>
            u.conversation_id === convId &&
            u.user_id === userId &&
            !keepIds.has(String(u.id)),
        )
        .sort(
          (a, b) =>
            (b.created_at as Date).getTime() - (a.created_at as Date).getTime(),
        );
      let deleted = 0;
      for (const obsolete of unreferenced.slice(20)) {
        if (this.mediaUploads.delete(String(obsolete.id))) {
          deleted += 1;
        }
      }
      return makeResult([], deleted);
    }
    if (sql.includes("FROM media_uploads WHERE conversation_id = $1 AND user_id = $2 AND id = $3")) {
      const row = this.mediaUploads.get(String(values[2]));
      return makeResult(
        row && row.conversation_id === values[0] && row.user_id === values[1] ? [row] : [],
      );
    }
    if (sql.includes("SUM(size_bytes)")) {
      const total = Array.from(this.mediaUploads.values())
        .filter((u) => u.user_id === values[0])
        .reduce((acc, u) => acc + Number(u.size_bytes), 0);
      return makeResult([{ total }]);
    }
    if (sql.startsWith("UPDATE media_uploads SET fal_storage_url")) {
      const row = this.mediaUploads.get(String(values[2]));
      if (row && row.conversation_id === values[0] && row.user_id === values[1]) {
        row.fal_storage_url = values[3];
      }
      return makeResult([], row ? 1 : 0);
    }

    if (sql.startsWith("INSERT INTO generated_assets")) {
      const [convId, artId, fileIndex, mimeType, sizeBytes, buf, createdAt, userId] = values;
      const conv = this.conversations.get(String(convId));
      if (!conv || conv.user_id !== userId) return makeResult([], 0);
      this.generatedAssets.set(`${convId}:${artId}:${fileIndex}`, {
        conversation_id: convId,
        artifact_id: artId,
        file_index: fileIndex,
        user_id: userId,
        mime_type: mimeType,
        size_bytes: sizeBytes,
        content_bytes: Buffer.from(buf as Buffer),
        created_at: new Date(String(createdAt)),
      });
      return makeResult([], 1);
    }
    if (sql.includes("FROM generated_assets WHERE conversation_id = $1 AND user_id = $2")) {
      const row = this.generatedAssets.get(`${values[0]}:${values[2]}:${values[3]}`);
      return makeResult(row && row.user_id === values[1] ? [row] : []);
    }

    if (
      sql.includes("SELECT c.id AS conversation_id, r.response_id, r.provider, r.status, r.phase, r.updated_at FROM conversations c INNER JOIN runs r")
    ) {
      const userId = values[0];
      const rows: Record<string, unknown>[] = [];
      for (const c of this.conversations.values()) {
        if (c.user_id !== userId || c.mode !== "live" || !c.active_response_id) continue;
        const run = this.runs.get(String(c.active_response_id));
        if (
          run &&
          run.user_id === userId &&
          !run.is_terminal &&
          (run.status === "queued" || run.status === "in_progress") &&
          String(run.phase ?? "") !== "waiting_for_input"
        ) {
          rows.push({
            conversation_id: c.id,
            response_id: run.response_id,
            provider: run.provider,
            status: run.status,
            phase: run.phase ?? null,
            updated_at: run.updated_at,
          });
        }
      }
      return makeResult(rows);
    }

    if (sql.includes("EXISTS ( SELECT 1 FROM runs r WHERE r.response_id = c.active_response_id")) {
      const userId = values[0];
      const hasExcludeParam = sql.includes("($2::text IS NULL OR c.active_response_id <> $2)");
      const excludeResponseId = hasExcludeParam ? (values[1] as string | null) : null;
      const staleIso = hasExcludeParam
        ? (values[2] as string | null)
        : (values[1] as string | null);
      const staleMs = staleIso ? Date.parse(String(staleIso)) : null;

      const total = Array.from(this.conversations.values()).filter((c) => {
        if (c.user_id !== userId || c.mode !== "live" || !c.active_response_id) return false;
        if (excludeResponseId && c.active_response_id === excludeResponseId) return false;
        const run = this.runs.get(String(c.active_response_id));
        if (
          !run ||
          run.user_id !== userId ||
          run.is_terminal ||
          (run.status !== "queued" && run.status !== "in_progress") ||
          String(run.phase ?? "") === "waiting_for_input"
        ) {
          return false;
        }
        if (staleMs !== null && (run.updated_at as Date).getTime() < staleMs) {
          return false;
        }
        return true;
      }).length;
      return makeResult([{ total }]);
    }

    if (sql.startsWith("INSERT INTO usage_ledger")) {
      const [id, userId, convId, respId, provider, modelId] = values;
      const status = sql.includes("'reserved'") ? "reserved" : "committed";
      this.usageLedger.set(String(id), {
        id,
        user_id: userId,
        conversation_id: convId,
        response_id: respId,
        provider,
        model_id: modelId,
        status,
        created_at: new Date(),
      });
      return makeResult([], 1);
    }
    if (sql.startsWith("UPDATE usage_ledger SET status = 'committed'")) {
      const row = this.usageLedger.get(String(values[0]));
      if (row && row.user_id === values[1]) {
        row.status = "committed";
        row.response_id = values[2];
        return makeResult([], 1);
      }
      return makeResult([], 0);
    }
    if (sql.startsWith("UPDATE usage_ledger SET status = 'released'")) {
      const row = this.usageLedger.get(String(values[0]));
      if (row && row.user_id === values[1] && row.status === "reserved") {
        row.status = "released";
        return makeResult([], 1);
      }
      return makeResult([], 0);
    }
    if (sql.includes("FROM usage_ledger WHERE user_id = $1 AND status = 'reserved'")) {
      const staleCutoffMs = Date.parse(String(values[1]));
      const total = Array.from(this.usageLedger.values()).filter(
        (u) =>
          u.user_id === values[0] &&
          u.status === "reserved" &&
          (u.created_at as Date).getTime() >= staleCutoffMs,
      ).length;
      return makeResult([{ total }]);
    }
    if (sql.includes("FROM usage_ledger WHERE user_id = $1")) {
      const dayStartMs = Date.parse(String(values[1]));
      const staleCutoffMs = values[2] ? Date.parse(String(values[2])) : dayStartMs;
      const total = Array.from(this.usageLedger.values()).filter((u) => {
        if (u.user_id !== values[0]) return false;
        const createdMs = (u.created_at as Date).getTime();
        if (u.status === "reserved") {
          return createdMs >= staleCutoffMs;
        }
        return u.status === "committed" && createdMs >= dayStartMs;
      }).length;
      return makeResult([{ total }]);
    }

    throw new Error(`Unhandled SQL in FakeNeonPool: ${sql}`);
  }
}

test("Authentication lifecycle: bcrypt storage, login/me/logout, disabled/invalid users, and zero registration endpoints", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({ store, authStore, authService });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // Public registration does not exist
    const regRes = await fetch(`${baseUrl}/api/auth/register`, { method: "POST" });
    assert.equal(regRes.status, 404);

    // Private routes reject unauthenticated access
    const protectedEndpoints = [
      { method: "GET", path: "/api/auth/me" },
      { method: "GET", path: "/api/health/status" },
      { method: "GET", path: "/api/health/agent" },
      { method: "GET", path: "/api/health/cloudflare" },
      { method: "GET", path: "/api/conversations" },
      { method: "POST", path: "/api/conversations" },
      { method: "GET", path: "/api/responses/resp_fake" },
      { method: "GET", path: "/api/demo/assets/studio-mug" },
      { method: "POST", path: "/api/media/upload?conversationId=11111111-1111-4111-8111-111111111111" },
      { method: "GET", path: "/api/media/download?conversationId=11111111-1111-4111-8111-111111111111&artifactId=a1" },
    ];
    for (const ep of protectedEndpoints) {
      const r = await fetch(`${baseUrl}${ep.path}`, { method: ep.method });
      assert.equal(r.status, 401, `Expected 401 for unauthenticated ${ep.method} ${ep.path}`);
    }

    // Seed active evaluator + disabled user
    await authService.syncEvaluators([
      {
        id: "eval_alice",
        username: "alice",
        displayName: "Alice Evaluator",
        password: "AliceStrongPassword-2026!",
        role: "evaluator",
        dailyLiveLimit: 10,
        isActive: true,
      },
      {
        id: "eval_disabled",
        username: "disabled_user",
        displayName: "Disabled",
        password: "DisabledPassword-2026!",
        role: "evaluator",
        dailyLiveLimit: 10,
        isActive: false,
      },
    ]);

    // Verify bcrypt hash stored (never plaintext)
    const aliceStored = await authStore.findUserByUsername("alice");
    assert.ok(aliceStored);
    assert.match(aliceStored.passwordHash, /^\$2[aby]\$/);
    assert.equal(aliceStored.passwordHash.includes("AliceStrongPassword"), false);

    // Wrong password & unknown username rejected with generic 401
    const badPwRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "wrong-password" }),
    });
    assert.equal(badPwRes.status, 401);

    // Disabled account denied cleanly
    const disabledRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "disabled_user", password: "DisabledPassword-2026!" }),
    });
    assert.equal(disabledRes.status, 403);

    // Valid login issues bearer token + HttpOnly cookie and hides passwordHash
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "AliceStrongPassword-2026!" }),
    });
    assert.equal(loginRes.status, 200);
    const setCookieHeader = loginRes.headers.get("set-cookie") ?? "";
    assert.match(setCookieHeader, /creativeflow_session=/);
    assert.match(setCookieHeader, /HttpOnly/i);
    const loginJson = (await loginRes.json()) as {
      token: string;
      user: Record<string, unknown>;
    };
    assert.ok(loginJson.token);
    assert.equal(loginJson.user.username, "alice");
    assert.equal("passwordHash" in loginJson.user, false);

    // /api/auth/me works with bearer token
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(meRes.status, 200);
    const meJson = (await meRes.json()) as { user: { id: string } };
    assert.equal(meJson.user.id, "eval_alice");

    // Logout revokes token immediately
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(logoutRes.status, 200);

    const afterLogoutRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loginJson.token}` },
    });
    assert.equal(afterLogoutRes.status, 401);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("Multi-user authorization (IDOR protection) and signed media URLs block tampering and cross-resource reuse", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const signingSecret = "test-signing-secret-with-more-than-32-chars";

  const mockAgent = {
    conversations: {
      create: async () => ({ id: "fal_conv_owner", title: null, active_response_ids: [] }),
    },
    responses: {
      create: async () => ({
        id: "resp_owner_1",
        status: "in_progress",
        output: [],
        error: null,
        usage: null,
        fal: {
          conversation_id: "fal_conv_owner",
          phase: "waiting_for_input",
          sequence_number: 1,
          pending_input_ids: ["req_1"],
          final_artifact_ids: [],
        },
        output_text: "Need detail",
        artifacts: [],
        final_artifacts: [],
        pending_inputs: [],
      }),
    },
  } as unknown as AgentClient;

  const cfService = createCloudflareImageService({
    accountId: "cf_owner_acct",
    apiToken: "cf_owner_tok",
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });

  const app = createApp({
    store,
    authStore,
    authService,
    authSecret: signingSecret,
    agentService: createFalAgentService(() => mockAgent),
    cloudflareService: cfService,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
    rateLimitConfig: { generationMax: 100, uploadMax: 100, apiMax: 500 },
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const userA = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "eval_one", id: "user_a" },
    });
    const userB = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "eval_two", id: "user_b" },
    });

    // User A creates live Cloudflare conversation + Demo conversation + uploads 2 files
    const convARes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "User A Secret Work", categoryHint: "image", mode: "live" }),
    });
    const convA = ((await convARes.json()) as { conversation: { id: string } }).conversation;

    const cfMsg = await fetch(`${baseUrl}/api/conversations/${convA.id}/messages`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Neon skyline" }),
    });
    const cfFrames = parseSseFrames(await cfMsg.text());
    const cfDone = cfFrames[cfFrames.length - 1].data.snapshot as {
      responseId: string;
      artifacts: Array<{ id: string; files: Array<{ url: string; downloadUrl: string }> }>;
    };
    const cfAssetUrl = cfDone.artifacts[0].files[0].url;
    const cfDownloadUrl = cfDone.artifacts[0].files[0].downloadUrl;
    const cfArtifactId = cfDone.artifacts[0].id;

    const up1Res = await fetch(`${baseUrl}/api/media/upload?conversationId=${convA.id}`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "image/png", "X-Filename": "ref1.png" },
      body: VALID_PNG_BYTES,
    });
    const up1 = ((await up1Res.json()) as { attachment: { id: string; previewUrl: string } }).attachment;

    const up2Res = await fetch(`${baseUrl}/api/media/upload?conversationId=${convA.id}`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "image/png", "X-Filename": "ref2.png" },
      body: VALID_PNG_BYTES,
    });
    const up2 = ((await up2Res.json()) as { attachment: { id: string } }).attachment;

    // User B lists conversations -> sees zero of User A's conversations
    const listBRes = await fetch(`${baseUrl}/api/conversations`, { headers: userB.headers });
    const listB = (await listBRes.json()) as { conversations: unknown[] };
    assert.equal(listB.conversations.length, 0);

    // User B IDOR attempts across conversations, responses, uploads, and media are denied (403)
    const idorChecks = [
      await fetch(`${baseUrl}/api/conversations/${convA.id}`, { headers: userB.headers }),
      await fetch(`${baseUrl}/api/conversations/${convA.id}`, {
        method: "PATCH",
        headers: { ...userB.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "general" }),
      }),
      await fetch(`${baseUrl}/api/conversations/${convA.id}`, {
        method: "DELETE",
        headers: userB.headers,
      }),
      await fetch(`${baseUrl}/api/conversations/${convA.id}/messages`, {
        method: "POST",
        headers: { ...userB.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Steal session" }),
      }),
      await fetch(`${baseUrl}/api/responses/${cfDone.responseId}`, { headers: userB.headers }),
      await fetch(`${baseUrl}/api/responses/${cfDone.responseId}/cancel`, {
        method: "POST",
        headers: userB.headers,
      }),
      await fetch(`${baseUrl}/api/media/upload?conversationId=${convA.id}`, {
        method: "POST",
        headers: { ...userB.headers, "Content-Type": "image/png" },
        body: VALID_PNG_BYTES,
      }),
      await fetch(`${baseUrl}/api/media/uploads/${convA.id}/${up1.id}`, { headers: userB.headers }),
      await fetch(`${baseUrl}/api/media/assets/${convA.id}/${cfArtifactId}/0`, {
        headers: userB.headers,
      }),
      await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=${cfArtifactId}`,
        { headers: userB.headers },
      ),
    ];
    for (const res of idorChecks) {
      assert.equal(res.status, 403, `Expected 403 FORBIDDEN on cross-user access to ${res.url}`);
    }

    // Signed media URL security: tampering or reusing signature across resources fails
    const parsedUp1 = new URL(up1.previewUrl, "http://127.0.0.1");
    const sigQuery = parsedUp1.search;

    // 1. Reusing upload1's signature on upload2 fails (even when authenticated as User A!)
    const reuseRes = await fetch(
      `${baseUrl}/api/media/uploads/${convA.id}/${up2.id}${sigQuery}`,
      { headers: userA.headers },
    );
    assert.equal(reuseRes.status, 403);

    // 2. Tampering uid or sig fails
    const tamperedSig = new URL(cfAssetUrl, "http://127.0.0.1");
    tamperedSig.searchParams.set("sig", "tampered_signature_value");
    const tamperedRes = await fetch(`${baseUrl}${tamperedSig.pathname}${tamperedSig.search}`);
    assert.equal(tamperedRes.status, 403);

    // 3. Expired media URL fails with 401 MEDIA_URL_EXPIRED
    const expiredTs = Math.floor(Date.now() / 1000) - 30;
    const key = createHmac("sha256", signingSecret).update("creativeflow-media-url-v1").digest();
    const expSig = createHmac("sha256", key)
      .update(`v1|upload|${userA.userId}|${expiredTs}|${convA.id}:${up1.id}`)
      .digest("base64url");
    const expiredUrl = `/api/media/uploads/${convA.id}/${up1.id}?uid=${encodeURIComponent(userA.userId)}&exp=${expiredTs}&sig=${encodeURIComponent(expSig)}`;
    const expiredRes = await fetch(`${baseUrl}${expiredUrl}`);
    assert.equal(expiredRes.status, 401);

    // 4. Valid signed download URL works cross-origin style without Bearer header
    const validDl = await fetch(`${baseUrl}${cfDownloadUrl}`);
    assert.equal(validDl.status, 200);
    assert.deepEqual(new Uint8Array(await validDl.arrayBuffer()), VALID_PNG_BYTES);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("Rate limits (login, API, generation), concurrent live-run limits, daily quota, and upload quotas return 429/413/415", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });

  let holdFirstFetchResolve: ((res: Response) => void) | null = null;
  let cfFetchCount = 0;

  const cfService = createCloudflareImageService({
    accountId: "cf_quota_acct",
    apiToken: "cf_quota_tok",
    fetchImpl: async () => {
      cfFetchCount += 1;
      if (cfFetchCount === 1) {
        return await new Promise<Response>((resolve) => {
          holdFirstFetchResolve = resolve;
        });
      }
      return new Response(JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const app = createApp({
    store,
    authStore,
    authService,
    cloudflareService: cfService,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
    rateLimitConfig: {
      loginMax: 3,
      apiMax: 30,
      generationMax: 4,
      uploadMax: 3,
    },
    maxConcurrentLiveRunsPerUser: 1,
    maxUserUploadStorageBytes: 30,
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. Login rate limit blocks >3 attempts for same IP+username
    await authService.syncEvaluators([
      {
        id: "eval_quota",
        username: "quota_eval",
        displayName: "Quota Evaluator",
        password: "QuotaPassword-2026!",
        role: "evaluator",
        dailyLiveLimit: 2,
        isActive: true,
      },
      {
        id: "eval_burst",
        username: "burst_eval",
        displayName: "Burst Evaluator",
        password: "BurstPassword-2026!",
        role: "evaluator",
        dailyLiveLimit: 10,
        isActive: true,
      },
    ]);

    for (let i = 0; i < 3; i += 1) {
      const attempt = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "quota_eval", password: "wrong" }),
      });
      assert.equal(attempt.status, 401);
    }
    const blockedLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "quota_eval", password: "QuotaPassword-2026!" }),
    });
    assert.equal(blockedLogin.status, 429);

    // Login as second user cleanly
    const burstLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "burst_eval", password: "BurstPassword-2026!" }),
    });
    assert.equal(burstLogin.status, 200);
    const burstHeaders = {
      Authorization: `Bearer ${((await burstLogin.json()) as { token: string }).token}`,
    };

    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "image", mode: "live" }),
    });
    const conv = ((await convRes.json()) as { conversation: { id: string } }).conversation;

    // 2. Upload pre-buffering checks & user storage byte quota
    const svgReject = await fetch(`${baseUrl}/api/media/upload?conversationId=${conv.id}`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "image/svg+xml" },
      body: Buffer.from("<svg/>"),
    });
    assert.equal(svgReject.status, 415);

    const bigHeaderReject = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const targetUrl = new URL(`${baseUrl}/api/media/upload?conversationId=${conv.id}`);
      const req = httpRequest(
        {
          hostname: targetUrl.hostname,
          port: Number(targetUrl.port),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: "POST",
          headers: {
            ...burstHeaders,
            "Content-Type": "image/png",
            "Content-Length": String(16 * 1024 * 1024),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            req.destroy();
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", (err) => {
        if ((err as NodeJS.ErrnoException).code === "ECONNRESET") return;
        reject(err);
      });
      req.flushHeaders();
    });
    assert.equal(bigHeaderReject.status, 413);
    assert.equal(
      (JSON.parse(bigHeaderReject.body) as { error: { code: string } }).error.code,
      "MEDIA_TOO_LARGE",
    );

    const quotaExceeded = await fetch(`${baseUrl}/api/media/upload?conversationId=${conv.id}`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "image/png" },
      body: Buffer.concat([VALID_PNG_BYTES, Buffer.alloc(25)]),
    });
    assert.equal(quotaExceeded.status, 413);
    assert.equal(((await quotaExceeded.json()) as { error: { code: string } }).error.code, "STORAGE_QUOTA_EXCEEDED");

    // 3. Concurrency limit rejects parallel live runs cleanly with 429
    const p1 = fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Slow render 1" }),
    });
    while (!holdFirstFetchResolve) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const conv2Res = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "image", mode: "live" }),
    });
    const conv2 = ((await conv2Res.json()) as { conversation: { id: string } }).conversation;

    const parallelRes = await fetch(`${baseUrl}/api/conversations/${conv2.id}/messages`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Parallel render 2" }),
    });
    assert.equal(parallelRes.status, 429);
    const parallelErr = (await parallelRes.json()) as { error: { code: string } };
    assert.equal(parallelErr.error.code, "CONCURRENT_GENERATION_LIMIT");

    // Finish first live fetch cleanly
    holdFirstFetchResolve!(
      new Response(JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const res1 = await p1;
    assert.equal(res1.status, 200);
    await res1.text();

    // 4. Generation rate limit hits 429 after 4 calls on generationLimiter
    const g2 = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Prompt 2" }),
    });
    await g2.text();
    const g3 = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Prompt 3" }),
    });
    await g3.text();
    const g4 = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { ...burstHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Prompt 4" }),
    });
    assert.equal(g4.status, 429);
    assert.equal(
      ((await g4.json()) as { error: { code: string } }).error.code,
      "GENERATION_RATE_LIMITED",
    );

    // 5. Daily live generation quota enforced & Demo Mode unaffected (using third user with daily limit 1)
    const dailyUser = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "daily_cap", dailyLiveLimit: 1 },
    });
    const dConvRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...dailyUser.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "image", mode: "live" }),
    });
    const dConv = ((await dConvRes.json()) as { conversation: { id: string } }).conversation;

    const firstLive = await fetch(`${baseUrl}/api/conversations/${dConv.id}/messages`, {
      method: "POST",
      headers: { ...dailyUser.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "First daily live shot" }),
    });
    assert.equal(firstLive.status, 200);
    await firstLive.text();

    const blockedDaily = await fetch(`${baseUrl}/api/conversations/${dConv.id}/messages`, {
      method: "POST",
      headers: { ...dailyUser.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Second daily live shot" }),
    });
    assert.equal(blockedDaily.status, 429);
    assert.equal(
      ((await blockedDaily.json()) as { error: { code: string } }).error.code,
      "DAILY_QUOTA_EXCEEDED",
    );

    const demoConvRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...dailyUser.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "image", mode: "demo" }),
    });
    const demoConv = ((await demoConvRes.json()) as { conversation: { id: string } }).conversation;
    const demoWorks = await fetch(`${baseUrl}/api/conversations/${demoConv.id}/messages`, {
      method: "POST",
      headers: { ...dailyUser.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Minimalist ceramic mug", askWhenAmbiguous: false }),
    });
    assert.equal(demoWorks.status, 200);
    await demoWorks.text();
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("Neon PostgreSQL store runs migrations, persists across server restarts, preserves ownership, and handles DB failures safely", async () => {
  const pool = new FakeNeonPool();
  const appliedFirst = await runMigrations(pool);
  assert.deepEqual(appliedFirst, ["001_initial_schema.sql", "002_audit_hardening.sql"]);
  const appliedSecond = await runMigrations(pool);
  assert.deepEqual(appliedSecond, []);

  const sharedSecret = "persistent-test-auth-secret-32-chars!!";

  // Server instance 1
  const authStore1 = new PostgresAuthStore(pool);
  const convStore1 = new PostgresConversationStore(pool);
  const authService1 = createAuthService({ store: authStore1, bcryptRounds: 4 });
  const cfService1 = createCloudflareImageService({
    accountId: "cf_pg_acct",
    apiToken: "cf_pg_tok",
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const app1 = createApp({
    store: convStore1,
    authStore: authStore1,
    authService: authService1,
    authSecret: sharedSecret,
    cloudflareService: cfService1,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
  });

  const server1 = app1.listen(0, "127.0.0.1");
  await once(server1, "listening");
  const baseUrl1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`;

  let savedToken = "";
  let savedCfConvId = "";
  let savedCfArtifactId = "";
  let savedDemoConvId = "";
  let savedDemoArtifactId = "";
  let savedDemoResponseId = "";
  let savedUploadUrl = "";

  try {
    const eval1 = await seedAndLoginTestEvaluator({
      baseUrl: baseUrl1,
      authStore: authStore1,
      authService: authService1,
      account: { username: "pg_eval_1", id: "pg_u1" },
    });
    await seedAndLoginTestEvaluator({
      baseUrl: baseUrl1,
      authStore: authStore1,
      authService: authService1,
      account: { username: "pg_eval_2", id: "pg_u2" },
    });
    savedToken = eval1.token;

    const cfConv = ((await (
      await fetch(`${baseUrl1}/api/conversations`, {
        method: "POST",
        headers: { ...eval1.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Persisted Neon Live", categoryHint: "image", mode: "live" }),
      })
    ).json()) as { conversation: { id: string } }).conversation;
    savedCfConvId = cfConv.id;

    const cfMsg = await fetch(`${baseUrl1}/api/conversations/${savedCfConvId}/messages`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Cyberpunk mug" }),
    });
    const cfDone = parseSseFrames(await cfMsg.text()).at(-1)!.data.snapshot as {
      artifacts: Array<{ id: string }>;
    };
    savedCfArtifactId = cfDone.artifacts[0].id;

    const upRes = await fetch(`${baseUrl1}/api/media/upload?conversationId=${savedCfConvId}`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "image/png", "X-Filename": "saved.png" },
      body: VALID_PNG_BYTES,
    });
    savedUploadUrl = ((await upRes.json()) as { attachment: { previewUrl: string } }).attachment
      .previewUrl;

    const demoConv = ((await (
      await fetch(`${baseUrl1}/api/conversations`, {
        method: "POST",
        headers: { ...eval1.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Persisted Neon Demo", categoryHint: "image", mode: "demo" }),
      })
    ).json()) as { conversation: { id: string } }).conversation;
    savedDemoConvId = demoConv.id;

    const demoMsg = await fetch(`${baseUrl1}/api/conversations/${savedDemoConvId}/messages`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Minimalist ceramic mug", askWhenAmbiguous: false }),
    });
    const demoPlan = parseSseFrames(await demoMsg.text()).at(-1)!.data.snapshot as {
      responseId: string;
      pendingInputs: Array<{ id: string }>;
    };
    const demoApprove = await fetch(`${baseUrl1}/api/responses/${demoPlan.responseId}/answer`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: demoPlan.pendingInputs[0].id,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    const demoDone = parseSseFrames(await demoApprove.text()).at(-1)!.data.snapshot as {
      responseId: string;
      artifacts: Array<{ id: string }>;
    };
    savedDemoResponseId = demoDone.responseId;
    savedDemoArtifactId = demoDone.artifacts[0].id;
  } finally {
    (app1.locals.dispose as (() => void) | undefined)?.();
    server1.close();
  }

  // Server instance 2 (fresh in-memory services simulating full process restart on Render!)
  const authStore2 = new PostgresAuthStore(pool);
  const convStore2 = new PostgresConversationStore(pool);
  const authService2 = createAuthService({ store: authStore2, bcryptRounds: 4 });
  const cfService2 = createCloudflareImageService({ accountId: "cf_pg_acct", apiToken: "cf_pg_tok" });
  const app2 = createApp({
    store: convStore2,
    authStore: authStore2,
    authService: authService2,
    authSecret: sharedSecret,
    cloudflareService: cfService2,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
  });
  const server2 = app2.listen(0, "127.0.0.1");
  await once(server2, "listening");
  const baseUrl2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

  try {
    const authHeaders = { Authorization: `Bearer ${savedToken}` };

    // Existing session + conversations survive restart
    const meAfterRestart = await fetch(`${baseUrl2}/api/auth/me`, { headers: authHeaders });
    assert.equal(meAfterRestart.status, 200);

    const listAfterRestart = await fetch(`${baseUrl2}/api/conversations`, { headers: authHeaders });
    assert.equal(listAfterRestart.status, 200);
    const listJson = (await listAfterRestart.json()) as { conversations: Array<{ id: string }> };
    assert.equal(listJson.conversations.length, 2);

    // Persisted Cloudflare asset preview & download survive restart despite fresh CloudflareImageService
    const cfDlAfterRestart = await fetch(
      `${baseUrl2}/api/media/download?conversationId=${savedCfConvId}&artifactId=${savedCfArtifactId}`,
      { headers: authHeaders },
    );
    assert.equal(cfDlAfterRestart.status, 200);
    assert.deepEqual(new Uint8Array(await cfDlAfterRestart.arrayBuffer()), VALID_PNG_BYTES);

    // Signed upload URL re-verified across restart
    const upAfterRestart = await fetch(`${baseUrl2}${savedUploadUrl}`);
    assert.equal(upAfterRestart.status, 200);
    assert.deepEqual(new Uint8Array(await upAfterRestart.arrayBuffer()), VALID_PNG_BYTES);

    // Persisted Demo response snapshot & download survive restart despite fresh DemoAgentService
    const respAfterRestart = await fetch(`${baseUrl2}/api/responses/${savedDemoResponseId}`, {
      headers: authHeaders,
    });
    assert.equal(respAfterRestart.status, 200);

    const demoDlAfterRestart = await fetch(
      `${baseUrl2}/api/media/download?conversationId=${savedDemoConvId}&artifactId=${savedDemoArtifactId}`,
      { headers: authHeaders },
    );
    assert.equal(demoDlAfterRestart.status, 200);

    // Eval 2 still cannot view Eval 1's restarted DB rows
    const login2 = await fetch(`${baseUrl2}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "pg_eval_2", password: "EvalPassword-Test-1234!" }),
    });
    const token2 = ((await login2.json()) as { token: string }).token;
    const crossList = await fetch(`${baseUrl2}/api/conversations`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    assert.equal(((await crossList.json()) as { conversations: unknown[] }).conversations.length, 0);
    const crossGet = await fetch(`${baseUrl2}/api/conversations/${savedCfConvId}`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    assert.equal(crossGet.status, 403);

    // Simulated Neon outage returns 503 DATABASE_UNAVAILABLE safely without leaking secrets
    pool.simulateConnectionFailure = true;
    const dbDownRes = await fetch(`${baseUrl2}/api/conversations`, { headers: authHeaders });
    assert.equal(dbDownRes.status, 503);
    const dbDownJson = (await dbDownRes.json()) as { error: { code: string; message: string } };
    assert.equal(dbDownJson.error.code, "DATABASE_UNAVAILABLE");
    assert.equal(dbDownJson.error.message.includes("ECONNREFUSED"), false);
  } finally {
    pool.simulateConnectionFailure = false;
    (app2.locals.dispose as (() => void) | undefined)?.();
    server2.close();
  }
});

test("Security headers, Render trust proxy, strict CORS, production env validation, request IDs, and log redaction", async () => {
  // 1. Secret redaction covers Neon PostgreSQL URLs and query secrets
  const scrubbed = redactSecrets(
    "Error connecting to postgresql://neon_user:superSecretPass@ep-pooler.us-east-2.aws.neon.tech/db during GET /api/media/uploads/1/2?sig=mySig&token=tok123",
  );
  assert.equal(scrubbed.includes("superSecretPass"), false);
  assert.equal(scrubbed.includes("mySig"), false);
  assert.equal(scrubbed.includes("tok123"), false);
  assert.match(scrubbed, /postgresql:\/\/\[REDACTED\]@/);

  // 2. Production env validation enforces required vars and disallows localhost/HTTP/wildcard CORS
  assert.throws(
    () =>
      parseBackendEnv({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://u:p@host/db",
        AUTH_SECRET: "a".repeat(32),
      }),
    /FRONTEND_ORIGIN/i,
  );
  assert.throws(
    () =>
      parseBackendEnv({
        NODE_ENV: "production",
        FRONTEND_ORIGIN: "http://localhost:5174",
        DATABASE_URL: "postgresql://u:p@host/db",
        AUTH_SECRET: "a".repeat(32),
      }),
    /https:\/\//i,
  );
  assert.throws(
    () =>
      parseBackendEnv({
        NODE_ENV: "production",
        FRONTEND_ORIGIN: "https://creativeflow-ai-ecru.vercel.app",
        AUTH_SECRET: "a".repeat(32),
      }),
    /DATABASE_URL/i,
  );
  assert.throws(
    () =>
      parseBackendEnv({
        NODE_ENV: "production",
        FRONTEND_ORIGIN: "https://creativeflow-ai-ecru.vercel.app",
        DATABASE_URL: "postgresql://u:p@host/db",
        AUTH_SECRET: "short",
      }),
    /AUTH_SECRET/i,
  );
  const validProdEnv = parseBackendEnv({
    NODE_ENV: "production",
    FRONTEND_ORIGIN: "https://creativeflow-ai-ecru.vercel.app/",
    DATABASE_URL: "postgresql://user:pass@neon.tech/creativeflow?sslmode=require",
    AUTH_SECRET: "strong-production-secret-at-least-32-chars",
  });
  assert.deepEqual(validProdEnv.frontendOrigins, ["https://creativeflow-ai-ecru.vercel.app"]);
  assert.equal(validProdEnv.trustProxy, 1);

  // 3. Express app headers, trust proxy, request ID correlation, and strict CORS
  const store = new InMemoryConversationStore();
  const app = createApp({
    store,
    allowedOrigins: ["https://creativeflow-ai-ecru.vercel.app"],
    trustProxy: 1,
    isProduction: true,
    rateLimitConfig: { loginMax: 2 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      headers: {
        Origin: "https://creativeflow-ai-ecru.vercel.app",
        "X-Request-Id": "eval_req_12345",
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-powered-by"), null);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(res.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
    assert.match(res.headers.get("strict-transport-security") ?? "", /max-age=31536000/);
    assert.equal(res.headers.get("x-request-id"), "eval_req_12345");
    assert.equal(res.headers.get("access-control-allow-origin"), "https://creativeflow-ai-ecru.vercel.app");

    // Evil origin rejected by CORS and malicious X-Request-Id replaced
    const evilRes = await fetch(`${baseUrl}/api/nonexistent`, {
      headers: {
        Origin: "https://evil.example",
        "X-Request-Id": "bad header; <script>alert(1)</script>",
      },
    });
    assert.equal(evilRes.status, 404);
    assert.equal(evilRes.headers.get("access-control-allow-origin"), null);
    const assignedId = evilRes.headers.get("x-request-id") ?? "";
    assert.match(assignedId, /^[0-9a-f-]{36}$/i);
    const errBody = (await evilRes.json()) as { error: { requestId: string } };
    assert.equal(errBody.error.requestId, assignedId);

    // Trust proxy 1 isolates rate limiting by the rightmost Render-forwarded hop rather than spoofed header prefix
    const loginAttempt1 = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "1.1.1.1, 203.0.113.55",
      },
      body: JSON.stringify({ username: "probe_user", password: "bad" }),
    });
    assert.equal(loginAttempt1.status, 503);
    const loginAttempt2 = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "9.9.9.9, 203.0.113.55",
      },
      body: JSON.stringify({ username: "probe_user", password: "bad" }),
    });
    assert.equal(loginAttempt2.status, 503);
    const loginAttempt3 = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "8.8.8.8, 203.0.113.55",
      },
      body: JSON.stringify({ username: "probe_user", password: "bad" }),
    });
    assert.equal(loginAttempt3.status, 429);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("H-1: Live clarification & approval complete under MAX_CONCURRENT_LIVE_RUNS_PER_USER=1, block genuinely active runs, and reconcile orphaned runs", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });

  let stage: "clarify" | "approve" | "executing" = "clarify";
  let releaseExecuting!: () => void;
  const executingGate = new Promise<void>((resolve) => {
    releaseExecuting = resolve;
  });

  const makeView = (overrides: {
    id: string;
    status: string;
    phase: string;
    sequence_number: number;
    output_text?: string;
    pending_inputs?: Array<Record<string, unknown>>;
  }) => {
    const pendingInputs = overrides.pending_inputs ?? [];
    const outputText = overrides.output_text ?? "";
    return {
      id: overrides.id,
      type: "fal.agent.response",
      status: overrides.status,
      output: [
        ...(outputText
          ? [
              {
                id: `msg_${overrides.sequence_number}`,
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: outputText, annotations: [] }],
              },
            ]
          : []),
        ...pendingInputs,
      ],
      error: null,
      usage: null,
      fal: {
        conversation_id: "fal_conv_h1",
        phase: overrides.phase,
        sequence_number: overrides.sequence_number,
        pending_input_ids: pendingInputs.map((p) => String(p.id)),
        final_artifact_ids: [],
      },
      output_text: outputText,
      artifacts: [],
      final_artifacts: [],
      pending_inputs: pendingInputs,
    };
  };

  const mockFalClient = {
    conversations: {
      create: async () => ({ id: "fal_conv_h1", title: null, active_response_ids: [] }),
    },
    responses: {
      create: async () => {
        if (stage === "executing") {
          return makeView({
            id: "resp_h1_second",
            status: "in_progress",
            phase: "running",
            sequence_number: 1,
          });
        }
        return makeView({
          id: "resp_h1",
          status: "in_progress",
          phase: "waiting_for_input",
          sequence_number: 2,
          output_text: "Which lighting style would you like?",
          pending_inputs: [
            {
              id: "req_clarify_h1",
              type: "fal.input_request",
              kind: "clarification",
              status: "pending",
              prompt: "Lighting direction",
              questions: [
                {
                  id: "q_light",
                  text: "Pick lighting",
                  multiple: false,
                  allow_text: true,
                  options: [{ id: "opt_warm", label: "Warm golden hour" }],
                },
              ],
            },
          ],
        });
      },
      answer: async (id: string, input: { answer: { kind: string; decision?: string } }) => {
        if (input.answer.kind === "answers") {
          stage = "approve";
          return makeView({ id, status: "in_progress", phase: "running", sequence_number: 3 });
        }
        stage = "executing";
        return makeView({ id, status: "in_progress", phase: "running", sequence_number: 5 });
      },
      stream: async function* (id: string) {
        if (stage === "approve") {
          yield makeView({
            id,
            status: "in_progress",
            phase: "waiting_for_input",
            sequence_number: 4,
            output_text: "Plan ready for approval.",
            pending_inputs: [
              {
                id: "req_approve_h1",
                type: "fal.input_request",
                kind: "approval",
                status: "pending",
                prompt: "Proceed with image generation?",
                target: { item_id: "op_h1", revision: 1 },
              },
            ],
          });
          return;
        }
        yield makeView({
          id,
          status: "in_progress",
          phase: "running",
          sequence_number: 6,
          output_text: "Generating image...",
        });
        await executingGate;
        yield makeView({
          id,
          status: "completed",
          phase: "finished",
          sequence_number: 7,
          output_text: "Completed studio render.",
        });
      },
    },
  } as unknown as AgentClient;

  const falAgent = createFalAgentService(() => mockFalClient);

  const app = createApp({
    store,
    authStore,
    authService,
    agentService: falAgent,
    maxConcurrentLiveRunsPerUser: 1,
    rateLimitConfig: { generationMax: 100, apiMax: 100 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const eval1 = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "h1_eval", dailyLiveLimit: 20 },
    });

    const conv1Res = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "H1 Flow", categoryHint: "image", mode: "live" }),
    });
    const conv1Id = ((await conv1Res.json()) as { conversation: { id: string } }).conversation.id;

    // 1. Prompt triggers waiting_for_input (clarification)
    const msgRes = await fetch(`${baseUrl}/api/conversations/${conv1Id}/messages`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Warm minimalist studio shot", askWhenAmbiguous: true }),
    });
    assert.equal(msgRes.status, 200);
    await msgRes.text();

    // 2. Submitting clarification answer MUST NOT deadlock even with MAX_CONCURRENT_LIVE_RUNS_PER_USER=1
    const clarifyAns = await fetch(`${baseUrl}/api/responses/resp_h1/answer`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: "req_clarify_h1",
        answer: {
          kind: "answers",
          answers: [{ questionId: "q_light", selectedOptionIds: ["opt_warm"] }],
        },
      }),
    });
    assert.equal(clarifyAns.status, 200);
    const approveFrames = parseSseFrames(await clarifyAns.text());
    assert.equal(
      (approveFrames.at(-1)?.data.snapshot as { phase?: string }).phase,
      "waiting_for_input",
    );

    // 3. Approving MUST resume cleanly while holding execution open
    const approvePromise = fetch(`${baseUrl}/api/responses/resp_h1/answer`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: "req_approve_h1",
        answer: { kind: "approval", decision: "approve" },
      }),
    });

    // Wait one tick so the approval stream enters executingGate
    await new Promise((r) => setTimeout(r, 40));

    // 4. While resp_h1 is genuinely running, a second conversation MUST be rejected 429
    const conv2Res = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "H1 Second", categoryHint: "image", mode: "live" }),
    });
    const conv2Id = ((await conv2Res.json()) as { conversation: { id: string } }).conversation.id;

    const blockedSecond = await fetch(`${baseUrl}/api/conversations/${conv2Id}/messages`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Parallel prompt while executing" }),
    });
    assert.equal(blockedSecond.status, 429);
    const blockedJson = (await blockedSecond.json()) as { error: { code: string } };
    assert.equal(blockedJson.error.code, "CONCURRENT_GENERATION_LIMIT");

    // Release active execution and confirm completion
    releaseExecuting();
    const approveRes = await approvePromise;
    assert.equal(approveRes.status, 200);
    const finalFrames = parseSseFrames(await approveRes.text());
    assert.equal(
      (finalFrames.at(-1)?.data.snapshot as { status?: string }).status,
      "completed",
    );

    // 5. Simulate an orphaned interrupted run in store -> next live prompt reconciles & unblocks cleanly
    const conv3Res = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "H1 Orphan", categoryHint: "image", mode: "live" }),
    });
    const conv3Id = ((await conv3Res.json()) as { conversation: { id: string } }).conversation.id;
    await store.upsertAssistantSnapshot(conv3Id, eval1.userId, "orphan_msg", {
      responseId: "cf_orphan_dead",
      conversationId: conv3Id,
      falConversationId: "cf_conv_dead",
      status: "in_progress",
      phase: "running",
      sequenceNumber: 1,
      outputText: "Working...",
      planSummary: null,
      operations: [],
      pendingInputs: [],
      artifacts: [],
      error: null,
      isDemo: false,
      provider: "cloudflare",
      stopped: false,
      terminal: false,
    });

    stage = "clarify";
    const unblockedRes = await fetch(`${baseUrl}/api/conversations/${conv2Id}/messages`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Fresh turn after orphaned run cleanup" }),
    });
    assert.equal(unblockedRes.status, 200);
    await unblockedRes.text();
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("H-2: Atomic PostgreSQL quota prevents parallel overshoot, preserves preflight failures, and keeps Demo Mode exempt", async () => {
  const pool = new FakeNeonPool();
  await runMigrations(pool);
  const authStore = new PostgresAuthStore(pool);
  const store = new PostgresConversationStore(pool);
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });

  let cfCalls = 0;
  const slowCfService = createCloudflareImageService({
    accountId: "cf_h2_acct",
    apiToken: "cf_h2_tok",
    fetchImpl: async () => {
      cfCalls += 1;
      await new Promise((r) => setTimeout(r, 35));
      return new Response(JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  const app = createApp({
    store,
    authStore,
    authService,
    cloudflareService: slowCfService,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
    maxConcurrentLiveRunsPerUser: 5,
    rateLimitConfig: { generationMax: 100, apiMax: 100 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const user = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "h2_quota_eval", dailyLiveLimit: 1 },
    });

    const convIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const cRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ title: `H2 Live ${i}`, categoryHint: "image", mode: "live" }),
      });
      convIds.push(((await cRes.json()) as { conversation: { id: string } }).conversation.id);
    }

    // 1. Failed preflight validation (missing image for edit, or oversized prompt) MUST NOT consume quota
    const badPreflight = await fetch(`${baseUrl}/api/conversations/${convIds[0]}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x".repeat(2500) }),
    });
    assert.equal(badPreflight.status, 400);
    assert.equal(await store.countDailyLiveGenerations(user.userId), 0);

    // 2. Race 3 simultaneous generation requests under dailyLiveLimit=1
    const raceResponses = await Promise.all(
      convIds.map((id, idx) =>
        fetch(`${baseUrl}/api/conversations/${id}/messages`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: `Ceramic lamp ${idx}` }),
        }),
      ),
    );
    const statuses = raceResponses.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 429, 429]);
    await Promise.all(raceResponses.map((r) => r.text()));

    assert.equal(cfCalls, 1);
    assert.equal(await store.countDailyLiveGenerations(user.userId), 1);

    // 3. Demo Mode remains completely usable without consuming live quota
    const demoConvRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "H2 Demo", categoryHint: "image", mode: "demo" }),
    });
    const demoConvId = ((await demoConvRes.json()) as { conversation: { id: string } }).conversation.id;
    const demoMsg = await fetch(`${baseUrl}/api/conversations/${demoConvId}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Golden retriever in a park", askWhenAmbiguous: false }),
    });
    assert.equal(demoMsg.status, 200);
    await demoMsg.text();
    assert.equal(await store.countDailyLiveGenerations(user.userId), 1);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("M-1: Pending direct-edit approval state survives backend restart and unresumable upstream 404 returns 409 RESPONSE_UNRESUMABLE", async () => {
  const pool = new FakeNeonPool();
  await runMigrations(pool);
  const sharedSecret = "m1-restart-secret-value-at-least-32-chars!";
  const uploadCalls: string[] = [];

  const createMockFalForEdit = (onAnswerNotFound = false) =>
    createFalAgentService(
      () =>
        ({
          conversations: {
            create: async () => ({ id: "fal_conv_m1", title: null, active_response_ids: [] }),
          },
          responses: {
            create: async () => {
              const pendingReq = {
                id: "req_clarify_404",
                type: "fal.input_request",
                kind: "clarification",
                status: "pending",
                prompt: "Confirm style",
                questions: [
                  { id: "q1", text: "Style", multiple: false, allow_text: true, options: [] },
                ],
              };
              return {
                id: "resp_unresumable",
                status: "in_progress",
                output: [pendingReq],
                error: null,
                usage: null,
                fal: {
                  conversation_id: "fal_conv_m1",
                  phase: "waiting_for_input",
                  sequence_number: 2,
                  pending_input_ids: ["req_clarify_404"],
                  final_artifact_ids: [],
                },
                output_text: "Need clarification",
                artifacts: [],
                final_artifacts: [],
                pending_inputs: [pendingReq],
              };
            },
            answer: async () => {
              if (onAnswerNotFound) {
                const err = new Error("Not found") as Error & { status?: number };
                err.status = 404;
                throw err;
              }
              throw new Error("unexpected");
            },
          },
        }) as unknown as AgentClient,
      () => async () => {
        const url = `https://v3.fal.media/files/uploaded-${uploadCalls.length}.png`;
        uploadCalls.push(url);
        return url;
      },
      () => async () => ({
        requestId: "req_edit_restart_1",
        data: {
          images: [
            {
              url: "https://v3.fal.media/files/edited-after-restart.png",
              content_type: "image/png",
              width: 1024,
              height: 1024,
            },
          ],
        },
      }),
    );

  // Instance 1 creates pending edit approval
  const authStore1 = new PostgresAuthStore(pool);
  const store1 = new PostgresConversationStore(pool);
  const authService1 = createAuthService({ store: authStore1, bcryptRounds: 4 });
  const app1 = createApp({
    store: store1,
    authStore: authStore1,
    authService: authService1,
    authSecret: sharedSecret,
    agentService: createMockFalForEdit(),
    rateLimitConfig: { generationMax: 100, apiMax: 100 },
  });
  const server1 = app1.listen(0, "127.0.0.1");
  await once(server1, "listening");
  const baseUrl1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`;

  let savedToken = "";
  let convId = "";
  let pendingResponseId = "";
  let approvalInputId = "";

  try {
    const eval1 = await seedAndLoginTestEvaluator({
      baseUrl: baseUrl1,
      authStore: authStore1,
      authService: authService1,
      account: { username: "m1_eval", dailyLiveLimit: 20 },
    });
    savedToken = eval1.token;

    const convRes = await fetch(`${baseUrl1}/api/conversations`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "M1 Edit Restart", categoryHint: "image", mode: "live" }),
    });
    convId = ((await convRes.json()) as { conversation: { id: string } }).conversation.id;

    const uploadRes = await fetch(`${baseUrl1}/api/media/upload?conversationId=${convId}`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "image/png", "X-Filename": "source.png" },
      body: VALID_PNG_BYTES,
    });
    const uploadId = ((await uploadRes.json()) as { attachment: { id: string } }).attachment.id;

    const msgRes = await fetch(`${baseUrl1}/api/conversations/${convId}/messages`, {
      method: "POST",
      headers: { ...eval1.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Replace background with golden autumn forest",
        falModel: "google/nano-banana-2.1/edit",
        reviewBeforeGenerating: true,
        attachments: [{ kind: "upload", id: uploadId }],
      }),
    });
    assert.equal(msgRes.status, 200);
    const frames = parseSseFrames(await msgRes.text());
    const waitingSnap = frames.at(-1)?.data.snapshot as {
      responseId: string;
      phase: string;
      pendingInputs: Array<{ id: string; kind: string }>;
    };
    assert.equal(waitingSnap.phase, "waiting_for_input");
    assert.equal(waitingSnap.pendingInputs[0].kind, "approval");
    pendingResponseId = waitingSnap.responseId;
    approvalInputId = waitingSnap.pendingInputs[0].id;
  } finally {
    (app1.locals.dispose as (() => void) | undefined)?.();
    server1.close();
  }

  // Instance 2: fresh FalAgentService (no in-memory directEditRuns!) backed by the same Postgres pool
  const authStore2 = new PostgresAuthStore(pool);
  const store2 = new PostgresConversationStore(pool);
  const authService2 = createAuthService({ store: authStore2, bcryptRounds: 4 });
  const app2 = createApp({
    store: store2,
    authStore: authStore2,
    authService: authService2,
    authSecret: sharedSecret,
    agentService: createMockFalForEdit(true),
    rateLimitConfig: { generationMax: 100, apiMax: 100 },
  });
  const server2 = app2.listen(0, "127.0.0.1");
  await once(server2, "listening");
  const baseUrl2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

  try {
    const authHeaders = { Authorization: `Bearer ${savedToken}` };
    const approveAfterRestart = await fetch(`${baseUrl2}/api/responses/${pendingResponseId}/answer`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: approvalInputId,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(approveAfterRestart.status, 200);
    const doneFrames = parseSseFrames(await approveAfterRestart.text());
    const doneSnap = doneFrames.at(-1)?.data.snapshot as {
      status: string;
      artifacts: Array<{ id: string }>;
    };
    assert.equal(doneSnap.status, "completed");
    assert.equal(doneSnap.artifacts.length, 1);

    // Pending edit metadata should have been cleared upon terminal completion
    const clearedPending = await store2.getPendingDirectEdit(pendingResponseId, (await authService2.verifySessionToken(savedToken))!.user.id);
    assert.equal(clearedPending, undefined);

    // Also test upstream 404 unresumable error handling returns 409 RESPONSE_UNRESUMABLE
    const clarifyMsg = await fetch(`${baseUrl2}/api/conversations/${convId}/messages`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Make a lamp", askWhenAmbiguous: true }),
    });
    assert.equal(clarifyMsg.status, 200);
    await clarifyMsg.text();

    const deadAnswer = await fetch(`${baseUrl2}/api/responses/resp_unresumable/answer`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: "req_clarify_404",
        answer: {
          kind: "answers",
          answers: [{ questionId: "q1", selectedOptionIds: [], text: "Warm matte" }],
        },
      }),
    });
    assert.equal(deadAnswer.status, 409);
    const errJson = (await deadAnswer.json()) as { error: { code: string } };
    assert.equal(errJson.error.code, "RESPONSE_UNRESUMABLE");
  } finally {
    (app2.locals.dispose as (() => void) | undefined)?.();
    server2.close();
  }
});

test("M-2: IP login rate limiter stops rotating-username brute force and separates health/media buckets", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({
    store,
    authStore,
    authService,
    trustProxy: 1,
    rateLimitConfig: {
      loginIpMax: 3,
      loginMax: 20,
      authIpMax: 50,
      healthPublicMax: 2,
      mediaAccessMax: 10,
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await authStore.syncEvaluatorAccounts(
      [
        {
          id: "m2_seed",
          username: "existing_eval",
          displayName: "Existing",
          password: "valid-password-123",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
      ],
      4,
    );

    // Exhaust public health bucket (max=2) -> 3rd returns 429
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 429);

    // Exhausted /api/health MUST NOT consume /api/auth/login IP bucket
    for (const rotatingUser of ["user_a", "user_b", "user_c"]) {
      const attempt = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "198.51.100.44",
        },
        body: JSON.stringify({ username: rotatingUser, password: "wrong-password" }),
      });
      assert.equal(attempt.status, 401);
    }

    // 4th attempt from same IP with a brand-new username MUST trigger 429 from loginIpLimiter
    const blockedIpAttempt = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.44",
      },
      body: JSON.stringify({ username: "user_d", password: "wrong-password" }),
    });
    assert.equal(blockedIpAttempt.status, 429);
    const errJson = (await blockedIpAttempt.json()) as { error: { code: string } };
    assert.equal(errJson.error.code, "LOGIN_RATE_LIMITED");
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("M-3, M-4, L-1, L-2, L-3: Chunked upload cutoff, upload storage quota lock, ext normalization, /demo scoping, lazy fal conversation, and /media/refresh", async () => {
  const pool = new FakeNeonPool();
  await runMigrations(pool);
  const authStore = new PostgresAuthStore(pool);
  const store = new PostgresConversationStore(pool);
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });

  let remoteFalConvCreates = 0;
  let retrieveArtifactCalls = 0;

  const mockFal = createFalAgentService(
    () =>
      ({
        conversations: {
          create: async () => {
            remoteFalConvCreates += 1;
            return { id: `fal_lazy_${remoteFalConvCreates}`, title: null, active_response_ids: [] };
          },
        },
        responses: {
          create: async () => ({
            id: "resp_lazy_1",
            status: "completed",
            output: [],
            error: null,
            usage: null,
            fal: {
              conversation_id: "fal_lazy_1",
              phase: "finished",
              sequence_number: 1,
              pending_input_ids: [],
              final_artifact_ids: [],
            },
            output_text: "Done",
            artifacts: [],
            final_artifacts: [],
            pending_inputs: [],
          }),
        },
        artifacts: {
          retrieve: async (id: string) => {
            retrieveArtifactCalls += 1;
            return {
              id,
              type: "fal.artifact",
              kind: "media",
              media_type: "image",
              revision: 2,
              files: [
                {
                  role: "primary",
                  url: "https://v3.fal.media/files/refreshed-fresh-signed.png",
                  mime_type: "image/png",
                  url_expires_at: new Date(Date.now() + 3600_000).toISOString(),
                },
              ],
            };
          },
        },
      }) as unknown as AgentClient,
  );

  const app = createApp({
    store,
    authStore,
    authService,
    agentService: mockFal,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
    maxUserUploadStorageBytes: 25 * 1024 * 1024,
    rateLimitConfig: { uploadMax: 100, apiMax: 100 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const owner = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "m3_owner", dailyLiveLimit: 20 },
    });
    const other = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "m3_other", dailyLiveLimit: 20 },
    });

    // L-3: Creating an empty live conversation MUST NOT call remote fal conversations.create eagerly
    const liveConvRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Lazy Conv", categoryHint: "image", mode: "live" }),
    });
    const liveConvId = ((await liveConvRes.json()) as { conversation: { id: string } }).conversation.id;
    assert.equal(remoteFalConvCreates, 0);

    // First prompt creates fal conversation lazily
    const lazyMsg = await fetch(`${baseUrl}/api/conversations/${liveConvId}/messages`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Simple test prompt" }),
    });
    assert.equal(lazyMsg.status, 200);
    await lazyMsg.text();
    assert.equal(remoteFalConvCreates, 1);

    // L-1: Extension normalized from spoofed .html to detected .png
    const extUpload = await fetch(`${baseUrl}/api/media/upload?conversationId=${liveConvId}`, {
      method: "POST",
      headers: {
        ...owner.headers,
        "Content-Type": "application/octet-stream",
        "X-Filename": "../../evil-script.html",
      },
      body: VALID_PNG_BYTES,
    });
    assert.equal(extUpload.status, 201);
    const extUploadJson = (await extUpload.json()) as {
      attachment: { id: string; label: string; previewUrl: string };
    };
    assert.equal(extUploadJson.attachment.label, "evil-script.png");

    // M-3: Chunked upload without Content-Length exceeding 15 MiB image limit MUST be aborted early (413)
    const oversizedStatus = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      let settled = false;
      let gotResponse = false;
      const done = (val: { statusCode: number; body: string }) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port,
          method: "POST",
          path: `/api/media/upload?conversationId=${liveConvId}`,
          headers: {
            ...owner.headers,
            "Content-Type": "application/octet-stream",
            "Transfer-Encoding": "chunked",
          },
        },
        (res) => {
          gotResponse = true;
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            done({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          res.on("close", () =>
            done({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          res.on("error", () =>
            done({
              statusCode: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
        },
      );
      req.on("error", (err) => {
        if (!settled && !gotResponse) reject(err);
      });

      const oneMb = Buffer.alloc(1024 * 1024);
      let chunkIdx = 0;
      req.write(Buffer.from(VALID_PNG_BYTES), () => {
        const writeNext = () => {
          if (gotResponse || settled || req.destroyed) return;
          if (chunkIdx >= 16) {
            req.end();
            return;
          }
          chunkIdx += 1;
          req.write(oneMb, () => {
            if (!gotResponse && !settled && !req.destroyed) {
              setImmediate(writeNext);
            }
          });
        };
        setImmediate(writeNext);
      });
    });
    assert.equal(oversizedStatus.statusCode, 413);
    assert.equal(
      (JSON.parse(oversizedStatus.body) as { error: { code: string } }).error.code,
      "MEDIA_TOO_LARGE",
    );

    // M-3: Invalid magic bytes with claimed image/png MUST be rejected (415)
    const spoofRes = await fetch(`${baseUrl}/api/media/upload?conversationId=${liveConvId}`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "image/png", "X-Filename": "fake.png" },
      body: Buffer.from("<html><script>alert(1)</script></html>"),
    });
    assert.equal(spoofRes.status, 415);

    // L-2: Signed demo asset URLs must fail without conversationId, succeed with demo conversationId
    const demoConvRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "L2 Demo", categoryHint: "image", mode: "demo" }),
    });
    const demoConvId = ((await demoConvRes.json()) as { conversation: { id: string } }).conversation.id;
    const demoMsgRes = await fetch(`${baseUrl}/api/conversations/${demoConvId}/messages`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Minimalist ceramic mug", askWhenAmbiguous: false }),
    });
    const demoPlanSnap = parseSseFrames(await demoMsgRes.text()).at(-1)?.data.snapshot as {
      responseId: string;
      pendingInputs: Array<{ id: string }>;
    };
    const demoDoneRes = await fetch(`${baseUrl}/api/responses/${demoPlanSnap.responseId}/answer`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: demoPlanSnap.pendingInputs[0].id,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    const demoArtifactUrl = (
      parseSseFrames(await demoDoneRes.text()).at(-1)?.data.snapshot as {
        artifacts: Array<{ files: Array<{ url: string }> }>;
      }
    ).artifacts[0].files[0].url;
    const demoParsed = new URL(demoArtifactUrl, baseUrl);
    demoParsed.searchParams.delete("conversationId");
    const unsignedScopedRes = await fetch(demoParsed.toString());
    assert.equal(unsignedScopedRes.status, 403);

    // M-4: /api/media/refresh refreshes expired upstream artifact URL + validates ownership
    await store.upsertArtifact(liveConvId, owner.userId, {
      id: "art_exp_1",
      kind: "image",
      mediaType: "image",
      producedBy: "fal-ai/flux/schnell",
      files: [
        {
          role: "primary",
          url: "https://v3.fal.media/files/expired.png",
          mimeType: "image/png",
          urlExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
    });
    const refreshRes = await fetch(`${baseUrl}/api/media/refresh`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: liveConvId, artifactId: "art_exp_1", fileIndex: 0 }),
    });
    assert.equal(refreshRes.status, 200);
    assert.equal(retrieveArtifactCalls, 1);
    const refreshedBody = (await refreshRes.json()) as {
      previewUrl: string;
      downloadUrl: string;
    };
    assert.equal(
      refreshedBody.previewUrl,
      "https://v3.fal.media/files/refreshed-fresh-signed.png",
    );
    assert.match(refreshedBody.downloadUrl, /\/api\/media\/download\?.*sig=/);

    const refreshUploadRes = await fetch(`${baseUrl}/api/media/refresh`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        conversationId: liveConvId,
        uploadId: extUploadJson.attachment.id,
      }),
    });
    assert.equal(refreshUploadRes.status, 200);
    const refreshedUploadBody = (await refreshUploadRes.json()) as { previewUrl: string };
    assert.match(refreshedUploadBody.previewUrl, /\/api\/media\/uploads\/.*sig=/);

    // Cross-user refresh MUST be rejected 403 FORBIDDEN
    const otherRefresh = await fetch(`${baseUrl}/api/media/refresh`, {
      method: "POST",
      headers: { ...other.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: liveConvId, artifactId: "art_exp_1", fileIndex: 0 }),
    });
    assert.equal(otherRefresh.status, 403);

    // L-3: Pruning 25 uploads preserves message-referenced upload #1 while trimming old unreferenced uploads
    await store.appendMessage(liveConvId, owner.userId, {
      id: "msg_ref_1",
      role: "user",
      text: "Look at attached",
      createdAt: new Date().toISOString(),
      attachments: [
        {
          kind: "upload",
          id: extUploadJson.attachment.id,
          mediaType: "image",
          mimeType: "image/png",
          label: "evil-script.png",
          previewUrl: extUploadJson.attachment.previewUrl,
        },
      ],
    });
    for (let i = 0; i < 23; i += 1) {
      const r = await store.saveUploadWithQuota(
        {
          id: `up_extra_${i}`,
          conversationId: liveConvId,
          userId: owner.userId,
          mediaType: "image",
          mimeType: "image/png",
          filename: `img_${i}.png`,
          sizeBytes: 12,
          buffer: Buffer.from(VALID_PNG_BYTES),
          previewUrl: `/api/media/uploads/${liveConvId}/up_extra_${i}`,
          createdAt: new Date(Date.now() + (i + 1) * 1000).toISOString(),
        },
        10_000,
      );
      assert.equal(r.ok, true);
    }
    const referencedStillExists = await store.getUpload(
      liveConvId,
      owner.userId,
      extUploadJson.attachment.id,
    );
    assert.ok(referencedStillExists);
    const oldestUnreferencedPruned = await store.getUpload(liveConvId, owner.userId, "up_extra_0");
    assert.equal(oldestUnreferencedPruned, undefined);

    // M-3 concurrent upload storage quota lock test directly against saveUploadWithQuota
    const quotaConv = await store.create(owner.userId, { title: "Quota Race", mode: "live" });
    const currentUsed = await store.getUserUploadTotalBytes(owner.userId);
    const tightQuota = currentUsed + 60;
    const [uRace1, uRace2] = await Promise.all([
      store.saveUploadWithQuota(
        {
          id: "race_u1",
          conversationId: quotaConv.id,
          userId: owner.userId,
          mediaType: "image",
          mimeType: "image/png",
          filename: "r1.png",
          sizeBytes: 50,
          buffer: Buffer.from(VALID_PNG_BYTES),
          previewUrl: `/api/media/uploads/${quotaConv.id}/race_u1`,
          createdAt: new Date(Date.now() + 90_000).toISOString(),
        },
        tightQuota,
      ),
      store.saveUploadWithQuota(
        {
          id: "race_u2",
          conversationId: quotaConv.id,
          userId: owner.userId,
          mediaType: "image",
          mimeType: "image/png",
          filename: "r2.png",
          sizeBytes: 50,
          buffer: Buffer.from(VALID_PNG_BYTES),
          previewUrl: `/api/media/uploads/${quotaConv.id}/race_u2`,
          createdAt: new Date(Date.now() + 91_000).toISOString(),
        },
        tightQuota,
      ),
    ]);
    assert.deepEqual(
      [uRace1.ok, uRace2.ok].sort(),
      [false, true],
    );
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("M-5: Evaluator sync disables removed accounts, revokes sessions on removal/password change, preserves unchanged sessions, and ignores empty config safely", async () => {
  const pool = new FakeNeonPool();
  await runMigrations(pool);
  const authStore = new PostgresAuthStore(pool);
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({ store: new PostgresConversationStore(pool), authStore, authService });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await authStore.syncEvaluatorAccounts(
      [
        {
          id: "m5_a",
          username: "eval_keep",
          displayName: "Keep",
          password: "initial-password-1",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
        {
          id: "m5_b",
          username: "eval_remove",
          displayName: "Remove",
          password: "initial-password-2",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
      ],
      4,
    );

    const tokenA = (
      (await (
        await fetch(`${baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: "eval_keep", password: "initial-password-1" }),
        })
      ).json()) as { token: string }
    ).token;
    const tokenB = (
      (await (
        await fetch(`${baseUrl}/api/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: "eval_remove", password: "initial-password-2" }),
        })
      ).json()) as { token: string }
    ).token;

    // 1. Re-sync with IDENTICAL plaintext passwords MUST preserve existing active sessions
    await authStore.syncEvaluatorAccounts(
      [
        {
          id: "m5_a",
          username: "eval_keep",
          displayName: "Keep",
          password: "initial-password-1",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
        {
          id: "m5_b",
          username: "eval_remove",
          displayName: "Remove",
          password: "initial-password-2",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
      ],
      4,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${tokenA}` } }))
        .status,
      200,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${tokenB}` } }))
        .status,
      200,
    );

    // 2. Empty/malformed evaluator array MUST fail safely without disabling existing evaluators
    await authStore.syncEvaluatorAccounts([], 4);
    assert.equal(
      (await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${tokenA}` } }))
        .status,
      200,
    );

    // 3. Remove eval_remove AND rotate eval_keep's password -> BOTH old sessions revoked & eval_remove disabled
    await authStore.syncEvaluatorAccounts(
      [
        {
          id: "m5_a",
          username: "eval_keep",
          displayName: "Keep",
          password: "rotated-password-9",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
      ],
      4,
    );

    assert.equal(
      (await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${tokenB}` } }))
        .status,
      401,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${tokenA}` } }))
        .status,
      401,
    );
    const removedLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "eval_remove", password: "initial-password-2" }),
    });
    assert.equal(removedLogin.status, 403);
    const removedErr = (await removedLogin.json()) as { error: { code: string } };
    assert.equal(removedErr.error.code, "ACCOUNT_DISABLED");

    const newKeepLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "eval_keep", password: "rotated-password-9" }),
    });
    assert.equal(newKeepLogin.status, 200);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("L-4: Deployment CSP policy, migration sequence, and HTML safety contracts hold", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const path = await import("node:path");
  const repoRoot = path.resolve(import.meta.dirname, "../..");

  const vercelJson = JSON.parse(
    readFileSync(path.join(repoRoot, "frontend", "vercel.json"), "utf8"),
  ) as {
    headers?: Array<{
      source: string;
      headers: Array<{ key: string; value: string }>;
    }>;
  };
  const globalHeaders = vercelJson.headers?.find((h) => h.source === "/(.*)")?.headers ?? [];
  const cspHeader = globalHeaders.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
  assert.ok(cspHeader.includes("default-src 'self'"));
  assert.ok(cspHeader.includes("script-src 'self'"));
  assert.ok(cspHeader.includes("style-src 'self'"));
  assert.ok(cspHeader.includes("object-src 'none'"));
  assert.ok(cspHeader.includes("frame-ancestors 'none'"));
  assert.ok(cspHeader.includes("https://creativeflow-ai-9gef.onrender.com"));
  assert.equal(cspHeader.includes("'unsafe-inline'"), false);
  assert.equal(cspHeader.includes("'unsafe-eval'"), false);

  const indexHtml = readFileSync(path.join(repoRoot, "frontend", "index.html"), "utf8");
  assert.equal(/<script(?![^>]*\ssrc=)[^>]*>/i.test(indexHtml), false);
  assert.equal(/<style[\s>]/i.test(indexHtml), false);
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false);

  const migrationFiles = readdirSync(path.join(repoRoot, "backend", "migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  assert.deepEqual(migrationFiles, ["001_initial_schema.sql", "002_audit_hardening.sql"]);
});

function buildPaddedPng(totalSize: number): Buffer {
  assert.ok(totalSize >= VALID_PNG_BYTES.byteLength);
  const buf = Buffer.alloc(totalSize);
  Buffer.from(VALID_PNG_BYTES).copy(buf, 0);
  return buf;
}

async function sendChunkedUpload(params: {
  port: number;
  path: string;
  headers: Record<string, string>;
  chunks: Buffer[];
}): Promise<{ statusCode: number; body: string }> {
  return await new Promise((resolve, reject) => {
    let settled = false;
    let gotResponse = false;
    const finish = (result: { statusCode: number; body: string }) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: params.port,
        method: "POST",
        path: params.path,
        headers: {
          ...params.headers,
          "Transfer-Encoding": "chunked",
        },
      },
      (res) => {
        gotResponse = true;
        const bodyChunks: Buffer[] = [];
        res.on("data", (c: Buffer) => bodyChunks.push(c));
        res.on("end", () =>
          finish({ statusCode: res.statusCode ?? 0, body: Buffer.concat(bodyChunks).toString("utf8") }),
        );
        res.on("close", () =>
          finish({ statusCode: res.statusCode ?? 0, body: Buffer.concat(bodyChunks).toString("utf8") }),
        );
      },
    );
    req.on("error", (err) => {
      if (!settled && !gotResponse) {
        settled = true;
        reject(err);
      }
    });

    let index = 0;
    const writeNext = () => {
      if (settled || gotResponse || req.destroyed) return;
      if (index >= params.chunks.length) {
        req.end();
        return;
      }
      const chunk = params.chunks[index];
      index += 1;
      req.write(chunk, () => {
        if (!settled && !gotResponse && !req.destroyed) {
          setImmediate(writeNext);
        }
      });
    };
    setImmediate(writeNext);
  });
}

test("M-3 regression: in-flight reservation tracker never double-counts, releases once, and enforces exact remaining quota", async () => {
  // 1. Direct tracker contract: exact-once release, idempotency, no cross-request underflow
  const unitTracker = createUploadInFlightTracker();
  const r1 = unitTracker.createReservation("u_tracker");
  const r2 = unitTracker.createReservation("u_tracker");

  assert.equal(r1.tryReserveUpTo(200, 0, 350), true);
  assert.equal(unitTracker.getInFlightBytes("u_tracker"), 200);
  // Repeating at <= reservedBytes does NOT double-count r1 against itself (200 <= 350)
  assert.equal(r1.tryReserveUpTo(200, 0, 350), true);
  assert.equal(unitTracker.getInFlightBytes("u_tracker"), 200);

  // Concurrent r2 exceeds remaining 150 -> rejected without mutating r1 or aggregate
  assert.equal(r2.tryReserveUpTo(200, 0, 350), false);
  assert.equal(r2.tryReserveUpTo(150, 0, 350), true);
  assert.equal(unitTracker.getInFlightBytes("u_tracker"), 350);

  // Releasing r1 multiple times deducts its 200 bytes strictly once and preserves r2's 150
  assert.equal(r1.release(), 200);
  assert.equal(r1.release(), 0);
  assert.equal(r1.release(), 0);
  assert.equal(unitTracker.getInFlightBytes("u_tracker"), 150);
  assert.equal(r1.tryReserveUpTo(10, 0, 350), false);

  assert.equal(r2.release(), 150);
  assert.equal(r2.release(), 0);
  assert.equal(unitTracker.getInFlightBytes("u_tracker"), 0);

  // 2. End-to-end HTTP + PostgreSQL store with 350-byte quota
  const pool = new FakeNeonPool();
  await runMigrations(pool);
  const authStore = new PostgresAuthStore(pool);
  const baseStore = new PostgresConversationStore(pool);
  const tracker = createUploadInFlightTracker();

  let uploadBytesPreflightDelayMs = 0;
  const storeProxy = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === "getUserUploadTotalBytes") {
        return async (userId: string) => {
          if (uploadBytesPreflightDelayMs > 0) {
            await new Promise((r) => setTimeout(r, uploadBytesPreflightDelayMs));
          }
          return await target.getUserUploadTotalBytes(userId);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PostgresConversationStore;

  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({
    store: storeProxy,
    authStore,
    authService,
    maxUserUploadStorageBytes: 350,
    uploadTracker: tracker,
    rateLimitConfig: { uploadMax: 200, apiMax: 200 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const userA = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "m3_quota_a" },
    });
    const convARes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "M3 Exact Quota A", categoryHint: "image", mode: "demo" }),
    });
    const convAId = ((await convARes.json()) as { conversation: { id: string } }).conversation.id;

    // 2a. Confirmed reproduction: 200-byte PNG with Content-Length succeeds under 350-byte quota & 0 stored
    const up200 = await fetch(`${baseUrl}/api/media/upload?conversationId=${convAId}`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "image/png", "X-Filename": "first.png" },
      body: buildPaddedPng(200),
    });
    assert.equal(up200.status, 201);
    assert.equal(tracker.getInFlightBytes(userA.userId), 0);
    assert.equal(await baseStore.getUserUploadTotalBytes(userA.userId), 200);

    // 2b. Upload exceeding remaining 150 bytes fails with 413 (Content-Length & chunked)
    const overCl = await fetch(`${baseUrl}/api/media/upload?conversationId=${convAId}`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "image/png" },
      body: buildPaddedPng(151),
    });
    assert.equal(overCl.status, 413);
    assert.equal(tracker.getInFlightBytes(userA.userId), 0);

    const overChunked = await sendChunkedUpload({
      port,
      path: `/api/media/upload?conversationId=${convAId}`,
      headers: { ...userA.headers, "Content-Type": "image/png" },
      chunks: [buildPaddedPng(100), Buffer.alloc(51)],
    });
    assert.equal(overChunked.statusCode, 413);
    assert.equal(
      (JSON.parse(overChunked.body) as { error: { code: string } }).error.code,
      "STORAGE_QUOTA_EXCEEDED",
    );
    assert.equal(tracker.getInFlightBytes(userA.userId), 0);

    // 2c. Upload exactly equal to remaining 150 bytes succeeds with Content-Length
    const exactCl = await fetch(`${baseUrl}/api/media/upload?conversationId=${convAId}`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "image/png", "X-Filename": "exact.png" },
      body: buildPaddedPng(150),
    });
    assert.equal(exactCl.status, 201);
    assert.equal(tracker.getInFlightBytes(userA.userId), 0);
    assert.equal(await baseStore.getUserUploadTotalBytes(userA.userId), 350);

    // 2d. Chunked upload also enforces exact remaining quota (150 stored + 200 chunked = 350 succeeds; +1 fails)
    const userB = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "m3_quota_b" },
    });
    const convBRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...userB.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "M3 Chunked Exact B", categoryHint: "image", mode: "demo" }),
    });
    const convBId = ((await convBRes.json()) as { conversation: { id: string } }).conversation.id;

    const seedB = await fetch(`${baseUrl}/api/media/upload?conversationId=${convBId}`, {
      method: "POST",
      headers: { ...userB.headers, "Content-Type": "image/png" },
      body: buildPaddedPng(150),
    });
    assert.equal(seedB.status, 201);

    const exactChunked = await sendChunkedUpload({
      port,
      path: `/api/media/upload?conversationId=${convBId}`,
      headers: { ...userB.headers, "Content-Type": "image/png" },
      chunks: [buildPaddedPng(100), Buffer.alloc(100)],
    });
    assert.equal(exactChunked.statusCode, 201);
    assert.equal(await baseStore.getUserUploadTotalBytes(userB.userId), 350);
    assert.equal(tracker.getInFlightBytes(userB.userId), 0);

    // 2e. Existing storage (100) + concurrent reservations (Content-Length & chunked) cannot exceed 350
    const userC = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "m3_quota_c" },
    });
    const convCRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...userC.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "M3 Concurrent C", categoryHint: "image", mode: "demo" }),
    });
    const convCId = ((await convCRes.json()) as { conversation: { id: string } }).conversation.id;

    assert.equal(
      (
        await fetch(`${baseUrl}/api/media/upload?conversationId=${convCId}`, {
          method: "POST",
          headers: { ...userC.headers, "Content-Type": "image/png" },
          body: buildPaddedPng(100),
        })
      ).status,
      201,
    );

    // Race two concurrent 200-byte Content-Length uploads during async preflight -> strictly 1 succeeds, 1 gets 413
    uploadBytesPreflightDelayMs = 25;
    const [raceCl1, raceCl2] = await Promise.all([
      fetch(`${baseUrl}/api/media/upload?conversationId=${convCId}`, {
        method: "POST",
        headers: { ...userC.headers, "Content-Type": "image/png" },
        body: buildPaddedPng(200),
      }),
      fetch(`${baseUrl}/api/media/upload?conversationId=${convCId}`, {
        method: "POST",
        headers: { ...userC.headers, "Content-Type": "image/png" },
        body: buildPaddedPng(200),
      }),
    ]);
    uploadBytesPreflightDelayMs = 0;
    assert.deepEqual([raceCl1.status, raceCl2.status].sort(), [201, 413]);
    assert.equal(await baseStore.getUserUploadTotalBytes(userC.userId), 300);
    assert.equal(tracker.getInFlightBytes(userC.userId), 0);

    // 2f. Active paused Content-Length stream blocks concurrent chunked upload; failed/disconnected/malformed uploads release reservations
    const userD = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "m3_quota_d" },
    });
    const convDRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...userD.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "M3 Disconnects D", categoryHint: "image", mode: "demo" }),
    });
    const convDId = ((await convDRes.json()) as { conversation: { id: string } }).conversation.id;

    // Seed 100 stored bytes (250 remaining)
    assert.equal(
      (
        await fetch(`${baseUrl}/api/media/upload?conversationId=${convDId}`, {
          method: "POST",
          headers: { ...userD.headers, "Content-Type": "image/png" },
          body: buildPaddedPng(100),
        })
      ).status,
      201,
    );

    // Start slow 200-byte Content-Length upload (holds 200 reservation, 50 left)
    let releaseSlowChunk!: () => void;
    const slowComplete = await new Promise<{ statusPromise: Promise<{ statusCode: number; body: string }> }>(
      (resolveStarted) => {
        const req = httpRequest({
          hostname: "127.0.0.1",
          port,
          method: "POST",
          path: `/api/media/upload?conversationId=${convDId}`,
          headers: {
            ...userD.headers,
            "Content-Type": "image/png",
            "Content-Length": "200",
          },
        });
        const statusPromise = new Promise<{ statusCode: number; body: string }>((resolveRes, rejectRes) => {
          req.on("response", (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolveRes({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
            );
          });
          req.on("error", rejectRes);
        });
        req.write(buildPaddedPng(100));
        releaseSlowChunk = () => {
          req.end(Buffer.alloc(100));
        };
        setTimeout(() => resolveStarted({ statusPromise }), 30);
      },
    );

    assert.equal(tracker.getInFlightBytes(userD.userId), 200);
    // Concurrent chunked 100-byte upload exceeds 100 + 200 + 100 > 350 -> rejected 413 cleanly
    const blockedConcurrentChunked = await sendChunkedUpload({
      port,
      path: `/api/media/upload?conversationId=${convDId}`,
      headers: { ...userD.headers, "Content-Type": "image/png" },
      chunks: [buildPaddedPng(40), Buffer.alloc(60)],
    });
    assert.equal(blockedConcurrentChunked.statusCode, 413);
    assert.equal(tracker.getInFlightBytes(userD.userId), 200);

    releaseSlowChunk();
    const slowRes = await slowComplete.statusPromise;
    assert.equal(slowRes.statusCode, 201);
    assert.equal(tracker.getInFlightBytes(userD.userId), 0);
    assert.equal(await baseStore.getUserUploadTotalBytes(userD.userId), 300);

    // Pre-stream abort during async preflight, premature mid-stream disconnect, malformed chunked, & 415 fail release cleanly
    const userE = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "m3_quota_e" },
    });
    const convERes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...userE.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "M3 Abort Recovery E", categoryHint: "image", mode: "demo" }),
    });
    const convEId = ((await convERes.json()) as { conversation: { id: string } }).conversation.id;

    // i. Failed 415 magic-byte upload releases reservation
    const failed415 = await fetch(`${baseUrl}/api/media/upload?conversationId=${convEId}`, {
      method: "POST",
      headers: { ...userE.headers, "Content-Type": "image/png" },
      body: Buffer.alloc(200, 0x41),
    });
    assert.equal(failed415.status, 415);
    assert.equal(tracker.getInFlightBytes(userE.userId), 0);

    // ii. Client disconnects DURING async preflight (pre-stream abort race)
    uploadBytesPreflightDelayMs = 60;
    await new Promise<void>((resolve) => {
      const sock = netConnect(port, "127.0.0.1", () => {
        sock.write(
          `POST /api/media/upload?conversationId=${convEId} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: ${userE.headers.Authorization}\r\nContent-Type: image/png\r\nContent-Length: 200\r\n\r\n`,
        );
        sock.write(VALID_PNG_BYTES);
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 15);
      });
    });
    await new Promise((r) => setTimeout(r, 90));
    uploadBytesPreflightDelayMs = 0;
    assert.equal(tracker.getInFlightBytes(userE.userId), 0);

    // iii. Mid-stream fixed Content-Length client socket disconnect releases reservation
    await new Promise<void>((resolve) => {
      const sock = netConnect(port, "127.0.0.1", () => {
        sock.write(
          `POST /api/media/upload?conversationId=${convEId} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: ${userE.headers.Authorization}\r\nContent-Type: image/png\r\nContent-Length: 200\r\n\r\n`,
        );
        sock.write(VALID_PNG_BYTES);
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 25);
      });
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(tracker.getInFlightBytes(userE.userId), 0);

    // iv. Malformed chunked framing disconnects & releases reservation
    await new Promise<void>((resolve) => {
      const sock = netConnect(port, "127.0.0.1", () => {
        sock.write(
          `POST /api/media/upload?conversationId=${convEId} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: ${userE.headers.Authorization}\r\nContent-Type: image/png\r\nTransfer-Encoding: chunked\r\n\r\nZZZ\r\n`,
        );
        sock.once("close", () => resolve());
        sock.once("error", () => resolve());
        setTimeout(() => sock.destroy(), 200);
      });
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(tracker.getInFlightBytes(userE.userId), 0);

    // Later valid 200-byte upload succeeds cleanly after all failures & disconnects!
    const recoveryUpload = await fetch(`${baseUrl}/api/media/upload?conversationId=${convEId}`, {
      method: "POST",
      headers: { ...userE.headers, "Content-Type": "image/png", "X-Filename": "recovered.png" },
      body: buildPaddedPng(200),
    });
    assert.equal(recoveryUpload.status, 201);
    assert.equal(tracker.getInFlightBytes(userE.userId), 0);
    assert.equal(await baseStore.getUserUploadTotalBytes(userE.userId), 200);
  } finally {
    uploadBytesPreflightDelayMs = 0;
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }

  // 3. Stream timeout releases reservation cleanly and allows subsequent valid upload
  const timeoutPool = new FakeNeonPool();
  await runMigrations(timeoutPool);
  const timeoutAuthStore = new PostgresAuthStore(timeoutPool);
  const timeoutConvStore = new PostgresConversationStore(timeoutPool);
  const timeoutTracker = createUploadInFlightTracker();
  const timeoutAuthService = createAuthService({ store: timeoutAuthStore, bcryptRounds: 4 });
  const timeoutApp = createApp({
    store: timeoutConvStore,
    authStore: timeoutAuthStore,
    authService: timeoutAuthService,
    maxUserUploadStorageBytes: 350,
    uploadTracker: timeoutTracker,
    uploadStreamTimeoutMs: 60,
    rateLimitConfig: { uploadMax: 100, apiMax: 100 },
  });
  const timeoutServer = timeoutApp.listen(0, "127.0.0.1");
  await once(timeoutServer, "listening");
  const timeoutPort = (timeoutServer.address() as AddressInfo).port;
  const timeoutBaseUrl = `http://127.0.0.1:${timeoutPort}`;

  try {
    const tUser = await seedAndLoginTestEvaluator({
      baseUrl: timeoutBaseUrl,
      authStore: timeoutAuthStore,
      authService: timeoutAuthService,
      account: { username: "m3_timeout_user" },
    });
    const tConvId = (
      (await (
        await fetch(`${timeoutBaseUrl}/api/conversations`, {
          method: "POST",
          headers: { ...tUser.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "M3 Timeout", categoryHint: "image", mode: "demo" }),
        })
      ).json()) as { conversation: { id: string } }
    ).conversation.id;

    const timeoutRes = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const sock = netConnect(timeoutPort, "127.0.0.1", () => {
        sock.write(
          `POST /api/media/upload?conversationId=${tConvId} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: ${tUser.headers.Authorization}\r\nContent-Type: image/png\r\nContent-Length: 200\r\nConnection: close\r\n\r\n`,
        );
        sock.write(VALID_PNG_BYTES);
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c: Buffer) => chunks.push(c));
      sock.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const [head, ...rest] = raw.split("\r\n\r\n");
        const statusMatch = /^HTTP\/1\.1 (\d+)/.exec(head);
        resolve({ statusCode: statusMatch ? Number(statusMatch[1]) : 0, body: rest.join("\r\n\r\n") });
      });
      sock.on("error", reject);
    });
    assert.equal(timeoutRes.statusCode, 408);
    assert.equal(
      (JSON.parse(timeoutRes.body) as { error: { code: string } }).error.code,
      "UPLOAD_TIMEOUT",
    );
    assert.equal(timeoutTracker.getInFlightBytes(tUser.userId), 0);

    const postTimeoutSuccess = await fetch(
      `${timeoutBaseUrl}/api/media/upload?conversationId=${tConvId}`,
      {
        method: "POST",
        headers: { ...tUser.headers, "Content-Type": "image/png" },
        body: buildPaddedPng(200),
      },
    );
    assert.equal(postTimeoutSuccess.status, 201);
    assert.equal(timeoutTracker.getInFlightBytes(tUser.userId), 0);
  } finally {
    (timeoutApp.locals.dispose as (() => void) | undefined)?.();
    timeoutServer.closeAllConnections?.();
    timeoutServer.close();
  }
});

test("DB hardening: migration advisory lock, single outer transaction, timeouts, rollback, and deterministic order", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");

  // 1. Single checked-out client, outer BEGIN..COMMIT, lock_timeout, statement_timeout, advisory lock BEFORE schema_migrations check
  const pool = new FakeNeonPool();
  const applied = await runMigrations(pool);
  assert.deepEqual(applied, ["001_initial_schema.sql", "002_audit_hardening.sql"]);

  const beginIdx = pool.recordedSql.findIndex((q) => q.sql === "BEGIN");
  const lockTimeoutIdx = pool.recordedSql.findIndex(
    (q) => q.sql === `SET LOCAL lock_timeout = ${DEFAULT_MIGRATION_LOCK_TIMEOUT_MS}`,
  );
  const stmtTimeoutIdx = pool.recordedSql.findIndex(
    (q) => q.sql === `SET LOCAL statement_timeout = ${DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS}`,
  );
  const lockIdx = pool.recordedSql.findIndex(
    (q) =>
      q.sql === "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))" &&
      q.values[0] === MIGRATION_ADVISORY_LOCK_KEY,
  );
  const createMetaIdx = pool.recordedSql.findIndex((q) =>
    q.sql.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations"),
  );
  const selectMetaIdx = pool.recordedSql.findIndex(
    (q) => q.sql === "SELECT version FROM schema_migrations",
  );
  const commitIdx = pool.recordedSql.findIndex((q) => q.sql === "COMMIT");

  assert.equal(pool.recordedSql.filter((q) => q.sql === "BEGIN").length, 1);
  assert.equal(pool.recordedSql.filter((q) => q.sql === "COMMIT").length, 1);
  assert.ok(beginIdx >= 0);
  assert.ok(lockTimeoutIdx > beginIdx);
  assert.ok(stmtTimeoutIdx > beginIdx);
  assert.ok(lockIdx > stmtTimeoutIdx);
  assert.ok(createMetaIdx > lockIdx);
  assert.ok(selectMetaIdx > createMetaIdx);
  assert.ok(commitIdx > selectMetaIdx);

  // 2. Re-running migrations is idempotent
  const appliedAgain = await runMigrations(pool);
  assert.deepEqual(appliedAgain, []);

  // 3. Concurrent migration runs serialize via the transaction-scoped advisory lock
  const concurrentPool = new FakeNeonPool();
  const [runA, runB] = await Promise.all([
    runMigrations(concurrentPool),
    runMigrations(concurrentPool),
  ]);
  const totalApplied = [...runA, ...runB].sort();
  assert.deepEqual(totalApplied, ["001_initial_schema.sql", "002_audit_hardening.sql"]);
  assert.equal(concurrentPool.migrations.size, 2);

  // 4. Deterministic code-point sorting & rollback on mid-sequence failure
  const tmpDir = mkdtempSync(path.join(tmpdir(), "cf-mig-test-"));
  try {
    writeFileSync(path.join(tmpDir, "001_alpha.sql"), "CREATE TABLE IF NOT EXISTS t_a (id TEXT);");
    writeFileSync(path.join(tmpDir, "002_B_upper.sql"), "CREATE TABLE IF NOT EXISTS t_b (id TEXT);");
    writeFileSync(path.join(tmpDir, "002_a_lower.sql"), "FAIL_INTENTIONAL_SQL;");

    const basePool = new FakeNeonPool();
    const rolledBack = { count: 0 };
    const failingPool: DatabasePool = {
      query: (text, values) => basePool.query(text, values),
      end: () => basePool.end(),
      connect: async () => {
        const inner = await basePool.connect();
        return {
          query: async (text, values) => {
            if (text.includes("FAIL_INTENTIONAL_SQL")) {
              const err = new Error("syntax error at fail token") as Error & { code?: string };
              err.code = "42601";
              throw err;
            }
            if (text.trim().toUpperCase() === "ROLLBACK") {
              rolledBack.count += 1;
            }
            return inner.query(text, values);
          },
          release: () => inner.release(),
        };
      },
    };

    const startedFiles: string[] = [];
    await assert.rejects(
      () =>
        runMigrations(failingPool, tmpDir, {
          onFileStart: (filename) => startedFiles.push(filename),
        }),
      (err: unknown) => (err as { code?: string }).code === "42601",
    );
    assert.deepEqual(startedFiles, ["001_alpha.sql", "002_B_upper.sql", "002_a_lower.sql"]);
    assert.equal(rolledBack.count, 1);
    assert.equal(
      basePool.recordedSql.filter((q) => q.sql === "COMMIT").length,
      0,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DB hardening: SET LOCAL statement_timeout applied across all 6 store transactions and helper validates bounds", async () => {
  // Helper validation
  const dummyClient = {
    queries: [] as string[],
    async query(text: string) {
      this.queries.push(text);
      return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] } as QueryResult;
    },
  };
  await setLocalStatementTimeout(dummyClient, 30_000);
  await setLocalLockTimeout(dummyClient, 15_000);
  assert.deepEqual(dummyClient.queries, [
    "SET LOCAL statement_timeout = 30000",
    "SET LOCAL lock_timeout = 15000",
  ]);
  await assert.rejects(() => setLocalStatementTimeout(dummyClient, 0));
  await assert.rejects(() => setLocalStatementTimeout(dummyClient, 999));
  await assert.rejects(() => setLocalStatementTimeout(dummyClient, 1500.5));
  await assert.rejects(() => setLocalLockTimeout(dummyClient, 999_999));

  const pool = new FakeNeonPool();
  await runMigrations(pool);
  const authStore = new PostgresAuthStore(pool);
  const store = new PostgresConversationStore(pool);

  const countTimeoutStatements = () =>
    pool.recordedSql.filter((q) => q.sql === `SET LOCAL statement_timeout = ${DEFAULT_STATEMENT_TIMEOUT_MS}`)
      .length;

  const beforeStore = countTimeoutStatements();
  await authStore.syncEvaluatorAccounts(
    [
      {
        id: "tx_u1",
        username: "tx_eval",
        displayName: "TX Eval",
        passwordHash: "$2b$10$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
        role: "evaluator",
        dailyLiveLimit: 5,
        isActive: true,
      },
    ],
    4,
    { disableMissing: false },
  );
  assert.equal(countTimeoutStatements(), beforeStore + 1);

  const conv = await store.create("tx_u1", { title: "TX Conv", categoryHint: "image", mode: "live" });
  await store.appendMessage(conv.id, "tx_u1", {
    id: "tx_msg_1",
    role: "user",
    text: "Hello",
    createdAt: new Date().toISOString(),
  });
  assert.equal(countTimeoutStatements(), beforeStore + 2);

  await store.upsertAssistantSnapshot(conv.id, "tx_u1", "tx_asst_1", {
    responseId: "tx_resp_1",
    conversationId: conv.id,
    falConversationId: "tx_fal_1",
    status: "completed",
    phase: "finished",
    sequenceNumber: 1,
    outputText: "Done",
    planSummary: null,
    operations: [],
    activities: [],
    artifacts: [],
    finalArtifactIds: [],
    pendingInputs: [],
    error: null,
    isDemo: false,
    provider: "fal",
    stopped: true,
    terminal: true,
  });
  assert.equal(countTimeoutStatements(), beforeStore + 3);

  await store.saveUpload({
    id: "tx_up_1",
    conversationId: conv.id,
    userId: "tx_u1",
    mediaType: "image",
    mimeType: "image/png",
    filename: "a.png",
    sizeBytes: VALID_PNG_BYTES.byteLength,
    buffer: Buffer.from(VALID_PNG_BYTES),
    previewUrl: `/api/media/uploads/${conv.id}/tx_up_1`,
    createdAt: new Date().toISOString(),
  });
  assert.equal(countTimeoutStatements(), beforeStore + 4);

  const upQuota = await store.saveUploadWithQuota(
    {
      id: "tx_up_2",
      conversationId: conv.id,
      userId: "tx_u1",
      mediaType: "image",
      mimeType: "image/png",
      filename: "b.png",
      sizeBytes: VALID_PNG_BYTES.byteLength,
      buffer: Buffer.from(VALID_PNG_BYTES),
      previewUrl: `/api/media/uploads/${conv.id}/tx_up_2`,
      createdAt: new Date().toISOString(),
    },
    1024,
  );
  assert.equal(upQuota.ok, true);
  assert.equal(countTimeoutStatements(), beforeStore + 5);

  const slot = await store.reserveLiveGenerationSlot({
    userId: "tx_u1",
    conversationId: conv.id,
    provider: "fal",
    modelId: "fal-ai/flux/schnell",
    dailyLiveLimit: 5,
    maxConcurrentLiveRuns: 2,
    staleBeforeIso: new Date(Date.now() - 60_000).toISOString(),
    reservationStaleBeforeIso: new Date(Date.now() - 60_000).toISOString(),
  });
  assert.equal(slot.ok, true);
  assert.equal(countTimeoutStatements(), beforeStore + 6);
});

test("DB hardening: SSL normalizes require to verify-full, rejects insecure overrides, and omits startup statement_timeout", async () => {
  // 1. sslmode=require upgraded to verify-full with explicit rejectUnauthorized: true
  const upgraded = preparePoolConnectionOptions(
    "postgresql://u:p@ep-cool-host.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
    "require",
  );
  assert.equal(new URL(upgraded.connectionString).searchParams.get("sslmode"), "verify-full");
  assert.deepEqual(upgraded.ssl, { rejectUnauthorized: true });

  // 2. Missing sslmode on Neon host gets sslmode=verify-full
  const added = preparePoolConnectionOptions(
    "postgresql://u:p@ep-cool-host.ap-southeast-1.aws.neon.tech/neondb",
    "auto",
  );
  assert.equal(new URL(added.connectionString).searchParams.get("sslmode"), "verify-full");
  assert.deepEqual(added.ssl, { rejectUnauthorized: true });

  // 3. Bare verify-ca upgraded to verify-full; verify-ca with sslrootcert preserved
  const bareVerifyCa = preparePoolConnectionOptions(
    "postgresql://u:p@ep-cool-host.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-ca",
    "require",
  );
  assert.equal(new URL(bareVerifyCa.connectionString).searchParams.get("sslmode"), "verify-full");

  const customCa = preparePoolConnectionOptions(
    "postgresql://u:p@db.example.com/neondb?sslmode=verify-ca&sslrootcert=/etc/ssl/ca.pem",
    "require",
  );
  assert.equal(new URL(customCa.connectionString).searchParams.get("sslmode"), "verify-ca");
  assert.deepEqual(customCa.ssl, { rejectUnauthorized: true });

  // 4. Loopback auto stays non-TLS; loopback require enforces TLS and rejects disable
  assert.equal(preparePoolConnectionOptions("postgresql://u:p@127.0.0.1:5432/db", "auto").ssl, false);
  assert.throws(
    () => preparePoolConnectionOptions("postgresql://u:p@127.0.0.1:5432/db?sslmode=disable", "require"),
    /sslmode=disable/i,
  );

  // 5. Insecure SSL overrides rejected when SSL is required
  for (const badUrl of [
    "postgresql://u:p@ep-host.neon.tech/neondb?sslmode=disable",
    "postgresql://u:p@ep-host.neon.tech/neondb?sslmode=no-verify",
    "postgresql://u:p@ep-host.neon.tech/neondb?sslmode=prefer",
    "postgresql://u:p@ep-host.neon.tech/neondb?sslmode=allow",
    "postgresql://u:p@ep-host.neon.tech/neondb?uselibpqcompat=true&sslmode=require",
    "postgresql://u:p@ep-host.neon.tech/neondb?ssl=0",
    "postgresql://u:p@ep-host.neon.tech/neondb?ssl=false",
    "postgresql://u:p@ep-host.neon.tech/neondb?ssl=no-verify",
  ]) {
    assert.throws(() => preparePoolConnectionOptions(badUrl, "require"), /Insecure PostgreSQL SSL override/i);
  }

  // 6. Pool construction emits no sslmode deprecation warning and omits startup statement_timeout & blanket query_timeout
  const warnings: string[] = [];
  const onWarning = (w: Error) => warnings.push(w.message);
  process.on("warning", onWarning);
  const pool = createNeonPool(
    "postgresql://u:p@ep-cool-host.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
    "require",
  );
  try {
    const poolOpts = (pool as unknown as { options: Record<string, unknown> }).options;
    assert.equal(poolOpts.statement_timeout, undefined);
    assert.equal(poolOpts.query_timeout, undefined);
    assert.deepEqual(poolOpts.ssl, { rejectUnauthorized: true });
    assert.equal(
      new URL(String(poolOpts.connectionString)).searchParams.get("sslmode"),
      "verify-full",
    );
    assert.equal(
      warnings.some((m) => m.includes("SECURITY WARNING")),
      false,
    );
  } finally {
    process.off("warning", onWarning);
    await pool.end();
  }
});

test("DB hardening: redactSecrets and formatSafeMigrationError scrub decoded passwords, bare Neon hosts, and raw stack/error details", () => {
  const dbUrl =
    "postgresql://stg_user_alpha:My%21Complex%23Pass@ep-secret-moon-12345.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full";

  const redacted = redactSecrets(
    "getaddrinfo ENOTFOUND ep-secret-moon-12345.ap-southeast-1.aws.neon.tech user=stg_user_alpha pwd=My!Complex#Pass",
    { secrets: [dbUrl] },
  );
  assert.equal(redacted.includes("ep-secret-moon-12345"), false);
  assert.equal(redacted.includes("stg_user_alpha"), false);
  assert.equal(redacted.includes("My!Complex#Pass"), false);
  assert.equal(redacted.includes("My%21Complex%23Pass"), false);

  const bareHostOnly = redactSecrets(
    "connect ETIMEDOUT ep-other-host-999.us-east-2.aws.neon.tech:5432",
  );
  assert.equal(bareHostOnly.includes("ep-other-host-999"), false);
  assert.match(bareHostOnly, /\[REDACTED_HOST\]/);

  const migErr = new Error(
    "password authentication failed for user stg_user_alpha at ep-secret-moon-12345.ap-southeast-1.aws.neon.tech using My!Complex#Pass",
  ) as Error & { code?: string; detail?: string };
  migErr.code = "28P01";
  migErr.detail = "SUPER_SECRET_DETAIL_NEVER_LOGGED";

  const formatted = formatSafeMigrationError(migErr, {
    file: "002_audit_hardening.sql",
    secrets: [dbUrl],
  });
  assert.match(formatted, /file=002_audit_hardening\.sql/);
  assert.match(formatted, /code=28P01/);
  assert.equal(formatted.includes("stg_user_alpha"), false);
  assert.equal(formatted.includes("ep-secret-moon-12345"), false);
  assert.equal(formatted.includes("My!Complex#Pass"), false);
  assert.equal(formatted.includes("SUPER_SECRET_DETAIL_NEVER_LOGGED"), false);
  assert.equal(formatted.includes("\n    at "), false);
});

test("Generated assets offline persistence: BYTEA save/read, metadata, upsert, restart retrieval, ownership isolation, and deletion cascade", async () => {
  const pool = new FakeNeonPool();
  await runMigrations(pool);
  const sharedSecret = "generated-assets-test-secret-32chars!!";
  const syntheticPng1 = buildPaddedPng(128);
  const syntheticPng2 = Buffer.from(buildPaddedPng(160));
  syntheticPng2[159] = 0x7f;

  // Instance 1 generates a Cloudflare image (mocked fetch — zero network / zero AI calls)
  const authStore1 = new PostgresAuthStore(pool);
  const store1 = new PostgresConversationStore(pool);
  const authService1 = createAuthService({ store: authStore1, bcryptRounds: 4 });
  const cfService1 = createCloudflareImageService({
    accountId: "cf_ga_mock",
    apiToken: "cf_ga_tok",
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: true, result: { image: syntheticPng1.toString("base64") } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const app1 = createApp({
    store: store1,
    authStore: authStore1,
    authService: authService1,
    authSecret: sharedSecret,
    cloudflareService: cfService1,
    rateLimitConfig: { generationMax: 100, apiMax: 100, mediaAccessMax: 200 },
  });
  const server1 = app1.listen(0, "127.0.0.1");
  await once(server1, "listening");
  const baseUrl1 = `http://127.0.0.1:${(server1.address() as AddressInfo).port}`;

  let tokenA = "";
  let tokenB = "";
  let userAId = "";
  let userBId = "";
  let convAId = "";
  let artifactId = "";
  let signedAssetUrl = "";

  try {
    const evalA = await seedAndLoginTestEvaluator({
      baseUrl: baseUrl1,
      authStore: authStore1,
      authService: authService1,
      account: { username: "ga_eval_a", id: "ga_u_a" },
    });
    const evalB = await seedAndLoginTestEvaluator({
      baseUrl: baseUrl1,
      authStore: authStore1,
      authService: authService1,
      account: { username: "ga_eval_b", id: "ga_u_b" },
    });
    tokenA = evalA.token;
    tokenB = evalB.token;
    userAId = evalA.userId;
    userBId = evalB.userId;

    convAId = (
      (await (
        await fetch(`${baseUrl1}/api/conversations`, {
          method: "POST",
          headers: { ...evalA.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "GA Test", categoryHint: "image", mode: "live" }),
        })
      ).json()) as { conversation: { id: string } }
    ).conversation.id;

    const msgRes = await fetch(`${baseUrl1}/api/conversations/${convAId}/messages`, {
      method: "POST",
      headers: { ...evalA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Synthetic test ceramic vase" }),
    });
    assert.equal(msgRes.status, 200);
    const doneSnap = parseSseFrames(await msgRes.text()).at(-1)!.data.snapshot as {
      artifacts: Array<{ id: string; files: Array<{ url: string }> }>;
    };
    artifactId = doneSnap.artifacts[0].id;
    signedAssetUrl = doneSnap.artifacts[0].files[0].url;

    // 1. Verify BYTEA row & metadata persisted in generated_assets
    const stored = await store1.getGeneratedAsset(convAId, userAId, artifactId, 0);
    assert.ok(stored);
    assert.equal(stored.userId, userAId);
    assert.equal(stored.mimeType, "image/png");
    assert.equal(stored.sizeBytes, 128);
    assert.equal(stored.buffer.byteLength, 128);
    assert.deepEqual(stored.buffer, syntheticPng1);
    assert.ok(Number.isFinite(Date.parse(stored.createdAt)));

    // 2. Verify cross-user saveGeneratedAsset cannot overwrite User A's asset
    await store1.saveGeneratedAsset({
      conversationId: convAId,
      artifactId,
      fileIndex: 0,
      userId: userBId,
      mimeType: "image/jpeg",
      sizeBytes: 12,
      buffer: Buffer.alloc(12, 0x99),
      createdAt: new Date().toISOString(),
    });
    const unchanged = await store1.getGeneratedAsset(convAId, userAId, artifactId, 0);
    assert.deepEqual(unchanged?.buffer, syntheticPng1);
    assert.equal(unchanged?.mimeType, "image/png");

    // 3. Verify ON CONFLICT upsert updates in place without duplicating rows
    await store1.saveGeneratedAsset({
      conversationId: convAId,
      artifactId,
      fileIndex: 0,
      userId: userAId,
      mimeType: "image/png",
      sizeBytes: syntheticPng2.byteLength,
      buffer: syntheticPng2,
      createdAt: new Date().toISOString(),
    });
    assert.equal(pool.generatedAssets.size, 1);
    const updated = await store1.getGeneratedAsset(convAId, userAId, artifactId, 0);
    assert.equal(updated?.sizeBytes, 160);
    assert.deepEqual(updated?.buffer, syntheticPng2);
  } finally {
    (app1.locals.dispose as (() => void) | undefined)?.();
    server1.closeAllConnections?.();
    server1.close();
  }

  // Instance 2 simulates restart with cloudflareService: null (DB-only asset retrieval)
  const authStore2 = new PostgresAuthStore(pool);
  const store2 = new PostgresConversationStore(pool);
  const authService2 = createAuthService({ store: authStore2, bcryptRounds: 4 });
  const app2 = createApp({
    store: store2,
    authStore: authStore2,
    authService: authService2,
    authSecret: sharedSecret,
    cloudflareService: null,
    rateLimitConfig: { apiMax: 100, mediaAccessMax: 200 },
  });
  const server2 = app2.listen(0, "127.0.0.1");
  await once(server2, "listening");
  const baseUrl2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

  try {
    const headersA = { Authorization: `Bearer ${tokenA}` };
    const headersB = { Authorization: `Bearer ${tokenB}` };

    // 4. Owner retrieves persisted BYTEA via signed preview URL and download endpoint
    const assetRes = await fetch(`${baseUrl2}${signedAssetUrl}`);
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers.get("content-type"), "image/png");
    assert.equal(assetRes.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await assetRes.arrayBuffer()), syntheticPng2);

    const dlRes = await fetch(
      `${baseUrl2}/api/media/download?conversationId=${convAId}&artifactId=${artifactId}&fileIndex=0`,
      { headers: headersA },
    );
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get("content-disposition") ?? "", /^attachment;/i);
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), syntheticPng2);

    // Missing fileIndex returns 404
    const missingIdx = await fetch(
      `${baseUrl2}/api/media/assets/${convAId}/${artifactId}/1`,
      { headers: headersA },
    );
    assert.equal(missingIdx.status, 404);

    // 5. Ownership isolation enforced
    assert.equal(await store2.getGeneratedAsset(convAId, userBId, artifactId, 0), undefined);
    assert.equal(
      (await fetch(`${baseUrl2}/api/media/assets/${convAId}/${artifactId}/0`, { headers: headersB })).status,
      403,
    );
    assert.equal(
      (
        await fetch(
          `${baseUrl2}/api/media/download?conversationId=${convAId}&artifactId=${artifactId}&fileIndex=0`,
          { headers: headersB },
        )
      ).status,
      403,
    );
    const tamperedUrl = signedAssetUrl.replace(/sig=[^&]+/, "sig=invalid_tampered_sig");
    assert.equal((await fetch(`${baseUrl2}${tamperedUrl}`)).status, 403);

    // 6. User B cannot delete conversation; User A delete cascades generated_assets while preserving usage_ledger (ON DELETE SET NULL)
    assert.equal(
      (await fetch(`${baseUrl2}/api/conversations/${convAId}`, { method: "DELETE", headers: headersB })).status,
      403,
    );
    assert.equal(pool.generatedAssets.size, 1);

    const ledgerBefore = Array.from(pool.usageLedger.values()).filter((l) => l.user_id === userAId);
    assert.equal(ledgerBefore.length, 1);
    assert.equal(ledgerBefore[0].conversation_id, convAId);

    const delRes = await fetch(`${baseUrl2}/api/conversations/${convAId}`, {
      method: "DELETE",
      headers: headersA,
    });
    assert.equal(delRes.status, 200);
    assert.equal(pool.generatedAssets.size, 0);
    assert.equal(await store2.getGeneratedAsset(convAId, userAId, artifactId, 0), undefined);
    assert.equal(
      (await fetch(`${baseUrl2}/api/media/assets/${convAId}/${artifactId}/0`, { headers: headersA })).status,
      404,
    );

    const ledgerAfter = Array.from(pool.usageLedger.values()).filter((l) => l.user_id === userAId);
    assert.equal(ledgerAfter.length, 1);
    assert.equal(ledgerAfter[0].conversation_id, null);
  } finally {
    (app2.locals.dispose as (() => void) | undefined)?.();
    server2.closeAllConnections?.();
    server2.close();
  }
});

// ==================== PHASE H REGRESSION TESTS ====================

test("Phase H #1: cookie-authenticated logout enforces Origin/Referer CSRF check while preserving Bearer and tokenless logout", async () => {
  const allowedOrigin = "https://studio.example.com";
  const authStore = new InMemoryAuthStore();
  const store = new InMemoryConversationStore();
  const authService = createAuthService({
    store: authStore,
    bcryptRounds: 4,
    isProduction: false,
    hasCrossSiteOrigins: false,
  });
  const app = createApp({
    store,
    authStore,
    authService,
    allowedOrigins: [allowedOrigin],
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    let loginSeq = 0;
    const login = async () => {
      loginSeq += 1;
      const { token } = await seedAndLoginTestEvaluator({
        baseUrl,
        authStore,
        authService,
        account: { username: `csrf_user_${loginSeq}` },
      });
      return token;
    };

    const token1 = await login();
    // 1. Disallowed Origin on cookie logout -> 403 and session remains active
    const badOriginRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: `creativeflow_session=${encodeURIComponent(token1)}`,
        Origin: "https://evil.example",
      },
    });
    assert.equal(badOriginRes.status, 403);
    assert.equal(((await badOriginRes.json()) as { error: { code: string } }).error.code, "CSRF_ORIGIN_MISMATCH");
    assert.ok(await authService.verifySessionToken(token1));

    // 2. Missing Origin and Referer on cookie logout -> 403 and session remains active
    const missingOriginRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: `creativeflow_session=${encodeURIComponent(token1)}`,
      },
    });
    assert.equal(missingOriginRes.status, 403);
    assert.ok(await authService.verifySessionToken(token1));

    // 3. Allowed Origin on cookie logout -> 200 and session revoked
    const validOriginRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: `creativeflow_session=${encodeURIComponent(token1)}`,
        Origin: allowedOrigin,
      },
    });
    assert.equal(validOriginRes.status, 200);
    assert.equal(await authService.verifySessionToken(token1), undefined);

    // 4. Allowed Referer on cookie logout -> 200 and session revoked
    const token2 = await login();
    const validRefererRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: `creativeflow_session=${encodeURIComponent(token2)}`,
        Referer: `${allowedOrigin}/settings`,
      },
    });
    assert.equal(validRefererRes.status, 200);
    assert.equal(await authService.verifySessionToken(token2), undefined);

    // 5. Bearer logout without Origin -> 200 and session revoked
    const token3 = await login();
    const bearerRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token3}` },
    });
    assert.equal(bearerRes.status, 200);
    assert.equal(await authService.verifySessionToken(token3), undefined);

    // 6. Tokenless logout clears cookie cleanly without Origin
    const tokenlessRes = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST" });
    assert.equal(tokenlessRes.status, 200);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Phase H #2 & #10: direct-edit caches bound terminal entries, clean aborted conversation artifacts, preserve pending edits, and validate restored URLs", async () => {
  let editSeq = 0;
  const mockAgent = {
    artifacts: {
      retrieve: async (id: string) => {
        const err = new Error(`Artifact ${id} missing remotely`) as Error & { status?: number };
        err.status = 404;
        throw err;
      },
    },
  } as unknown as AgentClient;

  const service = createFalAgentService(
    () => mockAgent,
    () => async () => "https://fal.media/files/input.png",
    () => async () => {
      editSeq += 1;
      return {
        requestId: `req_${editSeq}`,
        data: {
          images: [
            {
              url: `https://fal.media/files/output_${editSeq}.png`,
              content_type: "image/png",
            },
          ],
        },
      };
    },
    { directEditMaxEntries: 2, directEditTtlMs: 25 },
  );

  // Create a paused pending edit (must NOT be evicted by cap or TTL)
  const pending = await service.createResponse({
    conversationId: "conv_pending",
    falConversationId: "fal_pending",
    prompt: "keep pending",
    falModel: "google/nano-banana-2.1/edit",
    reviewBeforeGenerating: true,
    attachments: [
      {
        kind: "upload",
        id: "up_p",
        mediaType: "image",
        mimeType: "image/png",
        filename: "p.png",
        falStorageUrl: "https://fal.media/files/p.png",
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(service.hasDirectEditRun?.(pending.responseId), true);

  // Create 3 completed direct edits in separate conversations
  const completedIds: Array<{ responseId: string; artifactId: string; convId: string }> = [];
  for (let i = 1; i <= 3; i += 1) {
    const convId = `conv_done_${i}`;
    const snap = await service.createResponse({
      conversationId: convId,
      falConversationId: `fal_done_${i}`,
      prompt: `edit ${i}`,
      falModel: "google/nano-banana-2.1/edit",
      attachments: [
        {
          kind: "upload",
          id: `up_${i}`,
          mediaType: "image",
          mimeType: "image/png",
          filename: `${i}.png`,
          falStorageUrl: "https://fal.media/files/in.png",
        },
      ],
    });
    let finalSnap = snap;
    for await (const s of service.streamResponse(snap.responseId, convId)) {
      finalSnap = s;
    }
    assert.equal(finalSnap.status, "completed");
    completedIds.push({
      responseId: snap.responseId,
      artifactId: finalSnap.finalArtifactIds[0],
      convId,
    });
    await new Promise((r) => setTimeout(r, 5));
  }

  // Cap of 2 keeps pending + newest terminal, evicting oldest terminal artifact
  assert.equal(service.hasDirectEditRun?.(pending.responseId), true);
  await assert.rejects(() => service.retrieveArtifact(completedIds[0].artifactId), /missing remotely/);
  assert.equal((await service.retrieveArtifact(completedIds[2].artifactId)).id, completedIds[2].artifactId);

  // abortConversationRuns cleans matching conversation artifacts immediately
  service.abortConversationRuns?.(completedIds[2].convId);
  await assert.rejects(() => service.retrieveArtifact(completedIds[2].artifactId), /missing remotely/);
  assert.equal(service.hasDirectEditRun?.(pending.responseId), true);

  // TTL expiration still leaves pending edit intact
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(service.hasDirectEditRun?.(pending.responseId), true);
  assert.ok(service.getPendingDirectEdit?.(pending.responseId));

  // #10: restoreDirectEditRun validates hosts strictly via isAllowedArtifactMediaUrl
  const baseSnapshot = await service.retrieveResponse(pending.responseId, "conv_pending");
  for (const badUrls of [
    ["https://evil.example/a.png"],
    ["https://127.0.0.1/a.png"],
    ["https://user:pass@fal.media/a.png"],
    ["http://fal.media/a.png"],
    ["https://fal.media/files/good.png", "https://evil.example/bad.png"],
    [],
  ]) {
    assert.throws(
      () =>
        service.restoreDirectEditRun?.(
          {
            responseId: `fal_edit_resp_bad_${Math.random()}`,
            conversationId: "conv_x",
            falConversationId: "fal_x",
            editModel: "google/nano-banana-2.1/edit",
            prompt: "edit",
            imageUrls: badUrls,
            approvalRequestId: "apr_1",
          },
          baseSnapshot,
        ),
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "code" in err && err.code === "INVALID_ATTACHMENT"),
    );
  }

  for (const goodUrl of [
    "https://fal.media/files/ok.png",
    "https://v3.fal.media/files/ok.png",
    "https://storage.googleapis.com/bucket/ok.png",
  ]) {
    const respId = `fal_edit_resp_good_${Math.random()}`;
    service.restoreDirectEditRun?.(
      {
        responseId: respId,
        conversationId: "conv_good",
        falConversationId: "fal_good",
        editModel: "google/nano-banana-2.1/edit",
        prompt: "edit",
        imageUrls: [goodUrl],
        approvalRequestId: "apr_ok",
      },
      baseSnapshot,
    );
    assert.equal(service.hasDirectEditRun?.(respId), true);
  }
});

test("Phase H #4: syncEvaluatorAccounts hashes outside tx, serializes via advisory lock, handles username rename and rejects ID conflicts", async () => {
  const pool = new FakeNeonPool();
  const authStore = new PostgresAuthStore(pool);

  // Track whether bcrypt.hash runs while a transaction is open
  let inTx = false;
  let hashCalledInTx = false;
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);
  pool.connect = async () => {
    const client = await origConnect();
    const origClientQuery = client.query.bind(client);
    client.query = async (text: string, values?: unknown[]) => {
      const normalized = text.trim().toUpperCase();
      if (normalized === "BEGIN") inTx = true;
      if (normalized === "COMMIT" || normalized === "ROLLBACK") inTx = false;
      return origClientQuery(text, values);
    };
    return client;
  };
  const origHash = bcrypt.hash.bind(bcrypt);
  (bcrypt as { hash: typeof bcrypt.hash }).hash = ((...args: Parameters<typeof bcrypt.hash>) => {
    if (inTx) hashCalledInTx = true;
    return origHash(...args);
  }) as typeof bcrypt.hash;

  try {
    await authStore.syncEvaluatorAccounts(
      [
        {
          id: "eval_stable_1",
          username: "alice",
          displayName: "Alice",
          password: "InitialPassword-1!",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
      ],
      4,
    );
    assert.equal(hashCalledInTx, false, "bcrypt.hash must run outside the DB transaction");
    assert.ok(
      pool.recordedSql.some(
        (q) =>
          q.sql === "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))" &&
          q.values[0] === "creativeflow:evaluator_sync:v1",
      ),
    );
    void origQuery;

    // Seed an active session for eval_stable_1
    const sess = await authStore.createSession({
      userId: "eval_stable_1",
      tokenHash: "tok_rename_hash",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    assert.ok(sess.id);

    // Rename username keeping the same ID and same password -> succeeds, keeps session
    await authStore.syncEvaluatorAccounts(
      [
        {
          id: "eval_stable_1",
          username: "alice_renamed",
          displayName: "Alice Renamed",
          password: "InitialPassword-1!",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
      ],
      4,
    );
    const renamed = await authStore.findUserByUsername("alice_renamed");
    assert.equal(renamed?.id, "eval_stable_1");
    assert.equal(await authStore.findUserByUsername("alice"), undefined);
    assert.ok(await authStore.findValidSessionByTokenHash("tok_rename_hash"));

    // Password change on renamed account revokes existing session
    await authStore.syncEvaluatorAccounts(
      [
        {
          id: "eval_stable_1",
          username: "alice_renamed",
          displayName: "Alice Renamed",
          password: "RotatedPassword-2!",
          role: "evaluator",
          dailyLiveLimit: 10,
          isActive: true,
        },
      ],
      4,
    );
    assert.equal(await authStore.findValidSessionByTokenHash("tok_rename_hash"), undefined);

    // Duplicate IDs within configuration fail with 409 EVALUATOR_ID_CONFLICT
    await assert.rejects(
      () =>
        authStore.syncEvaluatorAccounts(
          [
            {
              id: "dup_id",
              username: "u1",
              displayName: "U1",
              passwordHash: "$2b$10$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
              role: "evaluator",
              dailyLiveLimit: 5,
              isActive: true,
            },
            {
              id: "dup_id",
              username: "u2",
              displayName: "U2",
              passwordHash: "$2b$10$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
              role: "evaluator",
              dailyLiveLimit: 5,
              isActive: true,
            },
          ],
          4,
        ),
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "code" in err && err.code === "EVALUATOR_ID_CONFLICT"),
    );

    // Reusing an ID still owned by another configured username throws 409 EVALUATOR_ID_CONFLICT
    await assert.rejects(
      () =>
        authStore.syncEvaluatorAccounts(
          [
            {
              id: "eval_stable_1",
              username: "charlie",
              displayName: "Charlie",
              passwordHash: "$2b$10$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
              role: "evaluator",
              dailyLiveLimit: 5,
              isActive: true,
            },
            {
              id: "eval_other_2",
              username: "alice_renamed",
              displayName: "Alice",
              passwordHash: "$2b$10$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
              role: "evaluator",
              dailyLiveLimit: 5,
              isActive: true,
            },
          ],
          4,
        ),
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "code" in err && err.code === "EVALUATOR_ID_CONFLICT"),
    );

    // Concurrent sync calls serialize cleanly via advisory lock
    const hashA = "$2b$10$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e";
    await Promise.all([
      authStore.syncEvaluatorAccounts(
        [
          {
            id: "eval_stable_1",
            username: "alice_renamed",
            displayName: "Alice Concurrent A",
            passwordHash: hashA,
            role: "evaluator",
            dailyLiveLimit: 10,
            isActive: true,
          },
        ],
        4,
      ),
      authStore.syncEvaluatorAccounts(
        [
          {
            id: "eval_stable_1",
            username: "alice_renamed",
            displayName: "Alice Concurrent B",
            passwordHash: hashA,
            role: "evaluator",
            dailyLiveLimit: 10,
            isActive: true,
          },
        ],
        4,
      ),
    ]);
    assert.ok(await authStore.findUserByUsername("alice_renamed"));
  } finally {
    (bcrypt as { hash: typeof bcrypt.hash }).hash = origHash;
  }
});

test("Phase H #5: PostgresConversationStore.delete runs inside a transaction with SET LOCAL statement_timeout", async () => {
  const pool = new FakeNeonPool();
  const authStore = new PostgresAuthStore(pool);
  const store = new PostgresConversationStore(pool);

  await authStore.syncEvaluatorAccounts(
    [
      {
        id: "del_u1",
        username: "del_owner",
        displayName: "Owner",
        passwordHash: "$2b$10$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
        role: "evaluator",
        dailyLiveLimit: 5,
        isActive: true,
      },
    ],
    4,
  );
  const conv = await store.create("del_u1", { title: "To Delete" });
  pool.recordedSql.length = 0;

  // Forbidden delete rolls back cleanly after SET LOCAL statement_timeout
  assert.equal(await store.delete(conv.id, "other_user"), "forbidden");
  assert.deepEqual(
    pool.recordedSql.slice(0, 2).map((q) => q.sql),
    ["BEGIN", `SET LOCAL statement_timeout = ${DEFAULT_STATEMENT_TIMEOUT_MS}`],
  );
  assert.equal(pool.recordedSql.at(-1)?.sql, "ROLLBACK");

  // Owner delete commits cleanly after SET LOCAL statement_timeout
  pool.recordedSql.length = 0;
  assert.equal(await store.delete(conv.id, "del_u1"), "deleted");
  assert.deepEqual(
    pool.recordedSql.slice(0, 2).map((q) => q.sql),
    ["BEGIN", `SET LOCAL statement_timeout = ${DEFAULT_STATEMENT_TIMEOUT_MS}`],
  );
  assert.equal(pool.recordedSql.at(-1)?.sql, "COMMIT");
});

test("Phase H #7: GET /api/conversations/:id?sync=true recovers paused direct-edit snapshot cleanly after restart", async () => {
  const pool = new FakeNeonPool();
  const authStore = new PostgresAuthStore(pool);
  const store = new PostgresConversationStore(pool);
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  let remoteRetrieveCalls = 0;
  const mockAgent = {
    verifyAuth: async () => ({ authenticated: true as const }),
    retrieveResponse: async () => {
      remoteRetrieveCalls += 1;
      throw new Error("Should not call remote fal Responses API for direct edit");
    },
    retrieveArtifact: async () => {
      throw new Error("unused");
    },
  } as unknown as AgentClient;

  const falService = createFalAgentService(
    () => mockAgent,
    () => async () => "https://fal.media/files/in.png",
    () => async () => ({ requestId: "r1", data: { images: [] } }),
  );
  const app = createApp({ store, authStore, authService, agentService: falService });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const { token, userId } = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "sync_edit_user" },
    });
    const conv = await store.create(userId, { title: "Edit Sync", mode: "live", provider: "fal" });
    const responseId = "fal_edit_resp_restart_sync_1";
    await store.upsertAssistantSnapshot(
      conv.id,
      userId,
      "msg_edit_1",
      {
        responseId,
        conversationId: conv.id,
        falConversationId: "fal_c1",
        status: "incomplete",
        phase: "waiting_for_input",
        sequenceNumber: 2,
        outputText: "Waiting for approval",
        planSummary: "Edit plan",
        operations: [],
        activities: [],
        artifacts: [],
        finalArtifactIds: [],
        pendingInputs: [
          {
            id: "apr_sync_1",
            kind: "approval",
            status: "pending",
            prompt: "Approve edit?",
            questions: [],
          },
        ],
        error: null,
        isDemo: false,
        provider: "fal",
        stopped: false,
        terminal: false,
      },
      {
        pendingDirectEdit: {
          responseId,
          conversationId: conv.id,
          falConversationId: "fal_c1",
          editModel: "google/nano-banana-2.1/edit",
          prompt: "make brighter",
          imageUrls: ["https://fal.media/files/source.png"],
          approvalRequestId: "apr_sync_1",
        },
      },
    );
    await store.setActiveResponse(conv.id, userId, responseId);

    // Simulate restart: in-memory falService does NOT hold responseId yet
    assert.equal(falService.hasDirectEditRun?.(responseId), false);
    const syncRes = await fetch(`${baseUrl}/api/conversations/${conv.id}?sync=true`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(syncRes.status, 200);
    assert.equal(remoteRetrieveCalls, 0);
    assert.equal(falService.hasDirectEditRun?.(responseId), true);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Phase H #8: upload Range header supports suffix, open-ended, standard, malformed, and out-of-bounds ranges", async () => {
  const authStore = new InMemoryAuthStore();
  const store = new InMemoryConversationStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({ store, authStore, authService });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const { token, userId } = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "range_user" },
    });
    const conv = await store.create(userId, { title: "Range Test" });
    const payload = Buffer.alloc(100);
    Buffer.from(VALID_PNG_BYTES).copy(payload, 0);
    for (let i = VALID_PNG_BYTES.length; i < 100; i += 1) {
      payload[i] = i;
    }

    const upRes = await fetch(`${baseUrl}/api/media/upload?conversationId=${conv.id}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "image/png",
        "X-Filename": "sample.png",
      },
      body: payload,
    });
    assert.equal(upRes.status, 201);
    const { attachment: upload } = (await upRes.json()) as { attachment: { previewUrl: string } };

    // Suffix range bytes=-10
    const suffixRes = await fetch(`${baseUrl}${upload.previewUrl}`, {
      headers: { Authorization: `Bearer ${token}`, Range: "bytes=-10" },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(suffixRes.headers.get("content-range"), "bytes 90-99/100");
    assert.deepEqual(Buffer.from(await suffixRes.arrayBuffer()), payload.subarray(90, 100));

    // Open-ended range bytes=95-
    const openRes = await fetch(`${baseUrl}${upload.previewUrl}`, {
      headers: { Authorization: `Bearer ${token}`, Range: "bytes=95-" },
    });
    assert.equal(openRes.status, 206);
    assert.equal(openRes.headers.get("content-range"), "bytes 95-99/100");
    assert.deepEqual(Buffer.from(await openRes.arrayBuffer()), payload.subarray(95, 100));

    // Standard range bytes=0-7
    const stdRes = await fetch(`${baseUrl}${upload.previewUrl}`, {
      headers: { Authorization: `Bearer ${token}`, Range: "bytes=0-7" },
    });
    assert.equal(stdRes.status, 206);
    assert.equal(stdRes.headers.get("content-range"), "bytes 0-7/100");
    assert.deepEqual(Buffer.from(await stdRes.arrayBuffer()), payload.subarray(0, 8));

    // Malformed / zero-suffix / out-of-bounds / inverted ranges return 416
    for (const badRange of ["bytes=-", "bytes=-0", "bytes=150-", "bytes=20-10"]) {
      const badRes = await fetch(`${baseUrl}${upload.previewUrl}`, {
        headers: { Authorization: `Bearer ${token}`, Range: badRange },
      });
      assert.equal(badRes.status, 416, `expected 416 for Range: ${badRange}`);
      assert.equal(badRes.headers.get("content-range"), "bytes */100");
    }
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Phase H #9: answer approval sees cross-instance active usage_ledger reservations under advisory lock without double-counting quota", async () => {
  const pool = new FakeNeonPool();
  const authStore = new PostgresAuthStore(pool);
  // Two independent stores simulating two backend instances sharing the same Postgres DB
  const storeInstance1 = new PostgresConversationStore(pool);
  const storeInstance2 = new PostgresConversationStore(pool);
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });

  let answerCalled = false;
  const mockAgent = {
    isVideoSupported: () => false,
    verifyAuth: async () => ({ authenticated: true as const }),
    answerInputRequest: async (responseId: string, conversationId: string) => {
      answerCalled = true;
      return {
        responseId,
        conversationId,
        falConversationId: "fal_c_xinst",
        status: "completed" as const,
        phase: "finished" as const,
        sequenceNumber: 3,
        outputText: "Done",
        planSummary: null,
        operations: [],
        activities: [],
        artifacts: [],
        finalArtifactIds: [],
        pendingInputs: [],
        error: null,
        isDemo: false,
        provider: "fal" as const,
        stopped: true,
        terminal: true,
      };
    },
    streamResponse: async function* () {},
    retrieveResponse: async () => {
      throw new Error("unused");
    },
    retrieveArtifact: async () => {
      throw new Error("unused");
    },
    createConversation: async () => "fal_c_xinst",
    retrieveConversation: async () => ({ id: "fal_c_xinst", title: null }),
    createResponse: async () => {
      throw new Error("unused");
    },
    cancelResponse: async () => {
      throw new Error("unused");
    },
  };

  const app2 = createApp({
    store: storeInstance2,
    authStore,
    authService,
    agentService: mockAgent,
    maxConcurrentLiveRunsPerUser: 1,
  });
  const server2 = app2.listen(0, "127.0.0.1");
  await once(server2, "listening");
  const { port } = server2.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const { token, userId } = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "xinst_user" },
    });
    const convA = await storeInstance1.create(userId, { title: "A", mode: "live", provider: "fal" });
    const convB = await storeInstance1.create(userId, { title: "B", mode: "live", provider: "fal" });
    const respId = "resp_xinst_wait_1";
    await storeInstance2.upsertAssistantSnapshot(convA.id, userId, "msg_x_1", {
      responseId: respId,
      conversationId: convA.id,
      falConversationId: "fal_c_xinst",
      status: "incomplete",
      phase: "waiting_for_input",
      sequenceNumber: 1,
      outputText: "Approve?",
      planSummary: null,
      operations: [],
      activities: [],
      artifacts: [],
      finalArtifactIds: [],
      pendingInputs: [
        { id: "req_ap_1", kind: "approval", status: "pending", prompt: "Proceed?", questions: [] },
      ],
      error: null,
      isDemo: false,
      provider: "fal",
      stopped: false,
      terminal: false,
    });
    await storeInstance2.setActiveResponse(convA.id, userId, respId);

    // Instance 1 acquires an in-flight DB reservation for convB (not yet in runs table)
    const reservation = await storeInstance1.reserveLiveGenerationSlot({
      userId,
      conversationId: convB.id,
      provider: "fal",
      modelId: "fal-ai/flux/schnell",
      dailyLiveLimit: 5,
      maxConcurrentLiveRuns: 1,
      staleBeforeIso: new Date(Date.now() - 60_000).toISOString(),
      reservationStaleBeforeIso: new Date(Date.now() - 60_000).toISOString(),
    });
    assert.equal(reservation.ok, true);
    if (!reservation.ok) return;

    // Instance 2 blocks approval with 429 and does NOT add another usage_ledger row
    const blockedRes = await fetch(`${baseUrl}/api/responses/${respId}/answer`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        inputRequestId: "req_ap_1",
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(blockedRes.status, 429);
    assert.equal(answerCalled, false);
    assert.equal(pool.usageLedger.size, 1);

    // Once Instance 1 releases its reservation, Instance 2 can approve without double-counting
    await storeInstance1.releaseLiveGenerationReservation(reservation.reservationId, userId);
    const allowedRes = await fetch(`${baseUrl}/api/responses/${respId}/answer`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        inputRequestId: "req_ap_1",
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(answerCalled, true);
    assert.equal(pool.usageLedger.size, 1);
  } finally {
    (app2.locals.dispose as (() => void) | undefined)?.();
    server2.closeAllConnections?.();
    server2.close();
  }
});

test("Phase H #12: dummy bcrypt hash matches configured cost factor and is cached across logins", async () => {
  const authStore = new InMemoryAuthStore();
  await authStore.syncEvaluatorAccounts(
    [
      {
        id: "cost_u1",
        username: "known_user",
        displayName: "Known",
        passwordHash: "$2b$10$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
        role: "evaluator",
        dailyLiveLimit: 5,
        isActive: true,
      },
    ],
    10,
  );

  const comparedHashes: string[] = [];
  let hashGenCalls = 0;
  const origCompare = bcrypt.compare.bind(bcrypt);
  const origHash = bcrypt.hash.bind(bcrypt);
  (bcrypt as { compare: typeof bcrypt.compare }).compare = ((
    s: string,
    h: string,
  ) => {
    comparedHashes.push(h);
    return origCompare(s, h);
  }) as typeof bcrypt.compare;
  (bcrypt as { hash: typeof bcrypt.hash }).hash = ((...args: Parameters<typeof bcrypt.hash>) => {
    hashGenCalls += 1;
    return origHash(...args);
  }) as typeof bcrypt.hash;

  try {
    // Non-default cost factor (9): generated once and cached across multiple unknown logins
    const svc9 = createAuthService({ store: authStore, bcryptRounds: 9 });
    await assert.rejects(() => svc9.login("missing_1", "wrong-pass"), /Invalid evaluator/);
    await assert.rejects(() => svc9.login("missing_2", "wrong-pass"), /Invalid evaluator/);
    assert.equal(hashGenCalls, 1);
    assert.match(comparedHashes[0] ?? "", /^\$2[aby]\$09\$/);
    assert.equal(comparedHashes[0], comparedHashes[1]);

    // Default cost factor (12): reuses precomputed constant with zero hash generations
    const svc12 = createAuthService({ store: authStore, bcryptRounds: 12 });
    await assert.rejects(() => svc12.login("missing_3", "wrong-pass"), /Invalid evaluator/);
    assert.equal(hashGenCalls, 1);
    assert.match(comparedHashes[2] ?? "", /^\$2[aby]\$12\$/);
  } finally {
    (bcrypt as { compare: typeof bcrypt.compare }).compare = origCompare;
    (bcrypt as { hash: typeof bcrypt.hash }).hash = origHash;
  }
});

test("Phase H #14: parseBackendEnv and preparePoolConnectionOptions enforce consistent fail-closed SSL validation", () => {
  const baseEnv = {
    NODE_ENV: "production",
    FRONTEND_ORIGIN: "https://studio.example.com",
    TRUST_PROXY: "1",
    AUTH_SECRET: "a".repeat(40),
    BCRYPT_ROUNDS: "12",
  };

  for (const unsafeUrl of [
    "postgresql://u:p@ep-test.neon.tech/neondb?sslmode=disable",
    "postgresql://u:p@ep-test.neon.tech/neondb?sslmode=prefer",
    "postgresql://u:p@ep-test.neon.tech/neondb?sslmode=allow",
    "postgresql://u:p@ep-test.neon.tech/neondb?sslmode=no-verify",
    "postgresql://u:p@ep-test.neon.tech/neondb?sslmode=require&uselibpqcompat=true",
    "postgresql://u:p@ep-test.neon.tech/neondb?ssl=0",
    "postgresql://u:p@ep-test.neon.tech/neondb?ssl=false",
    "postgresql://u:p@ep-test.neon.tech/neondb?ssl=no-verify",
  ]) {
    assert.throws(() => preparePoolConnectionOptions(unsafeUrl, "require"), /Insecure PostgreSQL SSL/);
    assert.throws(() => parseBackendEnv({ ...baseEnv, DATABASE_URL: unsafeUrl }), /Insecure PostgreSQL SSL/);
  }

  assert.throws(
    () =>
      parseBackendEnv({
        ...baseEnv,
        DATABASE_URL: "postgresql://u:p@ep-test.neon.tech/neondb?sslmode=verify-full",
        DATABASE_SSL: "disable",
      }),
    /DATABASE_SSL/,
  );

  // Safe sslmode=require passes env validation and upgrades to verify-full with rejectUnauthorized: true
  const safeUrl = "postgresql://u:p@ep-test.neon.tech/neondb?sslmode=require";
  const parsed = parseBackendEnv({ ...baseEnv, DATABASE_URL: safeUrl });
  assert.equal(parsed.databaseUrl, safeUrl);
  const prepared = preparePoolConnectionOptions(safeUrl, parsed.databaseSsl);
  assert.equal(new URL(prepared.connectionString).searchParams.get("sslmode"), "verify-full");
  assert.deepEqual(prepared.ssl, { rejectUnauthorized: true });
});

test("Phase H #15: demo neutral SVG placeholder download sets strict CSP without unsafe-inline", async () => {
  const authStore = new InMemoryAuthStore();
  const store = new InMemoryConversationStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({ store, authStore, authService });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const { token, userId } = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "svg_csp_user" },
    });
    const conv = await store.create(userId, { title: "Demo SVG", mode: "demo" });
    const artifactId = "demo_svg_art_1";
    await store.upsertAssistantSnapshot(
      conv.id,
      userId,
      "msg_svg_1",
      {
        responseId: "demo_resp_svg_1",
        conversationId: conv.id,
        falConversationId: "demo_conv_1",
        status: "completed",
        phase: "finished",
        sequenceNumber: 1,
        outputText: "Neutral placeholder",
        planSummary: null,
        operations: [],
        activities: [],
        artifacts: [
          {
            id: artifactId,
            kind: "media",
            mediaType: "image",
            producedBy: "demo-neutral-placeholder",
            isDemoSample: true,
            isDemoPlaceholder: true,
            files: [
              {
                role: "primary",
                url: null,
                mimeType: "image/svg+xml",
                urlExpiresAt: null,
              },
            ],
          },
        ],
        finalArtifactIds: [artifactId],
        pendingInputs: [],
        error: null,
        isDemo: true,
        provider: "demo",
        stopped: true,
        terminal: true,
      },
      { demoAssetKeys: { [artifactId]: "neutral-placeholder" } },
    );

    const res = await fetch(
      `${baseUrl}/api/media/download?conversationId=${conv.id}&artifactId=${artifactId}&fileIndex=0`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/svg+xml");
    assert.equal(res.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-disposition") ?? "", /^attachment;/i);
    const body = await res.text();
    assert.ok(body.includes("<svg"));
    assert.ok(!body.includes("style="));
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Phase K1: direct-edit approval enforces single pending execution, blocks replays and races, preserves quotas, and recovers cleanly on failure", async () => {
  const pool = new FakeNeonPool();
  await runMigrations(pool);
  const authStore = new PostgresAuthStore(pool);
  const store = new PostgresConversationStore(pool);
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });

  let subscribeCalls = 0;
  let remoteAnswerCalls = 0;
  let shouldFailSubscribe = false;
  let releaseHold: (() => void) | null = null;
  let holdStarted: (() => void) | null = null;
  let holdNextSubscribe = false;

  const makeFalService = () =>
    createFalAgentService(
      () =>
        ({
          conversations: {
            create: async () => ({ id: "fal_conv_k1", title: null, active_response_ids: [] }),
          },
          responses: {
            answer: async () => {
              remoteAnswerCalls += 1;
              throw new Error("Remote agent responses.answer must never be called for direct-edit replay");
            },
          },
        }) as unknown as AgentClient,
      () => async () => "https://v3.fal.media/files/k1-input.png",
      () => async () => {
        subscribeCalls += 1;
        if (holdNextSubscribe) {
          holdNextSubscribe = false;
          holdStarted?.();
          await new Promise<void>((resolve) => {
            releaseHold = resolve;
          });
        }
        if (shouldFailSubscribe) {
          shouldFailSubscribe = false;
          throw new Error("Mock fal edit provider failure");
        }
        return {
          requestId: `req_k1_${subscribeCalls}`,
          data: {
            images: [
              {
                url: `https://v3.fal.media/files/k1-out-${subscribeCalls}.png`,
                content_type: "image/png",
              },
            ],
          },
        };
      },
    );

  const falService = makeFalService();
  const app = createApp({
    store,
    authStore,
    authService,
    agentService: falService,
    cloudflareService: null,
    rateLimitConfig: { generationMax: 100, uploadMax: 100, apiMax: 500 },
    maxConcurrentLiveRunsPerUser: 2,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const createPendingDirectEdit = async (
    headers: Record<string, string>,
    prompt: string,
  ): Promise<{ convId: string; responseId: string; approvalRequestId: string }> => {
    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: prompt.slice(0, 20), categoryHint: "image", mode: "live", provider: "fal" }),
    });
    assert.equal(convRes.status, 201);
    const convId = ((await convRes.json()) as { conversation: { id: string } }).conversation.id;

    const upRes = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "image/png", "X-Filename": "k1.png" },
      body: VALID_PNG_BYTES,
    });
    assert.equal(upRes.status, 201);
    const uploadId = ((await upRes.json()) as { attachment: { id: string } }).attachment.id;

    const msgRes = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        falModel: "google/nano-banana-2.1/edit",
        reviewBeforeGenerating: true,
        attachments: [{ kind: "upload", id: uploadId }],
      }),
    });
    assert.equal(msgRes.status, 200);
    const waitingSnap = parseSseFrames(await msgRes.text()).at(-1)?.data.snapshot as {
      responseId: string;
      phase: string;
      pendingInputs: Array<{ id: string; kind: string; status: string }>;
    };
    assert.equal(waitingSnap.phase, "waiting_for_input");
    assert.equal(waitingSnap.pendingInputs[0]?.status, "pending");
    return {
      convId,
      responseId: waitingSnap.responseId,
      approvalRequestId: waitingSnap.pendingInputs[0].id,
    };
  };

  try {
    const user = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "k1_replay_user", dailyLiveLimit: 10 },
    });

    // 1. Valid pending approval, wrong ID, concurrent duplicate HTTP approval, and post-completion replay
    const edit1 = await createPendingDirectEdit(user.headers, "Warm studio edit 1");
    assert.equal(pool.usageLedger.size, 1);

    const wrongIdRes = await fetch(`${baseUrl}/api/responses/${edit1.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: "wrong_approval_id",
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(wrongIdRes.status, 409);
    assert.equal(((await wrongIdRes.json()) as { error: { code: string } }).error.code, "INPUT_REQUEST_NOT_PENDING");
    assert.equal(subscribeCalls, 0);
    assert.equal(pool.usageLedger.size, 1);

    // Two simultaneous approval requests under maxConcurrentLiveRunsPerUser=2 test the inner atomic guard
    holdNextSubscribe = true;
    const startedPromise = new Promise<void>((resolve) => {
      holdStarted = resolve;
    });
    const approveReqA = fetch(`${baseUrl}/api/responses/${edit1.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: edit1.approvalRequestId,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    const approveReqB = fetch(`${baseUrl}/api/responses/${edit1.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: edit1.approvalRequestId,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    await startedPromise;
    // Pending metadata is cleared immediately in memory once approval starts executing,
    // and cleared in PostgreSQL once persistSnapshotSideEffects commits the running snapshot.
    assert.equal(falService.getPendingDirectEdit?.(edit1.responseId), undefined);
    let clearedInDbWhileRunning = false;
    for (let i = 0; i < 40; i += 1) {
      if ((await store.getPendingDirectEdit(edit1.responseId, user.userId)) === undefined) {
        clearedInDbWhileRunning = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(clearedInDbWhileRunning, true);
    releaseHold?.();

    const [resA, resB] = await Promise.all([approveReqA, approveReqB]);
    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    const okRes = resA.status === 200 ? resA : resB;
    const conflictRes = resA.status === 409 ? resA : resB;
    const doneSnap = parseSseFrames(await okRes.text()).at(-1)?.data.snapshot as {
      status: string;
      terminal: boolean;
      artifacts: Array<{ id: string }>;
    };
    assert.equal(doneSnap.status, "completed");
    assert.equal(doneSnap.terminal, true);
    assert.equal(doneSnap.artifacts.length, 1);
    assert.equal(
      ((await conflictRes.json()) as { error: { code: string } }).error.code,
      "INPUT_REQUEST_NOT_PENDING",
    );
    assert.equal(subscribeCalls, 1);
    assert.equal(pool.usageLedger.size, 1);

    // 2. Replay after successful terminal completion is rejected without invoking provider or adding quota
    const replayAfterDone = await fetch(`${baseUrl}/api/responses/${edit1.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: edit1.approvalRequestId,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(replayAfterDone.status, 409);
    assert.equal(
      ((await replayAfterDone.json()) as { error: { code: string } }).error.code,
      "INPUT_REQUEST_NOT_PENDING",
    );
    assert.equal(subscribeCalls, 1);
    assert.equal(remoteAnswerCalls, 0);
    assert.equal(pool.usageLedger.size, 1);

    // 3. Approval after rejection is rejected
    const editReject = await createPendingDirectEdit(user.headers, "Reject then replay");
    const ledgerCountAfterRejectCreate = pool.usageLedger.size;
    const rejectRes = await fetch(`${baseUrl}/api/responses/${editReject.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: editReject.approvalRequestId,
        answer: { kind: "approval", decision: "reject" },
      }),
    });
    assert.equal(rejectRes.status, 200);
    const rejectedSnap = parseSseFrames(await rejectRes.text()).at(-1)?.data.snapshot as {
      terminal: boolean;
    };
    assert.equal(rejectedSnap.terminal, true);

    const replayAfterReject = await fetch(`${baseUrl}/api/responses/${editReject.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: editReject.approvalRequestId,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(replayAfterReject.status, 409);
    assert.equal(subscribeCalls, 1);
    assert.equal(pool.usageLedger.size, ledgerCountAfterRejectCreate);

    // 4. Approval after cancellation is rejected
    const editCancel = await createPendingDirectEdit(user.headers, "Cancel then replay");
    const ledgerCountAfterCancelCreate = pool.usageLedger.size;
    const cancelRes = await fetch(`${baseUrl}/api/responses/${editCancel.responseId}/cancel`, {
      method: "POST",
      headers: user.headers,
    });
    assert.equal(cancelRes.status, 200);

    const replayAfterCancel = await fetch(`${baseUrl}/api/responses/${editCancel.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: editCancel.approvalRequestId,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(replayAfterCancel.status, 409);
    assert.equal(subscribeCalls, 1);
    assert.equal(pool.usageLedger.size, ledgerCountAfterCancelCreate);

    // 5. Failed provider execution releases executionInFlight and leaves run terminal (no stuck state, no replay)
    const editFail = await createPendingDirectEdit(user.headers, "Fail then recover");
    const ledgerCountAfterFailCreate = pool.usageLedger.size;
    shouldFailSubscribe = true;
    const failApproveRes = await fetch(`${baseUrl}/api/responses/${editFail.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: editFail.approvalRequestId,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(failApproveRes.status, 200);
    const failedSnap = parseSseFrames(await failApproveRes.text()).at(-1)?.data.snapshot as {
      status: string;
      terminal: boolean;
    };
    assert.equal(failedSnap.status, "failed");
    assert.equal(failedSnap.terminal, true);
    assert.equal(subscribeCalls, 2);

    const replayAfterFail = await fetch(`${baseUrl}/api/responses/${editFail.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: editFail.approvalRequestId,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    assert.equal(replayAfterFail.status, 409);
    assert.equal(subscribeCalls, 2);
    assert.equal(pool.usageLedger.size, ledgerCountAfterFailCreate);

    // Subsequent new turn proceeds normally (run & tracker not stuck)
    const recoveryEdit = await createPendingDirectEdit(user.headers, "Fresh recovery edit");
    assert.equal(recoveryEdit.convId.length > 0, true);
    assert.equal(pool.usageLedger.size, ledgerCountAfterFailCreate + 1);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }

  // 6. Restarted fresh FalAgentService still rejects replay of completed edit via persisted snapshot (zero remote calls)
  const restartedApp = createApp({
    store,
    authStore,
    authService,
    agentService: makeFalService(),
    cloudflareService: null,
    maxConcurrentLiveRunsPerUser: 1,
  });
  const restartedServer = restartedApp.listen(0, "127.0.0.1");
  await once(restartedServer, "listening");
  const restartedUrl = `http://127.0.0.1:${(restartedServer.address() as AddressInfo).port}`;
  try {
    const loginRes = await fetch(`${restartedUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "k1_replay_user", password: "EvalPassword-Test-1234!" }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = (await loginRes.json()) as { token: string };
    const completedRun = Array.from(pool.runs.values()).find((r) => r.status === "completed");
    assert.ok(completedRun);
    const restartedReplay = await fetch(
      `${restartedUrl}/api/responses/${String(completedRun.response_id)}/answer`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: "any_old_approval",
          answer: { kind: "approval", decision: "approve" },
        }),
      },
    );
    assert.equal(restartedReplay.status, 409);
    assert.equal(remoteAnswerCalls, 0);
    assert.equal(subscribeCalls, 2);
  } finally {
    (restartedApp.locals.dispose as (() => void) | undefined)?.();
    restartedServer.closeAllConnections?.();
    restartedServer.close();
  }
});

test("Phase K1: direct-edit service guard blocks missing input request, wrong answer kind, simultaneous approvals, and preserves concurrency limit", async () => {
  let svcSubscribeCalls = 0;
  let releaseDirect: (() => void) | null = null;
  const service = createFalAgentService(
    () =>
      ({
        conversations: { create: async () => ({ id: "fal_c_k1_svc", title: null, active_response_ids: [] }) },
      }) as unknown as AgentClient,
    () => async () => "https://fal.media/files/k1_svc_in.png",
    () => async () => {
      svcSubscribeCalls += 1;
      await new Promise<void>((resolve) => {
        releaseDirect = resolve;
      });
      return {
        requestId: `req_k1_svc_${svcSubscribeCalls}`,
        data: { images: [{ url: "https://fal.media/files/k1_svc_out.png", content_type: "image/png" }] },
      };
    },
  );

  // Restored run with missing pendingInputs array rejects even matching approvalRequestId
  service.restoreDirectEditRun?.(
    {
      responseId: "fal_edit_resp_missing_inputs",
      conversationId: "conv_missing",
      falConversationId: "fal_c_k1_svc",
      editModel: "google/nano-banana-2.1/edit",
      prompt: "test",
      imageUrls: ["https://fal.media/files/k1_svc_in.png"],
      approvalRequestId: "apr_missing_1",
    },
    {
      responseId: "fal_edit_resp_missing_inputs",
      conversationId: "conv_missing",
      falConversationId: "fal_c_k1_svc",
      status: "incomplete",
      phase: "waiting_for_input",
      sequenceNumber: 1,
      outputText: "Waiting",
      planSummary: null,
      operations: [],
      activities: [],
      artifacts: [],
      finalArtifactIds: [],
      pendingInputs: [],
      error: null,
      isDemo: false,
      provider: "fal",
      stopped: true,
      terminal: false,
    },
  );
  await assert.rejects(
    () =>
      service.answerInputRequest("fal_edit_resp_missing_inputs", "conv_missing", {
        inputRequestId: "apr_missing_1",
        answer: { kind: "approval", decision: "approve" },
      }),
    (err: unknown) =>
      Boolean(err && typeof err === "object" && "statusCode" in err && err.statusCode === 409 && "code" in err && err.code === "INPUT_REQUEST_NOT_PENDING"),
  );
  assert.equal(svcSubscribeCalls, 0);

  // Create valid pending direct-edit run
  const queued = await service.createResponse({
    conversationId: "conv_k1_svc",
    falConversationId: "fal_c_k1_svc",
    prompt: "Direct guard test",
    falModel: "google/nano-banana-2.1/edit",
    reviewBeforeGenerating: true,
    attachments: [
      {
        kind: "upload",
        id: "up_k1",
        mediaType: "image",
        mimeType: "image/png",
        filename: "in.png",
        falStorageUrl: "https://fal.media/files/k1_svc_in.png",
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 10));
  const paused = await service.retrieveResponse(queued.responseId, "conv_k1_svc");
  const approvalId = paused.pendingInputs[0].id;

  // Wrong answer kind fails with 400 INVALID_ANSWER_KIND without consuming the pending approval
  await assert.rejects(
    () =>
      service.answerInputRequest(queued.responseId, "conv_k1_svc", {
        inputRequestId: approvalId,
        answer: { kind: "answers", answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] },
      }),
    (err: unknown) =>
      Boolean(err && typeof err === "object" && "statusCode" in err && err.statusCode === 400 && "code" in err && err.code === "INVALID_ANSWER_KIND"),
  );
  assert.equal(svcSubscribeCalls, 0);
  assert.ok(service.getPendingDirectEdit?.(queued.responseId));

  // Two simultaneous direct service approval calls execute subscribe exactly once
  const [r1, r2] = await Promise.allSettled([
    service.answerInputRequest(queued.responseId, "conv_k1_svc", {
      inputRequestId: approvalId,
      answer: { kind: "approval", decision: "approve" },
    }),
    service.answerInputRequest(queued.responseId, "conv_k1_svc", {
      inputRequestId: approvalId,
      answer: { kind: "approval", decision: "approve" },
    }),
  ]);
  assert.equal([r1, r2].filter((r) => r.status === "fulfilled").length, 1);
  assert.equal([r1, r2].filter((r) => r.status === "rejected").length, 1);
  const rejected = [r1, r2].find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.equal((rejected.reason as { code?: string }).code, "INPUT_REQUEST_NOT_PENDING");
  assert.equal(service.getPendingDirectEdit?.(queued.responseId), undefined);

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(svcSubscribeCalls, 1);
  releaseDirect?.();
  for await (const _ of service.streamResponse(queued.responseId, "conv_k1_svc")) {
    // Drain to completion
  }
  assert.equal(svcSubscribeCalls, 1);

  // Verify HTTP concurrency limit (maxConcurrentLiveRunsPerUser=1) stays enforced while direct edit runs
  const pool2 = new FakeNeonPool();
  await runMigrations(pool2);
  const authStore2 = new PostgresAuthStore(pool2);
  const store2 = new PostgresConversationStore(pool2);
  const authService2 = createAuthService({ store: authStore2, bcryptRounds: 4 });
  let releaseHttpEdit: (() => void) | null = null;
  let httpEditStarted: (() => void) | null = null;
  let httpSubCalls = 0;

  const falService2 = createFalAgentService(
    () =>
      ({
        conversations: { create: async () => ({ id: "fal_c_conc", title: null, active_response_ids: [] }) },
      }) as unknown as AgentClient,
    () => async () => "https://fal.media/files/conc_in.png",
    () => async () => {
      httpSubCalls += 1;
      httpEditStarted?.();
      await new Promise<void>((resolve) => {
        releaseHttpEdit = resolve;
      });
      return {
        requestId: "req_conc",
        data: { images: [{ url: "https://fal.media/files/conc_out.png", content_type: "image/png" }] },
      };
    },
  );
  const appConc = createApp({
    store: store2,
    authStore: authStore2,
    authService: authService2,
    agentService: falService2,
    cloudflareService: null,
    maxConcurrentLiveRunsPerUser: 1,
    rateLimitConfig: { generationMax: 100, uploadMax: 100, apiMax: 500 },
  });
  const serverConc = appConc.listen(0, "127.0.0.1");
  await once(serverConc, "listening");
  const concUrl = `http://127.0.0.1:${(serverConc.address() as AddressInfo).port}`;
  try {
    const user = await seedAndLoginTestEvaluator({
      baseUrl: concUrl,
      authStore: authStore2,
      authService: authService2,
      account: { username: "k1_conc_user", dailyLiveLimit: 10 },
    });
    const conv1 = ((await (
      await fetch(`${concUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "live", provider: "fal" }),
      })
    ).json()) as { conversation: { id: string } }).conversation.id;
    const conv2 = ((await (
      await fetch(`${concUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "live", provider: "fal" }),
      })
    ).json()) as { conversation: { id: string } }).conversation.id;
    const up1 = ((await (
      await fetch(`${concUrl}/api/media/upload?conversationId=${conv1}`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "image/png", "X-Filename": "a.png" },
        body: VALID_PNG_BYTES,
      })
    ).json()) as { attachment: { id: string } }).attachment.id;

    const msg1 = await fetch(`${concUrl}/api/conversations/${conv1}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Paused edit",
        falModel: "google/nano-banana-2.1/edit",
        reviewBeforeGenerating: true,
        attachments: [{ kind: "upload", id: up1 }],
      }),
    });
    const snap1 = parseSseFrames(await msg1.text()).at(-1)?.data.snapshot as {
      responseId: string;
      pendingInputs: Array<{ id: string }>;
    };
    const started = new Promise<void>((resolve) => {
      httpEditStarted = resolve;
    });
    const approving = fetch(`${concUrl}/api/responses/${snap1.responseId}/answer`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: snap1.pendingInputs[0].id,
        answer: { kind: "approval", decision: "approve" },
      }),
    });
    await started;

    const blockedParallel = await fetch(`${concUrl}/api/conversations/${conv2}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Parallel blocked turn" }),
    });
    assert.equal(blockedParallel.status, 429);
    assert.equal(
      ((await blockedParallel.json()) as { error: { code: string } }).error.code,
      "CONCURRENT_GENERATION_LIMIT",
    );
    assert.equal(pool2.usageLedger.size, 1);

    releaseHttpEdit?.();
    const okApprove = await approving;
    assert.equal(okApprove.status, 200);
    await okApprove.text();
    assert.equal(httpSubCalls, 1);
  } finally {
    (appConc.locals.dispose as (() => void) | undefined)?.();
    serverConc.closeAllConnections?.();
    serverConc.close();
  }
});

test("Phase K2 (M-1): direct fal image-edit submits exactly once with no retry on 429/502/503/504/timeout and blocks unauthorized endpoints", async () => {
  const validEndpoint = "google/nano-banana-2.1/edit";
  const makeQueueMock = () => {
    const statusCalls: Array<{ endpointId: string; requestId: string }> = [];
    const resultCalls: Array<{ endpointId: string; requestId: string }> = [];
    return {
      statusCalls,
      resultCalls,
      queue: {
        subscribeToStatus: async (endpointId: string, opts: { requestId: string }) => {
          statusCalls.push({ endpointId, requestId: opts.requestId });
          return { status: "COMPLETED" } as never;
        },
        result: async (endpointId: string, opts: { requestId: string }) => {
          resultCalls.push({ endpointId, requestId: opts.requestId });
          return {
            requestId: opts.requestId,
            data: {
              images: [{ url: "https://fal.media/files/edited_k2.png", content_type: "image/png" }],
            },
          } as never;
        },
      },
    };
  };

  // 1. Successful submission: exactly 1 POST, then status polling + result retrieval
  {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const { queue, statusCalls, resultCalls } = makeQueueMock();
    const subscribe = createSingleAttemptFalSubscribe({
      key: "test_fal_key_k2",
      queue: queue as never,
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: headers.get("Authorization"),
        });
        return new Response(JSON.stringify({ request_id: "req_single_ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const out = await subscribe(validEndpoint, {
      input: { prompt: "Make it golden hour", image_urls: ["https://fal.media/in.png"] },
      logs: true,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://queue.fal.run/${validEndpoint}`);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].auth, "Key test_fal_key_k2");
    assert.deepEqual(statusCalls, [{ endpointId: validEndpoint, requestId: "req_single_ok" }]);
    assert.deepEqual(resultCalls, [{ endpointId: validEndpoint, requestId: "req_single_ok" }]);
    assert.equal(out.requestId, "req_single_ok");
  }

  // 2. HTTP 429, 502, 503, 504: strictly 1 submission attempt, zero polling/result calls
  for (const status of [429, 502, 503, 504]) {
    let postCount = 0;
    const { queue, statusCalls, resultCalls } = makeQueueMock();
    const subscribe = createSingleAttemptFalSubscribe({
      key: "test_fal_key_k2",
      queue: queue as never,
      fetchImpl: async () => {
        postCount += 1;
        return new Response(JSON.stringify({ detail: `Upstream ${status}` }), {
          status,
          headers: { "Content-Type": "application/json", "x-fal-request-id": `req_err_${status}` },
        });
      },
    });
    await assert.rejects(
      () =>
        subscribe(validEndpoint, {
          input: { prompt: "No retry", image_urls: ["https://fal.media/in.png"] },
        }),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "name" in err &&
            err.name === "ApiError" &&
            "status" in err &&
            err.status === status,
        ),
    );
    assert.equal(postCount, 1, `HTTP ${status} must not retry billable submission`);
    assert.equal(statusCalls.length, 0);
    assert.equal(resultCalls.length, 0);
  }

  // 3. Transport timeout / network error: strictly 1 submission attempt + FAL_SUBMISSION_UNCERTAIN
  {
    let postCount = 0;
    const { queue, statusCalls, resultCalls } = makeQueueMock();
    const subscribe = createSingleAttemptFalSubscribe({
      key: "test_fal_key_k2",
      queue: queue as never,
      fetchImpl: async () => {
        postCount += 1;
        throw new TypeError("fetch failed: ETIMEDOUT");
      },
    });
    await assert.rejects(
      () =>
        subscribe(validEndpoint, {
          input: { prompt: "Timeout check", image_urls: ["https://fal.media/in.png"] },
        }),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "statusCode" in err &&
            err.statusCode === 504 &&
            "code" in err &&
            err.code === "FAL_SUBMISSION_UNCERTAIN",
        ),
    );
    assert.equal(postCount, 1);
    assert.equal(statusCalls.length, 0);
    assert.equal(resultCalls.length, 0);
  }

  // 4. Malformed 200 OK body or missing request_id: strictly 1 submission attempt + FAL_SUBMISSION_UNCERTAIN
  for (const rawBody of ["{invalid-json", JSON.stringify({ status: "IN_QUEUE" })]) {
    let postCount = 0;
    const { queue, statusCalls, resultCalls } = makeQueueMock();
    const subscribe = createSingleAttemptFalSubscribe({
      key: "test_fal_key_k2",
      queue: queue as never,
      fetchImpl: async () => {
        postCount += 1;
        return new Response(rawBody, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    await assert.rejects(
      () =>
        subscribe(validEndpoint, {
          input: { prompt: "Bad ack", image_urls: ["https://fal.media/in.png"] },
        }),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "statusCode" in err &&
            err.statusCode === 502 &&
            "code" in err &&
            err.code === "FAL_SUBMISSION_UNCERTAIN",
        ),
    );
    assert.equal(postCount, 1);
    assert.equal(statusCalls.length, 0);
    assert.equal(resultCalls.length, 0);
  }

  // 5. Unauthorized or non-edit endpoints: 0 POST calls, rejected with 403 FAL_MODEL_NOT_AUTHORIZED
  for (const badEndpoint of ["", "fal-ai/flux/schnell", "google/nano-banana-3/edit"]) {
    let postCount = 0;
    const { queue } = makeQueueMock();
    const subscribe = createSingleAttemptFalSubscribe({
      key: "test_fal_key_k2",
      queue: queue as never,
      fetchImpl: async () => {
        postCount += 1;
        throw new Error("Should not be called");
      },
    });
    await assert.rejects(
      () =>
        subscribe(badEndpoint, {
          input: { prompt: "Blocked", image_urls: ["https://fal.media/in.png"] },
        }),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === "object" &&
            "statusCode" in err &&
            err.statusCode === 403 &&
            "code" in err &&
            err.code === "FAL_MODEL_NOT_AUTHORIZED",
        ),
    );
    assert.equal(postCount, 0);
  }

  // 6. AbortSignal aborts propagate cleanly as AbortError
  {
    const controller = new AbortController();
    controller.abort();
    const { queue } = makeQueueMock();
    const subscribe = createSingleAttemptFalSubscribe({
      key: "test_fal_key_k2",
      queue: queue as never,
      fetchImpl: async () => {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      },
    });
    await assert.rejects(
      () =>
        subscribe(validEndpoint, {
          input: { prompt: "Cancelled", image_urls: ["https://fal.media/in.png"] },
          abortSignal: controller.signal,
        }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
  }

  // 7. Full FalAgentService direct-edit workflow succeeds with exactly 1 queue POST
  {
    let postCount = 0;
    const { queue } = makeQueueMock();
    const singleAttempt = createSingleAttemptFalSubscribe({
      key: "test_fal_key_k2",
      queue: queue as never,
      fetchImpl: async () => {
        postCount += 1;
        return new Response(JSON.stringify({ request_id: "req_e2e_k2" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const service = createFalAgentService(
      () => ({}) as unknown as AgentClient,
      () => async () => "https://fal.media/in.png",
      () => singleAttempt,
    );
    const created = await service.createResponse({
      conversationId: "conv_k2_m1",
      falConversationId: "fal_k2_m1",
      prompt: "Restyle studio lighting",
      falModel: "openai/gpt-image-2/edit",
      attachments: [
        {
          id: "upl_1",
          kind: "upload",
          mediaType: "image",
          mimeType: "image/png",
          falStorageUrl: "https://fal.media/in.png",
        },
      ],
    });
    let finalSnapshot = created;
    for await (const snap of service.streamResponse(created.responseId, "conv_k2_m1")) {
      finalSnapshot = snap;
    }
    assert.equal(finalSnapshot.status, "completed");
    assert.equal(finalSnapshot.artifacts.length, 1);
    assert.equal(postCount, 1);
  }
});

test("Phase K2 (M-3): video upload limits, disable toggle, magic-byte cap, concurrency cap, and image/demo compatibility", async () => {
  // 1. Env defaults & validation
  const defaultEnv = parseBackendEnv({});
  assert.equal(defaultEnv.maxVideoUploadBytes, 5 * 1024 * 1024);
  assert.equal(defaultEnv.maxConcurrentVideoUploads, 2);

  const disabledEnv = parseBackendEnv({
    MAX_VIDEO_UPLOAD_BYTES: "0",
    MAX_CONCURRENT_VIDEO_UPLOADS: "1",
  });
  assert.equal(disabledEnv.maxVideoUploadBytes, 0);
  assert.equal(disabledEnv.maxConcurrentVideoUploads, 1);

  assert.throws(() => parseBackendEnv({ MAX_VIDEO_UPLOAD_BYTES: "-1" }));
  assert.throws(() => parseBackendEnv({ MAX_VIDEO_UPLOAD_BYTES: String(51 * 1024 * 1024) }));
  assert.throws(() => parseBackendEnv({ MAX_CONCURRENT_VIDEO_UPLOADS: "0" }));
  assert.throws(() => parseBackendEnv({ MAX_CONCURRENT_VIDEO_UPLOADS: "11" }));

  const makeMp4Payload = (totalBytes: number): Buffer => {
    const header = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00,
      0x01,
    ]);
    if (totalBytes <= header.length) return header.subarray(0, totalBytes);
    return Buffer.concat([header, Buffer.alloc(totalBytes - header.length)]);
  };

  // 2. Active video limit + concurrency cap + magic-byte enforcement + health uploadLimits
  {
    const authStore = new InMemoryAuthStore();
    const store = new InMemoryConversationStore();
    const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
    const app = createApp({
      store,
      authStore,
      authService,
      agentService: createFalAgentService(() => ({}) as unknown as AgentClient),
      cloudflareService: null,
      maxVideoUploadBytes: 4096,
      maxConcurrentVideoUploads: 1,
      rateLimitConfig: { uploadMax: 100, apiMax: 200 },
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const userA = await seedAndLoginTestEvaluator({
        baseUrl,
        authStore,
        authService,
        account: { username: "m3_user_a" },
      });
      const userB = await seedAndLoginTestEvaluator({
        baseUrl,
        authStore,
        authService,
        account: { username: "m3_user_b" },
      });

      const statusRes = await fetch(`${baseUrl}/api/health/status`, { headers: userA.headers });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as {
        uploadLimits?: { maxImageBytes: number; maxVideoBytes: number };
      };
      assert.deepEqual(statusBody.uploadLimits, {
        maxImageBytes: 15 * 1024 * 1024,
        maxVideoBytes: 4096,
      });

      const convRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...userA.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "live", provider: "fal" }),
      });
      const convId = ((await convRes.json()) as { conversation: { id: string } }).conversation.id;

      // Auth & ownership checks remain intact
      const unauthUpload = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: VALID_PNG_BYTES,
      });
      assert.equal(unauthUpload.status, 401);

      const foreignUpload = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { ...userB.headers, "Content-Type": "image/png" },
        body: VALID_PNG_BYTES,
      });
      assert.equal(foreignUpload.status, 403);

      // Invalid content-type rejected
      const badType = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { ...userA.headers, "Content-Type": "application/pdf" },
        body: Buffer.from("%PDF-1.7"),
      });
      assert.equal(badType.status, 415);

      // Valid PNG image upload continues working
      const imgOk = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { ...userA.headers, "Content-Type": "image/png", "X-Filename": "ok.png" },
        body: VALID_PNG_BYTES,
      });
      assert.equal(imgOk.status, 201);

      // Oversized video rejected in preflight before buffering (Content-Length > maxVideoUploadBytes)
      const oversizedPreflight = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: `/api/media/upload?conversationId=${convId}`,
            method: "POST",
            agent: false,
            headers: {
              ...userA.headers,
              "Content-Type": "video/mp4",
              "Content-Length": String(4097),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(oversizedPreflight.status, 413);
      assert.match(oversizedPreflight.body, /MEDIA_TOO_LARGE/);
      assert.match(oversizedPreflight.body, /4 KiB/);
      assert.match(oversizedPreflight.body, /Video Studio V2/);

      // Chunked spoofed application/octet-stream video exceeding maxVideoUploadBytes is aborted mid-stream
      const oversizedChunked = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: `/api/media/upload?conversationId=${convId}`,
            method: "POST",
            headers: {
              ...userA.headers,
              "Content-Type": "application/octet-stream",
              "Transfer-Encoding": "chunked",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        );
        req.on("error", () => undefined);
        req.write(makeMp4Payload(5000));
        req.end();
      });
      assert.equal(oversizedChunked.status, 413, oversizedChunked.body);
      assert.match(oversizedChunked.body, /MEDIA_TOO_LARGE/);

      // Concurrency cap: hold 1st chunked video open, verify 2nd gets 429 UPLOAD_CONCURRENCY_LIMIT, then slot releases
      let releaseFirstVideo: (() => void) | null = null;
      const firstVideoReqPromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: `/api/media/upload?conversationId=${convId}`,
            method: "POST",
            headers: {
              ...userA.headers,
              "Content-Type": "video/mp4",
              "Transfer-Encoding": "chunked",
              "X-Filename": "first.mp4",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        );
        req.on("error", reject);
        req.write(makeMp4Payload(16));
        req.flushHeaders();
        releaseFirstVideo = () => {
          req.end();
        };
      });

      await new Promise((r) => setTimeout(r, 40));

      const secondVideo = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { ...userA.headers, "Content-Type": "video/mp4", "X-Filename": "second.mp4" },
        body: makeMp4Payload(16),
      });
      assert.equal(secondVideo.status, 429);
      assert.equal(
        ((await secondVideo.json()) as { error: { code: string } }).error.code,
        "UPLOAD_CONCURRENCY_LIMIT",
      );

      releaseFirstVideo?.();
      const firstDone = await firstVideoReqPromise;
      assert.equal(firstDone.status, 201);

      // Slot is released after completion so next video succeeds
      const afterRelease = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { ...userA.headers, "Content-Type": "video/mp4", "X-Filename": "third.mp4" },
        body: makeMp4Payload(16),
      });
      assert.equal(afterRelease.status, 201);
    } finally {
      (app.locals.dispose as (() => void) | undefined)?.();
      server.closeAllConnections?.();
      server.close();
    }
  }

  // 3. maxVideoUploadBytes = 0 disables video uploads cleanly while preserving image uploads and Demo Mode
  {
    const authStore = new InMemoryAuthStore();
    const store = new InMemoryConversationStore();
    const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
    const app = createApp({
      store,
      authStore,
      authService,
      agentService: createFalAgentService(() => ({}) as unknown as AgentClient),
      cloudflareService: null,
      maxVideoUploadBytes: 0,
      rateLimitConfig: { uploadMax: 100, apiMax: 200 },
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const user = await seedAndLoginTestEvaluator({
        baseUrl,
        authStore,
        authService,
        account: { username: "m3_disabled_user" },
      });
      const convRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "live", provider: "fal" }),
      });
      const convId = ((await convRes.json()) as { conversation: { id: string } }).conversation.id;

      // Preflight video header rejected with 403 VIDEO_UPLOAD_DISABLED
      const vidPreflight = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "video/mp4" },
        body: makeMp4Payload(16),
      });
      assert.equal(vidPreflight.status, 403);
      assert.equal(
        ((await vidPreflight.json()) as { error: { code: string } }).error.code,
        "VIDEO_UPLOAD_DISABLED",
      );

      // Spoofed application/octet-stream MP4 rejected via magic bytes with 403 VIDEO_UPLOAD_DISABLED
      const vidSpoofed = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/octet-stream" },
        body: makeMp4Payload(16),
      });
      assert.equal(vidSpoofed.status, 403);
      assert.equal(
        ((await vidSpoofed.json()) as { error: { code: string } }).error.code,
        "VIDEO_UPLOAD_DISABLED",
      );

      // Image upload still works
      const imgOk = await fetch(`${baseUrl}/api/media/upload?conversationId=${convId}`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "image/png" },
        body: VALID_PNG_BYTES,
      });
      assert.equal(imgOk.status, 201);

      // Demo Mode conversation & message flow remain functional
      const demoConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "video", mode: "demo" }),
      });
      assert.equal(demoConvRes.status, 201);
      const demoConvId = ((await demoConvRes.json()) as { conversation: { id: string } })
        .conversation.id;
      const demoTurnRes = await fetch(`${baseUrl}/api/conversations/${demoConvId}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Demo video preview" }),
      });
      assert.equal(demoTurnRes.status, 200);
      const demoFrames = parseSseFrames(await demoTurnRes.text());
      assert.equal(demoFrames.at(-1)?.event, "done");
    } finally {
      (app.locals.dispose as (() => void) | undefined)?.();
      server.closeAllConnections?.();
      server.close();
    }
  }
});

test("Phase K3 (L-1, L-2, L-3, L-7, L-8): SVG sandbox CSP, malformed JSON 400, upstream body cancel, safe stream errors, and strict MP4 detection", async () => {
  // L-8: Strict MP4 / ISO BMFF brand validation
  const makeFtyp = (boxSize: number, majorBrand: string, compatBrands: string[] = []): Buffer => {
    const bodyLen = 16 + compatBrands.length * 4;
    const buf = Buffer.alloc(Math.max(16, bodyLen));
    buf.writeUInt32BE(boxSize, 0);
    buf.write("ftyp", 4, "ascii");
    buf.write(majorBrand, 8, "ascii");
    buf.writeUInt32BE(0, 12);
    compatBrands.forEach((brand, idx) => buf.write(brand, 16 + idx * 4, "ascii"));
    return buf;
  };
  assert.deepEqual(detectUploadedMediaType(makeFtyp(24, "isom", ["isom", "mp42"])), {
    mediaType: "video",
    mimeType: "video/mp4",
  });
  assert.deepEqual(detectUploadedMediaType(makeFtyp(20, "mp42")), {
    mediaType: "video",
    mimeType: "video/mp4",
  });
  assert.deepEqual(detectUploadedMediaType(makeFtyp(20, "qt  ")), {
    mediaType: "video",
    mimeType: "video/quicktime",
  });
  assert.equal(detectUploadedMediaType(makeFtyp(24, "heic", ["mif1", "heic"])), null);
  assert.equal(detectUploadedMediaType(makeFtyp(24, "avif", ["avif", "mif1"])), null);
  assert.equal(detectUploadedMediaType(makeFtyp(24, "M4A ", ["M4A ", "isom"])), null);
  assert.equal(detectUploadedMediaType(makeFtyp(24, "jp2 ", ["jp2 "])), null);
  assert.equal(detectUploadedMediaType(makeFtyp(8, "isom")), null);

  const authStore = new InMemoryAuthStore();
  const store = new InMemoryConversationStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const cancelledReasons: string[] = [];

  const trackedBody = (label: string, content = "ok") =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(content));
        controller.close();
      },
      cancel() {
        cancelledReasons.push(label);
      },
    });

  let nextFetchScenario: "svg" | "png" | "non_ok" | "bad_type" | "redirect_bad" = "svg";
  const mockFetch: typeof fetch = async () => {
    if (nextFetchScenario === "svg") {
      return new Response(
        trackedBody("svg", '<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        { status: 200, headers: { "Content-Type": "image/svg+xml; charset=utf-8" } },
      );
    }
    if (nextFetchScenario === "png") {
      return new Response(trackedBody("png", "PNG"), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }
    if (nextFetchScenario === "non_ok") {
      return new Response(trackedBody("non_ok", "upstream error"), {
        status: 500,
        headers: { "Content-Type": "text/plain" },
      });
    }
    if (nextFetchScenario === "bad_type") {
      return new Response(trackedBody("bad_type", "<html>nope</html>"), {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    return new Response(trackedBody("redirect_bad", ""), {
      status: 302,
      headers: { Location: "https://evil.example/payload.png" },
    });
  };

  const app = createApp({
    store,
    authStore,
    authService,
    agentService: createFalAgentService(() => ({}) as unknown as AgentClient),
    cloudflareService: null,
    fetchImpl: mockFetch,
    rateLimitConfig: { apiMax: 200, mediaAccessMax: 200, uploadMax: 200 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const user = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "k3_media_user" },
    });

    // L-1: Inline Demo SVG CSP excludes 'unsafe-inline' and retains sandbox
    const demoSvgRes = await fetch(`${baseUrl}/api/demo/assets/neutral-placeholder`, {
      headers: user.headers,
    });
    assert.equal(demoSvgRes.status, 200);
    assert.equal(demoSvgRes.headers.get("content-type"), "image/svg+xml");
    const svgCsp = demoSvgRes.headers.get("content-security-policy") ?? "";
    assert.equal(svgCsp.includes("unsafe-inline"), false);
    assert.match(svgCsp, /default-src 'none'/);
    assert.match(svgCsp, /\bsandbox\b/);

    // L-3: Malformed JSON returns 400 INVALID_JSON; oversized JSON returns 413 MEDIA_TOO_LARGE
    const badJsonRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: '{"categoryHint": "image", broken',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = (await badJsonRes.json()) as { error: { code: string; message: string } };
    assert.equal(badJsonBody.error.code, "INVALID_JSON");
    assert.equal(badJsonBody.error.message.includes("SyntaxError"), false);

    const hugeJsonRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "a".repeat(1_200_000) }),
    });
    assert.equal(hugeJsonRes.status, 413);
    assert.equal(
      ((await hugeJsonRes.json()) as { error: { code: string } }).error.code,
      "MEDIA_TOO_LARGE",
    );

    // Prepare conversation + artifact for L-2 & L-7 download checks
    const conv = await store.create(user.userId, { mode: "live", provider: "fal", categoryHint: "image" });
    await store.upsertArtifact(conv.id, user.userId, {
      id: "art_k3_dl",
      kind: "media",
      mediaType: "image",
      producedBy: "fal-ai/flux/schnell",
      files: [{ role: "primary", url: "https://fal.media/files/k3.svg", mimeType: "image/png", urlExpiresAt: null }],
    });

    // L-2: Upstream SVG download gets sandbox CSP even if stored metadata claimed image/png
    nextFetchScenario = "svg";
    const svgDl = await fetch(
      `${baseUrl}/api/media/download?conversationId=${conv.id}&artifactId=art_k3_dl&fileIndex=0`,
      { headers: user.headers },
    );
    assert.equal(svgDl.status, 200);
    assert.equal(svgDl.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    await svgDl.text();

    // PNG download succeeds without forced SVG sandbox CSP
    nextFetchScenario = "png";
    const pngDl = await fetch(
      `${baseUrl}/api/media/download?conversationId=${conv.id}&artifactId=art_k3_dl&fileIndex=0`,
      { headers: user.headers },
    );
    assert.equal(pngDl.status, 200);
    assert.equal(pngDl.headers.get("content-security-policy")?.includes("sandbox") ?? false, false);
    assert.equal(await pngDl.text(), "PNG");

    // L-7: Rejected upstream responses cancel their bodies
    nextFetchScenario = "non_ok";
    const nonOkRes = await fetch(
      `${baseUrl}/api/media/download?conversationId=${conv.id}&artifactId=art_k3_dl&fileIndex=0`,
      { headers: user.headers },
    );
    assert.equal(nonOkRes.status, 502);

    nextFetchScenario = "bad_type";
    const badTypeRes = await fetch(
      `${baseUrl}/api/media/download?conversationId=${conv.id}&artifactId=art_k3_dl&fileIndex=0`,
      { headers: user.headers },
    );
    assert.equal(badTypeRes.status, 415);

    nextFetchScenario = "redirect_bad";
    const badRedirectRes = await fetch(
      `${baseUrl}/api/media/download?conversationId=${conv.id}&artifactId=art_k3_dl&fileIndex=0`,
      { headers: user.headers },
    );
    assert.equal(badRedirectRes.status, 403);

    assert.ok(cancelledReasons.includes("non_ok"));
    assert.ok(cancelledReasons.includes("bad_type"));
    assert.ok(cancelledReasons.includes("redirect_bad"));

    // L-8: Spoofed HEIC upload declared as video/mp4 is rejected with 415
    const spoofedHeic = await fetch(`${baseUrl}/api/media/upload?conversationId=${conv.id}`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "video/mp4" },
      body: makeFtyp(24, "heic", ["mif1", "heic"]),
    });
    assert.equal(spoofedHeic.status, 415);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Phase K3 (L-4, L-6, L-9, L-10): cf_resp_* never hits fal, strict direct-edit URLs, media TTL/signing delimiters, no prod plaintext passwords, duplicate SSL rejection", async () => {
  // L-9 & L-10: Default MEDIA_URL_TTL_SECONDS tightened to 300s; production rejects plaintext passwords & bad IDs
  const defaultEnv = parseBackendEnv({});
  assert.equal(defaultEnv.mediaUrlTtlSeconds, 300);

  assert.throws(
    () =>
      parseBackendEnv({
        NODE_ENV: "production",
        FRONTEND_ORIGIN: "https://studio.example.com",
        DATABASE_URL: "postgresql://u:p@ep-host.neon.tech/neondb?sslmode=verify-full",
        AUTH_SECRET: "x".repeat(40),
        TRUST_PROXY: "1",
        EVALUATOR_ACCOUNTS_JSON: JSON.stringify([
          { username: "eval1", password: "VeryLongPlaintextPassword-123!" },
        ]),
      }),
    /Plaintext passwords.*not permitted in production/i,
  );
  assert.throws(() =>
    parseBackendEnv({
      EVALUATOR_ACCOUNTS_JSON: JSON.stringify([
        {
          id: "eval|evil",
          username: "eval1",
          passwordHash: "$2b$12$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
        },
      ]),
    }),
  );

  // Valid production bcrypt config succeeds
  const prodOk = parseBackendEnv({
    NODE_ENV: "production",
    FRONTEND_ORIGIN: "https://studio.example.com",
    DATABASE_URL: "postgresql://u:p@ep-host.neon.tech/neondb?sslmode=verify-full",
    AUTH_SECRET: "x".repeat(40),
    TRUST_PROXY: "1",
    EVALUATOR_ACCOUNTS_JSON: JSON.stringify([
      {
        id: "eval_prod_1",
        username: "eval1",
        passwordHash: "$2b$12$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e",
      },
    ]),
  });
  assert.equal(prodOk.evaluatorAccounts.length, 1);

  // L-10: Duplicate SSL URL params rejected deterministically (including mixed case)
  assert.throws(
    () =>
      preparePoolConnectionOptions(
        "postgresql://u:p@ep-host.neon.tech/neondb?sslmode=verify-full&sslmode=disable",
        "require",
      ),
    /Ambiguous duplicate PostgreSQL SSL query parameter/i,
  );
  assert.throws(
    () =>
      preparePoolConnectionOptions(
        "postgresql://u:p@ep-host.neon.tech/neondb?uselibpqcompat=false&uselibpqcompat=true&sslmode=require",
        "require",
      ),
    /Ambiguous duplicate PostgreSQL SSL query parameter/i,
  );
  assert.throws(
    () =>
      preparePoolConnectionOptions(
        "postgresql://u:p@ep-host.neon.tech/neondb?ssl=1&SSL=0&sslmode=require",
        "require",
      ),
    /Ambiguous duplicate PostgreSQL SSL query parameter/i,
  );

  // L-10: Signed media URL rejects delimiter injection & preserves valid URLs
  const signer = createMediaSigningService({ secret: "s".repeat(40), ttlSeconds: 300 });
  assert.throws(() =>
    signer.signUploadUrl({ userId: "u|evil", conversationId: "11111111-1111-4111-8111-111111111111", uploadId: "upl_1" }),
  );
  assert.throws(() =>
    signer.signDownloadUrl({ userId: "u1", conversationId: "11111111-1111-4111-8111-111111111111", artifactId: "art:evil", fileIndex: 0 }),
  );
  const validSigned = new URL(
    `http://local${signer.signUploadUrl({
      userId: "eval_1",
      conversationId: "11111111-1111-4111-8111-111111111111",
      uploadId: "upl_1",
    })}`,
  );
  assert.deepEqual(
    signer.verifySignedParams({
      action: "upload",
      scope: "11111111-1111-4111-8111-111111111111:upl_1",
      uid: validSigned.searchParams.get("uid") ?? undefined,
      exp: validSigned.searchParams.get("exp") ?? undefined,
      sig: validSigned.searchParams.get("sig") ?? undefined,
    }),
    { ok: true, userId: "eval_1" },
  );
  assert.equal(
    signer.verifySignedParams({
      action: "upload",
      scope: "11111111-1111-4111-8111-111111111111:upl_1",
      uid: validSigned.searchParams.get("uid") ?? undefined,
      exp: String(Math.floor(Date.now() / 1000) - 10),
      sig: validSigned.searchParams.get("sig") ?? undefined,
    }).ok,
    false,
  );

  // L-6: Direct-edit URL helpers reject untrusted/HTTP/javascript/malformed/credentialed hosts
  for (const badUrl of [
    "https://evil.example/a.png",
    "http://fal.media/a.png",
    "javascript:alert(1)",
    "not-a-url",
    "https://user:pass@fal.media/a.png",
    "https://fal.media.evil.example/a.png",
  ]) {
    const svc = createFalAgentService(
      () =>
        ({
          artifacts: {
            retrieve: async () => ({
              id: "art_ref",
              files: [{ url: badUrl, mime_type: "image/png" }],
            }),
          },
        }) as unknown as AgentClient,
      () => async () => "https://fal.media/in.png",
      () => async () => ({
        requestId: "r",
        data: { images: [{ url: badUrl, content_type: "image/png" }] },
      }),
    );
    await assert.rejects(
      () =>
        svc.createResponse({
          conversationId: "conv_bad_url",
          falConversationId: "fal_bad_url",
          prompt: "Edit",
          attachments: [
            { id: "art_ref", kind: "artifact", mediaType: "image", mimeType: "image/png", artifactId: "art_ref" },
          ],
        }),
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "code" in err && err.code === "INVALID_ATTACHMENT"),
    );
  }

  // L-4: Synthetic cf_resp_* never falls through to fal.ai after simulated restart
  let falRetrieveCalls = 0;
  let falCancelCalls = 0;
  const authStore = new InMemoryAuthStore();
  const store = new InMemoryConversationStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const freshCloudflare = createCloudflareImageService({
    accountId: "acc_test",
    apiToken: "tok_test",
  });
  const app = createApp({
    store,
    authStore,
    authService,
    cloudflareService: freshCloudflare,
    agentService: createFalAgentService(
      () =>
        ({
          responses: {
            retrieve: async () => {
              falRetrieveCalls += 1;
              throw new Error("fal should never be called for cf_resp_*");
            },
            cancel: async () => {
              falCancelCalls += 1;
              throw new Error("fal should never be called for cf_resp_*");
            },
          },
        }) as unknown as AgentClient,
    ),
    rateLimitConfig: { apiMax: 200 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const user = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "k3_cf_restart" },
    });
    const conv = await store.create(user.userId, { mode: "live", provider: "cloudflare", categoryHint: "image" });
    await store.upsertAssistantSnapshot(conv.id, user.userId, "msg_cf_1", {
      responseId: "cf_resp_restarted_123",
      conversationId: conv.id,
      falConversationId: "cf_conv_123",
      status: "in_progress",
      phase: "running",
      sequenceNumber: 2,
      outputText: "Generating...",
      planSummary: null,
      operations: [],
      activities: [],
      artifacts: [],
      finalArtifactIds: [],
      pendingInputs: [],
      error: null,
      provider: "cloudflare",
      stopped: false,
      terminal: false,
    });

    const getRes = await fetch(`${baseUrl}/api/responses/cf_resp_restarted_123`, { headers: user.headers });
    assert.equal(getRes.status, 404);
    const syncRes = await fetch(`${baseUrl}/api/conversations/${conv.id}?sync=true`, { headers: user.headers });
    assert.equal(syncRes.status, 200);
    const cancelRes = await fetch(`${baseUrl}/api/responses/cf_resp_restarted_123/cancel`, {
      method: "POST",
      headers: user.headers,
    });
    assert.equal(cancelRes.status, 200);

    assert.equal(falRetrieveCalls, 0);
    assert.equal(falCancelCalls, 0);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Phase K3 (L-11, L-12): bounded metadata maps, session cleanup, per-user signed media limit, refresh cooldown, auth ordering, InMemory parity, and demo asset auth", async () => {
  // L-11: Cloudflare and Demo metadata maps stay bounded while keeping active entries
  const cfBounded = createCloudflareImageService({
    accountId: "acc_b",
    apiToken: "tok_b",
    maxEntries: 2,
    ttlMs: 10,
    fetchImpl: async () =>
      new Response(JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const cfConvIds: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    cfConvIds.push(await cfBounded.createConversation(`c${i}`));
  }
  const cfOld = await cfBounded.retrieveConversation(cfConvIds[0]);
  assert.equal(cfOld.title, "Cloudflare Image Studio"); // Evicted cleanly, fallback title returned

  const demoBounded = createDemoAgentService({ stepDelayMs: 0, maxEntries: 2, ttlMs: 60_000 });
  const demoRespIds: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const cid = await demoBounded.createConversation(`d${i}`);
    const snap = await demoBounded.createResponse({
      conversationId: `conv_demo_${i}`,
      falConversationId: cid,
      prompt: "studio mug photo",
      askWhenAmbiguous: false,
      reviewBeforeGenerating: false,
    });
    demoRespIds.push(snap.responseId);
    for await (const _ of demoBounded.streamResponse(snap.responseId, `conv_demo_${i}`)) {
      // Drain until waiting_for_input plan approval
    }
  }
  // Pending waiting_for_input runs must never be evicted prematurely
  assert.equal((await demoBounded.retrieveResponse(demoRespIds[0], "conv_demo_0")).phase, "waiting_for_input");
  // Once runs become terminal (cancelled), oldest terminal runs are evicted to stay within maxEntries=2
  for (let i = 0; i < 4; i += 1) {
    await demoBounded.cancelResponse(demoRespIds[i], `conv_demo_${i}`);
  }
  await assert.rejects(() => demoBounded.retrieveResponse(demoRespIds[0], "conv_demo_0"));
  await assert.rejects(() => demoBounded.retrieveResponse(demoRespIds[1], "conv_demo_1"));
  const newestDemo = await demoBounded.retrieveResponse(demoRespIds[3], "conv_demo_3");
  assert.equal(newestDemo.status, "cancelled");

  // L-11 & L-12D: InMemoryAuthStore session cleanup + duplicate ID conflict + username rename parity
  const memAuth = new InMemoryAuthStore();
  const hashA = await bcrypt.hash("AlphaPassword-123!", 4);
  await assert.rejects(
    () =>
      memAuth.syncEvaluatorAccounts([
        { id: "same_id", username: "u1", displayName: "U1", passwordHash: hashA, role: "evaluator", dailyLiveLimit: 5, isActive: true },
        { id: "same_id", username: "u2", displayName: "U2", passwordHash: hashA, role: "evaluator", dailyLiveLimit: 5, isActive: true },
      ]),
    (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && err.code === "EVALUATOR_ID_CONFLICT"),
  );
  await memAuth.syncEvaluatorAccounts([
    { id: "eval_rename", username: "old_name", displayName: "Rename", passwordHash: hashA, role: "evaluator", dailyLiveLimit: 5, isActive: true },
  ]);
  const authSvc = createAuthService({ store: memAuth, bcryptRounds: 4 });
  const firstLogin = await authSvc.login("old_name", "AlphaPassword-123!");
  await memAuth.syncEvaluatorAccounts([
    { id: "eval_rename", username: "new_name", displayName: "Rename", passwordHash: hashA, role: "evaluator", dailyLiveLimit: 5, isActive: true },
  ]);
  assert.equal((await authSvc.verifySessionToken(firstLogin.token))?.user.username, "new_name");
  await memAuth.createSession({
    userId: "eval_rename",
    tokenHash: "expired_hash_k3",
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
  });
  const prunedCount = await memAuth.cleanupExpiredSessions(50);
  assert.equal(prunedCount, 1);
  assert.ok(await authSvc.verifySessionToken(firstLogin.token));

  // L-12E: Disabled-only user with wrong password returns 401 (not 503); unknown user with 0 active returns 503
  const disabledOnlyStore = new InMemoryAuthStore();
  await disabledOnlyStore.syncEvaluatorAccounts([
    { id: "only_disabled", username: "disabled1", displayName: "D1", passwordHash: hashA, role: "evaluator", dailyLiveLimit: 5, isActive: false },
  ]);
  const disabledAuthSvc = createAuthService({ store: disabledOnlyStore, bcryptRounds: 4 });
  await assert.rejects(
    () => disabledAuthSvc.login("disabled1", "wrong-password"),
    (err: unknown) => Boolean(err && typeof err === "object" && "statusCode" in err && err.statusCode === 401),
  );
  await assert.rejects(
    () => disabledAuthSvc.login("missing_user", "any-password"),
    (err: unknown) => Boolean(err && typeof err === "object" && "statusCode" in err && err.statusCode === 503),
  );

  // L-12A, L-12B, L-12F: Signed media per-user rate limit, ?refresh=true cooldown/dedup, demo asset auth
  let falVerifyCalls = 0;
  const authStore2 = new InMemoryAuthStore();
  const store2 = new InMemoryConversationStore();
  const authService2 = createAuthService({ store: authStore2, bcryptRounds: 4 });
  const app = createApp({
    store: store2,
    authStore: authStore2,
    authService: authService2,
    cloudflareService: null,
    forceRefreshCooldownMs: 5_000,
    agentService: createFalAgentService(
      () =>
        ({
          conversations: {
            list: async () => {
              falVerifyCalls += 1;
              await new Promise((r) => setTimeout(r, 20));
              return { data: [] };
            },
          },
        }) as unknown as AgentClient,
    ),
    rateLimitConfig: { mediaAccessMax: 20, apiMax: 200 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const userA = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore: authStore2,
      authService: authService2,
      account: { username: "k3_limit_a" },
    });
    const userB = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore: authStore2,
      authService: authService2,
      account: { username: "k3_limit_b" },
    });

    // L-12B: Concurrent + rapid ?refresh=true calls deduplicate and honor cooldown
    const [p1, p2] = await Promise.all([
      fetch(`${baseUrl}/api/health/agent?refresh=true`, { headers: userA.headers }),
      fetch(`${baseUrl}/api/health/agent?refresh=true`, { headers: userA.headers }),
    ]);
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    const p3 = await fetch(`${baseUrl}/api/health/agent?refresh=true`, { headers: userA.headers });
    assert.equal(p3.status, 200);
    assert.equal(falVerifyCalls, 1);

    // L-12A + L-12F: Signed demo URLs rate-limit per verified userId (User B unaffected by User A's 429)
    const convA = await store2.create(userA.userId, { mode: "demo", categoryHint: "image" });
    const convB = await store2.create(userB.userId, { mode: "demo", categoryHint: "image" });
    const liveConvA = await store2.create(userA.userId, { mode: "live", categoryHint: "image" });

    // Non-demo conversation rejects demo asset access with 403
    const nonDemoRes = await fetch(`${baseUrl}/api/demo/assets/studio-mug?conversationId=${liveConvA.id}`, {
      headers: userA.headers,
    });
    assert.equal(nonDemoRes.status, 403);

    // Cross-user demo conversation access rejected with 403
    const crossUserDemo = await fetch(`${baseUrl}/api/demo/assets/studio-mug?conversationId=${convA.id}`, {
      headers: userB.headers,
    });
    assert.equal(crossUserDemo.status, 403);

    // Signed params without conversationId rejected with 403 INVALID_MEDIA_SIGNATURE
    const unscopedSig = await fetch(`${baseUrl}/api/demo/assets/studio-mug?uid=x&exp=9999999999&sig=bad`);
    assert.equal(unscopedSig.status, 403);

    // Authenticated direct access to bundled static demo asset works without leaking user data
    const directDemo = await fetch(`${baseUrl}/api/demo/assets/studio-mug`, {
      headers: userA.headers,
    });
    assert.equal(directDemo.status, 200);

    const a1 = await fetch(`${baseUrl}/api/demo/assets/studio-mug?conversationId=${convA.id}`, {
      headers: userA.headers,
    });
    assert.equal(a1.status, 200);
    void convB;
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }

  // Dedicated signed-URL per-user bucket verification (User A exhausted != User B exhausted on same IP)
  const testSecret = "z".repeat(40);
  const testSigner = createMediaSigningService({ secret: testSecret, ttlSeconds: 300 });
  const authStore3 = new InMemoryAuthStore();
  const store3 = new InMemoryConversationStore();
  const authService3 = createAuthService({ store: authStore3, bcryptRounds: 4 });
  const app3 = createApp({
    store: store3,
    authStore: authStore3,
    authService: authService3,
    authSecret: testSecret,
    mediaSigner: testSigner,
    cloudflareService: null,
    rateLimitConfig: { mediaAccessMax: 2, apiMax: 200 },
  });
  const server3 = app3.listen(0, "127.0.0.1");
  await once(server3, "listening");
  const baseUrl3 = `http://127.0.0.1:${(server3.address() as AddressInfo).port}`;
  try {
    const uA = await seedAndLoginTestEvaluator({ baseUrl: baseUrl3, authStore: authStore3, authService: authService3, account: { username: "sig_a" } });
    const uB = await seedAndLoginTestEvaluator({ baseUrl: baseUrl3, authStore: authStore3, authService: authService3, account: { username: "sig_b" } });
    const cA = await store3.create(uA.userId, { mode: "demo", categoryHint: "image" });
    const cB = await store3.create(uB.userId, { mode: "demo", categoryHint: "image" });
    const urlA = testSigner.signDemoAssetUrl({ userId: uA.userId, conversationId: cA.id, assetKey: "studio-mug" });
    const urlB = testSigner.signDemoAssetUrl({ userId: uB.userId, conversationId: cB.id, assetKey: "studio-mug" });

    assert.equal((await fetch(`${baseUrl3}${urlA}`)).status, 200);
    assert.equal((await fetch(`${baseUrl3}${urlA}`)).status, 200);
    assert.equal((await fetch(`${baseUrl3}${urlA}`)).status, 429);
    // User B on the exact same loopback IP still gets 200 because signed key is media:user:<uB.userId>
    assert.equal((await fetch(`${baseUrl3}${urlB}`)).status, 200);
  } finally {
    (app3.locals.dispose as (() => void) | undefined)?.();
    server3.closeAllConnections?.();
    server3.close();
  }
});

test("Phase K5-A: render.yaml matches backend env defaults and disables video cleanly when set to 0", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const renderYaml = readFileSync(path.resolve(testDir, "../../render.yaml"), "utf8");
  const envExample = readFileSync(path.resolve(testDir, "../.env.example"), "utf8");

  assert.match(renderYaml, /key:\s*MEDIA_URL_TTL_SECONDS\s*\r?\n\s*value:\s*"300"/);
  assert.doesNotMatch(renderYaml, /key:\s*MEDIA_URL_TTL_SECONDS\s*\r?\n\s*value:\s*"900"/);
  assert.match(renderYaml, /key:\s*MAX_VIDEO_UPLOAD_BYTES\s*\r?\n\s*value:\s*"5242880"/);
  assert.match(renderYaml, /key:\s*MAX_CONCURRENT_VIDEO_UPLOADS\s*\r?\n\s*value:\s*"2"/);

  assert.match(envExample, /^MEDIA_URL_TTL_SECONDS=300$/m);
  assert.match(envExample, /^MAX_VIDEO_UPLOAD_BYTES=5242880$/m);
  assert.match(envExample, /^MAX_CONCURRENT_VIDEO_UPLOADS=2$/m);

  const defaults = parseBackendEnv({ NODE_ENV: "development" });
  assert.equal(defaults.mediaUrlTtlSeconds, 300);
  assert.equal(defaults.maxVideoUploadBytes, 5242880);
  assert.equal(defaults.maxConcurrentVideoUploads, 2);

  const disabledVideo = parseBackendEnv({ NODE_ENV: "development", MAX_VIDEO_UPLOAD_BYTES: "0" });
  assert.equal(disabledVideo.maxVideoUploadBytes, 0);
});

test("Phase K5-B: durable direct-edit approval claim prevents cross-instance races, crash resubmissions, and quota bypass", async () => {
  const pool = new FakeNeonPool();
  const authStoreA = new PostgresAuthStore(pool);
  const storeA = new PostgresConversationStore(pool);
  const authStoreB = new PostgresAuthStore(pool);
  const storeB = new PostgresConversationStore(pool);
  const authServiceA = createAuthService({ store: authStoreA, bcryptRounds: 4 });
  const authServiceB = createAuthService({ store: authStoreB, bcryptRounds: 4 });

  let postSubmitCount = 0;
  let postMode: "ok" | "lost_response" | "http_429" = "ok";
  let lastRequestId = 0;
  const makeDirectEditService = (hooksLabel: string) =>
    createFalAgentService(
      () =>
        ({
          conversations: {
            create: async () => ({ id: `fal_conv_${hooksLabel}` }),
          },
          responses: {
            retrieve: async () => {
              throw new Error("Should never call remote responses.retrieve for fal_edit_resp_*");
            },
          },
        }) as unknown as AgentClient,
      () => async () => "https://fal.media/files/k5_source.png",
      () =>
        createSingleAttemptFalSubscribe({
          key: "test_key_k5",
          fetchImpl: async () => {
            postSubmitCount += 1;
            if (postMode === "lost_response") {
              throw new TypeError("fetch failed: socket reset after send");
            }
            if (postMode === "http_429") {
              return new Response(JSON.stringify({ detail: "Rate limit" }), {
                status: 429,
                headers: { "Content-Type": "application/json" },
              });
            }
            lastRequestId += 1;
            return new Response(JSON.stringify({ request_id: `fal_req_k5_${lastRequestId}` }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
          queue: {
            subscribeToStatus: async () => undefined as never,
            result: async (endpoint, opts) =>
              ({
                requestId: opts.requestId,
                data: {
                  images: [{ url: `https://fal.media/files/${endpoint.replaceAll("/", "_")}.png`, content_type: "image/png" }],
                },
              }) as never,
          },
        }),
    );

  const serviceA = makeDirectEditService("instA");
  const serviceB = makeDirectEditService("instB");
  const appA = createApp({
    store: storeA,
    authStore: authStoreA,
    authService: authServiceA,
    agentService: serviceA,
    cloudflareService: null,
    maxConcurrentLiveRunsPerUser: 2,
    rateLimitConfig: { generationMax: 100, apiMax: 200 },
  });
  const appB = createApp({
    store: storeB,
    authStore: authStoreB,
    authService: authServiceB,
    agentService: serviceB,
    cloudflareService: null,
    maxConcurrentLiveRunsPerUser: 2,
    rateLimitConfig: { generationMax: 100, apiMax: 200 },
  });
  const serverA = appA.listen(0, "127.0.0.1");
  const serverB = appB.listen(0, "127.0.0.1");
  await Promise.all([once(serverA, "listening"), once(serverB, "listening")]);
  const urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
  const urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

  const createPendingOnA = async (headers: Record<string, string>, prompt: string) => {
    const convRes = await fetch(`${urlA}/api/conversations`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ title: prompt.slice(0, 20), categoryHint: "image", mode: "live", provider: "fal" }),
    });
    const convId = ((await convRes.json()) as { conversation: { id: string } }).conversation.id;
    const upRes = await fetch(`${urlA}/api/media/upload?conversationId=${convId}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "image/png", "X-Filename": "k5.png" },
      body: VALID_PNG_BYTES,
    });
    const uploadId = ((await upRes.json()) as { attachment: { id: string } }).attachment.id;
    const msgRes = await fetch(`${urlA}/api/conversations/${convId}/messages`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        falModel: "google/nano-banana-2.1/edit",
        reviewBeforeGenerating: true,
        attachments: [{ kind: "upload", id: uploadId }],
      }),
    });
    const snap = parseSseFrames(await msgRes.text()).at(-1)?.data.snapshot as {
      responseId: string;
      pendingInputs: Array<{ id: string }>;
    };
    return { convId, responseId: snap.responseId, approvalRequestId: snap.pendingInputs[0].id };
  };

  try {
    const user = await seedAndLoginTestEvaluator({
      baseUrl: urlA,
      authStore: authStoreA,
      authService: authServiceA,
      account: { username: "k5_crash_user", dailyLiveLimit: 10 },
    });

    // 1. Concurrent approvals across two independent instances sharing Postgres claim atomically once
    const editRace = await createPendingOnA(user.headers, "Dual instance race");
    const [raceA, raceB] = await Promise.all([
      fetch(`${urlA}/api/responses/${editRace.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: editRace.approvalRequestId,
          answer: { kind: "approval", decision: "approve" },
        }),
      }),
      fetch(`${urlB}/api/responses/${editRace.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: editRace.approvalRequestId,
          answer: { kind: "approval", decision: "approve" },
        }),
      }),
    ]);
    assert.deepEqual([raceA.status, raceB.status].sort((a, b) => a - b), [200, 409]);
    const okRace = raceA.status === 200 ? raceA : raceB;
    const conflictRace = raceA.status === 409 ? raceA : raceB;
    const raceFrames = parseSseFrames(await okRace.text());
    assert.equal((raceFrames.at(-1)?.data.snapshot as { status: string }).status, "completed");
    assert.ok(
      ["INPUT_REQUEST_NOT_PENDING", "FAL_SUBMISSION_UNCERTAIN"].includes(
        ((await conflictRace.json()) as { error: { code: string } }).error.code,
      ),
    );
    assert.equal(postSubmitCount, 1);
    const raceRecord = await storeA.getDirectEditRecord(editRace.responseId, user.userId);
    assert.equal(raceRecord?.metadata.submissionState, "completed");
    assert.equal(raceRecord?.metadata.falRequestId, "fal_req_k5_1");
    assert.equal(await storeA.getPendingDirectEdit(editRace.responseId, user.userId), undefined);

    // 2. Restart with persisted `submitting` state (crash mid-submission) never auto-resubmits
    const editSubmitting = await createPendingOnA(user.headers, "Crash during submitting");
    const claimRes = await storeA.claimPendingDirectEditApproval({
      responseId: editSubmitting.responseId,
      conversationId: editSubmitting.convId,
      userId: user.userId,
      inputRequestId: editSubmitting.approvalRequestId,
    });
    assert.equal(claimRes.ok, true);
    const serviceAfterCrash = makeDirectEditService("postCrash");
    assert.throws(
      () =>
        serviceAfterCrash.restoreDirectEditRun?.(
          (claimRes as Extract<typeof claimRes, { ok: true }>).metadata,
          (claimRes as Extract<typeof claimRes, { ok: true }>).snapshot,
        ),
      (err: unknown) => Boolean(err && typeof err === "object" && "code" in err && err.code === "FAL_SUBMISSION_UNCERTAIN"),
    );

    // Fresh instance hitting ?sync=true and /answer transitions to submission_uncertain without calling provider
    const appRestart = createApp({
      store: storeB,
      authStore: authStoreB,
      authService: authServiceB,
      agentService: serviceAfterCrash,
      cloudflareService: null,
    });
    const serverRestart = appRestart.listen(0, "127.0.0.1");
    await once(serverRestart, "listening");
    const urlRestart = `http://127.0.0.1:${(serverRestart.address() as AddressInfo).port}`;
    try {
      const syncRes = await fetch(`${urlRestart}/api/conversations/${editSubmitting.convId}?sync=true`, {
        headers: user.headers,
      });
      assert.equal(syncRes.status, 200);
      const afterSyncRecord = await storeB.getDirectEditRecord(editSubmitting.responseId, user.userId);
      assert.equal(afterSyncRecord?.metadata.submissionState, "submission_uncertain");
      assert.equal(afterSyncRecord?.isTerminal, true);
      assert.equal(afterSyncRecord?.metadata.lastErrorCode, "FAL_SUBMISSION_UNCERTAIN");

      const retryAnswer = await fetch(`${urlRestart}/api/responses/${editSubmitting.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: editSubmitting.approvalRequestId,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      assert.equal(retryAnswer.status, 409);
      assert.equal(
        ((await retryAnswer.json()) as { error: { code: string } }).error.code,
        "FAL_SUBMISSION_UNCERTAIN",
      );
      assert.equal(postSubmitCount, 1);

      // 3. Lost provider response after POST marks submission_uncertain (distinct from HTTP 429 failed)
      const editLost = await createPendingOnA(user.headers, "Lost response after POST");
      postMode = "lost_response";
      const lostRes = await fetch(`${urlA}/api/responses/${editLost.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: editLost.approvalRequestId,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      assert.equal(lostRes.status, 200);
      const lostDone = parseSseFrames(await lostRes.text()).at(-1)?.data.snapshot as {
        status: string;
        error?: { code: string };
      };
      assert.equal(lostDone.status, "failed");
      assert.equal(lostDone.error?.code, "FAL_SUBMISSION_UNCERTAIN");
      assert.equal(postSubmitCount, 2);
      const lostRecord = await storeA.getDirectEditRecord(editLost.responseId, user.userId);
      assert.equal(lostRecord?.metadata.submissionState, "submission_uncertain");

      // Replaying after submission_uncertain is blocked without provider call
      const lostReplay = await fetch(`${urlRestart}/api/responses/${editLost.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: editLost.approvalRequestId,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      assert.equal(lostReplay.status, 409);
      assert.equal(postSubmitCount, 2);

      // 4. Definitive HTTP 429 rejection records `failed` (distinct from `submission_uncertain`)
      const edit429 = await createPendingOnA(user.headers, "Definitive 429 failure");
      postMode = "http_429";
      const res429 = await fetch(`${urlA}/api/responses/${edit429.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: edit429.approvalRequestId,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      assert.equal(res429.status, 200);
      const snap429 = parseSseFrames(await res429.text()).at(-1)?.data.snapshot as {
        error?: { code: string };
      };
      assert.equal(snap429.error?.code, "FAL_RATE_LIMITED");
      assert.equal(postSubmitCount, 3);
      const rec429 = await storeA.getDirectEditRecord(edit429.responseId, user.userId);
      assert.equal(rec429?.metadata.submissionState, "failed");

      // 5. Rejected approval marks `cancelled` and blocks replay
      const editRej = await createPendingOnA(user.headers, "Reject then block");
      const rejRes = await fetch(`${urlA}/api/responses/${editRej.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: editRej.approvalRequestId,
          answer: { kind: "approval", decision: "reject" },
        }),
      });
      assert.equal(rejRes.status, 200);
      await rejRes.text();
      assert.equal((await storeA.getDirectEditRecord(editRej.responseId, user.userId))?.metadata.submissionState, "cancelled");
      const afterRej = await fetch(`${urlA}/api/responses/${editRej.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: editRej.approvalRequestId,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      assert.equal(afterRej.status, 409);
      assert.equal(postSubmitCount, 3);

      // 6. Interrupting immediately after `submitted` preserves `falRequestId` & blocks resubmission
      const editSubmitted = await createPendingOnA(user.headers, "Crash right after submitted");
      const subClaim = await storeA.claimPendingDirectEditApproval({
        responseId: editSubmitted.responseId,
        conversationId: editSubmitted.convId,
        userId: user.userId,
        inputRequestId: editSubmitted.approvalRequestId,
      });
      assert.equal(subClaim.ok, true);
      await storeA.updateDirectEditSubmissionState({
        responseId: editSubmitted.responseId,
        conversationId: editSubmitted.convId,
        userId: user.userId,
        nextState: "submitted",
        falRequestId: "fal_req_orphan_99",
      });
      const syncSub = await fetch(`${urlRestart}/api/conversations/${editSubmitted.convId}?sync=true`, {
        headers: user.headers,
      });
      assert.equal(syncSub.status, 200);
      const subRec = await storeB.getDirectEditRecord(editSubmitted.responseId, user.userId);
      assert.equal(subRec?.metadata.submissionState, "submitted");
      assert.equal(subRec?.metadata.falRequestId, "fal_req_orphan_99");
      assert.equal(subRec?.isTerminal, true);
      const replaySub = await fetch(`${urlRestart}/api/responses/${editSubmitted.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: editSubmitted.approvalRequestId,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      assert.equal(replaySub.status, 409);
      assert.equal(postSubmitCount, 3);
      // Ledger count equals exact number of created live turns (6: race, submitting, lost, 429, rej, submitted — no quota bypass / duplicate row)
      assert.equal(pool.usageLedger.size, 6);
    } finally {
      (appRestart.locals.dispose as (() => void) | undefined)?.();
      serverRestart.closeAllConnections?.();
      serverRestart.close();
    }
  } finally {
    (appA.locals.dispose as (() => void) | undefined)?.();
    (appB.locals.dispose as (() => void) | undefined)?.();
    serverA.closeAllConnections?.();
    serverB.closeAllConnections?.();
    serverA.close();
    serverB.close();
  }
});

test("Phase K5-C/D/E: provider URL validation, session cleanup scheduler, extended MP4 box checks, malformed percent encoding, and Bearer media rate-limit keying", async () => {
  // K5-C: Provider-returned upload URLs & cached falStorageUrl validated with isAllowedArtifactMediaUrl
  let persistedUrlCalls = 0;
  for (const badUploadUrl of [
    "http://fal.media/files/insecure.png",
    "https://evil.example/a.png",
    "https://127.0.0.1/a.png",
    "https://user:pass@fal.media/a.png",
    "javascript:alert(1)",
  ]) {
    const svc = createFalAgentService(
      () => ({}) as AgentClient,
      () => async () => badUploadUrl,
      () => async () => ({ requestId: "r1", data: { images: [] } }),
    );
    await assert.rejects(
      () =>
        svc.createResponse({
          conversationId: "conv_k5c",
          falConversationId: "fal_k5c",
          prompt: "Edit",
          falModel: "google/nano-banana-2.1/edit",
          attachments: [
            {
              kind: "upload",
              mediaType: "image",
              mimeType: "image/png",
              label: "test.png",
              buffer: Buffer.from(VALID_PNG_BYTES),
              onFalStorageUrl: () => {
                persistedUrlCalls += 1;
              },
            },
          ],
        }),
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "code" in err && err.code === "INVALID_MEDIA_URL"),
    );

    await assert.rejects(
      () =>
        svc.createResponse({
          conversationId: "conv_k5c",
          falConversationId: "fal_k5c",
          prompt: "Edit cached",
          falModel: "google/nano-banana-2.1/edit",
          attachments: [
            {
              kind: "upload",
              mediaType: "image",
              mimeType: "image/png",
              label: "cached.png",
              falStorageUrl: badUploadUrl,
            },
          ],
        }),
      (err: unknown) =>
        Boolean(err && typeof err === "object" && "code" in err && err.code === "INVALID_ATTACHMENT"),
    );
  }
  assert.equal(persistedUrlCalls, 0);

  // K5-D: Session cleanup scheduler avoids overlapping ticks, tolerates errors, and stops cleanly
  let concurrent = 0;
  let maxConcurrent = 0;
  let cleanupRuns = 0;
  const scheduler = startSessionCleanupScheduler({
    intervalMs: 60_000,
    batchLimit: 250,
    cleanup: async (limit) => {
      assert.equal(limit, 250);
      cleanupRuns += 1;
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 20));
      concurrent -= 1;
      if (cleanupRuns === 2) throw new Error("Simulated transient DB failure");
      return 3;
    },
  });
  const [n1, n2] = await Promise.all([scheduler.runOnce(), scheduler.runOnce()]);
  assert.equal(n1 + n2, 3);
  assert.equal(maxConcurrent, 1);
  assert.equal(await scheduler.runOnce(), 0); // error swallowed safely
  scheduler.stop();
  assert.equal(await scheduler.runOnce(), 0); // stopped scheduler does not run

  // K5-E: Malformed percent encoding in signInternalUrl throws cleanly without returning unsigned internal URL
  const signer = createMediaSigningService({ secret: "s".repeat(40), ttlSeconds: 300 });
  assert.throws(
    () =>
      signer.signAttachment("user_1", "conv_1", {
        id: "u1",
        kind: "upload",
        mediaType: "image",
        mimeType: "image/png",
        label: "bad.png",
        previewUrl: "/api/media/uploads/conv_1/%E0%A4%A",
      }),
    /Malformed percent-encoding/,
  );

  // K5-E: Extended 64-bit ISO BMFF ftyp box handling & compatible disallowed brand rejection
  const extMp4 = Buffer.alloc(32);
  extMp4.writeUInt32BE(1, 0); // extended size marker
  extMp4.write("ftyp", 4, "ascii");
  extMp4.writeBigUInt64BE(32n, 8);
  extMp4.write("isom", 16, "ascii");
  extMp4.write("mp42", 24, "ascii");
  assert.deepEqual(detectUploadedMediaType(extMp4), { mediaType: "video", mimeType: "video/mp4" });

  const badExtMp4 = Buffer.from(extMp4);
  badExtMp4.writeBigUInt64BE(12n, 8); // invalid largesize < 24
  assert.equal(detectUploadedMediaType(badExtMp4), null);

  const mixedDisallowedCompatible = Buffer.alloc(24);
  mixedDisallowedCompatible.writeUInt32BE(24, 0);
  mixedDisallowedCompatible.write("ftyp", 4, "ascii");
  mixedDisallowedCompatible.write("isom", 8, "ascii");
  mixedDisallowedCompatible.write("heic", 16, "ascii");
  assert.equal(detectUploadedMediaType(mixedDisallowedCompatible), null);

  // K5-E: Bearer-authenticated POST /api/media/refresh keys mediaAccessLimiter per user, not shared IP
  const authStore = new InMemoryAuthStore();
  const store = new InMemoryConversationStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({
    store,
    authStore,
    authService,
    cloudflareService: null,
    rateLimitConfig: { mediaAccessMax: 2, apiMax: 100, unauthenticatedIpMax: 20 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const userA = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService, account: { username: "k5_media_a" } });
    const userB = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService, account: { username: "k5_media_b" } });
    const convA = await store.create(userA.userId, { title: "A" });
    const convB = await store.create(userB.userId, { title: "B" });
    const upA = await fetch(`${baseUrl}/api/media/upload?conversationId=${convA.id}`, {
      method: "POST",
      headers: { ...userA.headers, "Content-Type": "image/png", "X-Filename": "a.png" },
      body: VALID_PNG_BYTES,
    });
    const upB = await fetch(`${baseUrl}/api/media/upload?conversationId=${convB.id}`, {
      method: "POST",
      headers: { ...userB.headers, "Content-Type": "image/png", "X-Filename": "b.png" },
      body: VALID_PNG_BYTES,
    });
    const uploadA = ((await upA.json()) as { attachment: { id: string } }).attachment.id;
    const uploadB = ((await upB.json()) as { attachment: { id: string } }).attachment.id;
    // User A already used 1/2 mediaAccessMax on /upload; 1 more /refresh exhausts A's bucket -> 3rd returns 429
    assert.equal(
      (
        await fetch(`${baseUrl}/api/media/refresh`, {
          method: "POST",
          headers: { ...userA.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: convA.id, uploadId: uploadA }),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/media/refresh`, {
          method: "POST",
          headers: { ...userA.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: convA.id, uploadId: uploadA }),
        })
      ).status,
      429,
    );
    // User B on the same IP still has its own mediaAccessLimiter bucket -> 200
    assert.equal(
      (
        await fetch(`${baseUrl}/api/media/refresh`, {
          method: "POST",
          headers: { ...userB.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: convB.id, uploadId: uploadB }),
        })
      ).status,
      200,
    );
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Phase K6.1-A: local fal_edit_resp_* crash reconciliation runs without FAL_KEY while keeping remote sync gated", async () => {
  const pool = new FakeNeonPool();
  const authStore = new PostgresAuthStore(pool);
  const store = new PostgresConversationStore(pool);
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });

  let remoteRetrieveCalls = 0;
  let remotePostCalls = 0;
  const makeService = () =>
    createFalAgentService(
      () =>
        ({
          conversations: {
            create: async () => ({ id: "fal_conv_k61" }),
          },
          responses: {
            retrieve: async (respId: string) => {
              remoteRetrieveCalls += 1;
              return {
                id: respId,
                status: "completed",
                output: [],
                error: null,
                usage: null,
                fal: {
                  conversation_id: "fal_conv_k61",
                  phase: "finished",
                  sequence_number: 5,
                  pending_input_ids: [],
                  final_artifact_ids: [],
                },
                output_text: "Remote sync succeeded",
                artifacts: [],
                final_artifacts: [],
                pending_inputs: [],
              };
            },
          },
        }) as unknown as AgentClient,
      () => async () => "https://fal.media/files/k61_source.png",
      () =>
        createSingleAttemptFalSubscribe({
          key: "test_key_k61",
          fetchImpl: async () => {
            remotePostCalls += 1;
            throw new Error("Provider POST must never be called during reconciliation");
          },
          queue: {
            subscribeToStatus: async () => undefined as never,
            result: async () => {
              throw new Error("Provider result poll must never be called during reconciliation");
            },
          },
        }),
    );

  const agentService = makeService();
  const app = createApp({
    store,
    authStore,
    authService,
    agentService,
    cloudflareService: null,
    rateLimitConfig: { generationMax: 100, apiMax: 200 },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const prevFalKey = env.falKey;
  (env as { falKey: string | undefined }).falKey = undefined;

  try {
    const owner = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "k61a_owner", dailyLiveLimit: 20 },
    });
    const otherUser = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "k61a_other", dailyLiveLimit: 20 },
    });

    const seedDirectEdit = async (opts: {
      responseId: string;
      submissionState: "pending" | "submitting" | "submitted" | "submission_uncertain" | "completed" | "failed" | "cancelled";
      status: "in_progress" | "completed" | "failed" | "cancelled";
      phase: "running" | "waiting_for_input" | "finished";
      terminal: boolean;
      falRequestId?: string;
      keepActivePointer?: boolean;
      metadataConversationIdOverride?: string;
    }) => {
      const conv = await store.create(owner.userId, {
        title: `K6.1-A ${opts.responseId}`,
        categoryHint: "image",
        mode: "live",
        provider: "fal",
      });
      const assistantMessageId = `msg_${opts.responseId}`;
      await store.upsertAssistantSnapshot(
        conv.id,
        owner.userId,
        assistantMessageId,
        {
          responseId: opts.responseId,
          conversationId: conv.id,
          falConversationId: "fal_conv_k61",
          status: opts.status,
          phase: opts.phase,
          sequenceNumber: 2,
          outputText: "",
          planSummary: null,
          operations: [],
          activities: [],
          artifacts: [],
          finalArtifactIds: [],
          pendingInputs: [
            {
              id: `apr_${opts.responseId}`,
              kind: "approval",
              status: opts.terminal ? "expired" : "pending",
              prompt: "Approve edit?",
              target: { itemId: `item_${opts.responseId}`, revision: 1 },
              acceptedAnswers: ["approve", "reject"],
            },
          ],
          error:
            opts.status === "failed"
              ? { code: "EXISTING_FAILURE", message: "Existing failure" }
              : null,
          provider: "fal",
          stopped: opts.terminal,
          terminal: opts.terminal,
        },
        {
          pendingDirectEdit: {
            responseId: opts.responseId,
            conversationId: opts.metadataConversationIdOverride ?? conv.id,
            falConversationId: "fal_conv_k61",
            editModel: "google/nano-banana-2.1/edit",
            prompt: "Add warm studio lighting",
            imageUrls: ["https://fal.media/files/k61_source.png"],
            approvalRequestId: `apr_${opts.responseId}`,
            submissionState: opts.submissionState,
            ...(opts.falRequestId ? { falRequestId: opts.falRequestId } : {}),
            updatedAt: "2026-12-22T10:00:00.000Z",
          },
        },
      );
      if (opts.keepActivePointer) {
        await store.setActiveResponse(conv.id, owner.userId, opts.responseId);
      }
      return { convId: conv.id, assistantMessageId };
    };

    // 1. submitting synthetic run + no FAL_KEY + ?sync=true -> terminal submission_uncertain
    const submitting = await seedDirectEdit({
      responseId: "fal_edit_resp_k61a_submitting",
      submissionState: "submitting",
      status: "in_progress",
      phase: "running",
      terminal: false,
    });
    // Wrong-user request cannot reconcile another user's run
    const wrongUserRes = await fetch(
      `${baseUrl}/api/conversations/${submitting.convId}?sync=true`,
      { headers: otherUser.headers },
    );
    assert.equal(wrongUserRes.status, 403);
    const afterWrongUser = await store.getDirectEditRecord(
      "fal_edit_resp_k61a_submitting",
      owner.userId,
    );
    assert.equal(afterWrongUser?.metadata.submissionState, "submitting");
    assert.equal(afterWrongUser?.isTerminal, false);

    const syncSubmitting = await fetch(
      `${baseUrl}/api/conversations/${submitting.convId}?sync=true`,
      { headers: owner.headers },
    );
    assert.equal(syncSubmitting.status, 200);
    const submittingJson = (await syncSubmitting.json()) as {
      conversation: { activeResponseId: string | null; messages: Array<{ snapshot?: { status: string; phase: string; sequenceNumber: number; terminal: boolean; error?: { code: string } } }> };
    };
    assert.equal(submittingJson.conversation.activeResponseId, null);
    assert.equal(submittingJson.conversation.messages[0]?.snapshot?.status, "failed");
    assert.equal(submittingJson.conversation.messages[0]?.snapshot?.phase, "finished");
    assert.equal(submittingJson.conversation.messages[0]?.snapshot?.terminal, true);
    assert.equal(
      submittingJson.conversation.messages[0]?.snapshot?.error?.code,
      "FAL_SUBMISSION_UNCERTAIN",
    );
    const submittingRec = await store.getDirectEditRecord(
      "fal_edit_resp_k61a_submitting",
      owner.userId,
    );
    assert.equal(submittingRec?.metadata.submissionState, "submission_uncertain");
    assert.equal(submittingRec?.isTerminal, true);
    assert.equal(submittingRec?.metadata.lastErrorCode, "FAL_SUBMISSION_UNCERTAIN");

    // Repeated ?sync=true is idempotent
    const syncSubmittingRepeat = await fetch(
      `${baseUrl}/api/conversations/${submitting.convId}?sync=true`,
      { headers: owner.headers },
    );
    assert.equal(syncSubmittingRepeat.status, 200);
    const submittingRepeatRec = await store.getDirectEditRecord(
      "fal_edit_resp_k61a_submitting",
      owner.userId,
    );
    assert.equal(submittingRepeatRec?.metadata.submissionState, "submission_uncertain");
    assert.equal(submittingRepeatRec?.snapshot.sequenceNumber, submittingRec?.snapshot.sequenceNumber);

    // 2. submitted synthetic run + no FAL_KEY + ?sync=true -> terminal recovery retaining falRequestId
    const submitted = await seedDirectEdit({
      responseId: "fal_edit_resp_k61a_submitted",
      submissionState: "submitted",
      status: "in_progress",
      phase: "running",
      terminal: false,
      falRequestId: "fal_req_k61a_keep_42",
    });
    const syncSubmitted = await fetch(
      `${baseUrl}/api/conversations/${submitted.convId}?sync=true`,
      { headers: owner.headers },
    );
    assert.equal(syncSubmitted.status, 200);
    const submittedRec = await store.getDirectEditRecord(
      "fal_edit_resp_k61a_submitted",
      owner.userId,
    );
    assert.equal(submittedRec?.metadata.submissionState, "submitted");
    assert.equal(submittedRec?.metadata.falRequestId, "fal_req_k61a_keep_42");
    assert.equal(submittedRec?.isTerminal, true);
    assert.equal(submittedRec?.snapshot.error?.code, "FAL_SUBMISSION_UNCERTAIN");
    assert.match(submittedRec?.snapshot.error?.message ?? "", /fal_req_k61a_keep_42/);

    // Even if activeResponseId still points at an already-reconciled terminal submitted run,
    // repeated ?sync=true is idempotent and does not bump sequenceNumber.
    const seqBefore = submittedRec?.snapshot.sequenceNumber;
    await store.setActiveResponse(submitted.convId, owner.userId, "fal_edit_resp_k61a_submitted");
    const syncSubmittedAgain = await fetch(
      `${baseUrl}/api/conversations/${submitted.convId}?sync=true`,
      { headers: owner.headers },
    );
    assert.equal(syncSubmittedAgain.status, 200);
    const submittedAfterRepeat = await store.getDirectEditRecord(
      "fal_edit_resp_k61a_submitted",
      owner.userId,
    );
    assert.equal(submittedAfterRepeat?.snapshot.sequenceNumber, seqBefore);
    assert.equal(submittedAfterRepeat?.metadata.submissionState, "submitted");
    assert.equal(submittedAfterRepeat?.metadata.falRequestId, "fal_req_k61a_keep_42");

    // 3. Existing completed, failed, and cancelled runs remain terminal (even with active pointer)
    for (const terminalState of ["completed", "failed", "cancelled"] as const) {
      const respId = `fal_edit_resp_k61a_${terminalState}`;
      const seeded = await seedDirectEdit({
        responseId: respId,
        submissionState: terminalState,
        status: terminalState,
        phase: "finished",
        terminal: true,
        falRequestId: `fal_req_${terminalState}`,
        keepActivePointer: true,
      });
      const res = await fetch(`${baseUrl}/api/conversations/${seeded.convId}?sync=true`, {
        headers: owner.headers,
      });
      assert.equal(res.status, 200);
      const rec = await store.getDirectEditRecord(respId, owner.userId);
      assert.equal(rec?.metadata.submissionState, terminalState);
      assert.equal(rec?.metadata.falRequestId, `fal_req_${terminalState}`);
      assert.equal(rec?.snapshot.status, terminalState);
      assert.equal(rec?.snapshot.sequenceNumber, 2);
      assert.equal(rec?.isTerminal, true);
    }

    // 4. Conversation-scoping check: mismatched metadata.conversationId is not reconciled
    const mismatched = await seedDirectEdit({
      responseId: "fal_edit_resp_k61a_mismatch",
      submissionState: "submitting",
      status: "in_progress",
      phase: "running",
      terminal: false,
      metadataConversationIdOverride: "00000000-0000-4000-8000-000000000999",
    });
    const mismatchRes = await fetch(
      `${baseUrl}/api/conversations/${mismatched.convId}?sync=true`,
      { headers: owner.headers },
    );
    assert.equal(mismatchRes.status, 200);
    const mismatchRec = await store.getDirectEditRecord(
      "fal_edit_resp_k61a_mismatch",
      owner.userId,
    );
    assert.equal(mismatchRec?.metadata.submissionState, "submitting");
    assert.equal(mismatchRec?.isTerminal, false);

    // 5. Pending direct-edit run without FAL_KEY restores locally without remote call
    const pendingEdit = await seedDirectEdit({
      responseId: "fal_edit_resp_k61a_pending",
      submissionState: "pending",
      status: "in_progress",
      phase: "waiting_for_input",
      terminal: false,
    });
    const pendingSyncRes = await fetch(
      `${baseUrl}/api/conversations/${pendingEdit.convId}?sync=true`,
      { headers: owner.headers },
    );
    assert.equal(pendingSyncRes.status, 200);
    assert.equal(agentService.hasDirectEditRun?.("fal_edit_resp_k61a_pending"), true);
    assert.equal(
      (await store.getDirectEditRecord("fal_edit_resp_k61a_pending", owner.userId))?.metadata
        .submissionState,
      "pending",
    );

    // 6. Remote fal Responses API ID remains gated when FAL_KEY is absent
    const remoteConv = await store.create(owner.userId, {
      title: "K6.1-A Remote",
      categoryHint: "image",
      mode: "live",
      provider: "fal",
    });
    await store.upsertAssistantSnapshot(remoteConv.id, owner.userId, "msg_remote_k61a", {
      responseId: "resp_remote_k61a_1",
      conversationId: remoteConv.id,
      falConversationId: "fal_conv_k61",
      status: "in_progress",
      phase: "running",
      sequenceNumber: 1,
      outputText: "",
      planSummary: null,
      operations: [],
      activities: [],
      artifacts: [],
      finalArtifactIds: [],
      pendingInputs: [],
      error: null,
      provider: "fal",
      stopped: false,
      terminal: false,
    });
    const noKeyRemoteRes = await fetch(
      `${baseUrl}/api/conversations/${remoteConv.id}?sync=true`,
      { headers: owner.headers },
    );
    assert.equal(noKeyRemoteRes.status, 200);
    assert.equal(remoteRetrieveCalls, 0);
    assert.equal(remotePostCalls, 0);

    // 7. Remote fal Responses API sync still works when FAL_KEY IS configured
    (env as { falKey: string | undefined }).falKey = "test-only-mock-fal-key";
    const withKeyRemoteRes = await fetch(
      `${baseUrl}/api/conversations/${remoteConv.id}?sync=true`,
      { headers: owner.headers },
    );
    assert.equal(withKeyRemoteRes.status, 200);
    const withKeyJson = (await withKeyRemoteRes.json()) as {
      conversation: { activeResponseId: string | null; messages: Array<{ snapshot?: { status: string; outputText: string } }> };
    };
    assert.equal(remoteRetrieveCalls, 1);
    assert.equal(remotePostCalls, 0);
    assert.equal(withKeyJson.conversation.activeResponseId, null);
    assert.equal(withKeyJson.conversation.messages[0]?.snapshot?.status, "completed");
    assert.equal(withKeyJson.conversation.messages[0]?.snapshot?.outputText, "Remote sync succeeded");
  } finally {
    (env as { falKey: string | undefined }).falKey = prevFalKey;
    (app.locals.dispose as (() => void) | undefined)?.();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Phase K6.1-B: monotonic direct-edit state guards prevent regressions and preserve falRequestId in Postgres and in-memory stores", async () => {
  const makeSnapshot = (
    responseId: string,
    conversationId: string,
    overrides: Partial<{
      status: "in_progress" | "completed" | "failed" | "cancelled";
      phase: "running" | "waiting_for_input" | "finished";
      sequenceNumber: number;
      terminal: boolean;
      outputText: string;
    }> = {},
  ) => {
    const terminal = overrides.terminal ?? false;
    return {
      responseId,
      conversationId,
      falConversationId: "fal_conv_k61b",
      status: overrides.status ?? "in_progress",
      phase: overrides.phase ?? (terminal ? "finished" : "running"),
      sequenceNumber: overrides.sequenceNumber ?? 1,
      outputText: overrides.outputText ?? "",
      planSummary: null,
      operations: [],
      activities: [],
      artifacts: [],
      finalArtifactIds: [],
      pendingInputs: [],
      error: null,
      provider: "fal" as const,
      stopped: terminal,
      terminal,
    };
  };

  const makeMeta = (
    responseId: string,
    conversationId: string,
    submissionState: "pending" | "submitting" | "submitted" | "submission_uncertain" | "completed" | "failed" | "cancelled",
    falRequestId?: string,
  ) => ({
    responseId,
    conversationId,
    falConversationId: "fal_conv_k61b",
    editModel: "google/nano-banana-2.1/edit",
    prompt: "Monotonic test",
    imageUrls: ["https://fal.media/files/k61b.png"],
    approvalRequestId: `apr_${responseId}`,
    submissionState,
    ...(falRequestId !== undefined ? { falRequestId } : {}),
    updatedAt: new Date().toISOString(),
  });

  // Direct helper unit assertions
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "submitted", "req_1"),
      makeMeta("r1", "c1", "pending"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "submitted", "req_1"),
      makeMeta("r1", "c1", "submitting"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "submitted", "req_1"),
      makeMeta("r1", "c1", "submission_uncertain"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "submission_uncertain"),
      makeMeta("r1", "c1", "pending"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "submission_uncertain"),
      makeMeta("r1", "c1", "submitting"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "cancelled"),
      makeMeta("r1", "c1", "submitting"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "cancelled"),
      makeMeta("r1", "c1", "completed"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "failed"),
      makeMeta("r1", "c1", "pending"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "failed"),
      makeMeta("r1", "c1", "submitted", "req_1"),
    ),
    false,
  );
  assert.equal(
    canApplyDirectEditMetadata(
      makeMeta("r1", "c1", "submitted", "req_1"),
      makeMeta("r1", "c1", "completed"),
    ),
    true,
  );
  assert.equal(
    mergeDirectEditMetadata(
      makeMeta("r1", "c1", "submitted", "req_keep"),
      makeMeta("r1", "c1", "completed", "   "),
    ).falRequestId,
    "req_keep",
  );

  // Full matrix + concurrency parity across both PostgresConversationStore and InMemoryConversationStore
  const pool = new FakeNeonPool();
  const stores = [
    { label: "postgres", store: new PostgresConversationStore(pool) },
    { label: "memory", store: new InMemoryConversationStore() },
  ];

  const matrixCases: Array<{
    name: string;
    existingState: "submitted" | "submission_uncertain" | "cancelled" | "failed" | "completed";
    existingStatus: "in_progress" | "completed" | "failed" | "cancelled";
    existingTerminal: boolean;
    existingReqId?: string;
    incomingState: "pending" | "submitting" | "submitted" | "submission_uncertain" | "completed" | "failed" | "cancelled";
    incomingStatus: "in_progress" | "completed" | "failed" | "cancelled";
    incomingTerminal: boolean;
    incomingReqId?: string;
    expectedState: string;
    expectedStatus: string;
    expectedTerminal: boolean;
    expectedReqId?: string;
  }> = [
    {
      name: "submitted+id <- pending",
      existingState: "submitted",
      existingStatus: "in_progress",
      existingTerminal: false,
      existingReqId: "fal_req_101",
      incomingState: "pending",
      incomingStatus: "in_progress",
      incomingTerminal: false,
      expectedState: "submitted",
      expectedStatus: "in_progress",
      expectedTerminal: false,
      expectedReqId: "fal_req_101",
    },
    {
      name: "submitted+id <- submitting (no id)",
      existingState: "submitted",
      existingStatus: "in_progress",
      existingTerminal: false,
      existingReqId: "fal_req_102",
      incomingState: "submitting",
      incomingStatus: "in_progress",
      incomingTerminal: false,
      expectedState: "submitted",
      expectedStatus: "in_progress",
      expectedTerminal: false,
      expectedReqId: "fal_req_102",
    },
    {
      name: "submitted+id <- submission_uncertain (no id)",
      existingState: "submitted",
      existingStatus: "in_progress",
      existingTerminal: false,
      existingReqId: "fal_req_103",
      incomingState: "submission_uncertain",
      incomingStatus: "failed",
      incomingTerminal: true,
      expectedState: "submitted",
      expectedStatus: "in_progress",
      expectedTerminal: false,
      expectedReqId: "fal_req_103",
    },
    {
      name: "submission_uncertain <- pending",
      existingState: "submission_uncertain",
      existingStatus: "failed",
      existingTerminal: true,
      incomingState: "pending",
      incomingStatus: "in_progress",
      incomingTerminal: false,
      expectedState: "submission_uncertain",
      expectedStatus: "failed",
      expectedTerminal: true,
    },
    {
      name: "submission_uncertain <- submitting",
      existingState: "submission_uncertain",
      existingStatus: "failed",
      existingTerminal: true,
      incomingState: "submitting",
      incomingStatus: "in_progress",
      incomingTerminal: false,
      expectedState: "submission_uncertain",
      expectedStatus: "failed",
      expectedTerminal: true,
    },
    {
      name: "cancelled <- submitting",
      existingState: "cancelled",
      existingStatus: "cancelled",
      existingTerminal: true,
      incomingState: "submitting",
      incomingStatus: "in_progress",
      incomingTerminal: false,
      expectedState: "cancelled",
      expectedStatus: "cancelled",
      expectedTerminal: true,
    },
    {
      name: "cancelled <- submitted",
      existingState: "cancelled",
      existingStatus: "cancelled",
      existingTerminal: true,
      incomingState: "submitted",
      incomingStatus: "in_progress",
      incomingTerminal: false,
      incomingReqId: "fal_req_late",
      expectedState: "cancelled",
      expectedStatus: "cancelled",
      expectedTerminal: true,
    },
    {
      name: "failed <- pending",
      existingState: "failed",
      existingStatus: "failed",
      existingTerminal: true,
      incomingState: "pending",
      incomingStatus: "in_progress",
      incomingTerminal: false,
      expectedState: "failed",
      expectedStatus: "failed",
      expectedTerminal: true,
    },
    {
      name: "failed <- submission_uncertain",
      existingState: "failed",
      existingStatus: "failed",
      existingTerminal: true,
      incomingState: "submission_uncertain",
      incomingStatus: "failed",
      incomingTerminal: true,
      expectedState: "failed",
      expectedStatus: "failed",
      expectedTerminal: true,
    },
    {
      name: "completed+id <- failed",
      existingState: "completed",
      existingStatus: "completed",
      existingTerminal: true,
      existingReqId: "fal_req_done",
      incomingState: "failed",
      incomingStatus: "failed",
      incomingTerminal: true,
      expectedState: "completed",
      expectedStatus: "completed",
      expectedTerminal: true,
      expectedReqId: "fal_req_done",
    },
    {
      name: "submitted+id -> completed (no id)",
      existingState: "submitted",
      existingStatus: "in_progress",
      existingTerminal: false,
      existingReqId: "fal_req_104",
      incomingState: "completed",
      incomingStatus: "completed",
      incomingTerminal: true,
      expectedState: "completed",
      expectedStatus: "completed",
      expectedTerminal: true,
      expectedReqId: "fal_req_104",
    },
    {
      name: "submitted+id -> completed (whitespace id)",
      existingState: "submitted",
      existingStatus: "in_progress",
      existingTerminal: false,
      existingReqId: "fal_req_105",
      incomingState: "completed",
      incomingStatus: "completed",
      incomingTerminal: true,
      incomingReqId: "   ",
      expectedState: "completed",
      expectedStatus: "completed",
      expectedTerminal: true,
      expectedReqId: "fal_req_105",
    },
  ];

  for (const { label, store } of stores) {
    const userId = `user_k61b_${label}`;
    for (let i = 0; i < matrixCases.length; i += 1) {
      const tc = matrixCases[i];
      const conv = await store.create(userId, { title: `${label}-${tc.name}` });
      const respId = `fal_edit_resp_${label}_${i}`;
      const msgId = `msg_${label}_${i}`;
      await store.upsertAssistantSnapshot(
        conv.id,
        userId,
        msgId,
        makeSnapshot(respId, conv.id, {
          status: tc.existingStatus,
          sequenceNumber: 2,
          terminal: tc.existingTerminal,
          outputText: `existing:${tc.existingState}`,
        }),
        { pendingDirectEdit: makeMeta(respId, conv.id, tc.existingState, tc.existingReqId) },
      );

      await store.upsertAssistantSnapshot(
        conv.id,
        userId,
        msgId,
        makeSnapshot(respId, conv.id, {
          status: tc.incomingStatus,
          sequenceNumber: 3,
          terminal: tc.incomingTerminal,
          outputText: `incoming:${tc.incomingState}`,
        }),
        { pendingDirectEdit: makeMeta(respId, conv.id, tc.incomingState, tc.incomingReqId) },
      );

      const rec = await store.getDirectEditRecord(respId, userId);
      assert.equal(rec?.metadata.submissionState, tc.expectedState, `[${label}] ${tc.name} state`);
      assert.equal(rec?.snapshot.status, tc.expectedStatus, `[${label}] ${tc.name} status`);
      assert.equal(rec?.isTerminal, tc.expectedTerminal, `[${label}] ${tc.name} terminal`);
      assert.equal(rec?.metadata.falRequestId, tc.expectedReqId, `[${label}] ${tc.name} falRequestId`);

      const convAfter = await store.get(conv.id, userId);
      assert.equal(
        convAfter?.messages[0]?.snapshot?.status,
        tc.expectedStatus,
        `[${label}] ${tc.name} message snapshot status`,
      );
      assert.equal(
        convAfter?.activeResponseId,
        tc.expectedTerminal ? null : respId,
        `[${label}] ${tc.name} activeResponseId`,
      );
    }

    // Concurrent snapshot updates (both orders): submitted+id must win over stale submitting (no id)
    for (const order of ["submitted_first", "submitting_first"] as const) {
      const conv = await store.create(userId, { title: `race-${label}-${order}` });
      const respId = `fal_edit_resp_race_${label}_${order}`;
      const msgId = `msg_race_${label}_${order}`;
      await store.upsertAssistantSnapshot(
        conv.id,
        userId,
        msgId,
        makeSnapshot(respId, conv.id, { status: "in_progress", phase: "waiting_for_input", sequenceNumber: 1 }),
        { pendingDirectEdit: makeMeta(respId, conv.id, "pending") },
      );

      const writeSubmitted = () =>
        store.upsertAssistantSnapshot(
          conv.id,
          userId,
          msgId,
          makeSnapshot(respId, conv.id, { status: "in_progress", phase: "running", sequenceNumber: 3 }),
          { pendingDirectEdit: makeMeta(respId, conv.id, "submitted", "fal_req_race_win") },
        );
      const writeSubmitting = () =>
        store.upsertAssistantSnapshot(
          conv.id,
          userId,
          msgId,
          makeSnapshot(respId, conv.id, { status: "in_progress", phase: "running", sequenceNumber: 2 }),
          { pendingDirectEdit: makeMeta(respId, conv.id, "submitting") },
        );

      if (order === "submitted_first") {
        await Promise.all([writeSubmitted(), writeSubmitting()]);
      } else {
        await Promise.all([writeSubmitting(), writeSubmitted()]);
      }
      const raced = await store.getDirectEditRecord(respId, userId);
      assert.equal(raced?.metadata.submissionState, "submitted", `[${label}] ${order}`);
      assert.equal(raced?.metadata.falRequestId, "fal_req_race_win", `[${label}] ${order} id`);
    }

    // updateDirectEditSubmissionState preserves falRequestId on empty incoming id & blocks regression/reopen
    const convUpd = await store.create(userId, { title: `upd-${label}` });
    const respUpd = `fal_edit_resp_upd_${label}`;
    await store.upsertAssistantSnapshot(
      convUpd.id,
      userId,
      `msg_upd_${label}`,
      makeSnapshot(respUpd, convUpd.id, { status: "in_progress", sequenceNumber: 1 }),
      { pendingDirectEdit: makeMeta(respUpd, convUpd.id, "submitted", "fal_req_upd_keep") },
    );
    const downgraded = await store.updateDirectEditSubmissionState({
      responseId: respUpd,
      conversationId: convUpd.id,
      userId,
      nextState: "submitting",
      metadata: makeMeta(respUpd, convUpd.id, "submitting"),
    });
    assert.equal(downgraded, false, `[${label}] updateDirectEditSubmissionState blocks downgrade`);
    const completed = await store.updateDirectEditSubmissionState({
      responseId: respUpd,
      conversationId: convUpd.id,
      userId,
      nextState: "completed",
      metadata: makeMeta(respUpd, convUpd.id, "completed", ""),
      snapshot: makeSnapshot(respUpd, convUpd.id, { status: "completed", sequenceNumber: 4, terminal: true }),
    });
    assert.equal(completed, true, `[${label}] updateDirectEditSubmissionState allows submitted -> completed`);
    const updRec = await store.getDirectEditRecord(respUpd, userId);
    assert.equal(updRec?.metadata.falRequestId, "fal_req_upd_keep", `[${label}] empty incoming id retains existing`);
    const reopened = await store.updateDirectEditSubmissionState({
      responseId: respUpd,
      conversationId: convUpd.id,
      userId,
      nextState: "completed",
      snapshot: makeSnapshot(respUpd, convUpd.id, { status: "in_progress", sequenceNumber: 5, terminal: false }),
    });
    assert.equal(reopened, false, `[${label}] updateDirectEditSubmissionState blocks terminal reopen`);

    // Terminal snapshot with omitted pendingDirectEdit preserves submitted falRequestId (does not wipe it)
    const convImplicit = await store.create(userId, { title: `implicit-${label}` });
    const respImplicit = `fal_edit_resp_implicit_${label}`;
    await store.upsertAssistantSnapshot(
      convImplicit.id,
      userId,
      `msg_implicit_${label}`,
      makeSnapshot(respImplicit, convImplicit.id, { status: "in_progress", sequenceNumber: 1 }),
      { pendingDirectEdit: makeMeta(respImplicit, convImplicit.id, "submitted", "fal_req_implicit") },
    );
    await store.upsertAssistantSnapshot(
      convImplicit.id,
      userId,
      `msg_implicit_${label}`,
      makeSnapshot(respImplicit, convImplicit.id, { status: "completed", sequenceNumber: 2, terminal: true }),
    );
    const implicitRec = await store.getDirectEditRecord(respImplicit, userId);
    assert.equal(implicitRec?.metadata.falRequestId, "fal_req_implicit", `[${label}] implicit terminal keeps falRequestId`);
    assert.equal(implicitRec?.isTerminal, true, `[${label}] implicit terminal sets terminal`);
    // Subsequent non-terminal snapshot with omitted pendingDirectEdit cannot reopen terminal run
    await store.upsertAssistantSnapshot(
      convImplicit.id,
      userId,
      `msg_implicit_${label}`,
      makeSnapshot(respImplicit, convImplicit.id, { status: "in_progress", sequenceNumber: 3, terminal: false }),
    );
    const afterReopenAttempt = await store.getDirectEditRecord(respImplicit, userId);
    assert.equal(afterReopenAttempt?.isTerminal, true, `[${label}] terminal run cannot reopen`);
    assert.equal(afterReopenAttempt?.snapshot.status, "completed", `[${label}] terminal status preserved`);
  }

  // Verify emitted PostgreSQL SQL itself enforces monotonic ranks, terminal guard, falRequestId preservation, and RETURNING
  const runUpsertSql = pool.recordedSql.find((q) => q.sql.startsWith("INSERT INTO runs"))?.sql ?? "";
  assert.match(runUpsertSql, /NOT \(runs\.is_terminal = TRUE AND EXCLUDED\.is_terminal = FALSE\)/);
  assert.match(runUpsertSql, /WHEN 'submitted' THEN 2/);
  assert.match(runUpsertSql, /WHEN 'submission_uncertain' THEN 2/);
  assert.match(runUpsertSql, /WHEN 'submitting' THEN 1/);
  assert.match(runUpsertSql, /WHEN 'pending' THEN 0/);
  assert.match(runUpsertSql, /NULLIF\(BTRIM\(EXCLUDED\.pending_edit_json->>'falRequestId'\), ''\) IS NULL/);
  assert.match(runUpsertSql, /jsonb_set\(\s*EXCLUDED\.pending_edit_json,\s*'\{falRequestId\}'/);
  assert.match(runUpsertSql, /RETURNING response_id/);
  assert.match(
    runUpsertSql,
    /COALESCE\(runs\.pending_edit_json->>'submissionState', 'pending'\) = 'submitted'\s+AND\s+COALESCE\(EXCLUDED\.pending_edit_json->>'submissionState', 'pending'\) = 'submission_uncertain'/,
  );

  const runUpdateSql =
    pool.recordedSql.find((q) => q.sql.startsWith("UPDATE runs SET status = $4, phase = $5, error_code = $6"))?.sql ?? "";
  assert.match(runUpdateSql, /NOT \(is_terminal = TRUE AND \$9 = FALSE\)/);
});

test("Phase K6.5: Zod 4 dependency integrity, bounded arrays, and early rejection before element parsing", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const backendRoot = path.resolve(testDir, "..");

  // 1. Dependency integrity: root Zod >= 4.6.7, no zod/v3 imports in src, no Zod 3 in lockfile
  const pkgJson = JSON.parse(readFileSync(path.join(backendRoot, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const installedZodPkg = JSON.parse(
    readFileSync(path.join(backendRoot, "node_modules", "zod", "package.json"), "utf8"),
  ) as { version: string };
  const parseSemver = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10));
  const [maj, min, pat] = parseSemver(installedZodPkg.version);
  assert.ok(
    maj > 4 || (maj === 4 && (min > 6 || (min === 6 && pat >= 7))),
    `Expected installed zod >= 4.6.7, got ${installedZodPkg.version}`,
  );
  assert.match(pkgJson.dependencies?.zod ?? "", /^\^?4\.(?:[6-9]|\d{2,})\./);

  const lockJson = JSON.parse(
    readFileSync(path.join(backendRoot, "package-lock.json"), "utf8"),
  ) as { packages?: Record<string, { version?: string }> };
  const zodLockEntries = Object.entries(lockJson.packages ?? {}).filter(([k]) =>
    /(^|\/)node_modules\/zod$/.test(k),
  );
  assert.equal(zodLockEntries.length, 1, "Expected exactly one zod entry in backend/package-lock.json");
  assert.ok(
    zodLockEntries[0]?.[1].version && !zodLockEntries[0][1].version.startsWith("3."),
    `Found vulnerable Zod 3 in lockfile: ${zodLockEntries[0]?.[1].version}`,
  );

  const collectTsFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectTsFiles(full));
      else if (entry.name.endsWith(".ts")) out.push(full);
    }
    return out;
  };
  for (const file of collectTsFiles(path.join(backendRoot, "src"))) {
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(
      src,
      /from\s+["']zod\/v3/,
      `Forbidden zod/v3 import found in ${file}`,
    );
    assert.doesNotMatch(
      src,
      /z\.string\(\)\.uuid\(/,
      `Deprecated Zod 3 z.string().uuid() found in ${file}`,
    );
  }

  // 2. Native Zod 4 UUID and flattenError behavior
  assert.equal(z.uuid().safeParse("11111111-1111-4111-8111-111111111111").success, true);
  assert.equal(z.uuid().safeParse("not-a-uuid").success, false);
  const badObj = z.object({ count: z.number() }).safeParse({ count: "nope" });
  assert.equal(badObj.success, false);
  assert.ok(badObj.error instanceof ZodError);
  assert.deepEqual(Object.keys(z.flattenError(badObj.error).fieldErrors), ["count"]);

  // 3. Controlled element-schema execution counter proving Zod 4.6.7 rejects oversized arrays before parsing elements
  let itemCalls = 0;
  const countedItem = z.object({ id: z.string().min(1) }).superRefine(() => {
    itemCalls += 1;
  });
  const boundedList = z.array(countedItem).max(3).min(1);
  const oversized = boundedList.safeParse([{ id: "" }, { id: "" }, { id: "" }, { id: "" }]);
  assert.equal(oversized.success, false);
  assert.equal(itemCalls, 0, "Oversized array must fail length check before element parsing");
  assert.equal(oversized.error?.issues[0]?.code, "too_big");
  assert.equal(boundedList.safeParse([]).success, false);

  let outerCalls = 0;
  let innerCalls = 0;
  const countedInner = z.string().min(1).superRefine(() => {
    innerCalls += 1;
  });
  const countedOuter = z
    .object({ ids: z.array(countedInner).max(2) })
    .superRefine(() => {
      outerCalls += 1;
    });
  const nestedBounded = z.array(countedOuter).max(2).min(1);
  const nestedOuterTooBig = nestedBounded.safeParse([
    { ids: ["a", "b", "c"] },
    { ids: ["x"] },
    { ids: ["y"] },
  ]);
  assert.equal(nestedOuterTooBig.success, false);
  assert.equal(outerCalls, 0);
  assert.equal(innerCalls, 0);
  assert.equal(nestedOuterTooBig.error?.issues[0]?.code, "too_big");

  outerCalls = 0;
  innerCalls = 0;
  const nestedInnerTooBig = nestedBounded.safeParse([{ ids: ["a", "b", "c"] }]);
  assert.equal(nestedInnerTooBig.success, false);
  assert.equal(outerCalls, 0);
  assert.equal(innerCalls, 0);
  assert.equal(nestedInnerTooBig.error?.issues[0]?.code, "too_big");
  assert.deepEqual(nestedInnerTooBig.error?.issues[0]?.path, [0, "ids"]);

  // 4. answerSchema bounds (exact max passes, max + 1 with invalid elements fails with too_big only, min=1 preserved)
  assert.equal(MAX_CLARIFICATION_ANSWERS, 20);
  assert.equal(MAX_SELECTED_OPTION_IDS, 20);
  const makeAnswerItem = (idx: number, optionCount = 1) => ({
    questionId: `q_${idx}`,
    selectedOptionIds: Array.from({ length: optionCount }, (_, j) => `opt_${j}`),
  });
  assert.equal(
    answerSchema.safeParse({
      inputRequestId: "req_1",
      answer: { kind: "answers", answers: [makeAnswerItem(1, 1)] },
    }).success,
    true,
  );
  assert.equal(
    answerSchema.safeParse({
      inputRequestId: "req_1",
      answer: {
        kind: "answers",
        answers: Array.from({ length: MAX_CLARIFICATION_ANSWERS }, (_, i) =>
          makeAnswerItem(i, MAX_SELECTED_OPTION_IDS),
        ),
      },
    }).success,
    true,
  );
  const tooManyAnswers = answerSchema.safeParse({
    inputRequestId: "req_1",
    answer: {
      kind: "answers",
      answers: Array.from({ length: MAX_CLARIFICATION_ANSWERS + 1 }, () => ({
        questionId: "",
        selectedOptionIds: [],
      })),
    },
  });
  assert.equal(tooManyAnswers.success, false);
  assert.equal(tooManyAnswers.error?.issues.length, 1);
  assert.equal(tooManyAnswers.error?.issues[0]?.code, "too_big");
  assert.deepEqual(tooManyAnswers.error?.issues[0]?.path, ["answer", "answers"]);

  const tooManyOptions = answerSchema.safeParse({
    inputRequestId: "req_1",
    answer: {
      kind: "answers",
      answers: [
        {
          questionId: "q_0",
          selectedOptionIds: Array.from({ length: MAX_SELECTED_OPTION_IDS + 1 }, () => ""),
        },
      ],
    },
  });
  assert.equal(tooManyOptions.success, false);
  assert.equal(tooManyOptions.error?.issues.length, 1);
  assert.equal(tooManyOptions.error?.issues[0]?.code, "too_big");
  assert.deepEqual(tooManyOptions.error?.issues[0]?.path, ["answer", "answers", 0, "selectedOptionIds"]);

  assert.equal(
    answerSchema.safeParse({
      inputRequestId: "req_1",
      answer: { kind: "answers", answers: [] },
    }).success,
    false,
  );
  assert.equal(
    answerSchema.safeParse({
      inputRequestId: "req_1",
      answer: { kind: "answers", answers: [{ questionId: "q_0", selectedOptionIds: [], text: "Warm tone" }] },
    }).success,
    true,
  );
  assert.equal(
    answerSchema.safeParse({
      inputRequestId: "r".repeat(129),
      answer: { kind: "approval", decision: "approve" },
    }).success,
    false,
  );
  assert.equal(
    answerSchema.safeParse({
      inputRequestId: "req_1",
      answer: { kind: "answers", answers: [{ questionId: "q".repeat(129), selectedOptionIds: ["o1"] }] },
    }).success,
    false,
  );
  assert.equal(
    answerSchema.safeParse({
      inputRequestId: "req_1",
      answer: { kind: "answers", answers: [{ questionId: "q1", selectedOptionIds: ["o".repeat(129)] }] },
    }).success,
    false,
  );

  // 5. sendMessageSchema attachments bound (exact max passes, max + 1 with invalid elements fails with too_big only)
  assert.equal(MAX_MESSAGE_ATTACHMENTS, 4);
  assert.equal(
    sendMessageSchema.safeParse({
      prompt: "Edit these",
      attachments: Array.from({ length: MAX_MESSAGE_ATTACHMENTS }, (_, i) => ({
        kind: "upload" as const,
        id: `upl_${i}`,
        fileIndex: 0,
      })),
    }).success,
    true,
  );
  const tooManyAttachments = sendMessageSchema.safeParse({
    prompt: "Edit these",
    attachments: Array.from({ length: MAX_MESSAGE_ATTACHMENTS + 1 }, () => ({
      kind: "invalid",
      id: "",
      fileIndex: 99,
    })),
  });
  assert.equal(tooManyAttachments.success, false);
  assert.equal(tooManyAttachments.error?.issues.length, 1);
  assert.equal(tooManyAttachments.error?.issues[0]?.code, "too_big");
  assert.deepEqual(tooManyAttachments.error?.issues[0]?.path, ["attachments"]);

  // 6. Startup EVALUATOR_ACCOUNTS_JSON array bound
  assert.equal(MAX_EVALUATOR_ACCOUNTS, 100);
  const makeAccounts = (count: number) =>
    JSON.stringify(
      Array.from({ length: count }, (_, i) => ({
        username: `eval_${i}`,
        password: "test-password-123",
      })),
    );
  assert.equal(parseEvaluatorAccountsJson(makeAccounts(MAX_EVALUATOR_ACCOUNTS), 15, "test").length, 100);
  assert.throws(
    () => parseEvaluatorAccountsJson(makeAccounts(MAX_EVALUATOR_ACCOUNTS + 1), 15, "test"),
    /EVALUATOR_ACCOUNTS_JSON failed schema validation/,
  );
});

test("Phase K6.5: API regression checks for /answer and /messages array bounds, auth, ownership, and SSE", async () => {
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({
    store: authStore,
    bcryptRounds: 8,
  });
  const store = new InMemoryConversationStore();
  const demoAgentService = createDemoAgentService();
  const app = createApp({
    authStore,
    authService,
    store,
    demoAgentService,
    cloudflareService: null,
    allowedOrigins: ["http://127.0.0.1:5174"],
    rateLimitConfig: { generationMax: 100, apiMax: 200 },
  });

  const server = app.listen(0);
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const owner = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "k65_owner", dailyLiveLimit: 20 },
    });
    const other = await seedAndLoginTestEvaluator({
      baseUrl,
      authStore,
      authService,
      account: { username: "k65_other", dailyLiveLimit: 20 },
    });

    // Create a Demo Mode conversation and trigger a real clarification request via SSE
    const createRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "K6.5 Zod Answer Regression",
        categoryHint: "image",
        mode: "demo",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { conversation: { id: string } };
    const convId = created.conversation.id;

    // Oversized attachments (>4) on /messages rejected with 400 VALIDATION_ERROR before element errors
    const badMsgRes = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Test attachments",
        attachments: Array.from({ length: MAX_MESSAGE_ATTACHMENTS + 1 }, () => ({
          kind: "invalid",
          id: "",
        })),
      }),
    });
    assert.equal(badMsgRes.status, 400);
    const badMsgBody = (await badMsgRes.json()) as {
      error: { code: string; details?: Array<{ path: string; message: string }> };
    };
    assert.equal(badMsgBody.error.code, "VALIDATION_ERROR");
    assert.equal(badMsgBody.error.details?.[0]?.path, "attachments");
    assert.match(badMsgBody.error.details?.[0]?.message ?? "", /<=4/);

    const turnRes = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Create a minimalist ceramic mug studio photo",
        askWhenAmbiguous: true,
      }),
    });
    assert.equal(turnRes.status, 200);
    const frames = parseSseFrames(await turnRes.text());
    const doneFrame = frames.find((f) => f.event === "done");
    const snapshot = doneFrame?.data.snapshot as {
      responseId: string;
      phase: string;
      pendingInputs: Array<{ id: string; kind: string; questions: Array<{ id: string; options: Array<{ id: string }> }> }>;
    };
    assert.equal(snapshot.phase, "waiting_for_input");
    const reqItem = snapshot.pendingInputs[0];
    assert.ok(reqItem && reqItem.kind === "clarification");
    const qId = reqItem.questions[0]!.id;
    const optId = reqItem.questions[0]!.options[0]!.id;

    // Unauthenticated rejected
    const unauthRes = await fetch(`${baseUrl}/api/responses/${snapshot.responseId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: reqItem.id,
        answer: { kind: "answers", answers: [{ questionId: qId, selectedOptionIds: [optId] }] },
      }),
    });
    assert.equal(unauthRes.status, 401);

    // Oversized answers (>20) rejected with 400 VALIDATION_ERROR before element parsing
    const tooManyAnsRes = await fetch(`${baseUrl}/api/responses/${snapshot.responseId}/answer`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: reqItem.id,
        answer: {
          kind: "answers",
          answers: Array.from({ length: MAX_CLARIFICATION_ANSWERS + 1 }, () => ({
            questionId: "",
            selectedOptionIds: [],
          })),
        },
      }),
    });
    assert.equal(tooManyAnsRes.status, 400);
    const tooManyAnsBody = (await tooManyAnsRes.json()) as {
      error: { code: string; details?: Array<{ path: string; message: string }> };
    };
    assert.equal(tooManyAnsBody.error.code, "VALIDATION_ERROR");
    assert.equal(tooManyAnsBody.error.details?.length, 1);
    assert.equal(tooManyAnsBody.error.details?.[0]?.path, "answer.answers");
    assert.match(tooManyAnsBody.error.details?.[0]?.message ?? "", /<=20/);

    // Oversized selectedOptionIds (>20) rejected with 400 VALIDATION_ERROR before element parsing
    const tooManyOptRes = await fetch(`${baseUrl}/api/responses/${snapshot.responseId}/answer`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: reqItem.id,
        answer: {
          kind: "answers",
          answers: [
            {
              questionId: qId,
              selectedOptionIds: Array.from({ length: MAX_SELECTED_OPTION_IDS + 1 }, () => ""),
            },
          ],
        },
      }),
    });
    assert.equal(tooManyOptRes.status, 400);
    const tooManyOptBody = (await tooManyOptRes.json()) as {
      error: { code: string; details?: Array<{ path: string; message: string }> };
    };
    assert.equal(tooManyOptBody.error.code, "VALIDATION_ERROR");
    assert.equal(tooManyOptBody.error.details?.length, 1);
    assert.equal(tooManyOptBody.error.details?.[0]?.path, "answer.answers.0.selectedOptionIds");
    assert.match(tooManyOptBody.error.details?.[0]?.message ?? "", /<=20/);

    // Invalid empty answer rejected cleanly
    const invalidAnsRes = await fetch(`${baseUrl}/api/responses/${snapshot.responseId}/answer`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: reqItem.id,
        answer: { kind: "answers", answers: [{ questionId: qId, selectedOptionIds: [], text: "   " }] },
      }),
    });
    assert.equal(invalidAnsRes.status, 400);
    const invalidAnsBody = (await invalidAnsRes.json()) as { error: { code: string } };
    assert.equal(invalidAnsBody.error.code, "VALIDATION_ERROR");

    // Wrong-user ownership check preserved
    const otherRes = await fetch(`${baseUrl}/api/responses/${snapshot.responseId}/answer`, {
      method: "POST",
      headers: { ...other.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: reqItem.id,
        answer: { kind: "answers", answers: [{ questionId: qId, selectedOptionIds: [optId] }] },
      }),
    });
    assert.equal(otherRes.status, 403);

    // Valid answer succeeds and emits expected SSE response
    const validRes = await fetch(`${baseUrl}/api/responses/${snapshot.responseId}/answer`, {
      method: "POST",
      headers: { ...owner.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        inputRequestId: reqItem.id,
        answer: { kind: "answers", answers: [{ questionId: qId, selectedOptionIds: [optId] }] },
      }),
    });
    assert.equal(validRes.status, 200);
    assert.match(validRes.headers.get("content-type") ?? "", /text\/event-stream/i);
    const ansFrames = parseSseFrames(await validRes.text());
    assert.ok(ansFrames.some((f) => f.event === "done"));
  } finally {
    server.close();
  }
});

test("Evaluator authentication: missing credentials rejected cleanly with 400 and no auth bypass exists", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({ store, authStore, authService });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await authService.syncEvaluators([
      {
        id: "eval_a",
        username: "eval_a",
        displayName: "Evaluator A",
        password: "StrongPasswordA-2026!",
        role: "evaluator",
        dailyLiveLimit: 10,
        isActive: true,
      },
      {
        id: "eval_b",
        username: "eval_b",
        displayName: "Evaluator B",
        password: "StrongPasswordB-2026!",
        role: "evaluator",
        dailyLiveLimit: 10,
        isActive: true,
      },
    ]);

    const invalidPayloads = [
      {},
      { username: "", password: "" },
      { username: "   ", password: "StrongPasswordA-2026!" },
      { username: "eval_a" },
      { password: "StrongPasswordA-2026!" },
    ];
    for (const payload of invalidPayloads) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400, `Expected 400 for payload ${JSON.stringify(payload)}`);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "VALIDATION_ERROR");
    }

    // Signup / registration routes must remain absent
    for (const signupPath of ["/api/auth/register", "/api/auth/signup"]) {
      const r = await fetch(`${baseUrl}${signupPath}`, { method: "POST" });
      assert.equal(r.status, 404);
    }

    // Forged bearer token rejected
    const forgedRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: "Bearer forged-invalid-token-12345" },
    });
    assert.equal(forgedRes.status, 401);

    // Cross-user conversation read and delete rejected
    const loginA = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "eval_a", password: "StrongPasswordA-2026!" }),
    });
    assert.equal(loginA.status, 200);
    const { token: tokenA } = (await loginA.json()) as { token: string };

    const loginB = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "eval_b", password: "StrongPasswordB-2026!" }),
    });
    assert.equal(loginB.status, 200);
    const { token: tokenB } = (await loginB.json()) as { token: string };

    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Private A", mode: "demo" }),
    });
    assert.equal(convRes.status, 201);
    const { conversation } = (await convRes.json()) as { conversation: { id: string } };

    const readByB = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(readByB.status, 403);

    const deleteByB = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(deleteByB.status, 403);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});
