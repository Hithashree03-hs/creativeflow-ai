import { randomBytes } from "node:crypto";
import cors from "cors";
import express, { type Express, type RequestHandler } from "express";
import { env } from "./config/env.js";
import { createRequireAuth } from "./middleware/auth.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { createRateLimiters, type RateLimitConfig } from "./middleware/rateLimit.js";
import { createSecurityHeadersMiddleware, requestIdMiddleware } from "./middleware/security.js";
import { createAuthRouter } from "./routes/auth.js";
import { createConversationsRouter } from "./routes/conversations.js";
import { createHealthRouter } from "./routes/health.js";
import {
  createDemoAssetsRouter,
  createMediaRouter,
  type UploadInFlightTracker,
} from "./routes/media.js";
import { createResponsesRouter } from "./routes/responses.js";
import { createAuthService, type AuthService } from "./services/authService.js";
import {
  defaultCloudflareImageService,
  type CloudflareImageService,
} from "./services/cloudflareImage.js";
import { defaultDemoAgentService, type DemoAgentService } from "./services/demoAgent.js";
import { defaultFalAgentService, type FalAgentService } from "./services/falAgent.js";
import { createInFlightLiveTracker } from "./services/liveRunGuard.js";
import {
  InMemoryAuthStore,
  InMemoryConversationStore,
  type AuthStore,
  type ConversationStore,
} from "./services/sessionStore.js";
import { createMediaSigningService, type MediaSigningService } from "./utils/mediaSigning.js";

export interface AppDependencies {
  store?: ConversationStore;
  authStore?: AuthStore;
  authService?: AuthService;
  mediaSigner?: MediaSigningService;
  agentService?: FalAgentService;
  cloudflareService?: CloudflareImageService | null;
  demoAgentService?: DemoAgentService;
  fetchImpl?: typeof fetch;
  allowedOrigins?: readonly string[];
  trustProxy?: false | number;
  isProduction?: boolean;
  authSecret?: string;
  rateLimitConfig?: RateLimitConfig;
  maxConcurrentLiveRunsPerUser?: number;
  maxUserUploadStorageBytes?: number;
  maxVideoUploadBytes?: number;
  maxConcurrentVideoUploads?: number;
  forceRefreshCooldownMs?: number;
  uploadTracker?: UploadInFlightTracker;
  uploadStreamTimeoutMs?: number;
}

function getQueryString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

/**
 * Verifies resource-bound HMAC media URL signatures synchronously in memory (zero DB hit)
 * so `mediaAccessLimiter` keys valid signed media traffic by `user:<id>` while keeping
 * unauthenticated or invalid requests strictly IP-rate-limited.
 */
function createSignedMediaRateLimitKeyMiddleware(
  mediaSigner: MediaSigningService,
  mount: "media" | "demo",
): RequestHandler {
  return (req, res, next) => {
    const uid = getQueryString(req.query.uid);
    const exp = getQueryString(req.query.exp);
    const sig = getQueryString(req.query.sig);
    if (!uid || !exp || !sig) {
      next();
      return;
    }

    let action: "upload" | "asset" | "demo" | "download" | undefined;
    let scope: string | undefined;
    if (mount === "demo") {
      const match = /^\/assets\/([^/?]+)$/.exec(req.path);
      const conversationId = getQueryString(req.query.conversationId);
      if (match && conversationId) {
        try {
          action = "demo";
          scope = `${conversationId}:${decodeURIComponent(match[1])}`;
        } catch {
          scope = undefined;
        }
      }
    } else if (req.path === "/download") {
      const conversationId = getQueryString(req.query.conversationId);
      const artifactId = getQueryString(req.query.artifactId);
      const fileIndex = getQueryString(req.query.fileIndex) ?? "0";
      if (conversationId && artifactId) {
        action = "download";
        scope = `${conversationId}:${artifactId}:${fileIndex}`;
      }
    } else {
      const uploadMatch = /^\/uploads\/([^/?]+)\/([^/?]+)$/.exec(req.path);
      const assetMatch = /^\/assets\/([^/?]+)\/([^/?]+)\/(\d+)$/.exec(req.path);
      try {
        if (uploadMatch) {
          action = "upload";
          scope = `${decodeURIComponent(uploadMatch[1])}:${decodeURIComponent(uploadMatch[2])}`;
        } else if (assetMatch) {
          action = "asset";
          scope = `${decodeURIComponent(assetMatch[1])}:${decodeURIComponent(assetMatch[2])}:${assetMatch[3]}`;
        }
      } catch {
        scope = undefined;
      }
    }

    if (action && scope) {
      const verified = mediaSigner.verifySignedParams({ action, scope, uid, exp, sig });
      if (verified.ok) {
        res.locals.rateLimitUserId = verified.userId;
      }
    }
    next();
  };
}

export function createApp(deps: AppDependencies = {}): Express {
  const isProduction = deps.isProduction ?? env.nodeEnv === "production";
  const trustProxy = deps.trustProxy ?? env.trustProxy;
  const allowedOrigins = deps.allowedOrigins ?? env.frontendOrigins;
  const allowedOriginSet = new Set(allowedOrigins);

  const authStore = deps.authStore ?? new InMemoryAuthStore();
  const store = deps.store ?? new InMemoryConversationStore();

  const hasCrossSiteOrigins = allowedOrigins.some((origin) => {
    try {
      const parsed = new URL(origin);
      return parsed.protocol === "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1";
    } catch {
      return false;
    }
  });

  const authService =
    deps.authService ??
    createAuthService({
      store: authStore,
      sessionTtlHours: env.sessionTtlHours,
      bcryptRounds: env.bcryptRounds,
      isProduction,
      hasCrossSiteOrigins,
    });

  // Never hardcode a static signing secret: require configured AUTH_SECRET in production
  // and generate an ephemeral high-entropy secret in isolated dev/test instances when omitted.
  const effectiveMediaSecret =
    deps.authSecret ?? env.authSecret ?? randomBytes(32).toString("base64url");

  const mediaSigner =
    deps.mediaSigner ??
    createMediaSigningService({
      secret: effectiveMediaSecret,
      ttlSeconds: env.mediaUrlTtlSeconds,
    });

  const agentService = deps.agentService ?? defaultFalAgentService;
  // Keep unit tests that inject a custom mock agentService isolated from ambient .env Cloudflare creds.
  const cloudflareService =
    deps.cloudflareService !== undefined
      ? deps.cloudflareService
      : deps.agentService
        ? null
        : defaultCloudflareImageService;
  const demoAgentService = deps.demoAgentService ?? defaultDemoAgentService;
  const fetchImpl = deps.fetchImpl ?? fetch;

  const maxConcurrentLiveRunsPerUser =
    deps.maxConcurrentLiveRunsPerUser ?? env.maxConcurrentLiveRunsPerUser;
  const inFlightLiveTracker = createInFlightLiveTracker(maxConcurrentLiveRunsPerUser);

  const rateLimiters = createRateLimiters({
    loginMax: env.rateLimitLoginMax,
    loginIpMax: env.rateLimitLoginIpMax,
    authIpMax: env.rateLimitAuthIpMax,
    healthPublicMax: env.rateLimitHealthMax,
    mediaAccessMax: env.rateLimitMediaMax,
    apiMax: env.rateLimitApiMax,
    generationMax: env.rateLimitGenerationMax,
    uploadMax: env.rateLimitUploadMax,
    ...deps.rateLimitConfig,
  });

  const requireAuth = createRequireAuth(authService, allowedOrigins);

  const app = express();

  app.set("trust proxy", trustProxy);
  app.disable("x-powered-by");

  app.use(requestIdMiddleware);
  app.use(createSecurityHeadersMiddleware({ isProduction }));

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) {
          callback(null, true);
          return;
        }
        try {
          const normalized = new URL(origin).origin;
          callback(null, allowedOriginSet.has(normalized));
        } catch {
          callback(null, false);
        }
      },
      credentials: false,
      methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Accept",
        "X-Filename",
        "X-Request-Id",
        "Range",
      ],
      exposedHeaders: ["X-Request-Id", "Content-Disposition", "Content-Range", "Accept-Ranges"],
      maxAge: 600,
      optionsSuccessStatus: 204,
    }),
  );

  app.use(express.json({ limit: "1mb" }));

  app.use(
    "/api/health",
    rateLimiters.healthPublicLimiter,
    createHealthRouter(agentService, cloudflareService, requireAuth, {
      maxVideoUploadBytes: deps.maxVideoUploadBytes,
      forceRefreshCooldownMs: deps.forceRefreshCooldownMs,
    }),
  );
  app.use(
    "/api/auth",
    rateLimiters.authIpLimiter,
    createAuthRouter({
      authService,
      store,
      requireAuth,
      loginRateLimiter: rateLimiters.loginLimiter,
      loginIpRateLimiter: rateLimiters.loginIpLimiter,
      allowedOrigins,
    }),
  );
  app.use(
    "/api/conversations",
    requireAuth,
    rateLimiters.apiLimiter,
    createConversationsRouter({
      store,
      agentService,
      demoAgentService,
      cloudflareService,
      mediaSigner,
      generationLimiter: rateLimiters.generationLimiter,
      maxConcurrentLiveRunsPerUser,
      inFlightLiveTracker,
    }),
  );
  app.use(
    "/api/responses",
    requireAuth,
    rateLimiters.apiLimiter,
    createResponsesRouter({
      store,
      agentService,
      demoAgentService,
      cloudflareService,
      mediaSigner,
      generationLimiter: rateLimiters.generationLimiter,
      maxConcurrentLiveRunsPerUser,
      inFlightLiveTracker,
    }),
  );
  app.use(
    "/api/media",
    createMediaRouter({
      store,
      authService,
      mediaSigner,
      requireAuth,
      uploadLimiter: rateLimiters.uploadLimiter,
      mediaAccessLimiter: rateLimiters.mediaAccessLimiter,
      unauthenticatedIpLimiter: rateLimiters.unauthenticatedIpLimiter,
      signedMediaRateLimitKeyMiddleware: createSignedMediaRateLimitKeyMiddleware(
        mediaSigner,
        "media",
      ),
      agentService,
      fetchImpl,
      demoAgentService,
      cloudflareService,
      maxUserUploadStorageBytes: deps.maxUserUploadStorageBytes,
      maxVideoUploadBytes: deps.maxVideoUploadBytes,
      maxConcurrentVideoUploads: deps.maxConcurrentVideoUploads,
      uploadTracker: deps.uploadTracker,
      uploadStreamTimeoutMs: deps.uploadStreamTimeoutMs,
    }),
  );
  app.use(
    "/api/demo",
    createSignedMediaRateLimitKeyMiddleware(mediaSigner, "demo"),
    rateLimiters.mediaAccessLimiter,
    createDemoAssetsRouter({
      store,
      authService,
      mediaSigner,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  app.locals.dispose = () => {
    rateLimiters.dispose();
  };

  return app;
}
