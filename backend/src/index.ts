import { createApp } from "./app.js";
import { env, hasCloudflareConfig, hasFalKey } from "./config/env.js";

const app = createApp();
const server = app.listen(env.port, () => {
  console.log(`[backend] CreativeFlow API listening on http://localhost:${env.port}`);
  if (!hasFalKey() && !hasCloudflareConfig()) {
    console.warn(
      "[backend] Warning: Neither FAL_KEY nor Cloudflare Workers AI credentials (CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN) are configured. Copy backend/.env.example to backend/.env before running live generations.",
    );
  } else if (!hasFalKey() && hasCloudflareConfig()) {
    console.log(
      "[backend] Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell) configured for image generation. FAL_KEY is not set (video generation requires FAL_KEY).",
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
