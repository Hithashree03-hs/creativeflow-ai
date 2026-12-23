import { Router, type RequestHandler } from "express";
import { env, hasFalKey } from "../config/env.js";
import { getPublicFalModelCatalog } from "../config/falModels.js";
import { MAX_IMAGE_UPLOAD_BYTES } from "./media.js";
import {
  CLOUDFLARE_IMAGE_MODEL,
  defaultCloudflareImageService,
  type CloudflareImageService,
} from "../services/cloudflareImage.js";
import {
  defaultFalAgentService,
  logSafeAgentError,
  mapSdkError,
  type FalAgentService,
} from "../services/falAgent.js";

const PROBE_CACHE_TTL_MS = 30_000;
const DEFAULT_FORCE_REFRESH_COOLDOWN_MS = 5_000;

interface CachedProbeResult {
  checkedAt: number;
  statusCode: number;
  body: Record<string, unknown>;
}

export function createHealthRouter(
  agentService: FalAgentService = defaultFalAgentService,
  cloudflareService: CloudflareImageService | null = defaultCloudflareImageService,
  requireAuth: RequestHandler = (_req, _res, next) => next(),
  options: { maxVideoUploadBytes?: number; forceRefreshCooldownMs?: number } = {},
) {
  const maxVideoUploadBytes = Math.max(0, options.maxVideoUploadBytes ?? env.maxVideoUploadBytes);
  const forceRefreshCooldownMs = Math.max(
    0,
    options.forceRefreshCooldownMs ?? DEFAULT_FORCE_REFRESH_COOLDOWN_MS,
  );
  const router = Router();
  let falProbeCache: CachedProbeResult | null = null;
  let cfProbeCache: CachedProbeResult | null = null;
  let falProbeInFlight: Promise<CachedProbeResult> | null = null;
  let cfProbeInFlight: Promise<CachedProbeResult> | null = null;

  function canServeCachedProbe(cache: CachedProbeResult | null, forceRefresh: boolean): boolean {
    if (!cache) return false;
    const ageMs = Date.now() - cache.checkedAt;
    if (!forceRefresh) {
      return ageMs < PROBE_CACHE_TTL_MS;
    }
    return ageMs < forceRefreshCooldownMs;
  }

  // Minimal public liveness probe for Render load balancer / uptime checks.
  router.get("/", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      status: "ok",
      service: "creativeflow-backend",
      authRequired: true,
    });
  });

  // Protected studio diagnostics (never exposed without an active evaluator session).
  router.get("/status", requireAuth, (_req, res) => {
    const falConfigured = hasFalKey();
    const cloudflareConfigured = Boolean(cloudflareService && cloudflareService.isConfigured());
    const falModels = getPublicFalModelCatalog();

    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      status: "ok",
      service: "creativeflow-backend",
      falConfigured,
      falModels: {
        ...falModels,
        videoSupported: agentService.isVideoSupported ? agentService.isVideoSupported() : false,
      },
      cloudflareConfigured,
      cloudflareModel: CLOUDFLARE_IMAGE_MODEL,
      demoAvailable: true,
      uploadLimits: {
        maxImageBytes: MAX_IMAGE_UPLOAD_BYTES,
        maxVideoBytes: maxVideoUploadBytes,
      },
      timestamp: new Date().toISOString(),
    });
  });

  // Protected non-billable Agent SDK authentication verification (cached 30s; ?refresh=true cooldown 5s).
  router.get("/agent", requireAuth, async (req, res) => {
    const forceRefresh = req.query.refresh === "true";
    if (canServeCachedProbe(falProbeCache, forceRefresh)) {
      res.setHeader("Cache-Control", "no-store");
      res.status(falProbeCache!.statusCode).json(falProbeCache!.body);
      return;
    }

    if (!falProbeInFlight) {
      const requestId = res.locals.requestId as string | undefined;
      falProbeInFlight = (async (): Promise<CachedProbeResult> => {
        try {
          await agentService.verifyAuth();
          const result: CachedProbeResult = {
            checkedAt: Date.now(),
            statusCode: 200,
            body: {
              authenticated: true,
              service: "fal-agent-sdk",
            },
          };
          falProbeCache = result;
          return result;
        } catch (err) {
          const mapped = mapSdkError(err);
          logSafeAgentError("GET /api/health/agent", mapped, requestId);
          const result: CachedProbeResult = {
            checkedAt: Date.now(),
            statusCode: mapped.statusCode,
            body: {
              authenticated: false,
              error: {
                code: mapped.code,
                message: mapped.message,
              },
            },
          };
          falProbeCache = result;
          return result;
        } finally {
          falProbeInFlight = null;
        }
      })();
    }

    const result = await falProbeInFlight;
    res.setHeader("Cache-Control", "no-store");
    res.status(result.statusCode).json(result.body);
  });

  // Protected read-only Cloudflare Workers AI token check (consumes zero neurons; cached 30s; ?refresh=true cooldown 5s).
  router.get("/cloudflare", requireAuth, async (req, res) => {
    if (!cloudflareService) {
      res.setHeader("Cache-Control", "no-store");
      res.status(503).json({
        authenticated: false,
        service: "cloudflare-workers-ai",
        error: {
          code: "CLOUDFLARE_CONFIG_MISSING",
          message:
            "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are not configured on the backend.",
        },
      });
      return;
    }

    const forceRefresh = req.query.refresh === "true";
    if (canServeCachedProbe(cfProbeCache, forceRefresh)) {
      res.setHeader("Cache-Control", "no-store");
      res.status(cfProbeCache!.statusCode).json(cfProbeCache!.body);
      return;
    }

    if (!cfProbeInFlight) {
      const requestId = res.locals.requestId as string | undefined;
      cfProbeInFlight = (async (): Promise<CachedProbeResult> => {
        try {
          await cloudflareService.verifyAuth();
          const result: CachedProbeResult = {
            checkedAt: Date.now(),
            statusCode: 200,
            body: {
              authenticated: true,
              service: "cloudflare-workers-ai",
              model: CLOUDFLARE_IMAGE_MODEL,
            },
          };
          cfProbeCache = result;
          return result;
        } catch (err) {
          const mapped = mapSdkError(err);
          logSafeAgentError("GET /api/health/cloudflare", mapped, requestId);
          const result: CachedProbeResult = {
            checkedAt: Date.now(),
            statusCode: mapped.statusCode,
            body: {
              authenticated: false,
              service: "cloudflare-workers-ai",
              error: {
                code: mapped.code,
                message: mapped.message,
              },
            },
          };
          cfProbeCache = result;
          return result;
        } finally {
          cfProbeInFlight = null;
        }
      })();
    }

    const result = await cfProbeInFlight;
    res.setHeader("Cache-Control", "no-store");
    res.status(result.statusCode).json(result.body);
  });

  return router;
}

export const healthRouter = createHealthRouter();
