#!/usr/bin/env node
// Figma Bridge CLI v2.0.0 — project-agnostic local Figma Plugin API bridge.
// Works under both Bun (fast path, ~7ms startup) and Node, across any Figma file or project.
//
//   figma-run <file.js | -> [-e <code>] [--file <key|alias|name|url>] [--page <name|id>]
//             [--readonly] [--allow-remove] [--arg <json>] [--arg-file <path>]
//             [--batch <file.json|->] [--raw] [--timeout 120s] [--label <text>]
//             [--wait-plugin 20s] [--queue-wait 30m]
//   figma-png <out-dir> <node-id|url|selection>... [--file ...] [--format png|jpg|svg|pdf]
//             [--scale 2] [--width <px>] [--height <px>] [--max-dim <px>] [--concurrency 4]
//   figma-inspect [file|page|selection|<node-id|url>...] [--file ...] [--page ...] [--depth 4] [--full] [--no-vars] [--max-nodes 400] [--raw]
//   figma-tokens [--file ...] [--search <q>] [--no-styles] [--refresh] [--raw]
//   figma-components [--file ...] [--search <q>] [--page ...] [--refresh] [--raw]
//   figma-find [name-query] [--file ...] [--page ...] [--all-pages] [--type FRAME,TEXT] [--text <q>] [--visible] [--limit 100] [--raw]
//   figma-bridge status [--file ...] | files | start | stop | restart | selftest [--file ...]
//                | pause [--file ...] | resume [--file ...] | guard [--file ...] [--add-id ...] [--remove-id ...] [--readonly on|off] [--keep-existing on|off] [--alias ...] [--project ...]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.FIGMA_BRIDGE_PORT || 38651);
const STATE_DIR = process.env.FIGMA_BRIDGE_STATE || path.join(HERE, "state");
const TOKEN_FILE = path.join(STATE_DIR, "token");
const LOG_FILE = path.join(STATE_DIR, "relay.log");

const EXIT = { ok: 0, job: 1, unavailable: 2, timeout: 3, usage: 4 };
const EXIT_BY_CODE = {
  JOB_ERROR: EXIT.job,
  GUARD: EXIT.job,
  GUARD_VIOLATION: EXIT.job,
  WRONG_FILE: EXIT.job,
  BAD_REQUEST: EXIT.usage,
  NOT_CONNECTED: EXIT.unavailable,
  PLUGIN_DISCONNECTED: EXIT.unavailable,
  RELAY_STOPPED: EXIT.unavailable,
  RELAY_DOWN: EXIT.unavailable,
  CANCELLED: EXIT.unavailable,
  TIMEOUT: EXIT.timeout,
  QUEUE_TIMEOUT: EXIT.timeout,
};

class UsageError extends Error {}

function parseFigmaUrl(input) {
  if (typeof input !== "string" || !input.includes("figma.com")) return null;
  try {
    const u = new URL(input);
    const parts = u.pathname.split("/").filter(Boolean);
    const idx = parts.findIndex((p) => ["design", "file", "board", "slides", "proto"].includes(p));
    if (idx === -1 || !parts[idx + 1]) return null;
    const key = parts[idx + 2] === "branch" && parts[idx + 3] ? parts[idx + 3] : parts[idx + 1];
    const nodeParam = u.searchParams.get("node-id");
    const nodeId = nodeParam ? normalizeId(decodeURIComponent(nodeParam)) : null;
    return { key, nodeId };
  } catch {
    return null;
  }
}

function fileKey(value) {
  if (value === undefined) return undefined;
  const parsed = parseFigmaUrl(value);
  return parsed ? parsed.key : value;
}

function normalizeId(id) {
  const s = String(id || "").trim();
  return /^\d+-\d+$/.test(s) ? s.replace("-", ":") : s;
}

function extForFormat(format) {
  const f = String(format || "PNG").toUpperCase();
  if (f === "JPG" || f === "JPEG") return "jpg";
  if (f === "SVG") return "svg";
  if (f === "PDF") return "pdf";
  return "png";
}

function fileNameFor(id, format) {
  return `${String(id).replace(/:/g, "-").replace(/[^A-Za-z0-9_-]/g, "_")}.${extForFormat(format)}`;
}

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function readToken() {
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    return null;
  }
}

function call(method, pathname, body) {
  const token = readToken();
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port: PORT,
        method,
        path: pathname,
        agent: false,
        headers: {
          host: `localhost:${PORT}`,
          authorization: `Bearer ${token ?? ""}`,
          ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}),
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: response.statusCode, body: JSON.parse(text) });
          } catch {
            resolve({ status: response.statusCode, body: { ok: false, error: text } });
          }
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function findBun() {
  const candidates = [process.env.FIGMA_BRIDGE_BUN, path.join(os.homedir(), ".bun/bin/bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"];
  for (const candidate of candidates) if (candidate && fs.existsSync(candidate)) return candidate;
  return "bun";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function health() {
  try {
    return await call("GET", "/health");
  } catch (error) {
    return { status: 0, error };
  }
}

async function ensureRelay() {
  let answer = await health();
  if (answer.status === 200) return answer.body;
  if (answer.status === 401) throw Object.assign(new Error(`the relay on port ${PORT} refused the token in ${TOKEN_FILE}; run figma-bridge stop, then retry`), { code: "RELAY_DOWN" });
  if (answer.status !== 0) throw Object.assign(new Error(`something else answers on port ${PORT} (HTTP ${answer.status})`), { code: "RELAY_DOWN" });
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(LOG_FILE, "a", 0o600);
  const child = spawn(findBun(), [path.join(HERE, "relay.mjs")], { detached: true, stdio: ["ignore", logFd, logFd], env: process.env });
  child.on("error", () => {});
  child.unref();
  fs.closeSync(logFd);
  for (let i = 0; i < 60; i += 1) {
    await sleep(60);
    answer = await health();
    if (answer.status === 200) return answer.body;
  }
  throw Object.assign(new Error(`could not start the relay (bun ${findBun()}); see ${LOG_FILE}`), { code: "RELAY_DOWN" });
}

function parseDuration(text, flag) {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(String(text));
  if (!match) throw new UsageError(`${flag} takes a duration such as 90s, 5m or 120000`);
  const unit = { ms: 1, s: 1000, m: 60000 }[match[2] ?? "ms"];
  return Math.round(Number(match[1]) * unit);
}

function parseArgs(args, valueFlags, switches = [], multiFlags = []) {
  const options = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (valueFlags.includes(arg) || multiFlags.includes(arg)) {
      if (i + 1 >= args.length) throw new UsageError(`${arg} needs a value`);
      const val = args[(i += 1)];
      if (multiFlags.includes(arg)) {
        if (!options[arg]) options[arg] = [];
        options[arg].push(val);
      } else {
        options[arg] = val;
      }
    } else if (arg.startsWith("--") && arg.includes("=")) {
      const k = arg.split("=")[0];
      const v = arg.slice(arg.indexOf("=") + 1);
      if (multiFlags.includes(k)) {
        if (!options[k]) options[k] = [];
        options[k].push(v);
      } else if (valueFlags.includes(k)) {
        options[k] = v;
      } else {
        throw new UsageError(`unknown option ${k}`);
      }
    } else if (switches.includes(arg)) {
      options[arg] = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg.startsWith("-") && arg !== "-") {
      throw new UsageError(`unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { options, positional };
}

// Fast path: POST directly without an extra GET /health round-trip; start relay only on ECONNREFUSED.
async function postRelay(pathname, body) {
  try {
    let answer;
    for (let attempt = 0; ; attempt += 1) {
      try {
        answer = await call("POST", pathname, body);
        break;
      } catch (error) {
        if (error.code !== "ECONNREFUSED" || attempt >= 5) throw error;
        await ensureRelay();
        if (attempt > 0) await sleep(200);
      }
    }
    if (answer.status === 401) {
      return fail("RELAY_DOWN", `the relay on port ${PORT} refused the token in ${TOKEN_FILE}; run figma-bridge stop, then retry`);
    }
    if (answer.status !== 200) {
      return fail(answer.status === 400 ? "BAD_REQUEST" : "RELAY_DOWN", answer.body?.error ?? `HTTP ${answer.status}`);
    }
    return answer.body;
  } catch (error) {
    if (error.code === "RELAY_DOWN") return fail("RELAY_DOWN", error.message);
    return fail("RELAY_DOWN", `lost the relay while waiting for the job (${error.code ?? error.message}); it may or may not have run`);
  }
}

const runJob = (spec) => postRelay("/run", spec);

// ---- Commands ----

const RUN_USAGE = "usage: figma-run <file.js | -> [-e <code>] [--file <key|alias|name|url>] [--page <name|id>] [--readonly] [--allow-remove] [--arg <json>] [--arg-file <path>] [--batch <file.json|->] [--raw] [--timeout 120s] [--label <text>] [--wait-plugin 20s] [--queue-wait 30m]";

async function commandRun(args) {
  const { options, positional } = parseArgs(
    args,
    ["-e", "--timeout", "--label", "--wait-plugin", "--queue-wait", "--file", "--page", "--arg", "--arg-file", "--batch"],
    ["--allow-remove", "--readonly", "--raw", "--continue-on-error"],
  );
  if (options.help) return { usage: RUN_USAGE };

  let jobArgs;
  if (options["--arg"] !== undefined) {
    try { jobArgs = JSON.parse(options["--arg"]); } catch (e) { throw new UsageError(`--arg is not valid JSON: ${e.message}`); }
  } else if (options["--arg-file"] !== undefined) {
    try { jobArgs = JSON.parse(fs.readFileSync(path.resolve(options["--arg-file"]), "utf8")); } catch (e) { throw new UsageError(`--arg-file could not be parsed as JSON: ${e.message}`); }
  }

  if (options["--batch"] !== undefined) {
    const raw = options["--batch"] === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(options["--batch"]), "utf8");
    let steps;
    try { steps = JSON.parse(raw); } catch (e) { throw new UsageError(`--batch is not valid JSON: ${e.message}`); }
    if (!Array.isArray(steps) || !steps.length) throw new UsageError("--batch expects a non-empty JSON array of steps");
    const ans = await runJob({
      kind: "batch",
      steps,
      continueOnError: Boolean(options["--continue-on-error"]),
      file: fileKey(options["--file"]),
      page: options["--page"],
      readOnly: options["--readonly"] ? true : undefined,
      allowRemove: options["--allow-remove"] ? true : undefined,
      label: options["--label"] ?? `batch (${steps.length})`,
      timeoutMs: options["--timeout"] ? parseDuration(options["--timeout"], "--timeout") : undefined,
      waitForPluginMs: options["--wait-plugin"] ? parseDuration(options["--wait-plugin"], "--wait-plugin") : undefined,
      queueWaitMs: options["--queue-wait"] ? parseDuration(options["--queue-wait"], "--queue-wait") : undefined,
    });
    return { ...ans, _raw: Boolean(options["--raw"]) };
  }

  let code;
  if (options["-e"] !== undefined) code = options["-e"];
  else if (positional.length === 1) code = positional[0] === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(positional[0]), "utf8");
  else throw new UsageError(RUN_USAGE);

  const ans = await runJob({
    kind: "code",
    code,
    file: fileKey(options["--file"]),
    page: options["--page"],
    readOnly: options["--readonly"] ? true : undefined,
    args: jobArgs,
    allowRemove: options["--allow-remove"] ? true : undefined,
    label: options["--label"] ?? (positional[0] && positional[0] !== "-" ? path.basename(positional[0]) : undefined),
    timeoutMs: options["--timeout"] ? parseDuration(options["--timeout"], "--timeout") : undefined,
    waitForPluginMs: options["--wait-plugin"] ? parseDuration(options["--wait-plugin"], "--wait-plugin") : undefined,
    queueWaitMs: options["--queue-wait"] ? parseDuration(options["--queue-wait"], "--queue-wait") : undefined,
  });
  return { ...ans, _raw: Boolean(options["--raw"]) };
}

const PNG_USAGE = "usage: figma-png <out-dir> <node-id|url|selection>... [--file <key|alias|name|url>] [--format png|jpg|svg|pdf] [--scale 2] [--width <px>] [--height <px>] [--max-dim <px>] [--concurrency 4] [--timeout 120s]";

async function commandPng(args) {
  const { options, positional } = parseArgs(
    args,
    ["--scale", "--format", "--width", "--height", "--max-dim", "--concurrency", "--timeout", "--wait-plugin", "--file"],
    ["--raw"],
  );
  if (options.help) return { usage: PNG_USAGE };
  if (positional.length < 2) throw new UsageError(PNG_USAGE);
  const [outDir, ...rawTargets] = positional;
  const scale = options["--scale"] === undefined ? 2 : Number(options["--scale"]);
  if (!(scale > 0 && scale <= 4)) throw new UsageError("--scale takes a number from 0.01 to 4");
  const format = (options["--format"] || "PNG").toUpperCase();
  if (!["PNG", "JPG", "JPEG", "SVG", "PDF"].includes(format)) throw new UsageError("--format must be png, jpg, svg or pdf");

  let inferredFile = fileKey(options["--file"]);
  const ids = [];
  for (const t of rawTargets) {
    const parsed = parseFigmaUrl(t);
    if (parsed) {
      if (!inferredFile) inferredFile = parsed.key;
      if (parsed.nodeId) ids.push(parsed.nodeId);
      else throw new UsageError(`Figma URL has no node-id query parameter: ${t}`);
    } else if (t === "selection") {
      ids.push("selection");
    } else {
      ids.push(normalizeId(t));
    }
  }

  const resolvedOutDir = path.resolve(outDir);
  const answer = await runJob({
    kind: "png",
    file: inferredFile,
    ids,
    scale,
    format,
    width: options["--width"] ? Number(options["--width"]) : undefined,
    height: options["--height"] ? Number(options["--height"]) : undefined,
    maxDim: options["--max-dim"] ? Number(options["--max-dim"]) : undefined,
    concurrency: options["--concurrency"] ? Number(options["--concurrency"]) : undefined,
    outDir: resolvedOutDir,
    label: `${format.toLowerCase()} ${ids.length} node(s)`,
    timeoutMs: options["--timeout"] ? parseDuration(options["--timeout"], "--timeout") : undefined,
    waitForPluginMs: options["--wait-plugin"] ? parseDuration(options["--wait-plugin"], "--wait-plugin") : undefined,
  });

  if (!Array.isArray(answer.result)) return { ...answer, _raw: Boolean(options["--raw"]) };

  // v2 relay writes files directly from binary frames and returns `path`; legacy relay returns `base64`.
  const needsWrite = answer.result.some((item) => item.base64 && !item.path);
  if (needsWrite) fs.mkdirSync(resolvedOutDir, { recursive: true });
  const files = answer.result.map((item) => {
    if (item.path || item.error) return item;
    if (!item.base64) return { id: item.id, error: item.error || "empty export" };
    const dest = path.resolve(resolvedOutDir, fileNameFor(item.id, item.format || format));
    const bytes = Buffer.from(item.base64, "base64");
    fs.writeFileSync(dest, bytes);
    return { id: item.id, name: item.name, path: dest, width: item.width, height: item.height, scale: item.scale, format: item.format || format, bytes: bytes.length };
  });
  const { result, ...rest } = answer;
  return { ...rest, result: files, _raw: Boolean(options["--raw"]) };
}

const INSPECT_USAGE = "usage: figma-inspect [file|page|selection|<node-id|url>...] [--file ...] [--page <name|id>] [--depth 4] [--full] [--no-vars] [--max-nodes 400] [--raw]";

async function commandInspect(args) {
  const { options, positional } = parseArgs(
    args,
    ["--file", "--page", "--depth", "--max-nodes", "--timeout", "--wait-plugin"],
    ["--full", "--no-vars", "--raw"],
  );
  if (options.help) return { usage: INSPECT_USAGE };

  let inferredFile = fileKey(options["--file"]);
  let target = "file";
  const ids = [];

  if (positional.length === 1 && ["file", "page", "selection"].includes(positional[0])) {
    target = positional[0];
  } else if (positional.length > 0) {
    target = "ids";
    for (const p of positional) {
      const parsed = parseFigmaUrl(p);
      if (parsed) {
        if (!inferredFile) inferredFile = parsed.key;
        if (parsed.nodeId) ids.push(parsed.nodeId);
        else target = "file";
      } else {
        ids.push(normalizeId(p));
      }
    }
  } else if (options["--page"]) {
    target = "page";
  }

  const ans = await runJob({
    kind: "inspect",
    file: inferredFile,
    page: options["--page"],
    target,
    ids: ids.length ? ids : undefined,
    depth: options["--depth"] !== undefined ? Number(options["--depth"]) : 4,
    compact: !options["--full"],
    includeVars: !options["--no-vars"],
    maxNodes: options["--max-nodes"] ? Number(options["--max-nodes"]) : undefined,
    label: `inspect ${target === "ids" ? ids.join(",") : target}`,
    timeoutMs: options["--timeout"] ? parseDuration(options["--timeout"], "--timeout") : undefined,
    waitForPluginMs: options["--wait-plugin"] ? parseDuration(options["--wait-plugin"], "--wait-plugin") : undefined,
  });
  return { ...ans, _raw: Boolean(options["--raw"]) };
}

const AUDIT_USAGE = "usage: figma-audit [page|selection|<node-id|url>] [--file ...] [--page <name|id>] [--include-hidden] [--raw]";

async function commandAudit(args) {
  const { options, positional } = parseArgs(
    args,
    ["--file", "--page", "--sample-limit", "--timeout", "--wait-plugin"],
    ["--include-hidden", "--raw"],
  );
  if (options.help) return { usage: AUDIT_USAGE };
  let inferredFile = fileKey(options["--file"]);
  let target = "page";
  const ids = [];
  if (positional.length === 1 && ["page", "selection"].includes(positional[0])) {
    target = positional[0];
  } else if (positional.length > 0) {
    target = "ids";
    const parsed = parseFigmaUrl(positional[0]);
    if (parsed) {
      if (!inferredFile) inferredFile = parsed.key;
      if (parsed.nodeId) ids.push(parsed.nodeId);
    } else {
      ids.push(normalizeId(positional[0]));
    }
  }
  const ans = await runJob({
    kind: "audit",
    file: inferredFile,
    page: options["--page"],
    target,
    ids: ids.length ? ids : undefined,
    includeHidden: Boolean(options["--include-hidden"]),
    sampleLimit: options["--sample-limit"] ? Number(options["--sample-limit"]) : undefined,
    label: `audit ${ids[0] || options["--page"] || target}`,
    timeoutMs: options["--timeout"] ? parseDuration(options["--timeout"], "--timeout") : undefined,
    waitForPluginMs: options["--wait-plugin"] ? parseDuration(options["--wait-plugin"], "--wait-plugin") : undefined,
  });
  return { ...ans, _raw: Boolean(options["--raw"]) };
}

const TOKENS_USAGE = "usage: figma-tokens [--file ...] [--search <q>] [--no-styles] [--refresh] [--raw]";

async function commandTokens(args) {
  const { options } = parseArgs(args, ["--file", "--search", "--timeout", "--wait-plugin"], ["--no-styles", "--refresh", "--raw"]);
  if (options.help) return { usage: TOKENS_USAGE };
  const ans = await runJob({
    kind: "tokens",
    file: fileKey(options["--file"]),
    search: options["--search"],
    includeStyles: !options["--no-styles"],
    refresh: Boolean(options["--refresh"]),
    label: options["--search"] ? `tokens:${options["--search"]}` : "tokens",
    timeoutMs: options["--timeout"] ? parseDuration(options["--timeout"], "--timeout") : undefined,
    waitForPluginMs: options["--wait-plugin"] ? parseDuration(options["--wait-plugin"], "--wait-plugin") : undefined,
  });
  return { ...ans, _raw: Boolean(options["--raw"]) };
}

const COMPONENTS_USAGE = "usage: figma-components [--file ...] [--search <q>] [--page <name|id>] [--refresh] [--raw]";

async function commandComponents(args) {
  const { options } = parseArgs(args, ["--file", "--search", "--page", "--timeout", "--wait-plugin"], ["--refresh", "--raw"]);
  if (options.help) return { usage: COMPONENTS_USAGE };
  const ans = await runJob({
    kind: "components",
    file: fileKey(options["--file"]),
    search: options["--search"],
    page: options["--page"],
    refresh: Boolean(options["--refresh"]),
    label: options["--search"] ? `components:${options["--search"]}` : "components",
    timeoutMs: options["--timeout"] ? parseDuration(options["--timeout"], "--timeout") : undefined,
    waitForPluginMs: options["--wait-plugin"] ? parseDuration(options["--wait-plugin"], "--wait-plugin") : undefined,
  });
  return { ...ans, _raw: Boolean(options["--raw"]) };
}

const FIND_USAGE = "usage: figma-find [name-query] [--file ...] [--page <name|id>] [--all-pages] [--type FRAME,TEXT] [--text <q>] [--visible] [--limit 100] [--raw]";

async function commandFind(args) {
  const { options, positional } = parseArgs(
    args,
    ["--file", "--page", "--type", "--text", "--limit", "--timeout", "--wait-plugin"],
    ["--all-pages", "--visible", "--raw"],
  );
  if (options.help) return { usage: FIND_USAGE };
  const nodeType = options["--type"] ? options["--type"].split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : undefined;
  const query = positional.join(" ").trim() || undefined;
  const ans = await runJob({
    kind: "find",
    file: fileKey(options["--file"]),
    page: options["--page"],
    query,
    nodeType,
    text: options["--text"],
    limit: options["--limit"] ? Number(options["--limit"]) : undefined,
    allPages: Boolean(options["--all-pages"]),
    visibleOnly: Boolean(options["--visible"]),
    label: `find ${query || options["--text"] || options["--type"] || "*"}`,
    timeoutMs: options["--timeout"] ? parseDuration(options["--timeout"], "--timeout") : undefined,
    waitForPluginMs: options["--wait-plugin"] ? parseDuration(options["--wait-plugin"], "--wait-plugin") : undefined,
  });
  return { ...ans, _raw: Boolean(options["--raw"]) };
}

function parseBoolFlag(val, flag) {
  const s = String(val).toLowerCase();
  if (["on", "true", "1", "yes"].includes(s)) return true;
  if (["off", "false", "0", "no"].includes(s)) return false;
  throw new UsageError(`${flag} expects on|off (or true|false)`);
}

const BRIDGE_USAGE = "usage: figma-bridge status [--file ...] | files [--project <name>] | default [<file>|clear] | start | stop | restart | selftest [--file ...] | pause [--file ...] | resume [--file ...] | guard [--file ...] [--add-id <id>] [--remove-id <id>] [--readonly on|off] [--keep-existing on|off] [--auto-pause on|off] [--alias <name>] [--project <name>]";

async function commandBridge(args) {
  const [sub, ...rest] = args;
  if (!sub || sub === "-h" || sub === "--help") return { usage: BRIDGE_USAGE };

  if (sub === "status") {
    const { options } = parseArgs(rest, ["--file"]);
    const rawFile = options["--file"];
    const file = fileKey(rawFile);
    const answer = await health();
    if (answer.status === 200) {
      let entry = null;
      if (file && answer.body.files) {
        entry = answer.body.files[file];
        if (!entry) {
          const lower = String(rawFile).toLowerCase();
          const matchKey = Object.keys(answer.body.files).find((k) => {
            const f = answer.body.files[k];
            return (f.aliases || []).some((a) => a.toLowerCase() === lower) || (f.name || "").toLowerCase().includes(lower);
          });
          if (matchKey) entry = answer.body.files[matchKey];
        }
      }
      const isConnected = file ? Boolean(entry && entry.connected) : Boolean(answer.body.connected);
      const message = entry
        ? `${entry.name}: ${isConnected ? "plugin connected" : "plugin not connected"}`
        : file
          ? `file ${rawFile}: plugin not connected`
          : answer.body.message;
      return { ...answer.body, ok: isConnected, code: isConnected ? undefined : "NOT_CONNECTED", error: isConnected ? undefined : message };
    }
    return fail("RELAY_DOWN", answer.status ? `relay answered HTTP ${answer.status}` : `relay not running on port ${PORT} (figma-run and figma-png start it)`);
  }

  if (sub === "files") {
    const { options } = parseArgs(rest, ["--project"]);
    const answer = await health();
    if (answer.status !== 200) return fail("RELAY_DOWN", `relay not running on port ${PORT}`);
    let connectedFiles = answer.body.connectedFiles || [];
    let files = answer.body.files || {};
    if (options["--project"]) {
      const p = options["--project"].toLowerCase();
      connectedFiles = connectedFiles.filter((f) => (f.project || "").toLowerCase() === p);
      files = Object.fromEntries(Object.entries(files).filter(([, f]) => (f.project || "").toLowerCase() === p));
    }
    return { ok: true, defaultFile: answer.body.defaultFile || null, connectedCount: connectedFiles.length, connectedFiles, files };
  }

  if (sub === "default") {
    const target = rest[0];
    if (!target) return postRelay("/default", {});
    if (target === "clear" || target === "none") return postRelay("/default", { clear: true });
    return postRelay("/default", { file: fileKey(target) });
  }

  if (sub === "start") {
    try {
      return { ...(await ensureRelay()), ok: true };
    } catch (error) {
      return fail("RELAY_DOWN", error.message);
    }
  }

  if (sub === "stop") {
    try {
      const answer = await call("POST", "/shutdown");
      return answer.status === 200 ? { ok: true, stopped: true } : fail("RELAY_DOWN", `relay refused: HTTP ${answer.status}`);
    } catch {
      return { ok: true, stopped: false, note: "relay was not running" };
    }
  }

  if (sub === "restart") {
    // Wait briefly until idle so we never drop an active job.
    for (let i = 0; i < 60; i += 1) {
      const h = await health();
      if (h.status !== 200) break;
      if (!h.body.running && !h.body.queued) break;
      await sleep(250);
    }
    try { await call("POST", "/shutdown"); } catch {}
    for (let i = 0; i < 30; i += 1) {
      await sleep(80);
      const h = await health();
      if (h.status === 0) break;
    }
    try {
      const started = await ensureRelay();
      return { ...started, ok: true, restarted: true };
    } catch (error) {
      return fail("RELAY_DOWN", error.message);
    }
  }

  if (sub === "selftest") {
    const { options } = parseArgs(rest, ["--file"]);
    return runJob({ kind: "selftest", label: "guard selftest", file: fileKey(options["--file"]) });
  }

  if (sub === "pause" || sub === "resume") {
    const { options } = parseArgs(rest, ["--file"]);
    return postRelay("/guard", { file: fileKey(options["--file"]), patch: { paused: sub === "pause" } });
  }

  if (sub === "guard") {
    const { options } = parseArgs(rest, ["--file", "--readonly", "--keep-existing", "--auto-pause", "--project"], [], ["--add-id", "--remove-id", "--alias"]);
    const patch = {};
    if (options["--add-id"]) patch.addProtectedIds = options["--add-id"].map(normalizeId);
    if (options["--remove-id"]) patch.removeProtectedIds = options["--remove-id"].map(normalizeId);
    if (options["--readonly"] !== undefined) patch.readOnly = parseBoolFlag(options["--readonly"], "--readonly");
    if (options["--keep-existing"] !== undefined) patch.keepsExisting = parseBoolFlag(options["--keep-existing"], "--keep-existing");
    if (options["--auto-pause"] !== undefined) patch.autoPause = parseBoolFlag(options["--auto-pause"], "--auto-pause");
    if (options["--project"] !== undefined) patch.project = options["--project"];
    if (options["--alias"]) patch.aliases = options["--alias"];
    return postRelay("/guard", { file: fileKey(options["--file"]), patch });
  }

  throw new UsageError(BRIDGE_USAGE);
}

export async function main(command, args) {
  let answer;
  try {
    if (command === "run") answer = await commandRun(args);
    else if (command === "png") answer = await commandPng(args);
    else if (command === "inspect") answer = await commandInspect(args);
    else if (command === "audit") answer = await commandAudit(args);
    else if (command === "tokens") answer = await commandTokens(args);
    else if (command === "components") answer = await commandComponents(args);
    else if (command === "find") answer = await commandFind(args);
    else if (command === "bridge") answer = await commandBridge(args);
    else throw new UsageError("usage: cli.mjs run|png|inspect|audit|tokens|components|find|bridge ...");
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = EXIT.usage;
      return;
    }
    if (error.code === "ENOENT") answer = fail("BAD_REQUEST", error.message);
    else throw error;
  }
  if (answer.usage) {
    process.stdout.write(`${answer.usage}\n`);
    return;
  }
  const raw = Boolean(answer._raw);
  if ("_raw" in answer) delete answer._raw;

  if (raw && answer.ok) {
    const out = typeof answer.result === "string" ? answer.result : JSON.stringify(answer.result, null, 2);
    process.stdout.write(`${out}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
  if (answer.ok) return;
  process.stderr.write(`figma bridge: ${answer.code ?? "ERROR"}: ${String(answer.error ?? "").split("\n")[0]}\n`);
  process.exitCode = EXIT_BY_CODE[answer.code] ?? EXIT.job;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv[2], process.argv.slice(3));
}
