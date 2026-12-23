import { createApp } from "./app.js";
import { env, hasCloudflareConfig, hasDatabaseConfig, hasFalKey } from "./config/env.js";
import { runMigrations } from "./db/migrate.js";
import { createNeonPool, type DatabasePool } from "./db/pool.js";
import {
  createAuthService,
  startSessionCleanupScheduler,
  type SessionCleanupSchedulerHandle,
} from "./services/authService.js";
import { PostgresAuthStore, PostgresConversationStore } from "./services/postgresStore.js";
import { InMemoryAuthStore, InMemoryConversationStore } from "./services/sessionStore.js";
import { redactSecrets } from "./utils/redact.js";

async function startServer(): Promise<void> {
  let pool: DatabasePool | null = null;

  const authStore = hasDatabaseConfig()
    ? (() => {
        pool = createNeonPool(env.databaseUrl!, env.databaseSsl);
        return new PostgresAuthStore(pool);
      })()
    : new InMemoryAuthStore();

  const store = pool ? new PostgresConversationStore(pool) : new InMemoryConversationStore();

  if (pool) {
    try {
      await pool.query("SELECT 1");
      console.log("[backend] Connected to PostgreSQL persistence store.");
      if (env.autoMigrate) {
        const applied = await runMigrations(pool);
        if (applied.length > 0) {
          console.log(`[backend] Applied database migrations: ${applied.join(", ")}`);
        }
      }
    } catch (err) {
      const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), {
        secrets: [env.databaseUrl],
      });
      console.error(`[backend] Failed to initialize PostgreSQL connection/schema: ${safeMsg}`);
      await pool.end().catch(() => undefined);
      process.exit(1);
    }
  } else {
    console.warn(
      "[backend] Warning: DATABASE_URL is not configured. Using volatile in-memory storage (development only).",
    );
  }

  const hasCrossSiteOrigins = env.frontendOrigins.some((origin) => {
    try {
      const parsed = new URL(origin);
      return (
        parsed.protocol === "https:" &&
        parsed.hostname !== "localhost" &&
        parsed.hostname !== "127.0.0.1"
      );
    } catch {
      return false;
    }
  });

  const authService = createAuthService({
    store: authStore,
    sessionTtlHours: env.sessionTtlHours,
    bcryptRounds: env.bcryptRounds,
    isProduction: env.nodeEnv === "production",
    hasCrossSiteOrigins,
  });

  if (env.evaluatorAccounts.length > 0) {
    await authService.syncEvaluators(env.evaluatorAccounts);
    console.log(
      `[backend] Synced ${env.evaluatorAccounts.length} configured evaluator account(s).`,
    );
  }

  const activeUsers = await authService.countActiveUsers();
  if (activeUsers === 0) {
    console.warn(
      "[backend] Warning: No active evaluator accounts configured. Set EVALUATOR_ACCOUNTS_JSON before evaluators can log in.",
    );
  }

  const app = createApp({
    store,
    authStore,
    authService,
  });

  const sessionCleanupScheduler: SessionCleanupSchedulerHandle | null = pool
    ? startSessionCleanupScheduler({
        cleanup: (batchLimit) => authService.cleanupExpiredSessions?.(batchLimit) ?? Promise.resolve(0),
        onError: (err) => {
          const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), {
            secrets: [env.databaseUrl],
          });
          console.error(`[backend] Expired session cleanup error: ${safeMsg}`);
        },
      })
    : null;

  const server = app.listen(env.port, () => {
    console.log(`[backend] CreativeFlow API listening on http://localhost:${env.port}`);
    if (!hasFalKey() && !hasCloudflareConfig()) {
      console.warn(
        "[backend] Warning: Neither FAL_KEY nor Cloudflare Workers AI credentials are configured. Only Demo Mode will run until live credentials are added.",
      );
    } else if (!hasFalKey() && hasCloudflareConfig()) {
      console.log(
        "[backend] Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell) configured for image generation. FAL_KEY is not set.",
      );
    }
  });

  server.requestTimeout = env.requestTimeoutMs;
  server.headersTimeout = Math.max(65000, env.requestTimeoutMs + 5000);

  let isShuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[backend] Received ${signal}, shutting down gracefully...`);

    const forceExitTimer = setTimeout(() => {
      console.error("[backend] Graceful shutdown timed out; exiting.");
      process.exit(1);
    }, 10000);
    forceExitTimer.unref();

    try {
      sessionCleanupScheduler?.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      const disposeFn = app.locals.dispose as (() => void) | undefined;
      disposeFn?.();
      if (pool) {
        await pool.end();
      }
      clearTimeout(forceExitTimer);
      process.exit(0);
    } catch (err) {
      console.error(
        "[backend] Shutdown error:",
        redactSecrets(err instanceof Error ? err.message : String(err), {
          secrets: [env.databaseUrl],
        }),
      );
      process.exit(1);
    }
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void startServer();
