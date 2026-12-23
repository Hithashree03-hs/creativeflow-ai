import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { MediaResultCard } from "../components/MediaResultCard";
import { useCreativeChat } from "../hooks/useCreativeChat";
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

const TEST_AUTH_SESSION = {
  user: {
    id: "eval_test_1",
    username: "evaluator1",
    displayName: "GoStudio Evaluator 1",
    role: "evaluator",
    dailyLiveLimit: 25,
  },
  usage: {
    liveGenerationsToday: 2,
    dailyLiveLimit: 25,
  },
};

function stubAuthenticatedFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response,
) {
  window.sessionStorage.setItem("creativeflow_auth_token", "test_evaluator_token");
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.endsWith("/api/auth/me") && method === "GET") {
      return jsonResponse({
        ...TEST_AUTH_SESSION,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
    }

    if (url.endsWith("/api/auth/logout") && method === "POST") {
      return jsonResponse({ ok: true });
    }

    const normalizedInput = url.endsWith("/api/health/status")
      ? url.replace(/\/api\/health\/status$/, "/api/health")
      : input;
    return handler(normalizedInput, init);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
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
    stubAuthenticatedFetch(fetchMock);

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
                  downloadUrl: `/api/media/download?conversationId=${convId}&artifactId=art_img_99&fileIndex=0&uid=eval_test_1&exp=4102444800&sig=mock_sig_1`,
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
    stubAuthenticatedFetch(fetchMock);

    render(<App />);

    const sendBtn = await screen.findByLabelText("Send prompt");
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
      `/api/media/download?conversationId=${convId}&artifactId=art_img_99&fileIndex=0&uid=eval_test_1&exp=4102444800&sig=mock_sig_1`,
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
    stubAuthenticatedFetch(fetchMock);

    const { container } = render(<App />);

    const textarea = await screen.findByLabelText("Creative prompt");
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
    stubAuthenticatedFetch(fetchMock);

    render(<App />);
    const input = await screen.findByLabelText("Creative prompt");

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
    stubAuthenticatedFetch(authErrFetch);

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
    stubAuthenticatedFetch(restoreFetch);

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
                          downloadUrl: `/api/media/download?conversationId=${demoConvId}&artifactId=demo_art_img&fileIndex=0&uid=eval_test_1&exp=4102444800&sig=mock_sig_demo`,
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
    stubAuthenticatedFetch(fetchMock);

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
      `/api/media/download?conversationId=${demoConvId}&artifactId=demo_art_img&fileIndex=0&uid=eval_test_1&exp=4102444800&sig=mock_sig_demo`,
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
                          downloadUrl: `/api/media/download?conversationId=${cfConvId}&artifactId=cf_art_1&fileIndex=0&uid=eval_test_1&exp=4102444800&sig=mock_sig_cf`,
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
    stubAuthenticatedFetch(fetchMock);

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
      `/api/media/download?conversationId=${cfConvId}&artifactId=cf_art_1&fileIndex=0&uid=eval_test_1&exp=4102444800&sig=mock_sig_cf`,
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
    stubAuthenticatedFetch(fetchMock);

    render(<App />);

    // Upload image via file input
    const fileInput = (await screen.findByLabelText(
      "Upload reference image or video",
    )) as HTMLInputElement;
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
    expect(screen.getByText("Live · Direct fal Edit Endpoint")).toBeInTheDocument();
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
    stubAuthenticatedFetch(fetchMock);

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
    stubAuthenticatedFetch(fetchMock);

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

  it("handles Auto provider routing across health null, Cloudflare configured, Cloudflare unavailable, and explicit providers", async () => {
    const convId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    async function runRoutingScenario(options: {
      healthResponse: "pending" | { cloudflareConfigured: boolean; falConfigured: boolean };
      selectProvider?: "fal" | "cloudflare";
    }): Promise<{ provider?: string; falModel?: string; hasFalModelKey: boolean }> {
      cleanup();
      window.sessionStorage.clear();
      const recordedPayloads: Array<Record<string, unknown>> = [];

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";

        if (url.endsWith("/api/health")) {
          if (options.healthResponse === "pending") {
            return await new Promise<Response>(() => {
              // Keep /api/health unresolved to test pre-health race condition
            });
          }
          return jsonResponse({
            status: "ok",
            service: "creativeflow-backend",
            falConfigured: options.healthResponse.falConfigured,
            cloudflareConfigured: options.healthResponse.cloudflareConfigured,
            cloudflareModel: "@cf/black-forest-labs/flux-1-schnell",
            demoAvailable: true,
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
                provider: options.selectProvider ?? "auto",
                falConversationId: "conv_route",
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
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          recordedPayloads.push(body);
          return new Response(
            createSseStream([
              {
                event: "conversation",
                data: {
                  conversationId: convId,
                  falConversationId: "conv_route",
                  title: "Route test",
                  userMessage: {
                    id: "u_r_1",
                    role: "user",
                    text: String(body.prompt),
                    createdAt: new Date().toISOString(),
                  },
                  assistantMessageId: "ast_r_1",
                },
              },
              {
                event: "done",
                data: {
                  assistantMessageId: "ast_r_1",
                  snapshot: {
                    responseId: "resp_r_1",
                    conversationId: convId,
                    falConversationId: "conv_route",
                    status: "completed",
                    phase: "finished",
                    sequenceNumber: 2,
                    outputText: "Done.",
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
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });
      stubAuthenticatedFetch(fetchMock);

      render(<App />);

      if (options.healthResponse !== "pending") {
        if (options.healthResponse.cloudflareConfigured) {
          await screen.findByLabelText("Image generation provider");
        } else {
          await screen.findByLabelText("fal text-to-image model");
        }
      }

      if (options.selectProvider) {
        const providerSelect = screen.getByLabelText("Image generation provider");
        fireEvent.change(providerSelect, { target: { value: options.selectProvider } });
      }

      fireEvent.change(await screen.findByLabelText("Creative prompt"), {
        target: { value: "Studio watch shot" },
      });
      fireEvent.click(screen.getByLabelText("Send prompt"));

      expect(await screen.findByText("Done.")).toBeInTheDocument();
      const sent = recordedPayloads[0];
      return {
        provider: sent.provider as string | undefined,
        falModel: sent.falModel as string | undefined,
        hasFalModelKey: "falModel" in sent,
      };
    }

    // 1. Auto + health null -> does NOT attach falModel
    const autoPending = await runRoutingScenario({ healthResponse: "pending" });
    expect(autoPending).toEqual({ provider: "auto", falModel: undefined, hasFalModelKey: false });

    // 2. Auto + Cloudflare configured -> does NOT attach falModel
    const autoCf = await runRoutingScenario({
      healthResponse: { cloudflareConfigured: true, falConfigured: true },
    });
    expect(autoCf).toEqual({ provider: "auto", falModel: undefined, hasFalModelKey: false });

    // 3. Auto + Cloudflare unavailable + fal configured -> attaches default falModel
    const autoFalOnly = await runRoutingScenario({
      healthResponse: { cloudflareConfigured: false, falConfigured: true },
    });
    expect(autoFalOnly).toEqual({
      provider: "auto",
      falModel: "fal-ai/flux/schnell",
      hasFalModelKey: true,
    });

    // 4. Explicit fal selection -> preserves fal and attaches falModel
    const explicitFal = await runRoutingScenario({
      healthResponse: { cloudflareConfigured: true, falConfigured: true },
      selectProvider: "fal",
    });
    expect(explicitFal).toEqual({
      provider: "fal",
      falModel: "fal-ai/flux/schnell",
      hasFalModelKey: true,
    });

    // 5. Explicit Cloudflare selection -> preserves cloudflare without falModel
    const explicitCf = await runRoutingScenario({
      healthResponse: { cloudflareConfigured: true, falConfigured: true },
      selectProvider: "cloudflare",
    });
    expect(explicitCf).toEqual({ provider: "cloudflare", falModel: undefined, hasFalModelKey: false });
  });

  it("handles normal completion, explicit SSE error, unexpected EOF, cancellation, and stream resume accurately", async () => {
    const convId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let mode: "done" | "error" | "eof" | "cancel" = "done";
    let turnCounter = 0;
    let cancelledResponseId = "";
    let resumeCount = 0;

    function createOpenSseWithSnapshot(events: Array<{ event: string; data: unknown }>) {
      const encoder = new TextEncoder();
      return new ReadableStream<Uint8Array>({
        start(controller) {
          for (const evt of events) {
            controller.enqueue(encoder.encode(`event: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`));
          }
          // Leave open until aborted or cancelled in test
        },
      });
    }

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
              falConversationId: "fal_conv_sse",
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
        turnCounter += 1;
        const body = JSON.parse(String(init?.body)) as { prompt: string };
        const userMsg = {
          id: `u_sse_${turnCounter}`,
          role: "user",
          text: body.prompt,
          createdAt: new Date().toISOString(),
        };
        const astId = `ast_sse_${turnCounter}`;
        const respId = `resp_sse_${turnCounter}`;
        const runningSnapshot = {
          responseId: respId,
          conversationId: convId,
          falConversationId: "fal_conv_sse",
          status: "in_progress",
          phase: "running",
          sequenceNumber: 2,
          outputText: `Running ${mode}...`,
          planSummary: null,
          operations: [
            {
              id: `op_${turnCounter}`,
              kind: "generation",
              name: "fal-ai/flux/schnell",
              status: "in_progress",
              artifactIds: [],
              error: null,
            },
          ],
          activities: [],
          artifacts: [],
          finalArtifactIds: [],
          pendingInputs: [],
          error: null,
          stopped: false,
          terminal: false,
        };

        if (mode === "done") {
          return new Response(
            createSseStream([
              {
                event: "conversation",
                data: {
                  conversationId: convId,
                  falConversationId: "fal_conv_sse",
                  title: "SSE Test",
                  userMessage: userMsg,
                  assistantMessageId: astId,
                },
              },
              { event: "snapshot", data: { assistantMessageId: astId, snapshot: runningSnapshot } },
              {
                event: "done",
                data: {
                  assistantMessageId: astId,
                  snapshot: {
                    ...runningSnapshot,
                    status: "completed",
                    phase: "finished",
                    sequenceNumber: 3,
                    outputText: "Normal completion output.",
                    operations: [],
                    stopped: true,
                    terminal: true,
                  },
                },
              },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }

        if (mode === "error") {
          return new Response(
            createSseStream([
              {
                event: "conversation",
                data: {
                  conversationId: convId,
                  falConversationId: "fal_conv_sse",
                  title: "SSE Test",
                  userMessage: userMsg,
                  assistantMessageId: astId,
                },
              },
              { event: "snapshot", data: { assistantMessageId: astId, snapshot: runningSnapshot } },
              {
                event: "error",
                data: {
                  assistantMessageId: astId,
                  responseId: respId,
                  code: "FAL_AGENT_ERROR",
                  message: "Upstream model stream failed.",
                },
              },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }

        if (mode === "eof") {
          // Stream closes cleanly at EOF right after an in_progress snapshot without done/error
          return new Response(
            createSseStream([
              {
                event: "conversation",
                data: {
                  conversationId: convId,
                  falConversationId: "fal_conv_sse",
                  title: "SSE Test",
                  userMessage: userMsg,
                  assistantMessageId: astId,
                },
              },
              { event: "snapshot", data: { assistantMessageId: astId, snapshot: runningSnapshot } },
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }

        return new Response(
          createOpenSseWithSnapshot([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_sse",
                title: "SSE Test",
                userMessage: userMsg,
                assistantMessageId: astId,
              },
            },
            { event: "snapshot", data: { assistantMessageId: astId, snapshot: runningSnapshot } },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }

      if (url.endsWith("/api/responses/resp_sse_3/stream") && method === "GET") {
        resumeCount += 1;
        return new Response(
          createSseStream([
            {
              event: "done",
              data: {
                assistantMessageId: "ast_sse_3",
                snapshot: {
                  responseId: "resp_sse_3",
                  conversationId: convId,
                  falConversationId: "fal_conv_sse",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 4,
                  outputText: "Resumed stream completed.",
                  planSummary: null,
                  operations: [],
                  activities: [],
                  artifacts: [
                    {
                      id: "art_resumed_1",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "fal-ai/flux/schnell",
                      files: [
                        {
                          role: "primary",
                          url: "https://v3.fal.media/files/resumed/mug.png",
                          mimeType: "image/png",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["art_resumed_1"],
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

      const cancelMatch = url.match(/\/api\/responses\/(resp_sse_(\d+))\/cancel$/);
      if (cancelMatch && method === "POST") {
        cancelledResponseId = cancelMatch[1];
        const cancelTurn = cancelMatch[2];
        return jsonResponse({
          assistantMessageId: `ast_sse_${cancelTurn}`,
          snapshot: {
            responseId: cancelledResponseId,
            conversationId: convId,
            falConversationId: "fal_conv_sse",
            status: "cancelled",
            phase: "finished",
            sequenceNumber: 3,
            outputText: "Cancelled by user.",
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
        });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    stubAuthenticatedFetch(fetchMock);

    render(<App />);
    const input = await screen.findByLabelText("Creative prompt");

    // 1. Normal completion
    mode = "done";
    fireEvent.change(input, { target: { value: "Turn 1" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Normal completion output.")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();

    // 2. Explicit SSE error -> suppresses stale Generating state and Resume stream, shows Failed + Retry
    mode = "error";
    fireEvent.change(input, { target: { value: "Turn 2" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Upstream model stream failed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Retry/i })).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.queryByText("Generating")).not.toBeInTheDocument();
    expect(screen.queryByText("in progress")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Resume stream/i })).not.toBeInTheDocument();

    // 3. Unexpected EOF -> resets streaming state, preserves last snapshot & responseId, shows single Resume stream (NOT Completed)
    mode = "eof";
    fireEvent.change(input, { target: { value: "Turn 3" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Running eof...")).toBeInTheDocument();
    const resumeButtons = await screen.findAllByRole("button", { name: /Resume stream/i });
    expect(resumeButtons).toHaveLength(1);
    const eofResumeBtn = resumeButtons[0];
    expect(eofResumeBtn).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^Cancel$/i })).not.toBeInTheDocument();
    expect(screen.getAllByText("Completed")).toHaveLength(1);
    expect(screen.getAllByText("Generating")).toHaveLength(1);

    // 4. Resume after unexpected EOF -> completes and renders artifact
    fireEvent.click(eofResumeBtn);
    expect(await screen.findByText("Resumed stream completed.")).toBeInTheDocument();
    expect(resumeCount).toBe(1);
    expect((screen.getByAltText("fal-ai/flux/schnell") as HTMLImageElement).src).toBe(
      "https://v3.fal.media/files/resumed/mug.png",
    );

    // 5. Clicking Retry on Turn 2 re-submits the failed prompt and succeeds cleanly
    mode = "done";
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    await waitFor(() => {
      expect(screen.getAllByText("Normal completion output.").length).toBeGreaterThanOrEqual(2);
    });

    // 6. User cancellation -> cancels cleanly and settles state
    mode = "cancel";
    fireEvent.change(input, { target: { value: "Turn 4" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    const cancelBtn = await screen.findByRole("button", { name: /^Cancel$/i });
    fireEvent.click(cancelBtn);
    expect(await screen.findByText("Cancelled by user.")).toBeInTheDocument();
    expect(cancelledResponseId).toBe(`resp_sse_${turnCounter}`);
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
  });

  it("updates empty conversations on Video -> Image category switches, preserves pending attachments & existing messages, and fixes Cloudflare edit badge", async () => {
    const convId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let currentCategoryHint = "video";
    const patchedCategories: string[] = [];
    const sentPrompts: Array<{ prompt: string; categoryAtSend: string; attachmentCount: number }> = [];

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
        const body = JSON.parse(String(init?.body)) as { categoryHint?: string };
        currentCategoryHint = body.categoryHint ?? "general";
        return jsonResponse(
          {
            conversation: {
              id: convId,
              mode: "live",
              provider: "auto",
              falConversationId: null,
              title: "New Creative Session",
              categoryHint: currentCategoryHint,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }
      if (url.endsWith(`/api/conversations/${convId}`) && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as { categoryHint: string };
        currentCategoryHint = body.categoryHint;
        patchedCategories.push(currentCategoryHint);
        return jsonResponse({
          conversation: {
            id: convId,
            mode: "live",
            provider: "auto",
            falConversationId: null,
            title: "New Creative Session",
            categoryHint: currentCategoryHint,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [],
          },
        });
      }
      if (url.includes(`/api/media/upload?conversationId=${convId}`) && method === "POST") {
        return jsonResponse(
          {
            attachment: {
              id: "upl_cat_1",
              kind: "upload",
              mediaType: "image",
              mimeType: "image/png",
              label: "ref-mug.png",
              previewUrl: `/api/media/uploads/${convId}/upl_cat_1`,
            },
          },
          201,
        );
      }
      if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { prompt: string; attachments?: unknown[] };
        sentPrompts.push({
          prompt: body.prompt,
          categoryAtSend: currentCategoryHint,
          attachmentCount: body.attachments?.length ?? 0,
        });
        if (currentCategoryHint === "video") {
          return jsonResponse(
            { error: { code: "FAL_VIDEO_NOT_AUTHORIZED", message: "Video blocked" } },
            403,
          );
        }
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_cat",
                title: "Edited Mug",
                userMessage: {
                  id: "u_cat_1",
                  role: "user",
                  text: body.prompt,
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: "ast_cat_1",
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: "ast_cat_1",
                snapshot: {
                  responseId: "resp_cat_1",
                  conversationId: convId,
                  falConversationId: "fal_conv_cat",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText: "Image edit succeeded after category switch.",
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
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    stubAuthenticatedFetch(fetchMock);

    render(<App />);

    // 1. Image Studio -> Video Studio (no messages/attachments yet)
    fireEvent.click(await screen.findByRole("button", { name: "Image Studio" }));
    fireEvent.click(screen.getByRole("button", { name: "Video Studio" }));
    expect(await screen.findByText("Video Generation — Version 2 (Coming Soon)")).toBeInTheDocument();

    // 2. Upload image in Video Studio -> switch to Image Studio -> attachment preserved & category updated
    const fileInput = screen.getByLabelText("Upload reference image or video") as HTMLInputElement;
    const file = new File([new Uint8Array([137, 80, 78, 71])], "ref-mug.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(await screen.findByText("ref-mug.png")).toBeInTheDocument();

    // 3. Switching categories with pending attachments (Video -> Image -> Video -> Image) preserves attachment
    fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
    expect(screen.getByText("ref-mug.png")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Video Studio" }));
    expect(screen.getByText("ref-mug.png")).toBeInTheDocument();
    expect(screen.getByText("Coming Soon (V2)")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
    expect(screen.getByText("ref-mug.png")).toBeInTheDocument();

    await waitFor(() => {
      expect(patchedCategories).toEqual(["image", "video", "image"]);
    });

    // 4. Bug #4: Explicit Cloudflare provider with pending image attachment shows accurate edit badge (NOT "Cloudflare Config Needed")
    fireEvent.click(screen.getByText("Settings"));
    fireEvent.change(screen.getByLabelText("Live Image Provider"), {
      target: { value: "cloudflare" },
    });
    fireEvent.click(screen.getByText("Done"));
    expect(screen.getByText("Image Editing Requires fal")).toBeInTheDocument();
    expect(screen.queryByText("Cloudflare Config Needed")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Switch from Cloudflare to Auto for edits/i }));
    expect(screen.getByText("fal Agent Connected")).toBeInTheDocument();

    // 5. Submit edit prompt -> succeeds under updated "image" category
    fireEvent.change(screen.getByLabelText("Creative prompt"), {
      target: { value: "Place mug on warm oak" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Image edit succeeded after category switch.")).toBeInTheDocument();
    expect(sentPrompts).toEqual([
      { prompt: "Place mug on warm oak", categoryAtSend: "image", attachmentCount: 1 },
    ]);

    // 6. Switching categories via Sidebar with existing messages preserves messages without calling PATCH
    const patchCountBefore = patchedCategories.length;
    fireEvent.click(screen.getByRole("button", { name: /Video generation/i }));
    expect(screen.getByText("Image edit succeeded after category switch.")).toBeInTheDocument();
    expect(screen.getByText("Place mug on warm oak")).toBeInTheDocument();
    expect(patchedCategories.length).toBe(patchCountBefore);

    fireEvent.click(screen.getByRole("button", { name: /Image generation/i }));
    expect(screen.getByText("Image edit succeeded after category switch.")).toBeInTheDocument();
  });

  it("preserves uploaded attachments and synchronizes category when switching Video -> Image during createConversation or upload", async () => {
    function createDeferred<T>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    async function runPendingRaceScenario(phaseToHold: "upload" | "create") {
      cleanup();
      window.sessionStorage.clear();

      const convId =
        phaseToHold === "upload"
          ? "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
          : "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      let createdCount = 0;
      let currentCategoryHint = "video";
      const uploadedToConversations: string[] = [];
      const patchedCategories: string[] = [];
      const sentMessages: Array<{
        conversationId: string;
        categoryAtSend: string;
        prompt: string;
        attachments: Array<{ kind: string; id: string }>;
      }> = [];

      const createGate = createDeferred<void>();
      const uploadGate = createDeferred<void>();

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
          createdCount += 1;
          const body = JSON.parse(String(init?.body)) as { categoryHint?: string };
          currentCategoryHint = body.categoryHint ?? "general";
          if (phaseToHold === "create") {
            await createGate.promise;
          }
          return jsonResponse(
            {
              conversation: {
                id: convId,
                mode: "live",
                provider: "auto",
                falConversationId: null,
                title: "New Creative Session",
                categoryHint: currentCategoryHint,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                activeResponseId: null,
                messages: [],
              },
            },
            201,
          );
        }
        if (url.endsWith(`/api/conversations/${convId}`) && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as { categoryHint: string };
          currentCategoryHint = body.categoryHint;
          patchedCategories.push(currentCategoryHint);
          return jsonResponse({
            conversation: {
              id: convId,
              mode: "live",
              provider: "auto",
              falConversationId: null,
              title: "New Creative Session",
              categoryHint: currentCategoryHint,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          });
        }
        if (url.includes("/api/media/upload?conversationId=") && method === "POST") {
          const matchedConvId = url.split("conversationId=")[1]?.split("&")[0] ?? "";
          uploadedToConversations.push(matchedConvId);
          if (phaseToHold === "upload") {
            await uploadGate.promise;
          }
          return jsonResponse(
            {
              attachment: {
                id: `upl_${phaseToHold}_1`,
                kind: "upload",
                mediaType: "image",
                mimeType: "image/png",
                label: `ref-${phaseToHold}.png`,
                previewUrl: `/api/media/uploads/${matchedConvId}/upl_${phaseToHold}_1`,
              },
            },
            201,
          );
        }
        if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
          const body = JSON.parse(String(init?.body)) as {
            prompt: string;
            attachments?: Array<{ kind: string; id: string }>;
          };
          sentMessages.push({
            conversationId: convId,
            categoryAtSend: currentCategoryHint,
            prompt: body.prompt,
            attachments: body.attachments ?? [],
          });
          return new Response(
            createSseStream([
              {
                event: "conversation",
                data: {
                  conversationId: convId,
                  falConversationId: "fal_conv_race",
                  title: "Race Edit",
                  userMessage: {
                    id: "u_race_1",
                    role: "user",
                    text: body.prompt,
                    createdAt: new Date().toISOString(),
                  },
                  assistantMessageId: "ast_race_1",
                },
              },
              {
                event: "done",
                data: {
                  assistantMessageId: "ast_race_1",
                  snapshot: {
                    responseId: "resp_race_1",
                    conversationId: convId,
                    falConversationId: "fal_conv_race",
                    status: "completed",
                    phase: "finished",
                    sequenceNumber: 2,
                    outputText: `Completed ${phaseToHold} race edit.`,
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
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });
      stubAuthenticatedFetch(fetchMock);

      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Video Studio" }));
      expect(await screen.findByText("Video Generation — Version 2 (Coming Soon)")).toBeInTheDocument();

      const fileInput = screen.getByLabelText("Upload reference image or video") as HTMLInputElement;
      const file = new File([new Uint8Array([137, 80, 78, 71])], `ref-${phaseToHold}.png`, {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [file] } });

      if (phaseToHold === "upload") {
        await waitFor(() => {
          expect(uploadedToConversations).toEqual([convId]);
        });
        // Switch Video -> Image while upload is still in flight
        fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
        await waitFor(() => {
          expect(patchedCategories).toEqual(["image"]);
        });
        uploadGate.resolve();
      } else {
        await waitFor(() => {
          expect(createdCount).toBe(1);
        });
        // Switch Video -> Image while createConversation is still pending
        fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
        createGate.resolve();
      }

      expect(await screen.findByText(`ref-${phaseToHold}.png`)).toBeInTheDocument();
      await waitFor(() => {
        expect(patchedCategories).toEqual(["image"]);
      });

      fireEvent.change(screen.getByLabelText("Creative prompt"), {
        target: { value: "Restyle mug in studio light" },
      });
      fireEvent.click(screen.getByLabelText("Send prompt"));

      expect(await screen.findByText(`Completed ${phaseToHold} race edit.`)).toBeInTheDocument();
      expect(createdCount).toBe(1);
      expect(uploadedToConversations).toEqual([convId]);
      expect(sentMessages).toEqual([
        {
          conversationId: convId,
          categoryAtSend: "image",
          prompt: "Restyle mug in studio light",
          attachments: [{ kind: "upload", id: `upl_${phaseToHold}_1` }],
        },
      ]);
    }

    // 1. Switching Video -> Image while an upload request is pending
    await runPendingRaceScenario("upload");
    // 2. Switching categories while createConversation is pending
    await runPendingRaceScenario("create");
  });

  it("serializes rapid category switches, rolls back failed PATCH to allow retry, and waits for category sync before sending prompts", async () => {
    const convId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    let currentCategoryHint = "video";
    let inFlightPatches = 0;
    let peakInFlightPatches = 0;
    const patchedCategories: string[] = [];
    const sentMessages: Array<{
      conversationId: string;
      categoryAtSend: string;
      prompt: string;
      attachmentIds: string[];
    }> = [];

    function createDeferred<T>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    }

    let nextPatchGate: ReturnType<typeof createDeferred<void>> | null = null;
    let failNextPatch = false;
    let turnIndex = 0;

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
        const body = JSON.parse(String(init?.body)) as { categoryHint?: string };
        currentCategoryHint = body.categoryHint ?? "general";
        return jsonResponse(
          {
            conversation: {
              id: convId,
              mode: "live",
              provider: "auto",
              falConversationId: null,
              title: "New Creative Session",
              categoryHint: currentCategoryHint,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          },
          201,
        );
      }
      if (url.endsWith(`/api/conversations/${convId}`) && method === "PATCH") {
        inFlightPatches += 1;
        peakInFlightPatches = Math.max(peakInFlightPatches, inFlightPatches);
        try {
          const body = JSON.parse(String(init?.body)) as { categoryHint: string };
          const gate = nextPatchGate;
          if (gate) {
            nextPatchGate = null;
            await gate.promise;
          }
          patchedCategories.push(body.categoryHint);
          if (failNextPatch) {
            failNextPatch = false;
            return jsonResponse(
              { error: { code: "SYNC_FAILED", message: "Category sync failed temporarily." } },
              500,
            );
          }
          currentCategoryHint = body.categoryHint;
          return jsonResponse({
            conversation: {
              id: convId,
              mode: "live",
              provider: "auto",
              falConversationId: null,
              title: "New Creative Session",
              categoryHint: currentCategoryHint,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              messages: [],
            },
          });
        } finally {
          inFlightPatches -= 1;
        }
      }
      if (url.includes(`/api/media/upload?conversationId=${convId}`) && method === "POST") {
        return jsonResponse(
          {
            attachment: {
              id: "upl_sync_1",
              kind: "upload",
              mediaType: "image",
              mimeType: "image/png",
              label: "ref-sync.png",
              previewUrl: `/api/media/uploads/${convId}/upl_sync_1`,
            },
          },
          201,
        );
      }
      if (url.endsWith(`/api/conversations/${convId}/messages`) && method === "POST") {
        turnIndex += 1;
        const body = JSON.parse(String(init?.body)) as {
          prompt: string;
          attachments?: Array<{ id: string }>;
        };
        sentMessages.push({
          conversationId: convId,
          categoryAtSend: currentCategoryHint,
          prompt: body.prompt,
          attachmentIds: (body.attachments ?? []).map((item) => item.id),
        });
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: convId,
                falConversationId: "fal_conv_sync",
                title: "Synced Edit",
                userMessage: {
                  id: `u_s_${turnIndex}`,
                  role: "user",
                  text: body.prompt,
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: `ast_s_${turnIndex}`,
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: `ast_s_${turnIndex}`,
                snapshot: {
                  responseId: `resp_s_${turnIndex}`,
                  conversationId: convId,
                  falConversationId: "fal_conv_sync",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText: "Synced category prompt completed.",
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
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    stubAuthenticatedFetch(fetchMock);

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Video Studio" }));
    expect(await screen.findByText("Video Generation — Version 2 (Coming Soon)")).toBeInTheDocument();

    const fileInput = screen.getByLabelText("Upload reference image or video") as HTMLInputElement;
    const file = new File([new Uint8Array([137, 80, 78, 71])], "ref-sync.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(await screen.findByText("ref-sync.png")).toBeInTheDocument();

    // 3. Rapid Video -> Image -> Video switches serialize PATCH calls and prevent older "image" response from overwriting "video"
    const patch1Gate = createDeferred<void>();
    nextPatchGate = patch1Gate;
    fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
    await waitFor(() => {
      expect(inFlightPatches).toBe(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Video Studio" }));
    // Second PATCH is serialized behind the first, and UI already shows Video Studio
    expect(screen.getByText("Coming Soon (V2)")).toBeInTheDocument();
    expect(peakInFlightPatches).toBe(1);

    patch1Gate.resolve();
    await waitFor(() => {
      expect(patchedCategories).toEqual(["image", "video"]);
    });
    expect(peakInFlightPatches).toBe(1);
    expect(screen.getByText("Coming Soon (V2)")).toBeInTheDocument();
    expect(currentCategoryHint).toBe("video");

    // 4. PATCH failure restores last confirmed category ("video"), preserves attachment, and allows retrying "image"
    failNextPatch = true;
    fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
    expect(await screen.findByText("Category sync failed temporarily.")).toBeInTheDocument();
    expect(screen.getByText("Video Generation — Version 2 (Coming Soon)")).toBeInTheDocument();
    expect(screen.getByText("Coming Soon (V2)")).toBeInTheDocument();
    expect(screen.getByText("ref-sync.png")).toBeInTheDocument();
    expect(currentCategoryHint).toBe("video");

    // 5. Retry the same category ("Image Studio") while holding its PATCH, and submit prompt immediately
    const retryPatchGate = createDeferred<void>();
    nextPatchGate = retryPatchGate;
    fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
    expect(screen.getByText("ref-sync.png")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Creative prompt"), {
      target: { value: "Warm studio lighting" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));

    // Prompt submission waits for the in-flight category PATCH before calling POST /messages
    expect(sentMessages).toHaveLength(0);
    retryPatchGate.resolve();

    expect(await screen.findByText("Synced category prompt completed.")).toBeInTheDocument();
    expect(patchedCategories).toEqual(["image", "video", "image", "image"]);
    expect(sentMessages).toEqual([
      {
        conversationId: convId,
        categoryAtSend: "image",
        prompt: "Warm studio lighting",
        attachmentIds: ["upl_sync_1"],
      },
    ]);
  });

  it("cleans up newly created empty conversations on 415/413 failed uploads while preserving existing conversations and valid attachments", async () => {
    let convCounter = 0;
    const deletedConvIds: string[] = [];
    const existingConvId = "99999999-9999-4999-8999-999999999999";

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
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({
          conversations: [
            {
              id: existingConvId,
              mode: "live",
              provider: "auto",
              falConversationId: "fal_existing_1",
              title: "Existing Ceramic Project",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 2,
              lastMessagePreview: "Blue mug",
              activeResponseId: null,
            },
          ],
        });
      }
      if (url.endsWith(`/api/conversations/${existingConvId}?sync=true`) && method === "GET") {
        return jsonResponse({
          conversation: {
            id: existingConvId,
            mode: "live",
            provider: "auto",
            falConversationId: "fal_existing_1",
            title: "Existing Ceramic Project",
            categoryHint: "image",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [
              {
                id: "u_exist_1",
                role: "user",
                text: "Blue mug",
                createdAt: new Date().toISOString(),
              },
              {
                id: "a_exist_1",
                role: "assistant",
                text: "Existing response kept safely.",
                createdAt: new Date().toISOString(),
              },
            ],
          },
        });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        convCounter += 1;
        const body = JSON.parse(String(init?.body)) as { categoryHint?: string };
        return jsonResponse(
          {
            conversation: {
              id: `10000000-0000-4000-8000-00000000000${convCounter}`,
              mode: "live",
              provider: "auto",
              falConversationId: null,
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
      if (url.includes("/api/conversations/") && method === "PATCH") {
        const matchedId = url.split("/api/conversations/")[1]?.split("?")[0] ?? "";
        const body = JSON.parse(String(init?.body)) as { categoryHint: string };
        return jsonResponse({
          conversation: {
            id: matchedId,
            mode: "live",
            provider: "auto",
            falConversationId: null,
            title: "New Creative Session",
            categoryHint: body.categoryHint,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [],
          },
        });
      }
      if (url.includes("/api/conversations/") && method === "DELETE") {
        const matchedId = url.split("/api/conversations/")[1]?.split("?")[0] ?? "";
        deletedConvIds.push(matchedId);
        return jsonResponse({ id: matchedId, deleted: true });
      }
      if (url.includes("/api/media/upload?conversationId=") && method === "POST") {
        const matchedConvId = url.split("conversationId=")[1]?.split("&")[0] ?? "";
        const filename = decodeURIComponent(
          new Headers(init?.headers).get("X-Filename") ?? "",
        );
        if (filename === "bad-text.txt") {
          return jsonResponse(
            {
              error: {
                code: "UNSUPPORTED_MEDIA_TYPE",
                message: "Unsupported file format. Upload a PNG, JPEG, WebP, GIF, MP4, WebM, or MOV file.",
              },
            },
            415,
          );
        }
        if (filename === "huge.png") {
          return jsonResponse(
            {
              error: {
                code: "MEDIA_TOO_LARGE",
                message: "Uploaded file exceeds size limit (15 MB for images).",
              },
            },
            413,
          );
        }
        return jsonResponse(
          {
            attachment: {
              id: `upl_valid_${matchedConvId.slice(-1)}`,
              kind: "upload",
              mediaType: "image",
              mimeType: "image/png",
              label: filename,
              previewUrl: `/api/media/uploads/${matchedConvId}/upl_valid_${matchedConvId.slice(-1)}`,
            },
          },
          201,
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    stubAuthenticatedFetch(fetchMock);

    render(<App />);
    await screen.findByLabelText("Upload reference image or video");
    const fileInput = () =>
      screen.getByLabelText("Upload reference image or video") as HTMLInputElement;

    // 1. 415 on first upload from blank session creates conv 1 then cleans it up via DELETE
    fireEvent.change(fileInput(), {
      target: { files: [new File(["nope"], "bad-text.txt", { type: "text/plain" })] },
    });
    expect(
      await screen.findByText(/Unsupported file format\. Upload a PNG, JPEG, WebP/i),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(deletedConvIds).toEqual(["10000000-0000-4000-8000-000000000001"]);
    });
    expect(window.sessionStorage.getItem("creativeflow_active_conversation_id")).toBeNull();

    // 2. 413 on first upload from blank Video Studio creates conv 2, cleans it up, and preserves Video Studio category
    fireEvent.click(screen.getByRole("button", { name: "Video Studio" }));
    expect(await screen.findByText("Video Generation — Version 2 (Coming Soon)")).toBeInTheDocument();
    fireEvent.change(fileInput(), {
      target: { files: [new File([new Uint8Array(64)], "huge.png", { type: "image/png" })] },
    });
    expect(await screen.findByText(/Uploaded file exceeds size limit/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(deletedConvIds).toEqual([
        "10000000-0000-4000-8000-000000000001",
        "10000000-0000-4000-8000-000000000002",
      ]);
    });
    expect(screen.getByText("Video Generation — Version 2 (Coming Soon)")).toBeInTheDocument();

    // 3. Multi-file upload [valid.png, bad-text.txt] creates conv 3, keeps valid.png, shows 415, and NEVER deletes conv 3
    fireEvent.click(screen.getByRole("button", { name: "Image Studio" }));
    fireEvent.change(fileInput(), {
      target: {
        files: [
          new File([new Uint8Array([137, 80, 78, 71])], "valid.png", { type: "image/png" }),
          new File(["nope"], "bad-text.txt", { type: "text/plain" }),
        ],
      },
    });
    expect(await screen.findByText("valid.png")).toBeInTheDocument();
    expect(await screen.findByText(/Unsupported file format/i)).toBeInTheDocument();
    expect(deletedConvIds).toHaveLength(2);

    // 4. Second failed upload on conv 3 (which already has a valid attachment) must NOT delete conv 3 or valid.png
    fireEvent.change(fileInput(), {
      target: { files: [new File([new Uint8Array(64)], "huge.png", { type: "image/png" })] },
    });
    expect(await screen.findByText(/Uploaded file exceeds size limit/i)).toBeInTheDocument();
    expect(screen.getByText("valid.png")).toBeInTheDocument();
    expect(deletedConvIds).toHaveLength(2);

    // 5. Failed upload inside an existing conversation with messages must NEVER delete that conversation
    fireEvent.click(screen.getByText("Existing Ceramic Project"));
    expect(await screen.findByText("Existing response kept safely.")).toBeInTheDocument();
    fireEvent.change(fileInput(), {
      target: { files: [new File(["nope"], "bad-text.txt", { type: "text/plain" })] },
    });
    expect(await screen.findByText(/Unsupported file format/i)).toBeInTheDocument();
    expect(screen.getByText("Existing response kept safely.")).toBeInTheDocument();
    expect(deletedConvIds).toHaveLength(2);
  });

  it("keeps sidebar delete accessible without hover, never selects on delete click, and uses accurate Demo Mode placeholder", async () => {
    const selectedConvIds: string[] = [];
    const deletedConvIds: string[] = [];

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
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({
          conversations: [
            {
              id: "conv_side_1",
              mode: "live",
              provider: "auto",
              falConversationId: "fal_side_1",
              title: "Touch Delete Target",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 2,
              lastMessagePreview: "Test preview",
              activeResponseId: null,
            },
          ],
        });
      }
      if (url.includes("/api/conversations/conv_side_1") && method === "GET") {
        selectedConvIds.push("conv_side_1");
        return jsonResponse({
          conversation: {
            id: "conv_side_1",
            mode: "live",
            provider: "auto",
            falConversationId: "fal_side_1",
            title: "Touch Delete Target",
            categoryHint: "image",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [],
          },
        });
      }
      if (url.endsWith("/api/conversations/conv_side_1") && method === "DELETE") {
        deletedConvIds.push("conv_side_1");
        return jsonResponse({ id: "conv_side_1", deleted: true });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    stubAuthenticatedFetch(fetchMock);

    render(<App />);

    const deleteBtn = await screen.findByLabelText("Delete conversation Touch Delete Target");
    // Visible by default for mobile/tablet & touchscreens while keeping hover-capable desktop auto-hide
    expect(deleteBtn.className).toContain("opacity-85");
    expect(deleteBtn.className).toContain("[@media(hover:hover)]:lg:opacity-0");
    expect(deleteBtn.className).toContain("[@media(hover:hover)]:lg:group-hover:opacity-100");
    expect(deleteBtn.className).not.toMatch(/(?:^|\s)opacity-0(?:\s|$)/);

    // Direct tap/click without hover deletes cleanly and does NOT select/load the conversation
    fireEvent.click(deleteBtn);
    await waitFor(() => {
      expect(deletedConvIds).toEqual(["conv_side_1"]);
    });
    expect(selectedConvIds).toEqual([]);
    expect(screen.queryByLabelText("Delete conversation Touch Delete Target")).not.toBeInTheDocument();

    // Demo Mode blank composer placeholder should not claim video is unavailable in Demo Mode
    fireEvent.click(screen.getByRole("button", { name: /Demo Mode/i }));
    const promptInput = await screen.findByLabelText("Creative prompt");
    expect(promptInput).toHaveAttribute(
      "placeholder",
      "Describe an image or video sample to preview in Demo Mode...",
    );
  });

  it("renders distinct Demo Mode samples and category-aligned neutral placeholders across prompt categories without defaulting to studio-mug", async () => {
    const demoConvId = "77777777-7777-4777-8777-777777777777";
    let turnCounter = 0;

    const categoryScenarios: Array<{
      prompt: string;
      category: string;
      assetUrl: string;
      mediaType: "image" | "video";
      mimeType: string;
      producedBy: string;
      isPlaceholder: boolean;
    }> = [
      {
        prompt: "Golden retriever in a park",
        category: "Animals & Pets",
        assetUrl: "/api/demo/assets/neutral-placeholder",
        mediaType: "image",
        mimeType: "image/svg+xml",
        producedBy: "Neutral Demo Placeholder · Animals & Pets",
        isPlaceholder: true,
      },
      {
        prompt: "Luxury wristwatch",
        category: "Luxury Product Photography",
        assetUrl: "/api/demo/assets/neutral-placeholder",
        mediaType: "image",
        mimeType: "image/svg+xml",
        producedBy: "Neutral Demo Placeholder · Luxury Product Photography",
        isPlaceholder: true,
      },
      {
        prompt: "Fantasy castle",
        category: "Fantasy & Architecture",
        assetUrl: "/api/demo/assets/neutral-placeholder",
        mediaType: "image",
        mimeType: "image/svg+xml",
        producedBy: "Neutral Demo Placeholder · Fantasy & Architecture",
        isPlaceholder: true,
      },
      {
        prompt: "Anime explorer",
        category: "Anime & Character Illustration",
        assetUrl: "/api/demo/assets/neutral-placeholder",
        mediaType: "image",
        mimeType: "image/svg+xml",
        producedBy: "Neutral Demo Placeholder · Anime & Character Illustration",
        isPlaceholder: true,
      },
      {
        prompt: "Coffee shop promotional poster",
        category: "Marketing & Promotional Poster",
        assetUrl: "/api/demo/assets/neutral-placeholder",
        mediaType: "image",
        mimeType: "image/svg+xml",
        producedBy: "Neutral Demo Placeholder · Marketing & Promotional Poster",
        isPlaceholder: true,
      },
      {
        prompt: "Image background replacement",
        category: "Image Editing & Background Replacement",
        assetUrl: "/api/demo/assets/neutral-placeholder",
        mediaType: "image",
        mimeType: "image/svg+xml",
        producedBy: "Neutral Demo Placeholder · Image Editing & Background Replacement",
        isPlaceholder: true,
      },
      {
        prompt: "Watercolor transformation",
        category: "Artistic Style Transfer",
        assetUrl: "/api/demo/assets/neutral-placeholder",
        mediaType: "image",
        mimeType: "image/svg+xml",
        producedBy: "Neutral Demo Placeholder · Artistic Style Transfer",
        isPlaceholder: true,
      },
      {
        prompt: "Editorial cyberpunk portrait",
        category: "Editorial Portrait & Urban Cyberpunk",
        assetUrl: "/api/demo/assets/cyberpunk-portrait",
        mediaType: "image",
        mimeType: "image/jpeg",
        producedBy: "Demo Sample · Editorial Portrait",
        isPlaceholder: false,
      },
      {
        prompt: "Coastal drone motion video",
        category: "Coastal & Nature Motion Video",
        assetUrl: "/api/demo/assets/coastal-video",
        mediaType: "video",
        mimeType: "video/mp4",
        producedBy: "Demo Sample · Coastal Motion Video",
        isPlaceholder: false,
      },
    ];

    const scenarioByPrompt = new Map(categoryScenarios.map((s) => [s.prompt, s]));

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.endsWith("/api/health")) {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: false,
          cloudflareConfigured: false,
          demoAvailable: true,
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          {
            conversation: {
              id: demoConvId,
              mode: "demo",
              provider: "auto",
              falConversationId: "demo_conv_cats",
              title: "Demo Category Sweep",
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
      if (url.endsWith(`/api/conversations/${demoConvId}/messages`) && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { prompt: string };
        const scenario = scenarioByPrompt.get(body.prompt);
        if (!scenario) {
          throw new Error(`Unexpected prompt in test: ${body.prompt}`);
        }
        turnCounter += 1;
        const turn = turnCounter;
        const artifactId = `demo_art_cat_${turn}`;
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: demoConvId,
                falConversationId: "demo_conv_cats",
                title: "Demo Category Sweep",
                userMessage: {
                  id: `u_cat_${turn}`,
                  role: "user",
                  text: body.prompt,
                  createdAt: new Date().toISOString(),
                },
                assistantMessageId: `ast_cat_${turn}`,
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: `ast_cat_${turn}`,
                snapshot: {
                  responseId: `resp_cat_${turn}`,
                  conversationId: demoConvId,
                  falConversationId: "demo_conv_cats",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText: `Demo Mode result ${turn}: ${scenario.category}`,
                  planSummary: `Mode: Explicit Demo Mode\nBrief: "${body.prompt}"\nCategory: ${scenario.category}\nOutput: ${scenario.producedBy}`,
                  operations: [],
                  activities: [],
                  artifacts: [
                    {
                      id: artifactId,
                      kind: "media",
                      mediaType: scenario.mediaType,
                      producedBy: scenario.producedBy,
                      isDemoSample: true,
                      ...(scenario.isPlaceholder ? { isDemoPlaceholder: true } : {}),
                      demoCategory: scenario.category,
                      files: [
                        {
                          role: "primary",
                          url: scenario.assetUrl,
                          mimeType: scenario.mimeType,
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: [artifactId],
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
    stubAuthenticatedFetch(fetchMock);

    const { container } = render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: /Try Demo Mode/i }));
    const textarea = await screen.findByLabelText("Creative prompt");

    for (let idx = 0; idx < categoryScenarios.length; idx += 1) {
      const scenario = categoryScenarios[idx];
      fireEvent.change(textarea, { target: { value: scenario.prompt } });
      fireEvent.click(screen.getByLabelText("Send prompt"));

      expect(
        await screen.findByText(`Demo Mode result ${idx + 1}: ${scenario.category}`),
      ).toBeInTheDocument();

      // Creative Plan and displayed card both describe the exact same category
      expect(screen.getAllByText(scenario.category).length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText(scenario.producedBy).length).toBeGreaterThanOrEqual(1);

      if (scenario.mediaType === "image") {
        const img = screen.getByAltText(scenario.producedBy) as HTMLImageElement;
        expect(img.getAttribute("src")).toBe(scenario.assetUrl);
        expect(img.getAttribute("src")).not.toBe("/api/demo/assets/studio-mug");
      } else {
        const video = container.querySelector("video");
        expect(video?.getAttribute("src")).toBe(scenario.assetUrl);
      }
    }

    // Neutral Placeholder badges rendered for unmatched prompts without mug fallback
    expect(screen.getAllByText("Neutral Placeholder").length).toBeGreaterThanOrEqual(7);
    expect(container.querySelector('img[src="/api/demo/assets/studio-mug"]')).toBeNull();
  }, 15000);

  it("requires evaluator login on mount, handles invalid and rate-limited credentials, logs in, and signs out cleanly", async () => {
    let loginAttempts = 0;
    const seenHeaders: Array<{ url: string; auth: string | null }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const authHeader = new Headers(init?.headers).get("Authorization");
      seenHeaders.push({ url, auth: authHeader });

      if (url.endsWith("/api/auth/login") && method === "POST") {
        const body = JSON.parse(String(init?.body)) as { username: string; password: string };
        loginAttempts += 1;
        if (body.password === "wrong-pass") {
          return jsonResponse(
            {
              error: {
                code: "INVALID_CREDENTIALS",
                message: "Invalid evaluator username or password.",
              },
            },
            401,
          );
        }
        if (body.username === "locked_eval") {
          return jsonResponse(
            {
              error: {
                code: "LOGIN_RATE_LIMITED",
                message: "Too many login attempts. Please wait before trying again.",
              },
            },
            429,
          );
        }
        return jsonResponse({
          token: "signed_in_eval_token_1",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          ...TEST_AUTH_SESSION,
        });
      }

      if (url.endsWith("/api/auth/logout") && method === "POST") {
        return jsonResponse({ ok: true });
      }

      if (url.endsWith("/api/health/status") && method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: false,
          cloudflareConfigured: false,
          demoAvailable: true,
          timestamp: new Date().toISOString(),
        });
      }

      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }

      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    // Unauthenticated users see LoginScreen and private studio endpoints are not called
    expect(await screen.findByText("Private Evaluator Studio Sign In")).toBeInTheDocument();
    expect(screen.getByText(/Public signup is disabled/i)).toBeInTheDocument();
    expect(seenHeaders).toHaveLength(0);

    const usernameInput = screen.getByLabelText("Evaluator Username");
    const passwordInput = screen.getByLabelText("Password");
    const submitBtn = screen.getByRole("button", { name: /Sign In to Studio/i });

    // Invalid login renders safe 401 message
    fireEvent.change(usernameInput, { target: { value: "evaluator1" } });
    fireEvent.change(passwordInput, { target: { value: "wrong-pass" } });
    fireEvent.click(submitBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Invalid evaluator username or password.",
    );

    // Rate-limited login renders 429 message
    fireEvent.change(usernameInput, { target: { value: "locked_eval" } });
    fireEvent.change(passwordInput, { target: { value: "any-pass" } });
    fireEvent.click(submitBtn);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many login attempts. Please wait before trying again.",
    );

    // Valid evaluator login transitions to Studio with user identity and quota
    fireEvent.change(usernameInput, { target: { value: "evaluator1" } });
    fireEvent.change(passwordInput, { target: { value: "ValidPassword-2026!" } });
    fireEvent.click(submitBtn);

    expect(await screen.findByText("Describe what you want to create.")).toBeInTheDocument();
    expect(screen.getByText("GoStudio Evaluator 1")).toBeInTheDocument();
    expect(screen.getByText("2/25 live runs today")).toBeInTheDocument();
    expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBe(
      "signed_in_eval_token_1",
    );
    expect(loginAttempts).toBe(3);

    await waitFor(() => {
      expect(
        seenHeaders.some(
          (entry) =>
            entry.url.endsWith("/api/health/status") &&
            entry.auth === "Bearer signed_in_eval_token_1",
        ),
      ).toBe(true);
    });

    // Sign out revokes session and returns to LoginScreen
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Private Evaluator Studio Sign In")).toBeInTheDocument();
    expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBeNull();
  });

  it("handles expired sessions on mount and mid-session 401 responses by returning to login screen", async () => {
    // 1. Stale token rejected by /api/auth/me on mount
    window.sessionStorage.setItem("creativeflow_auth_token", "expired_token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/auth/me")) {
          return jsonResponse(
            { error: { code: "SESSION_EXPIRED", message: "Session has expired." } },
            401,
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    render(<App />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your session has expired. Please sign in again.",
    );
    expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBeNull();

    cleanup();

    // 2. Mid-session 401 on protected action returns user to LoginScreen
    stubAuthenticatedFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/health") && method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: false,
          cloudflareConfigured: false,
          demoAvailable: true,
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse(
          { error: { code: "SESSION_EXPIRED", message: "Your session expired during work." } },
          401,
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    render(<App />);
    const textarea = await screen.findByLabelText("Creative prompt");
    fireEvent.change(textarea, { target: { value: "Sunset over neon bay" } });
    fireEvent.click(screen.getByLabelText("Send prompt"));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your session expired during work.",
    );
    expect(screen.getByText("Private Evaluator Studio Sign In")).toBeInTheDocument();
    expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBeNull();
  });

  it("M-4: never falls back to unsigned download URLs and refreshes expired signed media URLs via POST /api/media/refresh", async () => {
    const convId = "99999999-9999-4999-8999-999999999999";
    const refreshCalls: Array<{ conversationId: string; artifactId?: string; fileIndex?: number }> = [];
    let shouldFailRefresh = false;

    const expiredPreviewUrl = `/api/media/assets/${convId}/art_exp/0?uid=eval_test_1&exp=1000&sig=expired_sig`;
    const expiredDownloadUrl = `/api/media/download?conversationId=${convId}&artifactId=art_exp&fileIndex=0&uid=eval_test_1&exp=1000&sig=expired_dl_sig`;
    const freshPreviewUrl = `/api/media/assets/${convId}/art_exp/0?uid=eval_test_1&exp=4102444800&sig=fresh_preview_sig`;
    const freshDownloadUrl = `/api/media/download?conversationId=${convId}&artifactId=art_exp&fileIndex=0&uid=eval_test_1&exp=4102444800&sig=fresh_dl_sig`;

    stubAuthenticatedFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/health") && method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          cloudflareConfigured: false,
          demoAvailable: true,
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent")) {
        return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({
          conversations: [
            {
              id: convId,
              mode: "live",
              falConversationId: "fal_conv_m4",
              title: "Signed Media Refresh",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              activeResponseId: null,
              lastMessagePreview: "Rendered image",
              messageCount: 1,
            },
          ],
        });
      }
      if (url.includes(`/api/conversations/${convId}`) && method === "GET") {
        return jsonResponse({
          conversation: {
            id: convId,
            mode: "live",
            falConversationId: "fal_conv_m4",
            title: "Signed Media Refresh",
            categoryHint: "image",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [
              {
                id: "ast_m4_1",
                role: "assistant",
                text: "First image with missing downloadUrl",
                createdAt: new Date().toISOString(),
                snapshot: {
                  responseId: "resp_m4_1",
                  conversationId: convId,
                  falConversationId: "fal_conv_m4",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 1,
                  outputText: "Artifact missing downloadUrl",
                  planSummary: null,
                  operations: [],
                  activities: [],
                  artifacts: [
                    {
                      id: "art_no_dl",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "Model A",
                      files: [
                        {
                          role: "primary",
                          url: `/api/media/assets/${convId}/art_no_dl/0?uid=eval_test_1&exp=4102444800&sig=valid_img_a`,
                          mimeType: "image/png",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                    {
                      id: "art_exp",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "Model B",
                      files: [
                        {
                          role: "primary",
                          url: expiredPreviewUrl,
                          downloadUrl: expiredDownloadUrl,
                          mimeType: "image/png",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                    {
                      id: "art_exp_dl",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "Model C",
                      files: [
                        {
                          role: "primary",
                          url: `/api/media/assets/${convId}/art_exp_dl/0?uid=eval_test_1&exp=4102444800&sig=valid_img_c`,
                          downloadUrl: `/api/media/download?conversationId=${convId}&artifactId=art_exp_dl&fileIndex=0&uid=eval_test_1&exp=1000&sig=expired_dl_c`,
                          mimeType: "image/png",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["art_no_dl", "art_exp", "art_exp_dl"],
                  pendingInputs: [],
                  error: null,
                  isDemo: false,
                  stopped: true,
                  terminal: true,
                },
              },
            ],
          },
        });
      }
      if (url.endsWith("/api/media/refresh") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          conversationId: string;
          artifactId?: string;
          fileIndex?: number;
        };
        refreshCalls.push(body);
        if (shouldFailRefresh) {
          return jsonResponse(
            {
              error: {
                code: "ARTIFACT_EXPIRED",
                message: "Artifact media URL expired upstream and could not be refreshed.",
              },
            },
            410,
          );
        }
        return jsonResponse({
          previewUrl: freshPreviewUrl,
          downloadUrl: freshDownloadUrl,
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    try {
      render(<App />);
      const convButton = await screen.findByText("Signed Media Refresh");
      fireEvent.click(convButton);

      const imgA = await screen.findByAltText("Model A");
      expect(imgA).toBeInTheDocument();

      // 1. Artifact missing downloadUrl renders a Download button (NEVER an unsigned <a> href)
      const anchors = Array.from(document.querySelectorAll("a"));
      for (const a of anchors) {
        const href = a.getAttribute("href") ?? "";
        if (href.includes("/api/media/download")) {
          expect(href).toContain("sig=");
        }
      }
      // 1. Clicking Download button when downloadUrl is missing triggers /api/media/refresh
      const dlButton = screen.getByRole("button", { name: "Download" });
      fireEvent.click(dlButton);
      await waitFor(() => {
        expect(refreshCalls.some((c) => c.artifactId === "art_no_dl")).toBe(true);
      });

      // 2. Expired <img> onError auto-refreshes signed preview URL via /api/media/refresh
      const imgB = screen.getByAltText("Model B") as HTMLImageElement;
      expect(imgB.getAttribute("src")).toBe(expiredPreviewUrl);
      fireEvent.error(imgB);
      await waitFor(() => {
        expect(imgB.getAttribute("src")).toBe(freshPreviewUrl);
      });
      expect(refreshCalls.some((c) => c.artifactId === "art_exp")).toBe(true);

      // 3. Clicking expired signed <a href="...exp=1000..."> intercepts and refreshes via /api/media/refresh
      const expiredLinkC = screen
        .getAllByRole("link", { name: "Download" })
        .find((el) => el.getAttribute("href")?.includes("art_exp_dl"));
      expect(expiredLinkC).toBeDefined();
      fireEvent.click(expiredLinkC!);
      await waitFor(() => {
        expect(refreshCalls.some((c) => c.artifactId === "art_exp_dl")).toBe(true);
      });

      // 4. Subsequent failure after auto-refresh surfaces Reload media and shows clear alert when refresh fails
      shouldFailRefresh = true;
      fireEvent.error(imgB);
      const reloadBtn = await screen.findByRole("button", { name: "Reload media" });
      fireEvent.click(reloadBtn);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Artifact media URL expired upstream and could not be refreshed.",
      );
    } finally {
      clickSpy.mockRestore();
    }
  });

  it("resets mode, provider, category, models, and settings on logout and drops stale requests from prior user (Phase H #6)", async () => {
    let resolveStaleList: ((res: Response) => void) | null = null;
    let activeUser = "userA";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";

        if (url.endsWith("/api/auth/login") && method === "POST") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { username?: string };
          activeUser = parsed.username ?? "userA";
          return jsonResponse({
            token: `token_${activeUser}`,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            user: {
              id: `id_${activeUser}`,
              username: activeUser,
              displayName: `Display ${activeUser}`,
              role: "evaluator",
              dailyLiveLimit: 25,
            },
            usage: { liveGenerationsToday: 0, dailyLiveLimit: 25 },
          });
        }
        if (url.endsWith("/api/auth/logout") && method === "POST") {
          return jsonResponse({ loggedOut: true });
        }
        if (url.endsWith("/api/health/status") || url.endsWith("/api/health")) {
          return jsonResponse({
            status: "ok",
            service: "creativeflow-backend",
            falConfigured: true,
            cloudflareConfigured: true,
            demoAvailable: true,
            timestamp: new Date().toISOString(),
          });
        }
        if (url.endsWith("/api/health/agent")) {
          return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
        }
        if (url.endsWith("/api/conversations") && method === "GET") {
          if (activeUser === "userA") {
            return new Promise<Response>((resolve) => {
              resolveStaleList = resolve;
            });
          }
          return jsonResponse({
            conversations: [
              {
                id: "conv_userB",
                falConversationId: "fal_B",
                title: "User B Conversation",
                categoryHint: "general",
                mode: "live",
                provider: "auto",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                messageCount: 0,
                lastMessagePreview: "",
                activeResponseId: null,
              },
            ],
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }),
    );

    const { result } = renderHook(() => useCreativeChat());
    await waitFor(() => expect(result.current.authStatus).toBe("unauthenticated"));

    await act(async () => {
      await result.current.login("userA", "Password-123!");
    });
    expect(result.current.authStatus).toBe("authenticated");

    // Mutate all session-scoped studio preferences for User A
    act(() => {
      result.current.setActiveCategory("image");
      result.current.enterDemoMode();
      result.current.setLiveProvider("cloudflare");
      result.current.setFalTextModel("fal-ai/flux/dev");
      result.current.setFalEditModel("openai/gpt-image-2/edit");
      result.current.setSettings({
        defaultAspectRatio: "16:9",
        askWhenAmbiguous: false,
        reviewBeforeGenerating: true,
      });
    });
    expect(result.current.executionMode).toBe("demo");

    // Logout clears all preferences back to clean defaults
    await act(async () => {
      await result.current.logout();
    });
    expect(result.current.authStatus).toBe("unauthenticated");
    expect(result.current.activeCategory).toBe("general");
    expect(result.current.executionMode).toBe("live");
    expect(result.current.liveProvider).toBe("auto");
    expect(result.current.falTextModel).toBe("fal-ai/flux/schnell");
    expect(result.current.falEditModel).toBe("google/nano-banana-2.1/edit");
    expect(result.current.settings).toEqual({
      defaultAspectRatio: "auto",
      askWhenAmbiguous: true,
      reviewBeforeGenerating: false,
    });

    // Log in as User B, then resolve User A's stale conversations response
    await act(async () => {
      await result.current.login("userB", "Password-123!");
    });
    await waitFor(() => {
      expect(result.current.conversations.map((c) => c.id)).toEqual(["conv_userB"]);
    });

    expect(resolveStaleList).not.toBeNull();
    await act(async () => {
      resolveStaleList!(
        jsonResponse({
          conversations: [
            {
              id: "conv_stale_userA",
              falConversationId: "fal_A",
              title: "Stale User A",
              categoryHint: "image",
              mode: "live",
              provider: "fal",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 1,
              lastMessagePreview: "secret",
              activeResponseId: null,
            },
          ],
        }),
      );
      await Promise.resolve();
    });
    expect(result.current.conversations.map((c) => c.id)).toEqual(["conv_userB"]);
  });

  it("resets draftPrompt, aspect ratio, mobile sidebar, and settings modal on logout and account switch (Phase K2 M-2)", async () => {
    let activeUser = "userA";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/api/auth/login") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { username?: string };
          activeUser = body.username ?? "userA";
          return jsonResponse({
            token: `tok_${activeUser}`,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            user: {
              id: `uid_${activeUser}`,
              username: activeUser,
              displayName: `User ${activeUser}`,
              role: "evaluator",
              dailyLiveLimit: 25,
            },
            usage: { liveGenerationsToday: activeUser === "userA" ? 3 : 0, dailyLiveLimit: 25 },
          });
        }
        if (url.endsWith("/api/auth/logout") && method === "POST") {
          return jsonResponse({ ok: true });
        }
        if (url.endsWith("/api/health/status") || url.endsWith("/api/health")) {
          return jsonResponse({
            status: "ok",
            service: "creativeflow-backend",
            falConfigured: true,
            cloudflareConfigured: true,
            demoAvailable: true,
            uploadLimits: { maxImageBytes: 15 * 1024 * 1024, maxVideoBytes: 5 * 1024 * 1024 },
            timestamp: new Date().toISOString(),
          });
        }
        if (url.endsWith("/api/health/agent")) {
          return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
        }
        if (url.endsWith("/api/conversations") && method === "GET") {
          return jsonResponse({ conversations: [] });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }),
    );

    render(<App />);
    fireEvent.change(await screen.findByLabelText(/username/i), { target: { value: "userA" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "Password-123!" } });
    fireEvent.click(screen.getByRole("button", { name: /sign in/i }));

    const composerA = await screen.findByLabelText("Creative prompt");
    fireEvent.change(composerA, { target: { value: "User A private draft prompt" } });
    expect(composerA).toHaveValue("User A private draft prompt");

    fireEvent.change(screen.getByLabelText("Preferred aspect ratio"), {
      target: { value: "16:9" },
    });
    expect(screen.getByLabelText("Preferred aspect ratio")).toHaveValue("16:9");

    // Open mobile sidebar & Settings modal
    fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
    fireEvent.click(screen.getByRole("button", { name: /settings/i }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();

    // Close modal so logout button is clickable, then reopen? Logout can be clicked after closing or directly if accessible
    fireEvent.click(screen.getByRole("button", { name: /close settings/i }));
    fireEvent.click(screen.getByRole("button", { name: /sign out|log out/i }));
    expect(await screen.findByRole("button", { name: /sign in/i })).toBeInTheDocument();

    // Re-open test: sign in as userB and verify all transient UI state reset
    fireEvent.change(screen.getByLabelText(/username/i), { target: { value: "userB" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "Password-123!" } });
    fireEvent.click(screen.getByRole("button", { name: /sign in/i }));

    const composerB = await screen.findByLabelText("Creative prompt");
    expect(composerB).toHaveValue("");
    expect(screen.getByLabelText("Preferred aspect ratio")).toHaveValue("auto");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("prevents stale async callbacks and finally blocks from overwriting new user state (Phase K2 M-2)", async () => {
    let activeUser = "userA";
    let resolveUserASelect: ((res: Response) => void) | null = null;
    let resolveUserBSelect: ((res: Response) => void) | null = null;
    let resolveUserADelete: ((res: Response) => void) | null = null;
    let resolveUserAUpload: ((res: Response) => void) | null = null;
    let resolveUserASend: ((res: Response) => void) | null = null;
    let resolveUserBSend: ((res: Response) => void) | null = null;
    let resolveUserACancel: ((res: Response) => void) | null = null;
    let resolveUserBCancel: ((res: Response) => void) | null = null;
    let resolveUserAMe: ((res: Response) => void) | null = null;
    const staleDeletes: string[] = [];

    const makeConvDetail = (id: string, title: string, activeResponseId: string | null = null) => ({
      conversation: {
        id,
        falConversationId: `fal_${id}`,
        title,
        categoryHint: "image",
        mode: "live",
        provider: "fal",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        activeResponseId,
        messages: activeResponseId
          ? [
              {
                id: `msg_${id}`,
                role: "assistant",
                text: "working",
                createdAt: new Date().toISOString(),
                responseId: activeResponseId,
              },
            ]
          : [],
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.endsWith("/api/auth/login") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { username?: string };
          activeUser = body.username ?? "userA";
          return jsonResponse({
            token: `tok_${activeUser}`,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            user: {
              id: `uid_${activeUser}`,
              username: activeUser,
              displayName: `User ${activeUser}`,
              role: "evaluator",
              dailyLiveLimit: 25,
            },
            usage: { liveGenerationsToday: activeUser === "userA" ? 9 : 1, dailyLiveLimit: 25 },
          });
        }
        if (url.endsWith("/api/auth/me") && method === "GET") {
          if (activeUser === "userA") {
            return new Promise<Response>((resolve) => {
              resolveUserAMe = resolve;
            });
          }
          return jsonResponse({
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            user: {
              id: `uid_${activeUser}`,
              username: activeUser,
              displayName: `User ${activeUser}`,
              role: "evaluator",
              dailyLiveLimit: 25,
            },
            usage: { liveGenerationsToday: 1, dailyLiveLimit: 25 },
          });
        }
        if (url.endsWith("/api/health/status") || url.endsWith("/api/health")) {
          return jsonResponse({
            status: "ok",
            service: "creativeflow-backend",
            falConfigured: true,
            cloudflareConfigured: false,
            demoAvailable: true,
            uploadLimits: { maxImageBytes: 15 * 1024 * 1024, maxVideoBytes: 5 * 1024 * 1024 },
            timestamp: new Date().toISOString(),
          });
        }
        if (url.endsWith("/api/health/agent")) {
          return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
        }
        if (url.endsWith("/api/conversations") && method === "GET") {
          return jsonResponse({
            conversations:
              activeUser === "userA"
                ? []
                : [
                    {
                      id: "conv_B",
                      falConversationId: "fal_B",
                      title: "User B Conv",
                      categoryHint: "image",
                      mode: "live",
                      provider: "fal",
                      createdAt: new Date().toISOString(),
                      updatedAt: new Date().toISOString(),
                      messageCount: 1,
                      lastMessagePreview: "hi",
                      activeResponseId: "resp_B",
                    },
                  ],
          });
        }
        if (url.includes("/api/conversations/conv_A") && method === "GET") {
          return new Promise<Response>((resolve) => {
            resolveUserASelect = resolve;
          });
        }
        if (url.includes("/api/conversations/conv_B") && method === "GET") {
          return new Promise<Response>((resolve) => {
            resolveUserBSelect = resolve;
          });
        }
        if (url.endsWith("/api/conversations/conv_B") && method === "DELETE") {
          if (activeUser === "userA") {
            return new Promise<Response>((resolve) => {
              resolveUserADelete = resolve;
            });
          }
          staleDeletes.push(url);
          return jsonResponse({ deleted: true });
        }
        if (url.includes("/api/media/upload") && method === "POST") {
          return new Promise<Response>((resolve) => {
            resolveUserAUpload = resolve;
          });
        }
        if (url.endsWith("/api/conversations/conv_A/messages") && method === "POST") {
          return new Promise<Response>((resolve) => {
            resolveUserASend = resolve;
          });
        }
        if (url.endsWith("/api/conversations/conv_B/messages") && method === "POST") {
          return new Promise<Response>((resolve) => {
            resolveUserBSend = resolve;
          });
        }
        if (url.endsWith("/api/responses/resp_A/cancel") && method === "POST") {
          return new Promise<Response>((resolve) => {
            resolveUserACancel = resolve;
          });
        }
        if (url.endsWith("/api/responses/resp_B/cancel") && method === "POST") {
          return new Promise<Response>((resolve) => {
            resolveUserBCancel = resolve;
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }),
    );

    const { result } = renderHook(() => useCreativeChat());
    await waitFor(() => expect(result.current.authStatus).toBe("unauthenticated"));

    // Log in as User A and start in-flight selectConversation + removeConversation
    await act(async () => {
      await result.current.login("userA", "Password-123!");
    });
    let selectAPromise!: Promise<void>;
    let deleteAPromise!: Promise<void>;
    act(() => {
      selectAPromise = result.current.selectConversation("conv_A");
      deleteAPromise = result.current.removeConversation("conv_B");
    });

    // Directly switch login to User B without prior logout (resets workspace state)
    await act(async () => {
      await result.current.login("userB", "Password-123!");
    });
    await waitFor(() => expect(result.current.conversations.map((c) => c.id)).toEqual(["conv_B"]));

    // Start User B's selectConversation, verify stale User A select finally does NOT clear isLoadingConversation
    let selectBPromise!: Promise<void>;
    act(() => {
      selectBPromise = result.current.selectConversation("conv_B");
    });
    expect(result.current.isLoadingConversation).toBe(true);

    await act(async () => {
      resolveUserASelect!(jsonResponse(makeConvDetail("conv_A", "Stale A")));
      resolveUserADelete!(jsonResponse({ deleted: true }));
      await Promise.all([selectAPromise, deleteAPromise]);
    });
    expect(result.current.isLoadingConversation).toBe(true);
    expect(result.current.conversations.map((c) => c.id)).toEqual(["conv_B"]);

    await act(async () => {
      resolveUserBSelect!(jsonResponse(makeConvDetail("conv_B", "User B Conv", "resp_B")));
      await selectBPromise;
    });
    expect(result.current.isLoadingConversation).toBe(false);
    expect(result.current.activeConversation?.id).toBe("conv_B");

    // Start User B sendPrompt + cancelGeneration and verify stale User A finally cannot clear them
    await act(async () => {
      await result.current.login("userA", "Password-123!");
    });
    act(() => {
      result.current.selectConversation("conv_A");
    });
    await act(async () => {
      resolveUserASelect!(jsonResponse(makeConvDetail("conv_A", "User A Conv", "resp_A")));
      await Promise.resolve();
    });
    let sendAPromise!: Promise<boolean>;
    let cancelAPromise!: Promise<void>;
    let uploadAPromise!: Promise<void>;
    act(() => {
      sendAPromise = result.current.sendPrompt("User A prompt");
      cancelAPromise = result.current.cancelGeneration("resp_A");
      uploadAPromise = result.current.attachUploadedFiles([
        new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" }),
      ]);
    });

    await act(async () => {
      await result.current.login("userB", "Password-123!");
    });
    let selectB2!: Promise<void>;
    act(() => {
      selectB2 = result.current.selectConversation("conv_B");
    });
    await act(async () => {
      resolveUserBSelect!(jsonResponse(makeConvDetail("conv_B", "User B Conv", "resp_B")));
      await selectB2;
    });
    let sendBPromise!: Promise<boolean>;
    let cancelBPromise!: Promise<void>;
    act(() => {
      sendBPromise = result.current.sendPrompt("User B prompt");
      cancelBPromise = result.current.cancelGeneration("resp_B");
    });
    expect(result.current.isStreaming).toBe(true);
    expect(result.current.cancellingResponseId).toBe("resp_B");

    // Resolve stale User A promises: must NOT clear User B's loading/streaming/cancelling/usage
    await act(async () => {
      resolveUserASend!(
        new Response(
          createSseStream([
            {
              event: "done",
              data: {
                assistantMessageId: "a_msg_stale",
                snapshot: {
                  responseId: "resp_A",
                  conversationId: "conv_A",
                  falConversationId: "fal_A",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 1,
                  outputText: "stale output",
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
        ),
      );
      resolveUserACancel!(
        jsonResponse({
          assistantMessageId: "a_msg",
          snapshot: {
            responseId: "resp_A",
            conversationId: "conv_A",
            falConversationId: "fal_A",
            status: "cancelled",
            phase: "finished",
            sequenceNumber: 2,
            outputText: "",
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
        }),
      );
      resolveUserAUpload?.(
        jsonResponse({
          attachment: {
            id: "upl_stale",
            kind: "upload",
            mediaType: "image",
            mimeType: "image/png",
            label: "a.png",
            previewUrl: "/api/media/uploads/conv_A/upl_stale",
          },
        }),
      );
      resolveUserAMe?.(
        jsonResponse({
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          user: { id: "uid_userA", username: "userA", displayName: "A", role: "evaluator", dailyLiveLimit: 25 },
          usage: { liveGenerationsToday: 99, dailyLiveLimit: 25 },
        }),
      );
      await Promise.all([sendAPromise, cancelAPromise, uploadAPromise]);
    });

    expect(result.current.isStreaming).toBe(true);
    expect(result.current.cancellingResponseId).toBe("resp_B");
    expect(result.current.usageStats?.liveGenerationsToday).toBe(1);
    expect(result.current.activeConversation?.id).toBe("conv_B");
    expect(staleDeletes).toEqual([]);

    // Finish User B promises cleanly
    await act(async () => {
      resolveUserBSend!(
        new Response(
          createSseStream([
            {
              event: "done",
              data: {
                assistantMessageId: "b_msg",
                snapshot: {
                  responseId: "resp_B_2",
                  conversationId: "conv_B",
                  falConversationId: "fal_B",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 1,
                  outputText: "User B result",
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
        ),
      );
      resolveUserBCancel!(
        jsonResponse({
          assistantMessageId: "b_msg",
          snapshot: {
            responseId: "resp_B",
            conversationId: "conv_B",
            falConversationId: "fal_B",
            status: "cancelled",
            phase: "finished",
            sequenceNumber: 2,
            outputText: "",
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
        }),
      );
      await Promise.all([sendBPromise, cancelBPromise]);
    });
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.cancellingResponseId).toBeNull();
  });

  it("rejects oversized or disabled video uploads client-side before calling upload API (Phase K2 M-3)", async () => {
    const uploadCalls: string[] = [];
    let configuredMaxVideoBytes = 5 * 1024 * 1024;

    stubAuthenticatedFetch(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/api/health") && method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          cloudflareConfigured: false,
          demoAvailable: true,
          uploadLimits: {
            maxImageBytes: 15 * 1024 * 1024,
            maxVideoBytes: configuredMaxVideoBytes,
          },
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
        uploadCalls.push("createConversation");
        return jsonResponse({
          conversation: {
            id: "conv_upload_ok",
            falConversationId: null,
            title: "Upload test",
            categoryHint: "general",
            mode: "live",
            provider: "auto",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [],
          },
        }, 201);
      }
      if (url.includes("/api/media/upload") && method === "POST") {
        uploadCalls.push("uploadMedia");
        return jsonResponse({
          attachment: {
            id: "upl_ok_img",
            kind: "upload",
            mediaType: "image",
            mimeType: "image/png",
            label: "ok.png",
            previewUrl: "/api/media/uploads/conv_upload_ok/upl_ok_img",
          },
        }, 201);
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    render(<App />);
    const fileInput = await screen.findByLabelText("Upload reference image or video");
    expect(fileInput.getAttribute("accept")).toContain("video/mp4");

    // Oversized video (> 5 MiB) rejected client-side without calling API
    const bigVideo = new File(["x"], "clip.mp4", { type: "video/mp4" });
    Object.defineProperty(bigVideo, "size", { value: 5 * 1024 * 1024 + 1 });
    fireEvent.change(fileInput, { target: { files: [bigVideo] } });

    expect(await screen.findByText(/exceeds the 5 MiB limit.*Video Studio V2/i)).toBeInTheDocument();
    expect(uploadCalls).toEqual([]);

    // When backend disables video uploads (maxVideoBytes = 0), accept omits video and upload is blocked
    configuredMaxVideoBytes = 0;
    cleanup();
    render(<App />);
    const disabledInput = await screen.findByLabelText("Upload reference image or video");
    await waitFor(() => {
      expect(disabledInput.getAttribute("accept")).not.toContain("video/mp4");
    });

    const smallVideo = new File(["x"], "tiny.mp4", { type: "video/mp4" });
    fireEvent.change(disabledInput, { target: { files: [smallVideo] } });
    expect(await screen.findByText(/video uploads are disabled.*Video Studio V2/i)).toBeInTheDocument();
    expect(uploadCalls).toEqual([]);

    // Valid small PNG image still uploads cleanly
    const validPng = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "ok.png", {
      type: "image/png",
    });
    fireEvent.change(disabledInput, { target: { files: [validPng] } });
    await waitFor(() => {
      expect(uploadCalls).toEqual(["createConversation", "uploadMedia"]);
    });
  });

  it("drops stale submitAnswer, reconnectStream, SSE callbacks, and active ops during logout (Phase K3 L-5)", async () => {
    let activeUser = "userA";
    let resolveLogout: ((res: Response) => void) | null = null;
    let resolveAnswerA: ((res: Response) => void) | null = null;
    let resolveAnswerB: ((res: Response) => void) | null = null;
    let resolveReconnectA: ((res: Response) => void) | null = null;
    let resolveReconnectB: ((res: Response) => void) | null = null;
    let resolveSelectB: ((res: Response) => void) | null = null;
    let resolveSelectA: ((res: Response) => void) | null = null;
    let resolveSendA: ((res: Response) => void) | null = null;

    const makeSnapshot = (responseId: string, convId: string, text: string, terminal: boolean) => ({
      responseId,
      conversationId: convId,
      falConversationId: `fal_${convId}`,
      status: terminal ? "completed" : "in_progress",
      phase: terminal ? "finished" : "running",
      sequenceNumber: terminal ? 2 : 1,
      outputText: text,
      planSummary: null,
      operations: [],
      activities: [],
      artifacts: [],
      finalArtifactIds: [],
      pendingInputs: [],
      error: null,
      stopped: terminal,
      terminal,
    });

    const makeConvDetail = (id: string, title: string, responseId: string) => ({
      conversation: {
        id,
        falConversationId: `fal_${id}`,
        title,
        categoryHint: "image",
        mode: "live",
        provider: "fal",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        activeResponseId: responseId,
        messages: [
          {
            id: `msg_${id}`,
            role: "assistant",
            text: "initial",
            createdAt: new Date().toISOString(),
            responseId,
            snapshot: makeSnapshot(responseId, id, "initial", false),
          },
        ],
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (url.endsWith("/api/auth/login") && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { username?: string };
          activeUser = body.username ?? "userA";
          return jsonResponse({
            token: `tok_${activeUser}`,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            user: {
              id: `uid_${activeUser}`,
              username: activeUser,
              displayName: `User ${activeUser}`,
              role: "evaluator",
              dailyLiveLimit: 25,
            },
            usage: { liveGenerationsToday: 0, dailyLiveLimit: 25 },
          });
        }
        if (url.endsWith("/api/auth/logout") && method === "POST") {
          return new Promise<Response>((resolve) => {
            resolveLogout = resolve;
          });
        }
        if (url.endsWith("/api/health/status") || url.endsWith("/api/health")) {
          return jsonResponse({
            status: "ok",
            service: "creativeflow-backend",
            falConfigured: true,
            cloudflareConfigured: false,
            demoAvailable: true,
            uploadLimits: { maxImageBytes: 15 * 1024 * 1024, maxVideoBytes: 5 * 1024 * 1024 },
            timestamp: new Date().toISOString(),
          });
        }
        if (url.endsWith("/api/health/agent")) {
          return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
        }
        if (url.endsWith("/api/conversations") && method === "GET") {
          return jsonResponse({ conversations: [] });
        }
        if (url.endsWith("/api/conversations/conv_A?sync=true")) {
          return new Promise<Response>((resolve) => {
            resolveSelectA = resolve;
          });
        }
        if (url.endsWith("/api/conversations/conv_B?sync=true")) {
          return new Promise<Response>((resolve) => {
            resolveSelectB = resolve;
          });
        }
        if (url.endsWith("/api/responses/resp_A/answer")) {
          return new Promise<Response>((resolve) => {
            resolveAnswerA = resolve;
          });
        }
        if (url.endsWith("/api/responses/resp_B/answer")) {
          return new Promise<Response>((resolve) => {
            resolveAnswerB = resolve;
          });
        }
        if (url.endsWith("/api/responses/resp_A/stream")) {
          return new Promise<Response>((resolve) => {
            resolveReconnectA = resolve;
          });
        }
        if (url.endsWith("/api/responses/resp_B/stream")) {
          return new Promise<Response>((resolve) => {
            resolveReconnectB = resolve;
          });
        }
        if (url.endsWith("/api/conversations/conv_A/messages")) {
          return new Promise<Response>((resolve) => {
            resolveSendA = resolve;
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }),
    );

    const { result } = renderHook(() => useCreativeChat());
    await waitFor(() => expect(result.current.authStatus).toBe("unauthenticated"));

    // 1. Stale submitAnswer SSE + finally cannot overwrite User B state
    await act(async () => {
      await result.current.login("userA", "Password-123!");
    });
    let selectAPromise!: Promise<void>;
    act(() => {
      selectAPromise = result.current.selectConversation("conv_A");
    });
    await act(async () => {
      resolveSelectA!(jsonResponse(makeConvDetail("conv_A", "Conv A", "resp_A")));
      await selectAPromise;
    });

    let answerAPromise!: Promise<void>;
    act(() => {
      answerAPromise = result.current.submitAnswer("resp_A", "in_A", {
        kind: "approval",
        decision: "approve",
      });
    });

    await act(async () => {
      await result.current.login("userB", "Password-123!");
    });
    let selectBPromise!: Promise<void>;
    act(() => {
      selectBPromise = result.current.selectConversation("conv_B");
    });
    await act(async () => {
      resolveSelectB!(jsonResponse(makeConvDetail("conv_B", "Conv B", "resp_B")));
      await selectBPromise;
    });

    let answerBPromise!: Promise<void>;
    act(() => {
      answerBPromise = result.current.submitAnswer("resp_B", "in_B", {
        kind: "approval",
        decision: "approve",
      });
    });
    expect(result.current.isStreaming).toBe(true);
    expect(result.current.submittingInputId).toBe("in_B");

    await act(async () => {
      resolveAnswerA!(
        new Response(
          createSseStream([
            {
              event: "snapshot",
              data: {
                assistantMessageId: "msg_A",
                snapshot: makeSnapshot("resp_A", "conv_A", "STALE_A_SNAPSHOT", false),
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: "msg_A",
                snapshot: makeSnapshot("resp_A", "conv_A", "STALE_A_DONE", true),
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      );
      await answerAPromise;
    });

    expect(result.current.isStreaming).toBe(true);
    expect(result.current.submittingInputId).toBe("in_B");
    expect(result.current.activeConversation?.id).toBe("conv_B");
    expect(result.current.activeConversation?.messages[0].text).toBe("initial");

    await act(async () => {
      resolveAnswerB!(
        new Response(
          createSseStream([
            {
              event: "done",
              data: {
                assistantMessageId: "msg_conv_B",
                snapshot: makeSnapshot("resp_B", "conv_B", "User B Approved", true),
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      );
      await answerBPromise;
    });
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.submittingInputId).toBeNull();
    expect(result.current.activeConversation?.messages[0].text).toBe("User B Approved");

    // 2. Stale reconnectStream SSE + finally cannot clear User B isStreaming
    await act(async () => {
      await result.current.login("userA", "Password-123!");
    });
    act(() => {
      selectAPromise = result.current.selectConversation("conv_A");
    });
    await act(async () => {
      resolveSelectA!(jsonResponse(makeConvDetail("conv_A", "Conv A", "resp_A")));
      await selectAPromise;
    });
    let reconnectAPromise!: Promise<void>;
    act(() => {
      reconnectAPromise = result.current.reconnectStream("resp_A");
    });

    await act(async () => {
      await result.current.login("userB", "Password-123!");
    });
    act(() => {
      selectBPromise = result.current.selectConversation("conv_B");
    });
    await act(async () => {
      resolveSelectB!(jsonResponse(makeConvDetail("conv_B", "Conv B", "resp_B")));
      await selectBPromise;
    });
    let reconnectBPromise!: Promise<void>;
    act(() => {
      reconnectBPromise = result.current.reconnectStream("resp_B");
    });
    expect(result.current.isStreaming).toBe(true);

    await act(async () => {
      resolveReconnectA!(
        new Response(
          createSseStream([
            {
              event: "error",
              data: {
                assistantMessageId: "msg_A",
                responseId: "resp_A",
                code: "STALE_ERR",
                message: "Should be dropped",
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      );
      await reconnectAPromise;
    });
    expect(result.current.isStreaming).toBe(true);
    expect(result.current.activeConversation?.messages[0].clientError).toBeUndefined();

    await act(async () => {
      resolveReconnectB!(
        new Response(
          createSseStream([
            {
              event: "done",
              data: {
                assistantMessageId: "msg_conv_B",
                snapshot: makeSnapshot("resp_B", "conv_B", "Reconnected B", true),
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      );
      await reconnectBPromise;
    });
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.activeConversation?.messages[0].text).toBe("Reconnected B");

    // 3. Logout during an active sendPrompt immediately invalidates stale responses before logout finishes
    await act(async () => {
      await result.current.login("userA", "Password-123!");
    });
    act(() => {
      selectAPromise = result.current.selectConversation("conv_A");
    });
    await act(async () => {
      resolveSelectA!(jsonResponse(makeConvDetail("conv_A", "Conv A", "resp_A")));
      await selectAPromise;
    });
    let sendAPromise!: Promise<boolean>;
    let logoutPromise!: Promise<void>;
    act(() => {
      sendAPromise = result.current.sendPrompt("In-flight before logout");
      logoutPromise = result.current.logout();
    });

    await act(async () => {
      resolveSendA!(
        new Response(
          createSseStream([
            {
              event: "done",
              data: {
                assistantMessageId: "msg_A_late",
                snapshot: makeSnapshot("resp_A_late", "conv_A", "LATE_AFTER_LOGOUT", true),
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
      );
      await sendAPromise;
    });
    expect(result.current.activeConversation?.messages.some((m) => m.text === "LATE_AFTER_LOGOUT")).toBe(false);

    await act(async () => {
      resolveLogout!(jsonResponse({ loggedOut: true }));
      await logoutPromise;
    });
    expect(result.current.authStatus).toBe("unauthenticated");
    expect(result.current.activeConversation).toBeNull();
  });

  it("blocks unsafe javascript: URLs on non-image/video artifact fallback links (Phase K5-C)", () => {
    const convId = "11111111-1111-4111-8111-111111111111";
    const { rerender } = render(
      <MediaResultCard
        conversationId={convId}
        artifact={{
          id: "art_unsafe",
          kind: "file",
          files: [
            {
              role: "primary",
              url: "javascript:alert(1)",
              mimeType: "application/octet-stream",
              urlExpiresAt: null,
            },
          ],
        }}
      />,
    );
    expect(screen.queryByRole("link", { name: /Open asset/i })).not.toBeInTheDocument();
    expect(screen.getByText(/unsafe URL scheme/i)).toBeInTheDocument();

    rerender(
      <MediaResultCard
        conversationId={convId}
        artifact={{
          id: "art_safe",
          kind: "file",
          files: [
            {
              role: "primary",
              url: "https://fal.media/files/model.glb",
              mimeType: "model/gltf-binary",
              urlExpiresAt: null,
            },
          ],
        }}
      />,
    );
    expect(screen.getByRole("link", { name: /Open asset/i })).toHaveAttribute(
      "href",
      "https://fal.media/files/model.glb",
    );
  });

  it("supports direct /login navigation, missing-credential validation, protected route redirects, authenticated /login redirect, and sign-out return to /login", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      requestedUrls.push(`${method} ${url}`);

      if (url.endsWith("/api/auth/login") && method === "POST") {
        return jsonResponse({
          token: "route_eval_token",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          ...TEST_AUTH_SESSION,
        });
      }
      if (url.endsWith("/api/auth/me") && method === "GET") {
        return jsonResponse({
          ...TEST_AUTH_SESSION,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (url.endsWith("/api/auth/logout") && method === "POST") {
        return jsonResponse({ loggedOut: true });
      }
      if (url.endsWith("/api/health/status") && method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: false,
          cloudflareConfigured: false,
          demoAvailable: true,
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      // 1. Direct navigation to /login renders LoginScreen with Sign In nav link and validates blank submits locally
      window.history.replaceState(null, "", "/login");
      render(<App />);
      expect(await screen.findByText("Private Evaluator Studio Sign In")).toBeInTheDocument();
      const signInNavLink = screen.getByRole("link", { name: "Sign In" });
      expect(signInNavLink).toHaveAttribute("href", "/login");
      expect(signInNavLink).toHaveAttribute("aria-current", "page");

      const submitBtn = screen.getByRole("button", { name: /Sign In to Studio/i });
      fireEvent.click(submitBtn);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Please enter both your evaluator username and password.",
      );
      expect(requestedUrls).toHaveLength(0);

      fireEvent.change(screen.getByLabelText("Evaluator Username"), {
        target: { value: "evaluator1" },
      });
      fireEvent.click(submitBtn);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Please enter both your evaluator username and password.",
      );
      expect(requestedUrls).toHaveLength(0);

      cleanup();

      // 2. Unauthenticated navigation to a protected path redirects to /login and blocks private API calls
      window.history.replaceState(null, "", "/conversations/123");
      render(<App />);
      expect(await screen.findByText("Private Evaluator Studio Sign In")).toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/login");
      });
      expect(requestedUrls).toHaveLength(0);

      // Browser popstate back to / while unauthenticated redirects back to /login
      act(() => {
        window.history.pushState(null, "", "/");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => {
        expect(window.location.pathname).toBe("/login");
      });
      expect(screen.getByText("Private Evaluator Studio Sign In")).toBeInTheDocument();

      // 3. Valid login from /login navigates cleanly to /
      fireEvent.change(screen.getByLabelText("Evaluator Username"), {
        target: { value: "evaluator1" },
      });
      fireEvent.change(screen.getByLabelText("Password"), {
        target: { value: "ValidPassword-2026!" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Sign In to Studio/i }));

      expect(await screen.findByText("Describe what you want to create.")).toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/");
      });
      expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBe("route_eval_token");

      cleanup();

      // 4. Already-authenticated direct navigation to /login restores session and redirects to /
      window.history.replaceState(null, "", "/login");
      render(<App />);
      expect(await screen.findByText("Describe what you want to create.")).toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/");
      });

      // 5. Logout clears token and returns URL to /login
      fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
      expect(await screen.findByText("Private Evaluator Studio Sign In")).toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/login");
      });
      expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBeNull();
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("keeps evaluator authenticated and Demo Mode accessible when provider health returns 401 FAL_AUTH_INVALID or CLOUDFLARE_AUTH_INVALID, while still logging out on SESSION_EXPIRED", async () => {
    const requestedUrls: string[] = [];
    let agentProbeMode: "fal_invalid" | "session_expired" = "fal_invalid";
    let cloudflareProbeCalls = 0;
    let messageSendCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      requestedUrls.push(`${method} ${url}`);

      if (url.endsWith("/api/auth/login") && method === "POST") {
        return jsonResponse({
          token: "eval_token_fal_401",
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          ...TEST_AUTH_SESSION,
        });
      }
      if (url.endsWith("/api/auth/me") && method === "GET") {
        return jsonResponse({
          ...TEST_AUTH_SESSION,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (url.endsWith("/api/health/status") && method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          cloudflareConfigured: true,
          demoAvailable: true,
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent") && method === "GET") {
        if (agentProbeMode === "session_expired") {
          return jsonResponse(
            { error: { code: "SESSION_EXPIRED", message: "Session expired during probe." } },
            401,
          );
        }
        return jsonResponse(
          {
            authenticated: false,
            error: {
              code: "FAL_AUTH_INVALID",
              message: "fal Agent API rejected FAL_KEY with HTTP 401. Check the server FAL_KEY configuration.",
            },
          },
          401,
        );
      }
      if (url.endsWith("/api/health/cloudflare") && method === "GET") {
        cloudflareProbeCalls += 1;
        return jsonResponse(
          {
            authenticated: false,
            service: "cloudflare-workers-ai",
            error: {
              code: "CLOUDFLARE_AUTH_INVALID",
              message: "Cloudflare Workers AI rejected CLOUDFLARE_API_TOKEN (HTTP 401).",
            },
          },
          401,
        );
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({ conversations: [] });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        return jsonResponse({
          conversation: {
            id: "conv_fal_401",
            falConversationId: "fal_conv_401",
            title: "Provider 401 Test",
            categoryHint: "image",
            mode: "live",
            provider: "fal",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [],
          },
        });
      }
      if (url.endsWith("/api/conversations/conv_fal_401/messages") && method === "POST") {
        messageSendCalls += 1;
        return jsonResponse(
          {
            error: {
              code: "FAL_AUTH_INVALID",
              message: "Message turn rejected: fal Agent API returned HTTP 401.",
            },
          },
          401,
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      // 1. Before login, /api/health/agent is NOT called
      window.history.replaceState(null, "", "/login");
      render(<App />);
      expect(await screen.findByText("Private Evaluator Studio Sign In")).toBeInTheDocument();
      expect(requestedUrls.some((u) => u.includes("/api/health/agent"))).toBe(false);

      // 2. Valid evaluator login succeeds and stays on / even though GET /api/health/agent returns 401 FAL_AUTH_INVALID
      fireEvent.change(screen.getByLabelText("Evaluator Username"), {
        target: { value: "evaluator1" },
      });
      fireEvent.change(screen.getByLabelText("Password"), {
        target: { value: "ValidPassword-2026!" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Sign In to Studio/i }));

      expect(await screen.findByText("Describe what you want to create.")).toBeInTheDocument();
      await waitFor(() => {
        expect(requestedUrls.some((u) => u.includes("/api/health/agent"))).toBe(true);
      });
      await waitFor(() => {
        expect(window.location.pathname).toBe("/");
      });
      expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBe("eval_token_fal_401");
      expect(screen.getByText("GoStudio Evaluator 1")).toBeInTheDocument();

      // Switch to fal provider view so the Agent Auth Blocked warning and Try Demo Mode CTA render
      const settingsBtn = screen.getByRole("button", { name: /settings/i });
      fireEvent.click(settingsBtn);
      fireEvent.click(screen.getByRole("button", { name: "Verify Cloudflare" }));
      await waitFor(() => {
        expect(cloudflareProbeCalls).toBe(1);
      });
      expect(
        await screen.findByText(/Cloudflare Workers AI rejected CLOUDFLARE_API_TOKEN/i),
      ).toBeInTheDocument();
      expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBe("eval_token_fal_401");
      expect(screen.queryByText("Private Evaluator Studio Sign In")).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("Live Image Provider"), {
        target: { value: "fal" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Done" }));

      expect(await screen.findByText("fal Agent API authentication failed")).toBeInTheDocument();
      expect(screen.getByText("Agent Auth Blocked")).toBeInTheDocument();
      expect(
        screen.getByText(
          "fal Agent API rejected FAL_KEY with HTTP 401. Check the server FAL_KEY configuration.",
        ),
      ).toBeInTheDocument();

      // 3. Provider 401 FAL_AUTH_INVALID on message send keeps evaluator signed in
      fireEvent.change(screen.getByLabelText("Creative prompt"), {
        target: { value: "Minimalist ceramic mug" },
      });
      fireEvent.click(screen.getByLabelText("Send prompt"));
      await waitFor(() => {
        expect(messageSendCalls).toBe(1);
      });
      expect(
        await screen.findByText("Message turn rejected: fal Agent API returned HTTP 401."),
      ).toBeInTheDocument();
      expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBe("eval_token_fal_401");
      expect(screen.queryByText("Private Evaluator Studio Sign In")).not.toBeInTheDocument();

      // 4. Demo Mode remains accessible immediately when fal returns 401
      fireEvent.click(screen.getByRole("button", { name: /Switch to Demo Mode/i }));
      expect(await screen.findByText("Demo Mode (Simulated Studio Workflow)")).toBeInTheDocument();
      expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBe("eval_token_fal_401");

      // 5. Refreshing the page preserves authenticated session even when /api/health/agent returns 401 FAL_AUTH_INVALID
      cleanup();
      render(<App />);
      expect(await screen.findByText("Describe what you want to create.")).toBeInTheDocument();
      await waitFor(() => {
        expect(window.location.pathname).toBe("/");
      });
      expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBe("eval_token_fal_401");

      // 6. Contrasting case: genuine 401 SESSION_EXPIRED on /api/health/agent logs out and returns to /login
      cleanup();
      agentProbeMode = "session_expired";
      render(<App />);
      expect(await screen.findByText("Private Evaluator Studio Sign In")).toBeInTheDocument();
      expect(await screen.findByRole("alert")).toHaveTextContent("Session expired during probe.");
      await waitFor(() => {
        expect(window.location.pathname).toBe("/login");
      });
      expect(window.sessionStorage.getItem("creativeflow_auth_token")).toBeNull();
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("clearly distinguishes Demo Mode from Live Mode, sends mode on messages, and never renders Demo badges for live provider results or errors", async () => {
    const demoConvId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const liveConvId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const mixedConvId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const createdPayloads: Array<{ mode?: string; provider?: string }> = [];
    const messagePayloads: Array<{ convId: string; mode?: string; provider?: string; falModel?: string }> = [];
    let liveAttempt = 0;

    stubAuthenticatedFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/health") && method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: true,
          cloudflareConfigured: true,
          cloudflareModel: "@cf/black-forest-labs/flux-1-schnell",
          demoAvailable: true,
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/health/agent") && method === "GET") {
        return jsonResponse({ authenticated: true, service: "fal-agent-sdk" });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({
          conversations: [
            {
              id: mixedConvId,
              mode: "demo",
              provider: "auto",
              falConversationId: "demo_conv_mixed",
              title: "Mixed Snapshot Safety",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 2,
              lastMessagePreview: "Live snapshot guard",
              activeResponseId: null,
            },
          ],
        });
      }
      if (url.endsWith("/api/conversations") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { mode?: string; provider?: string };
        createdPayloads.push(body);
        const isDemo = body.mode === "demo";
        return jsonResponse({
          conversation: {
            id: isDemo ? demoConvId : liveConvId,
            mode: isDemo ? "demo" : "live",
            provider: isDemo ? "auto" : (body.provider ?? "auto"),
            falConversationId: isDemo ? "demo_conv_mode_test" : "cf_conv_mode_test",
            title: isDemo ? "Demo Check" : "Live Check",
            categoryHint: "image",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [],
          },
        });
      }
      if (url.includes(`/api/conversations/${mixedConvId}`) && method === "GET") {
        return jsonResponse({
          conversation: {
            id: mixedConvId,
            mode: "demo",
            provider: "auto",
            falConversationId: "demo_conv_mixed",
            title: "Mixed Snapshot Safety",
            categoryHint: "image",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [
              { id: "m_u_1", role: "user", text: "Check badge", createdAt: new Date().toISOString() },
              {
                id: "m_a_1",
                role: "assistant",
                text: "Generated image using Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell).",
                createdAt: new Date().toISOString(),
                responseId: "cf_resp_mixed",
                snapshot: {
                  responseId: "cf_resp_mixed",
                  conversationId: mixedConvId,
                  falConversationId: "cf_conv_mixed",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText: "Generated image using Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell).",
                  planSummary: null,
                  operations: [
                    {
                      id: "cf_op_mixed",
                      kind: "cloudflare.image_generation",
                      name: "@cf/black-forest-labs/flux-1-schnell",
                      status: "completed",
                      artifactIds: ["cf_art_mixed"],
                      error: null,
                    },
                  ],
                  activities: [],
                  artifacts: [
                    {
                      id: "cf_art_mixed",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "@cf/black-forest-labs/flux-1-schnell",
                      isDemoSample: false,
                      files: [
                        {
                          role: "primary",
                          url: `/api/media/assets/${mixedConvId}/cf_art_mixed/0`,
                          mimeType: "image/png",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["cf_art_mixed"],
                  pendingInputs: [],
                  error: null,
                  isDemo: false,
                  provider: "cloudflare",
                  stopped: true,
                  terminal: true,
                },
              },
            ],
          },
        });
      }
      if (url.endsWith(`/api/conversations/${demoConvId}/messages`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          prompt: string;
          mode?: string;
          provider?: string;
          falModel?: string;
        };
        messagePayloads.push({ convId: demoConvId, mode: body.mode, provider: body.provider, falModel: body.falModel });
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: demoConvId,
                falConversationId: "demo_conv_mode_test",
                title: "Demo Check",
                userMessage: { id: "u_d_1", role: "user", text: body.prompt, createdAt: new Date().toISOString() },
                assistantMessageId: "a_d_1",
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: "a_d_1",
                snapshot: {
                  responseId: "demo_resp_1",
                  conversationId: demoConvId,
                  falConversationId: "demo_conv_mode_test",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 2,
                  outputText:
                    'Demo Mode (Simulated Preview): Workflow completed for "Ceramic mug". Shown below is a locally bundled Demo Sample image (not generated via fal.ai or Cloudflare Workers AI).',
                  planSummary: null,
                  operations: [
                    {
                      id: "demo_op_1",
                      kind: "demo.simulation",
                      name: "Demo Studio Stage",
                      status: "completed",
                      artifactIds: ["demo_art_1"],
                      error: null,
                    },
                  ],
                  activities: [],
                  artifacts: [
                    {
                      id: "demo_art_1",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "Demo Sample · Studio Product Photo",
                      isDemoSample: true,
                      files: [
                        {
                          role: "primary",
                          url: "/api/demo/assets/studio-mug",
                          mimeType: "image/png",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["demo_art_1"],
                  pendingInputs: [],
                  error: null,
                  isDemo: true,
                  provider: "demo",
                  stopped: true,
                  terminal: true,
                },
              },
            },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      if (url.endsWith(`/api/conversations/${liveConvId}/messages`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          prompt: string;
          mode?: string;
          provider?: string;
          falModel?: string;
        };
        messagePayloads.push({ convId: liveConvId, mode: body.mode, provider: body.provider, falModel: body.falModel });
        liveAttempt += 1;
        const isFailure = liveAttempt === 1;
        return new Response(
          createSseStream([
            {
              event: "conversation",
              data: {
                conversationId: liveConvId,
                falConversationId: "cf_conv_mode_test",
                title: "Live Check",
                userMessage: { id: `u_l_${liveAttempt}`, role: "user", text: body.prompt, createdAt: new Date().toISOString() },
                assistantMessageId: `a_l_${liveAttempt}`,
              },
            },
            {
              event: "done",
              data: {
                assistantMessageId: `a_l_${liveAttempt}`,
                snapshot: isFailure
                  ? {
                      responseId: "cf_resp_err",
                      conversationId: liveConvId,
                      falConversationId: "cf_conv_mode_test",
                      status: "failed",
                      phase: "finished",
                      sequenceNumber: 2,
                      outputText: null,
                      planSummary: null,
                      operations: [
                        {
                          id: "cf_op_err",
                          kind: "cloudflare.image_generation",
                          name: "@cf/black-forest-labs/flux-1-schnell",
                          status: "failed",
                          artifactIds: [],
                          error: { code: "CLOUDFLARE_HTTP_ERROR", message: "Cloudflare upstream error (HTTP 500)." },
                        },
                      ],
                      activities: [],
                      artifacts: [],
                      finalArtifactIds: [],
                      pendingInputs: [],
                      error: { code: "CLOUDFLARE_HTTP_ERROR", message: "Cloudflare upstream error (HTTP 500)." },
                      isDemo: false,
                      provider: "cloudflare",
                      stopped: true,
                      terminal: true,
                    }
                  : {
                      responseId: "cf_resp_ok",
                      conversationId: liveConvId,
                      falConversationId: "cf_conv_mode_test",
                      status: "completed",
                      phase: "finished",
                      sequenceNumber: 2,
                      outputText: "Generated image using Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell).",
                      planSummary: null,
                      operations: [
                        {
                          id: "cf_op_ok",
                          kind: "cloudflare.image_generation",
                          name: "@cf/black-forest-labs/flux-1-schnell",
                          status: "completed",
                          artifactIds: ["cf_art_ok"],
                          error: null,
                        },
                      ],
                      activities: [],
                      artifacts: [
                        {
                          id: "cf_art_ok",
                          kind: "media",
                          mediaType: "image",
                          producedBy: "@cf/black-forest-labs/flux-1-schnell",
                          isDemoSample: false,
                          files: [
                            {
                              role: "primary",
                              url: `/api/media/assets/${liveConvId}/cf_art_ok/0`,
                              mimeType: "image/png",
                              urlExpiresAt: null,
                            },
                          ],
                        },
                      ],
                      finalArtifactIds: ["cf_art_ok"],
                      pendingInputs: [],
                      error: null,
                      isDemo: false,
                      provider: "cloudflare",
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

    render(<App />);

    // 1. Live Mode header is unmistakably labelled Live with an explicit "Switch to Demo Mode" button
    expect(await screen.findByText("Cloudflare · flux-1-schnell")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Switch to Demo Mode" })).toBeInTheDocument();
    expect(screen.queryByText("Demo Mode (Simulated)")).not.toBeInTheDocument();

    // 2. Switching to Demo Mode updates header, composer, Settings indicator, and sends mode="demo" without provider/falModel
    fireEvent.click(screen.getByRole("button", { name: "Switch to Demo Mode" }));
    expect((await screen.findAllByText("Demo Mode (Simulated)")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Demo Mode · Simulated (no Cloudflare or fal calls)")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Settings"));
    expect(await screen.findByText("Active: Demo Mode")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));

    fireEvent.change(screen.getByLabelText("Creative prompt"), {
      target: { value: "Ceramic mug" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Demo Simulation")).toBeInTheDocument();
    expect(
      screen.getByText(/not generated via fal\.ai or Cloudflare Workers AI/i),
    ).toBeInTheDocument();
    expect(createdPayloads[0]?.mode).toBe("demo");
    expect(messagePayloads[0]).toEqual({
      convId: demoConvId,
      mode: "demo",
      provider: undefined,
      falModel: undefined,
    });

    // 3. Even if a live provider snapshot appears inside a demo conversation, never label it Demo Simulation
    fireEvent.click(screen.getByText("Mixed Snapshot Safety"));
    expect(await screen.findByText("Live · Cloudflare Workers AI")).toBeInTheDocument();
    expect(screen.queryByText("Demo Simulation")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit Image" })).toBeInTheDocument();

    // 4. Switching to Live Mode shows Live · Cloudflare Workers AI for both error and success (never Demo Simulation)
    fireEvent.click(screen.getByRole("button", { name: /Switch to Live Mode/i }));
    fireEvent.change(await screen.findByLabelText("Creative prompt"), {
      target: { value: "Sunset ocean" },
    });
    fireEvent.click(screen.getByLabelText("Send prompt"));
    expect(await screen.findByText("Cloudflare upstream error (HTTP 500).")).toBeInTheDocument();
    expect(screen.getByText("Live · Cloudflare Workers AI")).toBeInTheDocument();
    expect(screen.queryByText("Demo Simulation")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    expect(
      await screen.findByText(
        "Generated image using Cloudflare Workers AI (@cf/black-forest-labs/flux-1-schnell).",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Live · Cloudflare Workers AI").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Demo Simulation")).not.toBeInTheDocument();
    expect(createdPayloads[1]?.mode).toBe("live");
    expect(messagePayloads[1]).toMatchObject({ convId: liveConvId, mode: "live", provider: "auto" });
  });

  it("renders honest missing-sample neutral placeholder wording in both Creative Plan and Demo Preview without implying user selection", async () => {
    const demoConvId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const fallbackMessage =
      "No matching bundled Demo Sample was available. A neutral placeholder is shown instead.";

    stubAuthenticatedFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.endsWith("/api/health") && method === "GET") {
        return jsonResponse({
          status: "ok",
          service: "creativeflow-backend",
          falConfigured: false,
          cloudflareConfigured: false,
          demoAvailable: true,
          timestamp: new Date().toISOString(),
        });
      }
      if (url.endsWith("/api/conversations") && method === "GET") {
        return jsonResponse({
          conversations: [
            {
              id: demoConvId,
              mode: "demo",
              provider: "auto",
              falConversationId: "demo_conv_fallback_copy",
              title: "Fallback Copy Check",
              categoryHint: "image",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messageCount: 2,
              lastMessagePreview: fallbackMessage,
              activeResponseId: null,
            },
          ],
        });
      }
      if (url.includes(`/api/conversations/${demoConvId}`) && method === "GET") {
        return jsonResponse({
          conversation: {
            id: demoConvId,
            mode: "demo",
            provider: "auto",
            falConversationId: "demo_conv_fallback_copy",
            title: "Fallback Copy Check",
            categoryHint: "image",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            activeResponseId: null,
            messages: [
              { id: "m_fb_u", role: "user", text: "Luxury wristwatch", createdAt: new Date().toISOString() },
              {
                id: "m_fb_a",
                role: "assistant",
                text: "",
                createdAt: new Date().toISOString(),
                responseId: "demo_resp_fb",
                snapshot: {
                  responseId: "demo_resp_fb",
                  conversationId: demoConvId,
                  falConversationId: "demo_conv_fallback_copy",
                  status: "completed",
                  phase: "finished",
                  sequenceNumber: 4,
                  outputText: `Demo Mode (Simulated Preview): ${fallbackMessage} (Category: Product · Unmatched; not a generated AI image; not generated via fal.ai or Cloudflare Workers AI).`,
                  planSummary: `Mode: Explicit Demo Mode (simulated studio workflow — no Cloudflare Workers AI or fal.ai inference)\nBrief: "Luxury wristwatch"\nCategory: Product · Unmatched\nFallback: Neutral placeholder (not a generated AI image).\nOutput: Neutral Demo Placeholder · Product · Unmatched — ${fallbackMessage} (Not a generated AI image; not generated via fal.ai or Cloudflare Workers AI.)`,
                  operations: [],
                  activities: [],
                  artifacts: [
                    {
                      id: "demo_art_fb",
                      kind: "media",
                      mediaType: "image",
                      producedBy: "Neutral Demo Placeholder · Product · Unmatched",
                      isDemoSample: true,
                      isDemoPlaceholder: true,
                      demoCategory: "Product · Unmatched",
                      files: [
                        {
                          role: "primary",
                          url: "/api/demo/assets/neutral-placeholder",
                          mimeType: "image/svg+xml",
                          urlExpiresAt: null,
                        },
                      ],
                    },
                  ],
                  finalArtifactIds: ["demo_art_fb"],
                  pendingInputs: [],
                  error: null,
                  isDemo: true,
                  provider: "demo",
                  stopped: true,
                  terminal: true,
                },
              },
            ],
          },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    render(<App />);
    fireEvent.click(await screen.findByText("Fallback Copy Check"));

    const occurrences = await screen.findAllByText(
      /No matching bundled Demo Sample was available\. A neutral placeholder is shown instead\./,
    );
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText(/not a generated AI image/i).length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Neutral Placeholder").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Demo Simulation")).toBeInTheDocument();
    expect(screen.queryByText(/user selected/i)).not.toBeInTheDocument();
  });
});
