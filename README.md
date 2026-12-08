# CreativeFlow AI — AI Creative Agent

> A conversational AI creative studio built for the **GoStudio.ai Product Engineering Intern** assignment, powered by the official **fal Agent SDK** (`@fal-ai/client`).

## Project Overview

CreativeFlow AI pairs a dark-first ChatGPT-style conversation interface with an AI creative studio. Users describe visual ideas in natural language, answer clarifying questions or approve steps when requested by the agent, follow live generation progress over Server-Sent Events (SSE), inspect generated images and videos directly inline, refine previous outputs across multi-turn follow-ups, and download assets cleanly.

All creative reasoning, model selection, and media generation are orchestrated strictly by the **official fal Agent SDK** (`@fal-ai/client@1.11.0-alpha.4`) on the Express backend. There are no hardcoded results, simulated generators, or direct raw model fallbacks.

## Problem Being Solved

Creative generation workflows usually force users to choose between general chat assistants without native multi-step media orchestration or complex playground interfaces where every prompt requires manual endpoint selection, parameter tuning, and re-uploading outputs to iterate. CreativeFlow AI keeps everything inside one continuous conversational loop while hiding API credentials safely on the server.

## Key Features (Version 1)

- **Conversational Studio UI:** Dark-first responsive layout (desktop sidebar, mobile slide-over drawer, welcome screen with Image/Video Studio starter prompts, settings modal).
- **Official fal Agent SDK Integration:** Uses `agent.conversations`, `agent.responses.create/stream/retrieve/answer/cancel`, and `agent.artifacts.retrieve` (plus read-only `agent.conversations.list` for zero-cost `GET /api/health/agent` authentication checks).
- **Image & Video Generation:** Aspect-ratio-aware image gallery with full-resolution lightbox preview and native HTML5 `<video controls>` players.
- **Live Streaming Progress:** Real-time SSE snapshot delivery with periodic keepalives, SDK operation status pills, and visible tool/reasoning activity indicators.
- **Interactive Clarifications & Approvals:** Renders single-select, multi-select, and optional free-text clarification questions (`kind: "clarification"`) as well as plan approval prompts (`kind: "approval"`).
- **Multi-Turn Continuity & Follow-Up Edits:** Reuses `falConversationId` across turns for natural edits (*"Make the background darker"*, *"Animate this scene into a short video"*).
- **Secure Media Downloads:** Session-verified `/api/media/download` endpoint with SSRF protections, expired URL refresh, and `Content-Disposition: attachment` headers.
- **Resilient UX:** Clear empty, loading, refresh recovery (`sessionStorage` active thread sync), cancellation, reconnect, and error/retry states (including distinct surfacing of `401`, `403` AGENT preset, and credit/balance errors).

## Screenshots

Add screenshots of your local run before submission under `docs/screenshots/` and embed them here:

```markdown
![CreativeFlow AI Welcome Screen](docs/screenshots/welcome-studio.png)
![CreativeFlow AI Conversation & Media Output](docs/screenshots/generation-thread.png)
```

To capture screenshots locally:
1. Configure `FAL_KEY` in `backend/.env` and start both servers.
2. Open the frontend URL in your browser (default `http://127.0.0.1:5174`).
3. Capture the Welcome Studio state and an active Image/Video generation conversation thread, saving PNGs to `docs/screenshots/`.

## Technology Stack

- **Frontend:** React 19, TypeScript, Vite 6, Tailwind CSS v4, Lucide React
- **Backend:** Node.js, Express 4, TypeScript, Zod, `@fal-ai/client@1.11.0-alpha.4`
- **Testing:** Node `node:test` + `tsx` (backend), Vitest + React Testing Library + jsdom (frontend)

## Architecture

See [`docs/architecture.md`](docs/architecture.md) for the full technical design and [`docs/product-writeup.md`](docs/product-writeup.md) for the one-page product write-up.

```text
gostudio-creative-agent/
├── frontend/                  # React + Vite + Tailwind studio UI
│   ├── src/
│   │   ├── components/        # Sidebar, WelcomeScreen, MessageList, MediaResultCard, ClarificationCard, etc.
│   │   ├── hooks/             # useCreativeChat (SSE state, continuity, retry, cancel)
│   │   ├── pages/             # StudioPage
│   │   ├── services/          # api.ts (REST + fetch SSE parser)
│   │   ├── styles/            # index.css
│   │   ├── types/             # chat.ts
│   │   └── test/              # Isolated React Testing Library specs
│   └── vercel.json            # SPA routing config for Vercel
├── backend/                   # Express + TypeScript + fal Agent SDK server
│   ├── src/
│   │   ├── config/            # env.ts (Zod env validation)
│   │   ├── middleware/        # validate.ts, errorHandler.ts
│   │   ├── routes/            # health.ts, conversations.ts, responses.ts, media.ts
│   │   ├── services/          # falAgent.ts (SDK wrapper), sessionStore.ts (ConversationStore)
│   │   ├── types/             # agent.ts (normalized DTOs)
│   │   └── utils/             # sse.ts (SSE framing & keepalives)
│   └── test/                  # API & security tests (mocked AgentClient)
├── docs/
│   ├── architecture.md
│   └── product-writeup.md     # One-page GoStudio assignment product write-up
├── render.yaml                # Render Web Service blueprint for backend
└── README.md
```

## Frontend / Backend Data Flow

1. User submits a prompt from `PromptComposer` -> `POST /api/conversations/:id/messages`.
2. Backend validates input via Zod, ensures a `falConversationId` via `agent.conversations.create()`, submits `agent.responses.create()`, and opens an SSE stream (`text/event-stream`).
3. Backend relays complete normalized snapshots from `agent.responses.stream()` (`event: snapshot`) with 15-second `: keepalive` heartbeats, updating `InMemoryConversationStore`.
4. If the agent enters `fal.phase === "waiting_for_input"`, the UI renders `ClarificationCard`; user selections `POST` to `/api/responses/:responseId/answer`, calling `agent.responses.answer()` and streaming the resumed run.
5. Clicking **Download** hits `/api/media/download?conversationId=...&artifactId=...&fileIndex=...`, which verifies artifact ownership in the active session and streams the asset cleanly.

## fal Agent SDK Integration

- **Pinned Package:** `@fal-ai/client` is strictly pinned to `1.11.0-alpha.4` in `backend/package.json` because newer `1.11.0-alpha.6` and `1.11.0` releases do not include `src/agent/`.
- **Core Methods Used:**
  - `createFalClient({ credentials, retry: { maxRetries: 3 } }).agent`
  - `agent.conversations.create`, `agent.conversations.retrieve`
  - `agent.responses.create`, `agent.responses.stream`, `agent.responses.retrieve`, `agent.responses.answer`, `agent.responses.cancel`
  - `agent.artifacts.retrieve`
- **Status & Phase Handling:** Tracks both `response.status` (`queued`, `in_progress`, `completed`, `incomplete`, `failed`, `cancelled`) and `response.fal.phase` (`waiting_for_input`, `cancelling`, `finished`).

## Prerequisites

- **Node.js:** `v22.20.0+` (official Agent SDK quickstart recommends `22.22+`; verified on `v22.20.0`)
- **npm:** `10.x`
- **fal API Key:** Created on fal.ai with the **`AGENT`** permission preset (for live generation).

## Installation Instructions

1. **Install backend dependencies & configure env:**
   ```bash
   cd backend
   npm install
   cp .env.example .env
   ```
   Edit `backend/.env` and set `FAL_KEY=<your_fal_agent_api_key>`.

2. **Install frontend dependencies:**
   ```bash
   cd ../frontend
   npm install
   ```

## Environment Variables Setup

### Backend (`backend/.env` — never commit)

| Variable | Required | Default | Description |
|---|---|---|---|
| `FAL_KEY` | Yes (for live generation) | — | fal API key with the `AGENT` permission preset |
| `PORT` | No | `3001` | Express HTTP port |
| `FRONTEND_ORIGIN` | No | `http://127.0.0.1:5174,http://localhost:5174,http://127.0.0.1:5173,http://localhost:5173` | Comma-separated allowed CORS origins |
| `REQUEST_TIMEOUT_MS` | No | `300000` | HTTP/SSE request timeout in milliseconds |

### Frontend (`frontend/.env`, optional)

| Variable | Required | Default | Description |
|---|---|---|---|
| `VITE_API_BASE_URL` | No | `/api` | Production backend API base URL (e.g., `https://your-backend.onrender.com/api`) |

*(Note: Vite defaults to `http://127.0.0.1:5174` locally so Windows machines where TCP port `5173` is system-excluded can start without `EACCES` errors.)*

## Development Commands

Run backend and frontend in separate terminals:

```bash
# Terminal 1 — Backend (http://localhost:3001)
cd backend
npm run dev

# Terminal 2 — Frontend (http://127.0.0.1:5174)
cd frontend
npm run dev
```

## Build & Test Commands

```bash
# Backend typecheck, tests (isolated mocked AgentClient), and build
cd backend
npm run typecheck
npm test
npm run build

# Frontend typecheck, UI tests (isolated mocked fetch), and production build
cd frontend
npm run typecheck
npm test
npm run build
```

*(Automated test suites mock `AgentClient` and `fetch` locally and do not make live fal API calls or consume credits. To test real generation, set `FAL_KEY` in `backend/.env` and submit a prompt in the browser.)*

## Deployment Instructions

### Backend on Render
1. Connect the repository to Render (or use [`render.yaml`](render.yaml) as a Blueprint) with `rootDir: backend`.
2. Build command: `npm ci && npm run build`; Start command: `npm start`.
3. Health check path: `/api/health`.
4. Set environment variables on Render:
   - `NODE_ENV=production`
   - `FAL_KEY=<your AGENT-preset fal key>`
   - `FRONTEND_ORIGIN=https://<your-vercel-domain>.vercel.app`
   - `REQUEST_TIMEOUT_MS=300000`

### Frontend on Vercel
1. Import the repository in Vercel with Root Directory set to `frontend`.
2. Framework preset: **Vite** (`npm run build`, output directory `dist`). [`frontend/vercel.json`](frontend/vercel.json) provides SPA fallback routing.
3. Set `VITE_API_BASE_URL=https://<your-render-service>.onrender.com/api` in Vercel Environment Variables.

## Security Notes

- `FAL_KEY` stays strictly in backend environment variables and is never bundled into frontend code or logged.
- Incoming bodies and query parameters are validated with Zod (`backend/src/middleware/validate.ts`).
- `/api/media/download` rejects arbitrary URLs, restricts downloads to artifacts belonging to the active session conversation, enforces `https:` and allowed fal CDN hosts, caps download size (`150 MiB`), and sets `X-Content-Type-Options: nosniff` + `Content-Disposition: attachment`.

## Known Limitations

- Conversations are stored in memory (`InMemoryConversationStore`) for Version 1, so restarting the backend clears active sessions.
- **Live `AGENT` Permission Prerequisite:** The fal Agent SDK endpoint (`https://fal.ai/api/agent-v2/sdk`) requires an API key with **`AGENT` preset permissions**. Standard `API`-preset keys return `HTTP 403: This API key requires the AGENT preset permissions`. Use `GET /api/health/agent` (or Settings → **Verify Auth**) to verify key permissions without spending credits.
- Audio and 3D artifacts fall back to an external asset link rather than dedicated inline players in V1.

## Version 2 Roadmap

- Persistent user accounts & authentication
- Cloud-backed conversation history (PostgreSQL / Redis via `ConversationStore`)
- Image and video file uploads + reference URL attachments
- Explicit model selection & side-by-side comparison
- Saved creative skills and presets
- Inline audio and 3D artifact viewers
- Per-conversation cost tracking (`conversations.generationSummary` & `usage.cost`)
- Usage limits and billing controls
