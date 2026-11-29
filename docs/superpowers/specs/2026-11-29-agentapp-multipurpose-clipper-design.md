# AgentApp v1.1 — Multi-Purpose Agent Studio & Video Auto-Clipper Design

**Date:** 2026-11-29
**Status:** Approved (User opted into direct execution)
**Base:** AgentApp v1 (`main` `5059f2e`)

## Goal
Generalize **AgentApp** from a crypto-only dashboard into a **Multi-Purpose Local AI Agent Studio** supporting both **Crypto Alpha** and **Video / YouTube Auto-Clipper** under one shared BYO LLM, `SKILL.md`, Secret Vault, and 3-panel streaming workspace.

## Architecture
- **Unified Runs Model (`packages/shared`, `apps/server/src/storage/db.ts`):** Extend `signals` with `agent_type ('crypto' | 'video_clip')`, `title`, and `video_job_json` via backward-compatible column migration. Both agent modes reuse `tool_runs`, `chat_messages`, `WsHub` events, `SkillsManager`, and `SecretVault`.
- **Media & STT Layer (`apps/server/src/media/`):**
  - `runner.ts`: Safe `execFile` wrappers (no shell interpolation) for `ffmpeg`, `ffprobe`, and `yt-dlp` (strict `https://` YouTube domain validation; no anti-bot/CAPTCHA bypass).
  - `subtitles.ts`: `.srt` / `.vtt` parser (with YouTube rolling-caption deduplication), plain-text timestamp fallback, clip-local `.srt` generator, and LLM transcript formatter.
  - `stt.ts`: OpenAI-compatible `/audio/transcriptions` (`verbose_json`) client supporting OpenAI Whisper, Groq Whisper, or local Whisper servers, with masked/encrypted `sttApiKey` in `SecretVault`.
  - `clipOrchestrator.ts`: Runs `yt_ingest`/`local_probe` → `subtitle_extract` or `audio_transcribe` → `llm_clip_detect` (streaming JSON + commentary via active BYO LLM + `youtube-viral-clipper` `SKILL.md`) → on-demand `ffmpeg_render` (`9:16` center-crop or `original`, optional `.srt` subtitle burn-in).
- **Multi-Purpose UI (`apps/web`):**
  - `TopBar`: Workspace mode switcher (`Crypto Alpha` | `Video Clipper`) + mode-specific input bar.
  - `SignalFeed`: Unified `Agent Runs` feed filterable by `All`, `Crypto`, `Video`, `Analyzing`, `Pending`.
  - `AgentStream`: Universal tool execution cards + streaming Markdown + interactive chat.
  - `ContextPanel`: Switches dynamically between `TokenContext` (Dexscreener) and `VideoClipContext` (clip cards, Render/Render All, inline `<video controls>` preview, MP4 download).
  - `SettingsModal`: Adds `Media & STT` tab (`ffmpeg`/`ffprobe`/`yt-dlp` health check + paths, Whisper STT credentials).
