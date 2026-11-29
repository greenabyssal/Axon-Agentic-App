# Axon — Local AI Agent Studio

A local-first, single-user AI Agent Studio running on `http://127.0.0.1:3456` with **BYO LLM Providers**, **Self-Learning Memory**, **Instruction Skills (`SKILL.md`)**, **Approval-Gated Terminal**, and three unified workspaces:

- **General Chat & Co-Builder:** Multi-session chat with persistent self-learning memory (`persona`, `preference`, `lesson`, `workflow`), relevance-ranked recall, `/compact` & `/handoff` session controls, registered external local tools, GitHub `SKILL.md` search/browse/install, and human-approved PowerShell command execution.
- **Video Clipper & Audio Studio:** Auto-clip **YouTube** URLs (`yt-dlp`) or **local video files** (`.mp4`, `.mov`, `.mkv`, `.webm`) into **9:16 Vertical (Shorts/Reels/TikTok)** or **Original** clips with burn-in subtitles, AI BGM generation (Google Gemini Lyria) + procedural stereo SFX mixing (`ffmpeg`), preview player, and MP4 download.
- **Crypto Alpha Mode:** Real-time **Telegram** channel/group monitoring (GramJS MTProto) + live **Dexscreener** metrics + pre-LLM liquidity/volume filters + AI analysis & follow-up Q&A.

## Features at a Glance

- **BYO LLM Providers:** OpenAI, OpenRouter, DeepSeek, Anthropic, Google Gemini, Ollama (local), or any OpenAI-compatible proxy.
- **Encrypted Local Vault:** API keys and Telegram sessions are encrypted at rest (`AES-256-GCM`) in `data/secrets.enc.json` (git-ignored, never exposed to the browser).
- **Self-Learning & Self-Evolving Skills:**
  - Automatically remembers corrections, lessons, and preferences across sessions with smart deduplication and relevance ranking.
  - Search and inspect `SKILL.md` packs directly from GitHub via chat (`search_github_skills`, `browse_github_skills`) or promote proven workflows into permanent local skills (`propose_save_skill`) with one-click approval cards.
- **Session Context Management:**
  - **`/compact`** (or **Compact** button): condenses long conversations into a crisp rolling summary.
  - **`/handoff`** (or **Handoff** button): generates a structured handoff note and spawns a fresh chat session ready to continue.
- **Safety-First Execution:**
  - `SKILL.md` files are strictly instruction-only (`<= 100KB`, HTTPS-only imports).
  - External scripts require explicit registration in **Settings → Tools** (`execFile` whitelist, secret redaction).
  - Terminal commands and skill installations always pause for explicit user approval (**Approve & Run** / **Approve & Install**).

## Quick Start (Windows 1-Click)

1. Install **Node.js 22+** from [nodejs.org](https://nodejs.org/).
2. Clone or download this repository, then double-click **`start.bat`**.
   - `start.bat` automatically installs dependencies (`npm install`), builds all workspaces (`npm run build`), and opens `http://127.0.0.1:3456`.

### Manual / Development Mode

```bash
npm install
npm run dev
```

### Run Tests

```bash
npm run build
npm run typecheck
npm test
```

## First-Time Setup in the App

1. **Connect an LLM (`Settings → LLM Providers`)**
   - Pick a preset or enter a custom OpenAI-compatible `Base URL`, `Model ID`, and API key.
   - Click **Test Connection** → **Save**.
2. **Manage Skills (`Settings → Skills (SKILL.md)`)**
   - Toggle starter skills, import raw HTTPS `SKILL.md` URLs, draft new skills with AI, or ask Axon in chat to search GitHub for skills.
3. **Video Clipper (`Settings → Media & STT`)**
   - Ensure **`ffmpeg`** and **`ffprobe`** are installed (detected automatically from `PATH`).
   - For YouTube URLs, install **`yt-dlp`** (e.g. `winget install yt-dlp`, or ask Axon in chat to propose the install command).
   - *(Optional)* Add a **Google AI Studio API key** for Gemini Lyria BGM generation, and/or a **Whisper STT** endpoint for captionless videos.
4. **Crypto Mode (`Settings → Telegram Monitor`)**
   - Enter your `API ID` and `API Hash` from [my.telegram.org](https://my.telegram.org), sign in with phone + OTP (+ 2FA if enabled), and select channels to watch — or paste any token CA / Dexscreener URL directly in the top bar.

## Security Note

- Never commit or share your local `data/` directory (`data/agentapp.db`, `data/secrets.enc.json`, `data/.master.key`, `data/media/`). It is excluded by `.gitignore`.
- Axon binds to `127.0.0.1:3456` by default for local single-user use.
- The local API is hardened against other websites in your browser: requests whose `Host` or `Origin` is not `127.0.0.1` / `localhost` are rejected (blocks DNS rebinding and cross-site WebSocket/CSRF), and every state-changing `/api` call plus the `/ws` stream needs a random per-launch session token that only the Axon UI can read. If you deliberately expose Axon on a LAN name, list it in `AXON_ALLOWED_HOSTS`.
- Memories the AI proposes via `[[MEMORY:...]]` tags are shown as approval cards and are only saved after you click **Approve & Remember**, so injected content (Telegram posts, transcripts, GitHub skills) cannot silently persist into future prompts.
