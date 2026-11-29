# Session handoff

Read this first in every new session; rewrite it at the end of a session when asked for a handoff.

Last updated: 2026-11-29

## Goal right now

Build **AgentApp**, a local AI agent application (for the user's friend) that lets the user inject external LLM API keys/base URLs (BYO Model), with features for **Telegram + Dexscreener crypto analysis** and **NFT mint automation** (plus optional auto-trade).
Standing constraints: never put seed phrases or private keys in chat/prompts/docs; any on-chain automation must use a dedicated burner wallet stored only in local `.env` with dry-run mode and strict caps; never bypass CAPTCHAs or anti-bot gates.

## Where things stand

- Branch: no git repository yet in `d:\AI Agent\AgentApp`.
- Done: Activated the 21-skill `web-design` pack (including `agent-ui-design`, `ui-design`, `component-patterns`, `color-theory`) for this project via [.agents/skills.json](.agents/skills.json). User also installed the `Modern Web Guidance` and `Chrome DevTools` plugins. No application code or dependencies exist yet.
- Checks: verified [.agents/skills.json](.agents/skills.json) exists and `~/.gemini/skill-packs/web-design` lists 21 skill directories; no app tests/builds exist yet.

## Next steps

1. Use the `brainstorming` skill with the user to finalize v1 architecture choices (backend language, UI form factor, target chains, and v1 feature scope) before writing code.
2. Write the implementation plan (`writing-plans` skill) covering BYO LLM provider config, UI dashboard/live logs, Telegram + Dexscreener pipeline, and dry-run Web3 execution.
3. Scaffold the project in `d:\AI Agent\AgentApp` (and `git init` if desired) and start building.

## Open questions

- Backend stack: Python (FastAPI) vs Node.js/TypeScript.
- Initial UI target: Localhost Web UI first (wrap into `.exe` later with Tauri/Electron) vs direct `.exe` desktop app vs Terminal TUI.
- v1 scope & target chains: start with BYO API + Telegram/Dexscreener analyzer only, or include NFT mint automation in v1 (and which chain/network: EVM, Solana, etc.).

## Gotchas

- Project-scoped skills in [.agents/skills.json](.agents/skills.json) (`~/.gemini/skill-packs/web-design`) are discovered on session start; read `agent-ui-design/SKILL.md` and `modern-web-guidance` when designing the UI.
- Never save API keys, Telegram session strings, or wallet private keys into `HANDOFF.md`, docs, or prompts.
