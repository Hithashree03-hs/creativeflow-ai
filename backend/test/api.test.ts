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
  createFalAgentService,
  getFalAgentClientForKey,
} from "../src/services/falAgent.js";
import { InMemoryConversationStore } from "../src/services/sessionStore.js";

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
  run?: (baseUrl: string, store: InMemoryConversationStore) => Promise<void>,
) {
  const store = new InMemoryConversationStore();
  const mockAgent = agentOverrides as unknown as AgentClient;
  const agentService = createFalAgentService(() => mockAgent);
  const app = createApp({ store, agentService, fetchImpl });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    if (run) {
      await run(baseUrl, store);
    }
  } finally {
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

test("GET /api/health returns service status without exposing credentials", async () => {
  await withServer({}, undefined, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(json.status, "ok");
    assert.equal(json.service, "creativeflow-backend");
    assert.equal(typeof json.falConfigured, "boolean");
    assert.equal("falKey" in json, false);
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
    async (baseUrl) => {
      const invalid = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "" }),
      });
      assert.equal(invalid.status, 400);

      const created = await fetch(`${baseUrl}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Product Shoot", categoryHint: "image" }),
      });
      assert.equal(created.status, 201);
      const { conversation } = (await created.json()) as { conversation: { id: string; title: string } };
      assert.equal(conversation.title, "Product Shoot");

      const listRes = await fetch(`${baseUrl}/api/conversations`);
      assert.equal(listRes.status, 200);
      const { conversations } = (await listRes.json()) as { conversations: Array<{ id: string }> };
      assert.equal(conversations.length, 1);
      assert.equal(conversations[0].id, conversation.id);

      const delRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
        method: "DELETE",
      });
      assert.equal(delRes.status, 200);

      const missingRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`);
      assert.equal(missingRes.status, 404);
    },
  );
});

test("Missing FAL_KEY fails safely with 503 FAL_KEY_MISSING", async () => {
  const store = new InMemoryConversationStore();
  const missingKeyAgentService = createFalAgentService(() => getFalAgentClientForKey(undefined));
  const app = createApp({ store, agentService: missingKeyAgentService });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const conv = store.create({ categoryHint: "image" });

    const msgRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Generate a ceramic mug" }),
    });
    assert.equal(msgRes.status, 503);
    const errJson = (await msgRes.json()) as { error: { code: string } };
    assert.equal(errJson.error.code, "FAL_KEY_MISSING");
  } finally {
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
    async (baseUrl) => {
      const okRes = await fetch(`${baseUrl}/api/health/agent`);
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
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/health/agent`);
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
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/health/agent`);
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
    async (baseUrl, store) => {
      const conv = store.create({ categoryHint: "image" });

      // Empty prompt validation
      const badRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "   " }),
      });
      assert.equal(badRes.status, 400);

      // Turn 1: initial generation
      const res1 = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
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
        headers: { "Content-Type": "application/json" },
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
        headers: { "Content-Type": "application/json" },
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
    async (baseUrl, store) => {
      const conv = store.create({ categoryHint: "video" });
      const msgRes = await fetch(`${baseUrl}/api/conversations/${conv.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Make a coastal video", askWhenAmbiguous: true }),
      });
      assert.equal(msgRes.status, 200);
      const frames = parseSseFrames(await msgRes.text());
      assert.equal(frames[frames.length - 1].event, "done");

      // Empty clarification answer rejected cleanly
      const badAnsRes = await fetch(`${baseUrl}/api/responses/resp_clarify/answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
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
        headers: { "Content-Type": "application/json" },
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
        headers: { "Content-Type": "application/json" },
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
    async (baseUrl, store) => {
      const convA = store.create({ categoryHint: "image" });
      const convB = store.create({ categoryHint: "image" });

      store.upsertArtifact(convA.id, {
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

      store.upsertArtifact(convA.id, {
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

      store.upsertArtifact(convA.id, {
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

      store.upsertArtifact(convA.id, {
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
      );
      assert.equal(crossRes.status, 404);

      // Unsafe host/protocol blocked
      const badHostRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=art_bad_host`,
      );
      assert.equal(badHostRes.status, 403);

      // URLs embedding userinfo credentials blocked
      const userinfoRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=art_userinfo_host`,
      );
      assert.equal(userinfoRes.status, 403);

      // Valid download succeeds with safe attachment headers
      const okRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=art_valid`,
      );
      assert.equal(okRes.status, 200);
      assert.match(okRes.headers.get("content-disposition") ?? "", /^attachment; filename="creativeflow-art_valid\.png"$/);
      assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
      const downloaded = new Uint8Array(await okRes.arrayBuffer());
      assert.deepEqual(downloaded, validPngBytes);

      // Expired URL triggers artifact refresh before download
      const refreshedRes = await fetch(
        `${baseUrl}/api/media/download?conversationId=${convA.id}&artifactId=art_expired`,
      );
      assert.equal(refreshedRes.status, 200);
    },
  );
});
