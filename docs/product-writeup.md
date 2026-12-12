# CreativeFlow AI — Product Write-Up

## Product Concept
CreativeFlow AI is a conversational creative studio that lets creators describe visual ideas in plain language and collaborate with an AI agent to produce and refine images and videos. Instead of forcing users to pick model endpoints, tune diffusion parameters, and copy-paste prompts across single-shot tools, CreativeFlow AI acts as a creative partner: it clarifies ambiguous direction, selects appropriate fal models through the fal Agent SDK, shows real-time progress, and supports multi-turn edits in one continuous thread.

## Target User & Problem
- **Target users:** Product marketers, indie founders, creative directors, and content designers who need campaign visuals or short motion clips quickly without maintaining complex node graphs or model-specific prompt syntax.
- **Core problem:** Existing generative UIs generally force a split between *chat assistants* (which cannot orchestrate multi-step media generation natively) and *model playgrounds* (which expose raw model IDs, schedulers, and disconnected generation runs with no conversational memory). Iterating from "a studio mug photo" to "warmer lighting, now turn it into a 5-second product video" typically requires manual asset re-uploading and switching tools.

## Core User Journey
1. **Start or pick a direction:** The user lands on a dark-first studio workspace with curated Image Studio and Video Studio starter prompts or opens a fresh session.
2. **Describe intent naturally:** The user enters a creative brief (optionally setting a preferred aspect ratio) and submits.
3. **Clarify when helpful:** When a request is underspecified, the agent pauses cleanly with interactive multiple-choice or free-text questions (`ClarificationCard`) or plan approvals before spending compute.
4. **Watch real execution:** Live status badges and SDK operation steps (`Queued`, `Generating`, active model operations) update over SSE so long-running video tasks feel transparent.
5. **Inspect, iterate, and download:** Completed images (with zoom preview) and native video players render directly in the thread. The user can follow up in plain English (*"Make the background darker"*, *"Animate this scene"*) or click **Download** to save the asset locally.

## Version 1 Scope & Prioritization
To deliver a reliable working product rather than an over-scoped prototype, V1 strictly prioritizes the end-to-end creative loop:
- **Included in V1:** Responsive dark-first chat workspace; real `@fal-ai/client` Agent SDK execution (`input_image`, `input_file`, `fal.input_artifact`, `storage.upload`); Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell`) free-tier image provider; image and video generation plus editing using uploaded or previously generated media; SSE progress streaming with keepalive; interactive clarification and approval handling; multi-turn conversation continuity; secure session-verified media uploads & downloads; explicit Demo Mode; cancellation, error reporting, and retry controls.
- **Deferred to V2:** External reference URL attachments, user accounts/auth, cloud conversation persistence, explicit model comparison, saved creative skills, audio/3D viewers, and billing/cost dashboards.

## Technical Architecture
- **Frontend:** React, TypeScript, Vite, Tailwind CSS, and Lucide icons. A custom `useCreativeChat` hook consumes POST/GET Server-Sent Events (`text/event-stream`) using `fetch` stream parsing and replaces turn state on each complete snapshot emitted by the backend.
- **Backend:** Express and TypeScript wrapping `@fal-ai/client@1.11.0-alpha.4` alongside `CloudflareImageService` (`@cf/black-forest-labs/flux-1-schnell`). All credentials (`FAL_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) remain strictly on the server. State is isolated behind a `ConversationStore` interface (in-memory for V1, swappable to PostgreSQL/Redis in V2).
- **Secure Media Downloads:** Because browsers ignore `download` attributes on cross-origin CDN links, `/api/media/download` looks up artifacts strictly by `{ conversationId, artifactId, fileIndex }` in the active session, validates HTTPS/allowed fal hosts, refreshes expiring URLs via `agent.artifacts.retrieve`, and streams assets with attachment headers.

## Key Engineering Trade-Offs
1. **Pinning `@fal-ai/client@1.11.0-alpha.4`:** During Phase 1 inspection, newer `1.11.0` and `1.11.0-alpha.6` builds did not expose the `agent` SDK module. Pinning `1.11.0-alpha.4` exactly ensures reproducible builds and verified TypeScript types while isolating SDK specifics inside `falAgent.ts`.
2. **`responses.create` + `responses.stream` over `agent.run`:** Calling `responses.create` immediately yields a `responseId` so users can cancel mid-generation or reconnect streams on long video jobs without waiting blindly on a blocking promise.
3. **In-memory session store vs. early database:** Skipping auth and database migrations in V1 kept focus on streaming reliability, clarification state handling, and real SDK integration, while the `ConversationStore` interface preserves a clean seam for persistent storage.

## Challenges & Limitations
- **Alpha SDK surface & permission gating:** Because the Agent SDK is in alpha (`1.11.0-alpha.4`), response fields (`fal.phase` vs `status`) required verification against installed `.d.ts` files, and fal's Agent endpoint strictly requires a key with `AGENT` preset permissions (`403` on standard `API` keys). We added a zero-cost `/api/health/agent` diagnostic route and clear UI error classification so auth vs. balance issues surface cleanly.
- **Ephemeral session storage:** Refreshing the backend clears V1 in-memory conversations, and local verification without an active `FAL_KEY` requires isolated SDK test doubles (real image/video generation must be validated with a live `AGENT`-preset key).
- **Long video latency:** Video generation can take minutes; while SSE keepalives and extended server timeouts mitigate idle drops, durable background job workers belong in V2.

## Future Improvements (Version 2)
- Persistent database storage and user authentication.
- Multimodal image/video reference uploads (`input_image` / `input_file` / fal storage upload).
- Cost visibility and safety caps surfacing `usage.cost` and `conversations.generationSummary`.
- Audio and 3D artifact viewers alongside side-by-side variant comparison and saved creative skills.
