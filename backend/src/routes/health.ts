import { Router } from "express";
import { hasFalKey } from "../config/env.js";
import {
  defaultFalAgentService,
  logSafeAgentError,
  mapSdkError,
  type FalAgentService,
} from "../services/falAgent.js";

export function createHealthRouter(agentService: FalAgentService = defaultFalAgentService) {
  const router = Router();

  router.get("/", (_req, res) => {
    const falConfigured = hasFalKey();

    res.status(200).json({
      status: "ok",
      service: "creativeflow-backend",
      falConfigured,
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

  return router;
}

export const healthRouter = createHealthRouter();
