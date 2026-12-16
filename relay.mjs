#!/usr/bin/env bun
// Figma Bridge relay v2.0.0: generic local HTTP + WebSocket daemon between CLI workers and Figma plugins.
// Works across any Figma file, project, or page automatically — per-file rules, aliases, and
// project tags live in guard/<fileKey>.json, with zero hardcoded project keys in code.
//
//   POST /run      { kind?, code?, ids?, scale?, format?, width?, height?, maxDim?, outDir?, page?,
//                    readOnly?, args?, steps?, target?, depth?, compact?, search?, query?, type?, text?,
//                    timeoutMs?, label?, waitForPluginMs?, queueWaitMs?, file?, allowRemove? }
//   POST /batch    { jobs: [...] }   (runs multiple specs over one HTTP connection)
//   POST /guard    { file, patch }   (updates guard/<file>.json and pushes config to plugin)
//   GET  /health   -> relay, connected plugins, files and queue state
//   POST /shutdown -> stops the relay cleanly
//   WS   /plugin   the Figma plugin UI connects here (null or figma.com origin only)
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const VERSION = "2.2.0";
const PORT = Number(process.env.FIGMA_BRIDGE_PORT || 38651);
const STATE_DIR = process.env.FIGMA_BRIDGE_STATE || path.join(import.meta.dir, "state");
const TOKEN_FILE = path.join(STATE_DIR, "token");
const PID_FILE = path.join(STATE_DIR, "relay.pid");
const REGISTRY_FILE = path.join(STATE_DIR, "registry.json");
const GUARD_DIR = process.env.FIGMA_BRIDGE_GUARD_DIR || path.join(import.meta.dir, "guard");
const PLUGIN_CODE_PATH = path.join(import.meta.dir, "plugin", "code.js");

const ANSWER_GRACE_MS = Number(process.env.FIGMA_BRIDGE_ANSWER_GRACE_MS || 15000);
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 30 * 60000;
const DEFAULT_WAIT_FOR_PLUGIN_MS = 20000;
const DEFAULT_QUEUE_WAIT_MS = 30 * 60000;

const DEFAULT_FILE_PATH = path.join(STATE_DIR, "default-file");

function log(...parts) {
  console.log(new Date().toISOString(), ...parts);
}

// Read plugin version on disk (cached by mtime) so older open plugins know an update is ready.
let cachedDiskVersion = { mtimeMs: 0, version: VERSION };
function getDiskPluginVersion() {
  try {
    const stat = fs.statSync(PLUGIN_CODE_PATH);
    if (stat.mtimeMs === cachedDiskVersion.mtimeMs) return cachedDiskVersion.version;
    const head = fs.readFileSync(PLUGIN_CODE_PATH, "utf8").slice(0, 2000);
    const match = /BRIDGE_VERSION\s*=\s*["']([^"']+)["']/.exec(head);
    cachedDiskVersion = { mtimeMs: stat.mtimeMs, version: match ? match[1] : VERSION };
    return cachedDiskVersion.version;
  } catch {
    return VERSION;
  }
}

function readOrCreateToken() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(STATE_DIR, 0o700);
  try {
    fs.writeFileSync(TOKEN_FILE, randomBytes(32).toString("hex") + "\n", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  fs.chmodSync(TOKEN_FILE, 0o600);
  const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
  if (token.length < 32) throw new Error(`token in ${TOKEN_FILE} is too short`);
  return token;
}

const TOKEN = readOrCreateToken();
const TOKEN_BYTES = Buffer.from(`Bearer ${TOKEN}`);

function isAuthorized(request) {
  const given = Buffer.from(request.headers.get("authorization") || "");
  return given.length === TOKEN_BYTES.length && timingSafeEqual(given, TOKEN_BYTES);
}

function isLocalHost(request) {
  const host = (request.headers.get("host") || "").toLowerCase();
  return [`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`].includes(host);
}

function isPluginOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return true;
  try {
    const { protocol, hostname } = new URL(origin);
    return protocol === "https:" && (hostname === "figma.com" || hostname.endsWith(".figma.com"));
  } catch {
    return false;
  }
}

// ---- Dynamic file registry + per-file guard config (100% config-driven, zero hardcoded keys) ----

const fileRegistry = new Map();

function loadRegistry() {
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
    for (const [key, entry] of Object.entries(data || {})) {
      fileRegistry.set(key, { key, aliases: [], ...entry });
    }
  } catch {}
  // Also discover any configured files in guard/*.json (aliases, project tags, protectedIds).
  try {
    for (const name of fs.readdirSync(GUARD_DIR)) {
      if (!name.endsWith(".json")) continue;
      const key = name.slice(0, -5);
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(GUARD_DIR, name), "utf8"));
        const prev = fileRegistry.get(key) || { key, aliases: [] };
        fileRegistry.set(key, {
          ...prev,
          key,
          name: raw.name || prev.name,
          project: raw.project || prev.project,
          aliases: Array.isArray(raw.aliases) ? [...new Set([...(prev.aliases || []), ...raw.aliases])] : (prev.aliases || []),
          default: Boolean(raw.default || prev.default),
        });
      } catch {}
    }
  } catch {}
}

function saveRegistry() {
  try {
    const out = {};
    for (const [key, entry] of fileRegistry) out[key] = entry;
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  } catch {}
}

function getDefaultFileKey() {
  try {
    const saved = fs.readFileSync(DEFAULT_FILE_PATH, "utf8").trim();
    if (saved) return saved;
  } catch {}
  for (const [key] of fileRegistry) {
    if (readGuardConfig(key).default) return key;
  }
  return null;
}

function setDefaultFileKey(fileKey) {
  if (!fileKey) {
    try { fs.unlinkSync(DEFAULT_FILE_PATH); } catch {}
    return null;
  }
  fs.writeFileSync(DEFAULT_FILE_PATH, `${fileKey}\n`, { mode: 0o600 });
  return fileKey;
}

loadRegistry();

function safeGuardFileName(fileKey) {
  return String(fileKey).replace(/[^A-Za-z0-9._:-]/g, "_");
}

function readGuardConfig(fileKey) {
  const base = {
    fixedIds: [],
    protectedIds: [],
    keepsExisting: false,
    readOnly: false,
    autoPause: true,
    aliases: [],
    project: undefined,
    default: false,
  };
  if (!fileKey) return base;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(GUARD_DIR, `${safeGuardFileName(fileKey)}.json`), "utf8"));
    const fixedIds = Array.isArray(raw.fixedIds) ? raw.fixedIds.filter((id) => typeof id === "string" && id) : [];
    const protectedIds = [...new Set([...fixedIds, ...(Array.isArray(raw.protectedIds) ? raw.protectedIds.filter((id) => typeof id === "string" && id) : [])])];
    return {
      fixedIds,
      protectedIds,
      keepsExisting: typeof raw.keepsExisting === "boolean" ? raw.keepsExisting : false,
      readOnly: typeof raw.readOnly === "boolean" ? raw.readOnly : false,
      autoPause: typeof raw.autoPause === "boolean" ? raw.autoPause : true,
      aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((a) => typeof a === "string" && a) : [],
      project: typeof raw.project === "string" ? raw.project : undefined,
      name: typeof raw.name === "string" ? raw.name : undefined,
      default: Boolean(raw.default),
    };
  } catch (error) {
    if (error.code !== "ENOENT") log(`guard config for ${fileKey} unreadable: ${error.message}`);
    return base;
  }
}

function writeGuardConfig(fileKey, patch) {
  const current = readGuardConfig(fileKey);
  const next = { ...current };
  const idSet = new Set(current.protectedIds);
  if (Array.isArray(patch.protectedIds)) {
    idSet.clear();
    for (const id of current.fixedIds) idSet.add(id);
    for (const id of patch.protectedIds) if (typeof id === "string" && id) idSet.add(id);
  }
  if (Array.isArray(patch.addProtectedIds)) {
    for (const id of patch.addProtectedIds) if (typeof id === "string" && id) idSet.add(id);
  }
  if (Array.isArray(patch.removeProtectedIds)) {
    for (const id of patch.removeProtectedIds) {
      if (!current.fixedIds.includes(id)) idSet.delete(id);
    }
  }
  next.protectedIds = [...idSet];
  if (typeof patch.keepsExisting === "boolean") next.keepsExisting = patch.keepsExisting;
  if (typeof patch.readOnly === "boolean") next.readOnly = patch.readOnly;
  if (typeof patch.autoPause === "boolean") next.autoPause = patch.autoPause;
  if (typeof patch.project === "string") next.project = patch.project;
  if (Array.isArray(patch.aliases)) next.aliases = [...new Set(patch.aliases.filter((a) => typeof a === "string" && a))];
  if (typeof patch.paused === "boolean") {
    if (patch.paused) pausedFiles.add(fileKey);
    else pausedFiles.delete(fileKey);
  }

  const hasDurableChange = ["protectedIds", "addProtectedIds", "removeProtectedIds", "keepsExisting", "readOnly", "autoPause", "project", "aliases"].some((k) => patch[k] !== undefined);
  if (hasDurableChange) {
    fs.mkdirSync(GUARD_DIR, { recursive: true, mode: 0o700 });
    const toWrite = {};
    if (next.name || fileRegistry.get(fileKey)?.name) toWrite.name = next.name || fileRegistry.get(fileKey)?.name;
    if (next.project) toWrite.project = next.project;
    if (next.aliases.length) toWrite.aliases = next.aliases;
    if (next.default) toWrite.default = true;
    if (next.fixedIds.length) toWrite.fixedIds = next.fixedIds;
    toWrite.protectedIds = next.protectedIds;
    if (next.keepsExisting) toWrite.keepsExisting = true;
    if (next.readOnly) toWrite.readOnly = true;
    if (next.autoPause === false) toWrite.autoPause = false;
    fs.writeFileSync(path.join(GUARD_DIR, `${safeGuardFileName(fileKey)}.json`), JSON.stringify(toWrite, null, 2) + "\n", { mode: 0o600 });
    const prev = fileRegistry.get(fileKey) || { key: fileKey, aliases: [] };
    fileRegistry.set(fileKey, { ...prev, key: fileKey, project: next.project ?? prev.project, aliases: next.aliases });
    saveRegistry();
  }
  return next;
}

// Parse Figma URLs: /design/:key/branch/:branchKey/... or /design/:key/... or /file/:key/...
function extractKeyFromUrl(input) {
  if (typeof input !== "string" || !input.includes("figma.com")) return null;
  try {
    const u = new URL(input);
    const parts = u.pathname.split("/").filter(Boolean);
    const idx = parts.findIndex((p) => ["design", "file", "board", "slides", "proto"].includes(p));
    if (idx === -1 || !parts[idx + 1]) return null;
    if (parts[idx + 2] === "branch" && parts[idx + 3]) return parts[idx + 3];
    return parts[idx + 1];
  } catch {
    return null;
  }
}

// ---- Plugin & Queue State ----

let jobSeq = 0;
const queue = [];
const runningByFile = new Map();
const plugins = new Set();
const pausedFiles = new Set();
const noPluginSince = new Map();

function fileOf(plugin) {
  const hello = plugin.hello;
  if (!hello || !hello.allowed) return null;
  if (hello.file || hello.fileKey) return hello.file || hello.fileKey;
  if (hello.rootName) return `name:${String(hello.rootName).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "untitled"}`;
  return null;
}

function isV2Plugin(plugin) {
  const v = plugin?.hello?.version;
  return typeof v === "string" && Number(v.split(".")[0]) >= 2;
}

function supportsAudit(plugin) {
  const v = plugin?.hello?.version;
  if (typeof v !== "string") return false;
  const [maj, min] = v.split(".").map(Number);
  return maj > 2 || (maj === 2 && min >= 1);
}

function activePlugin(file) {
  let chosen = null;
  const rank = (p) => (isV2Plugin(p) ? 2 : p.hello.file || p.hello.fileKey ? 1 : 0);
  for (const plugin of plugins) {
    if (fileOf(plugin) !== file || plugin.stuckOn) continue;
    if (!chosen || rank(plugin) > rank(chosen) || (rank(plugin) === rank(chosen) && plugin.helloAt > chosen.helloAt)) chosen = plugin;
  }
  return chosen;
}

function connectedFileKeys() {
  const keys = new Set();
  for (const plugin of plugins) {
    const f = fileOf(plugin);
    if (f && !plugin.stuckOn) keys.add(f);
  }
  return [...keys];
}

function fileDisplayName(fileKey) {
  const plugin = activePlugin(fileKey);
  if (plugin?.hello?.rootName) return plugin.hello.rootName;
  const reg = fileRegistry.get(fileKey);
  if (reg?.name) return reg.name;
  return fileKey || "a Figma file";
}

function notConnectedFor(file) {
  if (!file || file === "*") {
    return "Figma plugin not connected: open a Figma file in the Figma desktop app and run Plugins > Development > Figma Bridge.";
  }
  return `Figma plugin not connected: open the ${fileDisplayName(file)} file in the Figma desktop app and run Plugins > Development > Figma Bridge.`;
}

function notConnectedMessage(file) {
  const wrong = [...plugins].filter((p) => p.hello && !p.hello.allowed);
  const stuck = [...plugins].filter((p) => p.stuckOn && (!file || file === "*" || fileOf(p) === file));
  if (stuck.length) return `The Figma plugin stopped answering (job ${stuck[0].stuckOn}). Close and rerun Plugins > Development > Figma Bridge in Figma.`;
  if (wrong.length) return `The Figma Bridge plugin is open in a disallowed file (${wrong[0].hello.reason}). ${notConnectedFor(file)}`;
  return notConnectedFor(file);
}

// Resolve `--file` (key, URL, alias, substring of connected file name, or omitted smart-default).
function resolveFileSpec(rawFile) {
  const connected = connectedFileKeys();
  const defKey = getDefaultFileKey();
  if (!rawFile) {
    if (connected.length === 1) return { ok: true, file: connected[0] };
    if (connected.length > 1) {
      if (defKey && connected.includes(defKey)) return { ok: true, file: defKey };
      const list = connected.map((k) => `${fileDisplayName(k)} (${k})`).join(", ");
      return { ok: false, code: "BAD_REQUEST", error: `multiple Figma files are connected (${list}); specify --file <key|name|alias> or set a default with figma-bridge default <file>` };
    }
    return { ok: true, file: "*" }; // wait for any plugin to connect
  }

  const fromUrl = extractKeyFromUrl(rawFile);
  const query = (fromUrl || String(rawFile)).trim();

  // 1. Exact file key in connected or registry
  if (connected.includes(query) || fileRegistry.has(query)) return { ok: true, file: query };

  // 2. Alias match (check builtin/registry + guard files)
  const lower = query.toLowerCase();
  for (const [key, entry] of fileRegistry) {
    const cfg = readGuardConfig(key);
    const aliases = [...(entry.aliases || []), ...(cfg.aliases || [])];
    if (aliases.some((a) => a.toLowerCase() === lower)) return { ok: true, file: key };
  }

  // 3. Substring match against connected plugin file names
  const connMatches = connected.filter((k) => fileDisplayName(k).toLowerCase().includes(lower));
  if (connMatches.length === 1) return { ok: true, file: connMatches[0] };
  if (connMatches.length > 1) {
    return { ok: false, code: "BAD_REQUEST", error: `ambiguous --file "${rawFile}"; matches connected files: ${connMatches.map((k) => `${fileDisplayName(k)} (${k})`).join(", ")}` };
  }

  // 4. Substring match against known registry file names
  const regMatches = [...fileRegistry.values()].filter((e) => e.name && e.name.toLowerCase().includes(lower));
  if (regMatches.length === 1) return { ok: true, file: regMatches[0].key };

  // 5. Looks like a Figma file key (allow waiting for it to connect)
  if (/^[A-Za-z0-9]{15,64}$/.test(query) || query.startsWith("name:")) {
    return { ok: true, file: query };
  }

  const known = [...new Set([...connected, ...fileRegistry.keys()])].map((k) => `${fileDisplayName(k)} (${k})`).join(", ");
  return { ok: false, code: "BAD_REQUEST", error: `unknown file "${rawFile}"; connected/known: ${known || "none"}` };
}

function pushConfigToPlugin(plugin) {
  const file = fileOf(plugin);
  if (!file || !isV2Plugin(plugin)) return;
  const cfg = readGuardConfig(file);
  try {
    plugin.ws.send(JSON.stringify({
      type: "config",
      fixedIds: cfg.fixedIds,
      guardIds: cfg.protectedIds,
      keepsExisting: cfg.keepsExisting,
      readOnly: cfg.readOnly,
      autoPause: cfg.autoPause,
      paused: pausedFiles.has(file),
      diskVersion: getDiskPluginVersion(),
    }));
  } catch {}
}

function broadcastStatus() {
  const diskVersion = getDiskPluginVersion();
  const connectedSummary = connectedFileKeys().map((key) => {
    const p = activePlugin(key);
    const run = runningByFile.get(key);
    const cfg = readGuardConfig(key);
    return {
      key,
      name: fileDisplayName(key),
      project: cfg.project || null,
      currentPage: p?.hello?.currentPage?.name || null,
      running: run ? run.id : null,
      queued: queue.filter((j) => j.file === key).length,
      paused: pausedFiles.has(key),
      readOnly: cfg.readOnly,
    };
  });
  for (const plugin of plugins) {
    const file = fileOf(plugin);
    const running = file ? runningByFile.get(file) : null;
    const queued = file ? queue.filter((job) => job.file === file || job.file === "*").length : 0;
    try {
      plugin.ws.send(JSON.stringify({
        type: "status",
        queued,
        running: running ? running.id : null,
        runningLabel: running ? (running.label || running.kind) : null,
        files: connectedSummary,
        diskVersion,
      }));
    } catch {}
  }
}

// ---- Legacy v1.1.0 compatibility adapters for new high-level kinds ----

function legacyCodeForJob(job) {
  const opts = JSON.stringify(job);
  if (job.kind === "inspect") {
    return `const o = ${opts};
const norm = (s) => /^\\d+-\\d+$/.test(String(s)) ? String(s).replace('-', ':') : String(s);
if (o.page) {
  const q = String(o.page).toLowerCase();
  const p = figma.root.children.find(c => c.id === norm(o.page) || c.name.toLowerCase() === q || c.name.toLowerCase().includes(q));
  if (!p) throw new Error('page not found: ' + o.page);
  await figma.setCurrentPageAsync(p);
}
const dump = (n, d, maxD) => {
  const r = { id: n.id, type: n.type, name: n.name };
  if (typeof n.width === 'number') { r.w = Math.round(n.width); r.h = Math.round(n.height); }
  if (n.type === 'TEXT') r.text = n.characters;
  if (n.layoutMode && n.layoutMode !== 'NONE') r.layout = { dir: n.layoutMode, gap: n.itemSpacing };
  if ('children' in n && n.children.length) {
    if (d < maxD) r.children = n.children.slice(0, 80).map(c => dump(c, d + 1, maxD));
    else r.childCount = n.children.length;
  }
  return r;
};
const maxD = o.depth !== undefined ? Number(o.depth) : 4;
const target = o.target || (o.ids && o.ids.length ? 'ids' : 'file');
if (target === 'file') {
  return { file: bridge.file, name: figma.root.name, currentPage: { id: figma.currentPage.id, name: figma.currentPage.name }, pages: figma.root.children.map(p => ({ id: p.id, name: p.name, childCount: p.children.length })) };
}
if (target === 'selection') return { page: { id: figma.currentPage.id, name: figma.currentPage.name }, nodes: figma.currentPage.selection.map(n => dump(n, 0, maxD)) };
if (target === 'page') return dump(figma.currentPage, 0, maxD);
const out = [];
for (const id of o.ids || []) { const n = await figma.getNodeByIdAsync(norm(id)); if (!n) throw new Error('node not found: ' + id); out.push(dump(n, 0, maxD)); }
return out.length === 1 ? out[0] : out;`;
  }
  if (job.kind === "tokens") {
    return `const o = ${opts};
const q = (o.search || '').toLowerCase();
const cols = await figma.variables.getLocalVariableCollectionsAsync();
const vars = await figma.variables.getLocalVariablesAsync();
const collections = cols.map(c => {
  const list = vars.filter(v => v.variableCollectionId === c.id && (!q || v.name.toLowerCase().includes(q) || c.name.toLowerCase().includes(q)))
    .map(v => ({ id: v.id, name: v.name, type: v.resolvedType, valuesByMode: v.valuesByMode }));
  return { id: c.id, name: c.name, modes: c.modes.map(m => m.name), count: list.length, variables: list };
}).filter(c => !q || c.count > 0);
return { collections, variableCount: collections.reduce((a, c) => a + c.count, 0) };`;
  }
  if (job.kind === "components") {
    return `const o = ${opts};
const q = (o.search || '').toLowerCase();
const items = [];
for (const p of figma.root.children) {
  await p.loadAsync();
  for (const n of p.findAll(x => x.type === 'COMPONENT_SET' || x.type === 'COMPONENT')) {
    if (n.type === 'COMPONENT' && n.parent && n.parent.type === 'COMPONENT_SET') continue;
    if (q && !n.name.toLowerCase().includes(q) && !p.name.toLowerCase().includes(q)) continue;
    items.push({ id: n.id, key: n.key, type: n.type, name: n.name, pageId: p.id, pageName: p.name });
  }
}
return { count: items.length, components: items };`;
  }
  if (job.kind === "find") {
    return `const o = ${opts};
const q = (o.query || '').toLowerCase();
const tq = (o.text || '').toLowerCase();
const types = (o.nodeType || o.filterType) ? (Array.isArray(o.nodeType || o.filterType) ? (o.nodeType || o.filterType) : [o.nodeType || o.filterType]) : null;
const roots = o.allPages ? figma.root.children : [figma.currentPage];
const out = [];
for (const r of roots) {
  for (const n of r.findAll()) {
    if (out.length >= (o.limit || 100)) break;
    if (types && !types.includes(n.type)) continue;
    if (q && !n.name.toLowerCase().includes(q)) continue;
    if (tq && (n.type !== 'TEXT' || !n.characters.toLowerCase().includes(tq))) continue;
    out.push({ id: n.id, type: n.type, name: n.name, page: r.name });
  }
}
return { count: out.length, nodes: out };`;
  }
  if (job.kind === "audit") {
    return `const o = ${opts};
const norm = (s) => /^\\d+-\\d+$/.test(String(s)) ? String(s).replace('-', ':') : String(s);
if (o.page) {
  const q = String(o.page).toLowerCase();
  const p = figma.root.children.find(c => c.id === norm(o.page) || c.name.toLowerCase() === q || c.name.toLowerCase().includes(q));
  if (!p) throw new Error('page not found: ' + o.page);
  await figma.setCurrentPageAsync(p);
}
const root = o.ids && o.ids.length ? await figma.getNodeByIdAsync(norm(o.ids[0])) : figma.currentPage;
if (!root) throw new Error('node not found');
const vars = await figma.variables.getLocalVariablesAsync();
const vById = Object.fromEntries(vars.map(v => [v.id, v.name]));
const hex = (c, a) => '#' + [c.r, c.g, c.b].map(x => Math.round(x * 255).toString(16).padStart(2, '0')).join('') + (a !== undefined && a < 0.999 ? Math.round(a * 255).toString(16).padStart(2, '0') : '');
let nodeCount = 0, hiddenNodes = 0, instanceCount = 0;
const byType = {}, unboundFills = {}, unboundStrokes = {}, boundVars = {};
const scan = (ps, map, id) => { if (!Array.isArray(ps)) return; for (const p of ps) { if (!p || p.visible === false || p.type !== 'SOLID') continue; const bid = p.boundVariables?.color?.id; if (bid) { const vn = vById[bid] || bid; boundVars[vn] = (boundVars[vn] || 0) + 1; } else { const h = hex(p.color, p.opacity); const e = map[h] || (map[h] = { color: h, count: 0, sampleIds: [] }); e.count++; if (e.sampleIds.length < 8) e.sampleIds.push(id); } } };
const stack = [root];
while (stack.length) {
  const n = stack.pop();
  if (n.visible === false) { hiddenNodes++; if (!o.includeHidden) continue; }
  nodeCount++; byType[n.type] = (byType[n.type] || 0) + 1;
  if (n.type === 'INSTANCE') instanceCount++;
  if ('fills' in n && n.fills !== figma.mixed) scan(n.fills, unboundFills, n.id);
  if ('strokes' in n && n.strokes !== figma.mixed) scan(n.strokes, unboundStrokes, n.id);
  if ('children' in n && n.children) for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
}
const sortC = (m) => Object.values(m).sort((a, b) => b.count - a.count);
return { root: { id: root.id, type: root.type, name: root.name }, nodeCount, hiddenNodes, instanceCount, byType, unboundFills: sortC(unboundFills), unboundStrokes: sortC(unboundStrokes), boundVars };`;
  }
  return null;
}

// ---- Direct-to-disk binary/base64 export writer ----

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

async function materializeExports(job, envelope, blobs) {
  if (job.kind !== "png" || !Array.isArray(envelope.result)) return envelope;
  const outDir = job.outDir ? path.resolve(job.outDir) : null;
  if (outDir) await fs.promises.mkdir(outDir, { recursive: true });

  const items = await Promise.all(
    envelope.result.map(async (item) => {
      if (item.error) return { id: item.id, error: item.error };
      const rawBuf = blobs && typeof item.blobIndex === "number" ? blobs[item.blobIndex] : (item.base64 ? Buffer.from(item.base64, "base64") : null);
      if (!rawBuf) return { id: item.id, error: "empty export payload" };
      if (outDir) {
        const dest = path.join(outDir, fileNameFor(item.id, item.format || job.format));
        await fs.promises.writeFile(dest, rawBuf);
        return {
          id: item.id,
          name: item.name,
          path: dest,
          width: item.width,
          height: item.height,
          scale: item.scale,
          format: item.format || job.format || "PNG",
          bytes: rawBuf.byteLength,
        };
      }
      // No outDir requested: return base64 for API consumers.
      return {
        id: item.id,
        name: item.name,
        width: item.width,
        height: item.height,
        scale: item.scale,
        format: item.format || job.format || "PNG",
        bytes: rawBuf.byteLength,
        base64: Buffer.from(rawBuf).toString("base64"),
      };
    }),
  );
  return { ...envelope, result: items };
}

// ---- Job Queue Engine ----

function finish(job, envelope) {
  if (job.isDone) return;
  job.isDone = true;
  clearTimeout(job.queueTimer);
  clearTimeout(job.answerTimer);
  const answer = {
    id: job.id,
    label: job.label,
    file: job.resolvedFile || (job.file === "*" ? undefined : job.file),
    queuedMs: (job.startedAt || Date.now()) - job.submittedAt,
    ...envelope,
  };
  log(`job ${job.id}${job.label ? ` (${job.label})` : ""}${answer.file ? ` [${answer.file}]` : ""} ${answer.ok ? "ok" : `failed ${answer.code}: ${String(answer.error).split("\n")[0]}`} ${answer.ms ?? 0}ms queued ${answer.queuedMs}ms`);
  job.resolve(answer);
}

function removeFromQueue(job) {
  const index = queue.indexOf(job);
  if (index !== -1) queue.splice(index, 1);
  return index !== -1;
}

function pump() {
  // Bind wildcard jobs to the default or first available connected file.
  const connected = connectedFileKeys();
  if (connected.length > 0) {
    const defKey = getDefaultFileKey();
    const preferred = defKey && connected.includes(defKey) ? defKey : connected[0];
    for (const job of queue) {
      if (job.file === "*") job.file = preferred;
    }
  }
  const files = new Set(queue.map((job) => job.file).filter((f) => f && f !== "*"));
  for (const file of files) pumpFile(file);
  broadcastStatus();
}

function pumpFile(file) {
  if (pausedFiles.has(file)) return;
  if (runningByFile.get(file)) return;
  const plugin = activePlugin(file);
  if (!plugin) return;
  const job = queue.find((j) => j.file === file);
  if (!job) return;
  removeFromQueue(job);
  runningByFile.set(file, job);
  job.plugin = plugin;
  job.resolvedFile = file;
  job.startedAt = Date.now();

  const cfg = readGuardConfig(file);
  const v2 = isV2Plugin(plugin);

  let payload;
  if ((!v2 && ["inspect", "tokens", "components", "find", "audit"].includes(job.kind)) || (job.kind === "audit" && !supportsAudit(plugin))) {
    const compatCode = legacyCodeForJob(job);
    payload = {
      type: "job",
      id: job.id,
      kind: "code",
      code: compatCode,
      timeoutMs: job.timeoutMs,
      file,
      guardIds: cfg.protectedIds,
      allowRemove: false,
    };
  } else {
    payload = {
      type: "job",
      id: job.id,
      kind: job.kind,
      code: job.code,
      ids: job.ids,
      scale: job.scale,
      format: job.format,
      width: job.width,
      height: job.height,
      maxDim: job.maxDim,
      concurrency: job.concurrency,
      binary: v2 && job.kind === "png",
      page: job.page,
      readOnly: job.readOnly || cfg.readOnly,
      args: job.args,
      steps: job.steps,
      continueOnError: job.continueOnError,
      target: job.target,
      depth: job.depth,
      compact: job.compact,
      includeVars: job.includeVars,
      maxNodes: job.maxNodes,
      search: job.search,
      includeStyles: job.includeStyles,
      refresh: job.refresh,
      query: job.query,
      type: job.nodeType,
      text: job.text,
      limit: job.limit,
      allPages: job.allPages,
      visibleOnly: job.visibleOnly,
      includeHidden: job.includeHidden,
      sampleLimit: job.sampleLimit,
      label: job.label,
      timeoutMs: job.timeoutMs,
      file,
      fixedIds: cfg.fixedIds,
      guardIds: cfg.protectedIds,
      keepsExisting: cfg.keepsExisting,
      autoPause: cfg.autoPause,
      allowRemove: job.allowRemove,
    };
    // Note: keep outer message `type: "job"` intact!
    payload.type = "job";
    if (job.nodeType !== undefined) payload.nodeType = job.nodeType;
  }

  // For v2 find jobs, code.js reads `job.type` for nodeType; handle cleanly via `findType` / `type` separation:
  // Wait: `payload.type` MUST be `"job"` for WS dispatch! So pass node filter as `filterType` and update code.js or map cleanly.
  if (job.kind === "find" && job.nodeType !== undefined) {
    payload.type = "job";
    payload.filterType = job.nodeType;
  }

  plugin.ws.send(JSON.stringify(payload));

  job.answerTimer = setTimeout(() => {
    if (runningByFile.get(file) !== job) return;
    plugin.stuckOn = job.id;
    runningByFile.delete(file);
    finish(job, { ok: false, code: "TIMEOUT", error: `Figma did not answer within ${job.timeoutMs + ANSWER_GRACE_MS} ms; the job may still be running. ${notConnectedMessage(file)}`, ms: Date.now() - job.startedAt });
    pump();
  }, job.timeoutMs + ANSWER_GRACE_MS);
}

// Fail queued jobs when their file's plugin stays absent for waitForPluginMs.
setInterval(() => {
  const files = new Set(queue.map((job) => job.file));
  for (const file of files) {
    const hasPlugin = file === "*" ? connectedFileKeys().length > 0 : Boolean(activePlugin(file));
    if (hasPlugin) {
      noPluginSince.delete(file);
      continue;
    }
    if (!noPluginSince.has(file)) noPluginSince.set(file, Date.now());
    for (const job of queue.filter((j) => j.file === file)) {
      const waited = Date.now() - Math.max(noPluginSince.get(file), job.submittedAt);
      if (waited >= job.waitForPluginMs && removeFromQueue(job)) {
        finish(job, { ok: false, code: "NOT_CONNECTED", error: notConnectedMessage(file), ms: 0 });
      }
    }
  }
}, 200);

function clampMs(value, fallback, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return Math.min(number, max);
}

function submit(spec, signal) {
  const resolved = resolveFileSpec(spec.file);
  if (!resolved.ok) {
    return Promise.resolve({ ok: false, code: resolved.code, error: resolved.error, ms: 0, queuedMs: 0 });
  }
  return new Promise((resolve) => {
    const job = {
      id: `j${Date.now().toString(36)}-${++jobSeq}`,
      kind: spec.kind || "code",
      file: resolved.file,
      allowRemove: spec.allowRemove === true,
      readOnly: spec.readOnly === true,
      code: spec.code,
      ids: spec.ids,
      scale: spec.scale,
      format: spec.format,
      width: spec.width,
      height: spec.height,
      maxDim: spec.maxDim,
      concurrency: spec.concurrency,
      outDir: spec.outDir,
      page: spec.page,
      args: spec.args,
      steps: spec.steps,
      continueOnError: spec.continueOnError,
      target: spec.target,
      depth: spec.depth,
      compact: spec.compact,
      includeVars: spec.includeVars,
      maxNodes: spec.maxNodes,
      search: spec.search,
      includeStyles: spec.includeStyles,
      refresh: spec.refresh,
      query: spec.query,
      nodeType: spec.nodeType ?? spec.filterType,
      text: spec.text,
      limit: spec.limit,
      allPages: spec.allPages,
      visibleOnly: spec.visibleOnly,
      includeHidden: spec.includeHidden,
      sampleLimit: spec.sampleLimit,
      label: typeof spec.label === "string" ? spec.label.slice(0, 80) : undefined,
      timeoutMs: clampMs(spec.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
      submittedAt: Date.now(),
      resolve,
    };
    const waitForPluginMs = clampMs(spec.waitForPluginMs, DEFAULT_WAIT_FOR_PLUGIN_MS, DEFAULT_QUEUE_WAIT_MS);
    const queueWaitMs = clampMs(spec.queueWaitMs, DEFAULT_QUEUE_WAIT_MS, 24 * 3600000);
    job.waitForPluginMs = waitForPluginMs;
    queue.push(job);
    log(`job ${job.id}${job.label ? ` (${job.label})` : ""} [${job.file}] queued at ${queue.filter((j) => j.file === job.file).length}`);

    job.queueTimer = setTimeout(() => {
      if (removeFromQueue(job)) {
        const hasPlugin = job.file === "*" ? connectedFileKeys().length > 0 : Boolean(activePlugin(job.file));
        const code = hasPlugin ? "QUEUE_TIMEOUT" : "NOT_CONNECTED";
        const ahead = queue.filter((j) => j.file === job.file).length + (runningByFile.get(job.file) ? 1 : 0);
        const why = code === "NOT_CONNECTED"
          ? notConnectedMessage(job.file)
          : pausedFiles.has(job.file)
            ? `waited ${queueWaitMs} ms while the file was paused in the Figma plugin`
            : `waited ${queueWaitMs} ms in the queue behind ${ahead} job(s)`;
        finish(job, { ok: false, code, error: why, ms: 0 });
        broadcastStatus();
      }
    }, queueWaitMs);

    if (signal) {
      signal.addEventListener("abort", () => {
        if (removeFromQueue(job)) {
          finish(job, { ok: false, code: "CANCELLED", error: "caller went away before the job ran", ms: 0 });
          broadcastStatus();
        } else if (runningByFile.get(job.file) === job) {
          job.isCallerGone = true;
          log(`job ${job.id}: caller went away while it runs; it will finish in Figma`);
        }
      });
    }
    pump();
  });
}

// Decode binary WS frame: [4-byte uint32 BE headerLen][UTF-8 JSON header][blob0][blob1]...
function parsePluginFrame(raw) {
  if (typeof raw === "string") {
    return { message: JSON.parse(raw), blobs: null };
  }
  const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  // Check if it looks like UTF-8 JSON (starts with '{' = 0x7b) vs binary framed payload.
  if (buf.byteLength > 0 && buf[0] === 0x7b) {
    return { message: JSON.parse(Buffer.from(buf).toString("utf8")), blobs: null };
  }
  if (buf.byteLength < 4) throw new Error("truncated binary frame");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const headerLen = view.getUint32(0, false);
  const headerStart = 4;
  const headerEnd = headerStart + headerLen;
  if (headerEnd > buf.byteLength) throw new Error("invalid binary frame header length");
  const message = JSON.parse(Buffer.from(buf.subarray(headerStart, headerEnd)).toString("utf8"));
  const lengths = Array.isArray(message._blobLengths) ? message._blobLengths : [];
  delete message._blobLengths;
  const blobs = [];
  let offset = headerEnd;
  for (const len of lengths) {
    blobs.push(buf.subarray(offset, offset + len));
    offset += len;
  }
  return { message, blobs };
}

async function onPluginMessage(plugin, raw) {
  let parsed;
  try {
    parsed = parsePluginFrame(raw);
  } catch {
    return;
  }
  const { message, blobs } = parsed;

  if (message.type === "hello") {
    const isFirst = !plugin.hello;
    plugin.hello = message;
    const file = fileOf(plugin);
    if (file && message.rootName) {
      const prev = fileRegistry.get(file) || { key: file, aliases: [] };
      fileRegistry.set(file, { ...prev, key: file, name: message.rootName, lastSeenAt: Date.now() });
      saveRegistry();
    }
    if (isFirst) {
      plugin.helloAt = Date.now();
      log(`plugin ${plugin.id} hello: ${message.allowed ? `file ${file}` : message.reason} (${message.rootName}, key ${message.fileKey || "none"}, plugin ${message.version || "?"})`);
      pushConfigToPlugin(plugin);
    }
    pump();
  } else if (message.type === "update-guard") {
    const file = message.file || fileOf(plugin);
    if (!file || !message.patch || typeof message.patch !== "object") return;
    writeGuardConfig(file, message.patch);
    for (const p of plugins) if (fileOf(p) === file) pushConfigToPlugin(p);
    pump();
  } else if (message.type === "result") {
    const file = fileOf(plugin);
    const running = file ? runningByFile.get(file) : null;
    if (running && running.id === message.id && running.plugin === plugin) {
      const job = running;
      runningByFile.delete(file);
      const { type, id, ...rawEnvelope } = message;
      try {
        const envelope = await materializeExports(job, rawEnvelope, blobs);
        finish(job, envelope);
      } catch (error) {
        finish(job, { ok: false, code: "JOB_ERROR", error: `failed writing export files: ${error.message}`, ms: rawEnvelope.ms || 0 });
      }
      pump();
    } else if (plugin.stuckOn === message.id) {
      log(`plugin ${plugin.id} answered stuck job ${message.id} late; resuming the queue`);
      plugin.stuckOn = null;
      pump();
    }
  }
}

function health() {
  const connected = connectedFileKeys();
  const defKey = getDefaultFileKey();
  const anyPlugin = connected.length > 0 ? activePlugin(defKey && connected.includes(defKey) ? defKey : connected[0]) : null;
  const running = [...runningByFile.values()][0] || null;
  const allFileKeys = [...new Set([...fileRegistry.keys(), ...connected])];
  return {
    ok: true,
    version: VERSION,
    diskPluginVersion: getDiskPluginVersion(),
    pid: process.pid,
    port: PORT,
    defaultFile: defKey,
    connected: Boolean(anyPlugin),
    connectedCount: connected.length,
    connectedFiles: connected.map((k) => {
      const p = activePlugin(k);
      const cfg = readGuardConfig(k);
      return {
        key: k,
        name: fileDisplayName(k),
        aliases: cfg.aliases,
        project: cfg.project || null,
        isDefault: k === defKey,
        pluginVersion: p?.hello?.version || null,
        currentPage: p?.hello?.currentPage || null,
        pageCount: p?.hello?.pageCount ?? null,
        selectionCount: p?.hello?.selectionCount ?? null,
        paused: pausedFiles.has(k),
        readOnly: cfg.readOnly,
        keepsExisting: cfg.keepsExisting,
        guardIds: cfg.protectedIds.length,
      };
    }),
    message: anyPlugin ? `${connected.length} plugin(s) connected` : notConnectedMessage("*"),
    plugins: [...plugins].map((p) => ({
      id: p.id,
      active: fileOf(p) !== null && p === activePlugin(fileOf(p)),
      file: fileOf(p),
      stuckOn: p.stuckOn || null,
      connectedMs: Date.now() - p.connectedAt,
      hello: p.hello ? {
        allowed: p.hello.allowed,
        reason: p.hello.reason,
        rootName: p.hello.rootName,
        fileKey: p.hello.fileKey,
        file: p.hello.file,
        guard: p.hello.guard,
        ext: p.hello.ext,
        version: p.hello.version,
        jobsDone: p.hello.jobsDone,
        avgMs: p.hello.avgMs,
        background: p.hello.background,
        currentPage: p.hello.currentPage,
        readOnly: p.hello.readOnly,
        paused: p.hello.paused,
      } : null,
    })),
    queued: queue.length,
    running: running ? { id: running.id, file: running.resolvedFile, label: running.label, ms: Date.now() - running.startedAt } : null,
    files: Object.fromEntries(
      allFileKeys.map((key) => {
        const job = runningByFile.get(key);
        const cfg = readGuardConfig(key);
        return [key, {
          name: fileDisplayName(key),
          project: cfg.project || null,
          aliases: cfg.aliases,
          isDefault: key === defKey,
          connected: Boolean(activePlugin(key)),
          paused: pausedFiles.has(key),
          readOnly: cfg.readOnly,
          keepsExisting: cfg.keepsExisting,
          queued: queue.filter((j) => j.file === key).length,
          running: job ? { id: job.id, label: job.label, ms: Date.now() - job.startedAt } : null,
          guardIds: cfg.protectedIds.length,
          protectedIds: cfg.protectedIds,
        }];
      }),
    ),
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const VALID_KINDS = new Set(["code", "png", "inspect", "audit", "tokens", "components", "find", "batch", "selftest"]);

function validateSpec(spec) {
  const kind = spec.kind || "code";
  if (!VALID_KINDS.has(kind)) return `unknown kind ${kind}`;
  if (kind === "code" && (typeof spec.code !== "string" || !spec.code.trim())) return "code is empty";
  if (kind === "png" && (!Array.isArray(spec.ids) || !spec.ids.length)) return "ids is empty";
  if (kind === "batch" && (!Array.isArray(spec.steps) || !spec.steps.length)) return "steps is empty";
  return null;
}

let pluginSeq = 0;
const handlers = {
  async fetch(request, server) {
    if (!isLocalHost(request)) return json({ ok: false, error: "bad host" }, 403);
    const url = new URL(request.url);
    if (url.pathname === "/plugin") {
      if (!isPluginOrigin(request)) {
        log(`refused plugin connection from origin ${request.headers.get("origin")}`);
        return json({ ok: false, error: "origin not allowed" }, 403);
      }
      if (server.upgrade(request, { data: { id: `p${++pluginSeq}` } })) return undefined;
      return json({ ok: false, error: "expected a WebSocket" }, 400);
    }
    if (!isAuthorized(request)) return json({ ok: false, error: "bad or missing token" }, 401);
    if (url.pathname === "/health" && request.method === "GET") return json(health());
    if (url.pathname === "/shutdown" && request.method === "POST") {
      setTimeout(() => shutdown("shutdown requested"), 50);
      return json({ ok: true });
    }
    if (url.pathname === "/default" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, code: "BAD_REQUEST", error: "body is not JSON" }, 400); }
      if (body.clear) {
        setDefaultFileKey(null);
        return json({ ok: true, defaultFile: null });
      }
      if (!body.file) return json({ ok: true, defaultFile: getDefaultFileKey() });
      const resolved = resolveFileSpec(body.file);
      if (!resolved.ok || resolved.file === "*") return json({ ok: false, code: "BAD_REQUEST", error: resolved.error || "invalid file" }, 400);
      setDefaultFileKey(resolved.file);
      return json({ ok: true, defaultFile: resolved.file, name: fileDisplayName(resolved.file) });
    }
    if (url.pathname === "/guard" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, code: "BAD_REQUEST", error: "body is not JSON" }, 400); }
      const resolved = resolveFileSpec(body.file);
      if (!resolved.ok || resolved.file === "*") {
        return json({ ok: false, code: "BAD_REQUEST", error: resolved.error || "no connected file to update guard for; specify --file" }, 400);
      }
      const next = writeGuardConfig(resolved.file, body.patch || {});
      for (const p of plugins) if (fileOf(p) === resolved.file) pushConfigToPlugin(p);
      pump();
      return json({ ok: true, file: resolved.file, name: fileDisplayName(resolved.file), paused: pausedFiles.has(resolved.file), guard: next });
    }
    if (url.pathname === "/run" && request.method === "POST") {
      let spec;
      try { spec = await request.json(); } catch { return json({ ok: false, code: "BAD_REQUEST", error: "body is not JSON" }, 400); }
      const err = validateSpec(spec);
      if (err) return json({ ok: false, code: "BAD_REQUEST", error: err }, 400);
      const res = await submit(spec, request.signal);
      return json(res, res.code === "BAD_REQUEST" ? 400 : 200);
    }
    if (url.pathname === "/batch" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, code: "BAD_REQUEST", error: "body is not JSON" }, 400); }
      const jobs = Array.isArray(body.jobs) ? body.jobs : [];
      if (!jobs.length) return json({ ok: false, code: "BAD_REQUEST", error: "jobs array is empty" }, 400);
      const results = [];
      for (const spec of jobs) {
        const err = validateSpec(spec);
        if (err) {
          results.push({ ok: false, code: "BAD_REQUEST", error: err });
          if (!body.continueOnError) break;
          continue;
        }
        const res = await submit(spec, request.signal);
        results.push(res);
        if (!res.ok && !body.continueOnError) break;
      }
      const ok = results.every((r) => r.ok);
      return json({ ok, count: results.length, results });
    }
    return json({ ok: false, error: "not found" }, 404);
  },
  websocket: {
    maxPayloadLength: 1024 * 1024 * 1024,
    idleTimeout: 120,
    sendPings: true,
    open(ws) {
      const plugin = { id: ws.data.id, ws, hello: null, helloAt: 0, connectedAt: Date.now(), stuckOn: null };
      ws.data.plugin = plugin;
      plugins.add(plugin);
      log(`plugin ${plugin.id} connected`);
      broadcastStatus();
    },
    message(ws, raw) {
      void onPluginMessage(ws.data.plugin, raw);
    },
    close(ws) {
      const plugin = ws.data.plugin;
      plugins.delete(plugin);
      log(`plugin ${plugin.id} disconnected`);
      for (const [file, job] of runningByFile) {
        if (job.plugin !== plugin) continue;
        runningByFile.delete(file);
        finish(job, { ok: false, code: "PLUGIN_DISCONNECTED", error: `The Figma plugin closed while the job ran; it may have partly applied. Check the canvas before retrying. ${notConnectedFor(file)}`, ms: Date.now() - job.startedAt });
      }
      pump();
    },
  },
};

const servers = [];
try {
  servers.push(Bun.serve({ hostname: "127.0.0.1", port: PORT, idleTimeout: 0, ...handlers }));
} catch (error) {
  console.error(`relay could not listen on 127.0.0.1:${PORT}: ${error.message}`);
  process.exit(3);
}
try {
  servers.push(Bun.serve({ hostname: "::1", port: PORT, idleTimeout: 0, ...handlers }));
} catch (error) {
  log(`no IPv6 listener (${error.message}); 127.0.0.1 only`);
}
fs.writeFileSync(PID_FILE, `${process.pid}\n`, { mode: 0o600 });
log(`Figma Bridge relay ${VERSION} listening on localhost:${PORT}, state ${STATE_DIR}`);

function shutdown(why) {
  log(`stopping: ${why}`);
  for (const job of [...queue]) finish(job, { ok: false, code: "RELAY_STOPPED", error: "relay stopped before the job ran", ms: 0 });
  for (const job of runningByFile.values()) finish(job, { ok: false, code: "RELAY_STOPPED", error: "relay stopped while the job ran; it may have partly applied", ms: 0 });
  try {
    if (fs.readFileSync(PID_FILE, "utf8").trim() === String(process.pid)) fs.unlinkSync(PID_FILE);
  } catch {}
  setTimeout(() => process.exit(0), 100);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
