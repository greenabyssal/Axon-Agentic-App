# AgentApp v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build **AgentApp v1**, a localhost-first AI crypto signal analyzer with BYO LLM provider profiles, toggleable `SKILL.md` instruction skills, real-time Telegram MTProto monitoring + manual CA scanning, Dexscreener enrichment, and a streaming 3-panel React dashboard.

**Architecture:** An `npm workspaces` TypeScript monorepo (`packages/shared`, `apps/server`, `apps/web`). The Node.js Fastify backend uses built-in `node:sqlite` for persistence, an AES-256-GCM local vault for secrets, GramJS (`telegram`) for real-time MTProto monitoring, unified streaming adapters for OpenAI-compatible/Anthropic/Gemini APIs, and pushes live updates over WebSocket to a React + Vite + Tailwind UI served from `127.0.0.1:3456`.

**Tech Stack:** Node.js 26 (`node:sqlite`, `node:test`, `node:crypto`), TypeScript 5, Fastify 5 (`@fastify/websocket`, `@fastify/static`, `@fastify/multipart`), Zod, `telegram` (GramJS), React 19, Vite 6, Tailwind CSS, `lucide-react`, `react-markdown`.

**Spec:** [2026-11-29-agentapp-v1-design.md](file:///d:/AI%20Agent/AgentApp/docs/superpowers/specs/2026-11-29-agentapp-v1-design.md)

## Global Constraints

- Server binds strictly to `127.0.0.1` (`PORT` default `3456`) so LAN/Wi-Fi peers cannot reach the dashboard.
- Never log, commit, or return raw `apiKey`, `telegramApiHash`, `telegramSession`, or `.master.key`; return masked previews (`sk-••••1234`) and redact known secrets/Bearer tokens from error messages.
- Zero on-chain signing in v1; no private keys or seed phrases stored or handled anywhere.
- `SKILL.md` skills are strictly instruction-only markdown prompts; never execute scripts or external code referenced inside imported skills.
- No anti-bot or CAPTCHA bypass; only official Dexscreener public APIs and user-authenticated Telegram MTProto sessions.
- `node_modules/`, `dist/`, `.env`, and `data/` must be gitignored.

## Review Focus

1. **Custom LLM `baseUrl` & split-chunk SSE streaming:** Trailing slashes, `/v1` already present vs omitted, and JSON frames split across TCP chunks must normalize cleanly and never leak API keys on 401/500 errors (pinned in Task 4).
2. **Multi-address Telegram recap posts & Solana Base58 false positives:** A message containing multiple CAs or a dev wallet must yield at most 1 primary target (`dexscreener.com` URL > first EVM `0x` > first valid Solana Base58), ignoring URLs/random tokens (pinned in Task 5).
3. **`Auto-Analyze` OFF / missing LLM profile vs pre-filter rejection:** Incoming Telegram hits when `Auto-Analyze` is OFF or no active LLM exists must still fetch Dexscreener and land as `pending` (with manual `Analyze`), whereas liquidity/age filter failures land as `filtered_out` (with `Force Analyze`), and manual scans bypass filters (pinned in Task 7).
4. **Unsafe `SKILL.md` imports & slug traversal:** Importing `../../evil`, missing frontmatter, non-HTTPS URLs, or `>100KB` payloads must fail with 400 validation errors without touching files outside `data/skills/` (pinned in Task 6).
5. **Secret redaction in REST responses & error strings:** `GET /api/llm-profiles` and upstream LLM/Telegram errors must never contain raw secrets or `Bearer <key>` strings (pinned in Task 2, Task 3, Task 4).

---

## File Structure

- `package.json`, `tsconfig.base.json`, `.gitignore`, `.env.example`, `start.bat`, `README.md` — Root workspace, build/test scripts, Windows launcher.
- `packages/shared/src/schemas.ts`, `packages/shared/src/ws.ts`, `packages/shared/src/index.ts` — Shared Zod schemas, inferred TS types, WebSocket event union.
- `apps/server/src/storage/vault.ts` — AES-256-GCM secret vault (`data/secrets.enc.json` + `data/.master.key`), `maskSecret`, `redactSecrets`.
- `apps/server/src/storage/db.ts` — `node:sqlite` schema DDL & typed repository methods.
- `apps/server/src/ws/hub.ts` — WebSocket client registry & typed broadcast helper.
- `apps/server/src/llm/normalize.ts`, `apps/server/src/llm/adapters.ts` — Base URL normalization, SSE frame parser, streaming adapters for OpenAI-compatible, Anthropic, Gemini, and connection ping.
- `apps/server/src/crypto/extractor.ts`, `apps/server/src/crypto/dexscreener.ts` — Single-target CA/URL extraction and Dexscreener API client + normalizer.
- `apps/server/src/skills/manager.ts` — `SKILL.md` YAML frontmatter parser, starter skill seeding, safe URL importer, `buildSystemPrompt`, AI skill drafter.
- `apps/server/src/pipeline/orchestrator.ts` — Dedupe cache, tool-step persistence, filter evaluation, streaming LLM analysis, verdict parsing, abort registry, follow-up chat.
- `apps/server/src/telegram/service.ts` — GramJS MTProto auth state machine, session persistence, dialog list, watchlist filter, `NewMessage` listener.
- `apps/server/src/routes/settings.ts`, `skills.ts`, `signals.ts`, `telegram.ts` — Fastify REST route plugins.
- `apps/server/src/app.ts`, `apps/server/src/index.ts` — Fastify app factory (injectable for tests) & server entrypoint (`127.0.0.1:3456`).
- `apps/web/src/...` — Vite + React + Tailwind 3-panel UI (`TopBar`, `SignalFeed`, `AgentStream`, `TokenContext`, `SettingsModal`) + WS hook + typed API client.

---

### Task 1: Monorepo Scaffold, Git Init & Shared Contracts

**Files:**
- Create: `.gitignore`, `.env.example`, `package.json`, `tsconfig.base.json`
- Create: `packages/shared/package.json`, `packages/shared/tsconfig.json`, `packages/shared/src/schemas.ts`, `packages/shared/src/ws.ts`, `packages/shared/src/index.ts`
- Test: `packages/shared/test/schemas.test.ts`

**Interfaces:**
- Produces: Zod schemas & TS types `LlmProviderType`, `LlmProfilePublic`, `LlmProfileInput`, `FilterSettings`, `DexscreenerSnapshot`, `SignalStatus`, `SignalVerdict`, `SignalRecord`, `ToolRunRecord`, `ChatMessageRecord`, `SkillRecord`, `TelegramAuthState`, `WsEvent`.

- [ ] **Step 1: Initialize Git and root workspace files**
  Run `git init` in `d:\AI Agent\AgentApp`. Create `.gitignore` (ignoring `node_modules`, `dist`, `.env`, `data/`, `*.tsbuildinfo`), `.env.example` (`HOST=127.0.0.1`, `PORT=3456`, `DATA_DIR=./data`), `tsconfig.base.json` (`ES2023`, `NodeNext`, `strict: true`), and root `package.json` with `workspaces: ["packages/*", "apps/*"]` and scripts (`dev`, `build`, `start`, `test`, `typecheck`).

- [ ] **Step 2: Write failing shared schema tests**
  In `packages/shared/test/schemas.test.ts`, test `LlmProfileInputSchema` (validates `openai-compatible` / `anthropic` / `google-gemini`, rejects invalid URL), `FilterSettingsSchema` (applies defaults: `autoAnalyze: true`, `dedupeMinutes: 15`, `minLiquidityUsd: 0`, `minVolume24hUsd: 0`, `maxPairAgeHours: 0`), and `WsEventSchema` (discriminates `signal:created`, `chat:chunk`, `telegram:status`).

- [ ] **Step 3: Run test to verify it fails**
  Run: `node --experimental-strip-types --test packages/shared/test/schemas.test.ts`
  Expected: FAIL (`Cannot find module '../src/index.js'` or missing `zod`).

- [ ] **Step 4: Install workspace dependencies & implement `packages/shared`**
  Install `zod` in `packages/shared` and `typescript` + `tsx` at root. Implement `packages/shared/src/schemas.ts`, `packages/shared/src/ws.ts`, and `packages/shared/src/index.ts` exporting all schemas and inferred types.

- [ ] **Step 5: Run tests & typecheck**
  Run: `npm test --workspace=@agentapp/shared && npm run typecheck --workspace=@agentapp/shared`
  Expected: PASS (all schema assertions pass, 0 TS errors).

- [ ] **Step 6: Commit**
  ```bash
  git add .gitignore .env.example package.json tsconfig.base.json packages/shared package-lock.json
  git commit -m "chore: scaffold monorepo and shared Zod contracts"
  ```

---

### Task 2: SQLite Store (`node:sqlite`) & Encrypted Secret Vault

**Files:**
- Create: `apps/server/package.json`, `apps/server/tsconfig.json`, `apps/server/src/storage/vault.ts`, `apps/server/src/storage/db.ts`
- Test: `apps/server/test/storage.test.ts`

**Interfaces:**
- Consumes: `@agentapp/shared` types (`LlmProfileInput`, `FilterSettings`, `SignalRecord`, `ToolRunRecord`, `ChatMessageRecord`).
- Produces:
  - `SecretVault` (`getLlmKey`, `setLlmKey`, `deleteLlmKey`, `getTelegramSecrets`, `setTelegramSecrets`, `clearTelegramSecrets`, `getAllKnownSecrets`)
  - `maskSecret(raw: string | undefined): string | null`
  - `redactSecrets(text: string, secrets: string[]): string`
  - `AppDatabase` class wrapping `DatabaseSync` with `migrate()`, `profiles`, `filters`, `telegram`, `signals`, `toolRuns`, `chatMessages`, `skills` repository methods.

- [ ] **Step 1: Write failing storage & vault tests**
  In `apps/server/test/storage.test.ts` (using a temp directory per test):
  - `vault` persists LLM key & Telegram secrets encrypted on disk (`secrets.enc.json` does NOT contain plaintext key), reloads cleanly with `.master.key`, `maskSecret("sk-proj-1234567890")` returns `"sk-p••••7890"`, `redactSecrets("Error Bearer sk-secret-999", ["sk-secret-999"])` strips both known secrets and `Bearer ...` tokens.
  - `AppDatabase` creates tables idempotently, enforces `UNIQUE(source_type, source_channel_id, source_message_id)` for Telegram signals (rejecting/returning existing on duplicate message ID while allowing multiple `manual` signals), and cascades or queries `toolRuns` + `chatMessages` cleanly.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test apps/server/test/storage.test.ts`
  Expected: FAIL (`Cannot find module`).

- [ ] **Step 3: Implement `vault.ts` and `db.ts`**
  Implement AES-256-GCM encryption/decryption in `apps/server/src/storage/vault.ts` and `DatabaseSync` DDL + prepared statements in `apps/server/src/storage/db.ts`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test apps/server/test/storage.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/package.json apps/server/tsconfig.json apps/server/src/storage apps/server/test/storage.test.ts
  git commit -m "feat(server): add node:sqlite persistence and AES-256-GCM secret vault"
  ```

---

### Task 3: Fastify Server Skeleton, Settings Routes & WebSocket Hub

**Files:**
- Create: `apps/server/src/ws/hub.ts`, `apps/server/src/routes/settings.ts`, `apps/server/src/app.ts`, `apps/server/src/index.ts`
- Test: `apps/server/test/settings-routes.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `SecretVault`, `maskSecret`, `@agentapp/shared`.
- Produces:
  - `WsHub` (`register(socket)`, `broadcast(event: WsEvent)`)
  - `buildApp(deps)` returning configured `FastifyInstance`
  - Endpoints: `GET /api/health`, `GET/POST/PUT/DELETE /api/llm-profiles`, `POST /api/llm-profiles/:id/activate`, `GET/PUT /api/filters`.

- [ ] **Step 1: Write failing route integration tests**
  In `apps/server/test/settings-routes.test.ts`, use `buildApp` + `app.inject()`:
  - `POST /api/llm-profiles` saves profile + stores raw API key in vault; response and subsequent `GET /api/llm-profiles` return `hasApiKey: true` and `apiKeyPreview: "sk-t••••5678"` without ever containing the raw key anywhere in serialized JSON.
  - `PUT /api/filters` updates `autoAnalyze` and `minLiquidityUsd` and persists across calls.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test apps/server/test/settings-routes.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Install Fastify packages & implement hub, routes, app**
  Install `fastify`, `@fastify/websocket`, `@fastify/static`, `@fastify/multipart` in `apps/server`. Implement `ws/hub.ts`, `routes/settings.ts`, `app.ts` (registering WS `/ws`, API routes, and optional static serving from `apps/web/dist`), and `index.ts` (binding `HOST=127.0.0.1`, `PORT=3456`).

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test apps/server/test/settings-routes.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/package.json apps/server/src/ws apps/server/src/routes/settings.ts apps/server/src/app.ts apps/server/src/index.ts apps/server/test/settings-routes.test.ts package-lock.json
  git commit -m "feat(server): add Fastify app, WebSocket hub, and masked settings routes"
  ```

---

### Task 4: BYO LLM Adapters & Connection Test Endpoint

**Files:**
- Create: `apps/server/src/llm/normalize.ts`, `apps/server/src/llm/adapters.ts`, `apps/server/src/llm/client.ts`
- Modify: `apps/server/src/routes/settings.ts` (add `POST /api/llm-profiles/:id/test`)
- Test: `apps/server/test/llm.test.ts`

**Interfaces:**
- Consumes: `LlmProfileRecord`, `SecretVault`, `redactSecrets`.
- Produces:
  - `normalizeOpenAiBaseUrl(baseUrl: string): string`
  - `streamCompletion(params: { profile, apiKey, systemPrompt, messages, signal, onChunk, fetchImpl? }): Promise<{ fullText: string }>`
  - `testLlmConnection(params: { profile, apiKey, fetchImpl? }): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }>`

- [ ] **Step 1: Write failing LLM adapter tests**
  In `apps/server/test/llm.test.ts`:
  - `normalizeOpenAiBaseUrl`: `"https://api.openai.com"` -> `"https://api.openai.com/v1/chat/completions"`, `"https://openrouter.ai/api/v1/"` -> `"https://openrouter.ai/api/v1/chat/completions"`, `"http://localhost:11434/v1"` -> `"http://localhost:11434/v1/chat/completions"`.
  - Mocked `fetch` returning split-chunk SSE (`data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n` split mid-JSON across two `Uint8Array` chunks) streams `"Hello"` cleanly for OpenAI-compatible, Anthropic (`content_block_delta`), and Gemini (`candidates[0].content.parts[0].text`).
  - Upstream HTTP 401 body echoing `"Invalid key sk-secret-abc"` is redacted in thrown error via `redactSecrets`.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test apps/server/test/llm.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `normalize.ts`, `adapters.ts`, `client.ts`, and `/test` route**
  Implement URL normalization, incremental SSE line decoder (`TextDecoder({ stream: true })`), AbortController pass-through, secret redaction on errors, and `POST /api/llm-profiles/:id/test` (15s timeout, `Say "OK"`).

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test apps/server/test/llm.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/src/llm apps/server/src/routes/settings.ts apps/server/test/llm.test.ts
  git commit -m "feat(server): implement BYO LLM streaming adapters and connection tester"
  ```

---

### Task 5: Token Extractor & Dexscreener Client

**Files:**
- Create: `apps/server/src/crypto/extractor.ts`, `apps/server/src/crypto/dexscreener.ts`
- Test: `apps/server/test/crypto.test.ts`

**Interfaces:**
- Consumes: `DexscreenerSnapshot` from `@agentapp/shared`.
- Produces:
  - `extractPrimaryTokenTarget(text: string): { kind: 'pair' | 'token'; address: string; chainHint: string | null } | null`
  - `fetchDexscreenerSnapshot(target: { kind: 'pair' | 'token'; address: string; chainHint: string | null }, fetchImpl?): Promise<DexscreenerSnapshot | null>`

- [ ] **Step 1: Write failing extractor & Dexscreener tests**
  In `apps/server/test/crypto.test.ts`:
  - Message with recap text + Dexscreener URL + EVM CA picks the Dexscreener URL (`kind: 'pair'` or `'token'`) as single primary target.
  - Message with multiple EVM or Solana addresses picks only the first valid CA.
  - Random 32–44 char URL paths, Base64 strings with `+/=`, or all-lowercase alphanumeric words are rejected (returns `null`).
  - `fetchDexscreenerSnapshot` selects the pair with highest `liquidity.usd` from a multi-pair response, returns `null` cleanly when `pairs: []` or `pairs: null`, and retries once on HTTP 429.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test apps/server/test/crypto.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `extractor.ts` and `dexscreener.ts`**
  Implement priority matching (Dexscreener URL > EVM `0x[a-fA-F0-9]{40}` > Solana Base58 with URL-stripping & casing/entropy check) and Dexscreener `tokens` / `pairs` fetcher with 10s timeout + 1 retry on 429.

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test apps/server/test/crypto.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/src/crypto apps/server/test/crypto.test.ts
  git commit -m "feat(server): add single-target token extractor and Dexscreener client"
  ```

---

### Task 6: Instruction Skills Manager (`SKILL.md`) & AI Skill Drafting

**Files:**
- Create: `apps/server/src/skills/manager.ts`, `apps/server/src/routes/skills.ts`
- Test: `apps/server/test/skills.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `streamCompletion`, `SecretVault`, `SkillRecord`.
- Produces:
  - `SkillsManager` (`seedDefaults()`, `listSkills()`, `saveSkill({ slug, rawMarkdown, source })`, `setEnabled(slug, enabled)`, `deleteSkill(slug)`, `importFromUrl(url, fetchImpl?)`, `draftSkillWithAi(description)`, `buildSystemPrompt(basePrompt: string): string`)
  - Endpoints: `GET /api/skills`, `POST /api/skills`, `PATCH /api/skills/:slug`, `DELETE /api/skills/:slug`, `POST /api/skills/import-url`, `POST /api/skills/draft`.

- [ ] **Step 1: Write failing skills manager & route tests**
  In `apps/server/test/skills.test.ts`:
  - `seedDefaults()` creates 2 starter skills (`memecoin-momentum`, `rug-risk-checklist`) in temp `data/skills/` when empty.
  - `saveSkill` rejects path traversal slugs (`../evil`, `a/b`) and missing/empty content; valid `SKILL.md` with YAML frontmatter (`name`, `description`) parses cleanly and `buildSystemPrompt(base)` appends only enabled skills under `## Active Skills`.
  - `importFromUrl` rejects non-`https://` URLs (`http://`, `file://`) and responses exceeding `100 * 1024` bytes.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test apps/server/test/skills.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `manager.ts` and `routes/skills.ts`**
  Implement strict `[a-z0-9-]+` slug validation + resolved path containment check inside `data/skills`, YAML frontmatter parser, starter skills, 100KB HTTPS text fetcher, `buildSystemPrompt`, and AI drafting endpoint (returns draft markdown without auto-saving).

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test apps/server/test/skills.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/src/skills apps/server/src/routes/skills.ts apps/server/test/skills.test.ts
  git commit -m "feat(server): add instruction-only SKILL.md manager and AI draft endpoint"
  ```

---

### Task 7: Analysis Orchestrator, Signal Routes & Follow-Up Chat

**Files:**
- Create: `apps/server/src/pipeline/orchestrator.ts`, `apps/server/src/routes/signals.ts`
- Modify: `apps/server/src/app.ts` (wire `SkillsManager`, `AnalysisOrchestrator`, `skillsRoutes`, `signalsRoutes`)
- Test: `apps/server/test/orchestrator.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `SecretVault`, `WsHub`, `extractPrimaryTokenTarget`, `fetchDexscreenerSnapshot`, `SkillsManager`, `streamCompletion`.
- Produces:
  - `AnalysisOrchestrator` (`ingestTelegramMessage`, `runManualScan`, `analyzeSignal`, `refreshMetrics`, `abortSignal`, `sendFollowUpChat`)
  - Endpoints: `GET /api/signals`, `GET /api/signals/:id`, `POST /api/signals/manual`, `POST /api/signals/:id/analyze`, `POST /api/signals/:id/refresh`, `POST /api/signals/:id/abort`, `POST /api/signals/:id/chat`.

- [ ] **Step 1: Write failing orchestrator & route tests**
  In `apps/server/test/orchestrator.test.ts` (mocking Dexscreener & LLM `fetch`):
  - Telegram message when `autoAnalyze === false` (or no active LLM profile) fetches Dexscreener, marks `prefilter_check` `skipped`, saves signal as `pending`, and broadcasts `signal:created`.
  - Telegram message when `autoAnalyze === true` and `liquidityUsd < minLiquidityUsd` saves signal as `filtered_out` with `filterReason` and does NOT call LLM; `POST /api/signals/:id/analyze` with `{ force: true }` runs LLM and updates verdict (`BULLISH` / `HIGH_RISK` / `NEUTRAL`).
  - Duplicate Telegram address within `dedupeMinutes` is skipped; `POST /api/signals/manual` bypasses dedupe & pre-filters.
  - `POST /api/signals/:id/chat` streams follow-up assistant reply using active skills + latest Dexscreener snapshot.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test apps/server/test/orchestrator.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `orchestrator.ts` and `routes/signals.ts`**
  Implement dedupe window check, tool run logging (`telegram_parse`/`manual_input`, `dexscreener_fetch`, `prefilter_check`, `llm_analyze`), verdict line extraction, `AbortController` map, and chat streaming over `WsHub`.

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test apps/server/test/orchestrator.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/src/pipeline apps/server/src/routes/signals.ts apps/server/src/app.ts apps/server/test/orchestrator.test.ts
  git commit -m "feat(server): add analysis pipeline orchestrator, signal routes, and follow-up chat"
  ```

---

### Task 8: Telegram MTProto Service (GramJS) & Auth Routes

**Files:**
- Create: `apps/server/src/telegram/service.ts`, `apps/server/src/routes/telegram.ts`
- Modify: `apps/server/src/app.ts`, `apps/server/src/index.ts` (auto-connect on boot if session exists)
- Test: `apps/server/test/telegram.test.ts`

**Interfaces:**
- Consumes: `AppDatabase`, `SecretVault`, `WsHub`, `AnalysisOrchestrator`.
- Produces:
  - `TelegramService` (`initFromSavedSession()`, `startAuth({ apiId, apiHash, phone })`, `submitCode(code)`, `submitPassword(password)`, `disconnect()`, `listDialogs()`, `setWatchlist(dialogIds)`, `getStatus()`)
  - Endpoints: `GET /api/telegram/status`, `POST /api/telegram/auth/start`, `POST /api/telegram/auth/code`, `POST /api/telegram/auth/password`, `POST /api/telegram/disconnect`, `GET /api/telegram/dialogs`, `PUT /api/telegram/watchlist`.

- [ ] **Step 1: Write failing Telegram service & route tests**
  In `apps/server/test/telegram.test.ts` (injecting a mock MTProto client factory):
  - `startAuth` -> transitions status to `awaiting_code`; `submitCode` needing 2FA -> transitions to `awaiting_password`; `submitPassword` -> transitions to `connected`, persists `telegramSession` in `SecretVault`, and masks `phone` in `GET /api/telegram/status`.
  - Incoming message from a watched `dialogId` calls `orchestrator.ingestTelegramMessage`, while messages from unwatched dialogs are ignored.
  - `disconnect()` clears session from vault and sets status `disconnected`.

- [ ] **Step 2: Run test to verify it fails**
  Run: `node --experimental-strip-types --test apps/server/test/telegram.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Install `telegram` (GramJS) & implement `service.ts` + `routes/telegram.ts`**
  Install `telegram` in `apps/server`. Implement promise-deferred auth callbacks inside `TelegramService` so GramJS's interactive `start()` callbacks map cleanly to REST `startAuth` -> `submitCode` -> `submitPassword`, plus `NewMessage` listener and auto-reconnect on boot.

- [ ] **Step 4: Run test to verify it passes**
  Run: `node --experimental-strip-types --test apps/server/test/telegram.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/package.json apps/server/src/telegram apps/server/src/routes/telegram.ts apps/server/src/app.ts apps/server/src/index.ts apps/server/test/telegram.test.ts package-lock.json
  git commit -m "feat(server): add GramJS Telegram MTProto auth state machine and listener"
  ```

---

### Task 9: Frontend Core Shell, 3-Panel Layout & Live Signal Stream (`apps/web`)

**Files:**
- Create: `apps/web/package.json`, `apps/web/tsconfig.json`, `apps/web/vite.config.ts`, `apps/web/index.html`, `apps/web/src/index.css`
- Create: `apps/web/src/lib/api.ts`, `apps/web/src/lib/useAgentWs.ts`, `apps/web/src/components/TopBar.tsx`, `apps/web/src/components/SignalFeed.tsx`, `apps/web/src/components/AgentStream.tsx`, `apps/web/src/components/TokenContext.tsx`, `apps/web/src/App.tsx`, `apps/web/src/main.tsx`

**Interfaces:**
- Consumes: `@agentapp/shared`, server REST `/api/*` & WS `/ws`.
- Produces: Built SPA in `apps/web/dist` served cleanly by Fastify, plus Vite dev proxy.

- [ ] **Step 1: Consult `modern-web-guidance` & `web-design` skill pack**
  Run `npx -y modern-web-guidance@latest search` + `retrieve` for modal/dialog, dark mode/theme, accessible forms, and responsive scroll/layout patterns; read `visual-direction` / `component-patterns` from `~/.gemini/skill-packs/web-design/` so the dark-mode terminal aesthetic, semantic HTML, and `agent-ui-design` patterns are grounded.

- [ ] **Step 2: Scaffold `apps/web` Vite + React + TypeScript + Tailwind CSS**
  Install `react`, `react-dom`, `lucide-react`, `react-markdown`, `tailwindcss`, `@tailwindcss/vite`, `@vitejs/plugin-react`, `@types/react`, `@types/react-dom`. Configure `vite.config.ts` proxy for `/api` and `/ws` -> `http://127.0.0.1:3456`.

- [ ] **Step 3: Implement typed API client & WebSocket hook**
  Create `apps/web/src/lib/api.ts` and `apps/web/src/lib/useAgentWs.ts` (exponential backoff reconnect, incremental `chat:chunk` appending, `tool:step` and `signal:updated` state sync).

- [ ] **Step 4: Build 3-panel UI components (`TopBar`, `SignalFeed`, `AgentStream`, `TokenContext`, `App`)**
  Implement:
  - `TopBar`: Telegram status badge, active LLM & Skills pills, `Auto-Analyze` toggle, Manual CA/URL scan input, `Settings` button, responsive drawer toggles.
  - `SignalFeed`: Search + status/verdict filter chips (`All`, `Analyzed`, `Pending`, `Filtered`, `High Risk`), live token cards.
  - `AgentStream`: Collapsible raw Telegram quote, inline Tool Execution Cards (`telegram_parse`/`manual_input`, `dexscreener_fetch`, `prefilter_check`, `llm_analyze` with spinner/check/error/skipped + collapsible summary), streaming Markdown assistant messages with visible cursor + `Stop` button + `Analyze`/`Force Analyze`/`Retry` actions, sticky follow-up chat input (`Enter` send, `Shift+Enter` newline).
  - `TokenContext`: Dexscreener live metrics (price, liquidity, FDV/MCap, pair age, 5m/1h/6h/24h changes, buy/sell pressure bar, socials, copy CA, `Refresh Metrics`, external Dexscreener link).

- [ ] **Step 5: Build & typecheck frontend**
  Run: `npm run typecheck --workspace=@agentapp/web && npm run build --workspace=@agentapp/web`
  Expected: Clean Vite production build in `apps/web/dist` with 0 TS errors.

- [ ] **Step 6: Commit**
  ```bash
  git add apps/web package-lock.json
  git commit -m "feat(web): build 3-panel AgentApp dashboard and live WebSocket stream"
  ```

---

### Task 10: Settings Modal (LLM, Skills, Telegram Wizard, Filters), Launcher & End-to-End Verification

**Files:**
- Create: `apps/web/src/components/SettingsModal.tsx`, `apps/web/src/components/settings/LlmTab.tsx`, `apps/web/src/components/settings/SkillsTab.tsx`, `apps/web/src/components/settings/TelegramTab.tsx`, `apps/web/src/components/settings/FiltersTab.tsx`
- Modify: `apps/web/src/App.tsx`
- Create: `start.bat`, `README.md`

**Interfaces:**
- Consumes: `/api/llm-profiles*`, `/api/skills*`, `/api/telegram*`, `/api/filters`.
- Produces: Complete friend-ready application + 1-click `start.bat` + setup docs.

- [ ] **Step 1: Build Settings Modal & 4 Tabs**
  - `LlmTab`: Add/edit/delete profiles, provider selector (`openai-compatible`, `anthropic`, `google-gemini`), masked key display (`hasApiKey` + leave-blank-to-keep on edit), `baseUrl`, `model`, `systemPrompt`, `Test Connection` with latency/status feedback, `Set Active`.
  - `SkillsTab`: List `SKILL.md` skills with enable/disable toggle, preview/edit markdown, upload `.md` / paste modal, import from HTTPS URL, and **Create Skill with AI** (prompt input -> draft preview -> `Save Skill`).
  - `TelegramTab`: Step-by-step MTProto login wizard (`API ID` + `API Hash` + `Phone` -> `OTP Code` -> optional `2FA Password`), disconnect button, searchable channel/group watchlist checkboxes + `Save Watchlist`.
  - `FiltersTab`: `autoAnalyze`, `dedupeMinutes`, `minLiquidityUsd`, `minVolume24hUsd`, `maxPairAgeHours`.

- [ ] **Step 2: Create `start.bat` and `README.md`**
  - `start.bat`: Checks Node.js >= 22, runs `npm install` if `node_modules` missing, runs `npm run build` if `apps/web/dist` missing, opens `http://127.0.0.1:3456` after brief delay, and starts `npm start`.
  - `README.md`: Step-by-step Indonesian/English-clear guide for the friend (getting `API_ID` & `API_HASH` from `my.telegram.org`, adding BYO LLM key/base URL, using `SKILL.md`, and running `start.bat`).

- [ ] **Step 3: Full build, typecheck, and test suite**
  Run: `npm run typecheck && npm run build && npm test`
  Expected: All packages typecheck cleanly, `apps/web/dist` builds, and all server & shared tests pass.

- [ ] **Step 4: Live local browser verification**
  Start the built server on `127.0.0.1:3456`, verify via Chrome DevTools / browser subagent that the 3-panel UI renders without console/network errors, Settings modal tabs open cleanly, starter skills appear, and a manual scan creates a live card in the Signal Feed.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/web start.bat README.md
  git commit -m "feat: add Settings UI (LLM, Skills, Telegram, Filters), start.bat, and README"
  ```

---

## Self-Review Checklist

- [x] Spec coverage: BYO LLM (OpenAI-compat, Anthropic, Gemini) -> Task 3 & 4 & 10; Telegram MTProto auth wizard + watchlist + real-time listener -> Task 8 & 10; Manual CA/URL scan -> Task 5 & 7 & 9; Dexscreener enrichment + refresh -> Task 5 & 7 & 9; Pre-LLM filter + `Auto-Analyze` OFF (`pending`) -> Task 7; `SKILL.md` loader, toggle, paste/upload/URL import, AI draft -> Task 6 & 10; 3-panel `agent-ui-design` UI -> Task 9; `start.bat` + `README.md` -> Task 10; Encrypted secrets + `127.0.0.1` binding -> Task 2 & 3.
- [x] Type consistency: `LlmProfilePublic`, `DexscreenerSnapshot`, `SkillRecord`, `SignalRecord`, `WsEvent` shared via `@agentapp/shared`.
- [x] Review Focus: All 5 failure modes pinned to tests in Tasks 2–7.
