import { Router } from "express";
import { hasFalKey } from "../config/env.js";
import { getPublicFalModelCatalog } from "../config/falModels.js";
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

export function createHealthRouter(
  agentService: FalAgentService = defaultFalAgentService,
  cloudflareService: CloudflareImageService | null = defaultCloudflareImageService,
) {
  const router = Router();

  router.get("/", (_req, res) => {
    const falConfigured = hasFalKey();
    const cloudflareConfigured = Boolean(cloudflareService && cloudflareService.isConfigured());
    const falModels = getPublicFalModelCatalog();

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
      nodeVersion: process.version,
      timestamp: new Date().toISOString(),
    });
  });

  // Safe, non-billable Agent SDK authentication verification (does not generate media).
  router.get("/agent", async (_req, res) => {
    try {
      await agentService.verifyAuth();
      res.status(200).json({
        authenticated: true,
        service: "fal-agent-sdk",
      });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError("GET /api/health/agent", mapped);
      res.status(mapped.statusCode).json({
        authenticated: false,
        error: {
          code: mapped.code,
          message: mapped.message,
        },
      });
    }
  });

  // Safe, read-only Cloudflare Workers AI token/account verification (consumes zero neurons).
  router.get("/cloudflare", async (_req, res) => {
    if (!cloudflareService) {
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

    try {
      await cloudflareService.verifyAuth();
      res.status(200).json({
        authenticated: true,
        service: "cloudflare-workers-ai",
        model: CLOUDFLARE_IMAGE_MODEL,
      });
    } catch (err) {
      const mapped = mapSdkError(err);
      logSafeAgentError("GET /api/health/cloudflare", mapped);
      res.status(mapped.statusCode).json({
        authenticated: false,
        service: "cloudflare-workers-ai",
        error: {
          code: mapped.code,
          message: mapped.message,
        },
      });
    }
  });

  return router;
}

export const healthRouter = createHealthRouter();
