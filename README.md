# CreativeFlow AI — AI Creative Agent

> A conversational AI creative studio built for the **GoStudio.ai Product Engineering Intern** assignment. It combines the official **fal Agent SDK**, **Cloudflare Workers AI**, evaluator-only authentication, and **Neon PostgreSQL** persistence.

## Live Links & Repository

- **GitHub Repository:** https://github.com/Hithashree03-hs/creativeflow-ai
- **Frontend (Vercel):** https://creativeflow-ai-ecru.vercel.app
- **Backend (Render):** https://creativeflow-ai-9gef.onrender.com
- **Backend Health Endpoint:** https://creativeflow-ai-9gef.onrender.com/api/health

**Deployment Status:** CreativeFlow AI is deployed on Vercel (frontend) and Render (backend). The deployed application includes evaluator authentication, PostgreSQL persistence, security protections, Demo Mode, and live image-generation integration.

---

## 1. Project Overview

CreativeFlow AI is a conversational AI creative studio where users can describe visual ideas using natural language and generate or edit images through an interactive chat interface.

The application provides a dark-first studio interface, authenticated evaluator access, live generation progress through Server-Sent Events (SSE), inline media previews, image uploads, follow-up editing, and downloadable generated assets.

### Key Features

- **Conversational AI Interface:** Describe creative ideas using natural-language prompts.
- **AI Image Generation:** Generate images through configured AI provider integrations.
- **Image Editing:** Upload an image or use a previous output as input for editing workflows.
- **Cloudflare Workers AI:** Working live text-to-image generation using `@cf/black-forest-labs/flux-1-schnell`.
- **fal Agent SDK Integration:** Configured integration with six authorized image-generation and editing endpoints.
- **Live Progress Updates:** Stream generation progress through Server-Sent Events.
- **Demo Mode:** An explicitly simulated walkthrough using bundled sample assets without making external AI-provider calls.
- **Evaluator Authentication:** Restricted evaluator login without public registration.
- **Usage Controls:** Daily live-generation quotas, rate limits, and concurrency protection.
- **Persistent Storage:** Neon PostgreSQL for users, sessions, conversations, messages, runs, uploads, and generated assets.
- **Secure Media Access:** Signed media URLs and ownership-verified downloads.

### Version 1 — Implemented

Version 1 focuses on the core AI image-generation experience:

- Conversational creative studio.
- Text-to-image generation.
- Image editing workflow.
- Cloudflare Workers AI integration.
- fal Agent SDK integration and authorized model configuration.
- Live and Demo execution modes.
- Evaluator authentication.
- PostgreSQL persistence.
- Usage quotas and security protections.
- Image previews and downloads.

### Version 2 — Coming Soon

Version 2 is planned to extend the studio with:

- Live AI video generation.
- Video editing workflows.
- Expanded creative workflows.
- Additional media-generation capabilities.
- Improved project and media management.

**Current scope:** Live image-generation functionality is available. Video generation is not enabled with the current GoStudio provider authorization.

---

## 2. Architecture Overview

CreativeFlow AI follows a frontend-backend architecture.

```text
                    USER
                     |
                     v
          React Conversational Studio
                     |
                     v
             Express Backend API
                     |
          +----------+-----------+
          |          |           |
          v          v           v
       fal SDK   Cloudflare   Demo Agent
          |          |           |
          v          v           v
       fal.ai    Workers AI   Sample Assets
          |          |
          +----------+
                     |
                     v
              Media Processing
                     |
                     v
              Neon PostgreSQL
```

### Frontend

The frontend provides the conversational interface, authentication screen, prompt composer, media previews, editing interactions, and generation-status updates.

### Backend

The Express backend handles authentication, AI-provider integration, usage limits, request validation, media processing, persistence, and secure asset delivery.

### Database

Neon PostgreSQL stores application data, including evaluator accounts, sessions, conversations, messages, generation runs, uploads, and generated assets.

See [`docs/architecture.md`](docs/architecture.md) for additional architecture and implementation details.

---

## 3. Technology Stack

| Layer | Technologies |
|---|---|
| Frontend | React 19, TypeScript, Vite 6 |
| Styling | Tailwind CSS v4 |
| Backend | Node.js, Express 4, TypeScript |
| Validation | Zod |
| AI Image Generation | fal Agent SDK, Cloudflare Workers AI |
| Database | Neon PostgreSQL |
| Authentication | bcrypt, secure session tokens |
| Real-time Updates | Server-Sent Events (SSE) |
| Testing | Node.js Test Runner, Vitest, React Testing Library |
| Frontend Hosting | Vercel |
| Backend Hosting | Render |

---

## 4. Authorized fal Image Models

The backend maintains a runtime allowlist for the six image endpoints authorized for this assignment.

### Text-to-Image

| Model Endpoint | Configuration |
|---|---|
| `fal-ai/flux/schnell` | Default |
| `fal-ai/flux/dev` | Optional |
| `google/nano-banana-2.1` | Optional |
| `openai/gpt-image-2` | Optional |

### Image Editing

| Model Endpoint | Configuration |
|---|---|
| `google/nano-banana-2.1/edit` | Default |
| `openai/gpt-image-2/edit` | Optional |

Model selection and runtime execution are restricted to these authorized endpoints.

The application also includes upfront pricing disclosures and single-attempt submission handling for editing requests.

**Provider access note:** The fal Agent SDK integration is configured, but the current GoStudio-provided FAL key encounters an HTTP 403 account-locked response during authentication verification. Therefore, successful live generation through all six FAL endpoints has not been claimed.

Cloudflare Workers AI is the working live image-generation option in the deployed application.

---

## 5. AI Provider Integration

### Cloudflare Workers AI

The application supports live text-to-image generation through:

`@cf/black-forest-labs/flux-1-schnell`

Cloudflare is available as a working live image-generation option.

The integration uses server-side credentials and persists generated assets in PostgreSQL.

### fal Agent SDK

The application integrates the official `@fal-ai/client` package and configures the six authorized image-generation and editing endpoints listed above.

The backend includes:

- Runtime model allowlist enforcement.
- Server-side API-key handling.
- Generation and editing workflows.
- Progress and status handling.
- Single-attempt queue submission for editing.
- Approval and cancellation handling.
- Error handling and recovery protections.

**Current limitation:** FAL authentication currently returns `HTTP 403 – Account is locked`. Provider-side resolution is required before live FAL inference can be verified again.

The FAL key is stored as a server-side environment variable and is never exposed through frontend variables or committed to the repository.

---

## 6. Demo Mode and Live Mode

CreativeFlow AI supports two clearly separated execution modes.

### Demo Mode

- Uses locally bundled sample assets.
- Provides an interactive simulated walkthrough.
- Does not call fal.ai or Cloudflare AI.
- Does not consume external AI-provider credits or neurons.
- Clearly labels generated sample content.

### Live Mode

- Sends requests to configured live AI providers.
- Displays actual provider responses and generation progress.
- Applies authentication, quotas, and usage controls.
- Does not silently substitute simulated Demo Mode output when a provider fails.

This separation ensures that users can explore the application without accidentally triggering external AI-provider requests.

---

## 7. Local Development

### Prerequisites

- Node.js `>=22.0.0`
- npm `10.x`
- PostgreSQL or a Neon PostgreSQL database (optional for local development; required for production).
- Provider credentials for live AI generation.

### Step 1: Clone the Repository

```bash
git clone https://github.com/Hithashree03-hs/creativeflow-ai.git
cd creativeflow-ai
```

### Step 2: Configure the Backend

```bash
cd backend
npm install
cp .env.example .env
```

Generate a bcrypt password hash for a local evaluator account:

```bash
npm run hash-password
```

Configure the required variables in `backend/.env`.

### Step 3: Configure the Frontend

Open another terminal:

```bash
cd frontend
npm install
```

Create `frontend/.env` and configure:

```env
VITE_API_BASE_URL=http://localhost:3001/api
```

### Step 4: Configure Database Migrations

When using PostgreSQL locally, configure `DATABASE_URL` in the backend environment and run:

```bash
cd backend
npm run migrate
```

If `DATABASE_URL` is omitted in local development, the backend can use volatile in-memory storage.

### Step 5: Start the Application

Start the backend:

```bash
cd backend
npm run dev
```

Start the frontend in a separate terminal:

```bash
cd frontend
npm run dev
```

Local development URLs:

- Frontend: http://127.0.0.1:5174
- Backend: http://localhost:3001

---

## 8. Environment Variables

Credentials must remain on the server. Never commit `.env` files, API keys, passwords, or production secrets.

### Backend Environment

| Variable | Description |
|---|---|
| `NODE_ENV` | Application environment |
| `PORT` | Backend port |
| `TRUST_PROXY` | Proxy configuration |
| `FRONTEND_ORIGIN` | Allowed frontend origins |
| `DATABASE_URL` | PostgreSQL connection URL |
| `DATABASE_SSL` | Database SSL configuration |
| `AUTO_MIGRATE` | Controls automatic migrations |
| `AUTH_SECRET` | Server-side signing secret |
| `EVALUATOR_ACCOUNTS_JSON` | Evaluator account configuration |
| `SESSION_TTL_HOURS` | Session lifetime |
| `MEDIA_URL_TTL_SECONDS` | Signed media URL lifetime |
| `BCRYPT_ROUNDS` | Password hashing cost |
| `RATE_LIMIT_LOGIN_MAX` | Login rate limit |
| `RATE_LIMIT_API_MAX` | API rate limit |
| `RATE_LIMIT_GENERATION_MAX` | Generation rate limit |
| `MAX_CONCURRENT_LIVE_RUNS_PER_USER` | Concurrent live-run limit |
| `DAILY_LIVE_GENERATION_LIMIT` | Daily live-generation quota |
| `MAX_USER_UPLOAD_STORAGE_BYTES` | Per-user upload storage limit |
| `FAL_KEY` | Server-side fal API key |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID |
| `CLOUDFLARE_API_TOKEN` | Cloudflare Workers AI token |
| `REQUEST_TIMEOUT_MS` | HTTP/SSE request timeout |

### Frontend Environment

| Variable | Description |
|---|---|
| `VITE_API_BASE_URL` | Backend API base URL |

Production frontend configuration:

```env
VITE_API_BASE_URL=https://creativeflow-ai-9gef.onrender.com/api
```

### Security Notes

- Keep all provider credentials on the backend.
- Do not use `VITE_` variables for secrets.
- Never commit actual evaluator passwords or API keys.
- Use bcrypt hashes for evaluator passwords.
- Configure production environment variables through the hosting dashboards.

---

## 9. Database Migrations

Database migrations are maintained in:

```text
backend/migrations/
├── 001_initial_schema.sql
└── 002_audit_hardening.sql
```

### Migration 001 — Initial Schema

Creates the core application tables:

- `users`
- `sessions`
- `conversations`
- `messages`
- `runs`
- `media_uploads`
- `artifacts`
- `generated_assets`
- `usage_ledger`
- `schema_migrations`

### Migration 002 — Audit Hardening

Adds usage-ledger status tracking, supporting constraints and indexes, and `runs.pending_edit_json` for editing-workflow state persistence.

The migration runner uses transaction-scoped advisory locking, deterministic migration ordering, and transaction timeouts.

---

## 10. Security Highlights

Security and reliability are important parts of the implementation.

The application includes:

- Evaluator-only authentication with no public signup.
- bcrypt password hashing.
- SHA-256 hashed session tokens stored in PostgreSQL.
- Session revocation on logout and account changes.
- User ownership checks for conversations, runs, uploads, and generated assets.
- Origin/Referer validation for cookie-authenticated logout.
- Rate limiting and usage quotas.
- Concurrent live-generation protection.
- Signed media URLs with expiration.
- Secure media downloads and URL validation.
- Upload size restrictions and file validation.
- Strict Content Security Policy and security headers.
- CORS restrictions.
- PostgreSQL transaction timeouts and advisory locking.
- Secret and sensitive URL redaction in logs.
- Explicit separation between Demo Mode and Live Mode.

---

## 11. Testing and Verification

### Automated Test Results

The following automated checks have passed:

| Test Category | Result |
|---|---|
| Backend TypeScript Typecheck | PASS |
| Backend Production Build | PASS |
| Backend Tests | **71/71 passed** |
| Frontend TypeScript Typecheck | PASS |
| Frontend Tests | **31/31 passed** |
| Frontend Production Build | PASS |

The automated tests use isolated test environments and mocked AI-provider responses. They do not establish successful live inference for every provider or model.

### Database Staging Verification

The application was also tested against a separate Neon staging database.

The verification covered:

- PostgreSQL connection and TLS validation.
- Evaluator account synchronization.
- Session and ownership protections.
- Transactional deletion.
- Usage quota reservations.
- Concurrent operations.
- Editing-workflow recovery.
- Monotonic state transitions.
- Database cleanup and rollback protections.

The Phase K6.2 verification completed **49/49 checks successfully**.

### Security and Dependency Verification

The project includes security remediation and dependency checks, including:

- Zod 4 migration.
- Bounded input-array validation.
- Identifier length restrictions.
- Security regression tests.
- Dependency audit remediation.

The documented K6.5 verification reported zero vulnerabilities in the backend and frontend npm audits at that time.

---

## 12. Deployment Configuration

### Frontend — Vercel

- Repository: GitHub
- Root directory: `frontend`
- Build output: `dist/`
- Build system: Vite
- Environment variable: `VITE_API_BASE_URL`

### Backend — Render

- Repository: GitHub
- Root directory: `backend`
- Build command: `npm ci && npm run build`
- Start command: `npm start`
- Health-check endpoint: `/api/health`

Configure the backend production environment variables through the Render dashboard, including:

- `DATABASE_URL`
- `AUTH_SECRET`
- `EVALUATOR_ACCOUNTS_JSON`
- `FRONTEND_ORIGIN`
- `FAL_KEY`
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`

### Live Application

- Frontend: https://creativeflow-ai-ecru.vercel.app
- Backend: https://creativeflow-ai-9gef.onrender.com

---

## 13. Known Limitations

1. **FAL account access:** The current GoStudio-provided FAL key encounters an HTTP 403 account-locked response during authentication verification. Provider-side resolution is required. Cloudflare Workers AI remains the working live image-generation option.

2. **Video generation:** Video Studio is planned for Version 2. Live video generation and editing are not authorized with the current provider key. Demo Mode can show bundled sample video previews.

3. **Single-instance in-memory controls:** Certain in-memory rate-limit and tracking mechanisms are designed for the current single-instance deployment. Multi-instance scaling would require shared coordination.

4. **Editing recovery:** Interrupted submitted editing requests fail closed when their final remote status cannot be confirmed. Automatic remote queue-status polling by a preserved request ID is not implemented.

5. **Media storage:** Uploaded files and generated assets are stored using PostgreSQL `BYTEA` rather than an external object-storage service.

6. **Signed media URLs:** Signed URLs remain valid until their configured expiry, even after a user session is revoked.

7. **Cloudflare integration:** Cloudflare Workers AI currently provides text-to-image generation through the configured FLUX Schnell model. It is not a live video-generation provider in this application.

---

## 14. Future Enhancements

Potential improvements for future versions include:

- Live video generation and editing.
- Additional authorized media providers.
- Advanced prompt workflows.
- Improved asset and project organization.
- Shared storage and distributed rate limiting for multi-instance deployment.
- Expanded creative editing capabilities.

---

## 15. Project Structure

```text
creativeflow-ai/
├── frontend/
│   ├── src/
│   │   ├── components/
│   │   ├── config/
│   │   ├── hooks/
│   │   ├── pages/
│   │   ├── services/
│   │   ├── styles/
│   │   ├── types/
│   │   └── test/
│   └── vercel.json
│
├── backend/
│   ├── migrations/
│   ├── src/
│   │   ├── config/
│   │   ├── db/
│   │   ├── middleware/
│   │   ├── routes/
│   │   ├── scripts/
│   │   ├── services/
│   │   ├── types/
│   │   └── utils/
│   ├── assets/
│   └── test/
│
├── docs/
│   ├── architecture.md
│   └── product-writeup.md
│
├── render.yaml
└── README.md
```

---

## 16. Assignment Submission

**Project:** CreativeFlow AI — AI Creative Agent

**Assignment:** GoStudio.ai Product Engineering Intern

**Repository:** https://github.com/Hithashree03-hs/creativeflow-ai

**Live Application:** https://creativeflow-ai-ecru.vercel.app

**Backend:** https://creativeflow-ai-9gef.onrender.com

The project demonstrates a conversational AI creative studio with image-generation workflows, provider integrations, secure evaluator authentication, persistent storage, usage controls, and isolated Demo and Live execution modes.

The implementation prioritizes a functional Version 1 image-generation experience while documenting video generation and editing as future Version 2 capabilities.

---

**Developed as part of the GoStudio.ai Product Engineering Intern assignment.**
