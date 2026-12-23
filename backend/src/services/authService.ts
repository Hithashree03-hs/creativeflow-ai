import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Request, Response } from "express";
import type { EvaluatorAccountConfig } from "../config/env.js";
import { HttpError } from "../middleware/errorHandler.js";
import type { AuthStore, SyncEvaluatorsOptions } from "./sessionStore.js";
import type { EvaluatorUser } from "../types/agent.js";

export const SESSION_COOKIE_NAME = "creativeflow_session";

// Cached dummy bcrypt hashes keyed by cost factor for timing parity on unknown usernames.
// Cost 12 reuses a precomputed constant; other valid cost factors are hashed once and cached.
const DEFAULT_DUMMY_BCRYPT_ROUNDS = 12;
const DEFAULT_DUMMY_BCRYPT_HASH =
  "$2b$12$C6UzMDM.H6dfI/f/IKxGhu5i0E2qG6N8l0nQxjLQxN0gP6d9E2v5e";
const dummyBcryptHashCache = new Map<number, Promise<string>>([
  [DEFAULT_DUMMY_BCRYPT_ROUNDS, Promise.resolve(DEFAULT_DUMMY_BCRYPT_HASH)],
]);

function getDummyBcryptHash(rounds: number): Promise<string> {
  const existing = dummyBcryptHashCache.get(rounds);
  if (existing) return existing;
  const generated = bcrypt.hash(randomBytes(16).toString("hex"), rounds);
  dummyBcryptHashCache.set(rounds, generated);
  return generated;
}

export interface AuthServiceOptions {
  store: AuthStore;
  sessionTtlHours?: number;
  bcryptRounds?: number;
  isProduction?: boolean;
  hasCrossSiteOrigins?: boolean;
}

export interface LoginResult {
  token: string;
  expiresAt: string;
  user: EvaluatorUser;
}

export interface AuthService {
  syncEvaluators(
    accounts: readonly EvaluatorAccountConfig[],
    options?: SyncEvaluatorsOptions,
  ): Promise<void>;
  countActiveUsers(): Promise<number>;
  login(username: string, password: string): Promise<LoginResult>;
  logout(token: string | undefined): Promise<void>;
  verifySessionToken(
    token: string,
  ): Promise<{ user: EvaluatorUser; expiresAt: string } | undefined>;
  cleanupExpiredSessions?(batchLimit?: number): Promise<number>;
  extractTokenFromRequest(
    req: Request,
  ): { token: string; source: "bearer" | "cookie" } | undefined;
  setSessionCookie(res: Response, token: string, expiresAt: string, isSecureReq: boolean): void;
  clearSessionCookie(res: Response, isSecureReq: boolean): void;
}

export function hashSessionToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

export function createAuthService(options: AuthServiceOptions): AuthService {
  const store = options.store;
  const sessionTtlMs = Math.max(1, options.sessionTtlHours ?? 12) * 3600 * 1000;
  const bcryptRounds = Math.max(8, Math.min(14, options.bcryptRounds ?? 12));
  const isProduction = Boolean(options.isProduction);
  const hasCrossSiteOrigins = Boolean(options.hasCrossSiteOrigins);

  return {
    async syncEvaluators(
      accounts: readonly EvaluatorAccountConfig[],
      syncOptions: SyncEvaluatorsOptions = { disableMissing: true },
    ): Promise<void> {
      await store.syncEvaluatorAccounts(accounts, bcryptRounds, syncOptions);
    },

    async countActiveUsers(): Promise<number> {
      return store.countActiveUsers();
    },

    async login(username: string, password: string): Promise<LoginResult> {
      const normalized = username.trim().toLowerCase();
      if (!normalized || !password) {
        throw new HttpError(400, "VALIDATION_ERROR", "Username and password are required.");
      }

      const userRecord = await store.findUserByUsername(normalized);
      const hashToCheck = userRecord?.passwordHash || (await getDummyBcryptHash(bcryptRounds));
      const passwordMatches = await bcrypt.compare(password, hashToCheck);

      if (!userRecord) {
        const activeUserCount = await store.countActiveUsers();
        if (activeUserCount === 0) {
          throw new HttpError(
            503,
            "AUTH_NOT_CONFIGURED",
            "Evaluator authentication is not configured yet. Configure EVALUATOR_ACCOUNTS_JSON on the server.",
          );
        }
        throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid evaluator username or password.");
      }

      if (!passwordMatches) {
        throw new HttpError(401, "INVALID_CREDENTIALS", "Invalid evaluator username or password.");
      }

      if (!userRecord.isActive) {
        throw new HttpError(403, "ACCOUNT_DISABLED", "This evaluator account is disabled.");
      }

      const token = randomBytes(32).toString("base64url");
      const tokenHash = hashSessionToken(token);
      const expiresAt = new Date(Date.now() + sessionTtlMs).toISOString();

      await store.createSession({
        userId: userRecord.id,
        tokenHash,
        expiresAt,
      });

      const user: EvaluatorUser = {
        id: userRecord.id,
        username: userRecord.username,
        displayName: userRecord.displayName,
        role: userRecord.role,
        dailyLiveLimit: userRecord.dailyLiveLimit,
        isActive: userRecord.isActive,
      };

      return { token, expiresAt, user };
    },

    async logout(token: string | undefined): Promise<void> {
      if (!token) return;
      await store.revokeSessionByTokenHash(hashSessionToken(token));
    },

    async verifySessionToken(
      token: string,
    ): Promise<{ user: EvaluatorUser; expiresAt: string } | undefined> {
      if (!token || token.length < 16 || token.length > 256) {
        return undefined;
      }
      const match = await store.findValidSessionByTokenHash(hashSessionToken(token));
      if (!match) return undefined;
      return {
        user: match.user,
        expiresAt: match.session.expiresAt,
      };
    },

    async cleanupExpiredSessions(batchLimit = 500): Promise<number> {
      if (!store.cleanupExpiredSessions) return 0;
      return store.cleanupExpiredSessions(batchLimit);
    },

    extractTokenFromRequest(
      req: Request,
    ): { token: string; source: "bearer" | "cookie" } | undefined {
      const authHeader = req.headers.authorization;
      if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
        const bearerToken = authHeader.slice(7).trim();
        if (bearerToken) {
          return { token: bearerToken, source: "bearer" };
        }
      }

      const cookies = parseCookies(req.headers.cookie);
      const cookieToken = cookies[SESSION_COOKIE_NAME];
      if (cookieToken) {
        return { token: cookieToken, source: "cookie" };
      }

      return undefined;
    },

    setSessionCookie(res: Response, token: string, expiresAt: string, isSecureReq: boolean): void {
      const expiresDate = new Date(expiresAt);
      const maxAgeSec = Math.max(0, Math.floor((expiresDate.getTime() - Date.now()) / 1000));
      const sameSite = isProduction || hasCrossSiteOrigins ? "None" : "Lax";
      const secure = sameSite === "None" || isProduction || isSecureReq;

      res.cookie(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: sameSite === "None" ? "none" : "lax",
        secure,
        path: "/",
        maxAge: maxAgeSec * 1000,
      });
    },

    clearSessionCookie(res: Response, isSecureReq: boolean): void {
      const sameSite = isProduction || hasCrossSiteOrigins ? "None" : "Lax";
      const secure = sameSite === "None" || isProduction || isSecureReq;
      res.clearCookie(SESSION_COOKIE_NAME, {
        httpOnly: true,
        sameSite: sameSite === "None" ? "none" : "lax",
        secure,
        path: "/",
      });
    },
  };
}

export const DEFAULT_SESSION_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_SESSION_CLEANUP_BATCH_LIMIT = 500;

export interface SessionCleanupSchedulerHandle {
  runOnce(): Promise<number>;
  stop(): void;
}

/**
 * Periodically prunes expired/old-revoked sessions in bounded batches without
 * running cleanup on every HTTP request or overlapping slow ticks.
 */
export function startSessionCleanupScheduler(options: {
  cleanup: (batchLimit?: number) => Promise<number>;
  intervalMs?: number;
  batchLimit?: number;
  onError?: (err: unknown) => void;
}): SessionCleanupSchedulerHandle {
  const intervalMs = Math.max(1_000, options.intervalMs ?? DEFAULT_SESSION_CLEANUP_INTERVAL_MS);
  const batchLimit = Math.max(1, Math.min(5000, Math.trunc(options.batchLimit ?? DEFAULT_SESSION_CLEANUP_BATCH_LIMIT)));
  let stopped = false;
  let inFlight = false;

  const runOnce = async (): Promise<number> => {
    if (stopped || inFlight) return 0;
    inFlight = true;
    try {
      return await options.cleanup(batchLimit);
    } catch (err) {
      options.onError?.(err);
      return 0;
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  timer.unref?.();

  return {
    runOnce,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
