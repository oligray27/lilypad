# CLAUDE.md (LilyPad)

LilyPad: the tray app that detects running games and logs play sessions to the FrogLog backend. The root `CLAUDE.md` has the repo layout.

## Commands
- `npm run dev` (→ `tauri dev`) / `npm run build` (→ `tauri build`) — requires the Rust/Tauri toolchain.
- `npm run copy-frontend` — syncs `src/` (vanilla JS, no bundler/HMR) into `dist/`, which is what Tauri actually serves. Edits to `src/main.js` need this step (or an equivalent manual copy) before they show up in a dev or build run.

## Ecosystem
`crates/lilypad-core` is a platform-agnostic Rust crate (HTTP client to the FrogLog API, the SQLite session ledger, the process-detection loop) shared by three frontends: the Tauri app in `src-tauri` (Windows, drives `lilypad-core::monitor::run_poll_loop` directly), the native GTK Linux app in `crates/lilypad-gtk`, and the headless Gaming Mode engine in `crates/lilypad-engine`. The two Linux frontends share `lilypad-core::engine` (state, monitor glue, end-of-session flow, actions), each implementing its `Frontend` trait for notifications and decisions. The engine is driven over stdin/stdout JSON by the Decky Loader plugin in `decky/` (Python backend supervisor + React Quick Access panel), for Steam Deck/Bazzite Gaming Mode. Only one tracker runs per user: `engine::lock` hands tracking from the engine to the desktop app and back. Changing `run_poll_loop`'s signature means updating Tauri and `engine::glue`. LilyPad Mobile (a separate PWA, formerly `lilypad-mobile/`) is discontinued and gone from the repo; Quick Session on the main site replaced it.
