# TokenPulse Repository Agent & Engineering Rules

Full specification: [`docs/engineering-spec.md`](docs/engineering-spec.md). All contributors and AI coding agents MUST obey the rules below on every change.

## 1. Hard Redlines (Never Violate)

- **Zero Third-Party Credits / Attributions**: NEVER add open-source acknowledgments, inspiration credits, or external project attributions in `README.md`, `README.en.md`, `CHANGELOG.md`, `docs/*`, or UI copy.
- **No Native OS Form Controls in UI**: NEVER use raw `<select>`, `<input type="checkbox">`, `<input type="radio">`, `window.confirm`, `window.alert`, or `window.prompt`. Use `SingleSelect` / `FilterDropdown` (`frontend/src/components/FilterDropdown.tsx`), `Switch` (`frontend/src/components/Switch.tsx`), `SegmentedTabs` (`frontend/src/components/SegmentedControl.tsx`), and `HoverCard` (`frontend/src/components/HoverCard.tsx`).
- **Semantic Theme Tokens Only**: NEVER hardcode raw Tailwind palette colors (`text-orange-700`, `bg-gray-100`, etc.) or ad-hoc hex colors in TSX. Consume semantic CSS variables from `frontend/src/styles.css` and keep `.dark` / `.light` classes synchronized.
- **Zero Secret Leakage**: NEVER `#[derive(Debug)]` on structs holding passwords, key passphrases, tokens, or API keys. Pass SSH secrets only via ephemeral `AskPassGuard` env vars; clear frontend secret state immediately after submit/close.
- **Single Source of Truth for Version**: `Cargo.toml` `[workspace.package].version` is authoritative. NEVER hardcode version fallbacks in frontend code or build scripts.

## 2. Rust Backend & Cross-Platform Rules

- **Crate DAG**: `dm-core` (pure, zero I/O/DB/async) ← `dm-collect` / `dm-store` ← `dm-server` ← `{dm-cli, src-tauri}`. Do not add new direct `rusqlite` access inside `dm-server`.
- **Lints & Safety**: Rust 2024, `clippy::all` + `clippy::pedantic` with `-D warnings` across Windows, Linux, and macOS. Prefer `#[expect(lint, reason = "...")]` over `#[allow(...)]`. Zero `.unwrap()` or unchecked `[..N]` string slicing in non-test code. Every `unsafe` block needs an adjacent `// SAFETY:` comment.
- **Windows `CREATE_NO_WINDOW`**: EVERY `std::process::Command` / `tokio::process::Command` on Windows MUST set `creation_flags(0x0800_0000)`. Exception: in-app Windows updater PowerShell MUST use `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP` and NEVER `DETACHED_PROCESS`.
- **Concurrency & SQLite**:
  - Never hold a `std::sync::Mutex` across `.await`.
  - Never hold a read-cache `tokio::sync::Mutex` across network I/O (separate `fetch_gate` from `RwLock` cache).
  - Every SQLite connection MUST set `busy_timeout(Duration::from_secs(5))` (and WAL for write DBs).
- **HTTP & RemoteNode**:
  - Local server binds `127.0.0.1`, enforces loopback `Host`, CSRF `Origin` check on writes, and `is_legacy()` read-only protection on all mutating routes.
  - Always percent-encode forwarded query parameters (`Url::query_pairs_mut()`).
  - Strip ANSI escape codes from external command stderr before returning to UI.
  - All POSIX/WSL remote scripts MUST go through base64 `wrap_posix_sh` and NEVER use self-matching `pkill -f 'tokenpulse web'`.

## 3. Frontend UI & Runtime Rules

- **Two structural surfaces only**: Use a cool gray `--background` canvas and brighter `.tp-well` modules (white in light mode, 12px radius, subtle `--well-ring`, 16px gaps). Never nest wells or wrap internal groups in bordered or filled cards. Use transparent rows, dividers and whitespace. Use opaque `--table-head` on sticky headers, `--well-sub` on tracks and `--shadow-panel` only on overlays. Move secondary details (full account keys, plan labels, crossed-reset details) to `HoverCard`.
- **Content-sized cards & mutually exclusive container queries**: Always align card grids with `items-start`—never stretch cards with `h-full`, `flex-1 justify-evenly`, or `% 3` `col-span-*` orphan padding. Use CSS container queries (`usage`, `sum`, `quota`, `accounts`, `qcard`, `acard`, `tl`) with strictly disjoint width bounds (`min <= width < max`), `auto-fill` (never `auto-fit`) for variable tool lists, and sibling `.tp-well` idle tiles when an active row has trailing space.
- **Controls, typography & displays**: Use `Button` / `FilterTrigger` (24px inline, 28px default toolbar, 32px form submit), `SegmentedTabs` on a recessed tray, `.t-display` (24px, -0.02em) for KPIs (`32px` on unified `/usage` summary hero), `.t-metric` (`15px/20px` semibold) for summary secondary KPIs, and `.t-quota-value` (`15px/20px` standard / `14px/18px` `<360px`) for quota remaining metrics (with `已用 %` in `HoverCard` + `aria-label`). Use linear bars only (shared 50% scale ceiling + `100%` tick + `--warning` overflow on consumption bars without reset badges; `2px` dashed track when un-sampled or expired historical; `4px` bar with `1.5×8px` `windowPaceRemaining` tick on `/quota`; `4px` `.tp-device-chip` badges with `--chip-device*` tokens and `24px` top-right chevron trigger), and keep the 90-day Usage heatmap Monday-first with 3 bottom stats and `--heat-past-*` / `--heat-focus-*` tokens.
- Use `.num` (`tabular-nums`) on all dynamic numbers/percentages/timestamps, and `.icon-spin` (never Tailwind `animate-spin`) on spinners.
- Account for both shell layouts on page-level sticky bars and sticky sidebars: `sticky top-14 [.shell-sidebar_&]:top-0`.
- Gate `setInterval` polling and transient highlight animations on `!document.hidden` (plus `document.hasFocus()` for transient highlights).
- Persist long-running background job state in module-level stores hydrated from backend status endpoints so route switches never drop progress.
- Route all external links through `desktopOpenExternal` / `rel="noopener noreferrer"` and all formatting through `frontend/src/lib/format.ts`.

## 4. Verification Gates Before Commit / Release

1. `npm --prefix frontend run build`
2. `node --experimental-strip-types --test frontend/src/lib/routing.test.ts frontend/src/lib/quotaPresentation.test.ts frontend/src/lib/heatmapStats.test.ts`
3. `cargo fmt --all --check`
4. `cargo clippy --workspace --all-targets --locked -- -D warnings`
5. `cargo test --workspace --locked`
6. When modifying routes, settings, CLI commands, or collectors, update the corresponding `docs/*.md` and `README*.md` in the same change.
