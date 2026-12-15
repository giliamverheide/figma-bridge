// Stand-in for Figma: runs the real plugin/code.js against a mock `figma` and plays
// ui.html's part (WebSocket <-> postMessage, including v2 binary export frames).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CODE = fs.readFileSync(path.join(HERE, "../plugin/code.js"), "utf8");
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const encoder = new TextEncoder();

function packBinaryResult(msg) {
  if (!msg._blobs || !msg._blobs.length) {
    const clean = { ...msg };
    delete clean._blobs;
    return JSON.stringify(clean);
  }
  const blobs = msg._blobs;
  const headerObj = { ...msg };
  delete headerObj._blobs;
  headerObj._blobLengths = blobs.map((b) => b.byteLength || b.length);
  const headerBytes = encoder.encode(JSON.stringify(headerObj));
  let total = 4 + headerBytes.byteLength;
  for (const b of blobs) total += b.byteLength || b.length;
  const frame = new Uint8Array(total);
  new DataView(frame.buffer).setUint32(0, headerBytes.byteLength, false);
  frame.set(headerBytes, 4);
  let offset = 4 + headerBytes.byteLength;
  for (const b of blobs) {
    const u8 = b instanceof Uint8Array ? b : new Uint8Array(b);
    frame.set(u8, offset);
    offset += u8.byteLength;
  }
  return frame;
}

function createMockFigma(options) {
  const nodes = new Map();
  const selections = new Map();
  const calls = { setCurrentPage: 0, loadAsync: [], selectionWrites: 0, viewportWrites: 0, commitUndo: 0, triggerUndo: 0, loadFont: 0, exports: [] };
  let journal = [];
  const listeners = [];
  let pending = [];
  function emit(type, node, properties) {
    pending.push({ type, id: node.id, origin: "LOCAL", node: type === "DELETE" ? { id: node.id, type: node.type, removed: true } : node, properties });
    if (pending.length === 1) {
      setTimeout(() => {
        const batch = pending;
        pending = [];
        for (const listener of listeners) listener({ documentChanges: batch });
      }, 5);
    }
  }

  class MockNode {
    constructor(id, type, name, parent) {
      this._id = id;
      this._type = type;
      this._name = name;
      this._x = 0;
      this._y = 0;
      this._width = 100;
      this._height = 50;
      this._fills = [];
      this._strokes = [];
      this._boundVariables = {};
      this._parent = null;
      this._children = [];
      this.removed = false;
      this.visible = true;
      this.opacity = 1;
      nodes.set(id, this);
      if (parent) parent._children.push(this), (this._parent = parent);
      if (options.unpatchable) {
        Object.defineProperty(this, "name", { configurable: false, get: () => this._name, set: (v) => { const old = this._name; journal.push(() => (this._name = old)); this._name = v; emit("PROPERTY_CHANGE", this, ["name"]); } });
        Object.defineProperty(this, "remove", { configurable: false, writable: false, value: () => MockNode.prototype.__rawRemove.call(this) });
      }
    }
    get id() { return this._id; }
    get type() { return this._type; }
    get parent() { return this._parent; }
    get children() { return this._children.slice(); }
    get name() { return this._name; }
    set name(value) {
      const old = this._name;
      journal.push(() => (this._name = old));
      this._name = value;
      emit("PROPERTY_CHANGE", this, ["name"]);
      if (this._id === "1:20") emit("PROPERTY_CHANGE", nodes.get("I2002:68460;9:9"), ["characters"]);
    }
    get x() { return this._x; }
    set x(value) { const old = this._x; journal.push(() => (this._x = old)); this._x = value; emit("PROPERTY_CHANGE", this, ["x"]); }
    get y() { return this._y; }
    set y(value) { const old = this._y; journal.push(() => (this._y = old)); this._y = value; emit("PROPERTY_CHANGE", this, ["y"]); }
    get width() { return this._width; }
    get height() { return this._height; }
    get fills() { return this._fills; }
    set fills(v) { this._fills = v; emit("PROPERTY_CHANGE", this, ["fills"]); }
    get strokes() { return this._strokes; }
    set strokes(v) { this._strokes = v; emit("PROPERTY_CHANGE", this, ["strokes"]); }
    get boundVariables() { return this._boundVariables; }
    setBoundVariable(field, variable) { this._boundVariables[field] = { type: "VARIABLE_ALIAS", id: variable.id }; emit("PROPERTY_CHANGE", this, ["boundVariables"]); }
    setExplicitVariableModeForCollection(col, modeId) {
      if (typeof col === "string") throw new Error("Cannot call setExplicitVariableModeForCollection with a collection id in incremental mode. Please pass the collection node instead.");
      this._modes = { ...(this._modes || {}), [col.id]: modeId };
      emit("PROPERTY_CHANGE", this, ["explicitVariableModes"]);
    }
    resize(w, h) { this._width = w; this._height = h; emit("PROPERTY_CHANGE", this, ["width", "height"]); }
    __rawRemove() {
      const parent = this._parent;
      const index = parent ? parent._children.indexOf(this) : -1;
      journal.push(() => {
        this.removed = false;
        this._parent = parent;
        if (parent) parent._children.splice(index, 0, this);
      });
      if (this._parent) this._parent._children = this._parent._children.filter((c) => c !== this);
      this._parent = null;
      this.removed = true;
      emit("DELETE", this);
    }
    remove() { return this.__rawRemove(); }
    appendChild(child) {
      if (child._parent) child._parent._children = child._parent._children.filter((c) => c !== child);
      child._parent = this;
      this._children.push(child);
      emit("PROPERTY_CHANGE", child, ["parent"]);
    }
    clone() {
      const copy = new FrameNode(`${this._id}c${nodes.size}`, "FRAME", this._name, this._parent);
      emit("CREATE", copy);
      return copy;
    }
    findAll(callback) {
      const out = [];
      const walk = (n) => n._children.forEach((c) => { if (!callback || callback(c)) out.push(c); walk(c); });
      walk(this);
      return out;
    }
    findOne(callback) {
      return this.findAll(callback)[0] ?? null;
    }
    async exportAsync(settings) {
      calls.exports.push({ id: this._id, settings });
      if (settings && settings.format === "SVG") return new Uint8Array(Buffer.from("<svg/>"));
      return new Uint8Array(PNG_1PX);
    }
  }
  class DocumentNode extends MockNode {}
  class PageNode extends MockNode {
    async loadAsync() { calls.loadAsync.push(this.id); }
    get selection() { return (selections.get(this.id) ?? []).slice(); }
    set selection(value) { selections.set(this.id, [...value]); calls.selectionWrites += 1; }
  }
  class FrameNode extends MockNode {
    constructor(id, type, name, parent) {
      super(id, type, name, parent);
      this.layoutMode = "NONE";
      this.itemSpacing = 0;
      this.paddingTop = 0;
      this.paddingRight = 0;
      this.paddingBottom = 0;
      this.paddingLeft = 0;
      this.cornerRadius = 0;
    }
    createInstance() { const i = new FrameNode(`7:${nodes.size}`, "INSTANCE", `${this._name} instance`, currentPage); emit("CREATE", i); return i; }
  }
  class TextNode extends MockNode {
    constructor(id, type, name, parent) {
      super(id, type, name, parent);
      this.characters = name;
      this.fontName = { family: "Inter", style: "Regular" };
      this.fontSize = 14;
    }
  }
  delete PageNode.prototype.exportAsync;

  const root = new DocumentNode("0:0", "DOCUMENT", options.rootName ?? "Sample Design (Copy)", null);
  const pageA = new PageNode("0:1", "PAGE", "Work", root);
  const work = new FrameNode("1:10", "FRAME", "Work frame", pageA);
  const comp = new FrameNode("1:20", "COMPONENT", "Button", pageA);
  comp.key = "compkey123";
  const guarded = new FrameNode("2002:68460", "FRAME", "Protected node", work);
  new TextNode("2002:68461", "TEXT", "Protected text", guarded);
  new TextNode("I2002:68460;9:9", "TEXT", "Instance sublayer", guarded);
  const protectedPage = new PageNode("2001:57858", "PAGE", "Protected page", root);
  new FrameNode("2001:60000", "FRAME", "Original design", protectedPage);
  const scratch = new PageNode("0:2", "PAGE", "Scratch", root);
  new FrameNode("3:1", "FRAME", "Scratch frame", scratch);
  if (options.selectionUnpatchable) {
    for (const page of [pageA, protectedPage, scratch]) {
      const desc = Object.getOwnPropertyDescriptor(PageNode.prototype, "selection");
      Object.defineProperty(page, "selection", { configurable: false, get: desc.get, set: desc.set });
    }
  }
  PageNode.prototype.exportAsync = undefined;

  const mockCollections = [{ id: "VariableCollectionId:1:1", name: "Semantic", defaultModeId: "1:0", modes: [{ modeId: "1:0", name: "Light" }, { modeId: "1:1", name: "Dark" }] }];
  const mockVariables = [
    { id: "VariableID:1:10", name: "BG / Raised", variableCollectionId: "VariableCollectionId:1:1", resolvedType: "COLOR", valuesByMode: { "1:0": { r: 1, g: 1, b: 1, a: 1 } } },
    { id: "VariableID:1:11", name: "Text / Primary", variableCollectionId: "VariableCollectionId:1:1", resolvedType: "COLOR", valuesByMode: { "1:0": { r: 0.1, g: 0.1, b: 0.1, a: 1 } } },
  ];

  let currentPage = pageA;
  let center = { x: 10, y: 20 };
  let zoom = 1;
  const viewport = {
    get center() { return { ...center }; },
    set center(v) { center = { x: v.x, y: v.y }; calls.viewportWrites += 1; },
    get zoom() { return zoom; },
    set zoom(v) { zoom = v; calls.viewportWrites += 1; },
    get bounds() { return { x: center.x - 50, y: center.y - 50, width: 100, height: 100 }; },
    scrollAndZoomIntoView() { center = { x: 999, y: 999 }; zoom = 4; calls.viewportWrites += 1; },
  };
  const figma = {
    calls,
    viewport,
    mixed: Symbol("mixed"),
    get __real() { return figma; },
    asPerson: {
      setPage(id) { currentPage = nodes.get(id); },
      scrollTo(x, y, z) { center = { x, y }; zoom = z; },
      select(ids) { selections.set(currentPage.id, ids.map((id) => nodes.get(id))); },
    },
    commitUndo() { calls.commitUndo += 1; journal = []; },
    triggerUndo() { calls.triggerUndo += 1; for (const undo of journal.reverse()) undo(); journal = []; },
    fileKey: options.fileKey === undefined ? "MockCopyFileKey1234567" : options.fileKey,
    root,
    get currentPage() { return currentPage; },
    set currentPage(_v) { throw new Error("Setting figma.currentPage is not supported"); },
    async setCurrentPageAsync(page) { currentPage = page; calls.setCurrentPage += 1; },
    async loadAllPagesAsync() {},
    async loadFontAsync() { calls.loadFont += 1; },
    async getNodeByIdAsync(id) { const n = nodes.get(id); return n && !n.removed ? n : null; },
    async getLocalPaintStylesAsync() { return []; },
    async getLocalTextStylesAsync() { return []; },
    async getLocalEffectStylesAsync() { return []; },
    variables: {
      async getLocalVariableCollectionsAsync() { return mockCollections; },
      async getLocalVariablesAsync() { return mockVariables; },
      async getVariableByIdAsync(id) { return mockVariables.find((v) => v.id === id) || null; },
      setBoundVariableForPaint(paint, field, variable) {
        return { ...paint, boundVariables: { ...(paint.boundVariables || {}), [field]: { type: "VARIABLE_ALIAS", id: variable.id } } };
      },
    },
    on(event, callback) { if (event === "documentchange") listeners.push(callback); },
    notify(message) { figma.notifications.push(message); },
    notifications: [],
    base64Encode(bytes) { return Buffer.from(bytes).toString("base64"); },
    createFrame() { const f = new FrameNode(`9:${nodes.size}`, "FRAME", "Frame", currentPage); emit("CREATE", f); return f; },
    createRectangle() { const r = new FrameNode(`9:${nodes.size}`, "RECTANGLE", "Rect", currentPage); emit("CREATE", r); return r; },
    createText() { const t = new TextNode(`9:${nodes.size}`, "TEXT", "Text", currentPage); emit("CREATE", t); return t; },
    createComponent() { const c = new FrameNode(`9:${nodes.size}`, "COMPONENT", "Component", currentPage); emit("CREATE", c); return c; },
    group(list, parent) { const g = new FrameNode(`8:${nodes.size}`, "GROUP", "Group", parent); list.forEach((n) => g.appendChild(n)); return g; },
    showUI() {},
    closePlugin() { throw new Error("mock: closePlugin reached Figma"); },
    ui: { postMessage: () => {}, onmessage: null, resize: () => {} },
  };
  return { figma, nodes };
}

export function startFakePlugin({ port, fileKey, rootName, unpatchable = false, selectionUnpatchable = false } = {}) {
  const { figma, nodes } = createMockFigma({ fileKey, rootName, unpatchable, selectionUnpatchable });
  const stats = { inFlight: 0, maxInFlight: 0, jobs: [] };
  let socket = null;
  let lastHello = null;
  let isClosed = false;
  const opened = new Promise((resolve) => {
    function connect() {
      if (isClosed) return;
      socket = new WebSocket(`ws://localhost:${port}/plugin`);
      socket.onopen = () => {
        if (lastHello) socket.send(JSON.stringify(lastHello));
        resolve();
      };
      socket.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === "config") {
          figma.ui.onmessage(message);
          return;
        }
        if (message.type !== "job") return;
        if (typeof message.code === "string" && message.code.includes("__HANG__")) return;
        stats.inFlight += 1;
        stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        stats.jobs.push(message.id);
        figma.ui.onmessage(message);
      };
      socket.onclose = () => { if (!isClosed) setTimeout(connect, 200); };
      socket.onerror = () => {};
    }
    connect();
  });
  figma.ui.postMessage = (message) => {
    if (message.type === "result") {
      stats.inFlight -= 1;
      if (socket && socket.readyState === 1) socket.send(packBinaryResult(message));
      return;
    }
    if (message.type === "state") {
      lastHello = message.hello;
      if (socket && socket.readyState === 1) socket.send(JSON.stringify(message.hello));
      return;
    }
  };
  new Function("figma", "__html__", CODE)(figma, "<ui>");
  return {
    figma,
    nodes,
    stats,
    opened,
    close() {
      isClosed = true;
      socket?.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.FIGMA_BRIDGE_PORT || 38651);
  const plugin = startFakePlugin({ port });
  await plugin.opened;
  console.log(`fake plugin connected to ${port}`);
}
