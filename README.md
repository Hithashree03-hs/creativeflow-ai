# CreativeFlow AI — AI Creative Agent

> A conversational AI creative studio built for the **GoStudio.ai Product Engineering Intern** assignment, powered by the official **fal Agent SDK** (`@fal-ai/client@1.11.0-alpha.4`), **Cloudflare Workers AI** (`@cf/black-forest-labs/flux-1-schnell`), evaluator-only authentication, and **Neon PostgreSQL** persistence.

## Live Links & Repository

- **GitHub Repository:** https://github.com/Hithashree03-hs/creativeflow-ai
- **Frontend URL (Vercel):** https://creativeflow-ai-ecru.vercel.app
- **Backend URL (Render):** https://creativeflow-ai-9gef.onrender.com
- **Backend Liveness Endpoint:** https://creativeflow-ai-9gef.onrender.com/api/health

> **Deployment note:** As of Phase K6.5 Zod security remediation, the authentication, PostgreSQL persistence, database hardening, Phase H–K5 security/crash-recovery fixes, K6.1 local crash reconciliation and monotonic state protections (verified on Neon staging in K6.2), K6.5 `zod@4.6.7` migration with bounded array validation (`GHSA-mrhx-c7xc-m3w5` resolved, `0` `npm audit` vulnerabilities), and CSP/security-header updates exist in this local branch and have passed offline verification and K6.3 read-only audit. Production deployment — committing, pushing, applying production Neon migrations, verifying Render/Vercel dashboard credentials and environment variables, and redeploying — is still pending before the live URLs reflect the current codebase.

## Project Overview

CreativeFlow AI pairs a dark-first conversational studio UI with an authenticated, quota-protected Express backend. Signed-in evaluators describe visual ideas in natural language, follow live progress over Server-Sent Events (SSE), preview generated media inline, attach uploaded images or prior outputs for follow-up editing, and download assets through signed, ownership-verified endpoints.

Key capabilities in the current codebase:
- **Evaluator-Only Authentication & Session Persistence:** Pre-configured accounts via `EVALUATOR_ACCOUNTS_JSON` (no public signup), bcrypt password hashing with cost-matched cached dummy hashes for unknown usernames, advisory-locked account synchronization (`creativeflow:evaluator_sync:v1`) with bcrypt work executed outside the DB transaction and safe username-rename/conflict handling (`409 EVALUATOR_ID_CONFLICT`), CSPRNG session tokens stored strictly as SHA-256 hashes in PostgreSQL, instant revocation on logout/disablement/removal/password rotation, Origin/Referer CSRF validation on cookie-authenticated logout (`403 CSRF_ORIGIN_MISMATCH`), full frontend state reset with `sessionEpochRef` stale-response isolation, and strict per-user ownership isolation across conversations, messages, runs, uploads, artifacts, and generated assets.
- **Neon PostgreSQL Persistence & Hardened Migrations:** Production-required PostgreSQL store (`users`, `sessions`, `conversations`, `messages`, `runs`, `media_uploads`, `artifacts`, `generated_assets`, `usage_ledger`, `schema_migrations`), shared fail-closed `sslmode=verify-full` TLS enforcement (`db/sslConfig.ts` reused across `env.ts` and `pool.ts`), transaction-local `SET LOCAL statement_timeout` protection for Neon pooled connections (including atomic transactional `delete()`), advisory-locked atomic migrations (`001_initial_schema.sql`, `002_audit_hardening.sql`), and secret-redacted error logging.
- **Official fal Agent SDK & Six Authorized Image Endpoints (`@fal-ai/client@1.11.0-alpha.4`):** Strictly scoped to **four text-to-image models** (economical default `fal-ai/flux/schnell`, never `google/nano-banana-3`) and **two image-editing models** (`google/nano-banana-2.1/edit` default and `openai/gpt-image-2/edit`), with upfront pricing disclosures, runtime allowlist enforcement, durable direct-edit approval claim transitions (`pending` → `submitting` → `submitted` / `completed` / `failed` / `cancelled` / `submission_uncertain` inside `runs.pending_edit_json` via `SELECT ... FOR UPDATE`), SQL/in-memory monotonic state guards (blocking stale downgrades, cross-terminal overwrites, and terminal reopens while preserving `falRequestId` across omitted/empty/whitespace updates), bounded/TTL direct-edit memory cleanup (preserving active/`waiting_for_input` runs), single-attempt queue submission with no automatic resubmission after ambiguous outcomes, local `?sync=true` crash reconciliation for synthetic `fal_edit_resp_*` runs even when `FAL_KEY` is absent (remote sync remains gated behind `FAL_KEY`), and strict URL validation (`utils/mediaUrl.ts`) across artifacts, cached/provider-returned storage URLs, and frontend fallback links.
- **Cloudflare Workers AI (`@cf/black-forest-labs/flux-1-schnell`):** Free-tier live text-to-image fallback/option (`Auto` default when configured) with single-attempt execution (zero automatic retries) and `BYTEA` asset persistence across server restarts.
- **Rate Limits & Atomic Usage Quotas:** Per-IP/per-user in-memory rate limiting (single-instance deployment scope; valid HMAC-signed media URLs are keyed by verified `user:<id>` without DB hits), cross-instance active-run concurrency protection (`MAX_CONCURRENT_LIVE_RUNS_PER_USER`, excluding `waiting_for_input` turns and counting active `usage_ledger` `'reserved'` rows under `quota:` advisory lock on answer/approval), atomic daily live-generation reservations (`DAILY_LIVE_GENERATION_LIMIT`, UTC day boundary, Demo Mode exempt), streaming-enforced upload storage quotas (`MAX_USER_UPLOAD_STORAGE_BYTES`), strict MP4 ISO BMFF brand validation, RFC 9110 HTTP `Range` support, and sandboxed SVG CSP (`default-src 'none'; sandbox`, zero `'unsafe-inline'`) on inline Demo SVGs and upstream SVG downloads.
- **Video Studio (`Version 2 · Coming Soon`):** Live video generation and editing remain disabled cleanly (`403 FAL_VIDEO_NOT_AUTHORIZED`) because video models return HTTP `403` on the current GoStudio `FAL_KEY`. Sample video previews remain available inside explicit Demo Mode.
- **Explicit Demo Mode (`mode: "demo"`):** Visibly labeled interactive walkthrough (`Demo Mode (Simulated)` / `Demo Sample`) using locally bundled sample assets without calling fal.ai or Cloudflare AI; real provider errors never silently fall back to Demo Mode.

## Current Capability Status

| Area | Status | Notes |
|---|---|---|
| **Implemented Functionality** | Complete locally | React 19 studio UI with `LoginScreen`, safe fallback URL guards, and full logout/user-switch state reset, evaluator auth, advisory-locked sync, & scheduled PostgreSQL expired-session cleanup (`startSessionCleanupScheduler`), cookie logout CSRF check, Neon PostgreSQL persistence & migrations (`001`, `002`), shared fail-closed SSL validation (`db/sslConfig.ts`), transactional delete/timeouts/locking/redaction, signed media URLs (`300s` default matching `render.yaml`) & `/api/media/refresh`, RFC 9110 `Range` support, sandboxed Demo SVG CSP, rate limits (including per-user keying on authenticated `/api/media/upload` and `/refresh`) & atomic quotas, durable direct-edit approval claims with monotonic state & `falRequestId` preservation (K6.1), local `fal_edit_resp_*` crash reconciliation without `FAL_KEY` (K6.1), SSRF-hardened downloads and provider-returned URL validation (`utils/mediaUrl.ts`), strict Helmet/CORS/CSP headers, 6 authorized fal image models, Cloudflare Workers AI text-to-image fallback, Video V2 gating, and isolated Demo Mode. |
| **Verified Tests & Staging** | Passing | Backend typecheck/build and `68/68` offline backend tests pass (including K6.5 Zod 4 security regression tests); frontend typecheck, `27/27` frontend tests, and production Vite build pass. Both Phase I and Phase K6.2 real Neon **staging** verification (`creativeflow-staging`, `neondb`, PostgreSQL `18.7`, `verify-full` TLS, mocked AI providers, `0` leftovers) passed — K6.2 verified K6.1's fixes to the two defects found in K6 (`49/49` checks). K6.3 read-only audit returned `READY FOR CODE FREEZE WITH WARNINGS`, and K6.5 remediated backend `zod` (`0` vulnerabilities in both backend and frontend `npm audit`). Live fal.ai/Cloudflare inference and production DB access were **not** executed during automated tests. |
| **Live Production Deployment** | Pending | Updated commits, production Neon migrations (`001`, `002`), Render/Vercel environment variables and evaluator credential verification, redeploys, and live browser smoke checks are still pending. |
| **Video Studio (`Version 2 · Coming Soon`)** | Disabled in Live Mode | Video endpoints are unauthorized (`403`) on the current `FAL_KEY`. Live video prompts/uploads fail cleanly with `403 FAL_VIDEO_NOT_AUTHORIZED` without invoking video endpoints or substituting Cloudflare. |

## Architecture Overview

See [`docs/architecture.md`](docs/architecture.md) for full details covering auth/session lifecycle, PostgreSQL stores and ownership isolation, generation/editing flows, media signing/downloads, rate limits/quotas, and migrations/transactions.

```text
gostudio-creative-agent/
├── frontend/                     # React 19 + TypeScript + Vite 6 + Tailwind CSS v4
│   ├── src/
│   │   ├── components/           # LoginScreen, Sidebar, WelcomeScreen, MessageList, MediaResultCard, ClarificationCard, PromptComposer, SettingsModal
│   │   ├── config/               # falModels.ts (model catalog & pricing disclosures)
│   │   ├── hooks/                # useCreativeChat (auth, SSE state, uploads, cancel, retry, sync)
│   │   ├── pages/                # StudioPage
│   │   ├── services/             # api.ts (Bearer auth, REST, SSE parser, URL signing/refresh helpers)
│   │   ├── styles/               # index.css
│   │   ├── types/                # chat.ts
│   │   └── test/                 # StudioPage.test.tsx (27 Vitest + RTL tests)
│   └── vercel.json               # SPA rewrite + strict CSP & security headers
├── backend/                      # Node.js >=22 + Express 4 + TypeScript + Zod + pg
│   ├── migrations/
│   │   ├── 001_initial_schema.sql
│   │   └── 002_audit_hardening.sql
│   ├── src/
│   │   ├── config/               # env.ts (Zod validation, secret normalization), falModels.ts (6-model allowlist)
│   │   ├── db/                   # sslConfig.ts (shared fail-closed SSL), pool.ts (SET LOCAL helpers), migrate.ts (advisory-locked runner)
│   │   ├── middleware/           # auth.ts, rateLimit.ts, security.ts, validate.ts, errorHandler.ts
│   │   ├── routes/               # auth.ts, health.ts, conversations.ts, responses.ts, media.ts
│   │   ├── scripts/              # hashPassword.ts (bcrypt helper)
│   │   ├── services/             # authService.ts, postgresStore.ts, sessionStore.ts, liveRunGuard.ts, falAgent.ts, cloudflareImage.ts, demoAgent.ts, demoPromptMatcher.ts
│   │   ├── types/                # agent.ts
│   │   └── utils/                # mediaSigning.ts, mediaUrl.ts, redact.ts, sse.ts
│   ├── assets/                   # Locally bundled Demo Mode sample JPG/MP4/SVG assets
│   └── test/                     # api.test.ts, cloudflare.test.ts, fal-models.test.ts, security-persistence.test.ts, uploads-edit.test.ts
├── docs/
│   ├── architecture.md
│   └── product-writeup.md
├── render.yaml                   # Render Web Service blueprint (rootDir: backend)
└── README.md
```

## Technology Stack

- **Frontend:** React 19, TypeScript 5.7, Vite 6, Tailwind CSS v4, Lucide React
- **Backend:** Node.js (`>=22.0.0`), Express 4, TypeScript 5.7, Zod, `pg` (`^8.23.1`), `bcryptjs` (`^3.0.3`), `express-rate-limit` (`^8.7.6`), `helmet` (`^9.0.0`), `cors`, `dotenv`, `@fal-ai/client@1.11.0-alpha.4`
- **Database:** Neon PostgreSQL (optional in local dev/test; required in production)
- **Testing:** Node `node:test` + `tsx` (backend), Vitest + React Testing Library + jsdom (frontend)

## Authorized fal Image Models

Defined in [`backend/src/config/falModels.ts`](backend/src/config/falModels.ts) and enforced on both client selection and runtime SDK calls:

| Capability | Endpoint | Default | Disclosed Pricing Summary |
|---|---|---|---|
| Text-to-image | `fal-ai/flux/schnell` | **Default** | `$0.003 / megapixel` (economical default) |
| Text-to-image | `fal-ai/flux/dev` | Optional | `$0.025 / megapixel` (~8.3x `schnell`) |
| Text-to-image | `google/nano-banana-2.1` | Optional | Token-billed (`$1.764/1M` in, `$8.823/1M` text out, `$35.294/1M` img out) |
| Text-to-image | `openai/gpt-image-2` | Optional | Token-billed (`$5.00/1M` text in, `$8.00/1M` img in, `$10.00/1M` text out, `$30.00/1M` img out; `high` quality default) |
| Image editing | `google/nano-banana-2.1/edit` | **Default** | Token-billed (`$1.764/1M` in, `$8.823/1M` text out, `$35.294/1M` img out; `1K` default) |
| Image editing | `openai/gpt-image-2/edit` | Optional | Token-billed (`$5.00/1M` text in, `$8.00/1M` img in, `$10.00/1M` text out, `$30.00/1M` img out; `high` quality default) |

- Text-to-image requests via `agent.responses.create` always pin `preferredModels["text-to-image"]` (defaulting to `fal-ai/flux/schnell`, never `google/nano-banana-3`), paired with a runtime guard canceling unauthorized operations (`403 FAL_MODEL_NOT_AUTHORIZED`).
- Uploaded and generated image edits execute through a single-attempt queue `POST` (`createSingleAttemptFalSubscribe`, zero automatic submission retries on `429`/`502`/`503`/`504` or transport errors) paired with official SDK read-only `queue.subscribeToStatus` / `queue.result` polling and `client.storage.upload`, strictly against the two authorized `/edit` endpoints (`google/nano-banana-2.1/edit` or `openai/gpt-image-2/edit`), preserving SSE progress, atomic single-execution approvals, cancellation, restart recovery (`runs.pending_edit_json`), and signed artifact downloads.
- `@fal-ai/client` is strictly pinned to `1.11.0-alpha.4` because newer `1.11.0-alpha.6` and `1.11.0` releases do not export `src/agent/`.

## Local Development

### Prerequisites
- **Node.js:** `>=22.0.0`
- **npm:** `10.x`
- **PostgreSQL (optional locally, required in production):** e.g., a dedicated Neon development/staging database; if `DATABASE_URL` is omitted locally, the backend uses volatile in-memory storage.
- **Provider credentials (optional for Demo Mode):** `FAL_KEY` (AGENT permission preset) and/or `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`.

### Setup

1. **Install dependencies and configure backend environment:**
   ```bash
   cd backend
   npm install
   cp .env.example .env
   ```
   Generate a bcrypt hash for each evaluator account (never commit plaintext passwords or `.env` files):
   ```bash
   npm run hash-password
   ```
   Populate `backend/.env` with your local `AUTH_SECRET`, `EVALUATOR_ACCOUNTS_JSON`, optional `DATABASE_URL` (`?sslmode=verify-full`), and optional provider credentials.

2. **Install frontend dependencies:**
   ```bash
   cd ../frontend
   npm install
   ```

3. **Run PostgreSQL migrations (when `DATABASE_URL` is configured):**
   ```bash
   cd ../backend
   npm run migrate
   ```
   *(For compiled builds or isolated env files on Node.js 22+: `node --env-file=.env.staging.local dist/db/migrate.js` or `npm run migrate:prod`.)*

4. **Start backend and frontend in separate terminals:**
   ```bash
   # Terminal 1 — Backend (http://localhost:3001)
   cd backend
   npm run dev

   # Terminal 2 — Frontend (http://127.0.0.1:5174, proxies /api -> http://127.0.0.1:3001)
   cd frontend
   npm run dev
   ```

> **Isolated env files note:** `backend/src/config/env.ts` explicitly calls non-overriding `dotenv.config({ path: backend/.env })`. To run strictly against an alternate file such as `backend/.env.staging.local`, define all keys (including blank `FAL_KEY=`, `CLOUDFLARE_ACCOUNT_ID=`, `CLOUDFLARE_API_TOKEN=`) in that file and start with `node --env-file=.env.staging.local dist/index.js`.

## Environment Variables (Safe Placeholders Only)

### Backend (`backend/.env` / Render Environment)

| Variable | Required | Default | Description |
|---|---|---|---|
| `NODE_ENV` | Production | `development` | `development`, `test`, or `production` |
| `PORT` | No | `3001` | Express HTTP port |
| `TRUST_PROXY` | Production | `false` (`1` in prod) | Bounded proxy hop count (`false`, `0`, `1`, or `2`; never `true`) |
| `FRONTEND_ORIGIN` | Production | localhost dev origins | Comma-separated exact origins (HTTPS non-loopback required in production; no wildcards) |
| `DATABASE_URL` | Production | — | PostgreSQL URL, e.g. `postgresql://<user>:<password>@<neon-host>/<database>?sslmode=verify-full` |
| `DATABASE_SSL` | No | `auto` (`require` in Render) | `auto`, `require`, or `disable` (`require` upgrades `sslmode=require` to `verify-full` and rejects insecure overrides) |
| `AUTO_MIGRATE` | No | `false` | Runs migrations on startup only when set to `true` (keep `false` in production; run migrations explicitly) |
| `AUTH_SECRET` | Production | Ephemeral in dev/test | Server-side HMAC secret for signed media URLs (`>=32` random chars required in production) |
| `EVALUATOR_ACCOUNTS_JSON` | For login | `[]` | JSON array of evaluator accounts (`id`, `username`, `displayName`, `passwordHash`, `role`, `dailyLiveLimit`, `isActive`) |
| `SESSION_TTL_HOURS` | No | `12` | Session token lifetime in hours (`1`–`168`) |
| `MEDIA_URL_TTL_SECONDS` | No | `300` | Signed media URL lifetime in seconds (`60`–`3600`, default 5 min; stateless URLs remain valid until expiry) |
| `BCRYPT_ROUNDS` | No | `12` | Bcrypt cost factor (`8`–`14`; `>=10` required in production) |
| `RATE_LIMIT_LOGIN_MAX` | No | `10` | Per-IP+username login limit (15 min window) |
| `RATE_LIMIT_LOGIN_IP_MAX` | No | `20` | Per-IP login limit (15 min window) |
| `RATE_LIMIT_AUTH_IP_MAX` | No | `60` | Per-IP `/api/auth` limit (1 min window) |
| `RATE_LIMIT_HEALTH_MAX` | No | `120` | Per-IP `/api/health` limit (1 min window) |
| `RATE_LIMIT_MEDIA_MAX` | No | `240` | Per-user/IP `/api/media` & `/api/demo` limit (1 min window) |
| `RATE_LIMIT_API_MAX` | No | `120` | Per-user/IP API limit (1 min window) |
| `RATE_LIMIT_GENERATION_MAX` | No | `12` | Per-user generation/answer limit (10 min window) |
| `RATE_LIMIT_UPLOAD_MAX` | No | `20` | Per-user upload limit (10 min window) |
| `MAX_CONCURRENT_LIVE_RUNS_PER_USER` | No | `1` | Max simultaneous non-paused live runs per user |
| `DAILY_LIVE_GENERATION_LIMIT` | No | `15` | Default daily UTC live generation quota per evaluator (Demo Mode exempt) |
| `MAX_USER_UPLOAD_STORAGE_BYTES` | No | `157286400` | Per-user upload storage cap in bytes (`150 MiB`) |
| `MAX_VIDEO_UPLOAD_BYTES` | No | `5242880` | Max video upload size in bytes (`5 MiB`, `0` disables video uploads while Video Studio V2 is coming soon) |
| `MAX_CONCURRENT_VIDEO_UPLOADS` | No | `2` | Max simultaneous video uploads allowed in-process (`1`–`10`) |
| `FAL_KEY` | For live fal turns | — | Server-only fal API key (`AGENT` preset) |
| `CLOUDFLARE_ACCOUNT_ID` | For Cloudflare images | — | Server-only Cloudflare Account ID |
| `CLOUDFLARE_API_TOKEN` | For Cloudflare images | — | Server-only Cloudflare API token (Workers AI Read/Edit) |
| `CLOUDFLARE_REQUEST_TIMEOUT_MS` | No | `60000` | Cloudflare request timeout in ms (`1000`–`300000`) |
| `REQUEST_TIMEOUT_MS` | No | `300000` | Extended HTTP/SSE request timeout in ms |

Example `EVALUATOR_ACCOUNTS_JSON` placeholder:
```json
[{"username":"evaluator1","displayName":"Evaluator 1","passwordHash":"$2b$12$<bcrypt-hash>","role":"evaluator","dailyLiveLimit":15,"isActive":true}]
```

### Frontend (`frontend/.env` / Vercel Environment)

| Variable | Required | Default | Description |
|---|---|---|---|
| `VITE_API_BASE_URL` | Production | `/api` | Backend API base URL (e.g. `https://creativeflow-ai-9gef.onrender.com/api`). Never place secrets in `VITE_*` variables. |

## Database Migrations

Migrations reside in `backend/migrations/` and are tracked in `schema_migrations`:
- `001_initial_schema.sql` — creates `schema_migrations`, `users`, `sessions`, `conversations`, `messages`, `runs`, `media_uploads`, `artifacts`, `generated_assets`, `usage_ledger`, constraints, and indexes.
- `002_audit_hardening.sql` — adds `usage_ledger.status` (`reserved`, `committed`, `released`), `usage_ledger_status_check`, `idx_usage_ledger_user_status_created`, and `runs.pending_edit_json`.

`backend/src/db/migrate.ts` acquires a transaction-scoped advisory lock (`pg_advisory_xact_lock(hashtextextended('creativeflow:schema_migrations:v1', 0))`) inside a single outer transaction with `SET LOCAL lock_timeout = 30000` and `SET LOCAL statement_timeout = 120000`, sorts SQL files deterministically, preserves idempotency, and logs only redacted error details with SQLSTATE codes and active migration filename.

## Build & Automated Test Results

Commands:
```bash
# Backend
cd backend
npm run typecheck
npm run build
npm test

# Frontend
cd ../frontend
npm run typecheck
npm test
npm run build
```

Verified automated results (isolated offline suites with mocked AI providers — zero credits or neurons spent):
- **Backend TypeScript (`tsc --noEmit`):** PASS (`0` errors)
- **Backend Build (`tsc`):** PASS (`0` errors)
- **Backend Tests (`tsx --test test/**/*.test.ts`):** `68/68` passed (`api.test.ts`, `cloudflare.test.ts`, `fal-models.test.ts`, `security-persistence.test.ts`, `uploads-edit.test.ts`)
- **Frontend TypeScript (`tsc -b --noEmit`):** PASS (`0` errors)
- **Frontend Tests (`vitest run`):** `27/27` passed (`StudioPage.test.tsx`)
- **Frontend Production Build (`tsc -b && vite build`):** PASS (`dist/` generated)

### Real Neon Staging Verification (Phase I & Phase K6.2 — Staging Only)

Executed against the separate `creativeflow-staging` Neon PostgreSQL project (`neondb`, PostgreSQL `18.7`) using `backend/.env.staging.local`, `AUTO_MIGRATE=false`, blank AI provider keys, and mocked AI responses (zero production DB or AI inference access):
- **Phase I — TLS, Auth Sync, Delete & Reservations:** Pooled Neon connection upgraded to `sslmode=verify-full` with `{ rejectUnauthorized: true }`, `0` SSL warnings, and `schema_migrations` unchanged (`001_initial_schema.sql`, `002_audit_hardening.sql`); passed `PostgresAuthStore.syncEvaluatorAccounts` (bcrypt outside transactions, advisory lock `creativeflow:evaluator_sync:v1`, username rename preserving `id`/session, password-change and disablement revocation, `409 EVALUATOR_ID_CONFLICT`, dual-process lock waits `977ms`/`993ms`), transactional `delete()` cascade (`usage_ledger.conversation_id = NULL`), cross-pool `quota:` reservation checks (`429 CONCURRENT_GENERATION_LIMIT`), and `0` leftover records.
- **Phase K6 → K6.1 → K6.2 — Crash Reconciliation & Monotonic State Guards:** Phase K6 staging testing uncovered two defects (`K6-C1/C3` gating local `fal_edit_resp_*` crash reconciliation behind `hasFalKey()`, and `K6-D` allowing stale `submitting` snapshots to regress `submitted` and erase `falRequestId`). After K6.1 fixed both defects, Phase K6.2 re-verified on `creativeflow-staging` / `neondb` (`TLSv1.3` / `TLS_AES_256_GCM_SHA384`, `verify-full` server certificate verified, `AUTO_MIGRATE=false`, blank provider keys, mocked providers): **`49/49` checks passed**, confirming local `?sync=true` reconciliation without `FAL_KEY` (with remote sync still gated), monotonic rejection across 6 dual-pool concurrent races, `falRequestId` preservation across valid forward transitions, ownership/rollback guards, quota preservation (`0` provider POST/poll/retrieve/upload calls), and exact-ID transactional cleanup back to `0` rows across all 9 data tables.

### Phase K6.3 / K6.4 / K6.5 Audit & Zod Security Remediation

- **K6.3 (read-only audit):** Returned `READY FOR CODE FREEZE WITH WARNINGS` (`0` Critical/High code defects).
- **K6.4 (dependency review via `npm audit`):** Frontend reported `0` vulnerabilities; backend reported `1` High production advisory — `zod@3.25.76` (`GHSA-mrhx-c7xc-m3w5`, CWE-770, fix requires breaking major upgrade to `zod@4.6.7`).
- **K6.5 (Zod 4 remediation):** Upgraded backend `zod` from `3.25.76` to `4.6.7`, migrated backend schemas to native Zod 4 APIs (`ZodType`, `z.uuid()`, `z.flattenError()`), added explicit early-rejected array bounds (`answers <= 20`, `selectedOptionIds <= 20`, `attachments <= 4`, `EVALUATOR_ACCOUNTS_JSON <= 100`) and identifier length caps (`<= 128`), added K6.5 regression tests (`68/68` backend tests passing), and verified **`0` vulnerabilities** across both backend and frontend `npm audit --omit=dev` and `npm audit`.

## Deployment Configuration

- **Backend on Render ([`render.yaml`](render.yaml)):** Root directory `backend`, build `npm ci && npm run build`, start `npm start`, health check `/api/health`, `NODE_ENV=production`, `TRUST_PROXY=1`, `DATABASE_SSL=require`, `AUTO_MIGRATE=false`, `MEDIA_URL_TTL_SECONDS=300`, `MAX_VIDEO_UPLOAD_BYTES=5242880`, `MAX_CONCURRENT_VIDEO_UPLOADS=2`. Configure `DATABASE_URL`, `AUTH_SECRET`, `EVALUATOR_ACCOUNTS_JSON`, `FRONTEND_ORIGIN`, and provider keys (`FAL_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`) in the Render dashboard.
- **Frontend on Vercel ([`frontend/vercel.json`](frontend/vercel.json)):** Root directory `frontend`, Vite build (`dist/`), SPA fallback rewrite, strict CSP (`default-src 'self'`, `script-src 'self'`, `style-src 'self'`, no `'unsafe-inline'`/`'unsafe-eval'`, `frame-ancestors 'none'`), and `VITE_API_BASE_URL` pointing to the Render `/api` endpoint.

## Security Highlights & Known Limitations

- **Security:** Evaluator-only bcrypt auth (no signup; plaintext passwords rejected in production) with cost-matched cached dummy hashes and advisory-locked account sync (`bcrypt` always outside DB transactions via bounded retry), SHA-256 hashed session tokens, `requireAuth` + Origin/Referer CSRF checks on cookie mutations including logout (`403 CSRF_ORIGIN_MISMATCH`), full frontend logout/user-switch state reset with `sessionEpochRef`/`authSessionEpochRef` guards, strict multi-user SQL ownership scoping, strict MP4 brand + magic-byte + streaming upload caps + RFC 9110 `Range` handling, length-prefixed HMAC-SHA256 expiring media URLs (`300s` default) with `/api/media/refresh`, sandboxed SVG CSP (`default-src 'none'; sandbox`, zero `'unsafe-inline'`) on inline and downloaded SVGs, upstream body cancellation on rejected downloads, malformed JSON `400 INVALID_JSON`, SSRF-hardened downloads and direct-edit URL validation (`utils/mediaUrl.ts`), Helmet + strict CSP + CORS, `TRUST_PROXY` hop bounding, shared fail-closed TLS `verify-full` enforcement (`db/sslConfig.ts`, rejecting `DATABASE_SSL=disable` in production, insecure overrides, and duplicate SSL query params), transaction-local `SET LOCAL statement_timeout`, bounded in-memory caches (`falAgent`, `cloudflareImage`, `demoAgent`), and comprehensive secret/URL/decoded-password/Neon-host log redaction.
- **Known Limitations:**
  - In-memory rate limiters (`MemoryStore`), `inFlightLiveTracker`, and `uploadTracker` are designed for the current single-instance deployment only (reset on restart/sleep and do not coordinate across replicas; multi-instance scaling would require a shared store, though PostgreSQL advisory locks still serialize evaluator sync, upload commits, and quota/active-run reservation checks across instances).
  - Production deployment and live evaluator credential verification on Render/Vercel/production Neon are still pending.
  - Interrupted `submitted` direct-edit runs fail closed as `FAL_SUBMISSION_UNCERTAIN` while preserving `falRequestId`; automatic remote fal queue status polling by `falRequestId` is not implemented.
  - Fast indexed single-statement DB lookups intentionally omit `BEGIN`/`COMMIT` + `SET LOCAL statement_timeout` round-trips for Neon `-pooler` latency (no blanket client `query_timeout`).
  - `saveUploadWithQuota` intentionally does not prune unreferenced uploads before quota rejection (avoiding silent deletion of recent uploads staged in the composer bar and concurrent races).
  - Stateless HMAC-signed media URLs (`MEDIA_URL_TTL_SECONDS`, default `300s`) remain valid until expiry even after logout/session revocation (avoiding a database lookup on every image/video byte request).
  - Composite `(conversation_id, user_id)` foreign keys on child tables (`messages`, `runs`, `media_uploads`, `artifacts`, `generated_assets`) are documented as a proposed future migration (`003_composite_ownership_fks.sql`) and were not applied in Phase K3.
  - Accepted uploads (`15 MiB` image / `5 MiB` default video, configurable via `MAX_VIDEO_UPLOAD_BYTES` including `0` to disable, with `MAX_CONCURRENT_VIDEO_UPLOADS=2` in-process cap) and Cloudflare-generated assets are buffered in memory before being stored as PostgreSQL `BYTEA` rather than streamed to external object storage.
  - `GET /api/health` is a static liveness probe (`{ status: "ok", service: "creativeflow-backend", authRequired: true }`) and does not query PostgreSQL.
  - Video Studio remains V2 / Coming Soon (`403 FAL_VIDEO_NOT_AUTHORIZED` in Live Mode); only the six authorized fal.ai image models are supported.
  - Cloudflare `@cf/black-forest-labs/flux-1-schnell` is a stateless text-to-image fallback only (max `2048` characters, `steps: 4`, zero auto-retries).
  - Auth bearer tokens are kept in `window.sessionStorage` for cross-origin Bearer requests (`credentials: false`), relying on strict CSP to prevent XSS.
  - Non-image/video fal artifacts fall back to external links rather than inline players.
