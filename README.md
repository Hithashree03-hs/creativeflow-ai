# CreativeFlow AI — AI Creative Agent

> A conversational AI creative studio built for the **GoStudio.ai Product Engineering Intern** assignment, powered by the official **fal Agent SDK** (`@fal-ai/client@1.11.0-alpha.4`) and **Cloudflare Workers AI** (`@cf/black-forest-labs/flux-1-schnell`).

## Live Links & Repository

- **GitHub Repository:** https://github.com/Hithashree03-hs/creativeflow-ai
- **Live Frontend (Vercel):** https://creativeflow-ai-ecru.vercel.app
- **Live Backend (Render):** https://creativeflow-ai-9gef.onrender.com
- **Backend Health Endpoint:** https://creativeflow-ai-9gef.onrender.com/api/health

## Project Overview

CreativeFlow AI pairs a dark-first conversational interface with an AI creative studio. Users describe visual ideas in natural language, follow live progress over Server-Sent Events (SSE), preview generated media inline, attach uploaded images or previous outputs for follow-up editing, and download assets cleanly.

The backend integrates:
- **Official fal Agent SDK & Authorized Endpoints (`@fal-ai/client@1.11.0-alpha.4`):** Strictly scoped to the **six GoStudio-authorized fal image endpoints** — four text-to-image models (defaulting economically to `fal-ai/flux/schnell`, never `google/nano-banana-3`) and two image-editing models (`google/nano-banana-2.1/edit` default and `openai/gpt-image-2/edit`). Higher-cost model pricing is disclosed upfront in the UI before selection.
- **Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell`):** Retained for free-tier live text-to-image generation (`Auto (Cloudflare Images)` when Cloudflare credentials are configured).
- **Video Studio (`Version 2 · Coming Soon`):** Kept visible as an upcoming Version 2 capability in the UI; video models return HTTP `403` on the current GoStudio `FAL_KEY`, so Live Mode disables live video generation/editing without invoking unauthorized video endpoints or substituting another provider.
- **Explicit Demo Mode (`mode: "demo"`):** Visibly labeled interactive walkthrough using locally bundled sample files; real provider errors never silently fall back to Demo Mode.

## Current Capability Status

| Area | Status | Notes |
|---|---|---|
| **Implemented Functionality** | Complete | Conversational React studio UI, model selector with upfront pricing disclosures, Express + TypeScript API, SSE streaming & cancellation, Cloudflare Workers AI text-to-image, official fal Agent SDK (`@fal-ai/client@1.11.0-alpha.4`) orchestration & text-to-image (4 authorized models), direct authorized fal image editing (`google/nano-banana-2.1/edit`, `openai/gpt-image-2/edit`) integrated into the agent workflow, media upload (`POST /api/media/upload`), session-scoped downloads (`GET /api/media/download`), Version 2 video gating, and isolated Demo Mode (`mode: "demo"`). |
| **Successfully Tested Functionality** | Verified | Backend TypeScript check, `25/25` isolated backend unit/integration tests, backend build, frontend TypeScript check, `15/15` isolated frontend UI tests, frontend Vite build, and read-only production health/credential checks (`/api/health`, `/api/health/agent`, `/api/health/cloudflare`). Live fal/Cloudflare inference was not executed during automated test runs to avoid spending credits or neurons. |
| **Video Access Limitation (Version 2 / Coming Soon)** | Restricted on fal key | All queried fal video generation/editing models return HTTP `403` on the current GoStudio `FAL_KEY` (the account is unlocked with no observed credit restriction; only video endpoints are unauthorized). **Video Studio** stays visibly marked **Version 2 · Coming Soon** in Live Mode, never calls unauthorized video endpoints, and never substitutes Cloudflare. Sample video previews remain available in explicit Demo Mode. |

## Main Features

- **Conversational Studio UI:** Dark-first responsive layout (desktop sidebar, mobile slide-over drawer, All/Image/Video studio categories, starter prompt cards, model selector, settings modal).
- **Authorized fal Model Selector & Upfront Cost Disclosure:** In Image Studio / All Studio when using fal, users can choose among the four authorized text-to-image models (`fal-ai/flux/schnell` economical default, `fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`) and two authorized image-editing models (`google/nano-banana-2.1/edit` default, `openai/gpt-image-2/edit`), with higher per-megapixel/token pricing clearly disclosed before selection.
- **Cloudflare Workers AI Live Images:** Retained stateless text-to-image generation via `@cf/black-forest-labs/flux-1-schnell` with server-only credentials, single-attempt execution (zero automatic retries to conserve daily neurons), magic-byte validation, inline preview, and attachment download.
- **fal Agent SDK Orchestration & Authorized Direct Edit Routing:** Server-side `createFalClient().agent` remains the core conversational agent and text-to-image orchestrator, pinning `preferredModels["text-to-image"]` to the selected authorized model (default `fal-ai/flux/schnell`) with a runtime operation guard blocking unauthorized models. Uploaded images (`POST /api/media/upload`, PNG/JPEG/WebP/GIF up to 15 MiB) or generated image follow-ups (**Edit Image**) are orchestrated by `FalAgentService` directly against the two authorized fal `/edit` endpoints via `client.subscribe` + `client.storage.upload` (while preserving shared SSE streaming, approvals, cancellation, and artifact downloads) — Cloudflare text-to-image never masquerades as image-to-image editing.
- **Live SSE Streaming & Recovery:** Real-time `snapshot` and `done` SSE events with 15-second `: keepalive` heartbeats, in-flight cancellation (`POST /api/responses/:responseId/cancel`), stream reconnection (`GET /api/responses/:responseId/stream`), and page-refresh thread recovery via `sessionStorage` + `?sync=true`.
- **Interactive Clarifications & Approvals:** `ClarificationCard` renders single-select, multi-select, optional free-text questions (`kind: "clarification"`), and plan approvals (`kind: "approval"`).
- **Secure Media Downloads:** Session-verified `/api/media/download` endpoint with SSRF protections (HTTPS + allowlisted fal CDN hosts), expired URL refresh via `agent.artifacts.retrieve`, and `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff` headers.
- **Video Studio (`Version 2 · Coming Soon`) & Explicit Demo Mode:** Live video prompts/uploads are gated cleanly (`403 FAL_VIDEO_NOT_AUTHORIZED`) while keeping Version 2 UI visible; `mode: "demo"` showcases full clarification, plan approval/rejection, and local sample image/video workflows (`Demo Mode (Simulated)` / `Demo Sample` badges throughout).

## Architecture

See [`docs/architecture.md`](docs/architecture.md) for the technical architecture details and [`docs/product-writeup.md`](docs/product-writeup.md) for the one-page product write-up.

```text
gostudio-creative-agent/
├── frontend/                  # React 19 + Vite + Tailwind CSS v4 studio UI
│   ├── src/
│   │   ├── components/        # Sidebar, WelcomeScreen, MessageList, MediaResultCard, ClarificationCard, etc.
│   │   ├── config/            # falModels.ts (UI model metadata & pricing disclosure copy)
│   │   ├── hooks/             # useCreativeChat (SSE state, session sync, uploads, cancel, retry)
│   │   ├── pages/             # StudioPage
│   │   ├── services/          # api.ts (REST + fetch SSE stream parser + resolveMediaUrl)
│   │   ├── styles/            # index.css
│   │   ├── types/             # chat.ts
│   │   └── test/              # StudioPage.test.tsx (Vitest + React Testing Library)
│   └── vercel.json            # SPA fallback rewrite for Vercel
├── backend/                   # Express + TypeScript API server
│   ├── src/
│   │   ├── config/            # env.ts (Zod validation + secret normalization), falModels.ts (6-model allowlist)
│   │   ├── middleware/        # validate.ts, errorHandler.ts
│   │   ├── routes/            # health.ts, conversations.ts, responses.ts, media.ts
│   │   ├── services/          # falAgent.ts, cloudflareImage.ts, demoAgent.ts, demoPromptMatcher.ts, sessionStore.ts
│   │   ├── types/             # agent.ts (normalized DTOs)
│   │   └── utils/             # sse.ts (SSE framing & keepalives)
│   ├── assets/                # Locally bundled Demo Mode sample JPG/MP4 files
│   └── test/                  # api.test.ts, cloudflare.test.ts, fal-models.test.ts, uploads-edit.test.ts
├── docs/
│   ├── architecture.md
│   └── product-writeup.md
├── render.yaml                # Render Web Service blueprint for backend/
└── README.md
```

## Technology Stack

- **Frontend:** React 19, TypeScript, Vite 6, Tailwind CSS v4, Lucide React
- **Backend:** Node.js (`>=22.0.0`), Express 4, TypeScript, Zod, `cors`, `dotenv`, `@fal-ai/client@1.11.0-alpha.4`
- **Testing:** Node `node:test` + `tsx` (backend), Vitest + React Testing Library + jsdom (frontend)

## API Integration & Workflows

### Request & SSE Lifecycle

1. The frontend checks `GET /api/health` (and `GET /api/health/agent` when `falConfigured` is `true`) to report backend and provider readiness without spending credits.
2. Sending a prompt creates or reuses a conversation (`POST /api/conversations`) and opens a streaming turn (`POST /api/conversations/:id/messages`) returning `text/event-stream` (`conversation`, `snapshot`, `done`, `error` events, plus `: keepalive` comments every 15 seconds).
3. If an agent turn pauses in `phase: "waiting_for_input"`, `ClarificationCard` collects answers or approval decisions and submits `POST /api/responses/:responseId/answer`, resuming the SSE stream.
4. Clicking **Download** fetches `GET /api/media/download?conversationId=...&artifactId=...&fileIndex=...` after verifying active conversation ownership.

### Cloudflare Workers AI Image Workflow

- **Routing:** In Live Mode, text-to-image requests in `All Studio` or `Image Studio` with `provider` set to `auto` (when Cloudflare credentials are present) or `cloudflare` route to `CloudflareImageService` ([`backend/src/services/cloudflareImage.ts`](backend/src/services/cloudflareImage.ts)).
- **Endpoint:** `POST https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell` using server-only `Authorization: Bearer ${CLOUDFLARE_API_TOKEN}`.
- **Safeguards:**
  - Read-only auth check via `GET /api/health/cloudflare` queries `/ai/models/search?search=flux-1-schnell` and consumes zero neurons.
  - Enforces a `2048`-character prompt limit, `steps: 4`, configurable timeout (`CLOUDFLARE_REQUEST_TIMEOUT_MS`, default `60000` ms), and **zero automatic retries** to protect Cloudflare's `10,000` Neurons/day free allowance.
  - Validates returned base64/binary image magic bytes (`JPEG`, `PNG`, `WebP`, `GIF`), stores buffers in memory scoped to the conversation (`/api/media/assets/:conversationId/:artifactId/:fileIndex`), and clears them when the conversation is deleted.
  - **Stateless Behavior:** `@cf/black-forest-labs/flux-1-schnell` is stateless text-to-image only. Follow-up prompts without attachments generate a new image; image-to-image editing with uploaded files or **Edit Image** routes to `FalAgentService` to invoke the two authorized `/edit` endpoints directly (`google/nano-banana-2.1/edit` or `openai/gpt-image-2/edit`) — never masquerading as Cloudflare editing (and returning `400 CLOUDFLARE_UNSUPPORTED_EDIT` if `provider: "cloudflare"` is explicitly forced).

### Official fal Agent SDK Integration, Authorized Models & Video Limitation

- **Version Pinning:** `@fal-ai/client` is strictly pinned to `1.11.0-alpha.4` in [`backend/package.json`](backend/package.json) because newer `1.11.0-alpha.6` and `1.11.0` releases do not expose `src/agent/`.
- **GoStudio-Authorized fal Endpoints ([`backend/src/config/falModels.ts`](backend/src/config/falModels.ts)):**

  | Capability | Endpoint | Default | Disclosed Pricing Summary |
  |---|---|---|---|
  | Text-to-image | `fal-ai/flux/schnell` | **Default** | `$0.003 / megapixel` (economical default) |
  | Text-to-image | `fal-ai/flux/dev` | Optional | `$0.025 / megapixel` (~8.3x `schnell`) |
  | Text-to-image | `google/nano-banana-2.1` | Optional | Token-billed (`$1.764/1M` input, `$8.823/1M` text output, `$35.294/1M` image output) |
  | Text-to-image | `openai/gpt-image-2` | Optional | Token-billed (`$5.00/1M` text in, `$8.00/1M` image in, `$10.00/1M` text out, `$30.00/1M` image out; `high` quality default) |
  | Image editing | `google/nano-banana-2.1/edit` | **Default** | Token-billed (`$1.764/1M` input, `$8.823/1M` text output, `$35.294/1M` image output; `1K` default, `~$0.041/1K edit`) |
  | Image editing | `openai/gpt-image-2/edit` | Optional | Token-billed (`$5.00/1M` text in, `$8.00/1M` image in, `$10.00/1M` text out, `$30.00/1M` image out; `high` quality default) |

- **Model Restriction & Routing Guards ([`backend/src/services/falAgent.ts`](backend/src/services/falAgent.ts)):**
  - **Text-to-image (`agent.responses.create`):** Always explicitly sets `preferredModels: { "text-to-image": selectedTextModel }` (defaulting to `fal-ai/flux/schnell` so the SDK never falls back to `google/nano-banana-3`), paired with a runtime operation guard that cancels any run attempting an unauthorized `fal.operation` endpoint and returns `403 FAL_MODEL_NOT_AUTHORIZED`.
  - **Uploaded & Artifact Image Editing (`client.subscribe` + `client.storage.upload`):** Executed directly against the validated `/edit` endpoint (`google/nano-banana-2.1/edit` default or `openai/gpt-image-2/edit`) inside `FalAgentService` rather than through `agent.responses.create` (which only accepts `"text-to-image"` in `preferredModels` and would otherwise auto-select `google/nano-banana-3/edit`). Direct edit runs emit normalized workflow snapshots over SSE (`Queued` → `Generating` → `Completed`), honor optional `reviewBeforeGenerating` approval, support cancellation (`POST /api/responses/:id/cancel`), and stay reusable as follow-up artifacts.
- **SDK Surface Used:**
  - `createFalClient({ credentials, retry: { maxRetries: 3 } })` (`client.agent`, `client.subscribe`, and `client.storage.upload`)
  - `agent.conversations.create`, `agent.conversations.retrieve`, `agent.conversations.list`
  - `agent.responses.create`, `agent.responses.stream`, `agent.responses.retrieve`, `agent.responses.answer`, `agent.responses.cancel`
  - `agent.artifacts.retrieve`
- **Video Access Limitation (`Version 2 · Coming Soon`):**
  - Live API checks confirmed that the GoStudio-provided `FAL_KEY` is active and unlocked for the six image models above, while fal video models return HTTP `403`.
  - In Live Mode, **Video Studio** remains visible as **Version 2 · Coming Soon**, video prompts/uploads are rejected cleanly (`403 FAL_VIDEO_NOT_AUTHORIZED`) without invoking unauthorized video endpoints or substituting Cloudflare Workers AI, and missing/invalid keys continue to return `503 FAL_KEY_MISSING`, `401 FAL_AUTH_INVALID`, `403 FAL_AGENT_PERMISSION_REQUIRED`, or `402/403 FAL_CREDITS_EXHAUSTED`.

## Prerequisites

- **Node.js:** `v22.0.0+` (verified locally on `v22.20.0`, deployed on Render `v26.x`)
- **npm:** `10.x`
- **Cloudflare Workers AI credentials** *(for live free-tier image generation)*: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` with Account Workers AI Read & Edit permissions
- **fal API key** *(required in `backend/.env` as `FAL_KEY=...` for live fal image generation/editing)*: `FAL_KEY`

## Installation & Local Development

1. **Install backend dependencies and configure environment variables:**
   ```bash
   cd backend
   npm install
   cp .env.example .env
   ```
   Populate `backend/.env` with your own values (never commit `backend/.env`).

2. **Install frontend dependencies:**
   ```bash
   cd ../frontend
   npm install
   ```

3. **Start backend and frontend in separate terminals:**
   ```bash
   # Terminal 1 — Backend (http://localhost:3001)
   cd backend
   npm run dev

   # Terminal 2 — Frontend (http://127.0.0.1:5174, proxies /api -> http://127.0.0.1:3001)
   cd frontend
   npm run dev
   ```

## Environment Variables (Names Only)

### Backend (`backend/.env` / Render Environment)

| Variable | Required | Default | Description |
|---|---|---|---|
| `NODE_ENV` | Production | `development` | Runtime mode (`development`, `test`, `production`) |
| `PORT` | No | `3001` | Express HTTP port |
| `FRONTEND_ORIGIN` | Production | `http://127.0.0.1:5174,http://localhost:5174,http://127.0.0.1:5173,http://localhost:5173` | Comma-separated allowed CORS origins (set to Vercel URL in production) |
| `REQUEST_TIMEOUT_MS` | No | `300000` | HTTP/SSE request timeout in milliseconds |
| `CLOUDFLARE_ACCOUNT_ID` | For Cloudflare images | — | Cloudflare Account ID (server-only) |
| `CLOUDFLARE_API_TOKEN` | For Cloudflare images | — | Cloudflare API Token with Workers AI Read/Edit permissions (server-only) |
| `CLOUDFLARE_REQUEST_TIMEOUT_MS` | No | `60000` | Cloudflare Workers AI request timeout in ms (`1000`–`300000`) |
| `FAL_KEY` | For live fal image generation/editing | — | Server-only fal API key (`FAL_KEY=...` in `backend/.env`) |

### Frontend (`frontend/.env` / Vercel Environment)

| Variable | Required | Default | Description |
|---|---|---|---|
| `VITE_API_BASE_URL` | Production | `/api` | Deployed backend API URL (e.g. `https://creativeflow-ai-9gef.onrender.com/api`) |

## Build & Automated Test Results

Commands to run locally:

```bash
# Backend
cd backend
npm run typecheck
npm test
npm run build

# Frontend
cd frontend
npm run typecheck
npm test
npm run build
```

Verified automated results (isolated unit/integration suites mocking `AgentClient`, `subscribe`, Cloudflare `fetch`, and frontend `fetch` so no paid credits or neurons are spent by automated test runs):

- **Backend TypeScript (`tsc --noEmit`):** Passed (`0` errors)
- **Backend Tests (`tsx --test test/**/*.test.ts`):** `25/25` tests passed (`api.test.ts`, `cloudflare.test.ts`, `fal-models.test.ts`, `uploads-edit.test.ts`)
- **Backend Production Build (`tsc`):** Passed
- **Frontend TypeScript (`tsc -b --noEmit`):** Passed (`0` errors)
- **Frontend Tests (`vitest run`):** `15/15` tests passed (`StudioPage.test.tsx`)
- **Frontend Production Build (`tsc -b && vite build`):** Passed (`dist/` generated)

## Demonstration Walkthrough Instructions

To inspect the live application (or deployed app at **https://creativeflow-ai-ecru.vercel.app**):

1. **Verify Backend Connection & Provider Readiness:**
   - Open the studio and confirm the header status badge reflects active providers (`Cloudflare · flux-1-schnell` / `fal Agent Connected`).
   - Open **Settings → Verify Cloudflare** (`GET /api/health/cloudflare`) or **Verify Auth** (`GET /api/health/agent`) to inspect read-only provider readiness without spending credits or neurons.
2. **Select an Authorized fal Model or Use Cloudflare Images:**
   - In **Image Studio** (or **All Studio**), switch to **fal Agent SDK** (or keep **Auto** when Cloudflare is preferred) and inspect the model selector showing the economical `fal-ai/flux/schnell` default plus upfront pricing disclosures before choosing higher-cost endpoints (`fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`).
   - Click **Edit Image** (or upload PNG/JPEG/WebP/GIF) to run image editing strictly through `google/nano-banana-2.1/edit` or `openai/gpt-image-2/edit`, inspect previews inline, and click **Download** to verify attachment downloads.
3. **Inspect Video Studio (`Version 2 · Coming Soon`):**
   - Switch to **Video Studio** and observe the **Version 2 · Coming Soon** badge and notice indicating that video models remain unauthorized (`403 FAL_VIDEO_NOT_AUTHORIZED`) on the current `FAL_KEY` without invoking unauthorized video endpoints or substituting another provider.
4. **Walk Through Explicit Demo Mode:**
   - Click **Demo Mode** in the header, submit an underspecified prompt (such as `"Studio ceramic mug"` or `"Make a football video"`), step through interactive clarification and plan approval/rejection, observe simulated SSE streaming, and inspect/download the clearly badged `Demo Sample` output.

## Deployment Configuration

- **Backend on Render ([`render.yaml`](render.yaml)):**
  - Root Directory: `backend`
  - Build Command: `npm ci && npm run build`
  - Start Command: `npm start`
  - Health Check Path: `/api/health`
  - Environment Variables: `NODE_ENV=production`, `REQUEST_TIMEOUT_MS=300000`, `FRONTEND_ORIGIN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, and optional `FAL_KEY`
- **Frontend on Vercel ([`frontend/vercel.json`](frontend/vercel.json)):**
  - Root Directory: `frontend`
  - Framework Preset: `Vite` (`npm run build`, output directory `dist`)
  - Environment Variable: `VITE_API_BASE_URL=https://creativeflow-ai-9gef.onrender.com/api`

## Security Notes

- `FAL_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_API_TOKEN` are read strictly on the backend ([`backend/src/config/env.ts`](backend/src/config/env.ts)), never exposed to the browser, and redacted from error responses and logs.
- All route bodies, parameters, and query inputs are validated with Zod (`backend/src/middleware/validate.ts`).
- Uploaded media is validated via file magic bytes (`PNG`, `JPEG`, `WebP`, `GIF`, `MP4`, `WebM`, `MOV`), capped at `15 MiB` (image) / `50 MiB` (video), and scoped to the active conversation.
- `/api/media/download` enforces conversation ownership, `https:` + allowlisted fal media hosts for fal assets, response size caps (`150 MiB`), and `X-Content-Type-Options: nosniff` + `Content-Disposition: attachment`.

## Known Limitations

- **Ephemeral In-Memory Session Store:** Conversations, uploaded attachments, and Cloudflare-generated image buffers live in memory (`InMemoryConversationStore`) for V1, so backend restarts clear active sessions.
- **fal Video Access Limitation (Version 2 / Coming Soon):** On the current GoStudio `FAL_KEY`, only the six image generation and image-editing endpoints listed above are authorized; video models return HTTP `403`, so live video generation/editing is disabled cleanly until Version 2.
- **Cloudflare Stateless Text-to-Image:** `@cf/black-forest-labs/flux-1-schnell` generates single-turn text-to-image outputs (`steps: 4`, max `2048` characters) under Cloudflare's `10,000` Neurons/day free allowance and does not inspect prior turn images or attachments.
- **Audio & 3D Artifacts:** Non-image/video fal artifacts fall back to external links in V1 rather than inline players.
