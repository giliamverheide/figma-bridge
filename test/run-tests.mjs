// End-to-end test suite for Figma Bridge.
// Runs on its own port (38699) and temp state dir so it never touches a live bridge.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakePlugin } from "./fake-plugin.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "../bin");
const PORT = 38699;
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "figma-bridge-test-"));
const GUARD = path.join(STATE, "guard");
fs.mkdirSync(GUARD, { recursive: true });
// Seed two config-driven project files in the temp guard dir (zero hardcoded keys in relay/code).
fs.writeFileSync(path.join(GUARD, "MockCopyFileKey1234567.json"), JSON.stringify({
  name: "Project A (Copy)", project: "proj-a", aliases: ["copy"], default: true,
  fixedIds: ["2001:57858", "2002:68460"], protectedIds: ["2001:57858", "2002:68460"], keepsExisting: false,
}));
fs.writeFileSync(path.join(GUARD, "MockRealFileKey1234567.json"), JSON.stringify({
  name: "Project A (Real)", project: "proj-a", aliases: ["real"],
  protectedIds: [], keepsExisting: true,
}));
const ENV = {
  ...process.env,
  FIGMA_BRIDGE_PORT: String(PORT),
  FIGMA_BRIDGE_STATE: STATE,
  FIGMA_BRIDGE_ANSWER_GRACE_MS: "1500",
  FIGMA_BRIDGE_GUARD_DIR: GUARD,
};
const OTHER_DIR = os.tmpdir();

let passed = 0;
const failures = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name}\n  ${String(error.stack || error).split("\n").slice(0, 5).join("\n  ")}`);
  }
}

function cli(tool, args, { input, env = ENV } = {}) {
  return new Promise((resolve) => {
    const child = spawn(path.join(BIN, tool), args, { cwd: OTHER_DIR, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
    child.on("close", (code) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch {}
      resolve({ code, stdout, stderr, json, child });
    });
  });
}

function cliChild(tool, args) {
  const child = spawn(path.join(BIN, tool), args, { cwd: OTHER_DIR, env: ENV });
  let stdout = "";
  child.stdout.on("data", (d) => (stdout += d));
  const done = new Promise((resolve) => child.on("close", (code) => { let json = null; try { json = JSON.parse(stdout); } catch {} resolve({ code, json }); }));
  return { child, done };
}

const run = (code, ...flags) => cli("figma-run", ["-e", code, ...flags]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function raw(pathname, { token, host = `localhost:${PORT}`, headers = {} } = {}) {
  const http = await import("node:http");
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path: pathname, headers: { host, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

let plugin = null;
try {
  await test("no relay: figma-bridge status says relay down, exit 2", async () => {
    const r = await cli("figma-bridge", ["status"]);
    assert.equal(r.code, 2);
    assert.equal(r.json.code, "RELAY_DOWN");
  });

  await test("figma-run autostarts relay; no plugin -> exit 2 NOT_CONNECTED", async () => {
    const r = await run("return 1", "--wait-plugin", "700ms");
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.equal(r.json.code, "NOT_CONNECTED");
    assert.match(r.json.error, /run Plugins > Development > Figma Bridge/);
  });

  await test("state dir 0700, token 0600 and 64 hex chars", async () => {
    assert.equal(fs.statSync(STATE).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(STATE, "token")).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(path.join(STATE, "token"), "utf8").trim(), /^[0-9a-f]{64}$/);
  });

  const token = fs.readFileSync(path.join(STATE, "token"), "utf8").trim();
  await test("relay security: refuses bad token, foreign Host, evil WS origin", async () => {
    assert.equal(await raw("/health"), 401);
    assert.equal(await raw("/health", { token: "f".repeat(64) }), 401);
    assert.equal(await raw("/health", { token }), 200);
    assert.equal(await raw("/health", { token, host: `evil.example:${PORT}` }), 403);
    assert.equal(await raw("/plugin", { headers: { origin: "https://evil.example", upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } }), 403);
  });

  await test("any Figma file works automatically when the plugin is opened in it", async () => {
    const other = startFakePlugin({ port: PORT, fileKey: "AbCdEfGhIjKlMnOpQrStUv", rootName: "Marketing Site v3" });
    await other.opened;
    await sleep(120);
    try {
      const auto = await run("return { key: bridge.fileKey, name: bridge.fileName }");
      assert.equal(auto.code, 0, auto.stdout);
      assert.deepEqual(auto.json.result, { key: "AbCdEfGhIjKlMnOpQrStUv", name: "Marketing Site v3" });
      const bySub = await run("return bridge.file", "--file", "marketing");
      assert.equal(bySub.code, 0, bySub.stdout);
      assert.equal(bySub.json.result, "AbCdEfGhIjKlMnOpQrStUv");
      const byUrl = await run("return bridge.file", "--file", "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Marketing-Site?node-id=1-10");
      assert.equal(byUrl.code, 0, byUrl.stdout);
      assert.equal(byUrl.json.result, "AbCdEfGhIjKlMnOpQrStUv");
      const files = await cli("figma-bridge", ["files"]);
      assert.equal(files.code, 0, files.stdout);
      assert.equal(files.json.connectedCount, 1);
      assert.equal(files.json.connectedFiles[0].name, "Marketing Site v3");
    } finally {
      other.close();
    }
    await sleep(80);
  });

  await test("no file key: derives stable file id from rootName and still works", async () => {
    const draft = startFakePlugin({ port: PORT, fileKey: null, rootName: "Scratchpad Draft" });
    await draft.opened;
    await sleep(120);
    try {
      const r = await run("return [bridge.file, figma.root.name]");
      assert.equal(r.code, 0, r.stdout);
      assert.deepEqual(r.json.result, ["name:scratchpad-draft", "Scratchpad Draft"]);
    } finally {
      draft.close();
    }
    await sleep(80);
  });

  plugin = startFakePlugin({ port: PORT });
  await plugin.opened;
  await sleep(150);

  await test("figma-run -e, --raw, --arg, --page, stdin, file", async () => {
    const r = await run("return { sum: bridge.args.a + bridge.args.b, page: figma.currentPage.name }", "--page", "Scratch", "--arg", '{"a":20,"b":22}');
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json.result, { sum: 42, page: "Scratch" });
    assert.equal(plugin.figma.currentPage.name, "Work", "screen stayed on Work");

    const rawOut = await run("return 'plain-value'", "--raw");
    assert.equal(rawOut.code, 0);
    assert.equal(rawOut.stdout.trim(), "plain-value");

    const file = path.join(STATE, "job.js");
    fs.writeFileSync(file, "const n = await figma.getNodeByIdAsync('1:20');\nreturn n.name // comment");
    const rf = await cli("figma-run", [file]);
    assert.equal(rf.code, 0, rf.stdout);
    assert.equal(rf.json.result, "Button");
    assert.equal(rf.json.label, "job.js");

    const rs = await cli("figma-run", ["-"], { input: "return 'stdin'" });
    assert.equal(rs.json.result, "stdin");
  });

  await test("read-only jobs skip sleep and commitUndo (ultra-fast)", async () => {
    const commitsBefore = plugin.figma.calls.commitUndo;
    const r = await run("return figma.currentPage.name");
    assert.equal(r.code, 0, r.stdout);
    assert.equal(plugin.figma.calls.commitUndo, commitsBefore, "read-only job should not call commitUndo");
    assert.ok(r.json.ms < 40, `expected <40ms, got ${r.json.ms}ms`);
  });

  await test("--readonly blocks writes before touching Figma", async () => {
    const r = await run("const f = figma.createFrame(); return f.id", "--readonly");
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.code, "GUARD");
    assert.match(r.json.error, /read-only/);
  });

  await test("zero-code CLIs: figma-inspect, figma-tokens, figma-components, figma-find", async () => {
    const inspFile = await cli("figma-inspect", ["file"]);
    assert.equal(inspFile.code, 0, inspFile.stdout);
    assert.equal(inspFile.json.result.pages.length, 3);

    const inspNode = await cli("figma-inspect", ["1:10", "--depth", "2"]);
    assert.equal(inspNode.code, 0, inspNode.stdout);
    assert.equal(inspNode.json.result.id, "1:10");

    const inspUrl = await cli("figma-inspect", ["https://www.figma.com/design/MockCopyFileKey1234567/Copy?node-id=3-1"]);
    assert.equal(inspUrl.code, 0, inspUrl.stdout);
    assert.equal(inspUrl.json.result.name, "Scratch frame");

    const toks = await cli("figma-tokens", ["--search", "BG"]);
    assert.equal(toks.code, 0, toks.stdout);
    assert.equal(toks.json.result.variableCount, 1);
    assert.equal(toks.json.result.collections[0].variables[0].values.Light, "#ffffff");

    const comps = await cli("figma-components", ["--search", "Button"]);
    assert.equal(comps.code, 0, comps.stdout);
    assert.equal(comps.json.result.count, 1);
    assert.equal(comps.json.result.components[0].key, "compkey123");

    const found = await cli("figma-find", ["Scratch", "--all-pages", "--type", "FRAME"]);
    assert.equal(found.code, 0, found.stdout);
    assert.equal(found.json.result.count, 1);
    assert.equal(found.json.result.nodes[0].id, "3:1");
  });

  await test("bridge.build declarative tree + variable binding + cached fonts", async () => {
    const fontsBefore = plugin.figma.calls.loadFont;
    const spec = {
      type: "FRAME", name: "Card", layout: "VERTICAL", gap: 12, pad: 16, radius: 12,
      w: 320, fill: "#ffffff", vars: { fill: "BG / Raised" },
      children: [
        { type: "TEXT", ref: "title", text: "Hello", font: ["Inter", "Semi Bold"], size: 16, vars: { fill: "Text / Primary" } },
        { type: "TEXT", ref: "sub", text: "World", font: ["Inter", "Semi Bold"], size: 13 },
        { type: "INSTANCE", ref: "btn", component: "Button" },
      ],
    };
    const r = await run("return await bridge.build(bridge.args)", "--page", "Scratch", "--arg", JSON.stringify(spec));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.result.count, 4);
    assert.ok(r.json.result.ids.title);
    assert.ok(r.json.result.ids.btn);
    assert.equal(plugin.figma.calls.loadFont, fontsBefore + 1, "font loaded once and cached across nodes");
    // Second run with same font should hit cross-job font cache (0 loadFontAsync calls).
    const r2 = await run("return await bridge.build({ type: 'TEXT', text: 'Cached', font: ['Inter', 'Semi Bold'] })", "--page", "Scratch");
    assert.equal(r2.code, 0, r2.stdout);
    assert.equal(plugin.figma.calls.loadFont, fontsBefore + 1, "cross-job font cache skipped loadFontAsync");
  });

  await test("figma-run --batch runs multiple steps in one round-trip", async () => {
    const batchFile = path.join(STATE, "batch.json");
    fs.writeFileSync(batchFile, JSON.stringify([
      { kind: "code", label: "s1", code: "const f = figma.createFrame(); f.name = 'Batched'; return f.id" },
      { kind: "find", label: "s2", query: "Batched" },
    ]));
    const r = await cli("figma-run", ["--batch", batchFile, "--page", "Scratch"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.result.length, 2);
    assert.equal(r.json.result[1].result.count, 1);
  });

  await test("protected IDs are readable via Node Proxy; writes, proxy-escapes, version restore and closePlugin are blocked", async () => {
    // Reads of protected IDs now work cleanly!
    const rd = await run("const p = await figma.getNodeByIdAsync('2001:57858'); return p.name");
    assert.equal(rd.code, 0, rd.stdout);
    assert.equal(rd.json.result, "Protected page");
    // Writes to protected IDs are blocked pre-write by the Node Proxy!
    const wr = await run("const n = await figma.getNodeByIdAsync('2002:68460'); n.name = 'nope'; return 1");
    assert.equal(wr.code, 1);
    assert.equal(wr.json.code, "GUARD");
    // Static refusal still catches proxy-escape + protected ID, version restore, and closePlugin.
    for (const code of [
      "return globalThis.figma.getNodeByIdAsync('2001:57858')",
      "return figma.__real.getNodeByIdAsync('2002-68460')",
      "await figma.restoreVersionAsync('x')",
      "figma.closePlugin()",
    ]) {
      const r = await run(code);
      assert.equal(r.code, 1);
      assert.equal(r.json.code, "GUARD", r.stdout);
    }
  });

  await test("v2.1 tools: figma-audit, bridge.rebind, bridge.setMode, setExplicitVariableMode shim, bridge.copyFrom, dynamic-page hints", async () => {
    // 1. Dynamic-page hint instead of cryptic 'not a function'
    const hint = await run("return figma.getNodeById('1:10')");
    assert.equal(hint.code, 1);
    assert.match(hint.json.error, /getNodeByIdAsync/);

    // 2. setExplicitVariableModeForCollection string-ID shim + bridge.setMode
    const shim = await run("const f = figma.createFrame(); f.setExplicitVariableModeForCollection('VariableCollectionId:1:1', '1:1'); const m = await bridge.setMode(f, 'Semantic', 'Dark'); return m", "--page", "Scratch");
    assert.equal(shim.code, 0, shim.stdout + shim.stderr);
    assert.equal(shim.json.result.mode, "Dark");

    // 3. bridge.copyFrom copies a protected reference node safely onto Scratch without modifying protected subtree
    const cp = await run("const copy = await bridge.copyFrom('2002:68460'); copy.name = 'Copied Ref'; return { id: copy.id, parent: copy.parent.name, name: copy.name }", "--page", "Scratch");
    assert.equal(cp.code, 0, cp.stdout + cp.stderr);
    assert.equal(cp.json.result.parent, "Scratch");
    assert.equal(plugin.nodes.get("2002:68460").name, "Protected node", "original protected node untouched");

    // 4. bridge.rebind + figma-audit
    const mk = await run("const f = await bridge.build({ type: 'FRAME', name: 'AuditMe', fill: '#ff00aa', children: [{ type: 'RECT', fill: '#ff00aa', w: 20, h: 20 }] }); return f.root.id", "--page", "Scratch");
    assert.equal(mk.code, 0, mk.stdout);
    const aud1 = await cli("figma-audit", [mk.json.result]);
    assert.equal(aud1.code, 0, aud1.stdout);
    assert.equal(aud1.json.result.unboundFills[0].color, "#ff00aa");
    assert.equal(aud1.json.result.unboundFills[0].count, 2);

    const reb = await run(`return await bridge.rebind('${mk.json.result}', { fills: { '#ff00aa': 'BG / Raised' } })`, "--page", "Scratch");
    assert.equal(reb.code, 0, reb.stdout);
    assert.equal(reb.json.result.changed, 2);

    const aud2 = await cli("figma-audit", [mk.json.result]);
    assert.equal(aud2.json.result.unboundFills.length, 0);
    assert.equal(aud2.json.result.boundVars["BG / Raised"], 2);

    // 5. figma-png error names the exact missing node ID
    const badPng = await cli("figma-png", [path.join(STATE, "bad-png"), "999:999"]);
    assert.equal(badPng.code, 1);
    assert.match(badPng.json.error, /999:999.*no node/);
  });

  await test("v2.2 anti-freeze: skipInvisibleInstanceChildren, bridge.yield/each/findAsync, persistent colById, autoPause toggle", async () => {
    assert.equal(plugin.figma.skipInvisibleInstanceChildren, true, "skipInvisibleInstanceChildren enabled at startup");

    const r = await run("await bridge.yield(); const out = await bridge.each([1,2,3], x => x * 2); const found = await bridge.findAsync({ name: 'Scratch', allPages: true }); return { out, found: found.length }");
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json.result.out, [2, 4, 6]);
    assert.ok(r.json.result.found >= 1);

    const vmut = await run("const f = figma.createFrame(); /* variables */ f.name = 'vmut'; return f.id", "--page", "Scratch");
    assert.equal(vmut.code, 0, vmut.stdout);
    const shimAfter = await run("const f = figma.createFrame(); f.setExplicitVariableModeForCollection('VariableCollectionId:1:1', '1:1'); return 'ok'", "--page", "Scratch");
    assert.equal(shimAfter.code, 0, shimAfter.stdout);
    assert.equal(shimAfter.json.result, "ok");

    const off = await cli("figma-bridge", ["guard", "--file", "copy", "--auto-pause", "off"]);
    assert.equal(off.code, 0, off.stdout);
    assert.equal(off.json.guard.autoPause, false);
    const on = await cli("figma-bridge", ["guard", "--file", "copy", "--auto-pause", "on"]);
    assert.equal(on.code, 0, on.stdout);
    assert.equal(on.json.guard.autoPause, true);
  });

  const PROTECTED_BY_NAME = "const page = figma.root.children.find(p => p.name === 'Protected page'); const node = figma.currentPage.findAll(n => n.name === 'Protected node')[0];";
  for (const [name, code] of [
    ["rename protected page", "page.name = 'x'"],
    ["rename frame on protected page", "page.children[0].name = 'x'"],
    ["move frame on protected page", "page.children[0].x = 5"],
    ["remove protected node", "node.remove()"],
    ["remove descendant", "node.children[0].remove()"],
    ["clone on protected page", "page.children[0].clone()"],
    ["append to protected page", "page.appendChild(figma.createFrame())"],
    ["move protected node out", "(await figma.getNodeByIdAsync('1:20')).appendChild(node)"],
    ["group protected node", "figma.group([node], figma.currentPage)"],
  ]) {
    await test(`runtime proxy guard blocks before change: ${name}`, async () => {
      const before = [...plugin.nodes.values()].filter((n) => !n.id.startsWith("9:") && !n.id.startsWith("7:")).map((n) => `${n.id}|${n._name}|${n._x}|${n.removed}|${n._parent?.id}`).join("\n");
      const r = await run(`${PROTECTED_BY_NAME} ${code}; return 'bad'`);
      assert.equal(r.code, 1, r.stdout);
      assert.equal(r.json.code, "GUARD", r.stdout);
      const after = [...plugin.nodes.values()].filter((n) => !n.id.startsWith("9:") && !n.id.startsWith("7:")).map((n) => `${n.id}|${n._name}|${n._x}|${n.removed}|${n._parent?.id}`).join("\n");
      assert.equal(after, before);
    });
  }

  await test("Node Proxy protects even when Figma sandbox seals node prototypes (unpatchable)", async () => {
    const sealed = startFakePlugin({ port: PORT, fileKey: "SealedKey1234567890", rootName: "Sealed File", unpatchable: true, selectionUnpatchable: true });
    await sealed.opened;
    await sleep(120);
    try {
      await cli("figma-bridge", ["guard", "--file", "SealedKey1234567890", "--add-id", "2002:68460", "--keep-existing", "on"]);
      const st = await cli("figma-bridge", ["selftest", "--file", "SealedKey1234567890"]);
      assert.equal(st.code, 0, st.stdout);
      assert.equal(st.json.result.checks[0].setter, "guarded");
      assert.equal(st.json.result.checks[0].remove, "guarded");
      // Selection stays isolated in background even with selectionUnpatchable!
      const selWritesBefore = sealed.figma.calls.selectionWrites;
      const selRes = await run("figma.currentPage.selection = [figma.currentPage.children[0]]; return figma.currentPage.selection.length", "--file", "SealedKey1234567890");
      assert.equal(selRes.code, 0, selRes.stdout);
      assert.equal(selRes.json.result, 1);
      assert.equal(sealed.figma.calls.selectionWrites, selWritesBefore, "proxy kept selection off screen");
      // Direct escape via __real (finding node by name to bypass static scan) still caught and undone by post-check!
      const esc = await run("const n = figma.__real.currentPage.findAll(x => x.name === 'Protected node')[0]; figma.createFrame(); n.name = 'hacked'; return 1", "--file", "SealedKey1234567890");
      assert.equal(esc.code, 1, esc.stdout);
      assert.equal(esc.json.code, "GUARD_VIOLATION");
      assert.equal(esc.json.undone, true);
      assert.equal(sealed.nodes.get("2002:68460").name, "Protected node");
    } finally {
      sealed.close();
    }
    await sleep(80);
  });

  await test("figma-png: parallel binary export direct-to-disk, SVG, URL, selection, max-dim", async () => {
    const out = path.join(STATE, "png");
    const r = await cli("figma-png", [out, "1-20", "2002:68460", "https://www.figma.com/design/MockCopyFileKey1234567/Copy?node-id=3-1", "--scale", "2", "--max-dim", "1200"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.result.length, 3);
    for (const item of r.json.result) {
      assert.ok(fs.existsSync(item.path));
      assert.equal(fs.readFileSync(item.path).subarray(1, 4).toString(), "PNG");
    }
    const svgOut = path.join(STATE, "svg");
    const s = await cli("figma-png", [svgOut, "1:20", "--format", "svg"]);
    assert.equal(s.code, 0, s.stdout);
    assert.equal(fs.readFileSync(s.json.result[0].path, "utf8"), "<svg/>");

    plugin.figma.asPerson.select(["1:10"]);
    const selOut = path.join(STATE, "png-sel");
    const sp = await cli("figma-png", [selOut, "selection", "--scale", "1"]);
    assert.equal(sp.code, 0, sp.stdout);
    assert.equal(sp.json.result[0].id, "1:10");
    plugin.figma.asPerson.select([]);
  });

  await test("pause & resume hold queued jobs without disconnecting", async () => {
    const p = await cli("figma-bridge", ["pause", "--file", "copy"]);
    assert.equal(p.code, 0, p.stdout);
    assert.equal(p.json.paused, true);
    const pending = cliChild("figma-run", ["-e", "return 'resumed'", "--file", "copy"]);
    await sleep(250);
    const res = await cli("figma-bridge", ["resume", "--file", "copy"]);
    assert.equal(res.code, 0, res.stdout);
    const done = await pending.done;
    assert.equal(done.code, 0);
    assert.equal(done.json.result, "resumed");
  });

  await test("multi-file: real + copy run in parallel; guard CLI updates take effect immediately", async () => {
    const REAL = "MockRealFileKey1234567";
    const real = startFakePlugin({ port: PORT, fileKey: REAL, rootName: "Project A (Real)" });
    await real.opened;
    await sleep(120);
    try {
      const [a, b] = await Promise.all([
        run("return bridge.file", "--file", "real"),
        run("return bridge.file"),
      ]);
      assert.equal(a.json.result, REAL);
      assert.equal(b.json.result, "MockCopyFileKey1234567");
      // Keep-existing enforced on real file
      const del = await run("(await figma.getNodeByIdAsync('1:20')).remove(); return 1", "--file", "real");
      assert.equal(del.code, 1);
      assert.equal(del.json.code, "GUARD");
      // Read-only toggle via CLI
      await cli("figma-bridge", ["guard", "--file", "real", "--readonly", "on"]);
      const ro = await run("figma.createFrame(); return 1", "--file", "real");
      assert.equal(ro.code, 1);
      assert.equal(ro.json.code, "GUARD");
      await cli("figma-bridge", ["guard", "--file", "real", "--readonly", "off"]);
      const ok = await run("const f = figma.createFrame(); f.remove(); return 'ok'", "--file", "real");
      assert.equal(ok.code, 0, ok.stdout);
    } finally {
      real.close();
    }
    await sleep(80);
  });

  await test("backwards compatibility: v1.1.0 plugin works with v2 relay including figma-inspect & figma-png", async () => {
    const ws = new WebSocket(`ws://localhost:${PORT}/plugin`);
    await new Promise((r) => (ws.onopen = r));
    ws.onmessage = (event) => {
      const m = JSON.parse(event.data);
      if (m.type !== "job") return;
      if (m.kind === "png") {
        ws.send(JSON.stringify({ type: "result", id: m.id, ok: true, result: [{ id: "1:1", name: "Legacy", width: 10, height: 10, scale: 1, base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" }], ms: 2, logs: [] }));
      } else {
        ws.send(JSON.stringify({ type: "result", id: m.id, ok: true, result: { legacy: true, kind: m.kind }, ms: 2, logs: [] }));
      }
    };
    ws.send(JSON.stringify({ type: "hello", version: "1.1.0", allowed: true, fileKey: "LegacyKey1234567890123", file: "LegacyKey1234567890123", rootName: "Legacy File", reason: "ready" }));
    await sleep(100);
    const r = await cli("figma-inspect", ["file", "--file", "LegacyKey1234567890123"]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.result.legacy, true);
    assert.equal(r.json.result.kind, "code", "v2 relay synthesized code job for v1.1.0 plugin");
    const p = await cli("figma-png", [path.join(STATE, "legacy-png"), "1:1", "--file", "LegacyKey1234567890123"]);
    assert.equal(p.code, 0, p.stdout);
    assert.ok(fs.existsSync(p.json.result[0].path));
    ws.close();
    await sleep(80);
  });

  await test("multi-project: --project filter, default file, and ambiguous refusal when no default matches", async () => {
    const p1 = startFakePlugin({ port: PORT, fileKey: "ProjOneKey12345678901", rootName: "Web App Design" });
    const p2 = startFakePlugin({ port: PORT, fileKey: "ProjTwoKey12345678901", rootName: "Mobile App Design" });
    await Promise.all([p1.opened, p2.opened]);
    await sleep(120);
    try {
      await cli("figma-bridge", ["guard", "--file", "ProjOneKey12345678901", "--project", "web", "--alias", "webapp"]);
      await cli("figma-bridge", ["guard", "--file", "ProjTwoKey12345678901", "--project", "mobile", "--alias", "ios"]);
      const webOnly = await cli("figma-bridge", ["files", "--project", "web"]);
      assert.equal(webOnly.code, 0, webOnly.stdout);
      assert.equal(webOnly.json.connectedCount, 1);
      assert.equal(webOnly.json.connectedFiles[0].key, "ProjOneKey12345678901");
      const byAlias = await run("return bridge.fileName", "--file", "ios");
      assert.equal(byAlias.code, 0, byAlias.stdout);
      assert.equal(byAlias.json.result, "Mobile App Design");
      const setDef = await cli("figma-bridge", ["default", "webapp"]);
      assert.equal(setDef.code, 0, setDef.stdout);
      assert.equal(setDef.json.defaultFile, "ProjOneKey12345678901");
      const routed = await run("return bridge.file");
      assert.equal(routed.json.result, "ProjOneKey12345678901");
      await cli("figma-bridge", ["default", "clear"]);
    } finally {
      p1.close();
      p2.close();
    }
    await sleep(80);
  });

  await test("FIFO order across 6 parallel callers", async () => {
    const callers = [];
    for (let i = 0; i < 6; i += 1) {
      callers.push(cliChild("figma-run", ["-e", `const t = Date.now(); await new Promise(r => setTimeout(r, 40)); return { i: ${i}, start: t, end: Date.now() }`]));
      await sleep(30);
    }
    const results = await Promise.all(callers.map((c) => c.done));
    results.forEach((r) => assert.equal(r.code, 0));
    const spans = results.map((r) => r.json.result);
    for (let i = 1; i < spans.length; i += 1) assert.ok(spans[i].start >= spans[i - 1].end);
    assert.deepEqual(spans.map((s) => s.i), [0, 1, 2, 3, 4, 5]);
  });

  await test("frozen plugin timeout -> resume on reconnect", async () => {
    const r = await run("/* __HANG__ */ return 1", "--timeout", "200ms");
    assert.equal(r.code, 3, r.stdout);
    const waiting = cliChild("figma-run", ["-e", "return 'back'", "--wait-plugin", "8s"]);
    await sleep(300);
    plugin.close();
    plugin = startFakePlugin({ port: PORT });
    await plugin.opened;
    const w = await waiting.done;
    assert.equal(w.code, 0);
    assert.equal(w.json.result, "back");
  });

  await test("figma-bridge stop cleanly fails queued jobs with RELAY_STOPPED", async () => {
    const long = cliChild("figma-run", ["-e", "await new Promise(r => setTimeout(r, 800)); return 1"]);
    await sleep(150);
    const queued = cliChild("figma-run", ["-e", "return 2"]);
    await sleep(150);
    const stop = await cli("figma-bridge", ["stop"]);
    assert.equal(stop.json.stopped, true);
    const [a, b] = await Promise.all([long.done, queued.done]);
    assert.equal(a.json.code, "RELAY_STOPPED");
    assert.equal(b.json.code, "RELAY_STOPPED");
  });
} finally {
  plugin?.close();
  await cli("figma-bridge", ["stop"]);
  console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join("; ")}` : ""}`);
  process.exit(failures.length ? 1 : 0);
}
