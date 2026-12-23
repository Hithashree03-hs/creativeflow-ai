# CreativeFlow AI — System Architecture

## 1. Architectural Overview

CreativeFlow AI is split into two independently deployable TypeScript packages:

- **`frontend/` (React 19 + TypeScript 5.7 + Vite 6 + Tailwind CSS v4 + Lucide React):** Dark-first conversational studio UI containing zero provider secrets. Manages evaluator login (`LoginScreen`), session restoration, conversation history, live/demo mode switching, authorized model selection with upfront pricing disclosures, media uploads, SSE rendering, clarification/approval controls, cancellation/reconnection, and signed-URL previews/downloads.
- **`backend/` (Node.js `>=22.0.0` + Express 4 + TypeScript 5.7 + Zod + `pg@^8.23.1` + `@fal-ai/client@1.11.0-alpha.4`):** Owns all provider credentials and `AUTH_SECRET`/`DATABASE_URL`, enforces authentication, cookie logout CSRF checks, rate limits, quotas, cross-instance reservation checks, strict ownership isolation, and SSRF/upload safety, persists state in Neon PostgreSQL (with in-memory fallbacks for isolated dev/test), orchestrates the fal Agent SDK and Cloudflare Workers AI, streams SSE snapshots, and proxies artifact downloads.

```text
Browser (React 19 Studio UI — Vercel)
   │  Authorization: Bearer <token> (REST + SSE)
   │  Strict CSP (frontend/vercel.json)
   ▼
Express API (backend/ — Render)
   ├── Security Middleware (requestId, Helmet, CORS, bounded trust proxy, Zod validation)
   ├── Auth & Rate Limiting (requireAuth, CSRF origin check on cookies, MemoryStore limiters)
   ├── Stores (PostgresAuthStore / PostgresConversationStore on Neon; InMemory* for dev/test)
   ├── FalAgentService (src/services/falAgent.ts) ──► fal Agent SDK & direct authorized /edit endpoints
   ├── CloudflareImageService (src/services/cloudflareImage.ts) ──► Workers AI (@cf/black-forest-labs/flux-1-schnell)
   └── DemoAgentService (src/services/demoAgent.ts, explicit mode: "demo", zero external calls)
```

---

## 2. Authentication & Session Lifecycle

Implemented across [`authService.ts`](../backend/src/services/authService.ts), [`routes/auth.ts`](../backend/src/routes/auth.ts), [`middleware/auth.ts`](../backend/src/middleware/auth.ts), [`postgresStore.ts`](../backend/src/services/postgresStore.ts), and [`frontend/src/services/api.ts`](../frontend/src/services/api.ts):

- **Evaluator-Only Accounts (No Public Signup):** Accounts are provisioned strictly via `EVALUATOR_ACCOUNTS_JSON` (in production, plaintext `password` entries are rejected — bcrypt `passwordHash` values from `npm run hash-password` are required; IDs reject delimiter characters `|` and `:`). `syncEvaluatorAccounts` pre-reads existing rows and runs all `bcrypt.compare`/`bcrypt.hash` work **outside** the open DB transaction (if a concurrent sync changes a hash between pre-read and advisory lock, the transaction rolls back cleanly and retries outside the transaction, up to 3 attempts), then opens a transaction with `SET LOCAL statement_timeout = 30000` and `pg_advisory_xact_lock(hashtextextended('creativeflow:evaluator_sync:v1', 0))`. `InMemoryAuthStore` mirrors duplicate/colliding ID `409 EVALUATOR_ID_CONFLICT` checks and username-rename session preservation, and both stores provide bounded `cleanupExpiredSessions(batchLimit)` helpers (scheduled hourly in PostgreSQL mode via non-overlapping unref'd `startSessionCleanupScheduler()` and cleared cleanly on graceful shutdown in `index.ts`).
- **Password & Token Storage:** Passwords are verified via `bcryptjs` (cost `BCRYPT_ROUNDS`, default `12`, min `10` in production) using a module-level cache of dummy bcrypt hashes keyed by `bcryptRounds` (cost `12` reuses a precomputed constant; other cost factors are hashed once and cached) for unknown-username timing parity without per-login hashing. Session tokens are 32-byte CSPRNG `base64url` strings; **only the SHA-256 hex digest (`token_hash`)** is stored in `sessions`.
- **Login / Verification / Logout:**
  - `POST /api/auth/login` runs user lookup + `bcrypt.compare` (using a cost-matched dummy hash for unknown usernames) before checking `countActiveUsers() === 0`, so wrong passwords against disabled accounts return `401 INVALID_CREDENTIALS` rather than `503 AUTH_NOT_CONFIGURED`. Valid logins insert a session expiring in `SESSION_TTL_HOURS` (default `12`), set an `HttpOnly` cookie (`creativeflow_session`; `SameSite=None; Secure` in production/cross-site, `Lax` locally), and return `{ token, expiresAt, user, usage }`.
  - Frontend stores the bearer token in `window.sessionStorage` (cleared on logout or `401`) and attaches `Authorization: Bearer <token>` on every API/SSE request (`credentials: false` on CORS). `StudioPage` keys `<AuthenticatedStudio>` by `currentUser.id` so logout or account switching unmounts/remounts all transient UI state (`draftPrompt`, `composerAspectRatio`, mobile sidebar, settings modal). `useCreativeChat` extracts `resetWorkspaceState()` (invoked on logout/expiry and login success), invalidates epochs immediately at the start of `logout()`, and guards async callbacks and `finally` blocks across `selectConversation`, `removeConversation`, `attachUploadedFiles`, `sendPrompt`, `submitAnswer`, `cancelGeneration`, and `reconnectStream` with `sessionEpochRef`, `authSessionEpochRef`, `submitSeqRef`, and `uploadSeqRef`.
  - `requireAuth` accepts Bearer or cookie tokens, verifies `revoked_at IS NULL`, `expires_at > NOW()`, and `users.is_active = TRUE`, and enforces `Origin`/`Referer` allowlist checks (`CSRF_ORIGIN_MISMATCH`) on cookie-authenticated mutations (`POST`/`PUT`/`PATCH`/`DELETE`).
  - `POST /api/auth/logout` enforces the same `Origin`/`Referer` allowlist check (`403 CSRF_ORIGIN_MISMATCH`) when authenticated via cookie, while preserving Bearer-token and tokenless cookie-clearing logout. On success, it sets `sessions.revoked_at = NOW()` and clears the cookie.
  - `GET /api/auth/me` returns the active evaluator profile and current UTC daily live usage.
  - `GET /api/health` is a minimal public liveness probe (`{ status: "ok", service: "creativeflow-backend", authRequired: true }`, static — does not query PostgreSQL). Diagnostics (`/api/health/status`, `/api/health/agent`, `/api/health/cloudflare`) require `requireAuth`; `/agent` and `/cloudflare` cache results for `30s`, deduplicate concurrent probes, and enforce a `5s` cooldown on `?refresh=true`. Legacy unused `authRequired` and `nodeVersion` fields have been removed from the frontend `HealthStatus` type.

---

## 3. PostgreSQL Stores & Ownership Isolation

Defined behind `AuthStore` and `ConversationStore` interfaces ([`sessionStore.ts`](../backend/src/services/sessionStore.ts)) and implemented by `PostgresAuthStore` and `PostgresConversationStore` ([`postgresStore.ts`](../backend/src/services/postgresStore.ts)). In production (`NODE_ENV=production`), `DATABASE_URL` is mandatory. Locally, omitting `DATABASE_URL` falls back to volatile `InMemoryAuthStore` / `InMemoryConversationStore`.

### Schema (10 Tables)
- **`schema_migrations`:** Tracks applied SQL migration filenames (`version PRIMARY KEY`, `applied_at`).
- **`users`:** Evaluator accounts (`id`, unique `username`, `display_name`, `password_hash`, `role`, `daily_live_limit`, `is_active`).
- **`sessions`:** Active/revoked sessions (`id UUID`, `user_id` FK `ON DELETE CASCADE`, unique `token_hash`, `expires_at`, `revoked_at`, `last_seen_at`).
- **`conversations`:** Session headers (`id UUID`, `user_id` FK `ON DELETE CASCADE`, `mode`, `provider`, `fal_conversation_id`, `title`, `category_hint`, `active_response_id`, `last_message_preview`, `message_count`).
- **`messages`:** Ordered conversation messages (`id`, `conversation_id` FK `ON DELETE CASCADE`, `user_id` FK `ON DELETE CASCADE`, `seq BIGSERIAL`, `role`, `text`, `aspect_ratio`, `attachments_json`, `response_id`, `snapshot_json`), indexed with partial `idx_messages_response_id WHERE response_id IS NOT NULL`.
- **`runs`:** Run state snapshots (`response_id PRIMARY KEY`, `conversation_id`/`user_id` FKs `ON DELETE CASCADE`, `provider`, `model_id`, `status`, `phase`, `error_code`, `error_message`, `assistant_message_id`, `snapshot_json`, `is_terminal`, `pending_edit_json JSONB`).
- **`media_uploads`:** User uploads (`id`, `conversation_id`/`user_id` FKs `ON DELETE CASCADE`, `media_type`, `mime_type`, `filename`, `size_bytes`, `content_bytes BYTEA`, `preview_url`, `fal_storage_url`). Unreferenced uploads beyond 20 per conversation are pruned *after* an accepted insert; `saveUploadWithQuota` intentionally does not prune unreferenced uploads *before* quota rejection so recent uploads staged in the client composer bar cannot be silently deleted or raced.
- **`artifacts`:** Normalized artifact metadata (`PRIMARY KEY (conversation_id, id)`, `user_id` FK `ON DELETE CASCADE`, `demo_asset_key`, `artifact_json JSONB`).
- **`generated_assets`:** Persisted Cloudflare-generated binary outputs (`PRIMARY KEY (conversation_id, artifact_id, file_index)`, `user_id` FK `ON DELETE CASCADE`, `mime_type`, `size_bytes`, `content_bytes BYTEA`). Survives server restarts independently of in-memory provider caches.
- **`usage_ledger`:** Live generation quota records (`id UUID`, `user_id` FK `ON DELETE CASCADE`, `conversation_id` FK **`ON DELETE SET NULL`**, `response_id`, `provider`, `model_id`, `status` checked in `('reserved', 'committed', 'released')`). Deleting a conversation cascades its messages/runs/uploads/artifacts/generated assets while retaining daily quota history.

### Ownership Enforcement
- Every query scopes strictly by `user_id`. Route helpers (`getAccess`, `findConversationByResponseId`, `delete`) distinguish `not_found` (`404`) from `forbidden` (`403`).
- `PostgresConversationStore.delete()` executes inside a transaction with `SET LOCAL statement_timeout = 30000` so owner verification and deletion are atomic (`ROLLBACK` on `forbidden`/`not_found`, `COMMIT` on owner delete), cascading dependent rows while keeping `usage_ledger.conversation_id = NULL`.
- Upserts (`runs`, `artifacts`, `generated_assets`) guard conflicts with `WHERE <table>.user_id = $userId` (and `INSERT ... SELECT ... FROM conversations WHERE id = $1 AND user_id = $userId`), blocking cross-user overwrites at the SQL layer. `runs` conflict updates additionally enforce `runs.conversation_id = $2`, terminal-reopen prevention, and monotonic `pending_edit_json.submissionState` rank ordering with `RETURNING response_id` (rolling back before touching `artifacts`, `messages`, or `conversations.active_response_id` on rejected stale writes).
- All SQL uses parameterized queries (`$1, $2...`).

---

## 4. Generation & Editing Flow

### Provider Routing (`routes/conversations.ts`)
- **Demo Mode (`mode: "demo"`):** Routes exclusively to `DemoAgentService` (locally bundled sample assets, zero external API calls, exempt from live quotas).
- **Live Video (`categoryHint === "video"`, video prompt keywords, or video attachment):** Always blocked in Live Mode with `403 FAL_VIDEO_NOT_AUTHORIZED` (`isVideoSupported() === false`); never routed to Cloudflare or unauthorized fal video endpoints.
- **Image Editing & Durable Crash-Recovery State Machine (`falAgent.ts`, `responses.ts`, `conversations.ts`, `postgresStore.ts`):** Forces fal routing (returns `400 CLOUDFLARE_UNSUPPORTED_EDIT` if `provider: "cloudflare"` is explicitly requested). Executes directly via `createSingleAttemptFalSubscribe` (single non-retried `POST https://queue.fal.run/<endpoint>`, followed by official SDK read-only `queue.subscribeToStatus` / `queue.result`) + `client.storage.upload` against the two authorized `/edit` endpoints (`google/nano-banana-2.1/edit` default, `openai/gpt-image-2/edit`). All approval/submission state transitions are tracked durably inside `runs.pending_edit_json.submissionState` (`pending` → `submitting` → `submitted` / `completed` / `failed` / `cancelled` / `submission_uncertain`) with monotonic non-downgrade SQL guards and no schema migration required:
  - `POST /api/responses/:responseId/answer` atomically executes `store.claimPendingDirectEditApproval()` (`BEGIN` → `SET LOCAL statement_timeout = 30000` → `SELECT ... FOR UPDATE` → conditional `UPDATE runs` / `messages` / `conversations`) to transition `pending` → `submitting` **before** calling `service.answerInputRequest()` or sending any billable provider `POST`, making concurrent approvals mutually exclusive across instances.
  - Immediate (`reviewBeforeGenerating: false`) direct edits persist `submitting` via `directEditHooks.onBeforeSubmit` before issuing `POST queue.fal.run`, then persist `submitted` + `falRequestId` via `onSubmitted` immediately upon receiving `request_id`.
  - Pre-submit local errors and HTTP `4xx` rejections record `failed`; transport/timeout/lost-response/ambiguous `5xx` errors before `request_id` record `submission_uncertain`; polling errors after `request_id` retain `submitted` + `falRequestId`.
  - On conflict or restart, `runs` upserts enforce monotonic rank guards directly in PostgreSQL (`ON CONFLICT (response_id) DO UPDATE ... WHERE ... RETURNING response_id`, rolling back before touching `artifacts`, `messages`, or `conversations.active_response_id` if rejected) and identically in `InMemoryConversationStore` (`canApplyDirectEditMetadata`, `mergeDirectEditMetadata`, `getValidFalRequestId`):
    - Ranks: `pending` (`0`) < `submitting` (`1`) < `submitted` / `submission_uncertain` (`2`) < `completed` / `failed` / `cancelled` (`3`).
    - Stale `pending`/`submitting` snapshots cannot overwrite `submitted` or `submission_uncertain`; confirmed `submitted` cannot downgrade to `submission_uncertain`; cross-terminal overwrites and reopening any `is_terminal = TRUE` run are blocked.
    - Existing non-empty `falRequestId` values are retained (via SQL `jsonb_set` with `NULLIF(BTRIM(...), '')` and matching in-memory merge logic) when incoming metadata omits `falRequestId` or sends empty/whitespace values; non-`pending` `pending_edit_json` records are not cleared by implicit/explicit `null` clears.
    - Valid forward transitions (e.g., `pending` → `submitting` → `submitted` → `completed`, pre-submit `submitting` → `failed`, `pending`/`submitted` → `cancelled`) remain permitted while retaining `falRequestId`.
  - On restart or `GET /api/conversations/:id?sync=true`, local synthetic `fal_edit_resp_*` crash reconciliation runs independently of `hasFalKey()` (remote fal Responses API sync remains strictly gated behind `hasFalKey()`), verifies `directRecord.metadata.conversationId === conversation.id` and `user.id`, leaves terminal `completed`/`failed`/`cancelled` runs and already-terminal reconciled runs untouched (`alreadyTerminalReconciled` idempotency guard), only restores `submissionState === "pending"` locally via `restoreDirectEditRun()`, transitions `submitting` → terminal `submission_uncertain`, and recovers `submitted` as terminal `FAL_SUBMISSION_UNCERTAIN` while retaining `submissionState: "submitted"` and `falRequestId`. Replay is rejected with `409 FAL_SUBMISSION_UNCERTAIN`; automatic remote fal queue status polling by `falRequestId` is **not** implemented.
  - Note: on implicit `terminal: true` upserts where `pendingDirectEdit` is omitted, `runs.is_terminal` and `runs.status` become terminal while `pending_edit_json.submissionState` retains `"submitted"` to preserve `falRequestId`; treat `runs.is_terminal` / `runs.status` as authoritative for completion state.
  - All provider-returned `uploadedUrl`, cached `falStorageUrl`, restored `imageUrls`, and artifact URLs are checked with `isAllowedArtifactMediaUrl()`.
- **Synthetic Provider ID Isolation (`routes/responses.ts`, `routes/conversations.ts`):** Synthetic Cloudflare IDs (`cf_resp_*`) never fall through to `FalAgentService` after a restart (returning `404` / terminal snapshot recovery / `409 RESPONSE_UNRESUMABLE` / local cancellation safely without calling fal.ai).
- **Direct-Edit Cache Bounds & URL Safety (`falAgent.ts`, `cloudflareImage.ts`, `demoAgent.ts`, `utils/mediaUrl.ts`):** In-memory caches across `falAgent`, `cloudflareImage`, and `demoAgent` enforce bounded size and TTL eviction (`maxEntries: 200`, `ttlMs: 1h` defaults; `cloudflareImage` `generatedAssets` capped at `100`) strictly on terminal/unreferenced entries, never evicting active or `waiting_for_input` runs (or their referenced artifacts/conversations). All direct-edit URL helpers (`extractEditedImages`, `resolveEditImageUrls`, `restoreDirectEditRun`) reuse `isAllowedArtifactMediaUrl()`.
- **Text-to-Image (no attachments):** Routes to `CloudflareImageService` (`@cf/black-forest-labs/flux-1-schnell`) when `provider: "cloudflare"` or `provider: "auto"` (with Cloudflare configured and no explicit `falModel`). Otherwise routes to `FalAgentService.createResponse` via `agent.responses.create`, pinning `preferredModels["text-to-image"]` to one of the four authorized models (`fal-ai/flux/schnell` default, `fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`).

### SDK Guardrails & Pinning (`falAgent.ts`, `cloudflareImage.ts`)
- `@fal-ai/client` is strictly pinned to `1.11.0-alpha.4` because newer `1.11.0-alpha.6` and `1.11.0` builds do not expose `src/agent/`.
- Runtime operation guard cancels any Agent SDK turn emitting an unauthorized model (`403 FAL_MODEL_NOT_AUTHORIZED`).
- Remote fal conversation creation is deferred lazily until the first live fal turn so creating/abandoning an empty conversation makes zero upstream fal calls.
- Cloudflare Workers AI enforces a `2048`-character prompt cap, `steps: 4`, configurable timeout (`CLOUDFLARE_REQUEST_TIMEOUT_MS`), magic-byte validation, and **zero automatic retries** to protect daily neurons.

### Streaming, Clarification & Recovery (`utils/sse.ts`, `routes/responses.ts`)
- `POST /api/conversations/:id/messages` and `POST /api/responses/:responseId/answer` stream `text/event-stream` events (`conversation`, `snapshot`, `done`, `error`) plus `: keepalive` comments every 15 seconds.
- Snapshots replace assistant message state by `assistantMessageId`/`responseId` (never duplicating deltas).
- Every snapshot is persisted via `upsertAssistantSnapshot`; Cloudflare image outputs are persisted to `generated_assets` as `BYTEA`.
- Users can pause on `waiting_for_input` clarifications/approvals, cancel via `POST /api/responses/:responseId/cancel`, reconnect via `GET /api/responses/:responseId/stream`, and refresh thread state via `GET /api/conversations/:id?sync=true`.

---

## 5. Media Upload, Signing & Download

- **Uploads (`POST /api/media/upload?conversationId=...`):**
  - Verifies conversation ownership, validates `Content-Type` and strict magic bytes (`PNG`, `JPEG`, `WebP`, `GIF`, `WebM`, `MOV`, and allowlisted MP4 ISO BMFF video brands including 64-bit extended-size `ftyp` boxes — rejecting non-MP4 `ftyp` major or compatible brands such as `heic`, `avif`, `M4A `, `jp2 `), sanitizes stream errors (`400 UPLOAD_STREAM_ERROR` without exposing raw internal error text), caps image uploads at `15 MiB` and video uploads at `MAX_VIDEO_UPLOAD_BYTES` (`5 MiB` default, `0` disables video uploads while Video Studio V2 is coming soon) with a `MAX_CONCURRENT_VIDEO_UPLOADS` (`2` default) in-process concurrency guard acquired only after magic-byte confirmation (preventing spoofed image headers from consuming video slots), enforces preflight and stream-time byte cutoffs for both `Content-Length` and `Transfer-Encoding: chunked` requests (clearing chunk references immediately after `Buffer.concat`, though accepted payloads are still buffered before PostgreSQL `BYTEA` insertion), exposes `uploadLimits` via authenticated `GET /api/health/status` for matching client-side prechecks, and handles disconnects/timeouts cleanly (`UPLOAD_TIMEOUT` / `408`).
  - Uses an in-process `uploadTracker` for exact-once in-flight byte reservations **plus** PostgreSQL `saveUploadWithQuota` wrapped in `pg_advisory_xact_lock(hashtext('upload:' || $1))` so concurrent requests cannot overshoot `MAX_USER_UPLOAD_STORAGE_BYTES` (`150 MiB` default).
- **Signed Media URLs (`utils/mediaSigning.ts`):**
  - Internal media URLs (`/api/media/uploads/...`, `/api/media/assets/...`, `/api/media/download`, `/api/demo/assets/...`) are signed with length-prefixed `v2` HMAC-SHA256 derived from `AUTH_SECRET` (rejecting delimiter characters `|`, `:`, and control chars), scoped to `{action, userId, expiresAt, resourceScope}`, and expire after `MEDIA_URL_TTL_SECONDS` (**`300s` default**, `60`–`3600`). Signed URLs are stateless bearer capabilities valid until `exp` (post-logout instant revocation is intentionally not implemented to avoid a DB lookup on every image/video byte request).
  - `POST /api/media/refresh` issues fresh signed URLs for owned uploads/artifacts without exposing unsigned routes.
- **Asset Serving & SSRF-Hardened Downloads (`routes/media.ts`, `utils/mediaUrl.ts`):**
  - `/api/media/uploads/:conversationId/:uploadId` supports RFC 9110 `Range` requests including suffix ranges (`bytes=-N`), open-ended ranges (`bytes=N-`), and standard ranges (`bytes=N-M`), returning `416` with `Content-Range: bytes */<total>` for malformed (`bytes=-`), zero-suffix (`bytes=-0`), inverted, and out-of-bounds ranges.
  - `/api/media/assets/:conversationId/:artifactId/:fileIndex` reads `generated_assets` from PostgreSQL first (falling back to in-memory cache) with `X-Content-Type-Options: nosniff` and `Cache-Control: private, max-age=300`.
  - `/api/demo/assets/:assetKey` requires authentication (or valid conversation-scoped signature), rejects `hasSignedParams && !conversationId` and non-demo/foreign `conversationId`s (`403`), and serves allowlisted static bundled assets from `backend/assets/` with `Content-Security-Policy: default-src 'none'; sandbox` for SVGs (no `'unsafe-inline'`).
  - `/api/media/download` verifies ownership, serves Demo Mode files from an allowlist and Cloudflare `BYTEA` assets from DB/memory, applies `Content-Security-Policy: default-src 'none'; sandbox` whenever the actual or declared MIME type is `image/svg+xml`, cancels upstream response bodies on all rejected redirects/non-OK/disallowed-type/oversized responses, refreshes expiring fal URLs via `agent.artifacts.retrieve`, validates URLs via shared `isAllowedArtifactMediaUrl()` (`https:`, no credentials/IPs/localhost/internal hosts, allowlisted suffixes `fal.media`, `fal.ai`, `fal.run`, `storage.googleapis.com`), allows at most **one** validated redirect, enforces a `150 MiB` cap and `120s` timeout, and sets `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff`.

---

## 6. Rate Limits & Usage Quotas

Configured in [`env.ts`](../backend/src/config/env.ts) and enforced by [`rateLimit.ts`](../backend/src/middleware/rateLimit.ts), [`liveRunGuard.ts`](../backend/src/services/liveRunGuard.ts), and [`postgresStore.ts`](../backend/src/services/postgresStore.ts):

- **HTTP Rate Limiters (in-process `MemoryStore`, `draft-7` headers):**
  - `loginIpLimiter`: `RATE_LIMIT_LOGIN_IP_MAX` (`20` / 15 min per IP — mitigates rotating-username brute force)
  - `loginLimiter`: `RATE_LIMIT_LOGIN_MAX` (`10` / 15 min per IP + username)
  - `authIpLimiter`: `RATE_LIMIT_AUTH_IP_MAX` (`60` / 1 min per IP)
  - `healthPublicLimiter`: `RATE_LIMIT_HEALTH_MAX` (`120` / 1 min per IP)
  - `mediaAccessLimiter`: `RATE_LIMIT_MEDIA_MAX` (`240` / 1 min; keyed by `user:<id>` on authenticated `/api/media/upload` and `/api/media/refresh` after `requireAuth` — with `unauthenticatedIpLimiter` protecting unauthenticated callers — and keyed by `user:<id>` on signed media/demo GETs via synchronous HMAC verification, otherwise falling back to IP)
  - `apiLimiter`: `RATE_LIMIT_API_MAX` (`120` / 1 min per user/IP)
  - `generationLimiter`: `RATE_LIMIT_GENERATION_MAX` (`12` / 10 min per user)
  - `uploadLimiter`: `RATE_LIMIT_UPLOAD_MAX` (`20` / 10 min per user)
  - *(Tradeoff: in-memory limiters, `inFlightLiveTracker`, and `uploadTracker` are designed for the current single-instance deployment only; they reset on restart and do not coordinate across multiple instances. Scaling horizontally would require a shared rate-limit store, though PostgreSQL advisory locks still serialize evaluator sync, upload commits, quota reservations, and cross-instance active-run checks.)*
- **Active-Run Concurrency (H-1) & Cross-Instance Reservation Protection:** `MAX_CONCURRENT_LIVE_RUNS_PER_USER` (`1` default). Runs paused in `phase: "waiting_for_input"` do **not** block clarification answers, approvals, or new turns. `reconcileOrphanedActiveRuns` marks orphaned/stale runs (`RUN_INTERRUPTED`, `terminal: true`) so interrupted tasks cannot permanently wedge a user's slot. On `POST /api/responses/:responseId/answer` approvals/answers, the route passes a 5-minute `reservationStaleBeforeIso` window to `store.countActiveLiveRuns()`, which acquires `pg_advisory_xact_lock(hashtext('quota:' || $1))` inside a short `SET LOCAL statement_timeout` transaction and counts active runs **plus** recent `usage_ledger` `'reserved'` rows — blocking cross-instance bypasses (`429 CONCURRENT_GENERATION_LIMIT`) without inserting duplicate reservations or double-counting daily quota.
- **Daily Live Quota Reservations (H-2):** `DAILY_LIVE_GENERATION_LIMIT` (`15` default, UTC day window `>= 00:00:00Z`). Before invoking any live provider, `reserveLiveGenerationSlot` acquires `pg_advisory_xact_lock(hashtext('quota:' || $1))`, checks active runs + recent `'reserved'` slots + today's `'committed'` rows, and inserts a `'reserved'` row. Successful starts commit (`status = 'committed'`); preflight or upstream failures release (`status = 'released'`); stale un-committed reservations age out after 5 minutes. Demo Mode is exempt.

---

## 7. Database Pool, SSL, Migrations & Transactions

- **TLS & Pool Configuration ([`db/sslConfig.ts`](../backend/src/db/sslConfig.ts), [`db/pool.ts`](../backend/src/db/pool.ts)):**
  - Pure `preparePoolConnectionOptions()` (in `db/sslConfig.ts`, zero circular imports) is shared identically by both `parseBackendEnv()` (`config/env.ts`, which also rejects `DATABASE_SSL=disable` in production) and `createNeonPool()`. It rejects ambiguous duplicate SSL query parameters (`sslmode`, `ssl`, `uselibpqcompat`, `sslrootcert`, case-insensitive), enforces `sslmode=verify-full` and `{ rejectUnauthorized: true }` whenever `DATABASE_SSL=require` or `DATABASE_SSL=auto` targets a non-loopback host (or specifies TLS query params), upgrades `sslmode=require` (and bare `verify-ca` without `sslrootcert`) to `verify-full` with zero `pg-connection-string` security warnings, and rejects insecure overrides (`sslmode=disable`/`no-verify`/`prefer`/`allow`, `uselibpqcompat=true`, `ssl=0`/`false`/`no-verify`).
  - `createNeonPool()` omits startup `statement_timeout` (ignored by Neon PgBouncer transaction pooling) and omits blanket client-side `query_timeout` in favor of server-side cancellation inside transactions.
- **Transaction-Local Timeouts:**
  - `setLocalStatementTimeout(client, 30_000)` runs immediately after `BEGIN` in all **11** verified transactional store paths in `postgresStore.ts` (`syncEvaluatorAccounts`, `cleanupExpiredSessions`, `appendMessage`, `upsertAssistantSnapshot`, `claimPendingDirectEditApproval`, `updateDirectEditSubmissionState`, `saveUpload`, `saveUploadWithQuota`, `countActiveLiveRuns` when `reservationStaleBeforeIso` is provided, `reserveLiveGenerationSlot`, and `delete`). This count covers those verified transactional call sites, not every database operation.
  - Fast indexed single-statement lookups intentionally avoid extra `BEGIN`/`COMMIT` round-trips to preserve Neon transaction-pool latency.
- **Migrations ([`db/migrate.ts`](../backend/src/db/migrate.ts)):**
  - `AUTO_MIGRATE` defaults to `false`; run `npm run migrate` / `npm run migrate:prod` explicitly.
  - Checks out **one** client and wraps the entire sequence in **one outer transaction**: `BEGIN` → `SET LOCAL lock_timeout = 30000` → `SET LOCAL statement_timeout = 120000` → `SELECT pg_advisory_xact_lock(hashtextextended('creativeflow:schema_migrations:v1', 0))` → `CREATE TABLE IF NOT EXISTS schema_migrations` → `SELECT version` → deterministic code-point sort of `*.sql` → execute unapplied files + insert tracking rows → `COMMIT` (or `ROLLBACK` releasing the lock automatically). Transaction-scoped locking is safe under Neon PgBouncer transaction pooling.
  - Migration errors are formatted by `formatSafeMigrationError()` with safe SQLSTATE/Node codes and active filename using `redactSecrets()` (which scrubs full `postgres(ql)://` URLs, URL-encoded and decoded passwords/usernames, bare `.neon.tech`/`.neon.build` hostnames, auth headers, and secret query parameters).

---

## 8. Security Headers, CORS & Demo/Video Restrictions

- **Backend ([`middleware/security.ts`](../backend/src/middleware/security.ts), [`app.ts`](../backend/src/app.ts)):** `x-powered-by` disabled, `X-Request-Id` correlation (validated or generated UUID), Helmet (`default-src 'none'; frame-ancestors 'none'`, `nosniff`, `DENY`, `strict-origin-when-cross-origin`, production HSTS), `Permissions-Policy: camera=(), microphone=(), geolocation=()`, bounded `TRUST_PROXY` (`0`–`2`), and exact non-wildcard CORS (`https://` non-loopback required in production).
- **Frontend ([`frontend/vercel.json`](../frontend/vercel.json)):** Strict CSP (`default-src 'self'`, `script-src 'self'`, `style-src 'self'`, `font-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`, zero `'unsafe-inline'`/`'unsafe-eval'`), `connect-src`/`img-src`/`media-src` scoped to the backend origin and allowlisted media CDNs, plus `nosniff`, `DENY`, `Referrer-Policy`, `Permissions-Policy`, and HSTS.
- **Demo Mode & Video V2:** Demo Mode runs exclusively against locally bundled assets (`backend/assets/`) with explicit `Demo Mode (Simulated)` / `Demo Sample` indicators and never calls live providers. Live video remains gated across UI (`Version 2 · Coming Soon`) and backend (`403 FAL_VIDEO_NOT_AUTHORIZED`).

---

## 9. Verification Status & Known Limitations

- **Offline Automated Verification (local/mocked):** Backend typecheck/build and `68/68` tests (`node:test` + `tsx`) pass; frontend typecheck, `27/27` tests (`vitest`), and Vite production build pass. All external AI providers are mocked in automated tests.
- **Proposed Future Schema Hardening (`003_composite_ownership_fks.sql`, Not Applied):** Child tables (`messages`, `runs`, `media_uploads`, `artifacts`, `generated_assets`) currently reference `conversations(id)` and `users(id)` via separate foreign keys while application SQL enforces `user_id` ownership checks. A future migration can add `UNIQUE (id, user_id)` on `conversations` and replace child `conversation_id` FKs with composite `FOREIGN KEY (conversation_id, user_id) REFERENCES conversations(id, user_id) ON DELETE CASCADE` (after auditing existing rows for zero cross-user mismatches). Not created or executed.
- **Phase I Real Neon Staging Regression Verification (`creativeflow-staging`, `neondb`, PostgreSQL `18.7`, Staging Only):**
  - Executed using `backend/.env.staging.local` (`sslmode=verify-full`, `{ rejectUnauthorized: true }`, `0` SSL warnings, `AUTO_MIGRATE=false`, blank AI keys, mocked AI services) with `schema_migrations` unchanged (`001_initial_schema.sql`, `002_audit_hardening.sql`).
  - Verified `PostgresAuthStore.syncEvaluatorAccounts` (bcrypt outside transactions, advisory lock `creativeflow:evaluator_sync:v1`, username rename preserving `id` and session, password-change and disablement revocation, `409 EVALUATOR_ID_CONFLICT`, and two independent OS processes serializing cleanly with `977ms` / `993ms` lock waits and `1` resulting user row).
  - Verified `PostgresConversationStore.delete()` (`BEGIN`, `SET LOCAL statement_timeout = 30000`, `ROLLBACK` on forbidden/not_found, `COMMIT` on owner delete, full FK cascade across child tables, and `usage_ledger.conversation_id = NULL`).
  - Verified cross-instance reservation protection across two independent PostgreSQL pools (`429 CONCURRENT_GENERATION_LIMIT` on `POST /api/responses/:id/answer` against another pool's active reservation with `0` duplicate rows, `904ms` `quota:` advisory-lock wait without deadlocks, `200` after release, and ignoring `10 min`-old stale reservations).
  - Verified FK-safe cleanup leaving **`0` temporary rows** across all 9 data tables; no production database or AI inference service was accessed.
- **Phase K6 → K6.1 → K6.2 Real Neon Staging Verification (`creativeflow-staging`, `neondb`, PostgreSQL `18.7`, Staging Only):**
  - Phase K6 initially identified two defects on staging: `K6-C1/C3` (local `fal_edit_resp_*` reconciliation gated behind `hasFalKey()`) and `K6-D` (stale `submitting` snapshot overwriting `submitted` and erasing `falRequestId`).
  - Phase K6.1 fixed both defects in `conversations.ts`, `postgresStore.ts`, and `sessionStore.ts` with offline regression tests (`66/66` backend, `27/27` frontend).
  - Phase K6.2 re-verified both fixes against `creativeflow-staging` / `neondb` (`TLSv1.3` / `TLS_AES_256_GCM_SHA384`, `verify-full` server certificate verified, `AUTO_MIGRATE=false`, blank provider credentials, mocked providers, `schema_migrations` unchanged): **`49/49` checks passed**, including local `?sync=true` reconciliation without `FAL_KEY` (with remote sync still gated), `6/6` dual-pool concurrent race trials retaining `submitted` and `falRequestId`, forward transitions, transaction/ownership rollbacks, quota protection (`0` provider POST/poll/retrieve/upload calls), and exact-ID transactional cleanup back to `0` rows across all 9 data tables.
- **Phase K6.3 Audit, K6.4 Dependency Review & K6.5 Zod Remediation:**
  - K6.3 independent read-only audit returned `READY FOR CODE FREEZE WITH WARNINGS` (`0` Critical/High code defects).
  - K6.4 `npm audit` reported `0` vulnerabilities in `frontend` and `1` High production advisory in `backend`: `zod@3.25.76` (`GHSA-mrhx-c7xc-m3w5`, CWE-770, fix `zod@4.6.7`).
  - K6.5 upgraded backend `zod` from `3.25.76` to `4.6.7` (single resolved copy in `backend/package-lock.json`, no `zod/v3` imports), migrated schemas to native Zod 4 APIs (`ZodType`, `z.uuid()`, `z.flattenError()`), added explicit bounds on `answers` (`<= 20`), `selectedOptionIds` (`<= 20`), identifier strings (`<= 128`), and `EVALUATOR_ACCOUNTS_JSON` (`<= 100`) alongside existing `attachments` (`<= 4`), verified Zod 4.6.7 `capSize` early rejection before element parsing via execution-counter tests (`68/68` backend, `27/27` frontend), and confirmed **`0` vulnerabilities** in both backend and frontend `npm audit --omit=dev` and `npm audit`.
- **Retained Limitations & Unverified Production Items:**
  - Rate limiting (`MemoryStore`), `inFlightLiveTracker`, and `uploadTracker` are single-instance only (not suitable for multi-instance scaling without a shared store).
  - Uploads (`15 MiB` image / `5 MiB` default video / `2` concurrent video) and Cloudflare outputs are buffered in memory before PostgreSQL `BYTEA` storage rather than streamed to object storage.
  - Stateless signed media URLs (`MEDIA_URL_TTL_SECONDS=300` default) remain valid until expiry even after logout/session revocation.
  - Video Studio is V2 / Coming Soon (`403 FAL_VIDEO_NOT_AUTHORIZED`); only the six authorized fal.ai image models are enabled.
  - Cloudflare `@cf/black-forest-labs/flux-1-schnell` is a stateless text-to-image fallback only.
  - Automatic remote fal queue status polling by `falRequestId` is not implemented; interrupted `submitted` runs fail closed as `FAL_SUBMISSION_UNCERTAIN`.
  - Production deployment, production Neon migrations, and live Render/Vercel dashboard configuration & evaluator credential verification remain pending and **unverified**.
