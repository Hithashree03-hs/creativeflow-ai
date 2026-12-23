import type { PoolConfig } from "pg";

export type DatabaseSslMode = "auto" | "require" | "disable";

const INSECURE_SSL_MODES = new Set(["disable", "no-verify", "prefer", "allow"]);
const INSECURE_SSL_PARAMS = new Set(["0", "false", "no-verify"]);
const SENSITIVE_SSL_QUERY_PARAMS = new Set(["sslmode", "ssl", "uselibpqcompat", "sslrootcert"]);

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

/**
 * Validates and normalizes PostgreSQL SSL parameters without relying on runtime env state,
 * so startup config validation (`env.ts`) and pool creation (`pool.ts`) fail closed identically.
 */
export function preparePoolConnectionOptions(
  connectionString: string,
  sslMode: DatabaseSslMode = "require",
): { connectionString: string; ssl: PoolConfig["ssl"] } {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must start with postgres:// or postgresql://.");
  }

  const seenSensitiveCounts = new Map<string, number>();
  for (const key of parsed.searchParams.keys()) {
    const lowerKey = key.toLowerCase();
    if (!SENSITIVE_SSL_QUERY_PARAMS.has(lowerKey)) continue;
    const nextCount = (seenSensitiveCounts.get(lowerKey) ?? 0) + 1;
    seenSensitiveCounts.set(lowerKey, nextCount);
    if (nextCount > 1) {
      throw new Error(`Ambiguous duplicate PostgreSQL SSL query parameter rejected: ${lowerKey}.`);
    }
  }

  if (sslMode === "disable") {
    return { connectionString, ssl: false };
  }

  const findSingleParam = (name: string): string | undefined => {
    for (const [k, v] of parsed.searchParams.entries()) {
      if (k.toLowerCase() === name) return v.trim().toLowerCase();
    }
    return undefined;
  };

  const rawSslMode = findSingleParam("sslmode");
  const rawSslParam = findSingleParam("ssl");
  const rawLibpqCompat = findSingleParam("uselibpqcompat");
  const hasRootCert = Boolean(findSingleParam("sslrootcert"));

  const mustVerifyTls =
    sslMode === "require" ||
    !isLoopbackHost(parsed.hostname) ||
    rawSslMode === "require" ||
    rawSslMode === "verify-ca" ||
    rawSslMode === "verify-full";

  if (!mustVerifyTls) {
    return { connectionString, ssl: false };
  }

  if (rawLibpqCompat === "true") {
    throw new Error(
      "Insecure PostgreSQL SSL override rejected: uselibpqcompat=true is not permitted when SSL verification is required.",
    );
  }
  if (rawSslMode && INSECURE_SSL_MODES.has(rawSslMode)) {
    throw new Error(
      `Insecure PostgreSQL SSL override rejected: sslmode=${rawSslMode} is not permitted when SSL verification is required.`,
    );
  }
  if (rawSslParam && INSECURE_SSL_PARAMS.has(rawSslParam)) {
    throw new Error(
      `Insecure PostgreSQL SSL override rejected: ssl=${rawSslParam} is not permitted when SSL verification is required.`,
    );
  }

  // Upgrade safe sslmode=require (and bare verify-ca without sslrootcert) to verify-full so both
  // certificate chain and hostname verification stay enforced across pg-connection-string v2 and v3.
  if (!rawSslMode || rawSslMode === "require" || (rawSslMode === "verify-ca" && !hasRootCert)) {
    parsed.searchParams.set("sslmode", "verify-full");
  }

  return {
    connectionString: parsed.toString(),
    ssl: { rejectUnauthorized: true },
  };
}
