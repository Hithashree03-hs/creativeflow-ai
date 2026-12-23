import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";
import { preparePoolConnectionOptions } from "../db/sslConfig.js";

const configDir = path.dirname(fileURLToPath(import.meta.url));
const backendEnvPath = path.resolve(configDir, "../../.env");

// Load backend/.env explicitly so starting from repo root or backend/ finds it reliably.
dotenv.config({ path: backendEnvPath });

const DEFAULT_DEV_ORIGINS =
  "http://127.0.0.1:5174,http://localhost:5174,http://127.0.0.1:5173,http://localhost:5173";

const CLOUDFLARE_ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const BCRYPT_HASH_PATTERN = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const USERNAME_PATTERN = /^[a-zA-Z0-9._@-]{2,64}$/;
export const MAX_EVALUATOR_ACCOUNTS = 100;

export interface EvaluatorAccountConfig {
  id: string;
  username: string;
  displayName: string;
  passwordHash?: string;
  password?: string;
  role: "evaluator" | "admin";
  dailyLiveLimit: number;
  isActive: boolean;
}

const rawEvaluatorAccountSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(USERNAME_PATTERN, "Evaluator id may only contain letters, digits, '.', '_', '-', '@'.")
      .optional(),
    username: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(USERNAME_PATTERN, "Username may only contain letters, digits, '.', '_', '-', '@'."),
    displayName: z.string().trim().min(1).max(80).optional(),
    passwordHash: z
      .string()
      .trim()
      .regex(BCRYPT_HASH_PATTERN, "passwordHash must be a valid bcrypt hash.")
      .optional(),
    password: z.string().min(8).max(256).optional(),
    role: z.enum(["evaluator", "admin"]).default("evaluator"),
    dailyLiveLimit: z.coerce.number().int().min(0).max(1000).optional(),
    isActive: z.boolean().default(true),
  })
  .refine((entry) => Boolean(entry.passwordHash || entry.password), {
    message: "Each evaluator account must define either passwordHash or password.",
  });

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().max(65535).default(3001),
  FRONTEND_ORIGIN: z.string().optional(),
  TRUST_PROXY: z.string().optional(),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(300000),
  CLOUDFLARE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(60000),
  DATABASE_URL: z.string().optional(),
  DATABASE_SSL: z.enum(["auto", "require", "disable"]).default("auto"),
  AUTO_MIGRATE: z.enum(["true", "false"]).optional(),
  AUTH_SECRET: z.string().optional(),
  EVALUATOR_ACCOUNTS_JSON: z.string().optional(),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(12),
  MEDIA_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(300),
  BCRYPT_ROUNDS: z.coerce.number().int().min(8).max(14).default(12),
  RATE_LIMIT_LOGIN_MAX: z.coerce.number().int().min(1).max(200).default(10),
  RATE_LIMIT_LOGIN_IP_MAX: z.coerce.number().int().min(1).max(500).default(20),
  RATE_LIMIT_AUTH_IP_MAX: z.coerce.number().int().min(5).max(1000).default(60),
  RATE_LIMIT_HEALTH_MAX: z.coerce.number().int().min(10).max(2000).default(120),
  RATE_LIMIT_MEDIA_MAX: z.coerce.number().int().min(10).max(5000).default(240),
  RATE_LIMIT_API_MAX: z.coerce.number().int().min(10).max(5000).default(120),
  RATE_LIMIT_GENERATION_MAX: z.coerce.number().int().min(1).max(500).default(12),
  RATE_LIMIT_UPLOAD_MAX: z.coerce.number().int().min(1).max(500).default(20),
  MAX_CONCURRENT_LIVE_RUNS_PER_USER: z.coerce.number().int().min(1).max(10).default(1),
  DAILY_LIVE_GENERATION_LIMIT: z.coerce.number().int().min(0).max(1000).default(15),
  MAX_USER_UPLOAD_STORAGE_BYTES: z.coerce
    .number()
    .int()
    .min(1024 * 1024)
    .max(2 * 1024 * 1024 * 1024)
    .default(150 * 1024 * 1024),
  MAX_VIDEO_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .min(0)
    .max(50 * 1024 * 1024)
    .default(5 * 1024 * 1024),
  MAX_CONCURRENT_VIDEO_UPLOADS: z.coerce.number().int().min(1).max(10).default(2),
  FAL_KEY: z.string().optional(),
  CLOUDFLARE_ACCOUNT_ID: z.string().optional(),
  CLOUDFLARE_API_TOKEN: z.string().optional(),
});

export function normalizeFalKey(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw.trim();
  // Strip accidental "Key " prefix if copied from an Authorization header.
  cleaned = cleaned.replace(/^key\s+/i, "").trim();
  if (!cleaned || cleaned === "your_fal_agent_api_key_here") {
    return undefined;
  }
  return cleaned;
}

export function normalizeCloudflareAccountId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim();
  if (
    !cleaned ||
    cleaned === "your_cloudflare_account_id_here" ||
    cleaned === "<CLOUDFLARE_ACCOUNT_ID>"
  ) {
    return undefined;
  }
  if (!CLOUDFLARE_ACCOUNT_ID_PATTERN.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

export function normalizeCloudflareApiToken(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw.trim();
  // Strip accidental "Bearer " prefix if copied from an Authorization header.
  cleaned = cleaned.replace(/^bearer\s+/i, "").trim();
  if (
    !cleaned ||
    cleaned === "your_cloudflare_api_token_here" ||
    cleaned === "<CLOUDFLARE_API_TOKEN>"
  ) {
    return undefined;
  }
  return cleaned;
}

export function normalizeAuthSecret(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim();
  if (
    !cleaned ||
    cleaned === "your_auth_secret_here" ||
    cleaned === "<AUTH_SECRET>" ||
    cleaned === "replace_with_strong_random_secret"
  ) {
    return undefined;
  }
  return cleaned;
}

export function normalizeDatabaseUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim();
  if (
    !cleaned ||
    cleaned.includes("your_neon_database_url") ||
    cleaned.includes("<DATABASE_URL>")
  ) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must start with postgres:// or postgresql://.");
  }
  return cleaned;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

export function validateOriginEntry(rawEntry: string): {
  origin: string;
  protocol: "http:" | "https:";
  hostname: string;
} {
  const cleaned = rawEntry.trim().replace(/\/+$/, "");
  if (!cleaned || cleaned.includes("*")) {
    throw new Error(`Invalid origin entry in FRONTEND_ORIGIN: wildcards or blank entries are disallowed.`);
  }
  let url: URL;
  try {
    url = new URL(cleaned);
  } catch {
    throw new Error(`Invalid origin URL in FRONTEND_ORIGIN.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`FRONTEND_ORIGIN entries must use http:// or https://.`);
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(
      `FRONTEND_ORIGIN entries must contain only protocol, host, and optional port (no path, credentials, or query).`,
    );
  }
  return {
    origin: url.origin,
    protocol: url.protocol,
    hostname: url.hostname,
  };
}

export function parseTrustProxy(
  raw: string | undefined,
  nodeEnv: "development" | "test" | "production",
): false | number {
  const cleaned = raw?.trim().toLowerCase();
  if (!cleaned) {
    return nodeEnv === "production" ? 1 : false;
  }
  if (cleaned === "false" || cleaned === "0") {
    return false;
  }
  if (cleaned === "true") {
    throw new Error("TRUST_PROXY must be a bounded hop integer (0-2) or 'false', never 'true'.");
  }
  const hops = Number(cleaned);
  if (!Number.isInteger(hops) || hops < 0 || hops > 2) {
    throw new Error("TRUST_PROXY must be 'false' or an integer between 0 and 2.");
  }
  return hops === 0 ? false : hops;
}

export function parseEvaluatorAccountsJson(
  rawJson: string | undefined,
  defaultDailyLiveLimit: number,
  nodeEnv: "development" | "test" | "production",
): EvaluatorAccountConfig[] {
  if (!rawJson || !rawJson.trim()) {
    return [];
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    throw new Error("EVALUATOR_ACCOUNTS_JSON must be valid JSON array.");
  }

  const listResult = z.array(rawEvaluatorAccountSchema).max(MAX_EVALUATOR_ACCOUNTS).safeParse(parsedJson);
  if (!listResult.success) {
    throw new Error("EVALUATOR_ACCOUNTS_JSON failed schema validation.");
  }

  const seenUsernames = new Set<string>();
  return listResult.data.map((item) => {
    const normalizedUsername = item.username.trim().toLowerCase();
    if (seenUsernames.has(normalizedUsername)) {
      throw new Error(`EVALUATOR_ACCOUNTS_JSON contains duplicate username.`);
    }
    seenUsernames.add(normalizedUsername);

    if (nodeEnv === "production" && (item.password !== undefined || !item.passwordHash)) {
      throw new Error(
        "Plaintext passwords in EVALUATOR_ACCOUNTS_JSON are not permitted in production. Provide bcrypt passwordHash values generated via npm run hash-password.",
      );
    }

    return {
      id: item.id ?? `eval_${normalizedUsername.replace(/[^a-z0-9_-]/g, "_")}`,
      username: normalizedUsername,
      displayName: item.displayName ?? item.username.trim(),
      ...(item.passwordHash ? { passwordHash: item.passwordHash } : {}),
      ...(item.password ? { password: item.password } : {}),
      role: item.role,
      dailyLiveLimit: item.dailyLiveLimit ?? defaultDailyLiveLimit,
      isActive: item.isActive,
    };
  });
}

export function parseBackendEnv(rawEnv: Record<string, string | undefined>) {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const fields = Object.keys(z.flattenError(parsed.error).fieldErrors).join(", ");
    throw new Error(`Invalid backend environment configuration fields: ${fields || "unknown"}.`);
  }

  const nodeEnv = parsed.data.NODE_ENV;
  const rawOriginString = parsed.data.FRONTEND_ORIGIN?.trim();

  if (nodeEnv === "production" && !rawOriginString) {
    throw new Error("FRONTEND_ORIGIN must be explicitly set in production (localhost fallback is disabled).");
  }

  const originStrings = (rawOriginString || DEFAULT_DEV_ORIGINS)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (originStrings.length === 0) {
    throw new Error("FRONTEND_ORIGIN must include at least one valid origin.");
  }

  const allowedOrigins: string[] = [];
  for (const originEntry of originStrings) {
    const validated = validateOriginEntry(originEntry);
    if (nodeEnv === "production") {
      if (validated.protocol !== "https:") {
        throw new Error("Production FRONTEND_ORIGIN entries must use https://.");
      }
      if (isLoopbackHostname(validated.hostname)) {
        throw new Error("Production FRONTEND_ORIGIN entries cannot target localhost or loopback addresses.");
      }
    }
    allowedOrigins.push(validated.origin);
  }

  const trustProxy = parseTrustProxy(parsed.data.TRUST_PROXY, nodeEnv);
  const databaseUrl = normalizeDatabaseUrl(parsed.data.DATABASE_URL);
  if (nodeEnv === "production" && parsed.data.DATABASE_SSL === "disable") {
    throw new Error("DATABASE_SSL cannot be set to disable in production.");
  }
  if (databaseUrl) {
    // Enforce the exact same fail-closed SSL rules at env-parse time as createNeonPool().
    preparePoolConnectionOptions(databaseUrl, parsed.data.DATABASE_SSL);
  }
  const authSecret = normalizeAuthSecret(parsed.data.AUTH_SECRET);
  const evaluatorAccounts = parseEvaluatorAccountsJson(
    parsed.data.EVALUATOR_ACCOUNTS_JSON,
    parsed.data.DAILY_LIVE_GENERATION_LIMIT,
    nodeEnv,
  );

  if (nodeEnv === "production") {
    if (!databaseUrl) {
      throw new Error("DATABASE_URL (Neon PostgreSQL) is required in production.");
    }
    if (!authSecret || authSecret.length < 32) {
      throw new Error("AUTH_SECRET (at least 32 characters) is required in production.");
    }
    if (trustProxy === false) {
      throw new Error("TRUST_PROXY must be >= 1 in production behind Render's reverse proxy.");
    }
    if (parsed.data.BCRYPT_ROUNDS < 10) {
      throw new Error("BCRYPT_ROUNDS must be at least 10 in production.");
    }
  }

  return {
    nodeEnv,
    port: parsed.data.PORT,
    frontendOrigins: allowedOrigins,
    trustProxy,
    requestTimeoutMs: parsed.data.REQUEST_TIMEOUT_MS,
    cloudflareRequestTimeoutMs: parsed.data.CLOUDFLARE_REQUEST_TIMEOUT_MS,
    databaseUrl,
    databaseSsl: parsed.data.DATABASE_SSL,
    autoMigrate: parsed.data.AUTO_MIGRATE === "true",
    authSecret,
    evaluatorAccounts,
    sessionTtlHours: parsed.data.SESSION_TTL_HOURS,
    mediaUrlTtlSeconds: parsed.data.MEDIA_URL_TTL_SECONDS,
    bcryptRounds: parsed.data.BCRYPT_ROUNDS,
    rateLimitLoginMax: parsed.data.RATE_LIMIT_LOGIN_MAX,
    rateLimitLoginIpMax: parsed.data.RATE_LIMIT_LOGIN_IP_MAX,
    rateLimitAuthIpMax: parsed.data.RATE_LIMIT_AUTH_IP_MAX,
    rateLimitHealthMax: parsed.data.RATE_LIMIT_HEALTH_MAX,
    rateLimitMediaMax: parsed.data.RATE_LIMIT_MEDIA_MAX,
    rateLimitApiMax: parsed.data.RATE_LIMIT_API_MAX,
    rateLimitGenerationMax: parsed.data.RATE_LIMIT_GENERATION_MAX,
    rateLimitUploadMax: parsed.data.RATE_LIMIT_UPLOAD_MAX,
    maxConcurrentLiveRunsPerUser: parsed.data.MAX_CONCURRENT_LIVE_RUNS_PER_USER,
    dailyLiveGenerationLimit: parsed.data.DAILY_LIVE_GENERATION_LIMIT,
    maxUserUploadStorageBytes: parsed.data.MAX_USER_UPLOAD_STORAGE_BYTES,
    maxVideoUploadBytes: parsed.data.MAX_VIDEO_UPLOAD_BYTES,
    maxConcurrentVideoUploads: parsed.data.MAX_CONCURRENT_VIDEO_UPLOADS,
    falKey: normalizeFalKey(parsed.data.FAL_KEY),
    cloudflareAccountId: normalizeCloudflareAccountId(parsed.data.CLOUDFLARE_ACCOUNT_ID),
    cloudflareApiToken: normalizeCloudflareApiToken(parsed.data.CLOUDFLARE_API_TOKEN),
  } as const;
}

export type BackendEnv = ReturnType<typeof parseBackendEnv>;

let loadedEnv: BackendEnv;
try {
  loadedEnv = parseBackendEnv(process.env);
} catch (err) {
  console.error(
    "Invalid backend environment configuration:",
    err instanceof Error ? err.message : "Unknown configuration error.",
  );
  process.exit(1);
}

export const env: BackendEnv = loadedEnv;

export function hasFalKey(): boolean {
  return Boolean(env.falKey);
}

export function hasCloudflareConfig(): boolean {
  return Boolean(env.cloudflareAccountId && env.cloudflareApiToken);
}

export function hasDatabaseConfig(): boolean {
  return Boolean(env.databaseUrl);
}
