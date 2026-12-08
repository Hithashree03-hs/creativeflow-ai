import cors from "cors";
import express from "express";
import { env } from "./config/env.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { createConversationsRouter } from "./routes/conversations.js";
import { createHealthRouter } from "./routes/health.js";
import { createDemoAssetsRouter, createMediaRouter } from "./routes/media.js";
import { createResponsesRouter } from "./routes/responses.js";
import { defaultDemoAgentService, type DemoAgentService } from "./services/demoAgent.js";
import { defaultFalAgentService, type FalAgentService } from "./services/falAgent.js";
import { defaultConversationStore, type ConversationStore } from "./services/sessionStore.js";

export interface AppDependencies {
  store?: ConversationStore;
  agentService?: FalAgentService;
  demoAgentService?: DemoAgentService;
  fetchImpl?: typeof fetch;
}

export function createApp(deps: AppDependencies = {}) {
  const store = deps.store ?? defaultConversationStore;
  const agentService = deps.agentService ?? defaultFalAgentService;
  const demoAgentService = deps.demoAgentService ?? defaultDemoAgentService;
  const fetchImpl = deps.fetchImpl ?? fetch;

  const app = express();

  app.use(
    cors({
      origin: env.frontendOrigins,
      credentials: false,
    }),
  );
  app.use(express.json({ limit: "1mb" }));

  app.use("/api/health", createHealthRouter(agentService));
  app.use("/api/conversations", createConversationsRouter(store, agentService, demoAgentService));
  app.use("/api/responses", createResponsesRouter(store, agentService, demoAgentService));
  app.use("/api/media", createMediaRouter(store, agentService, fetchImpl, demoAgentService));
  app.use("/api/demo", createDemoAssetsRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
