import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { AgentClient } from "@fal-ai/client";
import { createApp } from "../src/app.js";
import { createAuthService } from "../src/services/authService.js";
import { createCloudflareImageService } from "../src/services/cloudflareImage.js";
import { createDemoAgentService } from "../src/services/demoAgent.js";
import { createFalAgentService } from "../src/services/falAgent.js";
import { InMemoryAuthStore, InMemoryConversationStore } from "../src/services/sessionStore.js";
import { assertSignedInternalUrl, seedAndLoginTestEvaluator } from "./testHelpers.js";

const VALID_PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
const VALID_MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00,
]);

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

test("POST /api/media/upload validates media bytes, serves previews with Range support, and enforces session ownership", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const app = createApp({
    store,
    authStore,
    authService,
    agentService: createFalAgentService(() => ({}) as unknown as AgentClient),
    cloudflareService: null,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
    rateLimitConfig: { uploadMax: 100, apiMax: 500 },
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    const convA = await store.create(user.userId, { categoryHint: "image", mode: "live" });
    const convB = await store.create(user.userId, { categoryHint: "image", mode: "live" });

    // Reject unrecognized executable/text payloads
    const badRes = await fetch(`${baseUrl}/api/media/upload?conversationId=${convA.id}`, {
      method: "POST",
      headers: {
        ...user.headers,
        "Content-Type": "image/png",
        "X-Filename": "fake.png",
      },
      body: Buffer.from("<script>alert(1)</script>"),
    });
    assert.equal(badRes.status, 415);

    // Upload valid PNG image
    const pngUploadRes = await fetch(`${baseUrl}/api/media/upload?conversationId=${convA.id}`, {
      method: "POST",
      headers: {
        ...user.headers,
        "Content-Type": "image/png",
        "X-Filename": encodeURIComponent("../reference mug.png"),
      },
      body: VALID_PNG_BYTES,
    });
    assert.equal(pngUploadRes.status, 201);
    const pngJson = (await pngUploadRes.json()) as {
      attachment: {
        id: string;
        kind: string;
        mediaType: string;
        mimeType: string;
        label: string;
        previewUrl: string;
      };
    };
    assert.equal(pngJson.attachment.kind, "upload");
    assert.equal(pngJson.attachment.mediaType, "image");
    assert.equal(pngJson.attachment.mimeType, "image/png");
    assert.equal(pngJson.attachment.label, "reference_mug.png");
    assertSignedInternalUrl(
      pngJson.attachment.previewUrl,
      `/api/media/uploads/${convA.id}/${pngJson.attachment.id}`,
    );

    // Signed preview URL works cleanly without Authorization header
    const previewRes = await fetch(`${baseUrl}${pngJson.attachment.previewUrl}`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.headers.get("content-type"), "image/png");
    assert.equal(previewRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(previewRes.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.deepEqual(new Uint8Array(await previewRes.arrayBuffer()), VALID_PNG_BYTES);

    // Cross-conversation upload preview blocked
    const crossRes = await fetch(
      `${baseUrl}/api/media/uploads/${convB.id}/${pngJson.attachment.id}`,
      { headers: user.headers },
    );
    assert.equal(crossRes.status, 404);

    // Upload valid MP4 video and verify Range request support
    const mp4UploadRes = await fetch(`${baseUrl}/api/media/upload?conversationId=${convA.id}`, {
      method: "POST",
      headers: {
        ...user.headers,
        "Content-Type": "video/mp4",
        "X-Filename": "clip.mp4",
      },
      body: VALID_MP4_BYTES,
    });
    assert.equal(mp4UploadRes.status, 201);
    const mp4Json = (await mp4UploadRes.json()) as {
      attachment: { mediaType: string; mimeType: string; previewUrl: string };
    };
    assert.equal(mp4Json.attachment.mediaType, "video");
    assert.equal(mp4Json.attachment.mimeType, "video/mp4");

    const rangeRes = await fetch(`${baseUrl}${mp4Json.attachment.previewUrl}`, {
      headers: { Range: "bytes=0-7" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-7/${VALID_MP4_BYTES.byteLength}`);
    assert.deepEqual(new Uint8Array(await rangeRes.arrayBuffer()), VALID_MP4_BYTES.subarray(0, 8));

    // Deleting conversation clears uploaded files
    const delRes = await fetch(`${baseUrl}/api/conversations/${convA.id}`, {
      method: "DELETE",
      headers: user.headers,
    });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${baseUrl}${pngJson.attachment.previewUrl}`);
    assert.equal(afterDel.status, 404);

    // Oversized upload exceeding limit (53 MiB) returns 413 MEDIA_TOO_LARGE
    const oversizeConv = await store.create(user.userId, { categoryHint: "image", mode: "live" });
    const oversizedPayload = Buffer.alloc(53 * 1024 * 1024);
    oversizedPayload.set(VALID_PNG_BYTES, 0);
    const oversizeRes = await fetch(`${baseUrl}/api/media/upload?conversationId=${oversizeConv.id}`, {
      method: "POST",
      headers: {
        ...user.headers,
        "Content-Type": "image/png",
        "X-Filename": "huge.png",
      },
      body: oversizedPayload,
    });
    assert.equal(oversizeRes.status, 413);
    const oversizeJson = (await oversizeRes.json()) as { error: { code: string } };
    assert.equal(oversizeJson.error.code, "MEDIA_TOO_LARGE");
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("Uploaded image and artifact editing uses only authorized edit models and blocks live video editing", async () => {
  const store = new InMemoryConversationStore();
  const uploadedBlobs: Array<{ type: string; size: number }> = [];
  const subscribeCalls: Array<{ endpointId: string; input: Record<string, unknown> }> = [];
  let agentCreateCalls = 0;
  let uploadCounter = 0;

  const mockAgent = {
    conversations: {
      create: async () => ({ id: "fal_conv_edit", title: null, active_response_ids: [] }),
    },
    responses: {
      create: async () => {
        agentCreateCalls += 1;
        throw new Error("Agent responses.create must not be used for uploaded-image or blocked video edits");
      },
    },
  } as unknown as AgentClient;

  const agentService = createFalAgentService(
    () => mockAgent,
    () => async (blob: Blob) => {
      uploadCounter += 1;
      uploadedBlobs.push({ type: blob.type, size: blob.size });
      return `https://v3.fal.media/uploads/file_${uploadCounter}`;
    },
    () => async (endpointId, options) => {
      subscribeCalls.push({ endpointId, input: options.input });
      const idx = subscribeCalls.length;
      return {
        requestId: `req_edit_${idx}`,
        data: {
          images: [
            {
              url: `https://v3b.fal.media/files/edited/out_${idx}.png`,
              content_type: "image/png",
            },
          ],
        },
      };
    },
  );

  const cloudflareService = createCloudflareImageService({
    accountId: "cf_acct_edit_1",
    apiToken: "cf_tok_edit_1",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          success: true,
          result: { image: Buffer.from(VALID_PNG_BYTES).toString("base64") },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });

  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });

  const app = createApp({
    store,
    authStore,
    authService,
    agentService,
    cloudflareService,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
    rateLimitConfig: { generationMax: 100, uploadMax: 100, apiMax: 500 },
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    // 1. Create live conversation (auto defaults to Cloudflare for text-to-image)
    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "image", mode: "live" }),
    });
    assert.equal(convRes.status, 201);
    const { conversation } = (await convRes.json()) as { conversation: { id: string } };

    // Generate Turn 1 image with Cloudflare
    const cfMsg = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "A ceramic mug" }),
    });
    const cfFrames = parseSseFrames(await cfMsg.text());
    const cfDone = cfFrames[cfFrames.length - 1].data.snapshot as {
      artifacts: Array<{ id: string }>;
    };
    const cfArtifactId = cfDone.artifacts[0].id;

    // 2. Upload user PNG & MP4 files
    const imgUp = await fetch(`${baseUrl}/api/media/upload?conversationId=${conversation.id}`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "image/png", "X-Filename": "mug.png" },
      body: VALID_PNG_BYTES,
    });
    const imgAttachment = ((await imgUp.json()) as { attachment: { id: string } }).attachment;

    const vidUp = await fetch(`${baseUrl}/api/media/upload?conversationId=${conversation.id}`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "video/mp4", "X-Filename": "scene.mp4" },
      body: VALID_MP4_BYTES,
    });
    const vidAttachment = ((await vidUp.json()) as { attachment: { id: string } }).attachment;

    // Explicit provider="cloudflare" with attachments fails safely (no silent drop or demo fallback)
    const cfRejectRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Change background to forest",
        provider: "cloudflare",
        attachments: [{ kind: "upload", id: imgAttachment.id }],
      }),
    });
    assert.equal(cfRejectRes.status, 400);
    const cfRejectJson = (await cfRejectRes.json()) as { error: { code: string } };
    assert.equal(cfRejectJson.error.code, "CLOUDFLARE_UNSUPPORTED_EDIT");

    // Unauthorized edit model is rejected before uploading or calling fal
    const badModelRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Change background to forest",
        falModel: "google/nano-banana-3/edit",
        attachments: [{ kind: "upload", id: imgAttachment.id }],
      }),
    });
    assert.equal(badModelRes.status, 400);
    const badModelJson = (await badModelRes.json()) as { error: { code: string } };
    assert.equal(badModelJson.error.code, "FAL_MODEL_NOT_AUTHORIZED");
    assert.equal(uploadedBlobs.length, 0);
    assert.equal(subscribeCalls.length, 0);

    // 3. Edit using uploaded image + Cloudflare artifact in "auto" mode -> defaults to google/nano-banana-2.1/edit
    const editRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Combine both styles on marble",
        aspectRatio: "1:1",
        attachments: [
          { kind: "upload", id: imgAttachment.id },
          { kind: "artifact", id: cfArtifactId, fileIndex: 0 },
        ],
      }),
    });
    assert.equal(editRes.status, 200);
    const editFrames = parseSseFrames(await editRes.text());
    const editDone = editFrames[editFrames.length - 1].data.snapshot as {
      artifacts: Array<{ id: string; producedBy: string }>;
    };
    assert.equal(editFrames[editFrames.length - 1].event, "done");
    assert.equal(editDone.artifacts[0].producedBy, "google/nano-banana-2.1/edit");

    assert.equal(uploadedBlobs.length, 2);
    assert.equal(subscribeCalls.length, 1);
    assert.equal(subscribeCalls[0].endpointId, "google/nano-banana-2.1/edit");
    assert.deepEqual(subscribeCalls[0].input, {
      prompt: "Combine both styles on marble",
      image_urls: ["https://v3.fal.media/uploads/file_1", "https://v3.fal.media/uploads/file_2"],
      num_images: 1,
      resolution: "1K",
      aspect_ratio: "1:1",
    });

    // 4. Follow-up referencing edited fal artifact + cached upload using openai/gpt-image-2/edit
    const editedArtifactId = editDone.artifacts[0].id;
    const reuseRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Make the mug darker",
        falModel: "openai/gpt-image-2/edit",
        aspectRatio: "4:3",
        attachments: [
          { kind: "artifact", id: editedArtifactId, fileIndex: 0 },
          { kind: "upload", id: imgAttachment.id },
        ],
      }),
    });
    assert.equal(reuseRes.status, 200);
    const reuseFrames = parseSseFrames(await reuseRes.text());
    const reuseDone = reuseFrames[reuseFrames.length - 1].data.snapshot as {
      artifacts: Array<{ producedBy: string }>;
    };
    assert.equal(reuseDone.artifacts[0].producedBy, "openai/gpt-image-2/edit");

    // Re-using uploaded image did not trigger a duplicate upload
    assert.equal(uploadedBlobs.length, 2);
    assert.equal(subscribeCalls.length, 2);
    assert.equal(subscribeCalls[1].endpointId, "openai/gpt-image-2/edit");
    assert.deepEqual(subscribeCalls[1].input, {
      prompt: "Make the mug darker",
      image_urls: [
        "https://v3b.fal.media/files/edited/out_1.png",
        "https://v3.fal.media/uploads/file_1",
      ],
      num_images: 1,
      image_size: "landscape_4_3",
    });

    // 5. Video upload attachment is blocked in Live Mode (Version 2 / Coming Soon) without invoking fal
    const videoEditRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Overlay the edited mug onto the video clip",
        attachments: [
          { kind: "artifact", id: editedArtifactId, fileIndex: 0 },
          { kind: "upload", id: vidAttachment.id },
        ],
      }),
    });
    assert.equal(videoEditRes.status, 403);
    const videoErr = (await videoEditRes.json()) as { error: { code: string } };
    assert.equal(videoErr.error.code, "FAL_VIDEO_NOT_AUTHORIZED");
    assert.equal(agentCreateCalls, 0);
    assert.equal(subscribeCalls.length, 2);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});

test("PATCH /api/conversations/:id updates empty video conversation with uploaded image to image category cleanly", async () => {
  const store = new InMemoryConversationStore();
  const authStore = new InMemoryAuthStore();
  const authService = createAuthService({ store: authStore, bcryptRounds: 4 });
  const subscribeCalls: string[] = [];

  const mockAgent = {
    conversations: {
      create: async () => ({ id: "fal_conv_patch", title: null, active_response_ids: [] }),
    },
  } as unknown as AgentClient;

  const agentService = createFalAgentService(
    () => mockAgent,
    () => async () => "https://v3.fal.media/uploads/patched_img.png",
    () => async (endpointId) => {
      subscribeCalls.push(endpointId);
      return {
        requestId: "req_patch_edit",
        data: {
          images: [{ url: "https://v3b.fal.media/files/edited/patched_out.png", content_type: "image/png" }],
        },
      };
    },
  );

  const app = createApp({
    store,
    authStore,
    authService,
    agentService,
    cloudflareService: null,
    demoAgentService: createDemoAgentService({ stepDelayMs: 5 }),
    rateLimitConfig: { generationMax: 100, uploadMax: 100, apiMax: 500 },
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const user = await seedAndLoginTestEvaluator({ baseUrl, authStore, authService });
    // 1. Create empty Video Studio conversation and upload an image
    const createRes = await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "video", mode: "live" }),
    });
    assert.equal(createRes.status, 201);
    const { conversation } = (await createRes.json()) as { conversation: { id: string } };

    const uploadRes = await fetch(`${baseUrl}/api/media/upload?conversationId=${conversation.id}`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "image/png", "X-Filename": "sketch.png" },
      body: VALID_PNG_BYTES,
    });
    assert.equal(uploadRes.status, 201);
    const { attachment } = (await uploadRes.json()) as { attachment: { id: string } };

    // 2. While categoryHint is still video, message submission stays blocked
    const blockedRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Turn sketch into product photo",
        attachments: [{ kind: "upload", id: attachment.id }],
      }),
    });
    assert.equal(blockedRes.status, 403);
    assert.equal(subscribeCalls.length, 0);

    // 3. Switching empty conversation to image preserves the uploaded attachment
    const patchRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
      method: "PATCH",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "image" }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as { conversation: { categoryHint: string } };
    assert.equal(patchJson.conversation.categoryHint, "image");

    const editRes = await fetch(`${baseUrl}/api/conversations/${conversation.id}/messages`, {
      method: "POST",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Turn sketch into product photo",
        attachments: [{ kind: "upload", id: attachment.id }],
      }),
    });
    assert.equal(editRes.status, 200);
    const frames = parseSseFrames(await editRes.text());
    assert.equal(frames[frames.length - 1].event, "done");
    assert.deepEqual(subscribeCalls, ["google/nano-banana-2.1/edit"]);

    // 4. PATCH on non-empty conversation is rejected safely
    const nonEmptyPatch = await fetch(`${baseUrl}/api/conversations/${conversation.id}`, {
      method: "PATCH",
      headers: { ...user.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ categoryHint: "video" }),
    });
    assert.equal(nonEmptyPatch.status, 409);
  } finally {
    (app.locals.dispose as (() => void) | undefined)?.();
    server.close();
  }
});
