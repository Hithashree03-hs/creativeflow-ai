import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { AgentClient } from "@fal-ai/client";
import { createApp } from "../src/app.js";
import {
  normalizeCloudflareAccountId,
  normalizeCloudflareApiToken,
} from "../src/config/env.js";
import { createAuthService } from "../src/services/authService.js";
import {
  CLOUDFLARE_IMAGE_MODEL,
  createCloudflareImageService,
} from "../src/services/cloudflareImage.js";
import { createDemoAgentService } from "../src/services/demoAgent.js";
import {
  createFalAgentService,
  getFalAgentClientForKey,
  sanitizeErrorMessage,
} from "../src/services/falAgent.js";
import { InMemoryAuthStore, InMemoryConversationStore } from "../src/services/sessionStore.js";
import { assertSignedInternalUrl, seedAndLoginTestEvaluator } from "./testHelpers.js";

const VALID_PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const VALID_PNG_BASE64 = Buffer.from(VALID_PNG_BYTES).toString("base64");
const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const VALID_JPEG_BASE64 = Buffer.from(VALID_JPEG_BYTES).toString("base64");

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const chunk of raw.split("\n\n")) {
    const trimmed = chunk.trim();
    if (!trimmed || trimmed.startsWith(":")) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: JSON.parse(dataLines.join("\n")) as Record<string, unknown> });
    }
  }
  return frames;
}

async function withCloudflareServer(
  options: {
    accountId?: string;
    apiToken?: string;
    cfFetch?: typeof fetch;
    timeoutMs?: number;
    agentOverrides?: Partial<AgentClient>;
    missingFalKey?: boolean;
  },
  run: (
    baseUrl: string,
    store: InMemoryConversationStore,
    user: { userId: string; headers: Record<string, string> },
  ) => Promise<void>,
) {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const agentService = options.missingFalKey
    ? createFalAgentService(() => getFalAgentClientForKey(undefined))
    : createFalAgentService(() => (options.agentOverrides ?? {}) as unknown as AgentClient);

  const cloudflareService = createCloudflareImageService({
    accountId: options.accountId,
    apiToken: options.apiToken,
    fetchImpl: options.cfFetch,
    timeoutMs: options.timeoutMs,
  });

  const app = createApp({
    store,
    authStore,
    authService,
    agentService,
    cloudflareService,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
    rateLimitConfig: { generationMax: 100, apiMax: 500 },
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    await run(baseUrl, store, user);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
}

test("Cloudflare env normalization and credential redaction protect secrets", () => {
  assert.equal(normalizeCloudflareAccountId(undefined), undefined);
  assert.equal(normalizeCloudflareAccountId("  "), undefined);
  assert.equal(normalizeCloudflareAccountId("your_cloudflare_account_id_here"), undefined);
  assert.equal(normalizeCloudflareAccountId("<CLOUDFLARE_ACCOUNT_ID>"), undefined);
  assert.equal(normalizeCloudflareAccountId("acct/../../etc/passwd"), undefined);
  assert.equal(normalizeCloudflareAccountId("acct?foo=bar"), undefined);
  assert.equal(normalizeCloudflareAccountId("  023e105f4ecef8ad9ca31a8372d0c353  "), "023e105f4ecef8ad9ca31a8372d0c353");

  assert.equal(normalizeCloudflareApiToken(undefined), undefined);
  assert.equal(normalizeCloudflareApiToken("your_cloudflare_api_token_here"), undefined);
  assert.equal(normalizeCloudflareApiToken("Bearer cf_tok_123456"), "cf_tok_123456");
  assert.equal(normalizeCloudflareApiToken("  cf_tok_123456  "), "cf_tok_123456");

  const redacted = sanitizeErrorMessage(
    "POST https://api.cloudflare.com/client/v4/accounts/acct_secret_99/ai/run/@cf/black-forest-labs/flux-1-schnell failed with Bearer tok_secret_abc123",
  );
  assert.equal(redacted.includes("acct_secret_99"), false);
  assert.equal(redacted.includes("tok_secret_abc123"), false);
  assert.match(redacted, /\/accounts\/\[REDACTED\]\/ai\//);
  assert.match(redacted, /Bearer \[REDACTED\]/);
});

test("GET /api/health and /api/health/cloudflare report status safely without leaking credentials", async () => {
  const seenUrls: string[] = [];
  const seenAuthHeaders: string[] = [];

  await withCloudflareServer(
    {
      accountId: "cf_acct_test_123",
      apiToken: "cf_token_secret_xyz",
      cfFetch: async (input, init) => {
        seenUrls.push(String(input));
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get("Authorization") ?? "");
        return new Response(JSON.stringify({ success: true, result: [{ name: CLOUDFLARE_IMAGE_MODEL }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
    async (baseUrl, _store, user) => {
      const publicHealthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(publicHealthRes.status, 200);
      const publicJson = (await publicHealthRes.json()) as Record<string, unknown>;
      assert.equal(publicJson.status, "ok");
      assert.equal("nodeVersion" in publicJson, false);
      assert.equal("cloudflareAccountId" in publicJson, false);

      const healthRes = await fetch(`${baseUrl}/api/health/status`, { headers: user.headers });
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as Record<string, unknown>;
      assert.equal(healthJson.cloudflareConfigured, true);
      assert.equal(healthJson.cloudflareModel, CLOUDFLARE_IMAGE_MODEL);
      assert.equal("cloudflareAccountId" in healthJson, false);
      assert.equal("cloudflareApiToken" in healthJson, false);
      assert.equal("CLOUDFLARE_ACCOUNT_ID" in healthJson, false);
      assert.equal("CLOUDFLARE_API_TOKEN" in healthJson, false);

      const unauthCf = await fetch(`${baseUrl}/api/health/cloudflare`);
      assert.equal(unauthCf.status, 401);

      const cfHealthRes = await fetch(`${baseUrl}/api/health/cloudflare`, {
        headers: user.headers,
      });
      assert.equal(cfHealthRes.status, 200);
      const cfHealthJson = (await cfHealthRes.json()) as {
        authenticated: boolean;
        service: string;
        model: string;
      };
      assert.equal(cfHealthJson.authenticated, true);
      assert.equal(cfHealthJson.service, "cloudflare-workers-ai");
      assert.equal(cfHealthJson.model, CLOUDFLARE_IMAGE_MODEL);
      assert.equal(
        seenUrls[0],
        "https://api.cloudflare.com/client/v4/accounts/cf_acct_test_123/ai/models/search?search=flux-1-schnell",
      );
      assert.equal(seenAuthHeaders[0], "Bearer cf_token_secret_xyz");
    },
  );
});

test("Cloudflare Workers AI generates image artifacts over SSE with preview, download, and cleanup", async () => {
  const capturedCalls: Array<{
    url: string;
    method: string;
    auth: string | null;
    contentType: string | null;
    body: Record<string, unknown>;
  }> = [];

  await withCloudflareServer(
    {
      accountId: "cf_acct_prod_01",
      apiToken: "cf_secret_token_01",
      cfFetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        capturedCalls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: headers.get("Authorization"),
          contentType: headers.get("Content-Type"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });

        const isSecondCall = capturedCalls.length === 2;
        const imagePayload = isSecondCall
          ? `data:image/png;base64,${VALID_PNG_BASE64}`
          : VALID_JPEG_BASE64;

        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: {
              image: imagePayload,
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    },
    async (baseUrl, store, user) => {
      const convRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "live" }),
      });
      assert.equal(convRes.status, 201);
      const { conversation } = (await convRes.json()) as {
        conversation: { id: string; mode: string; provider: string };
      };
      assert.equal(conversation.mode, "live");
      assert.equal(conversation.provider, "auto");

      // Turn 1: JPEG base64 response
      const msg1 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "A cyberpunk lizard in neon rain" }),
      });
      assert.equal(msg1.status, 200);
      const frames1 = parseSseFrames(await msg1.text());
      assert.equal(frames1[0].event, "conversation");
      assert.ok(frames1.some((f) => f.event === "snapshot"));
      assert.equal(frames1[frames1.length - 1].event, "done");

      const statuses = frames1
        .filter((f) => f.event === "snapshot")
        .map((f) => (f.data.snapshot as { status: string }).status);
      assert.ok(statuses.includes("queued"));
      assert.ok(statuses.includes("in_progress"));
      assert.equal(statuses[statuses.length - 1], "completed");

      const doneSnap1 = frames1[frames1.length - 1].data.snapshot as {
        status: string;
        provider: string;
        isDemo: boolean;
        artifacts: Array<{
          id: string;
          kind: string;
          mediaType: string;
          producedBy: string;
          isDemoSample: boolean;
          files: Array<{ url: string; mimeType: string; downloadUrl?: string }>;
        }>;
      };
      assert.equal(doneSnap1.provider, "cloudflare");
      assert.equal(doneSnap1.isDemo, false);
      assert.equal(doneSnap1.artifacts.length, 1);
      assert.equal(doneSnap1.artifacts[0].mediaType, "image");
      assert.equal(doneSnap1.artifacts[0].producedBy, CLOUDFLARE_IMAGE_MODEL);
      assert.equal(doneSnap1.artifacts[0].isDemoSample, false);
      assert.equal(doneSnap1.artifacts[0].files[0].mimeType, "image/jpeg");
      assertSignedInternalUrl(
        doneSnap1.artifacts[0].files[0].url,
        `/api/media/assets/${conversation.id}/${doneSnap1.artifacts[0].id}/0`,
      );

      // Verify exact REST API URL, headers, and JSON body
      assert.equal(capturedCalls.length, 1);
      assert.equal(
        capturedCalls[0].url,
        "https://api.cloudflare.com/client/v4/accounts/cf_acct_prod_01/ai/run/@cf/black-forest-labs/flux-1-schnell",
      );
      assert.equal(capturedCalls[0].method, "POST");
      assert.equal(capturedCalls[0].auth, "Bearer cf_secret_token_01");
      assert.equal(capturedCalls[0].contentType, "application/json");
      assert.deepEqual(capturedCalls[0].body, {
        prompt: "A cyberpunk lizard in neon rain",
        steps: 4,
      });

      // Signed preview endpoint returns image bytes with safe headers
      const previewRes = await fetch(`${baseUrl}${doneSnap1.artifacts[0].files[0].url}`);
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.headers.get("content-type"), "image/jpeg");
      assert.equal(previewRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(previewRes.headers.get("cross-origin-resource-policy"), "cross-origin");
      assert.deepEqual(new Uint8Array(await previewRes.arrayBuffer()), VALID_JPEG_BYTES);

      // Signed download URL returns attachment with matching bytes and safe filename
      const dlUrl = doneSnap1.artifacts[0].files[0].downloadUrl;
      assert.ok(dlUrl);
      const downloadRes = await fetch(`${baseUrl}${dlUrl}`);
      assert.equal(downloadRes.status, 200);
      assert.equal(downloadRes.headers.get("content-type"), "image/jpeg");
      assert.equal(downloadRes.headers.get("x-content-type-options"), "nosniff");
      assert.match(
        downloadRes.headers.get("content-disposition") ?? "",
        /^attachment; filename="creativeflow-cf_art_[^"]+\.jpg"$/,
      );
      assert.deepEqual(new Uint8Array(await downloadRes.arrayBuffer()), VALID_JPEG_BYTES);

      // Cross-conversation download & preview are blocked
      const otherConv = await store.create(user.userId, { categoryHint: "image", mode: "live" });
      const crossPreview = await fetch(
        `${baseUrl}/api/media/assets/${otherConv.id}/${doneSnap1.artifacts[0].id}/0`,
        { headers: user.headers },
      );
      assert.equal(crossPreview.status, 404);
      const crossDownload = await fetch(
        `${baseUrl}/api/media/download?conversationId=${otherConv.id}&artifactId=${doneSnap1.artifacts[0].id}&fileIndex=0`,
        { headers: user.headers },
      );
      assert.equal(crossDownload.status, 404);

      // Turn 2: PNG data URI payload detected as image/png
      const msg2 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Minimalist studio mug on travertine stone" }),
      });
      assert.equal(msg2.status, 200);
      const frames2 = parseSseFrames(await msg2.text());
      const doneSnap2 = frames2[frames2.length - 1].data.snapshot as typeof doneSnap1;
      assert.equal(doneSnap2.artifacts[0].files[0].mimeType, "image/png");

      const dl2 = await fetch(
        `${baseUrl}/api/media/download?conversationId=${conversation.id}&artifactId=${doneSnap2.artifacts[0].id}&fileIndex=0`,
        { headers: user.headers },
      );
      assert.equal(dl2.status, 200);
      assert.equal(dl2.headers.get("content-type"), "image/png");
      assert.deepEqual(new Uint8Array(await dl2.arrayBuffer()), VALID_PNG_BYTES);

      // Deleting conversation releases stored binary assets
      const delRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
        method: "DELETE",
        headers: user.headers,
      });
      assert.equal(delRes.status, 200);
      const deletedPreview = await fetch(`${baseUrl}${doneSnap1.artifacts[0].files[0].url}`);
      assert.equal(deletedPreview.status, 404);
    },
  );
});

test("Cloudflare validation, timeouts, single-attempt error handling, and no silent demo fallback", async () => {
  // 1. Missing Cloudflare credentials when explicitly selecting cloudflare fails 503 without calling fetch or Demo Mode
  let fetchCalledWhenMissing = false;
  await withCloudflareServer(
    {
      accountId: undefined,
      apiToken: undefined,
      cfFetch: async () => {
        fetchCalledWhenMissing = true;
        throw new Error("Should not call fetch when credentials are missing");
      },
    },
    async (baseUrl, store, user) => {
      const conv = await store.create(user.userId, { categoryHint: "image", mode: "live", provider: "cloudflare" });
      const res = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Generate a mountain" }),
      });
      assert.equal(res.status, 503);
      const json = (await res.json()) as { error: { code: string } };
      assert.equal(json.error.code, "CLOUDFLARE_CONFIG_MISSING");
      assert.equal(fetchCalledWhenMissing, false);
    },
  );

  // 2. Prompt > 2048 chars fails validation before calling Cloudflare API; 429 & 401 never auto-retry
  let fetchAttemptCount = 0;
  await withCloudflareServer(
    {
      accountId: "cf_acct_err_01",
      apiToken: "cf_tok_err_secret_999",
      cfFetch: async () => {
        fetchAttemptCount += 1;
        if (fetchAttemptCount === 1) {
          return new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 401, message: "Invalid token cf_tok_err_secret_999" }],
            }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 429, message: "Daily free neuron limit exceeded" }],
          }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      },
    },
    async (baseUrl, store, user) => {
      const conv = await store.create(user.userId, { categoryHint: "image", mode: "live", provider: "cloudflare" });

      // Over 2048 chars rejected before fetch
      const tooLongRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "a".repeat(2049) }),
      });
      assert.equal(tooLongRes.status, 400);
      const tooLongJson = (await tooLongRes.json()) as { error: { code: string } };
      assert.equal(tooLongJson.error.code, "CLOUDFLARE_PROMPT_TOO_LONG");
      assert.equal(fetchAttemptCount, 0);

      // 401 fails once without retry, does not expose token, and does not fall back to demo
      const authErrRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Cyberpunk street" }),
      });
      assert.equal(authErrRes.status, 200);
      const authFrames = parseSseFrames(await authErrRes.text());
      const authDone = authFrames[authFrames.length - 1].data.snapshot as {
        status: string;
        isDemo: boolean;
        artifacts: unknown[];
        error: { code: string; message: string };
      };
      assert.equal(fetchAttemptCount, 1);
      assert.equal(authDone.status, "failed");
      assert.equal(authDone.isDemo, false);
      assert.equal(authDone.artifacts.length, 0);
      assert.equal(authDone.error.code, "CLOUDFLARE_AUTH_INVALID");
      assert.equal(authDone.error.message.includes("cf_tok_err_secret_999"), false);

      // 429 rate/quota limit fails once without auto-retry
      const rateLimitRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Sunset lake" }),
      });
      assert.equal(rateLimitRes.status, 200);
      const rlFrames = parseSseFrames(await rateLimitRes.text());
      const rlDone = rlFrames[rlFrames.length - 1].data.snapshot as typeof authDone;
      assert.equal(fetchAttemptCount, 2);
      assert.equal(rlDone.status, "failed");
      assert.equal(rlDone.isDemo, false);
      assert.equal(rlDone.error.code, "CLOUDFLARE_RATE_LIMITED");
    },
  );

  // 3. Timeout aborts stalled Cloudflare fetch after timeoutMs with zero retries
  let timeoutFetchCalls = 0;
  await withCloudflareServer(
    {
      accountId: "cf_acct_timeout",
      apiToken: "cf_tok_timeout",
      timeoutMs: 1000,
      cfFetch: async (_input, init) => {
        timeoutFetchCalls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
    },
    async (baseUrl, store, user) => {
      const conv = await store.create(user.userId, { categoryHint: "image", mode: "live", provider: "cloudflare" });
      const res = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Slow generation" }),
      });
      assert.equal(res.status, 200);
      const frames = parseSseFrames(await res.text());
      const done = frames[frames.length - 1].data.snapshot as {
        status: string;
        error: { code: string };
      };
      assert.equal(timeoutFetchCalls, 1);
      assert.equal(done.status, "failed");
      assert.equal(done.error.code, "CLOUDFLARE_TIMEOUT");
    },
  );

  // 4. Unrecognized/corrupted base64 image payload fails safely
  await withCloudflareServer(
    {
      accountId: "cf_acct_bad_img",
      apiToken: "cf_tok_bad_img",
      cfFetch: async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: { image: Buffer.from("not-an-image").toString("base64") },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    },
    async (baseUrl, store, user) => {
      const conv = await store.create(user.userId, { categoryHint: "image", mode: "live", provider: "cloudflare" });
      const res = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Broken output" }),
      });
      const frames = parseSseFrames(await res.text());
      const done = frames[frames.length - 1].data.snapshot as {
        status: string;
        error: { code: string };
      };
      assert.equal(done.status, "failed");
      assert.equal(done.error.code, "CLOUDFLARE_INVALID_IMAGE_PAYLOAD");
    },
  );
});

test("Video generation never routes to Cloudflare, fal Agent SDK stays intact, and Demo Mode stays explicitly selectable", async () => {
  let cloudflareCalls = 0;
  let falConversationCalls = 0;

  await withCloudflareServer(
    {
      accountId: "cf_acct_routing",
      apiToken: "cf_tok_routing",
      missingFalKey: true,
      cfFetch: async () => {
        cloudflareCalls += 1;
        return new Response(
          JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    },
    async (baseUrl, store, user) => {
      // Video category request with Cloudflare configured still routes to fal and fails with 503 FAL_KEY_MISSING (not Cloudflare, not Demo)
      const videoConv = await store.create(user.userId, { categoryHint: "video", mode: "live" });
      const videoRes = await fetch(`${baseUrl}/api/conversations/${videoConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Coastal cliffs at golden hour" }),
      });
      assert.equal(videoRes.status, 503);
      const videoErr = (await videoRes.json()) as { error: { code: string } };
      assert.equal(videoErr.error.code, "FAL_KEY_MISSING");
      assert.equal(cloudflareCalls, 0);

      // General conversation with explicit video prompt routes to fal, never Cloudflare
      const generalConv = await store.create(user.userId, { categoryHint: "general", mode: "live" });
      const promptVideoRes = await fetch(`${baseUrl}/api/conversations/${generalConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Generate a 5-second coastal drone video" }),
      });
      assert.equal(promptVideoRes.status, 503);
      assert.equal(cloudflareCalls, 0);

      // Explicit Demo Mode remains selectable and works independently
      const demoRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "demo" }),
      });
      assert.equal(demoRes.status, 201);
      const { conversation: demoConv } = (await demoRes.json()) as {
        conversation: { id: string; mode: string };
      };
      const demoMsg = await fetch(`${baseUrl}/api/conversations/${demoConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Make a ceramic mug", askWhenAmbiguous: false }),
      });
      assert.equal(demoMsg.status, 200);
      const demoFrames = parseSseFrames(await demoMsg.text());
      assert.equal(demoFrames[demoFrames.length - 1].event, "done");
      assert.equal(cloudflareCalls, 0);
    },
  );

  // Explicit provider="fal" routes to fal Agent SDK even when Cloudflare is configured
  await withCloudflareServer(
    {
      accountId: "cf_acct_routing_2",
      apiToken: "cf_tok_routing_2",
      cfFetch: async () => {
        cloudflareCalls += 1;
        return new Response(
          JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      agentOverrides: {
        conversations: {
          create: async () => {
            falConversationCalls += 1;
            return { id: "fal_conv_explicit", title: null, active_response_ids: [] };
          },
        } as unknown as AgentClient["conversations"],
        responses: {
          create: async () => ({
            id: "fal_resp_explicit",
            status: "completed",
            output: [],
            error: null,
            usage: null,
            fal: {
              conversation_id: "fal_conv_explicit",
              phase: "finished",
              sequence_number: 1,
              pending_input_ids: [],
              final_artifact_ids: [],
            },
            output_text: "Generated via fal Agent SDK",
            artifacts: [],
            final_artifacts: [],
            pending_inputs: [],
          }),
        } as unknown as AgentClient["responses"],
      },
    },
    async (baseUrl, store, user) => {
      const falConv = await store.create(user.userId, { categoryHint: "image", mode: "live", provider: "fal" });
      const res = await fetch(`${baseUrl}/api/conversations/${falConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Editorial watch photo" }),
      });
      assert.equal(res.status, 200);
      const frames = parseSseFrames(await res.text());
      const done = frames[frames.length - 1].data.snapshot as { outputText: string };
      assert.equal(done.outputText, "Generated via fal Agent SDK");
      assert.equal(falConversationCalls, 1);
      assert.equal(cloudflareCalls, 0);

      // Switching back to provider="auto" on a "fal" conversation routes to Cloudflare
      const autoRes = await fetch(`${baseUrl}/api/conversations/${falConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Studio watch photo", provider: "auto" }),
      });
      assert.equal(autoRes.status, 200);
      const autoFrames = parseSseFrames(await autoRes.text());
      const autoDone = autoFrames[autoFrames.length - 1].data.snapshot as {
        provider: string;
        artifacts: Array<{ id: string }>;
      };
      assert.equal(autoDone.provider, "cloudflare");
      assert.equal(cloudflareCalls, 1);

      // Expired/evicted Cloudflare cf_art_ artifact fails cleanly with 410 ARTIFACT_EXPIRED
      const expiredCfArtifactId = "cf_art_evicted_999";
      await store.upsertArtifact(falConv.id, user.userId, {
        id: expiredCfArtifactId,
        kind: "media",
        mediaType: "image",
        producedBy: CLOUDFLARE_IMAGE_MODEL,
        isDemoSample: false,
        files: [
          {
            role: "primary",
            url: `/api/media/assets/${falConv.id}/${expiredCfArtifactId}/0`,
            mimeType: "image/png",
            urlExpiresAt: null,
          },
        ],
      });
      const expiredEditRes = await fetch(`${baseUrl}/api/conversations/${falConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Edit evicted Cloudflare image",
          attachments: [{ kind: "artifact", id: expiredCfArtifactId, fileIndex: 0 }],
        }),
      });
      assert.equal(expiredEditRes.status, 410);
      const expiredEditJson = (await expiredEditRes.json()) as { error: { code: string } };
      assert.equal(expiredEditJson.error.code, "ARTIFACT_EXPIRED");
    },
  );
});

test("Demo Mode enforces server-side isolation: zero provider calls, mode mismatch rejection, local samples, and live error fidelity", async () => {
  let cloudflareCalls = 0;
  let falConversationCalls = 0;
  let falResponseCalls = 0;
  let shouldFailCloudflare = false;

  await withCloudflareServer(
    {
      accountId: "cf_acct_demo_iso",
      apiToken: "cf_tok_demo_iso",
      cfFetch: async () => {
        cloudflareCalls += 1;
        if (shouldFailCloudflare) {
          return new Response(
            JSON.stringify({ success: false, errors: [{ message: "Internal Cloudflare failure" }] }),
            { status: 500, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ success: true, result: { image: VALID_PNG_BASE64 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      agentOverrides: {
        conversations: {
          create: async () => {
            falConversationCalls += 1;
            return { id: "fal_conv_should_not_run", title: null, active_response_ids: [] };
          },
        } as unknown as AgentClient["conversations"],
        responses: {
          create: async () => {
            falResponseCalls += 1;
            throw new Error("fal should never be called in Demo Mode");
          },
        } as unknown as AgentClient["responses"],
      },
    },
    async (baseUrl, store, user) => {
      // 1. Creating a Demo Mode conversation forces neutral provider and makes zero provider calls
      const demoConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "demo", provider: "cloudflare" }),
      });
      assert.equal(demoConvRes.status, 201);
      const { conversation: demoConv } = (await demoConvRes.json()) as {
        conversation: { id: string; mode: string; provider: string };
      };
      assert.equal(demoConv.mode, "demo");
      assert.equal(demoConv.provider, "auto");
      assert.equal(cloudflareCalls, 0);
      assert.equal(falConversationCalls, 0);
      assert.equal(falResponseCalls, 0);

      // 2. Demo Mode message completes simulated approval -> local sample tagged isDemo=true, provider="demo"
      const demoMsgRes = await fetch(`${baseUrl}/api/conversations/${demoConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Studio ceramic mug on travertine",
          mode: "demo",
          askWhenAmbiguous: false,
        }),
      });
      assert.equal(demoMsgRes.status, 200);
      const demoInitialFrames = parseSseFrames(await demoMsgRes.text());
      const demoPlanSnap = demoInitialFrames[demoInitialFrames.length - 1].data.snapshot as {
        responseId: string;
        status: string;
        isDemo: boolean;
        provider: string;
        pendingInputs: Array<{ id: string; kind: string; status: string }>;
      };
      assert.equal(demoPlanSnap.isDemo, true);
      assert.equal(demoPlanSnap.provider, "demo");
      let demoDone: {
        status: string;
        isDemo: boolean;
        provider: string;
        outputText: string;
        artifacts: Array<{ isDemoSample: boolean; files: Array<{ url: string }> }>;
      };
      if (demoPlanSnap.status === "incomplete" && demoPlanSnap.pendingInputs[0]) {
        const approveRes = await fetch(
          `${baseUrl}/api/responses/${demoPlanSnap.responseId}/answer`,
          {
            method: "POST",
            headers: { ...user.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              inputRequestId: demoPlanSnap.pendingInputs[0].id,
              answer: { kind: "approval", decision: "approve" },
            }),
          },
        );
        assert.equal(approveRes.status, 200);
        const approvedFrames = parseSseFrames(await approveRes.text());
        demoDone = approvedFrames[approvedFrames.length - 1].data.snapshot as typeof demoDone;
      } else {
        demoDone = demoPlanSnap as unknown as typeof demoDone;
      }
      assert.equal(demoDone.status, "completed");
      assert.equal(demoDone.isDemo, true);
      assert.equal(demoDone.provider, "demo");
      assert.equal(demoDone.artifacts[0].isDemoSample, true);
      assert.match(demoDone.artifacts[0].files[0].url, /^\/api\/demo\/assets\//);
      assert.match(demoDone.outputText, /not generated via fal\.ai or Cloudflare Workers AI/i);
      assert.equal(cloudflareCalls, 0);
      assert.equal(falConversationCalls, 0);
      assert.equal(falResponseCalls, 0);

      // 3. Explicit provider/falModel overrides are rejected in Demo Mode
      for (const override of [
        { provider: "cloudflare" },
        { provider: "fal" },
        { falModel: "fal-ai/flux/schnell" },
      ]) {
        const res = await fetch(`${baseUrl}/api/conversations/${demoConv.id}/messages`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Override attempt", mode: "demo", ...override }),
        });
        assert.equal(res.status, 400);
        const json = (await res.json()) as { error: { code: string } };
        assert.equal(json.error.code, "DEMO_PROVIDER_NOT_ALLOWED");
      }

      // 4. Mode mismatch rejected on both demo and live conversations with zero provider calls
      const mismatchOnDemo = await fetch(`${baseUrl}/api/conversations/${demoConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Live request on demo conv", mode: "live" }),
      });
      assert.equal(mismatchOnDemo.status, 409);
      assert.equal(((await mismatchOnDemo.json()) as { error: { code: string } }).error.code, "MODE_MISMATCH");

      const liveConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "live", provider: "cloudflare" }),
      });
      assert.equal(liveConvRes.status, 201);
      const { conversation: liveConv } = (await liveConvRes.json()) as {
        conversation: { id: string; mode: string; provider: string };
      };
      assert.equal(liveConv.mode, "live");
      assert.equal(liveConv.provider, "cloudflare");

      const mismatchOnLive = await fetch(`${baseUrl}/api/conversations/${liveConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Demo UI calling live conv", mode: "demo" }),
      });
      assert.equal(mismatchOnLive.status, 409);
      assert.equal(((await mismatchOnLive.json()) as { error: { code: string } }).error.code, "MODE_MISMATCH");
      assert.equal(cloudflareCalls, 0);
      assert.equal(falConversationCalls, 0);
      assert.equal(falResponseCalls, 0);

      // 5. Attaching a live cf_art_* artifact inside Demo Mode is rejected
      await store.upsertArtifact(demoConv.id, user.userId, {
        id: "cf_art_cross_mode",
        kind: "media",
        mediaType: "image",
        producedBy: CLOUDFLARE_IMAGE_MODEL,
        isDemoSample: false,
        files: [
          {
            role: "primary",
            url: `/api/media/assets/${demoConv.id}/cf_art_cross_mode/0`,
            mimeType: "image/png",
            urlExpiresAt: null,
          },
        ],
      });
      const badAttachRes = await fetch(`${baseUrl}/api/conversations/${demoConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Try attaching live asset in demo",
          mode: "demo",
          attachments: [{ kind: "artifact", id: "cf_art_cross_mode", fileIndex: 0 }],
        }),
      });
      assert.equal(badAttachRes.status, 400);
      assert.equal(
        ((await badAttachRes.json()) as { error: { code: string } }).error.code,
        "INVALID_ATTACHMENT",
      );
      assert.equal(cloudflareCalls, 0);

      // 6. Live Mode still routes to Cloudflare and labels result as live (isDemo=false, provider="cloudflare")
      const liveOkRes = await fetch(`${baseUrl}/api/conversations/${liveConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Neon lighthouse", mode: "live", provider: "cloudflare" }),
      });
      assert.equal(liveOkRes.status, 200);
      const liveOkFrames = parseSseFrames(await liveOkRes.text());
      const liveOkDone = liveOkFrames[liveOkFrames.length - 1].data.snapshot as {
        status: string;
        isDemo: boolean;
        provider: string;
        outputText: string;
        artifacts: Array<{ isDemoSample: boolean }>;
      };
      assert.equal(liveOkDone.status, "completed");
      assert.equal(liveOkDone.isDemo, false);
      assert.equal(liveOkDone.provider, "cloudflare");
      assert.equal(liveOkDone.artifacts[0].isDemoSample, false);
      assert.match(liveOkDone.outputText, /Generated image using Cloudflare Workers AI/);
      assert.equal(cloudflareCalls, 1);
      assert.equal(falConversationCalls, 0);
      assert.equal(falResponseCalls, 0);

      // 7. Live provider failure stays failed with isDemo=false (never mislabelled as demo)
      shouldFailCloudflare = true;
      const liveFailRes = await fetch(`${baseUrl}/api/conversations/${liveConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Failing live request", mode: "live", provider: "cloudflare" }),
      });
      assert.equal(liveFailRes.status, 200);
      const liveFailFrames = parseSseFrames(await liveFailRes.text());
      const liveFailDone = liveFailFrames[liveFailFrames.length - 1].data.snapshot as {
        status: string;
        isDemo: boolean;
        provider: string;
        artifacts: unknown[];
      };
      assert.equal(liveFailDone.status, "failed");
      assert.equal(liveFailDone.isDemo, false);
      assert.equal(liveFailDone.provider, "cloudflare");
      assert.equal(liveFailDone.artifacts.length, 0);
      assert.equal(cloudflareCalls, 2);
      assert.equal(falConversationCalls, 0);
      assert.equal(falResponseCalls, 0);
    },
  );
});
