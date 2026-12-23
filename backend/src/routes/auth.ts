import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { extractRequestOrigin, getAuthenticatedUser } from "../middleware/auth.js";
import { HttpError } from "../middleware/errorHandler.js";
import { validateBody } from "../middleware/validate.js";
import type { AuthService } from "../services/authService.js";
import type { ConversationStore } from "../services/sessionStore.js";

const loginSchema = z.object({
  username: z.string().trim().min(1, "Username is required.").max(64),
  password: z.string().min(1, "Password is required.").max(256),
});

export function createAuthRouter(params: {
  authService: AuthService;
  store: ConversationStore;
  requireAuth: RequestHandler;
  loginRateLimiter: RequestHandler;
  loginIpRateLimiter?: RequestHandler;
  allowedOrigins?: readonly string[];
}) {
  const {
    authService,
    store,
    requireAuth,
    loginRateLimiter,
    loginIpRateLimiter = (_req, _res, next) => next(),
    allowedOrigins = [],
  } = params;
  const allowedOriginSet = new Set(allowedOrigins);
  const router = Router();

  router.post(
    "/login",
    loginIpRateLimiter,
    loginRateLimiter,
    validateBody(loginSchema),
    async (req, res, next) => {
    try {
      const body = req.body as z.infer<typeof loginSchema>;
      const result = await authService.login(body.username, body.password);

      authService.setSessionCookie(res, result.token, result.expiresAt, req.secure);
      res.setHeader("Cache-Control", "no-store");

      const liveGenerationsToday = await store.countDailyLiveGenerations(result.user.id);

      res.status(200).json({
        token: result.token,
        expiresAt: result.expiresAt,
        user: {
          id: result.user.id,
          username: result.user.username,
          displayName: result.user.displayName,
          role: result.user.role,
          dailyLiveLimit: result.user.dailyLiveLimit,
        },
        usage: {
          liveGenerationsToday,
          dailyLiveLimit: result.user.dailyLiveLimit,
        },
      });
    } catch (err) {
      next(err);
    }
  },
  );

  router.post("/logout", async (req, res, next) => {
    try {
      const extracted = authService.extractTokenFromRequest(req);
      // Enforce Origin/Referer check on cookie-authenticated logout to prevent login/logout CSRF.
      if (extracted?.source === "cookie") {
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
      await authService.logout(extracted?.token);
      authService.clearSessionCookie(res, req.secure);
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ loggedOut: true });
    } catch (err) {
      next(err);
    }
  });

  router.get("/me", requireAuth, async (_req, res, next) => {
    try {
      const user = getAuthenticatedUser(res);
      const liveGenerationsToday = await store.countDailyLiveGenerations(user.id);
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({
        user: {
          id: user.id,
          username: user.username,
          displayName: user.displayName,
          role: user.role,
          dailyLiveLimit: user.dailyLiveLimit,
        },
        expiresAt: (res.locals.sessionExpiresAt as string | undefined) ?? null,
        usage: {
          liveGenerationsToday,
          dailyLiveLimit: user.dailyLiveLimit,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
