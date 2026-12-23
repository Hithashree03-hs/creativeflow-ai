import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  AgentRequestError,
  type AgentClient,
  type AgentResponseView,
} from "@fal-ai/client";
import { createApp } from "../src/app.js";
import { normalizeFalKey } from "../src/config/env.js";
import {
  createDemoAgentService,
  getDemoAssetByKey,
  matchDemoAsset,
  type DemoAgentService,
} from "../src/services/demoAgent.js";
import { createAuthService, type AuthService } from "../src/services/authService.js";
import {
  createFalAgentService,
  getFalAgentClientForKey,
} from "../src/services/falAgent.js";
import { InMemoryAuthStore, InMemoryConversationStore } from "../src/services/sessionStore.js";
import { assertSignedInternalUrl, getUrlPath, seedAndLoginTestEvaluator } from "./testHelpers.js";

function makeResponseView(overrides: Partial<AgentResponseView> & {
  id?: string;
  status?: AgentResponseView["status"];
  phase?: AgentResponseView["fal"]["phase"];
  sequenceNumber?: number;
  conversationId?: string;
  outputText?: string;
  artifacts?: AgentResponseView["artifacts"];
  finalArtifacts?: AgentResponseView["final_artifacts"];
  pendingInputs?: AgentResponseView["pending_inputs"];
}): AgentResponseView {
  const id = overrides.id ?? "resp_1";
  const status = overrides.status ?? "completed";
  const phase = overrides.phase ?? "finished";
  const sequenceNumber = overrides.sequenceNumber ?? 1;
  const conversationId = overrides.conversationId ?? "fal_conv_1";
  const outputText = overrides.outputText ?? "";
  const artifacts = overrides.artifacts ?? [];
  const finalArtifacts = overrides.finalArtifacts ?? [];
  const pendingInputs = overrides.pendingInputs ?? [];

  const output = [
    ...(outputText
      ? [
          {
            id: `msg_${sequenceNumber}`,
            type: "message" as const,
            role: "assistant" as const,
            status: "completed" as const,
            content: [{ type: "output_text" as const, text: outputText, annotations: [] }],
          },
        ]
      : []),
    ...(overrides.output ?? []),
    ...artifacts,
    ...pendingInputs,
  ];

  return {
    id,
    status,
    output,
    error: overrides.error ?? null,
    usage: null,
    fal: {
      conversation_id: conversationId,
      phase,
      sequence_number: sequenceNumber,
      pending_input_ids: pendingInputs.map((p) => p.id),
      final_artifact_ids: finalArtifacts.map((a) => a.id),
      activities: overrides.fal?.activities,
    },
    output_text: outputText,
    artifacts,
    final_artifacts: finalArtifacts,
    pending_inputs: pendingInputs,
  };
}

async function withServer(
  agentOverrides: Partial<AgentClient> = {},
  fetchImpl?: typeof fetch,
  run?: (
    baseUrl: string,
    store: InMemoryConversationStore,
    user: { userId: string; username: string; token: string; headers: Record<string, string> },
    ctx: { authStore: InMemoryAuthStore; authService: AuthService },
  ) => Promise<void>,
  demoAgentService: DemoAgentService = createDemoAgentService({ stepDelayMs: 5 }),
) {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const mockAgent = agentOverrides as unknown as AgentClient;
  const agentService = createFalAgentService(() => mockAgent);
  const app = createApp({
    store,
    authStore,
    authService,
    agentService,
    demoAgentService,
    fetchImpl,
    rateLimitConfig: { generationMax: 200, uploadMax: 200, apiMax: 500 },
    maxConcurrentLiveRunsPerUser: 5,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    if (run) {
      await run(baseUrl, store, user, { authStore, authService });
    }
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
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

test("GET /api/health returns minimal public status and /api/health/status returns authorized fal catalog for authenticated evaluators", async () => {
  await withServer({}, undefined, async (baseUrl, _store, user) => {
    const pubRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(pubRes.status, 200);
    const pubJson = (await pubRes.json()) as Record<string, unknown>;
    assert.equal(pubJson.status, "ok");
    assert.equal(pubJson.service, "creativeflow-backend");
    assert.equal(pubJson.authRequired, true);
    assert.equal("nodeVersion" in pubJson, false);
    assert.equal("falKey" in pubJson, false);

    const unauthStatus = await fetch(`${baseUrl}/api/health/status`);
    assert.equal(unauthStatus.status, 401);

    const res = await fetch(`${baseUrl}/api/health/status`, { headers: user.headers });
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      status: string;
      service: string;
      demoAvailable: boolean;
      falConfigured: unknown;
      falModels: {
        defaultTextModel: string;
        defaultEditModel: string;
        videoSupported: boolean;
        textModels: Array<{ id: string }>;
        editModels: Array<{ id: string }>;
      };
    };
    assert.equal(json.status, "ok");
    assert.equal(json.service, "creativeflow-backend");
    assert.equal(json.demoAvailable, true);
    assert.equal(typeof json.falConfigured, "boolean");
    assert.equal("falKey" in json, false);
    assert.equal(json.falModels.defaultTextModel, "fal-ai/flux/schnell");
    assert.equal(json.falModels.defaultEditModel, "google/nano-banana-2.1/edit");
    assert.equal(json.falModels.videoSupported, false);
    assert.deepEqual(
      json.falModels.textModels.map((m) => m.id),
      [
        "fal-ai/flux/schnell",
        "fal-ai/flux/dev",
        "google/nano-banana-2.1",
        "openai/gpt-image-2",
      ],
    );
    assert.deepEqual(
      json.falModels.editModels.map((m) => m.id),
      ["google/nano-banana-2.1/edit", "openai/gpt-image-2/edit"],
    );
  });
});

test("POST /api/conversations validates input and manages conversation lifecycle", async () => {
  await withServer(
    {
      conversations: {
        create: async () => ({ id: "fal_conv_123", title: "Session", active_response_ids: [] }),
      } as unknown as AgentClient["conversations"],
    },
    undefined,
    async (baseUrl, _store, user) => {
      const invalid = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "" }),
      });
      assert.equal(invalid.status, 400);

      const created = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Product Shoot", categoryHint: "image" }),
      });
      assert.equal(created.status, 201);
      const { conversation } = (await created.json()) as { conversation: { id: string; title: string } };
      assert.equal(conversation.title, "Product Shoot");

      const listRes = await fetch(`${baseUrl}/api/conversations`, { headers: user.headers });
      assert.equal(listRes.status, 200);
      const { conversations } = (await listRes.json()) as { conversations: Array<{ id: string }> };
      assert.equal(conversations.length, 1);
      assert.equal(conversations[0].id, conversation.id);

      const delRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
        method: "DELETE",
        headers: user.headers,
      });
      assert.equal(delRes.status, 200);

      const missingRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
        headers: user.headers,
      });
      assert.equal(missingRes.status, 404);
    },
  );
});

test("Missing FAL_KEY fails safely with 503 FAL_KEY_MISSING", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const missingKeyAgentService = createFalAgentService(() => getFalAgentClientForKey(undefined));
  const app = createApp({ store, authStore, authService, agentService: missingKeyAgentService });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    const conv = await store.create(user.userId, { categoryHint: "image" });

    const msgRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Generate a ceramic mug" }),
    });
    assert.equal(msgRes.status, 503);
    const errJson = (await msgRes.json()) as { error: { code: string } };
    assert.equal(errJson.error.code, "FAL_KEY_MISSING");
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("normalizeFalKey strips accidental Key prefix and ignores placeholders", () => {
  assert.equal(normalizeFalKey(undefined), undefined);
  assert.equal(normalizeFalKey("   "), undefined);
  assert.equal(normalizeFalKey("your_fal_agent_api_key_here"), undefined);
  assert.equal(normalizeFalKey("Key id123:secret456"), "id123:secret456");
  assert.equal(normalizeFalKey("  id123:secret456  "), "id123:secret456");
});

test("GET /api/health/agent distinguishes 403 AGENT preset vs 403 balance vs 200 ok", async () => {
  await withServer(
    {
      conversations: {
        list: async () => ({ data: [], next_cursor: null }),
      } as unknown as AgentClient["conversations"],
    },
    undefined,
    async (baseUrl, _store, user) => {
      const okRes = await fetch(`${baseUrl}/api/health/agent`, { headers: user.headers });
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as { authenticated: boolean };
      assert.equal(okJson.authenticated, true);
    },
  );

  await withServer(
    {
      conversations: {
        list: async () => {
          throw new AgentRequestError({
            status: 403,
            body: { error: { message: "This API key requires the AGENT preset permissions" } },
          });
        },
      } as unknown as AgentClient["conversations"],
    },
    undefined,
    async (baseUrl, _store, user) => {
      const res = await fetch(`${baseUrl}/api/health/agent`, { headers: user.headers });
      assert.equal(res.status, 403);
      const json = (await res.json()) as {
        authenticated: boolean;
        error: { code: string; message: string };
      };
      assert.equal(json.authenticated, false);
      assert.equal(json.error.code, "FAL_AGENT_PERMISSION_REQUIRED");
      assert.match(json.error.message, /This API key requires the AGENT preset permissions/);
    },
  );

  await withServer(
    {
      conversations: {
        list: async () => {
          throw new AgentRequestError({
            status: 403,
            body: { error: { message: "Exhausted balance. User is locked." } },
          });
        },
      } as unknown as AgentClient["conversations"],
    },
    undefined,
    async (baseUrl, _store, user) => {
      const res = await fetch(`${baseUrl}/api/health/agent`, { headers: user.headers });
      assert.equal(res.status, 403);
      const json = (await res.json()) as {
        authenticated: boolean;
        error: { code: string; message: string };
      };
      assert.equal(json.authenticated, false);
      assert.equal(json.error.code, "FAL_CREDITS_EXHAUSTED");
      assert.match(json.error.message, /Exhausted balance/);
    },
  );
});

test("GET /api/health stays public while /api/health/agent requires auth and reports 401 FAL_AUTH_INVALID without breaking evaluator session", async () => {
  await withServer(
    {
      conversations: {
        list: async () => {
          throw new AgentRequestError({
            status: 401,
            body: { error: { message: "Invalid API key" } },
          });
        },
      } as unknown as AgentClient["conversations"],
    },
    undefined,
    async (baseUrl, _store, user) => {
      const publicHealthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(publicHealthRes.status, 200);
      const publicJson = (await publicHealthRes.json()) as { status: string; authRequired: boolean };
      assert.equal(publicJson.status, "ok");
      assert.equal(publicJson.authRequired, true);

      const unauthAgentRes = await fetch(`${baseUrl}/api/health/agent`);
      assert.equal(unauthAgentRes.status, 401);
      const unauthAgentJson = (await unauthAgentRes.json()) as { error: { code: string } };
      assert.equal(unauthAgentJson.error.code, "UNAUTHENTICATED");

      const agentRes = await fetch(`${baseUrl}/api/health/agent`, { headers: user.headers });
      assert.equal(agentRes.status, 401);
      const agentJson = (await agentRes.json()) as {
        authenticated: boolean;
        error: { code: string; message: string };
      };
      assert.equal(agentJson.authenticated, false);
      assert.equal(agentJson.error.code, "FAL_AUTH_INVALID");
      assert.equal(agentJson.error.message.includes("test_key_123"), false);

      const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: user.headers });
      assert.equal(meRes.status, 200);
    },
  );
});

test("Message streaming emits SSE snapshots, preserves continuity, and maps SDK errors", async () => {
  const createdRequests: Array<{ input: unknown; conversation?: string }> = [];
  let callCount = 0;

  const mockArtifact = {
    id: "art_img_1",
    type: "fal.artifact" as const,
    kind: "media" as const,
    media_type: "image" as const,
    revision: 1 as const,
    produced_by: "fal-ai/flux-pro",
    files: [
      {
        role: "primary",
        url: "https://v3.fal.media/files/sample/mug.png",
        mime_type: "image/png",
        url_expires_at: null,
      },
    ],
  };

  await withServer(
    {
      conversations: {
        create: async () => ({ id: "fal_conv_99", title: null, active_response_ids: [] }),
      } as unknown as AgentClient["conversations"],
      responses: {
        create: async (req) => {
          createdRequests.push({ input: req.input, conversation: req.conversation });
          callCount += 1;
          if (callCount === 3) {
            throw new AgentRequestError({
              status: 401,
              body: { error: { message: "Invalid key" } },
            });
          }
          return makeResponseView({
            id: `resp_${callCount}`,
            status: "queued",
            phase: "queued",
            sequenceNumber: 1,
            conversationId: "fal_conv_99",
          });
        },
        stream: async function* (responseId) {
          yield makeResponseView({
            id: responseId,
            status: "in_progress",
            phase: "running",
            sequenceNumber: 2,
            conversationId: "fal_conv_99",
            outputText: "Generating your product photograph...",
          });
          yield makeResponseView({
            id: responseId,
            status: "completed",
            phase: "finished",
            sequenceNumber: 3,
            conversationId: "fal_conv_99",
            outputText: "Here is your blue ceramic mug.",
            artifacts: [mockArtifact],
            finalArtifacts: [mockArtifact],
          });
        },
      } as unknown as AgentClient["responses"],
    },
    undefined,
    async (baseUrl, store, user) => {
      const conv = await store.create(user.userId, { categoryHint: "image" });

      // Empty prompt validation
      const badRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "   " }),
      });
      assert.equal(badRes.status, 400);

      // Turn 1: initial generation
      const res1 = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Generate a blue ceramic mug", aspectRatio: "4:3" }),
      });
      assert.equal(res1.status, 200);
      const frames1 = parseSseFrames(await res1.text());
      assert.equal(frames1[0].event, "conversation");
      assert.equal(frames1[frames1.length - 1].event, "done");
      const finalSnapshot = frames1[frames1.length - 1].data.snapshot as {
        artifacts: Array<{ id: string }>;
        outputText: string;
      };
      assert.equal(finalSnapshot.artifacts[0].id, "art_img_1");
      assert.equal(finalSnapshot.outputText, "Here is your blue ceramic mug.");

      // Turn 2: follow-up edit reuses same fal conversation ID
      const res2 = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Make the background warmer" }),
      });
      assert.equal(res2.status, 200);
      await res2.text();

      assert.equal(createdRequests.length, 2);
      assert.equal(createdRequests[0].conversation, "fal_conv_99");
      assert.equal(createdRequests[1].conversation, "fal_conv_99");

      // Turn 3: SDK 401 maps safely to FAL_AUTH_INVALID
      const res3 = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Another edit" }),
      });
      assert.equal(res3.status, 401);
      const err3 = (await res3.json()) as { error: { code: string } };
      assert.equal(err3.error.code, "FAL_AUTH_INVALID");
    },
  );
});

test("Clarification answers, approval decisions, and cancellation flow through SDK methods", async () => {
  const recordedAnswers: Array<{ id: string; input: unknown }> = [];
  let cancelledId = "";

  await withServer(
    {
      conversations: {
        create: async () => ({ id: "fal_conv_clarify", title: null, active_response_ids: [] }),
      } as unknown as AgentClient["conversations"],
      responses: {
        create: async () =>
          makeResponseView({
            id: "resp_clarify",
            status: "in_progress",
            phase: "waiting_for_input",
            sequenceNumber: 2,
            conversationId: "fal_conv_clarify",
            outputText: "Before I generate the video, please confirm the style.",
            pendingInputs: [
              {
                id: "req_clarify_1",
                type: "fal.input_request",
                kind: "clarification",
                status: "pending",
                prompt: "Choose visual direction",
                questions: [
                  {
                    id: "q_style",
                    text: "Which lighting style?",
                    multiple: false,
                    allow_text: true,
                    options: [
                      { id: "opt_golden", label: "Golden hour" },
                      { id: "opt_neon", label: "Neon night" },
                    ],
                  },
                ],
              },
            ],
          }),
        answer: async (id, input) => {
          recordedAnswers.push({ id, input });
          return makeResponseView({
            id,
            status: "in_progress",
            phase: "running",
            sequenceNumber: 3,
            conversationId: "fal_conv_clarify",
          });
        },
        stream: async function* (id) {
          yield makeResponseView({
            id,
            status: "completed",
            phase: "finished",
            sequenceNumber: 4,
            conversationId: "fal_conv_clarify",
            outputText: "Video generated with golden hour lighting.",
          });
        },
        cancel: async (id) => {
          cancelledId = id;
          return makeResponseView({
            id,
            status: "cancelled",
            phase: "finished",
            sequenceNumber: 5,
            conversationId: "fal_conv_clarify",
          });
        },
      } as unknown as AgentClient["responses"],
    },
    undefined,
    async (baseUrl, store, user) => {
      const conv = await store.create(user.userId, { categoryHint: "image" });
      const msgRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Make a coastal studio photo", askWhenAmbiguous: true }),
      });
      assert.equal(msgRes.status, 200);
      const frames = parseSseFrames(await msgRes.text());
      assert.equal(frames[frames.length - 1].event, "done");

      // Empty clarification answer rejected cleanly
      const badAnsRes = await fetch(`${baseUrl}/api/responses/resp_clarify/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: "req_clarify_1",
          answer: {
            kind: "answers",
            answers: [{ questionId: "q_style", selectedOptionIds: [], text: "   " }],
          },
        }),
      });
      assert.equal(badAnsRes.status, 400);

      // Submit clarification answer
      const ansRes = await fetch(`${baseUrl}/api/responses/resp_clarify/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: "req_clarify_1",
          answer: {
            kind: "answers",
            answers: [
              { questionId: "q_style", selectedOptionIds: ["opt_golden"], text: "Warm breeze" },
            ],
          },
        }),
      });
      assert.equal(ansRes.status, 200);
      const ansFrames = parseSseFrames(await ansRes.text());
      assert.equal(ansFrames[ansFrames.length - 1].event, "done");
      assert.equal(recordedAnswers[0].id, "resp_clarify");

      // Submit approval decision
      const appRes = await fetch(`${baseUrl}/api/responses/resp_clarify/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: "req_approve_1",
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      assert.equal(appRes.status, 200);
      await appRes.text();
      assert.equal(recordedAnswers.length, 2);

      // Cancel response
      const cancelRes = await fetch(`${baseUrl}/api/responses/resp_clarify/cancel`, {
        method: "POST",
        headers: user.headers,
      });
      assert.equal(cancelRes.status, 200);
      assert.equal(cancelledId, "resp_clarify");
      const cancelJson = (await cancelRes.json()) as { snapshot: { status: string } };
      assert.equal(cancelJson.snapshot.status, "cancelled");
    },
  );
});

test("GET /api/media/download validates session ownership, host safety, and downloads attachments", async () => {
  const validPngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  await withServer(
    {
      artifacts: {
        retrieve: async (id) => ({
          id,
          type: "fal.artifact",
          kind: "media",
          media_type: "image",
          revision: 1,
          files: [
            {
              role: "primary",
              url: "https://v3.fal.media/files/refreshed/asset.png",
              mime_type: "image/png",
              url_expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ],
        }),
      } as unknown as AgentClient["artifacts"],
    },
    async () =>
      new Response(validPngBytes, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Content-Length": String(validPngBytes.byteLength),
        },
      }),
    async (baseUrl, store, user) => {
      const convA = await store.create(user.userId, { categoryHint: "image" });
      const convB = await store.create(user.userId, { categoryHint: "image" });

      await store.upsertArtifact(convA.id, user.userId, {
        id: "art_valid",
        kind: "media",
        mediaType: "image",
        files: [
          {
            role: "primary",
            url: "https://v3.fal.media/files/test/photo.png",
            mimeType: "image/png",
            urlExpiresAt: null,
          },
        ],
      });

      await store.upsertArtifact(convA.id, user.userId, {
        id: "art_bad_host",
        kind: "media",
        mediaType: "image",
        files: [
          {
            role: "primary",
            url: "http://127.0.0.1:8080/internal-secret.png",
            mimeType: "image/png",
            urlExpiresAt: null,
          },
        ],
      });

      await store.upsertArtifact(convA.id, user.userId, {
        id: "art_userinfo_host",
        kind: "media",
        mediaType: "image",
        files: [
          {
            role: "primary",
            url: "https://user:pass@v3.fal.media/files/test/photo.png",
            mimeType: "image/png",
            urlExpiresAt: null,
          },
        ],
      });

      await store.upsertArtifact(convA.id, user.userId, {
        id: "art_expired",
        kind: "media",
        mediaType: "image",
        files: [
          {
            role: "primary",
            url: "https://v3.fal.media/files/expired/photo.png",
            mimeType: "image/png",
            urlExpiresAt: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      });

      // Cross-conversation access blocked
      const crossRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convB.id}&artifactId=art_valid`,
        { headers: user.headers },
      );
      assert.equal(crossRes.status, 404);

      // Unsafe host/protocol blocked
      const badHostRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=art_bad_host`,
        { headers: user.headers },
      );
      assert.equal(badHostRes.status, 403);

      // URLs embedding userinfo credentials blocked
      const userinfoRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=art_userinfo_host`,
        { headers: user.headers },
      );
      assert.equal(userinfoRes.status, 403);

      // Valid download succeeds with safe attachment headers
      const okRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=art_valid`,
        { headers: user.headers },
      );
      assert.equal(okRes.status, 200);
      assert.match(okRes.headers.get("content-disposition") ?? "", /^attachment; filename="creativeflow-art_valid\.png"$/);
      assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
      const downloaded = new Uint8Array(await okRes.arrayBuffer());
      assert.deepEqual(downloaded, validPngBytes);

      // Expired URL triggers artifact refresh before download
      const refreshedRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=art_expired`,
        { headers: user.headers },
      );
      assert.equal(refreshedRes.status, 200);
    },
  );
});

test("Explicit Demo Mode runs full clarification, plan approval, image refinement, and sample downloads without fal auth", async () => {
  await withServer(
    {
      conversations: {
        list: async () => {
          throw new AgentRequestError({
            status: 403,
            body: { error: { message: "This API key requires the AGENT preset permissions." } },
          });
        },
        create: async () => {
          throw new Error("falAgentService.createConversation must not be called in Demo Mode");
        },
      } as unknown as AgentClient["conversations"],
    },
    undefined,
    async (baseUrl, store, user, ctx) => {
      // Live health auth check stays honest (never fakes authentication)
      const authRes = await fetch(`${baseUrl}/api/health/agent`, { headers: user.headers });
      assert.equal(authRes.status, 403);
      const authJson = (await authRes.json()) as {
        authenticated: boolean;
        error: { code: string };
      };
      assert.equal(authJson.authenticated, false);
      assert.equal(authJson.error.code, "FAL_AGENT_PERMISSION_REQUIRED");

      // Default mode remains "live"
      const defaultStoreConv = await store.create(user.userId, { categoryHint: "image" });
      assert.equal(defaultStoreConv.mode, "live");

      // Live mode fails safely without falling back to Demo Mode
      const missingKeyLive = createApp({
        store,
        authStore: ctx.authStore,
        authService: ctx.authService,
        agentService: createFalAgentService(() => getFalAgentClientForKey(undefined)),
        demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
      });
      const liveSrv = missingKeyLive.listen(0, "127.0.0.1");
      await once(liveSrv, "listening");
      const livePort = (liveSrv.address() as AddressInfo).port;
      try {
        const liveMsgRes = await fetch(
          `http://127.0.0.1:${livePort}/api/conversations/${defaultStoreConv.id}/messages`,
          {
            method: "POST",
            headers: { ...user.headers, "Content-Type": "application/json" },
            body: JSON.stringify({ prompt: "Generate mug" }),
          },
        );
        assert.equal(liveMsgRes.status, 503);
      } finally {
        (missingKeyLive.locals.dispose as (() => void) | undefined)?.();
        liveSrv.close();
      }

      // Explicit Demo conversation creation succeeds even while fal auth fails 403
      const createRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Demo Product Shoot", categoryHint: "image", mode: "demo" }),
      });
      assert.equal(createRes.status, 201);
      const { conversation } = (await createRes.json()) as {
        conversation: { id: string; mode: string; falConversationId: string };
      };
      assert.equal(conversation.mode, "demo");
      assert.match(conversation.falConversationId, /^demo_conv_/);

      // Turn 1 underspecified prompt pauses at clarification
      const msg1Res = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Make a ceramic mug", askWhenAmbiguous: true }),
      });
      assert.equal(msg1Res.status, 200);
      const frames1 = parseSseFrames(await msg1Res.text());
      assert.equal(frames1[0].event, "conversation");
      assert.equal(frames1[frames1.length - 1].event, "done");

      const clarifySnapshot = frames1[frames1.length - 1].data.snapshot as {
        responseId: string;
        isDemo: boolean;
        phase: string;
        pendingInputs: Array<{ id: string; kind: string; questions: Array<{ id: string }> }>;
      };
      assert.equal(clarifySnapshot.isDemo, true);
      assert.equal(clarifySnapshot.phase, "waiting_for_input");
      assert.equal(clarifySnapshot.pendingInputs[0].kind, "clarification");

      // Answer clarification -> pauses with creative plan approval
      const clarifyAnsRes = await fetch(
        `${baseUrl}/api/responses/${clarifySnapshot.responseId}/answer`,
        {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            inputRequestId: clarifySnapshot.pendingInputs[0].id,
            answer: {
              kind: "answers",
              answers: [
                {
                  questionId: clarifySnapshot.pendingInputs[0].questions[0].id,
                  selectedOptionIds: ["opt_morning_minimal"],
                },
              ],
            },
          }),
        },
      );
      assert.equal(clarifyAnsRes.status, 200);
      const planFrames = parseSseFrames(await clarifyAnsRes.text());
      const planSnapshot = planFrames[planFrames.length - 1].data.snapshot as {
        responseId: string;
        phase: string;
        planSummary: string | null;
        pendingInputs: Array<{ id: string; kind: string }>;
      };
      assert.equal(planSnapshot.phase, "waiting_for_input");
      assert.match(planSnapshot.planSummary ?? "", /Explicit Demo Mode/);
      assert.equal(planSnapshot.pendingInputs[0].kind, "approval");

      // Approve plan -> streams progress and completes with Demo Sample JPEG artifact
      const approveRes = await fetch(`${baseUrl}/api/responses/${planSnapshot.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: planSnapshot.pendingInputs[0].id,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      assert.equal(approveRes.status, 200);
      const approvedFrames = parseSseFrames(await approveRes.text());
      assert.ok(approvedFrames.some((f) => f.event === "snapshot"));
      assert.equal(approvedFrames[approvedFrames.length - 1].event, "done");

      const doneSnapshot = approvedFrames[approvedFrames.length - 1].data.snapshot as {
        status: string;
        isDemo: boolean;
        artifacts: Array<{
          id: string;
          mediaType: string;
          isDemoSample: boolean;
          producedBy: string;
          files: Array<{ url: string; mimeType: string; downloadUrl?: string }>;
        }>;
      };
      assert.equal(doneSnapshot.status, "completed");
      assert.equal(doneSnapshot.isDemo, true);
      assert.equal(doneSnapshot.artifacts[0].isDemoSample, true);
      assert.equal(doneSnapshot.artifacts[0].mediaType, "image");
      assertSignedInternalUrl(doneSnapshot.artifacts[0].files[0].url, "/api/demo/assets/studio-mug");

      // Signed preview endpoint serves JPEG cleanly with cross-origin headers & blocks traversal
      const previewRes = await fetch(`${baseUrl}${doneSnapshot.artifacts[0].files[0].url}`);
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.headers.get("content-type"), "image/jpeg");
      assert.equal(previewRes.headers.get("cross-origin-resource-policy"), "cross-origin");
      const previewBytes = new Uint8Array(await previewRes.arrayBuffer());
      assert.equal(previewBytes[0], 0xff);
      assert.equal(previewBytes[1], 0xd8);

      const badAssetRes = await fetch(`${baseUrl}/api/demo/assets/..%2Fpackage.json`, {
        headers: user.headers,
      });
      assert.equal(badAssetRes.status, 404);
      const missingAssetRes = await fetch(`${baseUrl}/api/demo/assets/arbitrary-file`, {
        headers: user.headers,
      });
      assert.equal(missingAssetRes.status, 404);

      // Media download enforces ownership and downloads allowlisted Demo Sample
      const dlRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${conversation.id}&artifactId=${doneSnapshot.artifacts[0].id}`,
        { headers: user.headers },
      );
      assert.equal(dlRes.status, 200);
      assert.match(
        dlRes.headers.get("content-disposition") ?? "",
        /^attachment; filename="creativeflow-demo-studio-mug\.jpg"$/,
      );
      assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");

      const otherConv = await store.create(user.userId, { categoryHint: "image", mode: "demo" });
      const crossDlRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${otherConv.id}&artifactId=${doneSnapshot.artifacts[0].id}`,
        { headers: user.headers },
      );
      assert.equal(crossDlRes.status, 404);

      // Tampered artifact on demo conversation is rejected cleanly
      await store.upsertArtifact(otherConv.id, user.userId, {
        id: "tampered_art",
        kind: "media",
        mediaType: "image",
        files: [{ role: "primary", url: "/etc/passwd", mimeType: "image/jpeg", urlExpiresAt: null }],
      });
      const tamperedRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${otherConv.id}&artifactId=tampered_art`,
        { headers: user.headers },
      );
      assert.equal(tamperedRes.status, 403);

      // Turn 2 refinement updates to warm variant in same conversation
      const turn2Res = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Make the ceramic mug glow with warm golden hour sunset lighting",
        }),
      });
      assert.equal(turn2Res.status, 200);
      const turn2Frames = parseSseFrames(await turn2Res.text());
      const turn2Done = turn2Frames[turn2Frames.length - 1].data.snapshot as {
        status: string;
        artifacts: Array<{ files: Array<{ url: string }> }>;
      };
      assert.equal(turn2Done.status, "completed");
      assertSignedInternalUrl(
        turn2Done.artifacts[0].files[0].url,
        "/api/demo/assets/studio-mug-warm",
      );
    },
  );
});

test("Demo Mode handles plan rejection, revised video workflow, cancellation, reconnect, and sync recovery", async () => {
  await withServer(
    {},
    undefined,
    async (baseUrl, _store, user) => {
      const convRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "video", mode: "demo" }),
      });
      assert.equal(convRes.status, 201);
      const { conversation } = (await convRes.json()) as { conversation: { id: string } };

      // Detailed video prompt skips clarification and presents plan approval
      const vid1Res = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Generate a 5-second cinematic aerial video over misty emerald sea cliffs at golden hour sunset",
        }),
      });
      assert.equal(vid1Res.status, 200);
      const vid1Frames = parseSseFrames(await vid1Res.text());
      const vid1Plan = vid1Frames[vid1Frames.length - 1].data.snapshot as {
        responseId: string;
        pendingInputs: Array<{ id: string; kind: string }>;
      };
      assert.equal(vid1Plan.pendingInputs[0].kind, "approval");

      // Rejecting plan ends cleanly without getting stuck
      const rejectRes = await fetch(`${baseUrl}/api/responses/${vid1Plan.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: vid1Plan.pendingInputs[0].id,
          answer: { kind: "approval", decision: "reject" },
        }),
      });
      assert.equal(rejectRes.status, 200);
      const rejectFrames = parseSseFrames(await rejectRes.text());
      const rejectDone = rejectFrames[rejectFrames.length - 1].data.snapshot as {
        status: string;
        terminal: boolean;
        pendingInputs: Array<{ status: string }>;
      };
      assert.equal(rejectDone.status, "incomplete");
      assert.equal(rejectDone.terminal, true);
      assert.equal(rejectDone.pendingInputs[0].status, "rejected");

      // User revises prompt in same conversation and gets fresh plan -> approves -> MP4 sample
      const vid2Res = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Revise to slow coastal aerial drone video with golden hour sunbeams",
        }),
      });
      const vid2Frames = parseSseFrames(await vid2Res.text());
      const vid2Plan = vid2Frames[vid2Frames.length - 1].data.snapshot as {
        responseId: string;
        pendingInputs: Array<{ id: string }>;
      };

      const vidApproveRes = await fetch(`${baseUrl}/api/responses/${vid2Plan.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: vid2Plan.pendingInputs[0].id,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      const vidApprovedFrames = parseSseFrames(await vidApproveRes.text());
      const vidDone = vidApprovedFrames[vidApprovedFrames.length - 1].data.snapshot as {
        status: string;
        artifacts: Array<{ id: string; mediaType: string; files: Array<{ url: string; mimeType: string }> }>;
      };
      assert.equal(vidDone.status, "completed");
      assert.equal(vidDone.artifacts[0].mediaType, "video");
      assert.equal(vidDone.artifacts[0].files[0].mimeType, "video/mp4");
      assertSignedInternalUrl(vidDone.artifacts[0].files[0].url, "/api/demo/assets/coastal-video");

      // Streamable & downloadable MP4 asset via signed URL
      const mp4Preview = await fetch(`${baseUrl}${vidDone.artifacts[0].files[0].url}`, {
        headers: { Range: "bytes=0-1023" },
      });
      assert.equal(mp4Preview.status, 206);
      assert.equal(mp4Preview.headers.get("content-type"), "video/mp4");

      const mp4Download = await fetch(
        `${baseUrl}/api/media/download?conversationId=${conversation.id}&artifactId=${vidDone.artifacts[0].id}`,
        { headers: user.headers },
      );
      assert.equal(mp4Download.status, 200);
      assert.equal(mp4Download.headers.get("content-type"), "video/mp4");

      // Cancellation & reconnect / refresh sync recovery test (slow timer)
      const slowConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "image", mode: "demo" }),
      });
      const slowConv = ((await slowConvRes.json()) as { conversation: { id: string } }).conversation;

      const slowMsg = await fetch(`${baseUrl}/api/conversations/${slowConv.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Minimalist studio mug on warm travertine stone with soft morning shadows",
        }),
      });
      const slowFrames = parseSseFrames(await slowMsg.text());
      const slowPlan = slowFrames[slowFrames.length - 1].data.snapshot as {
        responseId: string;
        pendingInputs: Array<{ id: string }>;
      };

      const cancelRes = await fetch(`${baseUrl}/api/responses/${slowPlan.responseId}/cancel`, {
        method: "POST",
        headers: user.headers,
      });
      assert.equal(cancelRes.status, 200);
      const cancelJson = (await cancelRes.json()) as { snapshot: { status: string; terminal: boolean } };
      assert.equal(cancelJson.snapshot.status, "cancelled");
      assert.equal(cancelJson.snapshot.terminal, true);

      // Reconnect stream replays terminal snapshot cleanly
      const reconnectRes = await fetch(`${baseUrl}/api/responses/${slowPlan.responseId}/stream`, {
        headers: user.headers,
      });
      assert.equal(reconnectRes.status, 200);
      const reconnectFrames = parseSseFrames(await reconnectRes.text());
      assert.equal(reconnectFrames[reconnectFrames.length - 1].event, "done");

      // Refresh sync works cleanly in Demo Mode even without FAL_KEY
      const syncRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}?sync=true`, {
        headers: user.headers,
      });
      assert.equal(syncRes.status, 200);
      const syncJson = (await syncRes.json()) as {
        conversation: { mode: string; messages: Array<unknown> };
      };
      assert.equal(syncJson.conversation.mode, "demo");
      assert.ok(syncJson.conversation.messages.length >= 2);
    },
    createDemoAgentService({ stepDelayMs: 40 }),
  );
});

test("Demo Mode selects football sample for football/soccer prompts, coastal sample for coastal/ocean/drone prompts, and preserves preview/download consistency", async () => {
  await withServer(
    {},
    undefined,
    async (baseUrl, store, user) => {
      async function runDemoPromptToArtifact(
        conversationId: string,
        prompt: string,
        options: { askWhenAmbiguous?: boolean; expectPlanApproval?: boolean } = {},
      ) {
        const msgRes = await fetch(`${baseUrl}/api/conversations/${conversationId}/messages`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt,
            askWhenAmbiguous: options.askWhenAmbiguous ?? false,
          }),
        });
        assert.equal(msgRes.status, 200);
        const frames = parseSseFrames(await msgRes.text());
        let snapshot = frames[frames.length - 1].data.snapshot as {
          responseId: string;
          status: string;
          planSummary: string | null;
          pendingInputs: Array<{ id: string; kind: string }>;
          artifacts: Array<{
            id: string;
            mediaType: string;
            isDemoSample: boolean;
            producedBy: string;
            files: Array<{ url: string; mimeType: string }>;
          }>;
        };

        if (options.expectPlanApproval || snapshot.pendingInputs[0]?.kind === "approval") {
          assert.equal(snapshot.pendingInputs[0]?.kind, "approval");
          const approveRes = await fetch(`${baseUrl}/api/responses/${snapshot.responseId}/answer`, {
            method: "POST",
            headers: { ...user.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              inputRequestId: snapshot.pendingInputs[0].id,
              answer: { kind: "approval", decision: "approve" },
            }),
          });
          assert.equal(approveRes.status, 200);
          const approvedFrames = parseSseFrames(await approveRes.text());
          snapshot = approvedFrames[approvedFrames.length - 1].data.snapshot as typeof snapshot;
        }

        assert.equal(snapshot.status, "completed");
        assert.equal(snapshot.artifacts.length, 1);
        return snapshot;
      }

      // 1. Football prompt selects football sample consistently across plan, preview, and download
      const footballConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "video", mode: "demo" }),
      });
      assert.equal(footballConvRes.status, 201);
      const footballConv = ((await footballConvRes.json()) as { conversation: { id: string } })
        .conversation;

      const footballSnap = await runDemoPromptToArtifact(
        footballConv.id,
        "Create a cinematic football stadium match video under bright floodlights at night",
        { askWhenAmbiguous: true, expectPlanApproval: true },
      );
      assert.match(footballSnap.planSummary ?? "", /Football Stadium Motion Video/);
      assert.equal(footballSnap.artifacts[0].mediaType, "video");
      assert.equal(footballSnap.artifacts[0].isDemoSample, true);
      assert.equal(footballSnap.artifacts[0].files[0].mimeType, "video/mp4");
      assertSignedInternalUrl(footballSnap.artifacts[0].files[0].url, "/api/demo/assets/football-video");

      const footballPreview = await fetch(`${baseUrl}${footballSnap.artifacts[0].files[0].url}`);
      assert.equal(footballPreview.status, 200);
      assert.equal(footballPreview.headers.get("content-type"), "video/mp4");
      assert.equal(footballPreview.headers.get("cross-origin-resource-policy"), "cross-origin");
      const footballPreviewBytes = new Uint8Array(await footballPreview.arrayBuffer());
      assert.ok(footballPreviewBytes.byteLength > 1024);

      const footballRange = await fetch(`${baseUrl}${footballSnap.artifacts[0].files[0].url}`, {
        headers: { Range: "bytes=0-1023" },
      });
      assert.equal(footballRange.status, 206);

      const footballDownload = await fetch(
        `${baseUrl}/api/media/download?conversationId=${footballConv.id}&artifactId=${footballSnap.artifacts[0].id}`,
        { headers: user.headers },
      );
      assert.equal(footballDownload.status, 200);
      assert.equal(footballDownload.headers.get("content-type"), "video/mp4");
      assert.equal(footballDownload.headers.get("x-content-type-options"), "nosniff");
      assert.match(
        footballDownload.headers.get("content-disposition") ?? "",
        /^attachment; filename="creativeflow-demo-football-match\.mp4"$/,
      );
      const footballDownloadBytes = new Uint8Array(await footballDownload.arrayBuffer());
      assert.deepEqual(footballDownloadBytes, footballPreviewBytes);

      // Multi-turn follow-up without repeating "football" preserves football video sample
      const followUpFootball = await runDemoPromptToArtifact(
        footballConv.id,
        "Make the camera motion slower with dramatic lighting",
      );
      assertSignedInternalUrl(followUpFootball.artifacts[0].files[0].url, "/api/demo/assets/football-video");

      // Explicit switch to coastal prompt in the same conversation switches to coastal sample
      const switchedCoastal = await runDemoPromptToArtifact(
        footballConv.id,
        "Now show a coastal ocean drone video over cliffs",
      );
      assertSignedInternalUrl(switchedCoastal.artifacts[0].files[0].url, "/api/demo/assets/coastal-video");

      // 2. Soccer prompt and drone-over-football prompt both select football sample
      for (const prompt of [
        "Soccer penalty kick goal",
        "Aerial drone footage of a football match in a stadium",
      ]) {
        const convRes = await fetch(`${baseUrl}/api/conversations`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ categoryHint: "video", mode: "demo" }),
        });
        const conv = ((await convRes.json()) as { conversation: { id: string } }).conversation;
        const snap = await runDemoPromptToArtifact(conv.id, prompt, { expectPlanApproval: true });
        assertSignedInternalUrl(snap.artifacts[0].files[0].url, "/api/demo/assets/football-video");
      }

      // 3. Coastal/ocean/drone prompts continue returning demo-coastal.mp4 with matching download
      const coastalConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "video", mode: "demo" }),
      });
      const coastalConv = ((await coastalConvRes.json()) as { conversation: { id: string } })
        .conversation;
      const coastalSnap = await runDemoPromptToArtifact(
        coastalConv.id,
        "Ocean waves crashing against sea cliffs",
        { expectPlanApproval: true },
      );
      assertSignedInternalUrl(coastalSnap.artifacts[0].files[0].url, "/api/demo/assets/coastal-video");

      const coastalPreview = await fetch(`${baseUrl}${coastalSnap.artifacts[0].files[0].url}`);
      assert.equal(coastalPreview.status, 200);
      const coastalPreviewBytes = new Uint8Array(await coastalPreview.arrayBuffer());
      assert.notDeepEqual(footballPreviewBytes, coastalPreviewBytes);

      const coastalDownload = await fetch(
        `${baseUrl}/api/media/download?conversationId=${coastalConv.id}&artifactId=${coastalSnap.artifacts[0].id}`,
        { headers: user.headers },
      );
      assert.equal(coastalDownload.status, 200);
      assert.match(
        coastalDownload.headers.get("content-disposition") ?? "",
        /^attachment; filename="creativeflow-demo-coastal-cliffs\.mp4"$/,
      );
      assert.deepEqual(new Uint8Array(await coastalDownload.arrayBuffer()), coastalPreviewBytes);

      // Drone-only prompt returns coastal sample
      const droneConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "video", mode: "demo" }),
      });
      const droneConv = ((await droneConvRes.json()) as { conversation: { id: string } }).conversation;
      const droneSnap = await runDemoPromptToArtifact(
        droneConv.id,
        "Drone shot gliding through morning mist",
        { expectPlanApproval: true },
      );
      assertSignedInternalUrl(droneSnap.artifacts[0].files[0].url, "/api/demo/assets/coastal-video");

      // 4. Sensible defaults for unrelated video and non-video prompts
      const unrelatedVidConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "video", mode: "demo" }),
      });
      const unrelatedVidConv = ((await unrelatedVidConvRes.json()) as {
        conversation: { id: string };
      }).conversation;
      const unrelatedVidSnap = await runDemoPromptToArtifact(
        unrelatedVidConv.id,
        "Create a smooth looping macro video of translucent glass spheres",
        { expectPlanApproval: true },
      );
      assertSignedInternalUrl(unrelatedVidSnap.artifacts[0].files[0].url, "/api/demo/assets/coastal-video");

      const unrelatedImgConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "general", mode: "demo" }),
      });
      const unrelatedImgConv = ((await unrelatedImgConvRes.json()) as {
        conversation: { id: string };
      }).conversation;
      const unrelatedImgSnap = await runDemoPromptToArtifact(
        unrelatedImgConv.id,
        "Minimalist ceramic bowl on slate table",
        { expectPlanApproval: true },
      );
      assertSignedInternalUrl(unrelatedImgSnap.artifacts[0].files[0].url, "/api/demo/assets/studio-mug");

      // 5. Existing allowlist and security checks remain enforced
      assert.equal(getDemoAssetByKey("football-video")?.filename, "demo-football.mp4");
      assert.equal(getDemoAssetByKey("../demo-football.mp4"), undefined);
      assert.equal(getDemoAssetByKey("demo-football.mp4"), undefined);

      const badKeyRes = await fetch(`${baseUrl}/api/demo/assets/demo-football.mp4`, {
        headers: user.headers,
      });
      assert.equal(badKeyRes.status, 404);

      const traversalRes = await fetch(`${baseUrl}/api/demo/assets/..%2Fassets%2Fdemo-football.mp4`, {
        headers: user.headers,
      });
      assert.equal(traversalRes.status, 404);

      const crossConvRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${coastalConv.id}&artifactId=${footballSnap.artifacts[0].id}`,
        { headers: user.headers },
      );
      assert.equal(crossConvRes.status, 404);

      await store.upsertArtifact(coastalConv.id, user.userId, {
        id: "tampered_football_art",
        kind: "media",
        mediaType: "video",
        files: [
          {
            role: "primary",
            url: "/api/demo/assets/football-video",
            mimeType: "video/mp4",
            urlExpiresAt: null,
          },
        ],
      });
      const unmappedRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${coastalConv.id}&artifactId=tampered_football_art`,
        { headers: user.headers },
      );
      assert.equal(unmappedRes.status, 403);

      // 6. Underspecified football prompt offers football clarification options before resolving to football sample
      const clarifyFootballConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "video", mode: "demo" }),
      });
      const clarifyFootballConv = ((await clarifyFootballConvRes.json()) as {
        conversation: { id: string };
      }).conversation;
      const clarifyMsgRes = await fetch(
        `${baseUrl}/api/conversations/${clarifyFootballConv.id}/messages`,
        {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Make a football video", askWhenAmbiguous: true }),
        },
      );
      assert.equal(clarifyMsgRes.status, 200);
      const clarifyFrames = parseSseFrames(await clarifyMsgRes.text());
      const clarifySnap = clarifyFrames[clarifyFrames.length - 1].data.snapshot as {
        responseId: string;
        pendingInputs: Array<{
          id: string;
          kind: string;
          questions: Array<{ id: string; options: Array<{ id: string; label: string }> }>;
        }>;
      };
      assert.equal(clarifySnap.pendingInputs[0]?.kind, "clarification");
      assert.equal(
        clarifySnap.pendingInputs[0]?.questions[0]?.options[0]?.id,
        "opt_stadium_floodlights",
      );

      const clarifyAnsRes = await fetch(
        `${baseUrl}/api/responses/${clarifySnap.responseId}/answer`,
        {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            inputRequestId: clarifySnap.pendingInputs[0].id,
            answer: {
              kind: "answers",
              answers: [
                {
                  questionId: clarifySnap.pendingInputs[0].questions[0].id,
                  selectedOptionIds: ["opt_stadium_floodlights"],
                },
              ],
            },
          }),
        },
      );
      assert.equal(clarifyAnsRes.status, 200);
      const clarifyPlanFrames = parseSseFrames(await clarifyAnsRes.text());
      const clarifyPlanSnap = clarifyPlanFrames[clarifyPlanFrames.length - 1].data.snapshot as {
        responseId: string;
        planSummary: string | null;
        pendingInputs: Array<{ id: string; kind: string }>;
      };
      assert.match(clarifyPlanSnap.planSummary ?? "", /Football Stadium Motion Video/);
      assert.equal(clarifyPlanSnap.pendingInputs[0]?.kind, "approval");

      const clarifyApproveRes = await fetch(
        `${baseUrl}/api/responses/${clarifyPlanSnap.responseId}/answer`,
        {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            inputRequestId: clarifyPlanSnap.pendingInputs[0].id,
            answer: { kind: "approval", decision: "approve" },
          }),
        },
      );
      assert.equal(clarifyApproveRes.status, 200);
      const clarifyApprovedFrames = parseSseFrames(await clarifyApproveRes.text());
      const clarifyDoneSnap = clarifyApprovedFrames[clarifyApprovedFrames.length - 1].data
        .snapshot as {
        status: string;
        artifacts: Array<{ files: Array<{ url: string }> }>;
      };
      assert.equal(clarifyDoneSnap.status, "completed");
      assertSignedInternalUrl(
        clarifyDoneSnap.artifacts[0].files[0].url,
        "/api/demo/assets/football-video",
      );
    },
    createDemoAgentService({ stepDelayMs: 5 }),
  );
});

test("General-purpose Demo Mode prompt interpretation handles unseen prompts, synonyms, image/video switches, and honest generic fallbacks", async () => {
  // 1. Direct evaluation of the 9 unseen benchmark prompts + synonyms & media-type requests
  const promptCases: Array<{
    prompt: string;
    expectedKey: string;
    expectedMediaType: "image" | "video";
    expectedGenericFallback: boolean;
  }> = [
    {
      prompt: "A futuristic city at night.",
      expectedKey: "cyberpunk-portrait",
      expectedMediaType: "image",
      expectedGenericFallback: false,
    },
    {
      prompt: "A golden retriever running through a park.",
      expectedKey: "neutral-placeholder",
      expectedMediaType: "image",
      expectedGenericFallback: true,
    },
    {
      prompt: "A chef preparing food in a restaurant.",
      expectedKey: "neutral-placeholder",
      expectedMediaType: "image",
      expectedGenericFallback: true,
    },
    {
      prompt: "A spaceship travelling through space.",
      expectedKey: "neutral-placeholder",
      expectedMediaType: "image",
      expectedGenericFallback: true,
    },
    {
      prompt: "A fashion model walking on a runway.",
      expectedKey: "cyberpunk-portrait",
      expectedMediaType: "image",
      expectedGenericFallback: false,
    },
    {
      prompt: "A waterfall in a tropical forest.",
      expectedKey: "coastal-video",
      expectedMediaType: "video",
      expectedGenericFallback: false,
    },
    {
      prompt: "A football match.",
      expectedKey: "football-video",
      expectedMediaType: "video",
      expectedGenericFallback: false,
    },
    {
      prompt: "An underwater coral reef.",
      expectedKey: "neutral-placeholder",
      expectedMediaType: "image",
      expectedGenericFallback: true,
    },
    {
      prompt: "An abstract colourful animation.",
      expectedKey: "coastal-video",
      expectedMediaType: "video",
      expectedGenericFallback: true,
    },
    // Synonyms & alternative phrasing
    {
      prompt: "Soccer game highlights in a packed arena",
      expectedKey: "football-video",
      expectedMediaType: "video",
      expectedGenericFallback: false,
    },
    {
      prompt: "Editorial streetwear lookbook on a wet neon alley",
      expectedKey: "cyberpunk-portrait",
      expectedMediaType: "image",
      expectedGenericFallback: false,
    },
    {
      prompt: "Stoneware espresso cup in warm golden sunset glow",
      expectedKey: "studio-mug-warm",
      expectedMediaType: "image",
      expectedGenericFallback: false,
    },
    {
      prompt: "A labrador puppy sprinting across a green lawn",
      expectedKey: "neutral-placeholder",
      expectedMediaType: "image",
      expectedGenericFallback: true,
    },
    {
      prompt: "An interstellar starship flying past a glowing nebula",
      expectedKey: "neutral-placeholder",
      expectedMediaType: "image",
      expectedGenericFallback: true,
    },
    {
      prompt: "A medieval clockwork owl perched on a crystal spire",
      expectedKey: "neutral-placeholder",
      expectedMediaType: "image",
      expectedGenericFallback: true,
    },
    // Explicit image vs video requests on same topics
    {
      prompt: "A photograph of a fashion model walking on a runway",
      expectedKey: "cyberpunk-portrait",
      expectedMediaType: "image",
      expectedGenericFallback: false,
    },
    {
      prompt: "A video of a fashion model walking on a runway",
      expectedKey: "coastal-video",
      expectedMediaType: "video",
      expectedGenericFallback: true,
    },
    {
      prompt: "A still image of coastal sea cliffs",
      expectedKey: "neutral-placeholder",
      expectedMediaType: "image",
      expectedGenericFallback: true,
    },
    {
      prompt: "A video of a ceramic coffee mug",
      expectedKey: "coastal-video",
      expectedMediaType: "video",
      expectedGenericFallback: true,
    },
  ];

  for (const tc of promptCases) {
    const result = matchDemoAsset(tc.prompt);
    assert.equal(result.asset.key, tc.expectedKey, `Asset key mismatch for "${tc.prompt}"`);
    assert.equal(
      result.asset.mediaType,
      tc.expectedMediaType,
      `MediaType mismatch for "${tc.prompt}"`,
    );
    assert.equal(
      result.isGenericFallback,
      tc.expectedGenericFallback,
      `Fallback flag mismatch for "${tc.prompt}"`,
    );
  }

  // 2. Full HTTP/SSE verification for honest generic fallback, multi-turn switching, preview, history, and download
  await withServer(
    {},
    undefined,
    async (baseUrl, _store, user) => {
      const convRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "general", mode: "demo" }),
      });
      assert.equal(convRes.status, 201);
      const { conversation } = (await convRes.json()) as { conversation: { id: string } };

      // Turn 1: Prompt with no suitable asset -> honest generic clarification & fallback
      const msg1 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "A golden retriever running through a park.",
          askWhenAmbiguous: true,
        }),
      });
      assert.equal(msg1.status, 200);
      const frames1 = parseSseFrames(await msg1.text());
      const clarify1 = frames1[frames1.length - 1].data.snapshot as {
        responseId: string;
        pendingInputs: Array<{
          id: string;
          kind: string;
          prompt: string;
          questions: Array<{ id: string; options: Array<{ id: string }> }>;
        }>;
      };
      assert.equal(clarify1.pendingInputs[0]?.kind, "clarification");
      assert.match(clarify1.pendingInputs[0]?.prompt ?? "", /neutral placeholder/i);

      // Select generic motion video placeholder during clarification
      const ans1 = await fetch(`${baseUrl}/api/responses/${clarify1.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: clarify1.pendingInputs[0].id,
          answer: {
            kind: "answers",
            answers: [
              {
                questionId: clarify1.pendingInputs[0].questions[0].id,
                selectedOptionIds: ["opt_generic_motion"],
              },
            ],
          },
        }),
      });
      const planFrames1 = parseSseFrames(await ans1.text());
      const planSnap1 = planFrames1[planFrames1.length - 1].data.snapshot as {
        responseId: string;
        planSummary: string | null;
        pendingInputs: Array<{ id: string; kind: string }>;
      };
      assert.match(planSnap1.planSummary ?? "", /Generic Demo Sample fallback/i);
      assert.equal(planSnap1.pendingInputs[0]?.kind, "approval");

      const approve1 = await fetch(`${baseUrl}/api/responses/${planSnap1.responseId}/answer`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          inputRequestId: planSnap1.pendingInputs[0].id,
          answer: { kind: "approval", decision: "approve" },
        }),
      });
      const doneFrames1 = parseSseFrames(await approve1.text());
      const done1 = doneFrames1[doneFrames1.length - 1].data.snapshot as {
        status: string;
        outputText: string;
        artifacts: Array<{
          id: string;
          mediaType: string;
          producedBy: string;
          isDemoSample: boolean;
          files: Array<{ url: string; mimeType: string }>;
        }>;
      };
      assert.equal(done1.status, "completed");
      assert.equal(done1.artifacts[0].isDemoSample, true);
      assert.equal(done1.artifacts[0].mediaType, "video");
      assertSignedInternalUrl(done1.artifacts[0].files[0].url, "/api/demo/assets/coastal-video");
      assert.match(done1.artifacts[0].producedBy, /^Generic Demo Sample \(No prompt match\)/);
      assert.match(done1.outputText, /No locally bundled Demo Sample matches/i);
      assert.match(done1.outputText, /not newly generated via fal\.ai/i);
      assert.doesNotMatch(done1.outputText, /user selected/i);

      // Turn 2: Switch subject completely to football match -> selects football-video
      const msg2 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "A football match.", askWhenAmbiguous: false }),
      });
      const frames2 = parseSseFrames(await msg2.text());
      const snap2 = frames2[frames2.length - 1].data.snapshot as typeof done1;
      assertSignedInternalUrl(snap2.artifacts[0].files[0].url, "/api/demo/assets/football-video");
      assert.equal(snap2.artifacts[0].mediaType, "video");

      // Turn 3: Switch subject & media type to fashion model on runway -> selects cyberpunk-portrait (image!)
      const msg3 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "A fashion model walking on a runway.",
          askWhenAmbiguous: false,
        }),
      });
      const frames3 = parseSseFrames(await msg3.text());
      const snap3 = frames3[frames3.length - 1].data.snapshot as typeof done1;
      assertSignedInternalUrl(snap3.artifacts[0].files[0].url, "/api/demo/assets/cyberpunk-portrait");
      assert.equal(snap3.artifacts[0].mediaType, "image");

      // Turn 4: Switch from image to video on a completely unsupported domain -> honest generic video fallback
      const msg4 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "An abstract colourful animation.",
          askWhenAmbiguous: false,
        }),
      });
      const frames4 = parseSseFrames(await msg4.text());
      const snap4 = frames4[frames4.length - 1].data.snapshot as typeof done1;
      assertSignedInternalUrl(snap4.artifacts[0].files[0].url, "/api/demo/assets/coastal-video");
      assert.equal(snap4.artifacts[0].mediaType, "video");
      assert.match(snap4.artifacts[0].producedBy, /^Generic Demo Sample \(No prompt match\)/);

      // Verify preview, conversation history, and download consistency for both matched & fallback artifacts
      const historyRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
        headers: user.headers,
      });
      assert.equal(historyRes.status, 200);
      const historyJson = (await historyRes.json()) as {
        conversation: {
          mode: string;
          messages: Array<{ role: string; snapshot?: typeof done1 }>;
        };
      };
      assert.equal(historyJson.conversation.mode, "demo");
      const assistantSnapshots = historyJson.conversation.messages
        .filter((m) => m.role === "assistant" && m.snapshot)
        .map((m) => m.snapshot!);
      assert.equal(getUrlPath(assistantSnapshots[1].artifacts[0].files[0].url), "/api/demo/assets/football-video");
      assert.equal(getUrlPath(assistantSnapshots[2].artifacts[0].files[0].url), "/api/demo/assets/cyberpunk-portrait");
      assert.equal(getUrlPath(assistantSnapshots[3].artifacts[0].files[0].url), "/api/demo/assets/coastal-video");

      const portraitPreview = await fetch(`${baseUrl}${snap3.artifacts[0].files[0].url}`);
      assert.equal(portraitPreview.status, 200);
      const portraitDownload = await fetch(
        `${baseUrl}/api/media/download?conversationId=${conversation.id}&artifactId=${snap3.artifacts[0].id}`,
        { headers: user.headers },
      );
      assert.equal(portraitDownload.status, 200);
      assert.match(
        portraitDownload.headers.get("content-disposition") ?? "",
        /^attachment; filename="creativeflow-demo-tokyo-portrait\.jpg"$/,
      );
      assert.deepEqual(
        new Uint8Array(await portraitDownload.arrayBuffer()),
        new Uint8Array(await portraitPreview.arrayBuffer()),
      );

      // Turn 5 -> Turn 6 -> Turn 7: mug lighting follow-up and image-to-video format switch
      const msg5 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Make a ceramic coffee mug", askWhenAmbiguous: false }),
      });
      const snap5 = (parseSseFrames(await msg5.text()).at(-1)?.data.snapshot ?? {}) as typeof done1;
      assertSignedInternalUrl(snap5.artifacts[0].files[0].url, "/api/demo/assets/studio-mug");

      const msg6 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Make the lighting warmer with golden sunset glow",
          askWhenAmbiguous: false,
        }),
      });
      const snap6 = (parseSseFrames(await msg6.text()).at(-1)?.data.snapshot ?? {}) as typeof done1;
      assertSignedInternalUrl(snap6.artifacts[0].files[0].url, "/api/demo/assets/studio-mug-warm");

      const msg7 = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Turn this into a video",
          askWhenAmbiguous: false,
        }),
      });
      const snap7 = (parseSseFrames(await msg7.text()).at(-1)?.data.snapshot ?? {}) as typeof done1;
      assert.equal(snap7.artifacts[0].mediaType, "video");
      assertSignedInternalUrl(snap7.artifacts[0].files[0].url, "/api/demo/assets/coastal-video");
      assert.match(snap7.artifacts[0].producedBy, /^Generic Demo Sample \(No prompt match\)/);
    },
    createDemoAgentService({ stepDelayMs: 5 }),
  );
});

test("Demo Mode prevents studio-mug fallback across diverse categories, aligns Creative Plan with neutral placeholder/samples, and supports multi-turn switching", async () => {
  const unmatchedPrompts: Array<{ prompt: string; expectedCategory: string }> = [
    { prompt: "Golden retriever in a park", expectedCategory: "Animals & Pets" },
    { prompt: "Luxury wristwatch", expectedCategory: "Luxury Product Photography" },
    {
      prompt: "Luxury wristwatch studio product photo on marble",
      expectedCategory: "Luxury Product Photography",
    },
    { prompt: "Fantasy castle", expectedCategory: "Fantasy & Architecture" },
    { prompt: "Anime explorer", expectedCategory: "Anime & Character Illustration" },
    {
      prompt: "Anime cyberpunk explorer in neon city",
      expectedCategory: "Anime & Character Illustration",
    },
    { prompt: "Coffee shop promotional poster", expectedCategory: "Marketing & Promotional Poster" },
    {
      prompt: "Image background replacement",
      expectedCategory: "Image Editing & Background Replacement",
    },
    { prompt: "Watercolor transformation", expectedCategory: "Artistic Style Transfer" },
  ];

  for (const tc of unmatchedPrompts) {
    const match = matchDemoAsset(tc.prompt);
    assert.equal(match.asset.key, "neutral-placeholder", `Expected neutral placeholder for "${tc.prompt}"`);
    assert.equal(match.asset.mediaType, "image");
    assert.equal(match.isGenericFallback, true);
    assert.equal(match.categoryLabel, tc.expectedCategory);
    assert.notEqual(match.asset.key, "studio-mug");
  }

  // Distinct bundled categories select their matching real samples without falling back to mug
  const matchedPrompts: Array<{ prompt: string; expectedKey: string; expectedCategory: string }> = [
    {
      prompt: "Studio ceramic mug on travertine",
      expectedKey: "studio-mug",
      expectedCategory: "Beverage & Ceramic Drinkware",
    },
    {
      prompt: "Steaming espresso cup in warm golden sunset glow",
      expectedKey: "studio-mug-warm",
      expectedCategory: "Beverage & Ceramic Drinkware",
    },
    {
      prompt: "Editorial portrait",
      expectedKey: "cyberpunk-portrait",
      expectedCategory: "Editorial Portrait & Urban Cyberpunk",
    },
    {
      prompt: "Night street portrait",
      expectedKey: "cyberpunk-portrait",
      expectedCategory: "Editorial Portrait & Urban Cyberpunk",
    },
    {
      prompt: "Drone footage",
      expectedKey: "coastal-video",
      expectedCategory: "Coastal & Nature Motion Video",
    },
    {
      prompt: "Football match highlights",
      expectedKey: "football-video",
      expectedCategory: "Sports & Stadium Motion Video",
    },
  ];

  for (const tc of matchedPrompts) {
    const match = matchDemoAsset(tc.prompt);
    assert.equal(match.asset.key, tc.expectedKey, `Expected ${tc.expectedKey} for "${tc.prompt}"`);
    assert.equal(match.isGenericFallback, false);
    assert.equal(match.categoryLabel, tc.expectedCategory);
  }

  await withServer(
    {},
    undefined,
    async (baseUrl, _store, user) => {
      // Test full prompt -> clarification -> Creative Plan -> approval -> artifact preview/download across all 7 categories
      for (const tc of unmatchedPrompts.filter((p) =>
        [
          "Golden retriever in a park",
          "Luxury wristwatch",
          "Fantasy castle",
          "Anime explorer",
          "Coffee shop promotional poster",
          "Image background replacement",
          "Watercolor transformation",
        ].includes(p.prompt),
      )) {
        const convRes = await fetch(`${baseUrl}/api/conversations`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ categoryHint: "image", mode: "demo" }),
        });
        assert.equal(convRes.status, 201);
        const { conversation } = (await convRes.json()) as { conversation: { id: string } };

        const msgRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: tc.prompt, askWhenAmbiguous: true }),
        });
        assert.equal(msgRes.status, 200);
        const msgFrames = parseSseFrames(await msgRes.text());
        const clarifySnap = msgFrames[msgFrames.length - 1].data.snapshot as {
          responseId: string;
          pendingInputs: Array<{
            id: string;
            kind: string;
            questions: Array<{ id: string; options: Array<{ id: string }> }>;
          }>;
        };
        assert.equal(clarifySnap.pendingInputs[0]?.kind, "clarification");
        assert.equal(
          clarifySnap.pendingInputs[0]?.questions[0]?.options[0]?.id,
          "opt_generic_still",
        );

        const ansRes = await fetch(`${baseUrl}/api/responses/${clarifySnap.responseId}/answer`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            inputRequestId: clarifySnap.pendingInputs[0].id,
            answer: {
              kind: "answers",
              answers: [
                {
                  questionId: clarifySnap.pendingInputs[0].questions[0].id,
                  selectedOptionIds: ["opt_generic_still"],
                },
              ],
            },
          }),
        });
        assert.equal(ansRes.status, 200);
        const planFrames = parseSseFrames(await ansRes.text());
        const planSnap = planFrames[planFrames.length - 1].data.snapshot as {
          responseId: string;
          planSummary: string | null;
          pendingInputs: Array<{ id: string; kind: string }>;
        };
        assert.match(planSnap.planSummary ?? "", new RegExp(`Category: ${tc.expectedCategory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
        assert.match(planSnap.planSummary ?? "", /Neutral Demo Placeholder/);
        assert.match(
          planSnap.planSummary ?? "",
          /No matching bundled Demo Sample was available\. A neutral placeholder is shown instead\./,
        );
        assert.doesNotMatch(planSnap.planSummary ?? "", /user selected/i);
        assert.doesNotMatch(planSnap.planSummary ?? "", /Selected direction:\s*Neutral still image placeholder/i);
        assert.equal(planSnap.pendingInputs[0]?.kind, "approval");

        const approveRes = await fetch(`${baseUrl}/api/responses/${planSnap.responseId}/answer`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            inputRequestId: planSnap.pendingInputs[0].id,
            answer: { kind: "approval", decision: "approve" },
          }),
        });
        assert.equal(approveRes.status, 200);
        const doneFrames = parseSseFrames(await approveRes.text());
        const doneSnap = doneFrames[doneFrames.length - 1].data.snapshot as {
          status: string;
          isDemo: boolean;
          provider: string;
          outputText: string;
          planSummary: string | null;
          artifacts: Array<{
            id: string;
            mediaType: string;
            isDemoSample: boolean;
            isDemoPlaceholder?: boolean;
            demoCategory?: string;
            producedBy: string;
            files: Array<{ url: string; mimeType: string }>;
          }>;
        };

        assert.equal(doneSnap.status, "completed");
        assert.equal(doneSnap.isDemo, true);
        assert.equal(doneSnap.provider, "demo");
        assert.match(
          doneSnap.outputText,
          /No matching bundled Demo Sample was available\. A neutral placeholder is shown instead\./,
        );
        assert.match(doneSnap.outputText, /not a generated AI image/i);
        assert.doesNotMatch(doneSnap.outputText, /user selected/i);
        assert.match(
          doneSnap.planSummary ?? "",
          /No matching bundled Demo Sample was available\. A neutral placeholder is shown instead\./,
        );
        assert.doesNotMatch(doneSnap.planSummary ?? "", /user selected/i);
        assert.equal(doneSnap.artifacts[0].isDemoSample, true);
        assert.equal(doneSnap.artifacts[0].isDemoPlaceholder, true);
        assert.equal(doneSnap.artifacts[0].demoCategory, tc.expectedCategory);
        assert.equal(doneSnap.artifacts[0].producedBy, `Neutral Demo Placeholder · ${tc.expectedCategory}`);
        assertSignedInternalUrl(
          doneSnap.artifacts[0].files[0].url,
          "/api/demo/assets/neutral-placeholder",
        );
        assert.equal(doneSnap.artifacts[0].files[0].mimeType, "image/svg+xml");

        // Verify signed preview endpoint serves the SVG placeholder (not JPEG mug) and download matches
        const previewRes = await fetch(`${baseUrl}${doneSnap.artifacts[0].files[0].url}`);
        assert.equal(previewRes.status, 200);
        assert.match(previewRes.headers.get("content-type") ?? "", /^image\/svg\+xml/);
        const svgBody = await previewRes.text();
        assert.match(svgBody, /NEUTRAL PLACEHOLDER/);

        const dlRes = await fetch(
          `${baseUrl}/api/media/download?conversationId=${conversation.id}&artifactId=${doneSnap.artifacts[0].id}`,
          { headers: user.headers },
        );
        assert.equal(dlRes.status, 200);
        assert.match(
          dlRes.headers.get("content-disposition") ?? "",
          /^attachment; filename="creativeflow-demo-neutral-placeholder\.svg"$/,
        );
      }

      // Single conversation switching across mug -> cyberpunk -> image background replacement -> watercolor transformation
      // must NOT stay stuck on mug or portrait
      const multiConvRes = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { ...user.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ categoryHint: "general", mode: "demo" }),
      });
      const { conversation: multiConv } = (await multiConvRes.json()) as { conversation: { id: string } };

      const turnChecks = [
        {
          prompt: "Minimalist ceramic mug",
          expectedUrl: "/api/demo/assets/studio-mug",
          expectedCategory: "Beverage & Ceramic Drinkware",
        },
        {
          prompt: "Image background replacement",
          expectedUrl: "/api/demo/assets/neutral-placeholder",
          expectedCategory: "Image Editing & Background Replacement",
        },
        {
          prompt: "Editorial portrait",
          expectedUrl: "/api/demo/assets/cyberpunk-portrait",
          expectedCategory: "Editorial Portrait & Urban Cyberpunk",
        },
        {
          prompt: "Watercolor transformation",
          expectedUrl: "/api/demo/assets/neutral-placeholder",
          expectedCategory: "Artistic Style Transfer",
        },
        {
          prompt: "Coffee shop promotional poster",
          expectedUrl: "/api/demo/assets/neutral-placeholder",
          expectedCategory: "Marketing & Promotional Poster",
        },
      ];

      for (const step of turnChecks) {
        const res = await fetch(`${baseUrl}/api/conversations/${multiConv.id}/messages`, {
          method: "POST",
          headers: { ...user.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: step.prompt, askWhenAmbiguous: false }),
        });
        assert.equal(res.status, 200);
        const frames = parseSseFrames(await res.text());
        let snap = frames[frames.length - 1].data.snapshot as {
          responseId: string;
          status: string;
          planSummary: string | null;
          pendingInputs: Array<{ id: string; kind: string }>;
          artifacts: Array<{
            demoCategory?: string;
            files: Array<{ url: string }>;
          }>;
        };
        if (snap.pendingInputs[0]?.kind === "approval") {
          const appRes = await fetch(`${baseUrl}/api/responses/${snap.responseId}/answer`, {
            method: "POST",
            headers: { ...user.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              inputRequestId: snap.pendingInputs[0].id,
              answer: { kind: "approval", decision: "approve" },
            }),
          });
          const appFrames = parseSseFrames(await appRes.text());
          snap = appFrames[appFrames.length - 1].data.snapshot as typeof snap;
        }
        assert.equal(snap.status, "completed");
        assertSignedInternalUrl(snap.artifacts[0].files[0].url, step.expectedUrl);
        assert.equal(snap.artifacts[0].demoCategory, step.expectedCategory);
        if (snap.planSummary) {
          assert.match(
            snap.planSummary,
            new RegExp(`Category: ${step.expectedCategory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
          );
        }
      }
    },
    createDemoAgentService({ stepDelayMs: 5 }),
  );
});
