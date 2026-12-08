# CreativeFlow AI — System Architecture

## 1. Architectural Overview

CreativeFlow AI is split into two independently deployable packages:

- **`frontend/` (React 19 + TypeScript + Vite + Tailwind CSS v4 + Lucide React)**: A dark-first conversational studio UI that manages user interactions, renders live generation states, collects clarification/approval inputs, and plays generated images and videos. It contains zero fal credentials and communicates exclusively with the backend REST/SSE API.
- **`backend/` (Node.js + Express + TypeScript + Zod + `@fal-ai/client@1.11.0-alpha.4`)**: Owns `FAL_KEY`, initializes the official fal Agent SDK (`createFalClient().agent`), manages session conversations, normalizes SDK responses into stable DTOs, streams SSE snapshots, and proxies artifact downloads securely.

```text
Browser (React Studio UI)
   │
   │  REST + SSE (POST /api/conversations/:id/messages, /answer, GET /api/media/download)
   ▼
Express Backend (backend/)
   ├── Zod Validation Middleware
   ├── InMemoryConversationStore (ConversationStore interface)
   ├── FalAgentService (src/services/falAgent.ts)
   └── @fal-ai/client@1.11.0-alpha.4 (client.agent)
          │
          │  HTTPS (FAL_KEY with AGENT permission preset)
          ▼
     fal Agent API (https://fal.ai/api/agent-v2/sdk)
```

---

## 2. fal Agent SDK Integration (`@fal-ai/client@1.11.0-alpha.4`)

All SDK usage is isolated inside [`backend/src/services/falAgent.ts`](../backend/src/services/falAgent.ts).

### Version Pinning Rationale
Inspecting installed package declarations revealed that `@fal-ai/client@1.11.0` (`latest`) and `@fal-ai/client@1.11.0-alpha.6` (`alpha`) do not export the `src/agent/` client module. `@fal-ai/client@1.11.0-alpha.4` (referenced in the official Agent SDK Quickstart) includes the full typed `AgentClient` implementation. `backend/package.json` therefore pins `@fal-ai/client` strictly to `"1.11.0-alpha.4"`.

### SDK Methods Used
- `createFalClient({ credentials, retry: { maxRetries: 3 } }).agent` — initializes the authenticated Agent SDK client server-side.
- `agent.conversations.create({ title })`, `retrieve(id)`, and `list({ limit: 1 })` — maintains persistent fal-side conversation threads across follow-up edits and powers the read-only, zero-cost `/api/health/agent` auth check.
- `agent.responses.create(request, { idempotencyKey, signal })` — submits natural-language prompts (`input`, `conversation`, optional `fal.on_ambiguity: "ask"`, `fal.generation_settings_overrides.preferences.aspect_ratio`, and `reviewBeforeGenerating`) and immediately returns the initial `AgentResponseView` with `response.id`.
- `agent.responses.stream(responseId, { signal, maxReconnects, reconnectDelayMs })` — yields incremental complete `AgentResponseView` snapshots (`output_text`, `artifacts`, `final_artifacts`, `pending_inputs`, `fal.phase`, `fal.activities`, and `AgentOperation` items).
- `agent.responses.answer(responseId, { input_request_id, answer }, { idempotencyKey })` — submits structured clarification answers (`kind: "answers"`) or approval decisions (`kind: "approval"`).
- `agent.responses.retrieve(responseId)` — reconciles active task state when reopening or syncing a conversation.
- `agent.responses.cancel(responseId)` — cancels in-flight fal Agent runs when the user clicks Stop/Cancel.
- `agent.artifacts.retrieve(artifactId)` — refreshes artifact metadata/URLs if a signed media URL nears expiration prior to download.

### Snapshot Normalization & State Semantics
- `response.status` captures `"queued" | "in_progress" | "completed" | "incomplete" | "failed" | "cancelled"`.
- `response.fal.phase` carries `"waiting_for_input"` when the agent pauses for clarification or approval (`isAgentStopped(response)` evaluates `true`).
- Because `agent.responses.stream()` emits complete response snapshots rather than text deltas, both the backend SSE relay (`src/utils/sse.ts`) and frontend hook (`useCreativeChat.ts`) replace the assistant message's snapshot state by `assistantMessageId`/`responseId` rather than appending chunks, eliminating duplicate messages.

---

## 3. Data Flow & Streaming Lifecycle

1. **Session & Conversation Creation**: Frontend creates a conversation via `POST /api/conversations`. If `FAL_KEY` is configured, the backend creates the corresponding fal conversation immediately; otherwise, `falConversationId` is initialized lazily on the first prompt so users can inspect the studio UI even before configuring credentials.
2. **Prompt Submission (`POST /api/conversations/:id/messages`)**:
   - Zod validates `{ prompt, aspectRatio?, askWhenAmbiguous?, reviewBeforeGenerating? }`.
   - Backend ensures `falConversationId`, calls `agent.responses.create(...)`, opens an SSE stream (`Content-Type: text/event-stream`), emits `conversation`, and streams `snapshot` events.
   - During long-running video generation, the backend emits `: keepalive` SSE comments every 15 seconds and uses extended server request timeouts (`REQUEST_TIMEOUT_MS`, default 300s).
   - Client disconnects abort local stream observation (`res.on("close")` when `!res.writableEnded`) without silently corrupting store state; users can resume via `GET /api/responses/:responseId/stream` or explicitly stop execution via `POST /api/responses/:responseId/cancel`.
3. **Clarification / Approval Loop (`POST /api/responses/:responseId/answer`)**:
   - When `pendingInputs` contains a pending clarification or approval request, the UI renders `ClarificationCard`.
   - Submitting answers calls `agent.responses.answer(...)` and immediately streams `agent.responses.stream(responseId)` until completion.
4. **Follow-Up Editing**: Subsequent prompts in the same session pass the stored `falConversationId`, giving the agent full access to prior prompts and generated artifacts.

---

## 4. Storage Abstraction (`ConversationStore`)

Version 1 uses `InMemoryConversationStore` ([`backend/src/services/sessionStore.ts`](../backend/src/services/sessionStore.ts)) behind the `ConversationStore` interface. All routes and SSE helpers depend strictly on the interface rather than map internals, allowing Version 2 to introduce PostgreSQL/Redis persistence and user scoping with minimal refactoring.

---

## 5. Security & Download Architecture

- **Server-Only Credentials**: `FAL_KEY` is read exclusively by `backend/src/config/env.ts` and never logged, serialized in API error responses, or exposed in `VITE_*` variables.
- **SSRF-Hardened Media Downloads (`GET /api/media/download`)**:
  - Cross-origin `<a download>` links often open in-tab instead of saving files. The backend proxies downloads using `{ conversationId, artifactId, fileIndex }` parameters rather than accepting arbitrary URLs from the client.
  - Verifies the artifact belongs to the requested active conversation.
  - Refreshes expiring URLs via `agent.artifacts.retrieve` when `urlExpiresAt` has elapsed.
  - Enforces `https:`, rejects IP literals/localhost/internal hosts, validates against allowed fal media suffixes (`fal.media`, `fal.ai`, `fal.run`, `storage.googleapis.com`), validates upstream media `Content-Type`, caps stream size (`150 MiB`), and returns `Content-Disposition: attachment` with `X-Content-Type-Options: nosniff`.
