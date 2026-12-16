# Benchmarks

Measured locally on Apple Silicon macOS (Figma Desktop + Bun relay) against a real multi-page production design file (**15 pages**, **~1,000+ components**), targeting a single UI frame (~230×900 px) and a 5-frame batch.

- **Figma Bridge (Direct HTTP & CLI):** 1 warm-up call excluded, followed by **n = 10** sequential measured runs.
- **Figma REST API:** **n = 3** warm sequential runs per endpoint (9 total calls, staying below Tier 1's 10 req/min burst cap). Cold first-hit latencies on an uncached file/render are higher (~3.5s for node reads, ~8–9s for PNG renders) and are not used in the speedup ratios below.

## Summary (Warm Averages)

| Operation | Bridge HTTP (avg, n=10) | Bridge CLI (avg, n=10) | Figma REST API (avg, n=3) | Speedup (CLI / HTTP) |
|---|---:|---:|---:|---:|
| Simple read (`currentPage`) | **7.9 ms** | **100.1 ms** | — | — |
| List file pages (15 pages) | **16.3 ms** | **137.5 ms** | — | — |
| Inspect 1 frame (depth 4) | **37.7 ms** | **118.6 ms** | **821.0 ms** | **6.9× / 21.8×** |
| Read all tokens (cached) | **15.3 ms** | **108.0 ms** | *(Enterprise-only API)* | — |
| Export 1 PNG `@1x` to disk | **21.4 ms** | **126.4 ms** | **1,437.9 ms** | **11.4× / 67.2×** |
| Export 5 PNGs `@1x` to disk | **72.8 ms** | **141.1 ms** | **4,309.2 ms** | **30.5× / 59.2×** |

## Detailed Distributions

### Figma Bridge — Direct HTTP (`POST http://127.0.0.1:38651/run`, n = 10)

| Operation | Avg | Median (p50) | Min | Max | Inside Figma (avg) |
|---|---:|---:|---:|---:|---:|
| Simple read (`currentPage`) | 7.9 ms | 7.3 ms | 6.1 ms | 10.8 ms | 1.0 ms |
| List file pages (15 pages) | 16.3 ms | 15.8 ms | 12.4 ms | 23.4 ms | 7.4 ms |
| Inspect 1 frame (depth 4) | 37.7 ms | 36.2 ms | 27.2 ms | 52.9 ms | 27.7 ms |
| Read all tokens (cached) | 15.3 ms | 15.5 ms | 13.4 ms | 17.0 ms | 0.0 ms |
| Export 1 PNG `@1x` to disk | 21.4 ms | 20.6 ms | 18.8 ms | 25.7 ms | 15.3 ms |
| Export 5 PNGs `@1x` to disk | 72.8 ms | 64.3 ms | 50.1 ms | 111.3 ms | 61.0 ms |

### Figma Bridge — CLI (`bin/figma-*`, n = 10)

| Operation | Avg | Median (p50) | Min | Max | Inside Figma (avg) |
|---|---:|---:|---:|---:|---:|
| Simple read (`currentPage`) | 100.1 ms | 79.9 ms | 69.5 ms | 172.2 ms | 0.5 ms |
| List file pages (15 pages) | 137.5 ms | 127.5 ms | 86.1 ms | 241.1 ms | 7.0 ms |
| Inspect 1 frame (depth 4) | 118.6 ms | 98.1 ms | 86.7 ms | 214.1 ms | 19.4 ms |
| Read all tokens (cached) | 108.0 ms | 108.7 ms | 75.5 ms | 149.3 ms | 0.1 ms |
| Export 1 PNG `@1x` to disk | 126.4 ms | 107.9 ms | 83.9 ms | 287.9 ms | 15.6 ms |
| Export 5 PNGs `@1x` to disk | 141.1 ms | 143.5 ms | 113.6 ms | 167.4 ms | 43.4 ms |

*Note: ~80–90 ms of each CLI call is shell + runtime process startup; calling the local relay over HTTP directly eliminates that overhead.*

### Figma REST API (warm, n = 3)

| Operation | Avg | Median (p50) | Min | Max |
|---|---:|---:|---:|---:|
| `GET /v1/files/:key/nodes` (1 frame, depth 4) | 821.0 ms | 865.4 ms | 684.0 ms | 913.8 ms |
| `GET /v1/images` + PNG download (1 frame, `@1x`) | 1,437.9 ms | 1,465.8 ms | 1,354.6 ms | 1,493.1 ms |
| `GET /v1/images` + PNG downloads (5 frames, `@1x`) | 4,309.2 ms | 4,355.4 ms | 4,199.5 ms | 4,372.6 ms |

## Comparison with Official Figma MCP & REST API

| Dimension | Figma Bridge | Official Figma MCP | Figma REST API |
|---|---|---|---|
| **Typical latency** | **8–73 ms** (HTTP) / **100–141 ms** (CLI) | Multi-second (remote cloud + render) | **0.8–4.3 s** warm (3.5–9 s cold) |
| **Daily / burst limits** | **None** (local Plugin API) | **5,000/day** (Pro), **7,500/day** (Org), **10,000/day** (Ent) for Full seats + per-minute burst caps | Tiered per-minute limits (e.g., 10/min on Tier 1) |
| **Reads & writes** | Full Plugin API read + write + local binary export | Read + write (`use_figma`) + cloud features | Read-only (Variables API is Enterprise-only) |
| **Requires Figma Desktop** | Yes (file open with plugin running) | No (works headless) | No (works headless) |
| **Cloud-only features** | — | Named version saves, cross-library search, Code Connect, AI image/vector generation | Webhooks, version history, comments |

### Takeaways

- **Latency & iteration speed:** Because the bridge runs directly against the already-loaded document in Figma Desktop and streams binary exports over localhost WebSockets, inspect and screenshot loops are **7×–67× faster** than warm cloud API calls — keeping LLM reasoning as the only bottleneck.
- **Complementary with Official MCP:** Even with Figma's expanded Full-seat daily MCP allowances (5,000–10,000 calls/day), the bridge remains far faster for tight read/edit/screenshot loops and free of per-minute burst throttling, while Official MCP remains the right tool for headless access and cloud-only capabilities.
