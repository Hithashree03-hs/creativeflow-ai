import type { Request, RequestHandler, Response } from "express";
import { rateLimit, MemoryStore, ipKeyGenerator } from "express-rate-limit";
import type { EvaluatorUser } from "../types/agent.js";

export interface RateLimitConfig {
  loginMax?: number;
  loginIpMax?: number;
  authIpMax?: number;
  healthPublicMax?: number;
  mediaAccessMax?: number;
  apiMax?: number;
  generationMax?: number;
  uploadMax?: number;
  unauthenticatedIpMax?: number;
  windowMs?: {
    login?: number;
    loginIp?: number;
    authIp?: number;
    healthPublic?: number;
    mediaAccess?: number;
    api?: number;
    generation?: number;
    upload?: number;
    unauthenticatedIp?: number;
  };
}

export interface AppRateLimiters {
  loginLimiter: RequestHandler;
  loginIpLimiter: RequestHandler;
  authIpLimiter: RequestHandler;
  healthPublicLimiter: RequestHandler;
  mediaAccessLimiter: RequestHandler;
  apiLimiter: RequestHandler;
  generationLimiter: RequestHandler;
  uploadLimiter: RequestHandler;
  unauthenticatedIpLimiter: RequestHandler;
  dispose(): void;
}

function getRequestIpKey(req: Request): string {
  return ipKeyGenerator(req.ip || req.socket?.remoteAddress || "127.0.0.1");
}

function getAuthenticatedOrIpKey(req: Request, res: Response): string {
  const user = res.locals.user as EvaluatorUser | undefined;
  if (user?.id) {
    return `user:${user.id}`;
  }
  const verifiedMediaUserId = res.locals.rateLimitUserId as string | undefined;
  if (verifiedMediaUserId) {
    return `user:${verifiedMediaUserId}`;
  }
  return `ip:${getRequestIpKey(req)}`;
}

function buildRateLimitHandler(code: string, defaultMessage: string) {
  return (_req: Request, res: Response): void => {
    const requestId = (res.locals.requestId as string | undefined) ?? undefined;
    res.status(429).json({
      error: {
        code,
        message: defaultMessage,
        ...(requestId ? { requestId } : {}),
      },
    });
  };
}

/**
 * Creates Express rate limiters backed by process-local `MemoryStore` instances.
 *
 * Deployment limitation (intentionally retained for the single-instance Render deployment):
 * counters live in memory inside a single Node.js process and reset on restart. They do NOT
 * provide shared/cross-instance rate-limit protection if multiple backend replicas are deployed.
 */
export function createRateLimiters(config: RateLimitConfig = {}): AppRateLimiters {
  const stores: MemoryStore[] = [];
  const createStore = () => {
    const store = new MemoryStore();
    stores.push(store);
    return store;
  };

  const validationConfig = {
    trustProxy: true,
    xForwardedForHeader: false,
    forwardedHeader: false,
  };

  const effectiveLoginMax = config.loginMax ?? 10;
  const effectiveLoginIpMax = config.loginIpMax ?? Math.max(effectiveLoginMax * 2, 20);

  const loginIpLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.loginIp ?? config.windowMs?.login ?? 15 * 60 * 1000,
    limit: effectiveLoginIpMax,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req) => `login_ip:${getRequestIpKey(req)}`,
    handler: buildRateLimitHandler(
      "LOGIN_RATE_LIMITED",
      "Too many login attempts from this IP address. Please wait before trying again.",
    ),
  });

  const loginLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.login ?? 15 * 60 * 1000,
    limit: effectiveLoginMax,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req) => {
      const ipKey = getRequestIpKey(req);
      const rawUsername =
        req.body && typeof req.body === "object" && "username" in req.body
          ? String((req.body as { username?: unknown }).username ?? "")
              .trim()
              .toLowerCase()
              .slice(0, 64)
          : "";
      return rawUsername ? `login:${ipKey}:${rawUsername}` : `login:${ipKey}`;
    },
    handler: buildRateLimitHandler(
      "LOGIN_RATE_LIMITED",
      "Too many login attempts for this account. Please wait before trying again.",
    ),
  });

  const authIpLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.authIp ?? 60 * 1000,
    limit: config.authIpMax ?? config.unauthenticatedIpMax ?? 60,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req) => `auth_ip:${getRequestIpKey(req)}`,
    handler: buildRateLimitHandler(
      "RATE_LIMITED",
      "Too many authentication requests from this IP address. Please wait briefly and retry.",
    ),
  });

  const healthPublicLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.healthPublic ?? 60 * 1000,
    limit: config.healthPublicMax ?? config.unauthenticatedIpMax ?? 120,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req) => `health_ip:${getRequestIpKey(req)}`,
    handler: buildRateLimitHandler(
      "RATE_LIMITED",
      "Too many health check requests from this IP address.",
    ),
  });

  const mediaAccessLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.mediaAccess ?? 60 * 1000,
    limit: config.mediaAccessMax ?? 240,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req, res) => `media:${getAuthenticatedOrIpKey(req, res)}`,
    handler: buildRateLimitHandler(
      "RATE_LIMITED",
      "Too many media requests. Please wait briefly and retry.",
    ),
  });

  const apiLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.api ?? 60 * 1000,
    limit: config.apiMax ?? 120,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req, res) => getAuthenticatedOrIpKey(req, res),
    handler: buildRateLimitHandler(
      "RATE_LIMITED",
      "Too many API requests. Please slow down briefly and retry.",
    ),
  });

  const generationLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.generation ?? 10 * 60 * 1000,
    limit: config.generationMax ?? 12,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req, res) => getAuthenticatedOrIpKey(req, res),
    handler: buildRateLimitHandler(
      "GENERATION_RATE_LIMITED",
      "Generation request rate limit exceeded. Please wait before submitting another generation.",
    ),
  });

  const uploadLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.upload ?? 10 * 60 * 1000,
    limit: config.uploadMax ?? 20,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req, res) => getAuthenticatedOrIpKey(req, res),
    handler: buildRateLimitHandler(
      "UPLOAD_RATE_LIMITED",
      "Upload frequency limit exceeded. Please wait before uploading additional files.",
    ),
  });

  const unauthenticatedIpLimiter = rateLimit({
    store: createStore(),
    windowMs: config.windowMs?.unauthenticatedIp ?? 60 * 1000,
    limit: config.unauthenticatedIpMax ?? 60,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: validationConfig,
    keyGenerator: (req) => `public:${getRequestIpKey(req)}`,
    handler: buildRateLimitHandler(
      "RATE_LIMITED",
      "Too many requests from this IP address. Please wait briefly and retry.",
    ),
  });

  return {
    loginLimiter,
    loginIpLimiter,
    authIpLimiter,
    healthPublicLimiter,
    mediaAccessLimiter,
    apiLimiter,
    generationLimiter,
    uploadLimiter,
    unauthenticatedIpLimiter,
    dispose() {
      for (const store of stores) {
        store.shutdown();
      }
    },
  };
}
