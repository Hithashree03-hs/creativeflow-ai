import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { resolveMediaUrl } from "../services/api";

function createSseStream(events: Array<{ event: string; data: unknown }>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const payload = events
    .map((evt) => `event: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`)
    .join("");

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("CreativeFlow AI StudioPage (isolated UI tests)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders welcome screen, example prompts, FAL_KEY warning, and responsive navigation", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: false,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/conversations")) {
        return jsonResponse({
          conversations: [
            {
              id: "conv_recent_1",
              falConversationId: "fal_1",
              title: "Saved Ceramic Mug",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 2,
              lastMessagePreview: "Blue ceramic mug",
              activeResponseId: null,
            },
          ],
        });
      }
      if (url.includes("/api/conversations/conv_recent_1")) {
        return jsonResponse({
          conversation: {
            id: "conv_recent_1",
            falConversationId: "fal_1",
            title: "Saved Ceramic Mug",
            categoryHint: "image",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [
              {
                id: "u1",
                role: "user",
                text: "Blue ceramic mug",
                createdAt: new Date().toISOString(),
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    expect(await screen.findByText("Describe what you want to create.")).toBeInTheDocument();
    expect(screen.getByText("FAL_KEY is not configured yet")).toBeInTheDocument();

    // Clicking an example prompt populates the composer
    fireEvent.click(screen.getByText("Studio Product Photography"));
    const input = screen.getByLabelText("Creative prompt") as HTMLTextAreaElement;
    expect(input.value).toContain("matte cobalt ceramic coffee mug");

    // Shift+Enter preserves text without submitting
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(input.value).toContain("matte cobalt ceramic coffee mug");

    // Mobile drawer opens and closes
    fireEvent.click(screen.getByLabelText("Open navigation menu"));
    expect(screen.getByLabelText("Close navigation menu")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Close navigation menu"));

    // Settings modal opens and closes
    fireEvent.click(screen.getByText("Settings"));
    expect(screen.getByText("Studio Settings")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Done"));

    // Selecting recent conversation loads its thread
    fireEvent.click(screen.getByText("Saved Ceramic Mug"));
    expect(await screen.findByText("Blue ceramic mug")).toBeInTheDocument();
  });

  it("handles prompt submission, clarification answers, image rendering, and download URLs", async () => {
    const convId = "11111111-1111-4111-8111-111111111111";
    const answerPayloads: unknown[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }

      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({
          authenticated: true,
          service: "fal-agent-sdk",
        });
      }

      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }

      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          {
            conversation: {
              id: convId,
              falConversationId: "fal_conv_1",
              title: "New Creative Session",
              categoryHint: "general",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }

      if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_1",
                title: "Neon bottle",
                userMessage: {
                  id: "usr_1",
                  role: "user",
                  text: "Design a neon perfume bottle",
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: "ast_1",
              },
            },
            {
              event: "snapshot",
              data: {
                assistantMessageId: "ast_1",
                snapshot: {
                  responseId: "resp_clarify_1",
                  conversationId: convId,
                  falConversationId: "fal_conv_1",
                  status: "in_progress",
                  phase: "waiting_for_input",
                  sequenceNumber: 2,
                  outputText: "Let me clarify the lighting direction first.",
                  planSummary: null,
                  operations: [
                    {
                      id: "op_1",
                      kind: "planning",
                      name: "Design Prompt Planner",
                      status: "in_progress",
                      artifactIds: [],
                      error: null,
                    },
                  ],
                  activities: [],
                  artifacts: [],
                  finalArtifactIds: [],
                  pendingInputs: [
                    {
                      id: "req_1",
                      kind: "clarification",
                      status: "pending",
                      prompt: "Choose bottle backdrop",
                      questions: [
                        {
                          id: "q_backdrop",
                          text: "Which backdrop do you prefer?",
                          multiple: false,
                          allowText: true,
                          options: [
                            { id: "opt_wet_stone", label: "Wet dark basalt" },
                            { id: "opt_glass", label: "Frosted acrylic" },
                          ],
                        },
                      ],
                    },
                  ],
                  error: null,
                  stopped: true,
                  terminal: false,
                },
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: "ast_1",
                snapshot: {
                  responseId: "resp_clarify_1",
                  conversationId: convId,
                  falConversationId: "fal_conv_1",
                  status: "in_progress",
                  phase: "waiting_for_input",
                  sequenceNumber: 2,
                  outputText: "Let me clarify the lighting direction first.",
                  planSummary: null,
                  operations: [
                    {
                      id: "op_1",
                      kind: "planning",
                      name: "Design Prompt Planner",
                      status: "in_progress",
                      artifactIds: [],
                      error: null,
                    },
                  ],
                  activities: [],
                  artifacts: [],
                  finalArtifactIds: [],
                  pendingInputs: [
                    {
                      id: "req_1",
                      kind: "clarification",
                      status: "pending",
                      prompt: "Choose bottle backdrop",
                      questions: [
                        {
                          id: "q_backdrop",
                          text: "Which backdrop do you prefer?",
                          multiple: false,
                          allowText: true,
                          options: [
                            { id: "opt_wet_stone", label: "Wet dark basalt" },
                            { id: "opt_glass", label: "Frosted acrylic" },
                          ],
                        },
                      ],
                    },
                  ],
                  error: null,
                  stopped: true,
                  terminal: false,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      if (url.endsWith("/api/responses/resp_clarify_1/answer") && method === "POST") {
        answerPayloads.push(JSON.parse(String(init?.body)));
        const finalSnapshot = {
          responseId: "resp_clarify_1",
          conversationId: convId,
          falConversationId: "fal_conv_1",
          status: "completed",
          phase: "finished",
          sequenceNumber: 4,
          outputText: "Generated your neon perfume bottle on wet dark basalt.",
          planSummary: null,
          operations: [
            {
              id: "op_img",
              kind: "generation",
              name: "fal-ai/flux-pro",
              status: "completed",
              artifactIds: ["art_img_99"],
              error: null,
            },
          ],
          activities: [],
          artifacts: [
            {
              id: "art_img_99",
              kind: "media",
              mediaType: "image",
              producedBy: "fal-ai/flux-pro",
              files: [
                {
                  role: "primary",
                  url: "https://v3.fal.media/files/mock/perfume.png",
                  mimeType: "image/png",
                  urlExpiresAt: null,
                },
              ],
            },
          ],
          finalArtifactIds: ["art_img_99"],
          pendingInputs: [],
          error: null,
          stopped: true,
          terminal: true,
        };

        return new Response(
          createSseStream([
            {
              event: "done",
              data: { assistantMessageId: "ast_1", snapshot: finalSnapshot },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    const sendBtn = screen.getByLabelText("Send prompt");
    expect(sendBtn).toBeDisabled();

    const textarea = screen.getByLabelText("Creative prompt");
    fireEvent.change(textarea, { target: { value: "Design a neon perfume bottle" } });
    fireEvent.click(sendBtn);

    expect(await screen.findByText("Choose bottle backdrop")).toBeInTheDocument();
    expect(screen.getByText("Waiting for your input")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Wet dark basalt"));
    fireEvent.click(screen.getByText("Continue Generation"));

    await waitFor(() => {
      expect(
        screen.getByText("Generated your neon perfume bottle on wet dark basalt."),
      ).toBeInTheDocument();
    });

    expect(answerPayloads[0]).toEqual({
      inputRequestId: "req_1",
      answer: {
        kind: "answers",
        answers: [{ questionId: "q_backdrop", selectedOptionIds: ["opt_wet_stone"] }],
      },
    });

    const img = screen.getByAltText("fal-ai/flux-pro") as HTMLImageElement;
    expect(img.src).toBe("https://v3.fal.media/files/mock/perfume.png");

    const downloadLink = screen.getByRole("link", { name: /Download/i });
    expect(downloadLink).toHaveAttribute(
      "href",
      `/api/media/download?conversationId=${convId}&artifactId=art_img_99&fileIndex=0`,
    );
  });

  it("renders approval UI, video player, error state, and retry action", async () => {
    const convId = "22222222-2222-4222-8222-222222222222";
    let messageAttempt = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({
          authenticated: true,
          service: "fal-agent-sdk",
        });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          {
            conversation: {
              id: convId,
              falConversationId: "fal_conv_2",
              title: "New Creative Session",
              categoryHint: "video",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }

      if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
        messageAttempt += 1;
        if (messageAttempt === 1) {
          return jsonResponse(
            { error: { code: "FAL_RATE_LIMITED", message: "Rate limit hit. Retry shortly." } },
            429,
          );
        }

        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_2",
                title: "Ocean video",
                userMessage: {
                  id: "usr_retry",
                  role: "user",
                  text: "Ocean cliff video",
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: "ast_retry",
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: "ast_retry",
                snapshot: {
                  responseId: "resp_approve_1",
                  conversationId: convId,
                  falConversationId: "fal_conv_2",
                  status: "in_progress",
                  phase: "waiting_for_input",
                  sequenceNumber: 2,
                  outputText: "Ready to generate video.",
                  planSummary: null,
                  operations: [],
                  activities: [],
                  artifacts: [],
                  finalArtifactIds: [],
                  pendingInputs: [
                    {
                      id: "req_app_1",
                      kind: "approval",
                      status: "pending",
                      prompt: "Proceed with 5-second video generation?",
                      target: { itemId: "plan_1", revision: 1 },
                      acceptedAnswers: ["approve", "reject"],
                    },
                  ],
                  error: null,
                  stopped: true,
                  terminal: false,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      if (url.endsWith("/api/responses/resp_approve_1/answer") && method === "POST") {
        return new Response(
          createSseStream([
            {
              event: "done",
              data: {
                assistantMessageId: "ast_retry",
                snapshot: {
                  responseId: "resp_approve_1",
                  conversationId: convId,
                  falConversationId: "fal_conv_2",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 3,
                  outputText: "Video rendered successfully.",
                  planSummary: null,
                  operations: [],
                  activities: [],
                  artifacts: [
                    {
                      id: "art_vid_1",
                      kind: "media",
                      mediaType: "video",
                      producedBy: "fal-ai/kling-video",
                      files: [
                        {
                          role: "primary",
                          url: "https://v3.fal.media/files/mock/ocean.mp4",
                          mimeType: "video/mp4",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["art_vid_1"],
                  pendingInputs: [],
                  error: null,
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(<App />);

    const textarea = screen.getByLabelText("Creative prompt");
    fireEvent.change(textarea, { target: { value: "Ocean cliff video" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: false });

    expect(await screen.findByText("Rate limit hit. Retry shortly.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));

    expect(await screen.findByText("Approval Required")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Approve & Continue/i }));

    expect(await screen.findByText("Video rendered successfully.")).toBeInTheDocument();
    const video = container.querySelector("video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe("https://v3.fal.media/files/mock/ocean.mp4");
    expect(video?.hasAttribute("controls")).toBe(true);
  });

  it("supports multi-turn conversation continuity, new conversation, and deletion", async () => {
    const convId = "33333333-3333-4333-8333-333333333333";
    const sentToConversations: string[] = [];
    let deletedConvId = "";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({
          authenticated: true,
          service: "fal-agent-sdk",
        });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({
          conversations: sentToConversations.length
            ? [
                {
                  id: convId,
                  falConversationId: "fal_conv_3",
                  title: "Warm Mug",
                  categoryHint: "image",
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  messageCount: 2,
                  lastMessagePreview: "Make it warmer",
                  activeResponseId: null,
                },
              ]
            : [],
        });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          {
            conversation: {
              id: convId,
              falConversationId: "fal_conv_3",
              title: "New Creative Session",
              categoryHint: "general",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }
      if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { prompt: string };
        sentToConversations.push(`${convId}:${body.prompt}`);
        const turn = sentToConversations.length;
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_3",
                title: "Warm Mug",
                userMessage: {
                  id: `u_${turn}`,
                  role: "user",
                  text: body.prompt,
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: `a_${turn}`,
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: `a_${turn}`,
                snapshot: {
                  responseId: `resp_${turn}`,
                  conversationId: convId,
                  falConversationId: "fal_conv_3",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: turn,
                  outputText: `Completed turn ${turn}: ${body.prompt}`,
                  planSummary: null,
                  operations: [],
                  activities: [],
                  artifacts: [],
                  finalArtifactIds: [],
                  pendingInputs: [],
                  error: null,
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (url.endsWith(`/api/conversations/${convId}`) && method === "DELETE") {
        deletedConvId = convId;
        return jsonResponse({ id: convId, deleted: true });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);
    const input = screen.getByLabelText("Creative prompt");

    fireEvent.change(input, { target: { value: "Generate a mug" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Completed turn 1: Generate a mug")).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "Make the lighting warmer" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(
      await screen.findByText("Completed turn 2: Make the lighting warmer"),
    ).toBeInTheDocument();

    expect(sentToConversations).toEqual([
      `${convId}:Generate a mug`,
      `${convId}:Make the lighting warmer`,
    ]);

    fireEvent.click(await screen.findByLabelText("Delete conversation Warm Mug"));
    await waitFor(() => {
      expect(deletedConvId).toBe(convId);
    });
    expect(screen.getByText("Describe what you want to create.")).toBeInTheDocument();
  });

  it("surfaces 403 AGENT preset auth error clearly without secrets, preserves draft prompt, and restores session on refresh", async () => {
    const restoredConvId = "44444444-4444-4444-8444-444444444444";

    // Case 1: 403 AGENT permission error surfaced clearly on welcome & preserves prompt on submit error
    const authErrFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse(
          {
            authenticated: false,
            error: {
              code: "FAL_AGENT_PERMISSION_REQUIRED",
              message:
                "fal Agent API rejected FAL_KEY (HTTP 403): This API key requires the AGENT preset permissions.",
            },
          },
          403,
        );
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          {
            error: {
              code: "FAL_AGENT_PERMISSION_REQUIRED",
              message:
                "fal Agent API rejected FAL_KEY (HTTP 403): This API key requires the AGENT preset permissions.",
            },
          },
          403,
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", authErrFetch);

    render(<App />);

    expect(await screen.findByText("Agent Auth Blocked")).toBeInTheDocument();
    expect(screen.getByText("fal Agent API authentication failed")).toBeInTheDocument();

    const textarea = screen.getByLabelText("Creative prompt") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Editorial watch shot" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));

    await waitFor(() => {
      expect(screen.getByText("Dismiss")).toBeInTheDocument();
      expect(textarea.value).toBe("Editorial watch shot");
    });

    cleanup();

    // Case 2: Refresh restores previously active conversation via sessionStorage
    window.sessionStorage.setItem("creativeflow_active_conversation_id", restoredConvId);
    const restoreFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
      }
      if (url.endsWith("/api/conversations")) {
        return jsonResponse({
          conversations: [
            {
              id: restoredConvId,
              falConversationId: "fal_restored",
              title: "Restored Studio Thread",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 1,
              lastMessagePreview: "Restored prompt",
              activeResponseId: null,
            },
          ],
        });
      }
      if (url.includes(`/api/conversations/${restoredConvId}?sync=true`)) {
        return jsonResponse({
          conversation: {
            id: restoredConvId,
            falConversationId: "fal_restored",
            title: "Restored Studio Thread",
            categoryHint: "image",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [
              {
                id: "u_restored",
                role: "user",
                text: "Restored prompt",
                createdAt: new Date().toISOString(),
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", restoreFetch);

    render(<App />);
    expect(await screen.findByText("Restored prompt")).toBeInTheDocument();
    expect(screen.getByText("fal Agent Connected")).toBeInTheDocument();
  });

  it("requires explicit Demo Mode opt-in on 403 error, handles Demo workflow end-to-end, and switches back to isolated Live Mode", async () => {
    const demoConvId = "55555555-5555-4555-8555-555555555555";
    const createdModes: Array<string | undefined> = [];
    let demoConvCreated = false;
    let answerCount = 0;
    let promptCount = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          demoAvailable: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }

      if (url.endsWith("/api/health/agent")) {
        return jsonResponse(
          {
            authenticated: false,
            error: {
              code: "FAL_AGENT_PERMISSION_REQUIRED",
              message:
                "fal Agent API rejected FAL_KEY (HTTP 403): This API key requires the AGENT preset permissions.",
            },
          },
          403,
        );
      }

      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({
          conversations: demoConvCreated
            ? [
                {
                  id: demoConvId,
                  mode: "demo",
                  falConversationId: "demo_conv_1",
                  title: "Make a mug",
                  categoryHint: "image",
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  messageCount: 2,
                  lastMessagePreview: "Demo Sample ready",
                  activeResponseId: null,
                },
              ]
            : [],
        });
      }

      if (url.endsWith("/api/conversations") && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { mode?: string; categoryHint?: string };
        createdModes.push(body.mode);
        if (body.mode !== "demo") {
          return jsonResponse(
            {
              error: {
                code: "FAL_AGENT_PERMISSION_REQUIRED",
                message:
                  "fal Agent API rejected FAL_KEY (HTTP 403): This API key requires the AGENT preset permissions.",
              },
            },
            403,
          );
        }

        demoConvCreated = true;
        return jsonResponse(
          {
            conversation: {
              id: demoConvId,
              mode: "demo",
              falConversationId: "demo_conv_1",
              title: "New Creative Session",
              categoryHint: body.categoryHint ?? "general",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }

      if (url.endsWith(`/api/conversations/${demoConvId}/messages`) && method === "POST") {
        promptCount += 1;
        if (promptCount === 1) {
          return new Response(
            createSseStream([
              {
                event: "conversation",
                data: {
                  conversationId: demoConvId,
                  falConversationId: "demo_conv_1",
                  title: "Make a mug",
                  userMessage: {
                    id: "u_demo_1",
                    role: "user",
                    text: "Make a mug",
                    createdAt: new Date().toISOString(),
                  },
                  assistantMessageId: "ast_demo_1",
                },
              },
              {
                event: "done",
                data: {
                  assistantMessageId: "ast_demo_1",
                  snapshot: {
                    responseId: "demo_resp_1",
                    conversationId: demoConvId,
                    falConversationId: "demo_conv_1",
                    status: "incomplete",
                    phase: "waiting_for_input",
                    sequenceNumber: 2,
                    outputText: "Demo Mode: Clarifying lighting before generating.",
                    planSummary: null,
                    operations: [],
                    activities: [],
                    artifacts: [],
                    finalArtifactIds: [],
                    pendingInputs: [
                      {
                        id: "demo_clarify_1",
                        kind: "clarification",
                        status: "pending",
                        prompt: "Confirm studio lighting:",
                        questions: [
                          {
                            id: "q_light",
                            text: "Which light setup?",
                            multiple: false,
                            allowText: true,
                            options: [{ id: "opt_morning", label: "Soft morning window light" }],
                          },
                        ],
                      },
                    ],
                    error: null,
                    isDemo: true,
                    stopped: true,
                    terminal: false,
                  },
                },
              },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }

        // Turn 2 returns video Demo Sample directly
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: demoConvId,
                falConversationId: "demo_conv_1",
                title: "Make a mug",
                userMessage: {
                  id: "u_demo_2",
                  role: "user",
                  text: "Now show coastal aerial video",
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: "ast_demo_2",
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: "ast_demo_2",
                snapshot: {
                  responseId: "demo_resp_2",
                  conversationId: demoConvId,
                  falConversationId: "demo_conv_1",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText: "Demo Mode (Simulated): Locally bundled Demo Sample video ready.",
                  planSummary: null,
                  operations: [],
                  activities: [],
                  artifacts: [
                    {
                      id: "demo_art_vid",
                      kind: "media",
                      mediaType: "video",
                      producedBy: "Demo Sample · Coastal Motion Video",
                      isDemoSample: true,
                      files: [
                        {
                          role: "primary",
                          url: "/api/demo/assets/coastal-video",
                          mimeType: "video/mp4",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["demo_art_vid"],
                  pendingInputs: [],
                  error: null,
                  isDemo: true,
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      if (url.endsWith("/api/responses/demo_resp_1/answer") && method === "POST") {
        answerCount += 1;
        if (answerCount === 1) {
          return new Response(
            createSseStream([
              {
                event: "done",
                data: {
                  assistantMessageId: "ast_demo_1",
                  snapshot: {
                    responseId: "demo_resp_1",
                    conversationId: demoConvId,
                    falConversationId: "demo_conv_1",
                    status: "incomplete",
                    phase: "waiting_for_input",
                    sequenceNumber: 3,
                    outputText: "Demo Mode: Review creative plan.",
                    planSummary: "Mode: Explicit Demo Mode\nOutput: Studio Mug",
                    operations: [],
                    activities: [],
                    artifacts: [],
                    finalArtifactIds: [],
                    pendingInputs: [
                      {
                        id: "demo_approve_1",
                        kind: "approval",
                        status: "pending",
                        prompt: "Approve simulated Demo Sample generation?",
                        target: { itemId: "demo_plan_1", revision: 1 },
                        acceptedAnswers: ["approve", "reject"],
                      },
                    ],
                    error: null,
                    isDemo: true,
                    stopped: true,
                    terminal: false,
                  },
                },
              },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }

        return new Response(
          createSseStream([
            {
              event: "done",
              data: {
                assistantMessageId: "ast_demo_1",
                snapshot: {
                  responseId: "demo_resp_1",
                  conversationId: demoConvId,
                  falConversationId: "demo_conv_1",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 4,
                  outputText: "Demo Mode (Simulated Preview): Completed Demo Sample.",
                  planSummary: "Mode: Explicit Demo Mode\nOutput: Studio Mug",
                  operations: [],
                  activities: [],
                  artifacts: [
                    {
                      id: "demo_art_img",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "Demo Sample · Studio Product Photo",
                      isDemoSample: true,
                      files: [
                        {
                          role: "primary",
                          url: "/api/demo/assets/studio-mug",
                          mimeType: "image/jpeg",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["demo_art_img"],
                  pendingInputs: [],
                  error: null,
                  isDemo: true,
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(<App />);

    // Live Mode stays default & 403 NEVER auto-switches to Demo Mode
    expect(await screen.findByText("Agent Auth Blocked")).toBeInTheDocument();
    const textarea = screen.getByLabelText("Creative prompt");
    fireEvent.change(textarea, { target: { value: "Blocked live test" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Dismiss")).toBeInTheDocument();
    expect(createdModes[0]).toBe("live");
    expect(screen.queryByText("Demo Mode (Simulated)")).not.toBeInTheDocument();

    // User explicitly selects Demo Mode
    fireEvent.click(screen.getByRole("button", { name: /Try Demo Mode/i }));
    expect(await screen.findByText("Demo Mode (Simulated)")).toBeInTheDocument();

    // Prompt -> Clarification -> Approval -> Image Demo Sample preview & download
    fireEvent.change(textarea, { target: { value: "Make a mug" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Soft morning window light")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Soft morning window light"));
    fireEvent.click(screen.getByText("Continue Generation"));

    expect(await screen.findByText("Approval Required")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Approve & Continue/i }));

    expect(
      await screen.findByText("Demo Mode (Simulated Preview): Completed Demo Sample."),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Demo Sample").length).toBeGreaterThanOrEqual(1);
    const img = screen.getByAltText("Demo Sample · Studio Product Photo") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/api/demo/assets/studio-mug");
    expect(screen.getByRole("link", { name: /Download/i })).toHaveAttribute(
      "href",
      `/api/media/download?conversationId=${demoConvId}&artifactId=demo_art_img&fileIndex=0`,
    );

    // Sidebar lists demo conversation with Demo pill
    expect(await screen.findByText("Demo")).toBeInTheDocument();

    // Follow-up video prompt in same conversation renders <video> Demo Sample
    fireEvent.change(textarea, { target: { value: "Now show coastal aerial video" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(
      await screen.findByText("Demo Mode (Simulated): Locally bundled Demo Sample video ready."),
    ).toBeInTheDocument();
    const video = container.querySelector("video");
    expect(video?.getAttribute("src")).toBe("/api/demo/assets/coastal-video");

    // Switching back to Live Mode starts a separate Live conversation
    fireEvent.click(screen.getByRole("button", { name: /Switch to Live Mode/i }));
    expect(await screen.findByText("Agent Auth Blocked")).toBeInTheDocument();
    expect(screen.queryByText("Demo Mode Active:")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Creative prompt"), {
      target: { value: "Another live test" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    await waitFor(() => {
      expect(createdModes).toEqual(["live", "demo", "live"]);
    });

    // Relative /api URL helper resolves safely
    expect(resolveMediaUrl("/api/demo/assets/studio-mug")).toBe("/api/demo/assets/studio-mug");
    expect(resolveMediaUrl("https://v3.fal.media/x.png")).toBe("https://v3.fal.media/x.png");
  });

  it("supports Cloudflare Workers AI image generation preview, download, verification, and preserves fal video gating", async () => {
    const cfConvId = "66666666-6666-4666-8666-666666666666";
    let cfHealthChecked = false;
    let promptAttempt = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: false,
          cloudflareConfigured: true,
          cloudflareModel: "@cf/black-forest-labs/flux-1-schnell",
          demoAvailable: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }

      if (url.endsWith("/api/health/cloudflare")) {
        cfHealthChecked = true;
        return jsonResponse({
          authenticated: true,
          service: "cloudflare-workers-ai",
          model: "@cf/black-forest-labs/flux-1-schnell",
        });
      }

      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }

      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          {
            conversation: {
              id: cfConvId,
              mode: "live",
              provider: "auto",
              falConversationId: "cf_conv_1",
              title: "New Creative Session",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }

      if (url.endsWith(`/api/conversations/${cfConvId}/messages`) && method === "POST") {
        promptAttempt += 1;
        if (promptAttempt === 1) {
          return new Response(
            createSseStream([
              {
                event: "conversation",
                data: {
                  conversationId: cfConvId,
                  falConversationId: "cf_conv_1",
                  title: "Cyberpunk lizard",
                  userMessage: {
                    id: "u_cf_1",
                    role: "user",
                    text: "A cyberpunk lizard",
                    createdAt: new Date().toISOString(),
                  },
                  assistantMessageId: "ast_cf_1",
                },
              },
              {
                event: "done",
                data: {
                  assistantMessageId: "ast_cf_1",
                  snapshot: {
                    responseId: "cf_resp_1",
                    conversationId: cfConvId,
                    falConversationId: "cf_conv_1",
                    status: "failed",
                    phase: "finished",
                    sequenceNumber: 2,
                    outputText: "",
                    planSummary: null,
                    operations: [],
                    activities: [],
                    artifacts: [],
                    finalArtifactIds: [],
                    pendingInputs: [],
                    error: {
                      code: "CLOUDFLARE_RATE_LIMITED",
                      message:
                        "Cloudflare Workers AI rate limit or daily free allowance (10,000 neurons/day) reached (HTTP 429).",
                    },
                    provider: "cloudflare",
                    isDemo: false,
                    stopped: true,
                    terminal: true,
                  },
                },
              },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }

        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: cfConvId,
                falConversationId: "cf_conv_1",
                title: "Cyberpunk lizard",
                userMessage: {
                  id: "u_cf_2",
                  role: "user",
                  text: "A cyberpunk lizard",
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: "ast_cf_2",
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: "ast_cf_2",
                snapshot: {
                  responseId: "cf_resp_2",
                  conversationId: cfConvId,
                  falConversationId: "cf_conv_1",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 3,
                  outputText:
                    "Generated image using Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell).",
                  planSummary: null,
                  operations: [
                    {
                      id: "cf_op_2",
                      kind: "cloudflare.image_generation",
                      name: "@cf/black-forest-labs/flux-1-schnell",
                      status: "completed",
                      artifactIds: ["cf_art_1"],
                      error: null,
                    },
                  ],
                  activities: [],
                  artifacts: [
                    {
                      id: "cf_art_1",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "@cf/black-forest-labs/flux-1-schnell",
                      isDemoSample: false,
                      files: [
                        {
                          role: "primary",
                          url: `/api/media/assets/${cfConvId}/cf_art_1/0`,
                          mimeType: "image/jpeg",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["cf_art_1"],
                  pendingInputs: [],
                  error: null,
                  provider: "cloudflare",
                  isDemo: false,
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    expect(await screen.findByText("Cloudflare · flux-1-schnell")).toBeInTheDocument();
    expect(
      screen.getByText("Cloudflare Workers AI Ready (@cf/black-forest-labs/flux-1-schnell)"),
    ).toBeInTheDocument();
    expect(screen.queryByText("FAL_KEY is not configured yet")).not.toBeInTheDocument();

    // Verify Cloudflare token check works from Settings modal
    fireEvent.click(screen.getByText("Settings"));
    fireEvent.click(screen.getByRole("button", { name: /Verify Cloudflare/i }));
    await waitFor(() => {
      expect(cfHealthChecked).toBe(true);
    });
    expect(
      await screen.findByText(
        "Cloudflare Workers AI verified (@cf/black-forest-labs/flux-1-schnell)",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText("Done"));

    // Switching to Video Studio warns that video requires FAL_KEY (no Cloudflare video fallback)
    fireEvent.click(screen.getByRole("button", { name: "Video Studio" }));
    expect(await screen.findByText("Video generation requires FAL_KEY")).toBeInTheDocument();

    // Switch back to Image Studio, submit prompt -> failed Cloudflare error stays in Live mode without Demo fallback
    fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
    fireEvent.change(screen.getByLabelText("Creative prompt"), {
      target: { value: "A cyberpunk lizard" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));

    expect(
      await screen.findByText(
        "Cloudflare Workers AI rate limit or daily free allowance (10,000 neurons/day) reached (HTTP 429).",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Demo Mode (Simulated)")).not.toBeInTheDocument();

    // Manual Retry completes and renders real Cloudflare image preview + download link
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    expect(
      await screen.findByText(
        "Generated image using Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell).",
      ),
    ).toBeInTheDocument();

    const img = screen.getByAltText("@cf/black-forest-labs/flux-1-schnell") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(`/api/media/assets/${cfConvId}/cf_art_1/0`);
    expect(screen.getByRole("link", { name: /Download/i })).toHaveAttribute(
      "href",
      `/api/media/download?conversationId=${cfConvId}&artifactId=cf_art_1&fileIndex=0`,
    );
  });

  it("supports uploading reference images and reusing generated artifacts for image/video editing", async () => {
    const convId = "77777777-7777-4777-8777-777777777777";
    const sentPayloads: Array<{ prompt: string; falModel?: string; attachments?: unknown[] }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          cloudflareConfigured: false,
          demoAvailable: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          {
            conversation: {
              id: convId,
              mode: "live",
              falConversationId: "fal_conv_edit",
              title: "New Creative Session",
              categoryHint: "general",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }
      if (url.includes(`/api/media/upload?conversationId=${convId}`) && method === "POST") {
        return jsonResponse(
          {
            attachment: {
              id: "upl_img_1",
              kind: "upload",
              mediaType: "image",
              mimeType: "image/png",
              label: "sketch.png",
              previewUrl: `/api/media/uploads/${convId}/upl_img_1`,
            },
          },
          201,
        );
      }
      if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
        const body = JSON.parse(String(init?.body)) as {
          prompt: string;
          falModel?: string;
          attachments?: unknown[];
        };
        sentPayloads.push(body);
        const turn = sentPayloads.length;
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_edit",
                title: "Edit Studio",
                userMessage: {
                  id: `u_edit_${turn}`,
                  role: "user",
                  text: body.prompt,
                  createdAt: new Date().toISOString(),
                  attachments:
                    turn === 1
                      ? [
                          {
                            id: "upl_img_1",
                            kind: "upload",
                            mediaType: "image",
                            mimeType: "image/png",
                            label: "sketch.png",
                            previewUrl: `/api/media/uploads/${convId}/upl_img_1`,
                          },
                        ]
                      : [
                          {
                            id: "art_edit_1",
                            kind: "artifact",
                            mediaType: "image",
                            mimeType: "image/png",
                            label: "fal-ai/flux-kontext",
                            previewUrl: "https://v3.fal.media/files/edited/mug.png",
                            fileIndex: 0,
                          },
                        ],
                },
                assistantMessageId: `ast_edit_${turn}`,
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: `ast_edit_${turn}`,
                snapshot: {
                  responseId: `resp_edit_${turn}`,
                  conversationId: convId,
                  falConversationId: "fal_conv_edit",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText:
                    turn === 1 ? "Styled uploaded sketch." : "Refined studio mug colors.",
                  planSummary: null,
                  operations: [
                    {
                      id: `op_edit_${turn}`,
                      kind: "fal.image_edit",
                      name:
                        turn === 1 ? "google/nano-banana-2.1/edit" : "openai/gpt-image-2/edit",
                      status: "completed",
                      artifactIds: [turn === 1 ? "art_edit_1" : "art_edit_2"],
                      error: null,
                    },
                  ],
                  activities: [],
                  artifacts: [
                    {
                      id: turn === 1 ? "art_edit_1" : "art_edit_2",
                      kind: "media",
                      mediaType: "image",
                      producedBy:
                        turn === 1 ? "google/nano-banana-2.1/edit" : "openai/gpt-image-2/edit",
                      files: [
                        {
                          role: "primary",
                          url:
                            turn === 1
                              ? "https://v3.fal.media/files/edited/mug.png"
                              : "https://v3.fal.media/files/edited/mug-warm.png",
                          mimeType: "image/png",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: [turn === 1 ? "art_edit_1" : "art_edit_2"],
                  pendingInputs: [],
                  error: null,
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    // Upload image via file input
    const fileInput = screen.getByLabelText("Upload reference image or video") as HTMLInputElement;
    const file = new File([new Uint8Array([137, 80, 78, 71])], "sketch.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });

    expect(await screen.findByText("sketch.png")).toBeInTheDocument();
    expect(screen.getByText("Edit: Direct fal Model")).toBeInTheDocument();

    const editModelSelect = screen.getByLabelText("fal image editing model") as HTMLSelectElement;
    expect(Array.from(editModelSelect.options).map((o) => o.value)).toEqual([
      "google/nano-banana-2.1/edit",
      "openai/gpt-image-2/edit",
    ]);
    expect(editModelSelect.value).toBe("google/nano-banana-2.1/edit");

    // Send edit prompt with uploaded image
    fireEvent.change(screen.getByLabelText("Creative prompt"), {
      target: { value: "Turn this sketch into a photorealistic ceramic mug" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));

    expect(await screen.findByText("Styled uploaded sketch.")).toBeInTheDocument();
    expect(screen.getByText("Direct fal Edit Endpoint")).toBeInTheDocument();
    expect(sentPayloads[0]).toMatchObject({
      prompt: "Turn this sketch into a photorealistic ceramic mug",
      falModel: "google/nano-banana-2.1/edit",
      attachments: [{ kind: "upload", id: "upl_img_1" }],
    });

    // Click "Edit Image" on generated image artifact and switch to openai/gpt-image-2/edit for Turn 2
    fireEvent.click(screen.getByRole("button", { name: /Edit Image/i }));
    expect(await screen.findByText("Generated reference")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("fal image editing model"), {
      target: { value: "openai/gpt-image-2/edit" },
    });
    fireEvent.change(screen.getByLabelText("Creative prompt"), {
      target: { value: "Warm up the studio lighting" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));

    expect(await screen.findByText("Refined studio mug colors.")).toBeInTheDocument();
    expect(sentPayloads[1]).toMatchObject({
      prompt: "Warm up the studio lighting",
      falModel: "openai/gpt-image-2/edit",
      attachments: [{ kind: "artifact", id: "art_edit_1", fileIndex: 0 }],
    });
  });

  it("sends provider=auto when switching back from fal and shows accurate Cloudflare follow-up guidance", async () => {
    const convId = "88888888-8888-4888-8888-888888888888";
    const sentProviders: Array<string | undefined> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          cloudflareConfigured: true,
          cloudflareModel: "@cf/black-forest-labs/flux-1-schnell",
          demoAvailable: true,
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { provider?: string };
        return jsonResponse(
          {
            conversation: {
              id: convId,
              mode: "live",
              provider: body.provider ?? "auto",
              falConversationId: "fal_conv_switch",
              title: "New Creative Session",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }
      if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { prompt: string; provider?: string };
        sentProviders.push(body.provider);
        const turn = sentProviders.length;
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_switch",
                title: "Provider Switch",
                userMessage: {
                  id: `u_sw_${turn}`,
                  role: "user",
                  text: body.prompt,
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: `ast_sw_${turn}`,
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: `ast_sw_${turn}`,
                snapshot: {
                  responseId: `resp_sw_${turn}`,
                  conversationId: convId,
                  falConversationId: "fal_conv_switch",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText: `Turn ${turn} generated.`,
                  planSummary: null,
                  operations: [],
                  activities: [],
                  artifacts: [],
                  finalArtifactIds: [],
                  pendingInputs: [],
                  error: null,
                  provider: body.provider === "fal" ? "fal" : "cloudflare",
                  isDemo: false,
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    const providerSelect = (await screen.findByLabelText(
      "Image generation provider",
    )) as HTMLSelectElement;
    fireEvent.change(providerSelect, { target: { value: "fal" } });

    const input = screen.getByLabelText("Creative prompt") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Turn 1 via fal" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Turn 1 generated.")).toBeInTheDocument();

    fireEvent.change(providerSelect, { target: { value: "auto" } });
    expect(input.placeholder).toContain("Describe a new image for Cloudflare");

    fireEvent.change(input, { target: { value: "Turn 2 back to auto" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Turn 2 generated.")).toBeInTheDocument();

    expect(sentProviders).toEqual(["fal", "auto"]);
  });

  it("enforces authorized fal model selector, discloses higher pricing before selection, and shows Video Version 2 Coming Soon", async () => {
    const convId = "99999999-9999-4999-8999-999999999999";
    const sentModels: Array<string | undefined> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          cloudflareConfigured: true,
          cloudflareModel: "@cf/black-forest-labs/flux-1-schnell",
          demoAvailable: true,
          falModels: {
            defaultTextModel: "fal-ai/flux/schnell",
            defaultEditModel: "google/nano-banana-2.1/edit",
            videoSupported: false,
            textModels: [
              {
                id: "fal-ai/flux/schnell",
                label: "FLUX.1 [schnell]",
                task: "text-to-image",
                isDefault: true,
                pricingTier: "economical",
                pricingSummary: "$0.003 / megapixel",
                pricingDisclosure: "Economical default ($0.003/MP).",
              },
              {
                id: "fal-ai/flux/dev",
                label: "FLUX.1 [dev]",
                task: "text-to-image",
                isDefault: false,
                pricingTier: "higher",
                pricingSummary: "$0.025 / megapixel (~8.3x FLUX.1 schnell)",
                pricingDisclosure: "Higher cost: $0.025/MP (~8.3x FLUX.1 [schnell]).",
              },
              {
                id: "google/nano-banana-2.1",
                label: "Nano Banana 2.1",
                task: "text-to-image",
                isDefault: false,
                pricingTier: "higher",
                pricingSummary: "Token-billed (~$0.04+/image at 1K)",
                pricingDisclosure: "Higher cost: token-billed ($1.764/1M in, $35.294/1M img out).",
              },
              {
                id: "openai/gpt-image-2",
                label: "GPT Image 2",
                task: "text-to-image",
                isDefault: false,
                pricingTier: "higher",
                pricingSummary: "Token-billed ($5–$8/1M in, $30/1M img out)",
                pricingDisclosure: "Highest cost tier ($5–$8/1M in, $30/1M img out).",
              },
            ],
            editModels: [
              {
                id: "google/nano-banana-2.1/edit",
                label: "Nano Banana 2.1 Edit",
                task: "image-editing",
                isDefault: true,
                pricingTier: "higher",
                pricingSummary: "Token-billed (~$0.041 / 1K edit)",
                pricingDisclosure: "Higher cost than FLUX.1 [schnell].",
              },
              {
                id: "openai/gpt-image-2/edit",
                label: "GPT Image 2 Edit",
                task: "image-editing",
                isDefault: false,
                pricingTier: "higher",
                pricingSummary: "Token-billed ($5–$8/1M in, $30/1M img out)",
                pricingDisclosure: "Highest cost tier.",
              },
            ],
          },
          nodeVersion: "v22.20.0",
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          {
            conversation: {
              id: convId,
              mode: "live",
              provider: "fal",
              falConversationId: "fal_conv_models",
              title: "New Creative Session",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }
      if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { prompt: string; falModel?: string };
        sentModels.push(body.falModel);
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_models",
                title: "Model test",
                userMessage: {
                  id: "u_m_1",
                  role: "user",
                  text: body.prompt,
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: "ast_m_1",
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: "ast_m_1",
                snapshot: {
                  responseId: "resp_m_1",
                  conversationId: convId,
                  falConversationId: "fal_conv_models",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText: `Generated with ${body.falModel}`,
                  planSummary: null,
                  operations: [],
                  activities: [],
                  artifacts: [],
                  finalArtifactIds: [],
                  pendingInputs: [],
                  error: null,
                  provider: "fal",
                  isDemo: false,
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    // Switch live provider to fal Agent SDK -> model selector appears defaulted to fal-ai/flux/schnell
    const providerSelect = (await screen.findByLabelText(
      "Image generation provider",
    )) as HTMLSelectElement;
    fireEvent.change(providerSelect, { target: { value: "fal" } });

    const modelSelect = screen.getByLabelText("fal text-to-image model") as HTMLSelectElement;
    expect(modelSelect.value).toBe("fal-ai/flux/schnell");
    const optionValues = Array.from(modelSelect.options).map((o) => o.value);
    expect(optionValues).toEqual([
      "fal-ai/flux/schnell",
      "fal-ai/flux/dev",
      "google/nano-banana-2.1",
      "openai/gpt-image-2",
    ]);
    expect(optionValues).not.toContain("google/nano-banana-3");

    // Pricing disclosure for higher-cost options is visible BEFORE switching away from schnell
    expect(screen.getByText(/Economical default \(fal-ai\/flux\/schnell\):/i)).toBeInTheDocument();
    expect(screen.getByText(/Higher-cost options before switching/i)).toBeInTheDocument();

    // Selecting a higher-cost model displays its higher-cost disclosure and sends that model
    fireEvent.change(modelSelect, { target: { value: "fal-ai/flux/dev" } });
    expect(screen.getByText(/Higher-cost model selected \(fal-ai\/flux\/dev\)/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Creative prompt"), {
      target: { value: "Minimalist glass sphere" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Generated with fal-ai/flux/dev")).toBeInTheDocument();
    expect(sentModels).toEqual(["fal-ai/flux/dev"]);

    // Switching to Video Studio shows Version 2 / Coming Soon notice and disables live video submit
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    fireEvent.click(screen.getByRole("button", { name: "Video Studio" }));
    expect(await screen.findByText("Video Generation — Version 2 (Coming Soon)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send prompt" })).toBeDisabled();
    expect(screen.getByText("Coming Soon (V2)")).toBeInTheDocument();
  });
});
