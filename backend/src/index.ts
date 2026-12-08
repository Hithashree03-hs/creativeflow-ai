import { createApp } from "./app.js";
import { env, hasFalKey } from "./config/env.js";

const app = createApp();
const server = app.listen(env.port, () => {
  console.log(`[backend] CreativeFlow API listening on http://localhost:${env.port}`);
  if (!hasFalKey()) {
    console.warn(
      "[backend] Warning: FAL_KEY is not configured. Copy backend/.env.example to backend/.env and add an AGENT-preset fal API key before running generations.",
    );
  }
});

server.requestTimeout = env.requestTimeoutMs;
server.headersTimeout = Math.max(65000, env.requestTimeoutMs + 5000);

function shutdown(signal: string) {
  console.log(`[backend] Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
