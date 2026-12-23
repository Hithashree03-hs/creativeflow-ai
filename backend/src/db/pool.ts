import { Pool, type QueryResult, type QueryResultRow } from "pg";
import { env } from "../config/env.js";
import { HttpError } from "../middleware/errorHandler.js";
import { redactSecrets } from "../utils/redact.js";
import { preparePoolConnectionOptions, type DatabaseSslMode } from "./sslConfig.js";

export { preparePoolConnectionOptions, type DatabaseSslMode };

export interface QueryClient {
  query<R extends QueryResultRow = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<R>>;
}

export interface PooledConnection extends QueryClient {
  release(): void;
}

export interface DatabasePool extends QueryClient {
  connect(): Promise<PooledConnection>;
  end(): Promise<void>;
}

const TRANSIENT_PG_CODES = new Set([
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "08000", // connection_exception
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "08003", // connection_does_not_exist
  "08004", // sqlserver_rejected_establishment_of_sqlconnection
  "08006", // connection_failure
  "53300", // too_many_connections
]);

const TRANSIENT_NET_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);

export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
export const DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS = 120_000;
export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 30_000;

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;

function validateTimeoutMs(timeoutMs: number, label: string): number {
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(
      `${label} must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} ms.`,
    );
  }
  return timeoutMs;
}

export async function setLocalStatementTimeout(
  client: QueryClient,
  timeoutMs: number = DEFAULT_STATEMENT_TIMEOUT_MS,
): Promise<void> {
  const safeMs = validateTimeoutMs(timeoutMs, "statement_timeout");
  // SET LOCAL does not accept bound parameters in PostgreSQL; value is strictly validated above.
  await client.query(`SET LOCAL statement_timeout = ${safeMs}`);
}

export async function setLocalLockTimeout(
  client: QueryClient,
  timeoutMs: number = DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
): Promise<void> {
  const safeMs = validateTimeoutMs(timeoutMs, "lock_timeout");
  await client.query(`SET LOCAL lock_timeout = ${safeMs}`);
}

export function createNeonPool(
  connectionString: string,
  sslMode: DatabaseSslMode = env.databaseSsl,
): DatabasePool {
  const conn = preparePoolConnectionOptions(connectionString, sslMode);
  const pool = new Pool({
    connectionString: conn.connectionString,
    ssl: conn.ssl,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });

  pool.on("error", (err) => {
    const safeMsg = redactSecrets(err.message || "Unexpected PostgreSQL pool error.", {
      secrets: [connectionString, env.databaseUrl],
    });
    console.error(`[backend] PostgreSQL pool error: ${safeMsg}`);
  });

  return pool;
}

export function isDatabaseError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  if (TRANSIENT_PG_CODES.has(code) || TRANSIENT_NET_CODES.has(code)) {
    return true;
  }
  const message = err instanceof Error ? err.message.toLowerCase() : "";
  return (
    message.includes("connection terminated") ||
    message.includes("connection timeout") ||
    message.includes("connect econnrefused") ||
    message.includes("the database system is starting up")
  );
}

export function mapDatabaseError(err: unknown, context = "database operation"): HttpError {
  if (err instanceof HttpError) {
    return err;
  }
  const rawMessage = err instanceof Error ? err.message : "Database operation failed.";
  const safeMessage = redactSecrets(rawMessage, { secrets: [env.databaseUrl] });
  console.error(`[backend] Database error (${context}): ${safeMessage}`);

  return new HttpError(
    503,
    "DATABASE_UNAVAILABLE",
    "Database storage is temporarily unavailable. Please try again shortly.",
  );
}
