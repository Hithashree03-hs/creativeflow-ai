import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AuthService } from "../services/authService.js";
import type { EvaluatorUser } from "../types/agent.js";
import { HttpError } from "./errorHandler.js";

const UNSAFE_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function extractRequestOrigin(req: Request): string | undefined {
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin === "string" && rawOrigin.trim()) {
    try {
      return new URL(rawOrigin.trim()).origin;
    } catch {
      return undefined;
    }
  }
  const rawReferer = req.headers.referer;
  if (typeof rawReferer === "string" && rawReferer.trim()) {
    try {
      return new URL(rawReferer.trim()).origin;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function getAuthenticatedUser(res: Response): EvaluatorUser {
  const user = res.locals.user as EvaluatorUser | undefined;
  if (!user) {
    throw new HttpError(401, "UNAUTHENTICATED", "Authentication required. Please log in.");
  }
  return user;
}

export function createRequireAuth(
  authService: AuthService,
  allowedOrigins: readonly string[],
): RequestHandler {
  const allowedOriginSet = new Set(allowedOrigins);

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const extracted = authService.extractTokenFromRequest(req);
      if (!extracted) {
        next(
          new HttpError(
            401,
            "UNAUTHENTICATED",
            "Authentication required. Please log in with your evaluator account.",
          ),
        );
        return;
      }

      // If authenticating implicitly via cookie on a state-changing request, verify Origin/Referer.
      if (extracted.source === "cookie" && UNSAFE_HTTP_METHODS.has(req.method.toUpperCase())) {
        const origin = extractRequestOrigin(req);
        if (!origin || !allowedOriginSet.has(origin)) {
          next(
            new HttpError(
              403,
              "CSRF_ORIGIN_MISMATCH",
              "Cross-site cookie mutation rejected.",
            ),
          );
          return;
        }
      }

      const verified = await authService.verifySessionToken(extracted.token);
      if (!verified) {
        if (extracted.source === "cookie") {
          authService.clearSessionCookie(res, req.secure);
        }
        next(
          new HttpError(
            401,
            "SESSION_EXPIRED",
            "Your session has expired or is invalid. Please log in again.",
          ),
        );
        return;
      }

      res.locals.user = verified.user;
      res.locals.sessionToken = extracted.token;
      res.locals.sessionSource = extracted.source;
      res.locals.sessionExpiresAt = verified.expiresAt;
      next();
    } catch (err) {
      next(err);
    }
  };
}
