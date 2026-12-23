import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../config/env.js";
import { redactSecrets } from "../utils/redact.js";
import {
  createNeonPool,
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
  setLocalLockTimeout,
  setLocalStatementTimeout,
  type DatabasePool,
} from "./pool.js";

const dbDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = path.resolve(dbDir, "../../migrations");

export const MIGRATION_ADVISORY_LOCK_KEY = "creativeflow:schema_migrations:v1";

const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z0-9_]{1,32}$/;

export interface RunMigrationsOptions {
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  onFileStart?: (filename: string) => void;
}

export function formatSafeMigrationError(
  err: unknown,
  context: {
    file?: string | null;
    secrets?: Array<string | undefined | null>;
  } = {},
): string {
  const rawCode =
    err && typeof err === "object" && "code" in err
      ? String((err as { code?: unknown }).code ?? "").trim()
      : "";
  const safeCode = SAFE_ERROR_CODE_PATTERN.test(rawCode) ? rawCode : "unknown";
  const rawMessage = err instanceof Error ? err.message : "Database migration failed.";
  const safeMessage = redactSecrets(rawMessage, {
    secrets: context.secrets ?? [
      env.databaseUrl,
      env.authSecret,
      env.falKey,
      env.cloudflareApiToken,
      env.cloudflareAccountId,
    ],
  });
  const fileLabel = context.file ?? "bootstrap";
  return `[migrate] Migration failed (file=${fileLabel}, code=${safeCode}): ${safeMessage}`;
}

export async function runMigrations(
  pool: DatabasePool,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
  options: RunMigrationsOptions = {},
): Promise<string[]> {
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_MIGRATION_LOCK_TIMEOUT_MS;
  const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS;

  const client = await pool.connect();
  const executed: string[] = [];
  let inTransaction = false;

  try {
    await client.query("BEGIN");
    inTransaction = true;

    await setLocalLockTimeout(client, lockTimeoutMs);
    await setLocalStatementTimeout(client, statementTimeoutMs);

    // Transaction-scoped advisory lock is safe on Neon PgBouncer transaction pooling
    // and releases automatically on COMMIT, ROLLBACK, or disconnect.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      MIGRATION_ADVISORY_LOCK_KEY,
    ]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const entries = (await readdir(migrationsDir))
      .filter((name) => name.endsWith(".sql"))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const appliedResult = await client.query<{ version: string }>(
      "SELECT version FROM schema_migrations",
    );
    const applied = new Set(appliedResult.rows.map((row) => row.version));

    for (const filename of entries) {
      if (applied.has(filename)) {
        continue;
      }
      options.onFileStart?.(filename);
      const sqlPath = path.join(migrationsDir, filename);
      const sql = await readFile(sqlPath, "utf8");
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING",
        [filename],
      );
      executed.push(filename);
    }

    await client.query("COMMIT");
    inTransaction = false;
    return executed;
  } catch (err) {
    if (inTransaction) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    throw err;
  } finally {
    client.release();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  if (!env.databaseUrl) {
    console.error("[migrate] DATABASE_URL is not configured.");
    process.exit(1);
  }

  let pool: DatabasePool;
  try {
    pool = createNeonPool(env.databaseUrl, env.databaseSsl);
  } catch (err) {
    console.error(formatSafeMigrationError(err, { file: "pool_init" }));
    process.exit(1);
  }

  const migrationContext: { file: string | null } = { file: null };
  runMigrations(pool, DEFAULT_MIGRATIONS_DIR, {
    onFileStart: (filename) => {
      migrationContext.file = filename;
    },
  })
    .then((applied) => {
      console.log(
        applied.length > 0
          ? `[migrate] Applied migrations: ${applied.join(", ")}`
          : "[migrate] Schema is already up to date.",
      );
    })
    .catch((err) => {
      console.error(formatSafeMigrationError(err, { file: migrationContext.file }));
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
