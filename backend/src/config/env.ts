import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";

const configDir = path.dirname(fileURLToPath(import.meta.url));
const backendEnvPath = path.resolve(configDir, "../../.env");

// Load backend/.env explicitly so starting from repo root or backend/ finds it reliably.
dotenv.config({ path: backendEnvPath });

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  FRONTEND_ORIGIN: z
    .string()
    .default("http://127.0.0.1:5174,http://localhost:5174,http://127.0.0.1:5173,http://localhost:5173"),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(300000),
  FAL_KEY: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid backend environment configuration:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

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

const allowedOrigins = parsed.data.FRONTEND_ORIGIN.split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

export const env = {
  nodeEnv: parsed.data.NODE_ENV,
  port: parsed.data.PORT,
  frontendOrigins: allowedOrigins,
  requestTimeoutMs: parsed.data.REQUEST_TIMEOUT_MS,
  falKey: normalizeFalKey(parsed.data.FAL_KEY),
} as const;

export function hasFalKey(): boolean {
  return Boolean(env.falKey);
}
