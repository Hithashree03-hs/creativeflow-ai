# CreativeFlow AI — AI Creative Agent

> A conversational AI creative studio built for the **GoStudio.ai Product Engineering Intern** assignment, powered by the official **fal Agent SDK** (`@fal-ai/client@1.11.0-alpha.4`) and **Cloudflare Workers AI** (`@cf/black-forest-labs/flux-1-schnell`).

## Live Links & Repository

- **GitHub Repository:** https://github.com/Hithashree03-hs/creativeflow-ai
- **Live Frontend (Vercel):** https://creativeflow-ai-ecru.vercel.app
- **Live Backend (Render):** https://creativeflow-ai-9gef.onrender.com
- **Backend Health Endpoint:** https://creativeflow-ai-9gef.onrender.com/api/health

## Project Overview

CreativeFlow AI pairs a dark-first conversational interface with an AI creative studio. Users describe visual ideas in natural language, follow live progress over Server-Sent Events (SSE), preview generated media inline, attach uploaded images/videos or previous outputs for follow-up editing, and download assets cleanly.

The backend preserves the official **fal Agent SDK** (`@fal-ai/client@1.11.0-alpha.4`) for agentic planning, clarifications/approvals, multimodal editing (`input_image`, `input_file`, `fal.input_artifact`), and video generation, while integrating **Cloudflare Workers AI** (`@cf/black-forest-labs/flux-1-schnell`) for live free-tier text-to-image generation. An explicit, visibly labeled **Demo Mode** (`mode: "demo"`) is also available for offline UI walkthroughs using locally bundled sample files; real provider errors never silently fall back to Demo Mode.

## Current Capability Status

| Area | Status | Notes |
|---|---|---|
| **Implemented Functionality** | Complete | Conversational React studio UI, Express + TypeScript API, SSE streaming & cancellation, Cloudflare Workers AI text-to-image, official fal Agent SDK client (`@fal-ai/client@1.11.0-alpha.4`), media upload (`POST /api/media/upload`), session-scoped downloads (`GET /api/media/download`), and isolated Demo Mode (`mode: "demo"`). |
| **Successfully Tested Functionality** | Verified | Backend TypeScript check, `19/19` backend unit/integration tests, backend build, frontend TypeScript check, `9/9` frontend UI tests, frontend Vite build, and Cloudflare Workers AI live image generation, preview, and download. |
| **Blocked by External Provider Access** | Blocked on fal account | Live **fal Agent SDK** video generation, live fal image-to-image / video editing, and live fal clarification/approval turns are implemented in code and tested with mocked SDK doubles, but live fal execution is currently blocked because the owner's fal account does not show the required `AGENT` permission preset and currently displays a credit restriction (fal Support has been contacted). |

## Main Features

- **Conversational Studio UI:** Dark-first responsive layout (desktop sidebar, mobile slide-over drawer, All/Image/Video studio categories, starter prompt cards, settings modal).
- **Cloudflare Workers AI Live Images:** Stateless text-to-image generation via `@cf/black-forest-labs/flux-1-schnell` with server-only credentials, single-attempt execution (zero automatic retries to conserve daily neurons), magic-byte validation, inline preview, and attachment download.
- **Official fal Agent SDK Integration:** Server-side `createFalClient().agent` (`conversations`, `responses.create/stream/retrieve/answer/cancel`, `artifacts.retrieve`) and `storage.upload`, with `response.status` and `response.fal.phase` tracking.
- **Media Upload & Edit Routing:** Upload PNG, JPEG, WebP, GIF images (up to 15 MiB) or MP4, WebM, MOV videos (up to 50 MiB) via `/api/media/upload`, or click **Edit / Animate** / **Edit Video** on a generated artifact. Uploaded or artifact-referenced edits route exclusively to the fal Agent SDK (`input_image`, `input_file`, `fal.input_artifact`) — Cloudflare text-to-image never masquerades as image-to-image editing.
- **Live SSE Streaming & Recovery:** Real-time `snapshot` and `done` SSE events with 15-second `: keepalive` heartbeats, in-flight cancellation (`POST /api/responses/:responseId/cancel`), stream reconnection (`GET /api/responses/:responseId/stream`), and page-refresh thread recovery via `sessionStorage` + `?sync=true`.
- **Interactive Clarifications & Approvals:** `ClarificationCard` renders single-select, multi-select, optional free-text questions (`kind: "clarification"`), and plan approvals (`kind: "approval"`).
- **Secure Media Downloads:** Session-verified `/api/media/download` endpoint with SSRF protections (HTTPS + allowlisted fal CDN hosts), expired URL refresh via `agent.artifacts.retrieve`, and `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff` headers.
- **Explicit Demo Mode:** User-initiated `mode: "demo"` workflow demonstrating clarification, plan approval/rejection, SSE progress, and local sample previews/downloads (`Demo Mode (Simulated)` / `Demo Sample` badges throughout).

## Architecture

See [`docs/architecture.md`](docs/architecture.md) for the technical architecture details and [`docs/product-writeup.md`](docs/product-writeup.md) for the one-page product write-up.

```text
gostudio-creative-agent/
├── frontend/                  # React 19 + Vite + Tailwind CSS v4 studio UI
│   ├── src/
│   │   ├── components/        # Sidebar, WelcomeScreen, MessageList, MediaResultCard, ClarificationCard, etc.
│   │   ├── hooks/             # useCreativeChat (SSE state, session sync, uploads, cancel, retry)
│   │   ├── pages/             # StudioPage
│   │   ├── services/          # api.ts (REST + fetch SSE stream parser + resolveMediaUrl)
│   │   ├── styles/            # index.css
│   │   ├── types/             # chat.ts
│   │   └── test/              # StudioPage.test.tsx (Vitest + React Testing Library)
│   └── vercel.json            # SPA fallback rewrite for Vercel
├── backend/                   # Express + TypeScript API server
│   ├── src/
│   │   ├── config/            # env.ts (Zod validation + secret normalization)
│   │   ├── middleware/        # validate.ts, errorHandler.ts
│   │   ├── routes/            # health.ts, conversations.ts, responses.ts, media.ts
│   │   ├── services/          # falAgent.ts, cloudflareImage.ts, demoAgent.ts, demoPromptMatcher.ts, sessionStore.ts
│   │   ├── types/             # agent.ts (normalized DTOs)
│   │   └── utils/             # sse.ts (SSE framing & keepalives)
│   ├── assets/                # Locally bundled Demo Mode sample JPG/MP4 files
│   └── test/                  # api.test.ts, cloudflare.test.ts, uploads-edit.test.ts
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
  - **Stateless Behavior:** `@cf/black-forest-labs/flux-1-schnell` is stateless text-to-image only. Follow-up prompts without attachments generate a new image; image-to-image editing with uploaded files or **Edit / Animate** always routes to the fal Agent SDK (or returns `400 CLOUDFLARE_UNSUPPORTED_EDIT` if `provider: "cloudflare"` is explicitly forced).

### Official fal Agent SDK Integration & Current Limitation

- **Version Pinning:** `@fal-ai/client` is strictly pinned to `1.11.0-alpha.4` in [`backend/package.json`](backend/package.json) because newer `1.11.0-alpha.6` and `1.11.0` releases do not expose `src/agent/`.
- **SDK Surface Used ([`backend/src/services/falAgent.ts`](backend/src/services/falAgent.ts)):**
  - `createFalClient({ credentials, retry: { maxRetries: 3 } })` (`client.agent` and `client.storage.upload`)
  - `agent.conversations.create`, `agent.conversations.retrieve`, `agent.conversations.list`
  - `agent.responses.create`, `agent.responses.stream`, `agent.responses.retrieve`, `agent.responses.answer`, `agent.responses.cancel`
  - `agent.artifacts.retrieve`
  - Multimodal inputs (`input_image`, `input_file`, `fal.input_artifact`, `input_text`)
- **Current fal Account Limitation:**
  - fal's Agent API requires both an API key created with the **`AGENT` permission preset** and available account credits/billing standing.
  - At submission time, the owner's fal dashboard does not display the `AGENT` permission preset and currently shows a credit restriction (fal Support has been contacted).
  - Accordingly, when `FAL_KEY` is unset, video generation and attachment-based editing return `503 FAL_KEY_MISSING`; when a restricted or non-`AGENT` key is configured, `mapSdkError` surfaces `403 FAL_AGENT_PERMISSION_REQUIRED` or `402/403 FAL_CREDITS_EXHAUSTED` honestly without falling back to Demo Mode or fabricating outputs.

## Prerequisites

- **Node.js:** `v22.0.0+` (verified locally on `v22.20.0`, deployed on Render `v26.14.0`)
- **npm:** `10.x`
- **Cloudflare Workers AI credentials** *(for live free-tier image generation)*: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` with Account Workers AI Read & Edit permissions
- **fal API key** *(optional locally if testing Cloudflare/Demo only; required with `AGENT` preset & account balance for live fal video/editing)*: `FAL_KEY`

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
| `FAL_KEY` | For live fal Agent/video | — | fal API key with `AGENT` permission preset (server-only) |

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

Verified automated results (isolated unit/integration suites mocking `AgentClient`, Cloudflare `fetch`, and frontend `fetch` so no paid credits or neurons are spent by tests):

- **Backend TypeScript (`tsc --noEmit`):** Passed (`0` errors)
- **Backend Tests (`tsx --test test/**/*.test.ts`):** `19/19` tests passed (`api.test.ts`, `cloudflare.test.ts`, `uploads-edit.test.ts`)
- **Backend Production Build (`tsc`):** Passed
- **Frontend TypeScript (`tsc -b --noEmit`):** Passed (`0` errors)
- **Frontend Tests (`vitest run`):** `9/9` tests passed (`StudioPage.test.tsx`)
- **Frontend Production Build (`tsc -b && vite build`):** Passed (`dist/` generated)

## Demonstration Walkthrough Instructions

To inspect the live deployed application at **https://creativeflow-ai-ecru.vercel.app**:

1. **Verify Backend Connection & Cloudflare Readiness:**
   - Open the studio and confirm the header status badge displays `Cloudflare · flux-1-schnell`.
   - Open **Settings → Verify Cloudflare** to verify read-only authentication (`GET /api/health/cloudflare`) without consuming neurons.
2. **Generate & Download a Live Image (Cloudflare Workers AI):**
   - Stay in **All Studio** or **Image Studio**, select a starter prompt (e.g., *Studio Product Photography*), and click **Send**.
   - Observe the live SSE status transitions (`Queued` → `Generating` → `Completed`), inspect the generated image (click expand for lightbox), and click **Download** to verify attachment download.
3. **Inspect Honest Error Handling for Blocked Video / Editing:**
   - Switch to **Video Studio** (or attach an uploaded image / click **Edit / Animate** on a generated image) and submit a prompt.
   - Observe that the request routes to the fal Agent SDK path and surfaces the exact backend status error (`FAL_KEY_MISSING`, `FAL_AGENT_PERMISSION_REQUIRED`, or `FAL_CREDITS_EXHAUSTED`) rather than pretending to edit or silently falling back to demo data.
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
- **fal Agent Access Prerequisite:** Live video generation and uploaded/artifact media editing require a funded fal account with an `AGENT`-preset `FAL_KEY`, which is currently pending fal Support resolution on the owner's account.
- **Cloudflare Stateless Text-to-Image:** `@cf/black-forest-labs/flux-1-schnell` generates single-turn text-to-image outputs (`steps: 4`, max `2048` characters) under Cloudflare's `10,000` Neurons/day free allowance and does not inspect prior turn images or attachments.
- **Audio & 3D Artifacts:** Non-image/video fal artifacts fall back to external links in V1 rather than inline players.
