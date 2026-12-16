# Figma Bridge

High-speed, project-agnostic local bridge between your terminal (or AI coding/design agents) and the Figma desktop app — using the Figma Plugin API directly with **zero MCP or REST API call limits**.

```
CLI / AI agent ── figma-run / figma-png / figma-inspect / figma-audit / ...
              ──▶ local relay (Bun, localhost:38651, Bearer token)
              ──WS (JSON + binary frames)──▶ plugin UI ──▶ Figma Plugin API (figma.* + bridge.*)
```

## Why Figma Bridge?

- **No rate limits:** runs directly on the Figma Plugin API inside Figma Desktop.
- **Millisecond latency:** ~1ms reads inside Figma, zero post-job sleep on read-only operations, cross-job font/token/component caches, and Bun-powered CLI launchers (~7ms cold start, with Node fallback).
- **Parallel zero-base64 exports:** `figma-png` exports multiple nodes in parallel and streams raw bytes over binary WebSocket frames straight to disk (PNG, JPG, SVG, PDF).
- **Works in any file, project, or page:** open **Figma Bridge** in any Figma tab and it auto-registers. Route by file key, full Figma URL (including `/branch/` and `?node-id=`), alias, or file-name substring.
- **Smooth while you design (anti-freeze):** O(1) idle `documentchange` fast-path, `skipInvisibleInstanceChildren = true`, ~8ms frame-budget time-slicing on traversals and bulk writes (`bridge.yield()` / `bridge.each()`), debounced selection IPC, and **Auto-pause while editing** (holds AI writes for 1.5s after your edits).
- **Undo isolation tip:** Figma's Plugin API shares one undo stack per open tab (there is no API to exclude plugin edits from undo). For 100% separate Cmd+Z history and zero main-thread contention while designing in parallel, run **Figma Bridge** in **Figma Beta** on the same file while you edit in regular **Figma Desktop** — bridge changes arrive as remote multiplayer updates.
- **Pre-write safety guardrails:** a zero-closure Node Proxy blocks writes, moves, clones, and deletions on protected pages/nodes *before* reaching Figma — even in Figma's sealed plugin sandbox. Supports per-file read-only mode, `keepsExisting`, and pause/resume.

## Performance

Warm multi-run averages on a 15-page production file (see [`BENCHMARKS.md`](BENCHMARKS.md) for full distributions and methodology):

| Operation | Bridge HTTP (avg, n=10) | Bridge CLI (avg, n=10) | Figma REST API (avg, n=3) | Speedup (CLI / HTTP) |
|---|---:|---:|---:|---:|
| Inspect 1 frame (depth 4) | **37.7 ms** | **118.6 ms** | 821.0 ms | **6.9× / 21.8×** |
| Export 1 PNG `@1x` to disk | **21.4 ms** | **126.4 ms** | 1,437.9 ms | **11.4× / 67.2×** |
| Export 5 PNGs `@1x` to disk | **72.8 ms** | **141.1 ms** | 4,309.2 ms | **30.5× / 59.2×** |
| Read all tokens (cached) | **15.3 ms** | **108.0 ms** | *(Enterprise-only)* | — |

## Requirements

- [Figma Desktop](https://www.figma.com/downloads/)
- [Bun](https://bun.sh/) (runs the local relay and fast CLI path)
- Node.js >= 20 (for the test suite or CLI fallback)

## Setup

1. Clone this repository:
   ```sh
   git clone git@github.com:giliamverheide/figma-bridge.git
   cd figma-bridge
   ```
   *(Optional)* Link the CLI tools onto your `PATH`:
   ```sh
   npm link
   ```
2. In **Figma Desktop**, import the development plugin once:
   **Plugins → Development → Import plugin from manifest…** and select `plugin/manifest.json`.
3. In any Figma file you want to work on, run **Plugins → Development → Figma Bridge**.
   - Leave the small floating bar open (268×64px). It reconnects automatically if the relay restarts.
   - Click `▾` to expand the drawer for **Activity** (live job log with clickable node-ID chips), **Guard** (Read-only toggle, Protect existing nodes toggle, `+ Protect selection`, `+ Protect page`, copy IDs/file key), and **Files** (every connected Figma file across open tabs).

The relay starts automatically on the first CLI command (`localhost:38651`).

## CLI Commands

```sh
# Zero-code fast reads
figma-inspect [file|page|selection|<node-id|figma-url>...] [--file ...] [--page <name|id>] [--depth 4] [--raw]
figma-audit [page|selection|<node-id|figma-url>] [--file ...] [--page <name|id>] [--include-hidden] [--raw]
figma-tokens [--file ...] [--search <q>] [--raw]
figma-components [--file ...] [--search <q>] [--page ...] [--raw]
figma-find [name-query] [--file ...] [--page ...] [--all-pages] [--type FRAME,TEXT] [--text <q>] [--raw]

# Parallel binary image exports (PNG, JPG, SVG, PDF)
figma-png <out-dir> <node-id|figma-url|selection>... [--file ...] [--format png|jpg|svg|pdf] [--scale 2] [--width 1440] [--max-dim 1600]

# Arbitrary Plugin API JS or declarative specs
figma-run <job.js | -> [-e '<code>'] [--file <key|alias|name|figma-url>] [--page <name|id>] [--readonly] [--allow-remove] [--arg '<json>'] [--arg-file data.json] [--batch steps.json] [--raw]

# Bridge, multi-file & guardrail controls
figma-bridge status [--file ...]
figma-bridge files [--project <name>]
figma-bridge default [<file>|clear]
figma-bridge pause|resume [--file ...]
figma-bridge guard [--file ...] [--add-id 12:34] [--remove-id 12:34] [--readonly on|off] [--keep-existing on|off] [--alias ds] [--project web-app]
figma-bridge selftest [--file ...]
figma-bridge start|stop|restart
```

Every command outputs one JSON envelope `{ id, ok, result, error, code, ms, queuedMs, logs, warning }` (or raw `result` with `--raw`).

| Exit code | Meaning |
|---|---|
| `0` | Success |
| `1` | Job error or guardrail refusal (`JOB_ERROR`, `GUARD`, `GUARD_VIOLATION`, `WRONG_FILE`) |
| `2` | Bridge unavailable (`NOT_CONNECTED`, `PLUGIN_DISCONNECTED`, `RELAY_DOWN`) |
| `3` | Timeout (`TIMEOUT`, `QUEUE_TIMEOUT`) |
| `4` | Usage or ambiguous `--file` (`BAD_REQUEST`) |

## Multi-file, Multi-project & Multi-page Routing

- **`--file`** accepts a Figma file key, a full Figma URL (including `/branch/<branchKey>/` and `?node-id=`), a configured alias, or a case-insensitive substring of a connected file's name.
- **Omit `--file`**: automatically targets the connected file when only one tab is open. When multiple files are open, routes to your configured default (`figma-bridge default <file>`) or returns a clear list of connected files.
- **`--page <name|id>`**: finds, loads, and sets the job's current page before running — without switching your screen in Figma.

## Built-in `bridge.*` Toolkit (`figma-run`)

Every `figma-run` script receives `figma` (guarded & background-isolated), `bridge`, and `console` with top-level `await` and `return`:

- `bridge.pages()` / `await bridge.page(nameOrId)` — list pages or switch the job's page.
- `bridge.selection()` — read the current Figma selection, page, and viewport.
- `bridge.find(query, root?)` — fast native node search (`{ name, type, text, allPages, visibleOnly, limit }`).
- `await bridge.inspect(nodeOrId, { depth, compact, includeVars })` — compact design-context JSON with resolved variable names and hex fills.
- `await bridge.audit(rootOrId?, { includeHidden })` — native-speed audit (unbound hex fills/strokes, bound variable usage, fonts/sizes, missing text styles, zero-size nodes).
- `await bridge.rebind(rootOrId, { fills, strokes })` — bulk-rebind hardcoded hex colors or old variables to new variables across a subtree.
- `await bridge.setMode(nodeOrId, collection, mode)` — switch Light/Dark or any variable collection mode cleanly (raw `node.setExplicitVariableModeForCollection(collectionId, modeId)` is also auto-shimmed for `dynamic-page` mode).
- `await bridge.copyFrom(srcNodeOrId, targetParent?)` — safely copy a reference frame/component (even from a protected page) onto an unprotected working page without modifying the protected source.
- `await bridge.tokens({ search })` / `await bridge.var(nameOrId)` / `await bridge.bind(node, field, varName)` — cached variable & style lookup and one-line binding.
- `await bridge.components({ search })` / `await bridge.instantiate(nameOrIdOrKey, { variants, props, textOverrides })` — cached component catalog & variant instantiation.
- `await bridge.font(family, style)` / `await bridge.text(nodeOrSpec, str?)` — cross-job loaded-font cache and auto font loading before `.characters` writes.
- `bridge.hex('#RRGGBB')` / `bridge.paint('#RRGGBB', opacity)` — color helpers.
- `await bridge.patch(nodeOrId, spec)` / `await bridge.build(spec, parent?)` — declarative UI tree builder (parallel font preloading, variable binding by name, post-parenting `FILL`/`HUG` sizing, supports `FRAME`, `TEXT`, `RECT`, `ELLIPSE`, `LINE`, `SVG`, `INSTANCE`, `COMPONENT`, `SECTION`).
- `bridge.args` — parsed JSON passed via `--arg` or `--arg-file`.
- `await bridge.png(node, scale)` / `await bridge.export(node, opts)`.

## Guardrails & Security

- **Per-file config (`guard/<fileKey>.json`, gitignored):** see `guard/example.json`. Manage from the plugin UI or via `figma-bridge guard`.
- **Node Proxy pre-write guard:** reads of protected IDs are allowed; any write, move, delete, or clone on a protected subtree throws `GUARD` before touching Figma.
- **Local-only security:** relay binds only to `127.0.0.1` and `::1`, requires `Authorization: Bearer <state/token>` (`0600` in `0700` dir) with constant-time comparison, validates the `Host` header against DNS rebinding, and accepts plugin WebSockets only from `null` (sandboxed plugin iframe) or `https://*.figma.com` origins.

## Using with AI Agents

See [`AGENT-SNIPPET.md`](AGENT-SNIPPET.md) for a concise prompt snippet you can drop into `AGENTS.md`, `CLAUDE.md`, or worker instructions.

## Testing

```sh
npm test
```

Runs 32 end-to-end tests against the real relay, real CLI, and real `plugin/code.js` on isolated port `38699` using a mock `figma` runtime (`test/fake-plugin.mjs`) without touching any running bridge.

## License

[MIT](LICENSE)
