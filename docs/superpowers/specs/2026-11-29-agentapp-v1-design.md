# AgentApp v1 Design Specification

**Date:** 2026-11-29
**Status:** Approved
**Target Workspace:** `d:\AI Agent\AgentApp`

---

## 1. Intent & Why

Build **AgentApp**, a local-first AI crypto signal analyzer built for the user's friend, running on `localhost` with a 1-click Windows launcher (`start.bat`).

The friend wants an application where they can plug in their own external LLM credentials (**BYO Model**: API key, custom Base URL, model name, and custom analysis prompt) and automatically monitor **Telegram** alpha channels/groups in real time. Whenever a token or contract address (CA) appears—or when the friend pastes one manually—AgentApp fetches live market metrics from **Dexscreener**, runs configurable pre-filters to avoid wasting LLM tokens on dead/illiquid pairs, and produces a streaming AI analysis plus an interactive follow-up Q&A thread.

---

## 2. Scope

### v1 Goals (In Scope)
- **BYO LLM Provider Manager & Instruction Skills (`SKILL.md`):** Add, edit, test, and switch between multiple external or local LLM profiles:
  - OpenAI-compatible endpoints (`baseUrl` + `apiKey` + `model` — covers OpenAI, OpenRouter, DeepSeek, Groq, Together, custom proxies, Ollama, LM Studio).
  - Native Anthropic Messages adapter (`x-api-key`, `baseUrl` override, `model`).
  - Native Google Gemini adapter (`apiKey`, `model`, `baseUrl` override).
  - Customizable system prompt / analysis rubric and temperature/max-token defaults.
  - **Local `SKILL.md` Skills System (Instruction-Only):** Store modular markdown playbooks under `data/skills/<slug>/SKILL.md` (YAML frontmatter `name`, `description` + markdown rules), toggle active skills on/off, import via paste / `.md` upload / safe raw HTTPS markdown URL, and ask the AI to draft a new `SKILL.md` with one-click `Save Skill` confirmation.
- **Real-Time Telegram MTProto Monitor:**
  - In-app Telegram user-session onboarding (API ID, API Hash, phone number, OTP code, optional 2FA password) powered by GramJS (`telegram` npm package) — no CLI login required.
  - Persistent local session storage so the friend does not re-login on every restart.
  - Dialog/channel picker to choose which joined channels/groups are actively monitored.
- **Manual Scan Fallback:**
  - Quick-input bar in the UI to paste a Contract Address (EVM/Solana), Dexscreener URL, or raw message text to trigger the exact same enrichment + AI pipeline without waiting for Telegram.
- **Token Extraction & Dexscreener Enrichment:**
  - Extract Dexscreener URLs (`dexscreener.com/<chain>/<address>`), EVM addresses (`0x[a-fA-F0-9]{40}`), and Solana mint addresses (Base58 32–44 chars, filtered against common false positives).
  - Deduplication cooldown window per token/pair (configurable, default 15 minutes) to prevent spam from repeated shills.
  - Fetch live token/pair data from Dexscreener public API and select the primary pair (highest USD liquidity) while retaining secondary pair count.
  - Pre-LLM threshold filters (e.g., minimum USD liquidity, minimum 24h volume, max pair age, auto-analyze toggle) with a "Force Analyze" override button for filtered-out signals.
- **Streaming Agent UI & Interactive Follow-Up Chat:**
  - Three-panel agent interface: Signal Feed (left), Agent Stream & Follow-up Chat (center), Token Context & Metrics (right).
  - Visible tool-execution cards (`telegram_parse` / `manual_input`, `dexscreener_fetch`, `prefilter_check`, `llm_analyze`) with loading/success/error states, collapsible raw params, Stop button during streaming, and Retry on error.
  - Local SQLite persistence for signal history, tool steps, chat threads, channel watchlist, and app settings.
- **Easy Local Launch:**
  - Single-port localhost production mode (`http://localhost:3456`) via `start.bat` + clear setup guide in `README.md`.

### v1 Non-Goals (Deferred to v2+)
- **On-chain NFT Mint Automation & Auto-Trade:** Deferred to v2. Architecture keeps execution modules decoupled so EVM (`viem`) and Solana (`@solana/web3.js`) dry-run/burner-wallet executors can be added later without refactoring the analyzer core.
- **Desktop `.exe` Packaging (Electron / Tauri):** Deferred to v2. Localhost web UI first, structured cleanly for future desktop wrapping.
- **Multi-user / Cloud Hosting / Remote Auth:** Strictly single-user local machine app.

### Anti-Goals & Standing Constraints
- **Secret Hygiene:** Never commit, log, or expose API keys, Telegram API hashes, Telegram session strings, or future wallet keys in chat, prompts, git, or UI error payloads. Secrets sent to the UI must always be masked (e.g., `sk-••••1234`).
- **No Anti-Bot / CAPTCHA Bypass:** Never attempt to scrape gated sites or bypass Cloudflare/CAPTCHAs. Only use official public Dexscreener API endpoints and authenticated Telegram MTProto user sessions.
- **Zero On-Chain Signing & No Arbitrary Skill Code Execution in v1:** No private keys or seed phrases are handled or stored anywhere in v1. Imported or AI-generated `SKILL.md` files are strictly instruction-only markdown prompts; AgentApp never executes downloaded scripts, shell commands, or third-party code packages from skills.

---

## 3. Approaches Considered

1. **Opsi 1 — Full-Stack TypeScript (Node.js + Fastify + GramJS + React/Vite)** *(Selected)*
   - Single runtime (`Node.js 22+` / `26.x` already installed), shared Zod/TS types between server and UI, built-in `node:sqlite` (zero native C++ build headaches on Windows), smoothest path to Electron/Tauri `.exe` later, and strongest Web3 SDKs (`viem`, `@solana/web3.js`) when v2 adds NFT minting.
   - Trade-off: GramJS requires implementing a clean UI-driven auth state machine for OTP/2FA.
2. **Opsi 2 — Hybrid Python (FastAPI + Telethon) + React/Vite**
   - `Telethon` is very mature for MTProto, but adds dual-runtime setup friction (`venv` + Node) for the friend, risks C-extension wheel issues on Python 3.14 on Windows, and has weaker Solana tooling for v2.
3. **Opsi 3 — Terminal TUI / Server-Rendered HTMX**
   - Fast to prototype, but unsuitable for rich streaming tool cards, multi-panel token context, and future `.exe` desktop wrapping.

---

## 4. System Architecture

### Workspace Structure (`npm workspaces`)
```text
d:\AI Agent\AgentApp\
├── package.json              # Root workspace scripts (dev, build, start, test)
├── start.bat                 # 1-click Windows launcher (builds if needed, starts server, opens browser)
├── .env.example              # Optional overrides (PORT, DATA_DIR)
├── .gitignore                # Ignores node_modules, dist, .env, data/
├── data/                     # Runtime local storage (gitignored)
│   ├── agentapp.db           # SQLite database
│   ├── secrets.enc.json      # AES-256-GCM encrypted secrets (LLM keys, TG API Hash & session)
│   ├── .master.key           # Auto-generated local 32-byte encryption key
│   └── skills/               # Local instruction skills (<slug>/SKILL.md)
├── packages/
│   └── shared/               # Shared Zod schemas, TS interfaces, WS event contracts
└── apps/
    ├── server/               # Node.js + Fastify + WS + GramJS + SQLite + LLM/Dexscreener services
    └── web/                  # React + Vite + TypeScript + Tailwind CSS SPA
```

### Runtime Modes
- **Development:** `npm run dev` runs `apps/server` (tsx watch on port `3456`) and `apps/web` (Vite dev server on `5173` proxying `/api` and `/ws` to `3456`).
- **Friend / Production (`start.bat`):** Builds `packages/shared` and `apps/web` (if `dist` missing), starts `apps/server` which serves `apps/web/dist` statically on `http://localhost:3456`, and opens the default browser automatically.

---

## 5. Backend Components & Data Flow

### 5.1 Local Storage & Secret Management
- **Database (`node:sqlite`):** Stores:
  - `llm_profiles` (id, name, provider_type, base_url, model, system_prompt, temperature, max_tokens, is_active, created_at) — *no raw API keys in SQLite*.
  - `telegram_config` (api_id, phone_masked, status, selected_dialog_ids_json, updated_at) — *no API hash or session string in SQLite*.
  - `filter_settings` (auto_analyze, dedupe_minutes, min_liquidity_usd, min_volume_24h_usd, max_pair_age_hours).
  - `skill_states` (slug, enabled, source `builtin`|`local`|`imported`|`ai_drafted`, updated_at) — paired with `data/skills/<slug>/SKILL.md` on disk.
  - `signals` (id, source_type `telegram`|`manual`, source_channel_id, source_channel_name, source_message_id, raw_text, extracted_address, chain_hint, status `pending`|`analyzing`|`completed`|`filtered_out`|`error`, verdict `BULLISH`|`NEUTRAL`|`HIGH_RISK`|`UNKNOWN`, dexscreener_json, filter_reason, created_at).
  - `tool_runs` (id, signal_id, step_name, status `running`|`success`|`error`|`skipped`, input_json, output_json, error_message, duration_ms, created_at).
  - `chat_messages` (id, signal_id, role `user`|`assistant`|`system`, content, model_used, created_at).
- **Encrypted Secret Store (`data/secrets.enc.json`):**
  - Stores `{ llmKeys: Record<profileId, string>, telegramApiHash?: string, telegramSession?: string }`.
  - Encrypted with AES-256-GCM using a 256-bit key stored in `data/.master.key` (auto-created on first run with restrictive file permissions where supported).
  - API responses to the frontend return only masked previews (e.g., `sk-••••8a2f`) and boolean flags (`hasApiKey: true`).

### 5.2 Telegram MTProto Service (GramJS)
- **Auth State Machine:**
  - `disconnected` -> user submits `apiId`, `apiHash`, `phone` -> `awaiting_code`
  - user submits OTP `code` -> `connected` (or `awaiting_password` if 2FA enabled)
  - user submits 2FA `password` -> `connected`
  - Any auth error transitions cleanly to `error` with human-readable message and reset action; session string is persisted to `secrets.enc.json` upon login.
- **Auto-Reconnect:** On server boot, if `telegramSession`, `apiId`, and `telegramApiHash` exist, automatically connects in background and resumes listening.
- **Channel/Group Watchlist:**
  - `GET /api/telegram/dialogs` lists user's joined channels/supergroups/groups (`id`, `title`, `username`, `type`, `isWatched`).
  - `PUT /api/telegram/watchlist` updates watched dialog IDs.
- **Incoming Message Listener:**
  - Filters `NewMessage` events to watched dialog IDs.
  - Emits incoming message to Extraction & Pipeline Orchestrator.

### 5.3 Token Extraction & Deduplication
- Parses message text and selects **one primary target per message** (to avoid recap/watchlist spam and accidental extraction of caller/dev wallets):
  1. **Dexscreener URLs (highest priority):** `https?://dexscreener\.com/([a-z0-9-]+)/([A-Za-z0-9]+)` -> gives explicit `(chainHint, addressOrPair)`.
  2. **First EVM Address:** `\b0x[a-fA-F0-9]{40}\b`
  3. **First Solana Address:** `\b[1-9A-HJ-NP-Za-km-z]{32,44}\b` (rejecting obvious non-addresses like all-lowercase/all-uppercase words or URLs).
- Deduplication: Checks in-memory + recent DB `signals` within `dedupe_minutes` (default 15m) for the same normalized address. Duplicate Telegram hits are ignored unless triggered manually by the user. (`signals` enforces uniqueness on `(source_type, source_channel_id, source_message_id)` for Telegram messages.)

### 5.4 Dexscreener Client
- Endpoints used:
  - Pair URL hit: `GET https://api.dexscreener.com/latest/dex/pairs/{chainId}/{pairAddress}`
  - Token address hit: `GET https://api.dexscreener.com/latest/dex/tokens/{tokenAddress}`
- Handles timeouts (10s), HTTP 429 backoff, and empty `pairs` arrays gracefully (`Pair not found on Dexscreener`).
- Normalizes primary pair (highest `liquidity.usd`) into a typed `DexscreenerSnapshot`: chainId, dexId, pairAddress, baseToken (`name`, `symbol`, `address`), quoteToken, priceUsd, priceChange (`m5`, `h1`, `h6`, `h24`), liquidityUsd, fdv, marketCap, volume (`m5`, `h1`, `h24`), txns (`buys`/`sells` for `m5`/`h1`/`h24`), pairCreatedAt, url, info (websites, socials).
- Provides a `POST /api/signals/:id/refresh` endpoint so the friend can refresh live metrics on demand from the Right Context Panel.

### 5.5 Pre-LLM Filter & Analysis Orchestrator
1. Creates `signal` row + broadcasts `signal:created` over WebSocket.
2. Logs `telegram_parse` (or `manual_input`) tool step.
3. Runs `dexscreener_fetch` tool step (always runs even when `Auto-Analyze` is OFF or no active LLM profile is configured, since Dexscreener is free and lets the user inspect metrics in the feed).
4. **If `Auto-Analyze` is OFF or no active LLM profile is configured** (for Telegram signals):
   - Marks `prefilter_check` as `skipped` (`Auto-Analyze disabled` / `No active LLM profile`) and saves signal status as `pending`.
   - UI displays the enriched token card in the feed with an explicit **`Analyze`** button so the friend can trigger `POST /api/signals/:id/analyze` manually on tokens they care about.
5. **If `Auto-Analyze` is ON and an active LLM profile exists** (or for manual scans):
   - Evaluates `filter_settings` for automatic Telegram signals (manual scans bypass filter thresholds):
     - If `min_liquidity_usd > 0` and `liquidityUsd < min_liquidity_usd` (or pair missing) -> marks `filtered_out` with clear `filter_reason` and skips LLM call (`Force Analyze` button available in UI).
     - Similar checks for `min_volume_24h_usd` and `max_pair_age_hours`.
   - If passed (or user clicks **Analyze** / **Force Analyze** / **Retry**):
     - Runs `llm_analyze` tool step using the active BYO LLM profile.
     - Streams chunks via WebSocket (`chat:chunk`, `chat:done`, `chat:error`) into the first assistant message of that signal's thread.
     - Extracts structured verdict header (`BULLISH`, `NEUTRAL`, `HIGH_RISK`) from the AI response (via prompt convention / lightweight tag parsing with safe fallback to `NEUTRAL`/`UNKNOWN`) to color-code the Signal Feed badge.
     - Supports cancellation via `POST /api/signals/:id/abort` (`AbortController`).

### 5.6 BYO LLM Adapter Layer
Unified streaming interface `streamCompletion({ profile, apiKey, messages, signal })`:
- **`openai-compatible`:** `POST {baseUrl}/chat/completions` (`stream: true`, `Authorization: Bearer {apiKey}`). Normalizes trailing slashes so users can paste `https://api.openai.com/v1` or `https://openrouter.ai/api/v1` or `http://localhost:11434/v1`.
- **`anthropic`:** `POST {baseUrl || 'https://api.anthropic.com'}/v1/messages` (`stream: true`, `x-api-key`, `anthropic-version: 2023-06-01`).
- **`google-gemini`:** `POST {baseUrl || 'https://generativelanguage.googleapis.com'}/v1beta/models/{model}:streamGenerateContent?alt=sse` (`x-goog-api-key`).
- Includes `POST /api/llm-profiles/:id/test` to send a minimal `Say "OK"` ping and return latency + clear error diagnostics (401 invalid key, 404 bad base URL/model, timeout).

### 5.7 Instruction Skills Manager (`SKILL.md`)
- **Format & Storage:** Skills live in `data/skills/<slug>/SKILL.md` using standard YAML frontmatter (`name`, `description`) + markdown instructions. On first boot (if `data/skills/` is empty), seeds 2 toggleable starter skills (e.g., `memecoin-momentum` and `rug-risk-checklist`).
- **Sync & Prompt Injection:** `GET /api/skills` scans `data/skills/*/SKILL.md` and merges with `skill_states` (`enabled` flag). Whenever `llm_analyze` or follow-up chat runs, all enabled skills' markdown bodies are appended to the active LLM profile's system prompt under `## Active Skills`, and UI shows total active skill count / character footprint.
- **Installing & Authoring Skills:**
  - **Upload / Paste:** User can paste markdown or upload a `.md` file (`POST /api/skills`) with slug sanitization (`[a-z0-9-]+`).
  - **Safe URL Import:** `POST /api/skills/import-url` accepts `https://` raw markdown URLs only (100KB size cap, plain-text/markdown check, no repo cloning or script downloads).
  - **AI-Assisted Skill Creation:** `POST /api/skills/draft` lets the friend describe a strategy/rubric in plain language and asks the active BYO LLM to draft a valid `SKILL.md`, returning it for preview so the friend clicks **Save Skill** (no silent auto-save).
- **Security Boundary:** Only markdown instructions are parsed and injected as prompt text. Any scripts or executable commands referenced inside imported files are ignored and never executed.

---

## 6. Frontend UX & Visual Architecture

Follows the project's `agent-ui-design` three-panel layout:

1. **Top Status Bar:**
   - App title + active mode badge.
   - Telegram connection pill (green/amber/red dot + watched channel count).
   - Active LLM Model pill & active Skills count pill (clicking opens Settings -> LLM / Skills tab).
   - `Auto-Analyze` quick toggle.
   - **Quick Manual Scan** input (`Paste CA or Dexscreener URL...` + `Analyze` button).
   - `Settings` button.
2. **Left Panel — Signal Feed:**
   - Search box (by token symbol, address, or channel name) + filter chips (`All`, `Analyzed`, `Filtered`, `High Risk`).
   - Scrollable feed cards showing: Token symbol/chain badge, Verdict pill, Liquidity & 24h Volume snippet, source (`TG: <channel>` or `Manual`), relative timestamp.
   - Live updates via WebSocket without full reload.
3. **Center Panel — Agent Stream & Follow-Up Chat:**
   - Signal header + original Telegram message snippet (collapsible if long) + `Analyze` (for `pending`), `Force Analyze` (for `filtered_out`), or `Retry` action if needed.
   - **Tool Execution Cards** inline in the stream (`telegram_parse`, `dexscreener_fetch`, `prefilter_check`, `llm_analyze`): status icon (spinner/check/error/skipped), duration badge, collapsible input/output summary (human-readable, not raw JSON dump).
   - **Streaming Markdown Messages** (assistant vs user styling, syntax-highlighted code blocks with copy button, visible streaming cursor, `Stop` button while generating).
   - **Sticky Chat Input** at bottom for follow-up questions about the selected token (`Enter` to send, `Shift+Enter` for newline), automatically injecting the latest Dexscreener snapshot + conversation history into the BYO LLM context.
4. **Right Panel — Token Context (Dexscreener Snapshot):**
   - Token identity (name, symbol, chain, DEX, copyable CA, external Dexscreener link, `Refresh` button).
   - Key metric grid: Price USD, Liquidity USD, FDV / Market Cap, Pair Age.
   - Momentum & Flow: Price change (`5m`, `1h`, `6h`, `24h`), Volume (`1h`, `24h`), Buy vs Sell ratio bar.
   - Links/Socials badges (Website, X/Twitter, Telegram).
5. **Settings Drawer / Modal:**
   - **LLM Providers:** CRUD profiles, masked API key input, Base URL, Model ID, Provider type selector, System Prompt editor, `Test Connection` button, `Set Active` button.
   - **Skills (`SKILL.md`):** Toggle active instruction skills on/off, preview/edit markdown body, import via paste / `.md` upload / raw HTTPS URL, or use **Create Skill with AI** (describe strategy -> preview generated `SKILL.md` -> `Save Skill`).
   - **Telegram Monitor:** Step-by-step login wizard (API ID, API Hash, Phone -> OTP -> 2FA), disconnect button, searchable list of joined channels/groups with checkboxes to toggle monitoring.
   - **Filters & Limits:** Dedupe cooldown minutes, min liquidity USD, min 24h volume USD, max pair age hours, auto-analyze toggle.
6. **Responsive Behavior:**
   - On narrower screens, left feed and right context collapse into toggleable drawers so the center agent stream stays usable.

---

## 7. Security & Error Handling Rules

- **No Secret Leakage:** Server never sends `apiKey`, `telegramApiHash`, `telegramSession`, or `.master.key` contents in any API response, WebSocket event, or error log. Redaction helper scrubs `Bearer ...` and known secret values from upstream error strings.
- **Local-Only Binding:** Server binds strictly to `127.0.0.1` by default so other devices on the local Wi-Fi/LAN cannot hit the friend's dashboard or APIs.
- **Graceful Failure:** If Telegram disconnects, Dexscreener rate-limits, or the user's LLM returns 401/429/timeout, the UI renders actionable inline error states with Retry rather than crashing the background listener.

---

## 8. What's Left to the Builder

- Exact visual design tokens (dark trading-terminal palette, typography, spacing) guided by the installed `web-design` skill pack.
- Exact SQLite schema DDL, migration versioning, and query helpers.
- Exact Zod schema definitions and WebSocket reconnection backoff logic.
- Test suite structure (unit tests for CA extraction, Dexscreener normalization, secret encryption/masking, LLM SSE stream parsing, pre-filter logic, and API route integration tests with mocked external services).
