import type { NextFunction, Request, Response } from "express";
import type { EvaluatorAccountConfig } from "../src/config/env.js";
import type { AuthService } from "../src/services/authService.js";
import type { AuthStore } from "../src/services/sessionStore.js";

export function makeTestEvaluatorConfig(overrides: Partial<EvaluatorAccountConfig> = {}): EvaluatorAccountConfig {
  const username = (overrides.username ?? "evaluator1").toLowerCase();
  return {
    id: overrides.id ?? `eval_${username}`,
    username,
    displayName: overrides.displayName ?? `Test ${username}`,
    password: overrides.password ?? "EvalPassword-Test-1234!",
    role: overrides.role ?? "evaluator",
    dailyLiveLimit: overrides.dailyLiveLimit ?? 50,
    isActive: overrides.isActive ?? true,
  };
}

export async function seedAndLoginTestEvaluator(params: {
  baseUrl: string;
  authStore: AuthStore;
  authService: AuthService;
  account?: Partial<EvaluatorAccountConfig>;
}): Promise<{
  userId: string;
  username: string;
  token: string;
  headers: Record<string, string>;
}> {
  const cfg = makeTestEvaluatorConfig(params.account);
  await params.authService.syncEvaluators([cfg], { disableMissing: false });

  const res = await fetch(`${params.baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: cfg.username,
      password: cfg.password,
    }),
  });
  if (res.status !== 200) {
    throw new Error(`Test evaluator login failed with status ${res.status}`);
  }
  const json = (await res.json()) as {
    token: string;
    user: { id: string; username: string };
  };
  return {
    userId: json.user.id,
    username: json.user.username,
    token: json.token,
    headers: {
      Authorization: `Bearer ${json.token}`,
    },
  };
}

export function getUrlPath(rawUrl: string): string {
  return new URL(rawUrl, "http://127.0.0.1").pathname;
}

export function assertSignedInternalUrl(rawUrl: string, expectedPath: string): void {
  const parsed = new URL(rawUrl, "http://127.0.0.1");
  if (parsed.pathname !== expectedPath) {
    throw new Error(`Expected signed URL pathname "${expectedPath}", got "${parsed.pathname}"`);
  }
  if (!parsed.searchParams.get("sig") || !parsed.searchParams.get("exp") || !parsed.searchParams.get("uid")) {
    throw new Error(`Expected uid/exp/sig params on signed URL "${rawUrl}"`);
  }
}

export const noopMiddleware = (_req: Request, _res: Response, next: NextFunction) => next();
