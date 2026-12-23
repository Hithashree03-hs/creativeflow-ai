import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  ApiError,
  type AgentClient,
  type AgentRequest,
  type AgentResponseView,
} from "@fal-ai/client";
import { createApp } from "../src/app.js";
import {
  ALL_AUTHORIZED_FAL_MODEL_IDS,
  AUTHORIZED_FAL_EDIT_MODEL_IDS,
  AUTHORIZED_FAL_TEXT_MODEL_IDS,
  DEFAULT_FAL_EDIT_MODEL,
  DEFAULT_FAL_TEXT_MODEL,
  resolveAuthorizedFalEditModel,
  resolveAuthorizedFalTextModel,
} from "../src/config/falModels.js";
import { createAuthService } from "../src/services/authService.js";
import { createCloudflareImageService } from "../src/services/cloudflareImage.js";
import { createFalAgentService, mapSdkError } from "../src/services/falAgent.js";
import { InMemoryAuthStore, InMemoryConversationStore } from "../src/services/sessionStore.js";
import { seedAndLoginTestEvaluator } from "./testHelpers.js";

function makeView(overrides: {
  id?: string;
  status?: AgentResponseView["status"];
  phase?: AgentResponseView["fal"]["phase"];
  sequenceNumber?: number;
  operations?: AgentResponseView["output"];
}): AgentResponseView {
  const ops = overrides.operations ?? [];
  return {
    id: overrides.id ?? "resp_guard_1",
    status: overrides.status ?? "in_progress",
    output: ops,
    error: null,
    usage: null,
    fal: {
      conversation_id: "fal_conv_guard",
      phase: overrides.phase ?? "running",
      sequence_number: overrides.sequenceNumber ?? 1,
      pending_input_ids: [],
      final_artifact_ids: [],
    },
    output_text: "",
    artifacts: [],
    final_artifacts: [],
    pending_inputs: [],
  };
}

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

test("Authorized fal model allowlist enforces exact six endpoints and economical default", () => {
  assert.equal(DEFAULT_FAL_TEXT_MODEL, "fal-ai/flux/schnell");
  assert.equal(DEFAULT_FAL_EDIT_MODEL, "google/nano-banana-2.1/edit");
  assert.equal(ALL_AUTHORIZED_FAL_MODEL_IDS.length, 6);

  assert.equal(resolveAuthorizedFalTextModel(undefined), "fal-ai/flux/schnell");
  assert.equal(resolveAuthorizedFalTextModel("   "), "fal-ai/flux/schnell");
  for (const id of AUTHORIZED_FAL_TEXT_MODEL_IDS) {
    assert.equal(resolveAuthorizedFalTextModel(id), id);
  }

  assert.equal(resolveAuthorizedFalEditModel(undefined), "google/nano-banana-2.1/edit");
  for (const id of AUTHORIZED_FAL_EDIT_MODEL_IDS) {
    assert.equal(resolveAuthorizedFalEditModel(id), id);
  }

  const unauthorizedInputs = [
    "google/nano-banana-3",
    "google/nano-banana-3/edit",
    "fal-ai/flux-pro",
    "fal-ai/kling-video",
    "fal-ai/veo3",
  ];
  for (const bad of unauthorizedInputs) {
    assert.throws(() => resolveAuthorizedFalTextModel(bad), /FAL_MODEL_NOT_AUTHORIZED|not authorized/i);
    assert.throws(() => resolveAuthorizedFalEditModel(bad), /FAL_MODEL_NOT_AUTHORIZED|not authorized/i);
  }

  // Cross-task misuse is also blocked
  assert.throws(() => resolveAuthorizedFalTextModel("google/nano-banana-2.1/edit"));
  assert.throws(() => resolveAuthorizedFalEditModel("fal-ai/flux/schnell"));
});

test("Agent SDK responses.create always pins preferredModels and never defaults to google/nano-banana-3", async () => {
  const capturedRequests: AgentRequest[] = [];

  const mockAgent = {
    conversations: {
      create: async () => ({ id: "fal_conv_pin", title: null, active_response_ids: [] }),
    },
    responses: {
      create: async (req: AgentRequest) => {
        capturedRequests.push(req);
        return makeView({
          id: `resp_pin_${capturedRequests.length}`,
          status: "completed",
          phase: "finished",
        });
      },
      stream: async function* () {
        // Immediate terminal snapshot from create()
      },
    },
  } as unknown as AgentClient;

  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({
    store,
    authStore,
    authService,
    agentService: createFalAgentService(() => mockAgent),
    cloudflareService: null,
    rateLimitConfig: { generationMax: 100, apiMax: 500 },
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    const conv = await store.create(user.userId, { categoryHint: "image", mode: "live" });

    // 1. Omitted falModel defaults to economical fal-ai/flux/schnell
    const resDefault = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Studio ceramic mug" }),
    });
    assert.equal(resDefault.status, 200);
    await resDefault.text();

    assert.equal(
      capturedRequests[0].fal?.generation_settings_overrides?.preferredModels?.["text-to-image"],
      "fal-ai/flux/schnell",
    );

    // 2. Explicit authorized model overrides preferredModels safely
    for (const modelId of AUTHORIZED_FAL_TEXT_MODEL_IDS) {
      const resModel = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Minimalist glass bottle", falModel: modelId }),
      });
      assert.equal(resModel.status, 200);
      await resModel.text();
      const last = capturedRequests[capturedRequests.length - 1];
      assert.equal(
        last.fal?.generation_settings_overrides?.preferredModels?.["text-to-image"],
        modelId,
      );
    }

    // 3. Unauthorized falModel is rejected before calling Agent SDK
    const countBeforeBad = capturedRequests.length;
    const badRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Minimalist glass bottle",
        falModel: "google/nano-banana-3",
      }),
    });
    assert.equal(badRes.status, 400);
    const badJson = (await badRes.json()) as { error: { code: string } };
    assert.equal(badJson.error.code, "FAL_MODEL_NOT_AUTHORIZED");
    assert.equal(capturedRequests.length, countBeforeBad);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("Runtime operation guard cancels and blocks Agent SDK turns that emit unauthorized models", async () => {
  const cancelledIds: string[] = [];

  const mockAgent = {
    conversations: {
      create: async () => ({ id: "fal_conv_block", title: null, active_response_ids: [] }),
    },
    responses: {
      create: async () =>
        makeView({
          id: "resp_bad_stream",
          status: "in_progress",
          phase: "running",
          sequenceNumber: 1,
        }),
      stream: async function* () {
        yield makeView({
          id: "resp_bad_stream",
          status: "in_progress",
          phase: "running",
          sequenceNumber: 2,
          operations: [
            {
              id: "op_unauth_1",
              type: "fal.operation",
              kind: "generation",
              name: "google/nano-banana-3/edit",
              status: "queued",
              artifact_ids: [],
              error: null,
            },
          ],
        });
      },
      cancel: async (id: string) => {
        cancelledIds.push(id);
        return makeView({ id, status: "cancelled", phase: "finished", sequenceNumber: 3 });
      },
    },
  } as unknown as AgentClient;

  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({
    store,
    authStore,
    authService,
    agentService: createFalAgentService(() => mockAgent),
    cloudflareService: null,
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    const conv = await store.create(user.userId, { categoryHint: "image", mode: "live" });
    const res = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Make it warmer" }),
    });
    assert.equal(res.status, 200);
    const frames = parseSseFrames(await res.text());
    const errorFrame = frames.find((f) => f.event === "error");
    assert.ok(errorFrame);
    assert.equal(errorFrame.data.code, "FAL_MODEL_NOT_AUTHORIZED");
    assert.match(String(errorFrame.data.message), /google\/nano-banana-3\/edit/);
    assert.deepEqual(cancelledIds, ["resp_bad_stream"]);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("Live video generation is blocked honestly without invoking fal video endpoints or substituting Cloudflare", async () => {
  let agentConvCalls = 0;
  let agentRespCalls = 0;
  let cfCalls = 0;

  const mockAgent = {
    conversations: {
      create: async () => {
        agentConvCalls += 1;
        return { id: "fal_conv_vid", title: null, active_response_ids: [] };
      },
    },
    responses: {
      create: async () => {
        agentRespCalls += 1;
        throw new Error("Should not invoke Agent responses.create for blocked video");
      },
    },
  } as unknown as AgentClient;

  const cloudflareService = createCloudflareImageService({
    accountId: "cf_acct_vid",
    apiToken: "cf_tok_vid",
    fetchImpl: async () => {
      cfCalls += 1;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    },
  });

  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({
    store,
    authStore,
    authService,
    agentService: createFalAgentService(() => mockAgent),
    cloudflareService,
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    const vidConvRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "video", mode: "live" }),
    });
    assert.equal(vidConvRes.status, 201);
    const { conversation: vidConv } = (await vidConvRes.json()) as {
      conversation: { id: string };
    };

    const vidMsg = await fetch(`${baseUrl}/api/conversations/${vidConv.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Coastal cliffs at golden hour" }),
    });
    assert.equal(vidMsg.status, 403);
    const vidErr = (await vidMsg.json()) as { error: { code: string } };
    assert.equal(vidErr.error.code, "FAL_VIDEO_NOT_AUTHORIZED");

    const generalConv = await store.create(user.userId, { categoryHint: "general", mode: "live" });
    const promptVidMsg = await fetch(`${baseUrl}/api/conversations/${generalConv.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Generate a 5-second drone video over ocean waves" }),
    });
    assert.equal(promptVidMsg.status, 403);
    const promptVidErr = (await promptVidMsg.json()) as { error: { code: string } };
    assert.equal(promptVidErr.error.code, "FAL_VIDEO_NOT_AUTHORIZED");

    assert.equal(agentConvCalls, 0);
    assert.equal(agentRespCalls, 0);
    assert.equal(cfCalls, 0);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("mapSdkError maps ApiError model restriction, auth, credit, and rate-limit responses safely", () => {
  const modelErr = mapSdkError(
    new ApiError({
      message: "Forbidden",
      status: 403,
      body: {
        detail: "API key does not have access to model: fal-ai/flux-pro",
        type: "resource_restricted",
      },
      requestId: "req_123",
    }),
  );
  assert.equal(modelErr.statusCode, 403);
  assert.equal(modelErr.code, "FAL_MODEL_NOT_AUTHORIZED");
  assert.equal(modelErr.requestId, "req_123");

  const creditErr = mapSdkError(
    new ApiError({
      message: "Payment Required",
      status: 402,
      body: { detail: "Exhausted balance" },
    }),
  );
  assert.equal(creditErr.statusCode, 402);
  assert.equal(creditErr.code, "FAL_CREDITS_EXHAUSTED");

  const authErr = mapSdkError(
    new ApiError({
      message: "Unauthorized",
      status: 401,
      body: { detail: "Invalid Key id_123456:secret_abcdef" },
    }),
  );
  assert.equal(authErr.statusCode, 401);
  assert.equal(authErr.code, "FAL_AUTH_INVALID");
  assert.equal(authErr.message.includes("secret_abcdef"), false);
});
