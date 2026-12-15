# CreativeFlow AI — Product Write-Up

## Product Concept
CreativeFlow AI is a conversational creative studio that lets creators describe visual ideas in plain language and collaborate with an AI agent to produce and refine images. Instead of forcing users to pick raw API parameters and copy-paste prompts across single-shot tools, CreativeFlow AI acts as a creative partner: it clarifies ambiguous direction, routes live image generation through Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell`) or the official fal Agent SDK (`@fal-ai/client@1.11.0-alpha.4`), discloses model pricing upfront, shows real-time progress over SSE, and supports multi-turn image edits via uploaded files or generated artifacts. Live video generation and editing are deferred to **Version 2 · Coming Soon**, while an explicit **Demo Mode** lets reviewers preview simulated image and video workflows using locally bundled samples.

## Target User & Problem
- **Target users:** Product marketers, indie founders, creative directors, and content designers who need campaign visuals quickly without maintaining complex node graphs or model-specific prompt syntax.
- **Core problem:** Existing generative UIs generally force a split between *chat assistants* (which cannot orchestrate multi-step media generation natively) and *model playgrounds* (which expose disconnected generation runs with no conversational memory). Iterating from "a studio mug photo" to "warmer golden-hour lighting" typically requires manual asset re-uploading and switching tools.

## Core User Journey
1. **Start or pick a direction:** The user lands on a dark-first studio workspace with **All Studio**, **Image Studio**, and **Video Studio (`Version 2 · Coming Soon`)** views, curated starter prompts, and provider/model controls.
2. **Describe intent naturally:** The user enters a creative brief (optionally setting a preferred aspect ratio, choosing Cloudflare Workers AI vs. fal Agent SDK, or attaching an uploaded reference image).
3. **Clarify & approve when enabled:** When a request is underspecified (`on_ambiguity: "ask"`) or plan review is enabled (`reviewBeforeGenerating`), the agent pauses cleanly with interactive multiple-choice/free-text questions (`ClarificationCard`) or approval prompts before running generation steps.
4. **Watch real execution:** Live status badges (`Queued`, `Generating`, `Direct fal Edit Endpoint`) and operation progress update over SSE (`snapshot` / `done` events with keepalives).
5. **Inspect, iterate, and download:** Completed images render inline with full-resolution zoom preview, one-click **Edit Image** attachment reuse for multi-turn image editing, and session-verified local **Download**.

## Version 1 Scope & Prioritization
To deliver a reliable working product rather than an over-scoped prototype, V1 strictly prioritizes the end-to-end conversational image loop while gating video cleanly to V2:
- **Included in V1:**
  - Responsive dark-first conversational workspace (desktop sidebar, mobile drawer, starter prompts, settings modal, pricing disclosure notices).
  - Live image generation architecture integrating **Cloudflare Workers AI** (`@cf/black-forest-labs/flux-1-schnell`, zero-retry single-attempt safeguards) and the **fal Agent SDK** (`@fal-ai/client@1.11.0-alpha.4`) scoped to the four authorized text-to-image models (`fal-ai/flux/schnell` economical default, `fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`).
  - Uploaded image (`POST /api/media/upload`, magic-byte verified PNG/JPEG/WebP/GIF up to 15 MiB) and generated-artifact image editing implementation (`FalAgentService` uploading via `client.storage.upload` and executing directly against `google/nano-banana-2.1/edit` or `openai/gpt-image-2/edit` via `client.subscribe`).
  - SSE progress streaming with 15s keepalives, cancellation, stream resumption, interactive clarifications and plan approvals, and SSRF-hardened session-scoped downloads (`GET /api/media/download`).
  - Explicit **Demo Mode** (`mode: "demo"`) providing simulated SSE progress, clarifications, approvals, and locally bundled sample image/video previews (`Demo Sample`) without calling external models.
  - Honest **Version 2 · Coming Soon** gating for **Video Studio** (`403 FAL_VIDEO_NOT_AUTHORIZED`): live video generation and video editing are **not available** in V1.
- **Deferred to V2:** Live video generation and video editing (`Video Studio`), external reference URL attachments, user accounts/authentication, persistent database storage, side-by-side model comparison, saved creative skills, audio/3D viewers, and billing/cost dashboards.

## Technical Architecture
- **Frontend:** React 19, TypeScript, Vite 6, Tailwind CSS v4, and Lucide icons. A custom `useCreativeChat` hook consumes POST/GET Server-Sent Events (`text/event-stream`) using `fetch` stream parsing and replaces turn state on each complete snapshot emitted by the backend.
- **Backend:** Express and TypeScript wrapping `@fal-ai/client@1.11.0-alpha.4` alongside `CloudflareImageService` (`@cf/black-forest-labs/flux-1-schnell`). All credentials (`FAL_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) remain strictly on the server. State is isolated behind a `ConversationStore` interface (`InMemoryConversationStore` in V1, swappable to PostgreSQL/Redis in V2).
- **fal Agent SDK Orchestration vs. Direct `/edit` Endpoints:** Text-to-image requests on fal run through `agent.responses.create` + `agent.responses.stream` with `preferredModels["text-to-image"]` pinned to the selected authorized model and a runtime operation guard canceling any unauthorized model selection. Uploaded and artifact image editing is orchestrated inside `FalAgentService` via `client.storage.upload` and `client.subscribe` directly against the two authorized `/edit` endpoints (`google/nano-banana-2.1/edit` default, `openai/gpt-image-2/edit`) because `AgentGenerationTask` in `preferredModels` has no `"image-to-image"` slot and would otherwise auto-select `google/nano-banana-3/edit`.
- **Secure Media Downloads:** Because browsers ignore `download` attributes on cross-origin CDN links, `/api/media/download` looks up artifacts strictly by `{ conversationId, artifactId, fileIndex }` in the active session, validates HTTPS/allowed fal hosts, refreshes expiring URLs via `agent.artifacts.retrieve`, and streams assets with attachment headers.

## Key Engineering Trade-Offs
1. **Pinning `@fal-ai/client@1.11.0-alpha.4`:** Newer `1.11.0` and `1.11.0-alpha.6` builds do not export the `src/agent/` client module. Pinning `1.11.0-alpha.4` preserves typed `AgentClient` support while isolating SDK specifics inside `falAgent.ts`.
2. **`responses.create` + `responses.stream` over `agent.run`:** Calling `responses.create` immediately yields a `responseId` so users can cancel mid-generation or reconnect interrupted streams rather than blocking on a single promise.
3. **Hybrid Agent SDK + Direct `/edit` Routing:** Routing text-to-image through `agent.responses` preserves conversational planning and clarifications, while executing image edits directly on `google/nano-banana-2.1/edit` and `openai/gpt-image-2/edit` prevents the Agent SDK from defaulting to unauthorized endpoints while keeping unified SSE streaming and approval hooks.
4. **In-memory session store vs. early database:** Deferring auth and database migrations to V2 kept V1 focused on streaming reliability, provider routing, and media validation behind the `ConversationStore` interface.

## Challenges, Limitations & Verification Status
- **Video model restriction on `FAL_KEY`:** The current GoStudio `FAL_KEY` authorizes only the six image endpoints and returns HTTP `403` for video models. Live video generation and editing are disabled in V1 (`Video Studio` marked `Version 2 · Coming Soon`) without invoking unauthorized video endpoints or substituting Cloudflare Workers AI. Simulated video previews remain available only in explicit **Demo Mode**.
- **Verification scope:** In production, read-only connectivity and credential checks (`GET /api/health`, `GET /api/health/agent`, `GET /api/health/cloudflare`) confirm active server configuration without spending credits. Live fal image generation, live fal image editing, and live Cloudflare inference have not been invoked during automated test suites; end-to-end orchestration, model allowlists, SSE streaming, uploads, and downloads are verified via isolated backend (`25` tests) and frontend (`15` tests) suites using mocked SDK and `fetch` doubles.
- **Ephemeral session storage:** Backend restarts clear V1 in-memory conversations, uploaded buffers, and Cloudflare-generated buffers.

## Future Improvements (Version 2)
- Live video generation and video editing (`Video Studio` / video reference uploads) once video-authorized credentials are enabled.
- Persistent database storage (PostgreSQL/Redis) and user authentication/per-user session isolation.
- External reference URL attachments, side-by-side variant comparison, and saved creative skills.
- Cost visibility and safety caps surfacing `usage.cost` and `conversations.generationSummary`.
- Audio and 3D inline artifact players.
