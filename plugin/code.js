// Figma Bridge v2.0.0: generic Figma plugin main thread (works in any file, project, or page).
// Runs jobs from the local relay (through ui.html) using the Figma Plugin API (no call limits).
// Plain ES2017 on purpose: loaded directly by Figma without a build step.
//
// Job kinds:
//   code       { code, page?, readOnly?, args?, allowRemove?, timeoutMs? }
//   png        { ids, scale?, format?, width?, height?, maxDim?, concurrency?, binary? }
//   inspect    { target?, ids?, page?, depth?, compact?, includeVars? }
//   tokens     { search?, includeStyles? }
//   components { search?, page? }
//   find       { query?, filterType?, text?, page?, limit? }
//   batch      { steps, page?, readOnly?, allowRemove?, timeoutMs? }
//   selftest   {}
"use strict";

var BRIDGE_VERSION = "2.2.0";

// All per-file rules (protectedIds, fixedIds, keepsExisting, readOnly) are pushed dynamically
// from the relay's guard/<fileKey>.json, so the plugin works in any Figma file or project.
var FIXED_IDS = [];
var PROTECTED_IDS = [];
var PROTECTED_ID_PATTERN = null;
var PROTECTED_ROOT = {};
var protectedIdSet = new Set();
var guardSignature = null;

var fileConfig = {
  keepsExisting: false,
  readOnly: false,
  paused: false,
  autoPause: true,
};
var AUTO_PAUSE_QUIET_MS = 1500;
var AUTO_PAUSE_MAX_WAIT_MS = 20000;
var PAINT_BREATH_WINDOW_MS = 3000;
var FRAME_BUDGET_MS = 8;
var lastUserActivityAt = 0;
var waitingForUser = false;
var statePostTimer = null;

var FORBIDDEN_CODE = [
  { pattern: /restore[_\s]*version|revert[_\s]*version|restoreVersion|revertToVersion/i, why: "version restore is never allowed through the bridge" },
  { pattern: /\bclosePlugin\b/, why: "figma.closePlugin would stop the bridge; just return a value" },
];

var NODE_ARG_MUTATORS = ["group", "ungroup", "flatten", "union", "subtract", "intersect", "exclude", "combineAsVariants", "createComponentFromNode", "moveNodes", "transformGroup"];
var MUTATING_METHOD = /^(remove|append|insert|resize|rescale|set|delete|detach|swap|reset|replace|add|clone|flatten|outline|ungroup|move)/;
var MOVING_METHOD = /^(append|insert)/;
var REMOVING_METHOD = /^(remove|detachInstance)$/;
var CREATING_METHOD = /^(clone|createInstance)$/;
var CONSUMING_FUNCTIONS = ["ungroup", "flatten", "union", "subtract", "intersect", "exclude"];
var FINDER_CALLBACK_METHODS = { findAll: 1, findOne: 1, findChildren: 1, findChild: 1 };
var DERIVED_PROPERTIES = { width: 1, height: 1, x: 1, y: 1, size: 1, relativeTransform: 1, absoluteTransform: 1, absoluteBoundingBox: 1, absoluteRenderBounds: 1 };
var REACHES_REAL_API = /globalThis|\bself\b|\bwindow\b|__real/;
var SETS_SELECTION = /\.selection\s*=[^=]/;
var TIMEOUT_GRACE_FOR_ZOMBIE_MS = 10000;
var RAW_NODE = Symbol("bridgeRawNode");

var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

var state = {
  allowed: true,
  fileKey: null,
  fileId: null,
  rootName: "",
  reason: "starting",
  guard: { protectedNodes: 0, protectedRoots: 0, protos: 0, methods: 0, setters: 0, proxyGuard: true, missing: [], documentChange: false },
  ext: {},
  evalMode: "AsyncFunction",
  jobsDone: 0,
  totalMs: 0,
  lastError: "",
  lateViolations: 0,
  lastTouched: [],
  background: { jobLocalPage: true, selectionPatched: true, realPageWatched: false, realViewportWatched: false, undoPerJob: typeof figma.commitUndo === "function", restored: 0 },
};

var currentJob = null;
var zombie = null;

// Cross-job caches (invalidated automatically on document changes).
var loadedFonts = new Set();
var tokenCache = null;
var tokenCacheAt = 0;
var TOKEN_CACHE_TTL_MS = 15000;
var collectionsById = Object.create(null); // persists across tokenCache invalidations for setExplicitVariableModeForCollection shim
var componentCache = null;

// Compact floating bar by default; expands on click in ui.html.
figma.showUI(__html__, { width: 268, height: 64, title: "Figma Bridge", themeColors: true });

function postToUi(message) {
  figma.ui.postMessage(message);
}

function slugName(name) {
  return String(name || "untitled").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "untitled";
}

function helloMessage() {
  return {
    type: "hello",
    version: BRIDGE_VERSION,
    fileKey: state.fileKey,
    file: state.fileId,
    rootName: state.rootName,
    allowed: state.allowed,
    protectedIds: PROTECTED_IDS,
    fixedIds: FIXED_IDS,
    keepsExisting: fileConfig.keepsExisting,
    readOnly: fileConfig.readOnly,
    paused: fileConfig.paused,
    autoPause: fileConfig.autoPause,
    waitingForUser: waitingForUser,
    reason: state.reason,
    guard: state.guard,
    ext: state.ext,
    evalMode: state.evalMode,
    jobsDone: state.jobsDone,
    avgMs: state.jobsDone ? Math.round(state.totalMs / state.jobsDone) : 0,
    lastTouched: state.lastTouched,
    background: state.background,
    currentPage: figma.currentPage ? { id: figma.currentPage.id, name: figma.currentPage.name } : null,
    pageCount: figma.root && figma.root.children ? figma.root.children.length : 0,
    selectionCount: figma.currentPage && figma.currentPage.selection ? figma.currentPage.selection.length : 0,
  };
}

function postState() {
  if (statePostTimer) { clearTimeout(statePostTimer); statePostTimer = null; }
  postToUi({ type: "state", hello: helloMessage(), lastError: state.lastError });
}

function scheduleStatePost(delayMs) {
  if (statePostTimer) return;
  statePostTimer = setTimeout(function () {
    statePostTimer = null;
    postToUi({ type: "state", hello: helloMessage(), lastError: state.lastError });
  }, delayMs || 250);
}

// Cooperative frame-budget yielder so large traversals and bulk writes never freeze Figma's UI.
function makeYielder(budgetMs) {
  var limit = budgetMs || FRAME_BUDGET_MS;
  var sliceStart = Date.now();
  return async function maybeYield() {
    if (Date.now() - sliceStart >= limit) {
      await sleep(0);
      sliceStart = Date.now();
    }
  };
}

function unwrapNode(value) {
  if (value && typeof value === "object" && value[RAW_NODE]) return value[RAW_NODE];
  return value;
}

function unwrapValue(value) {
  if (!value || typeof value !== "object") return value;
  if (value[RAW_NODE]) return value[RAW_NODE];
  if (Array.isArray(value)) {
    var changed = false;
    var out = new Array(value.length);
    for (var i = 0; i < value.length; i += 1) {
      var item = value[i];
      var unwrapped = item && typeof item === "object" && item[RAW_NODE] ? item[RAW_NODE] : item;
      if (unwrapped !== item) changed = true;
      out[i] = unwrapped;
    }
    return changed ? out : value;
  }
  return value;
}

function unwrapArgs(args) {
  var out = new Array(args.length);
  for (var i = 0; i < args.length; i += 1) out[i] = unwrapValue(args[i]);
  return out;
}

function isNodeLike(value) {
  var raw = unwrapNode(value);
  return raw !== null && typeof raw === "object" && typeof raw.id === "string" && typeof raw.type === "string";
}

function isProtectedNode(node) {
  var current = unwrapNode(node);
  var hops = 0;
  while (current && hops < 500) {
    if (PROTECTED_ROOT[current.id]) return true;
    current = current.parent;
    hops += 1;
  }
  return false;
}

function argsTouchProtected(args) {
  for (var i = 0; i < args.length; i += 1) {
    var arg = unwrapNode(args[i]);
    if (isNodeLike(arg) && !arg.removed && isProtectedNode(arg)) return true;
    if (Array.isArray(arg)) {
      for (var j = 0; j < arg.length; j += 1) {
        var item = unwrapNode(arg[j]);
        if (isNodeLike(item) && !item.removed && isProtectedNode(item)) return true;
      }
    }
  }
  return false;
}

function protectedListText() {
  return PROTECTED_IDS.join(" or ");
}

function guardError(what, node) {
  var raw = unwrapNode(node);
  var error = new Error("figma bridge guard: refused " + what + (raw && raw.id ? " on " + raw.id : "") + ": that node is inside protected " + protectedListText());
  error.bridgeCode = "GUARD";
  return error;
}

function readOnlyError(what) {
  var error = new Error("figma bridge guard: refused " + what + ": read-only mode is enabled for this file/job");
  error.bridgeCode = "GUARD";
  return error;
}

function keepError(what, node) {
  var raw = unwrapNode(node);
  var error = new Error("figma bridge guard: refused " + what + (raw && raw.id ? " on " + raw.id : "") + ": in this file a job may only remove nodes it made itself; rerun with --allow-remove (or set bridge.allowRemove = true) to remove existing nodes");
  error.bridgeCode = "GUARD";
  return error;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Fast protected-root setup: PROTECTED_ROOT protects every descendant immediately via O(depth)
// parent walk (0ms startup); descendant IDs for the proxy-escape DELETE backstop are indexed
// incrementally in the background so huge 180k-node files never freeze startup or jobs.
var protectedIndexGen = 0;
async function useProtectedIds(configIds) {
  var ids = FIXED_IDS.slice();
  (configIds || []).forEach(function (id) {
    if (typeof id === "string" && id && ids.indexOf(id) === -1) ids.push(id);
  });
  var signature = ids.join(",");
  if (signature === guardSignature) return;
  guardSignature = signature;
  protectedIndexGen += 1;
  var gen = protectedIndexGen;
  PROTECTED_IDS = ids;
  PROTECTED_ROOT = {};
  ids.forEach(function (id) { PROTECTED_ROOT[id] = true; });
  PROTECTED_ID_PATTERN = ids.length ? new RegExp(ids.map(function (id) { return escapeRegExp(id).replace(":", "[:-]"); }).join("|")) : null;
  protectedIdSet = new Set(ids);
  state.guard.missing = [];
  var roots = [];
  for (var p = 0; p < ids.length; p += 1) {
    var root = await figma.getNodeByIdAsync(ids[p]);
    if (!root) state.guard.missing.push(ids[p]);
    else roots.push(root);
  }
  state.guard.protectedRoots = ids.length;
  state.guard.protectedNodes = protectedIdSet.size;
  if (!roots.length) return;
  // Index descendants in background chunks so we never stall startup or incoming jobs.
  var stack = [];
  for (var r = 0; r < roots.length; r += 1) {
    if ("children" in roots[r] && roots[r].children) {
      for (var c = 0; c < roots[r].children.length; c += 1) stack.push(roots[r].children[c]);
    }
  }
  function stepIndex() {
    if (gen !== protectedIndexGen) return;
    if (currentJob || (lastUserActivityAt && Date.now() - lastUserActivityAt < 1500)) {
      setTimeout(stepIndex, 100);
      return;
    }
    var startedAt = Date.now();
    var budget = 1000;
    while (stack.length && budget > 0) {
      var n = stack.pop();
      protectedIdSet.add(n.id);
      budget -= 1;
      if ((budget & 127) === 0 && Date.now() - startedAt >= FRAME_BUDGET_MS) break;
      if ("children" in n && n.children && n.children.length) {
        var ch = n.children;
        for (var i = 0; i < ch.length; i += 1) stack.push(ch[i]);
      }
    }
    state.guard.protectedNodes = protectedIdSet.size;
    if (stack.length) setTimeout(stepIndex, 16);
  }
  setTimeout(stepIndex, 32);
}

// One-time lightweight prototype probe (kept for diagnostics & mock compatibility; the Node Proxy
// enforces pre-write guards even when Figma's sandbox seals node prototypes).
var patchedProtos = new Set();
function patchProtoChain(node) {
  var raw = unwrapNode(node);
  if (!raw) return;
  var proto = Object.getPrototypeOf(raw);
  while (proto && proto !== Object.prototype) {
    if (!patchedProtos.has(proto)) {
      patchedProtos.add(proto);
      state.guard.protos += 1;
      patchProto(proto);
    }
    proto = Object.getPrototypeOf(proto);
  }
}

function patchProto(proto) {
  var names = Object.getOwnPropertyNames(proto);
  for (var i = 0; i < names.length; i += 1) {
    var name = names[i];
    if (name === "constructor" || name === "selection") continue;
    var desc;
    try {
      desc = Object.getOwnPropertyDescriptor(proto, name);
    } catch (e) {
      continue;
    }
    if (!desc || !desc.configurable) continue;
    try {
      if (typeof desc.value === "function" && (MUTATING_METHOD.test(name) || CREATING_METHOD.test(name))) {
        (function (fnName, method, enumerable) {
          var isMoving = MOVING_METHOD.test(fnName);
          var isRemoving = REMOVING_METHOD.test(fnName);
          var isCreating = CREATING_METHOD.test(fnName);
          Object.defineProperty(proto, fnName, {
            configurable: true,
            enumerable: enumerable,
            writable: true,
            value: function guardedMethod() {
              if (currentJob && currentJob.readOnly) throw readOnlyError(fnName + "()");
              if (fnName !== "createInstance" && !(fnName === "clone" && currentJob && currentJob.copyingFromId === this.id) && isProtectedNode(this)) throw guardError(fnName + "()", this);
              if (isMoving && !(currentJob && currentJob.copyingOutId && arguments[0] && arguments[0].id === currentJob.copyingOutId) && argsTouchProtected(arguments)) throw guardError(fnName + "() with a protected node", this);
              if (isRemoving && currentJob && isKeptNode(currentJob, this)) throw keepError(fnName + "()", this);
              if (currentJob) ensureMutated(currentJob);
              if (isMoving && currentJob && this.type === "PAGE") markPlaced(currentJob, arguments);
              var result = method.apply(this, arguments);
              if (isCreating && currentJob) markCreated(currentJob, result);
              return result;
            },
          });
        })(name, desc.value, desc.enumerable);
        state.guard.methods += 1;
      } else if (typeof desc.set === "function") {
        (function (propName, getter, setter, enumerable) {
          Object.defineProperty(proto, propName, {
            configurable: true,
            enumerable: enumerable,
            get: getter,
            set: function guardedSetter(value) {
              if (currentJob && currentJob.readOnly) throw readOnlyError("setting " + propName);
              if (isProtectedNode(this)) throw guardError("setting " + propName, this);
              if (currentJob) ensureMutated(currentJob);
              return setter.call(this, value);
            },
          });
        })(name, desc.get, desc.set, desc.enumerable);
        state.guard.setters += 1;
      }
    } catch (e) {
      // Sandbox refused redefinition; Node Proxy + post-check cover it.
    }
  }
}

function ensureMutated(ctx) {
  if (!ctx || ctx.didMutate) return;
  ctx.didMutate = true;
  if (!ctx.undoCommitted && typeof figma.commitUndo === "function") {
    figma.commitUndo();
    ctx.undoCommitted = true;
  }
}

// O(1): isKeptNode walks parent pointers, so recording the created node itself covers its subtree.
function markCreated(ctx, node) {
  var raw = unwrapNode(node);
  if (!isNodeLike(raw)) return;
  ctx.created.add(raw.id);
  if (ctx.createdTop.length < 40 && ctx.createdTop.indexOf(raw.id) === -1) ctx.createdTop.push(raw.id);
}

function isKeptNode(ctx, node) {
  if (!ctx || !fileConfig.keepsExisting || ctx.allowRemove) return false;
  var current = unwrapNode(node);
  var hops = 0;
  while (current && hops < 500) {
    if (ctx.created.has(current.id)) return false;
    current = current.parent;
    hops += 1;
  }
  return true;
}

function isDerivedChange(change) {
  if (change.id.charAt(0) === "I" || change.nodeType === "INSTANCE") return true;
  if (change.type !== "PROPERTY_CHANGE" || !change.properties.length) return false;
  return change.properties.every(function (p) { return Boolean(DERIVED_PROPERTIES[p]); });
}

function onDocumentChange(event) {
  var changes = event.documentChanges || [];
  var len = changes.length;
  if (!len) return;

  // Idle fast-path (no AI job running): NEVER call change.node or walk parents on thousands
  // of component/variable cascade events — just track user activity and invalidate caches in O(1).
  if (!currentJob && !zombie) {
    var sawLocal = false;
    if (len > 200) {
      componentCache = null;
      tokenCache = null;
      for (var k = 0; k < 16 && k < len; k += 1) {
        if (changes[k].origin === "LOCAL") { sawLocal = true; break; }
      }
    } else {
      for (var m = 0; m < len; m += 1) {
        var ch = changes[m];
        if (ch.origin === "LOCAL") sawLocal = true;
        if (ch.type === "STYLE_CREATE" || ch.type === "STYLE_DELETE" || ch.type === "STYLE_PROPERTY_CHANGE") {
          tokenCache = null;
        } else if (ch.type === "DELETE") {
          componentCache = null;
        } else if (ch.type === "CREATE") {
          var cn = ch.node;
          if (cn && !cn.removed && (cn.type === "COMPONENT" || cn.type === "COMPONENT_SET")) componentCache = null;
        }
      }
    }
    if (sawLocal) lastUserActivityAt = Date.now();
    return;
  }

  // Active job fast-path: normal jobs run through the Node Proxy (which already blocks protected
  // writes and existing-node removals pre-write). Only run full parent-walk backstop checks when
  // the script references globals (proxy escape) or a timed-out zombie is still running.
  var needsFullBackstop = Boolean(zombie || (currentJob && currentJob.reachesRealApi));
  var needsRelocate = Boolean(currentJob && currentJob.page !== figma.currentPage);
  var invalidateComponents = len > 200;
  var invalidateTokens = false;

  for (var i = 0; i < len; i += 1) {
    var change = changes[i];
    var ctype = change.type;
    if (ctype === "STYLE_CREATE" || ctype === "STYLE_DELETE" || ctype === "STYLE_PROPERTY_CHANGE") {
      invalidateTokens = true;
      continue;
    }
    if (ctype !== "CREATE" && ctype !== "DELETE" && ctype !== "PROPERTY_CHANGE") continue;
    if (ctype === "DELETE") invalidateComponents = true;

    if (!needsFullBackstop) {
      if (currentJob && change.origin === "LOCAL") {
        if (currentJob.touched.size < 500) currentJob.touched.add(change.id);
        if (ctype === "CREATE") {
          var createdNode = change.node;
          if (createdNode && !createdNode.removed) {
            if (createdNode.type === "COMPONENT" || createdNode.type === "COMPONENT_SET") invalidateComponents = true;
            markCreated(currentJob, createdNode);
            if (needsRelocate) relocateCreated(currentJob, createdNode);
          }
        }
      }
      continue;
    }

    // Full backstop path (only for proxy-escaping scripts or timed-out zombies).
    var node = change.node;
    var nodeType = node && !node.removed ? node.type : undefined;
    if (nodeType === "COMPONENT" || nodeType === "COMPONENT_SET") invalidateComponents = true;
    if (currentJob && change.origin === "LOCAL") {
      if (currentJob.touched.size < 20000) currentJob.touched.add(change.id);
      if (ctype === "CREATE" && node && !node.removed) {
        markCreated(currentJob, node);
        if (needsRelocate) relocateCreated(currentJob, node);
      }
      if (ctype === "DELETE" && fileConfig.keepsExisting && !currentJob.allowRemove && !currentJob.created.has(change.id) && change.id.charAt(0) !== "I") {
        currentJob.violations.push({ type: "DELETE", id: change.id, why: "removed a node that existed before the job (--allow-remove not set)", properties: [] });
      }
    }
    var isRemoved = ctype === "DELETE" || !node || node.removed;
    var wasProtected = protectedIdSet.has(change.id);
    var isNowProtected = !isRemoved && isProtectedNode(node);
    if (isNowProtected) protectedIdSet.add(change.id);
    if (!wasProtected && !isNowProtected) continue;
    if (change.origin !== "LOCAL") continue;
    var violation = { type: ctype, id: change.id, nodeType: nodeType, properties: change.properties || [] };
    if (currentJob) {
      if (isDerivedChange(violation)) currentJob.warnings.push(violation);
      else currentJob.violations.push(violation);
    } else if (zombie) {
      state.lateViolations += 1;
      state.lastError = "a timed-out job changed protected node " + change.id;
      figma.notify("figma bridge: a timed-out job changed protected node " + change.id, { error: true });
      postState();
    }
  }
  if (invalidateComponents) componentCache = null;
  if (invalidateTokens) tokenCache = null;
}

// ---- Ultra-fast Zero-Closure Node Proxy ----
// Uses ONE shared static handler + ONE global method wrapper per method name + O(1) scalar fast-path,
// eliminating 8 object/closure allocations per node during large findAll() / children walks.

var SCALAR_PROPS = {
  id: 1, type: 1, name: 1, visible: 1, locked: 1, removed: 1, key: 1,
  x: 1, y: 1, width: 1, height: 1, rotation: 1, opacity: 1,
  characters: 1, fontSize: 1, cornerRadius: 1, topLeftRadius: 1, topRightRadius: 1, bottomLeftRadius: 1, bottomRightRadius: 1,
  layoutMode: 1, itemSpacing: 1, counterAxisSpacing: 1, layoutWrap: 1,
  paddingTop: 1, paddingRight: 1, paddingBottom: 1, paddingLeft: 1,
  primaryAxisAlignItems: 1, counterAxisAlignItems: 1, primaryAxisSizingMode: 1, counterAxisSizingMode: 1,
  layoutSizingHorizontal: 1, layoutSizingVertical: 1, layoutGrow: 1, layoutAlign: 1,
  strokeWeight: 1, strokeAlign: 1, clipsContent: 1, textAutoResize: 1, textAlignHorizontal: 1, textAlignVertical: 1,
  description: 1, blendMode: 1,
};

var GLOBAL_NODE_METHODS = Object.create(null);

function getGlobalNodeMethod(fnName) {
  var cached = GLOBAL_NODE_METHODS[fnName];
  if (cached) return cached;
  var isMutating = MUTATING_METHOD.test(fnName);
  var isMoving = MOVING_METHOD.test(fnName);
  var isRemoving = REMOVING_METHOD.test(fnName);
  var isCreating = CREATING_METHOD.test(fnName);
  var isFinder = Boolean(FINDER_CALLBACK_METHODS[fnName]);
  var isSetMode = fnName === "setExplicitVariableModeForCollection";

  var fn = function guardedNodeMethod() {
    var box = this && this[RAW_BOX];
    var raw = box ? box.raw : unwrapNode(this);
    var ctx = box ? box.ctx : currentJob;
    var method = raw[fnName];
    if (typeof method !== "function") {
      throw new TypeError("node." + fnName + " is not a function on " + raw.type + " (" + raw.id + ")");
    }
    var uargs = unwrapArgs(arguments);
    if (isMutating || isCreating) {
      if (ctx && ctx.readOnly) throw readOnlyError(fnName + "()");
      if (fnName !== "createInstance" && isProtectedNode(raw)) throw guardError(fnName + "()", raw);
      if (isMoving && argsTouchProtected(uargs)) throw guardError(fnName + "() with a protected node", raw);
      if (isRemoving && ctx && isKeptNode(ctx, raw)) throw keepError(fnName + "()", raw);
      if (ctx) {
        ensureMutated(ctx);
        if (isMoving && raw.type === "PAGE") markPlaced(ctx, uargs);
        if (ctx.touched.size < 20000) ctx.touched.add(raw.id);
      }
      // Dynamic-page shim: allow passing a string collectionId to setExplicitVariableModeForCollection
      // using the persistent collectionsById map (survives tokenCache invalidations).
      if (isSetMode && typeof uargs[0] === "string") {
        var colObj = (tokenCache && tokenCache.colById[uargs[0]]) || collectionsById[uargs[0]];
        if (colObj) uargs[0] = colObj;
      }
    } else if (isFinder && typeof uargs[0] === "function" && ctx) {
      var origCb = uargs[0];
      uargs[0] = function (n) { return origCb(wrapNode(n, ctx)); };
    }
    var res = method.apply(raw, uargs);
    if (isCreating && ctx) {
      markCreated(ctx, res);
      if (fnName === "createInstance") placeOnJobPage(ctx, res);
    }
    if (res && typeof res.then === "function") {
      return res.then(function (resolved) { return ctx ? wrapValue(resolved, ctx) : resolved; });
    }
    return ctx ? wrapValue(res, ctx) : res;
  };
  GLOBAL_NODE_METHODS[fnName] = fn;
  return fn;
}

var RAW_BOX = Symbol("bridgeRawBox");

var NODE_PROXY_HANDLER = {
  get: function (box, prop) {
    if (prop === RAW_NODE) return box.raw;
    if (prop === RAW_BOX) return box;
    var raw = box.raw;
    if (typeof prop === "string" && SCALAR_PROPS[prop]) return raw[prop];
    var ctx = box.ctx;
    if (prop === "selection" && raw.type === "PAGE") {
      var list = ctx.selections.has(raw.id) ? ctx.selections.get(raw.id) : raw.selection;
      return wrapValue(list, ctx);
    }
    var val;
    try {
      val = raw[prop];
    } catch (error) {
      if (prop === "mainComponent" && error && String(error.message).indexOf("dynamic-page") !== -1) {
        throw new Error(error.message + " (hint: use `await node.getMainComponentAsync()` or `bridge.inspect(node)`)");
      }
      throw error;
    }
    if (typeof val !== "function") return wrapValue(val, ctx);
    if (typeof prop === "string") return getGlobalNodeMethod(prop);
    return val.bind(raw);
  },
  set: function (box, prop, value) {
    var raw = box.raw;
    var ctx = box.ctx;
    if (prop === "selection" && raw.type === "PAGE") {
      var list = unwrapArgs(Array.prototype.slice.call(value || []));
      ctx.selections.set(raw.id, list);
      note(ctx, "selection was kept to the job, not shown (jobs run in the background)");
      return true;
    }
    if (ctx.readOnly) throw readOnlyError("setting " + String(prop));
    if (isProtectedNode(raw)) throw guardError("setting " + String(prop), raw);
    ensureMutated(ctx);
    raw[prop] = unwrapValue(value);
    if (ctx.touched.size < 20000) ctx.touched.add(raw.id);
    return true;
  },
  has: function (box, prop) {
    return prop === RAW_NODE || prop === RAW_BOX || (prop in box.raw);
  },
  ownKeys: function (box) {
    return Reflect.ownKeys(box.raw);
  },
  getOwnPropertyDescriptor: function (box, prop) {
    var d = Reflect.getOwnPropertyDescriptor(box.raw, prop);
    if (!d) return undefined;
    return { configurable: true, enumerable: Boolean(d.enumerable), writable: true, value: box.raw[prop] };
  },
  getPrototypeOf: function (box) {
    return Object.getPrototypeOf(box.raw);
  },
};

function wrapValue(value, ctx) {
  if (!value || typeof value !== "object") return value;
  if (value[RAW_NODE]) return value;
  if (isNodeLike(value) && (value.removed || "parent" in value)) return wrapNode(value, ctx);
  if (Array.isArray(value)) {
    var len = value.length;
    if (!len) return value;
    var first = value[0];
    if (first && typeof first === "object" && isNodeLike(first)) {
      var mapped = new Array(len);
      for (var i = 0; i < len; i += 1) mapped[i] = wrapNode(value[i], ctx);
      return mapped;
    }
  }
  return value;
}

function wrapNode(raw, ctx) {
  if (!raw || typeof raw !== "object") return raw;
  if (raw[RAW_NODE]) return raw;
  if (!isNodeLike(raw)) return raw;
  var cached = ctx.proxyCache.get(raw);
  if (cached) return cached;
  var proxy = new Proxy({ raw: raw, ctx: ctx }, NODE_PROXY_HANDLER);
  ctx.proxyCache.set(raw, proxy);
  return proxy;
}

// ---- Background view isolation ----

function makeJobContext(job) {
  return {
    id: job.id,
    page: figma.currentPage,
    targetPages: {},
    realPageSwitches: {},
    wroteRealViewport: false,
    selections: new Map(),
    notes: {},
    touched: new Set(),
    placed: new Set(),
    created: new Set(),
    createdTop: [],
    proxyCache: new WeakMap(),
    code: typeof job.code === "string" ? job.code : "",
    reachesRealApi: typeof job.code === "string" && REACHES_REAL_API.test(job.code),
    allowRemove: job.allowRemove === true,
    readOnly: Boolean(fileConfig.readOnly || job.readOnly),
    didMutate: false,
    undoCommitted: false,
    violations: [],
    warnings: [],
  };
}

function note(ctx, text) {
  ctx.notes[text] = (ctx.notes[text] || 0) + 1;
}

function notesText(ctx) {
  return Object.keys(ctx.notes).map(function (text) {
    return ctx.notes[text] > 1 ? text + " (x" + ctx.notes[text] + ")" : text;
  }).join("; ");
}

function markPlaced(ctx, args) {
  for (var i = 0; i < args.length; i += 1) {
    var raw = unwrapNode(args[i]);
    if (isNodeLike(raw)) ctx.placed.add(raw.id);
  }
}

function pageOf(node) {
  var current = unwrapNode(node);
  var hops = 0;
  while (current && current.type !== "PAGE" && hops < 500) {
    current = current.parent;
    hops += 1;
  }
  return current && current.type === "PAGE" ? current : null;
}

async function loadPageOf(node) {
  var page = pageOf(node);
  if (page && typeof page.loadAsync === "function") await page.loadAsync();
}

function findPageByQuery(query) {
  var pages = figma.root.children;
  if (!query) return figma.currentPage;
  var q = String(query).trim();
  var normalized = /^\d+-\d+$/.test(q) ? q.replace("-", ":") : q;
  for (var i = 0; i < pages.length; i += 1) {
    if (pages[i].id === normalized || pages[i].name === q) return pages[i];
  }
  var lower = q.toLowerCase();
  var exactLower = pages.filter(function (p) { return p.name.toLowerCase() === lower; });
  if (exactLower.length === 1) return exactLower[0];
  var partial = pages.filter(function (p) { return p.name.toLowerCase().indexOf(lower) !== -1; });
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new Error("ambiguous page \"" + q + "\"; matches: " + partial.map(function (p) { return p.name + " (" + p.id + ")"; }).join(", "));
  }
  throw new Error("page \"" + q + "\" not found; available: " + pages.map(function (p) { return p.name + " (" + p.id + ")"; }).join(", "));
}

async function useJobPage(ctx, pageOrQuery) {
  var raw = typeof pageOrQuery === "string" ? findPageByQuery(pageOrQuery) : unwrapNode(pageOrQuery);
  if (!isNodeLike(raw) || raw.type !== "PAGE") throw new Error("setCurrentPageAsync needs a PageNode");
  if (typeof raw.loadAsync === "function") await raw.loadAsync();
  ctx.page = raw;
  ctx.targetPages[raw.id] = true;
  return raw;
}

function placeOnJobPage(ctx, node) {
  var raw = unwrapNode(node);
  if (!isNodeLike(raw) || raw.removed) return raw;
  markCreated(ctx, raw);
  var screenPage = figma.currentPage;
  if (ctx.page === screenPage || raw.parent !== screenPage || ctx.placed.has(raw.id)) return raw;
  try {
    ctx.page.appendChild(raw);
  } catch (error) {
    raw.remove();
    throw error;
  }
  return raw;
}

function relocateCreated(ctx, node) {
  try {
    if (node.parent === figma.currentPage && ctx.page !== figma.currentPage && !ctx.placed.has(node.id)) placeOnJobPage(ctx, node);
  } catch (error) {
    note(ctx, "could not move new node " + node.id + " to the job's page: " + (error && error.message ? error.message : String(error)));
  }
}

function makeJobViewport(ctx) {
  var local = {};
  return {
    get center() { return local.center || figma.viewport.center; },
    set center(value) { local.center = value; note(ctx, "figma.viewport.center was not changed (jobs run in the background)"); },
    get zoom() { return local.zoom !== undefined ? local.zoom : figma.viewport.zoom; },
    set zoom(value) { local.zoom = value; note(ctx, "figma.viewport.zoom was not changed (jobs run in the background)"); },
    get bounds() { return figma.viewport.bounds; },
    get slidesView() { return figma.viewport.slidesView; },
    scrollAndZoomIntoView: function () { note(ctx, "figma.viewport.scrollAndZoomIntoView was skipped (jobs run in the background)"); },
  };
}

var selectionAccess = null;
function patchSelection(page) {
  var proto = page ? Object.getPrototypeOf(page) : null;
  while (proto && proto !== Object.prototype) {
    var desc = Object.getOwnPropertyDescriptor(proto, "selection");
    if (desc && typeof desc.set === "function" && typeof desc.get === "function") {
      if (!desc.configurable) return;
      var getter = desc.get;
      var setter = desc.set;
      try {
        Object.defineProperty(proto, "selection", {
          configurable: true,
          enumerable: desc.enumerable,
          get: function jobSelectionGet() {
            if (currentJob && currentJob.selections.has(this.id)) return currentJob.selections.get(this.id);
            return getter.call(this);
          },
          set: function jobSelectionSet(value) {
            if (currentJob || zombie) {
              if (currentJob) {
                currentJob.selections.set(this.id, unwrapArgs(Array.prototype.slice.call(value || [])));
                note(currentJob, "selection was kept to the job, not shown (jobs run in the background)");
              }
              return;
            }
            setter.call(this, value);
          },
        });
      } catch (e) {
        return;
      }
      selectionAccess = { get: getter, set: setter };
      return;
    }
    proto = Object.getPrototypeOf(proto);
  }
}

function watchRealView() {
  try {
    var switchPage = figma.setCurrentPageAsync;
    Object.defineProperty(figma, "setCurrentPageAsync", {
      configurable: true,
      writable: true,
      value: function setCurrentPageAsync(page) {
        var raw = unwrapNode(page);
        if (currentJob && isNodeLike(raw)) currentJob.realPageSwitches[raw.id] = true;
        return switchPage.apply(figma, [raw]);
      },
    });
    state.background.realPageWatched = figma.setCurrentPageAsync !== switchPage;
  } catch (e) {}
  try {
    var viewport = figma.viewport;
    var isWatched = false;
    ["center", "zoom"].forEach(function (name) {
      var owner = viewport;
      while (owner && !Object.getOwnPropertyDescriptor(owner, name)) owner = Object.getPrototypeOf(owner);
      var desc = owner && Object.getOwnPropertyDescriptor(owner, name);
      if (!desc || !desc.configurable || typeof desc.set !== "function") return;
      var setter = desc.set;
      Object.defineProperty(owner, name, {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function (value) {
          if (currentJob) currentJob.wroteRealViewport = true;
          return setter.call(this, value);
        },
      });
      isWatched = true;
    });
    var scroll = viewport.scrollAndZoomIntoView;
    if (typeof scroll === "function") {
      viewport.scrollAndZoomIntoView = function scrollAndZoomIntoView() {
        if (currentJob) currentJob.wroteRealViewport = true;
        return scroll.apply(viewport, arguments);
      };
    }
    state.background.realViewportWatched = isWatched;
  } catch (e) {}
}

function readSelection(page) {
  return selectionAccess ? selectionAccess.get.call(page) : page.selection;
}

function writeSelection(page, nodes) {
  if (selectionAccess) selectionAccess.set.call(page, nodes);
  else page.selection = nodes;
}

function idsOf(nodes) {
  return Array.prototype.map.call(nodes || [], function (n) { return n.id; });
}

function snapshotView() {
  var page = figma.currentPage;
  var center = figma.viewport.center;
  return { page: page, selection: Array.prototype.slice.call(readSelection(page) || []), center: { x: center.x, y: center.y }, zoom: figma.viewport.zoom };
}

function isSameView(a, b) {
  return Math.abs(a.center.x - b.center.x) < 0.01 && Math.abs(a.center.y - b.center.y) < 0.01 && Math.abs(a.zoom - b.zoom) < 1e-6;
}

async function pagesTouchedBy(ctx) {
  var pages = {};
  var ids = Array.from(ctx.touched).slice(0, 200);
  for (var i = 0; i < ids.length; i += 1) {
    var node = await figma.getNodeByIdAsync(ids[i]);
    var page = node && pageOf(node);
    if (page) pages[page.id] = true;
  }
  return pages;
}

async function restoreView(ctx, before) {
  var restored = [];
  var page = figma.currentPage;
  var hasPageMoved = page !== before.page;
  if (hasPageMoved) {
    var wasJob = state.background.realPageWatched
      ? Boolean(ctx.realPageSwitches[page.id])
      : Boolean(ctx.targetPages[page.id] || REACHES_REAL_API.test(ctx.code) || (await pagesTouchedBy(ctx))[page.id]);
    if (!wasJob) return restored;
    await figma.setCurrentPageAsync(before.page);
    restored.push("page");
  }
  var selectionNow = idsOf(readSelection(before.page));
  var selectionBefore = idsOf(before.selection);
  if (selectionNow.join(",") !== selectionBefore.join(",")) {
    var isJobSelection = hasPageMoved
      || (REACHES_REAL_API.test(ctx.code) && SETS_SELECTION.test(ctx.code))
      || (selectionNow.length > 0 && selectionNow.every(function (id) { return ctx.touched.has(id); }));
    if (isJobSelection) {
      writeSelection(before.page, before.selection.filter(function (n) { return !n.removed; }));
      restored.push("selection");
    }
  }
  var now = { center: figma.viewport.center, zoom: figma.viewport.zoom };
  var isJobViewport = ctx.wroteRealViewport || (!state.background.realViewportWatched && REACHES_REAL_API.test(ctx.code) && /viewport/.test(ctx.code));
  if (!isSameView(now, before) && (restored.length || isJobViewport)) {
    figma.viewport.center = before.center;
    figma.viewport.zoom = before.zoom;
    restored.push("viewport");
  }
  return restored;
}

async function violationsUndone(violations) {
  for (var i = 0; i < violations.length && i < 50; i += 1) {
    if (violations[i].type === "CREATE") continue;
    var node = await figma.getNodeByIdAsync(violations[i].id);
    if (!node) return false;
  }
  return true;
}

// ---- Polyfill & Job Figma Proxy ----

var BLOCKED_KEYS = {
  closePlugin: "figma.closePlugin would stop the bridge; return a value instead",
  showUI: "the bridge owns the plugin UI",
  ui: "figma.ui belongs to the bridge",
};

function createAutoLayoutPolyfill(first, second) {
  var direction = typeof first === "string" ? first : "HORIZONTAL";
  var props = typeof first === "string" ? second : first;
  var frame;
  if (typeof figma.createAutoLayout === "function") frame = figma.createAutoLayout(direction);
  else {
    frame = figma.createFrame();
    frame.layoutMode = direction;
    frame.primaryAxisSizingMode = "AUTO";
    frame.counterAxisSizingMode = "AUTO";
    frame.fills = [];
  }
  if (props) {
    if (props.layoutMode) frame.layoutMode = props.layoutMode;
    if (props.width !== undefined || props.height !== undefined) {
      frame.resize(props.width !== undefined ? props.width : frame.width, props.height !== undefined ? props.height : frame.height);
    }
    Object.keys(props).forEach(function (key) {
      if (key === "layoutMode" || key === "width" || key === "height") return;
      frame[key] = props[key];
    });
  }
  return frame;
}

function assertRemovable(ctx, key, args) {
  for (var i = 0; i < args.length; i += 1) {
    var list = Array.isArray(args[i]) ? args[i] : [args[i]];
    for (var j = 0; j < list.length; j += 1) {
      var raw = unwrapNode(list[j]);
      if (isNodeLike(raw) && raw.type !== "PAGE" && raw.type !== "DOCUMENT" && isKeptNode(ctx, raw)) {
        throw keepError("figma." + key + "()", raw);
      }
    }
  }
}

var DYNAMIC_PAGE_SYNC_HINTS = {
  getNodeById: "await figma.getNodeByIdAsync(id)",
  getStyleById: "await figma.getStyleByIdAsync(id)",
  getLocalPaintStyles: "await figma.getLocalPaintStylesAsync()",
  getLocalTextStyles: "await figma.getLocalTextStylesAsync()",
  getLocalEffectStyles: "await figma.getLocalEffectStylesAsync()",
  getLocalGridStyles: "await figma.getLocalGridStylesAsync()",
};

function makeJobFigma(ctx) {
  var guardedFunctions = Object.create(null);
  var viewport = makeJobViewport(ctx);
  return new Proxy({}, {
    get: function (_target, key) {
      if (typeof key === "string" && BLOCKED_KEYS[key]) {
        if (key === "ui") throw new Error("figma bridge: " + BLOCKED_KEYS[key]);
        return function blocked() { throw new Error("figma bridge: " + BLOCKED_KEYS[key]); };
      }
      if (key === "currentPage") return wrapNode(ctx.page, ctx);
      if (key === "root") return wrapNode(figma.root, ctx);
      if (key === "viewport") return viewport;
      if (key === "setCurrentPageAsync") return function setCurrentPageAsync(page) { return useJobPage(ctx, page).then(function (p) { return wrapNode(p, ctx); }); };
      if (key === "createAutoLayout") {
        return function createAutoLayout(first, second) {
          if (ctx.readOnly) throw readOnlyError("figma.createAutoLayout()");
          ensureMutated(ctx);
          return wrapNode(placeOnJobPage(ctx, createAutoLayoutPolyfill(first, second)), ctx);
        };
      }
      var value = figma[key];
      if (value === undefined && typeof key === "string" && DYNAMIC_PAGE_SYNC_HINTS[key]) {
        return function removedInDynamicPage() {
          throw new Error("figma." + key + " is unavailable in dynamic-page mode; use `" + DYNAMIC_PAGE_SYNC_HINTS[key] + "` instead");
        };
      }
      if (typeof value !== "function") return wrapValue(value, ctx);
      if (!guardedFunctions[key]) {
        var isNodeArgMutator = NODE_ARG_MUTATORS.indexOf(key) !== -1;
        var isConsuming = CONSUMING_FUNCTIONS.indexOf(key) !== -1;
        var isCreate = typeof key === "string" && key.indexOf("create") === 0;
        guardedFunctions[key] = function () {
          var uargs = unwrapArgs(arguments);
          if (isCreate || isNodeArgMutator) {
            if (ctx.readOnly) throw readOnlyError("figma." + String(key) + "()");
          }
          if (isNodeArgMutator && argsTouchProtected(uargs)) throw guardError("figma." + String(key) + "() with a protected node");
          if (isConsuming) assertRemovable(ctx, key, uargs);
          if (isCreate || isNodeArgMutator) ensureMutated(ctx);
          var result = value.apply(figma, uargs);
          if (isNodeArgMutator) markCreated(ctx, result);
          if (result && typeof result.then === "function") {
            return result.then(function (resolved) {
              return wrapValue(resolved, ctx);
            });
          }
          if (isCreate) return wrapNode(placeOnJobPage(ctx, result), ctx);
          return wrapValue(result, ctx);
        };
      }
      return guardedFunctions[key];
    },
    set: function (_target, key, value) {
      if (key === "currentPage") {
        var raw = typeof value === "string" ? findPageByQuery(value) : unwrapNode(value);
        if (!isNodeLike(raw) || raw.type !== "PAGE") throw new Error("figma.currentPage needs a PageNode");
        if (typeof raw.loadAsync === "function") void raw.loadAsync().catch(function () {});
        ctx.page = raw;
        ctx.targetPages[raw.id] = true;
        return true;
      }
      if (key === "viewport") throw new Error("figma.viewport cannot be replaced");
      figma[key] = unwrapValue(value);
      return true;
    },
    has: function (_target, key) {
      return key in figma;
    },
  });
}

// ---- Design-Engineering Toolkit (bridge.*) ----

function hexToRgba(input) {
  if (!input) return null;
  if (typeof input === "object" && typeof input.r === "number") {
    return { r: input.r, g: input.g, b: input.b, a: input.a === undefined ? 1 : input.a };
  }
  var s = String(input).trim();
  var m = /^#?([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (m) {
    var h = m[1];
    if (h.length === 3 || h.length === 4) {
      h = h.split("").map(function (c) { return c + c; }).join("");
    }
    var r = parseInt(h.slice(0, 2), 16) / 255;
    var g = parseInt(h.slice(2, 4), 16) / 255;
    var b = parseInt(h.slice(4, 6), 16) / 255;
    var a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { r: r, g: g, b: b, a: a };
  }
  var rm = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
  if (rm) {
    return { r: Number(rm[1]) / 255, g: Number(rm[2]) / 255, b: Number(rm[3]) / 255, a: rm[4] === undefined ? 1 : Number(rm[4]) };
  }
  throw new Error("invalid color: " + input);
}

function rgbaToHex(c, opacity) {
  if (!c || typeof c.r !== "number") return null;
  var a = opacity !== undefined ? opacity : (c.a === undefined ? 1 : c.a);
  function ch(n) {
    var v = Math.max(0, Math.min(255, Math.round(n * 255)));
    return (v < 16 ? "0" : "") + v.toString(16);
  }
  var base = "#" + ch(c.r) + ch(c.g) + ch(c.b);
  return a < 0.999 ? base + ch(a) : base;
}

function makeSolidPaint(color, opacity) {
  if (color && typeof color === "object" && color.type) return color;
  var rgba = hexToRgba(color);
  var paint = { type: "SOLID", color: { r: rgba.r, g: rgba.g, b: rgba.b } };
  var alpha = opacity !== undefined ? opacity : rgba.a;
  if (alpha !== undefined && alpha < 0.999) paint.opacity = alpha;
  return paint;
}

async function loadFontCached(family, style) {
  var font = typeof family === "object" && family ? { family: family.family, style: family.style || "Regular" } : { family: String(family), style: style || "Regular" };
  var key = font.family + "\0" + font.style;
  if (loadedFonts.has(key)) return font;
  await figma.loadFontAsync(font);
  loadedFonts.add(key);
  return font;
}

async function loadNodeFonts(textNode) {
  var raw = unwrapNode(textNode);
  if (!raw || raw.type !== "TEXT") return;
  if (raw.fontName && raw.fontName !== figma.mixed) {
    await loadFontCached(raw.fontName);
    return;
  }
  if (typeof raw.getRangeAllFontNames === "function" && raw.characters && raw.characters.length > 0) {
    var fonts = raw.getRangeAllFontNames(0, raw.characters.length);
    await Promise.all(fonts.map(function (f) { return loadFontCached(f); }));
  } else {
    await loadFontCached("Inter", "Regular");
  }
}

async function getTokenIndex(force) {
  var now = Date.now();
  if (!force && tokenCache && (now - tokenCacheAt) < TOKEN_CACHE_TTL_MS) return tokenCache;
  var hasVars = figma.variables && typeof figma.variables.getLocalVariablesAsync === "function";
  var collections = hasVars ? await figma.variables.getLocalVariableCollectionsAsync() : [];
  var vars = hasVars ? await figma.variables.getLocalVariablesAsync() : [];
  var paintStyles = typeof figma.getLocalPaintStylesAsync === "function" ? await figma.getLocalPaintStylesAsync() : [];
  var textStyles = typeof figma.getLocalTextStylesAsync === "function" ? await figma.getLocalTextStylesAsync() : [];
  var effectStyles = typeof figma.getLocalEffectStylesAsync === "function" ? await figma.getLocalEffectStylesAsync() : [];

  var colById = Object.create(null);
  for (var c = 0; c < collections.length; c += 1) {
    colById[collections[c].id] = collections[c];
    collectionsById[collections[c].id] = collections[c];
  }

  var varById = Object.create(null);
  var varByName = Object.create(null);
  var varByLower = Object.create(null);
  for (var v = 0; v < vars.length; v += 1) {
    var variable = vars[v];
    var col = colById[variable.variableCollectionId];
    var full = col ? col.name + "/" + variable.name : variable.name;
    varById[variable.id] = variable;
    varByName[variable.name] = variable;
    varByName[full] = variable;
    varByLower[variable.name.toLowerCase()] = variable;
    varByLower[full.toLowerCase()] = variable;
    var compactKey = variable.name.replace(/\s*\/\s*/g, "/").toLowerCase();
    varByLower[compactKey] = variable;
  }

  var styleByName = Object.create(null);
  var styleById = Object.create(null);
  function indexStyles(list) {
    for (var s = 0; s < list.length; s += 1) {
      styleById[list[s].id] = list[s];
      styleByName[list[s].name] = list[s];
      styleByName[list[s].name.toLowerCase()] = list[s];
    }
  }
  indexStyles(paintStyles);
  indexStyles(textStyles);
  indexStyles(effectStyles);

  tokenCache = {
    collections: collections,
    colById: colById,
    vars: vars,
    varById: varById,
    varByName: varByName,
    varByLower: varByLower,
    paintStyles: paintStyles,
    textStyles: textStyles,
    effectStyles: effectStyles,
    styleById: styleById,
    styleByName: styleByName,
  };
  tokenCacheAt = now;
  return tokenCache;
}

async function resolveVariable(nameOrId) {
  if (!nameOrId) return null;
  if (typeof nameOrId === "object" && nameOrId.id) return nameOrId;
  var idx = await getTokenIndex(false);
  var key = String(nameOrId).trim();
  var found = idx.varById[key] || idx.varByName[key] || idx.varByLower[key.toLowerCase()] || idx.varByLower[key.replace(/\s*\/\s*/g, "/").toLowerCase()];
  if (found) return found;
  if (figma.variables && typeof figma.variables.getVariableByIdAsync === "function" && key.indexOf("VariableID:") === 0) {
    return figma.variables.getVariableByIdAsync(key);
  }
  return null;
}

function serializeVarValue(val, idx, depth) {
  if (val === null || val === undefined) return val;
  if (typeof val === "object" && val.type === "VARIABLE_ALIAS") {
    var target = idx.varById[val.id];
    if (!target) return { alias: val.id };
    var out = { alias: target.name, id: target.id };
    if ((depth || 0) < 4) {
      var col = idx.colById[target.variableCollectionId];
      var modeId = col && col.defaultModeId;
      if (modeId && target.valuesByMode && target.valuesByMode[modeId] !== undefined) {
        out.resolved = serializeVarValue(target.valuesByMode[modeId], idx, (depth || 0) + 1);
      }
    }
    return out;
  }
  if (typeof val === "object" && typeof val.r === "number" && typeof val.g === "number") {
    return rgbaToHex(val);
  }
  return val;
}

async function dumpTokens(opts) {
  var idx = await getTokenIndex(Boolean(opts && opts.refresh));
  var q = opts && opts.search ? String(opts.search).toLowerCase() : "";
  var wantStyles = !opts || opts.includeStyles !== false;
  if (!q && wantStyles && idx.cachedFullDump) return idx.cachedFullDump;
  var collections = idx.collections.map(function (col) {
    var modes = (col.modes || []).map(function (m) { return { id: m.modeId, name: m.name }; });
    var items = [];
    for (var i = 0; i < idx.vars.length; i += 1) {
      var v = idx.vars[i];
      if (v.variableCollectionId !== col.id) continue;
      if (q && v.name.toLowerCase().indexOf(q) === -1 && col.name.toLowerCase().indexOf(q) === -1) continue;
      var values = {};
      for (var m = 0; m < modes.length; m += 1) {
        if (v.valuesByMode && v.valuesByMode[modes[m].id] !== undefined) {
          values[modes[m].name] = serializeVarValue(v.valuesByMode[modes[m].id], idx, 0);
        }
      }
      items.push({ id: v.id, name: v.name, type: v.resolvedType, values: values });
    }
    return { id: col.id, name: col.name, modes: modes.map(function (m) { return m.name; }), count: items.length, variables: items };
  }).filter(function (c) { return !q || c.count > 0; });

  var result = { collections: collections, variableCount: collections.reduce(function (n, c) { return n + c.count; }, 0) };
  if (wantStyles) {
    var filterStyle = function (s) { return !q || s.name.toLowerCase().indexOf(q) !== -1; };
    result.styles = {
      paint: idx.paintStyles.filter(filterStyle).map(function (s) {
        var p = s.paints && s.paints[0];
        return { id: s.id, name: s.name, color: p && p.type === "SOLID" ? rgbaToHex(p.color, p.opacity) : (p ? p.type : null) };
      }),
      text: idx.textStyles.filter(filterStyle).map(function (s) {
        return { id: s.id, name: s.name, font: s.fontName, size: s.fontSize, lineHeight: s.lineHeight, letterSpacing: s.letterSpacing };
      }),
      effect: idx.effectStyles.filter(filterStyle).map(function (s) {
        return { id: s.id, name: s.name, effects: (s.effects || []).length };
      }),
    };
  }
  if (!q && wantStyles) idx.cachedFullDump = result;
  return result;
}

async function getComponentIndex(force) {
  if (!force && componentCache) return componentCache;
  var maybeYield = makeYielder(FRAME_BUDGET_MS);
  var items = [];
  var byId = Object.create(null);
  var byKey = Object.create(null);
  var byName = Object.create(null);
  var pages = figma.root.children;
  for (var p = 0; p < pages.length; p += 1) {
    var page = pages[p];
    if (typeof page.loadAsync === "function") await page.loadAsync();
    await maybeYield();
    var found = typeof page.findAllWithCriteria === "function"
      ? page.findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] })
      : page.findAll(function (n) { return n.type === "COMPONENT_SET" || n.type === "COMPONENT"; });
    for (var i = 0; i < found.length; i += 1) {
      if ((i & 63) === 0) await maybeYield();
      var n = found[i];
      if (n.type === "COMPONENT" && n.parent && n.parent.type === "COMPONENT_SET") continue;
      var variants;
      if (n.type === "COMPONENT_SET") {
        try {
          variants = n.variantGroupProperties;
        } catch (e) {
          variants = undefined;
        }
      }
      var entry = {
        id: n.id,
        key: n.key || null,
        type: n.type,
        name: n.name,
        pageId: page.id,
        pageName: page.name,
        description: n.description || undefined,
        variants: variants,
        childCount: n.type === "COMPONENT_SET" && n.children ? n.children.length : undefined,
      };
      items.push(entry);
      byId[n.id] = entry;
      if (entry.key) byKey[entry.key] = entry;
      byName[entry.name] = entry;
      byName[entry.name.toLowerCase()] = entry;
    }
  }
  componentCache = { items: items, byId: byId, byKey: byKey, byName: byName };
  return componentCache;
}

function summarizePaints(paints, varById) {
  if (!Array.isArray(paints) || !paints.length) return undefined;
  var out = [];
  for (var i = 0; i < paints.length; i += 1) {
    var p = paints[i];
    if (!p || p.visible === false) continue;
    var item = { type: p.type };
    if (p.type === "SOLID") item.color = rgbaToHex(p.color, p.opacity);
    else if (p.opacity !== undefined && p.opacity < 0.999) item.opacity = p.opacity;
    if (p.boundVariables && p.boundVariables.color && p.boundVariables.color.id) {
      var v = varById && varById[p.boundVariables.color.id];
      item.var = v ? v.name : p.boundVariables.color.id;
    }
    out.push(item);
  }
  return out.length ? out : undefined;
}

function inspectNodeSync(raw, depth, maxDepth, opts, varById, countBox) {
  if (!raw || raw.removed) return null;
  var maxNodes = (opts && opts.maxNodes) || 400;
  if (countBox.n >= maxNodes) return { id: raw.id, type: raw.type, name: raw.name, truncated: true };
  countBox.n += 1;
  var compact = !opts || opts.compact !== false;
  var out = { id: raw.id, type: raw.type, name: raw.name };
  if (raw.visible === false) out.visible = false;
  if (typeof raw.width === "number" && typeof raw.height === "number") {
    out.w = Math.round(raw.width * 100) / 100;
    out.h = Math.round(raw.height * 100) / 100;
  }
  if (!compact || depth <= 1) {
    if (typeof raw.x === "number") out.x = Math.round(raw.x * 100) / 100;
    if (typeof raw.y === "number") out.y = Math.round(raw.y * 100) / 100;
  }
  if (raw.layoutMode && raw.layoutMode !== "NONE") {
    var layout = { dir: raw.layoutMode };
    if (raw.itemSpacing) layout.gap = raw.itemSpacing;
    if (raw.paddingTop || raw.paddingRight || raw.paddingBottom || raw.paddingLeft) {
      layout.pad = [raw.paddingTop || 0, raw.paddingRight || 0, raw.paddingBottom || 0, raw.paddingLeft || 0];
    }
    if (raw.primaryAxisAlignItems && raw.primaryAxisAlignItems !== "MIN") layout.main = raw.primaryAxisAlignItems;
    if (raw.counterAxisAlignItems && raw.counterAxisAlignItems !== "MIN") layout.cross = raw.counterAxisAlignItems;
    if (raw.layoutWrap === "WRAP") layout.wrap = true;
    out.layout = layout;
  }
  if (raw.layoutSizingHorizontal && raw.layoutSizingHorizontal !== "FIXED") out.wSize = raw.layoutSizingHorizontal;
  if (raw.layoutSizingVertical && raw.layoutSizingVertical !== "FIXED") out.hSize = raw.layoutSizingVertical;
  if (typeof raw.cornerRadius === "number" && raw.cornerRadius > 0) out.radius = raw.cornerRadius;
  else if (raw.cornerRadius === figma.mixed) out.radius = [raw.topLeftRadius, raw.topRightRadius, raw.bottomRightRadius, raw.bottomLeftRadius];
  if (typeof raw.opacity === "number" && raw.opacity < 0.999) out.opacity = Math.round(raw.opacity * 100) / 100;
  if ("fills" in raw && raw.fills !== figma.mixed) {
    var fills = summarizePaints(raw.fills, varById);
    if (fills) out.fills = fills;
  }
  if ("strokes" in raw && raw.strokes !== figma.mixed) {
    var strokes = summarizePaints(raw.strokes, varById);
    if (strokes) {
      out.strokes = strokes;
      if (typeof raw.strokeWeight === "number") out.strokeW = raw.strokeWeight;
    }
  }
  if (raw.effects && raw.effects.length) {
    var visEffects = raw.effects.filter(function (e) { return e.visible !== false; });
    if (visEffects.length) out.effects = visEffects.map(function (e) { return { type: e.type, radius: e.radius, offset: e.offset, color: e.color ? rgbaToHex(e.color) : undefined }; });
  }
  if (raw.type === "TEXT") {
    out.text = raw.characters;
    if (raw.fontName && raw.fontName !== figma.mixed) out.font = raw.fontName.family + " / " + raw.fontName.style;
    else out.font = "mixed";
    if (raw.fontSize !== figma.mixed) out.size = raw.fontSize;
    if (raw.textAlignHorizontal && raw.textAlignHorizontal !== "LEFT") out.align = raw.textAlignHorizontal;
  }
  if (raw.type === "INSTANCE") {
    try {
      var cp = raw.componentProperties;
      if (cp) {
        var cprops = {};
        var keys = Object.keys(cp);
        for (var k = 0; k < keys.length; k += 1) cprops[keys[k]] = cp[keys[k]].value;
        if (keys.length) out.props = cprops;
      }
    } catch (e) {}
  }
  if (opts && opts.includeVars !== false && raw.boundVariables) {
    var bkeys = Object.keys(raw.boundVariables);
    var bv = {};
    for (var b = 0; b < bkeys.length; b += 1) {
      var bk = bkeys[b];
      if (bk === "fills" || bk === "strokes") continue; // already shown inline on fills/strokes
      var ref = raw.boundVariables[bk];
      if (ref && ref.id) bv[bk] = (varById && varById[ref.id] ? varById[ref.id].name : ref.id);
    }
    if (Object.keys(bv).length) out.vars = bv;
  }
  if ("children" in raw && raw.children && raw.children.length) {
    if (depth < maxDepth) {
      out.children = [];
      for (var c = 0; c < raw.children.length; c += 1) {
        if (countBox.n >= maxNodes) {
          out.childrenTruncated = raw.children.length - c;
          break;
        }
        out.children.push(inspectNodeSync(raw.children[c], depth + 1, maxDepth, opts, varById, countBox));
      }
    } else {
      out.childCount = raw.children.length;
    }
  }
  return out;
}

async function inspectTarget(nodeOrId, opts) {
  var raw = typeof nodeOrId === "string" ? await figma.getNodeByIdAsync(normalizeId(nodeOrId)) : unwrapNode(nodeOrId);
  if (!raw) throw new Error("node not found: " + String(nodeOrId));
  await loadPageOf(raw);
  var varById = null;
  if (!opts || opts.includeVars !== false) {
    var idx = await getTokenIndex(false);
    varById = idx.varById;
  }
  var maxDepth = opts && opts.depth !== undefined ? Number(opts.depth) : 4;
  return inspectNodeSync(raw, 0, maxDepth, opts || {}, varById, { n: 0 });
}

function normalizeId(id) {
  var s = String(id || "").trim();
  return /^\d+-\d+$/.test(s) ? s.replace("-", ":") : s;
}

async function bindVariableHelper(ctx, node, field, varNameOrId, index) {
  var raw = typeof node === "string" ? await figma.getNodeByIdAsync(normalizeId(node)) : unwrapNode(node);
  if (!raw) throw new Error("bind: node not found");
  if (ctx.readOnly) throw readOnlyError("bridge.bind()");
  if (isProtectedNode(raw)) throw guardError("bridge.bind()", raw);
  var variable = await resolveVariable(varNameOrId);
  if (!variable) throw new Error("variable not found: " + varNameOrId);
  ensureMutated(ctx);
  if (field === "fill" || field === "fills" || field === "stroke" || field === "strokes") {
    var prop = (field === "fill" || field === "fills") ? "fills" : "strokes";
    var paints = Array.isArray(raw[prop]) ? raw[prop].slice() : [];
    var idx = index || 0;
    if (!paints[idx]) paints[idx] = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
    paints[idx] = figma.variables.setBoundVariableForPaint(paints[idx], "color", variable);
    raw[prop] = paints;
  } else {
    var mapped = { gap: "itemSpacing", radius: "topLeftRadius", w: "width", h: "height" }[field] || field;
    if (field === "radius") {
      raw.setBoundVariable("topLeftRadius", variable);
      raw.setBoundVariable("topRightRadius", variable);
      raw.setBoundVariable("bottomLeftRadius", variable);
      raw.setBoundVariable("bottomRightRadius", variable);
    } else {
      raw.setBoundVariable(mapped, variable);
    }
  }
  if (ctx.touched.size < 20000) ctx.touched.add(raw.id);
  return raw;
}

async function applyPatch(ctx, raw, spec, deferredSizing) {
  if (!raw || !spec) return raw;
  if (ctx.readOnly) throw readOnlyError("bridge.patch()");
  if (isProtectedNode(raw)) throw guardError("bridge.patch()", raw);
  ensureMutated(ctx);
  if (spec.name !== undefined) raw.name = spec.name;
  if (spec.visible !== undefined) raw.visible = Boolean(spec.visible);
  if (spec.opacity !== undefined) raw.opacity = spec.opacity;
  if (spec.clipsContent !== undefined && "clipsContent" in raw) raw.clipsContent = Boolean(spec.clipsContent);
  if (spec.layout !== undefined && "layoutMode" in raw) {
    raw.layoutMode = typeof spec.layout === "string" ? spec.layout : (spec.layout.dir || "VERTICAL");
    if (raw.layoutMode !== "NONE") {
      if (raw.primaryAxisSizingMode === "FIXED" && !spec.w && !spec.h) raw.primaryAxisSizingMode = "AUTO";
      if (raw.counterAxisSizingMode === "FIXED" && !spec.w && !spec.h) raw.counterAxisSizingMode = "AUTO";
    }
  }
  if (spec.wrap !== undefined && "layoutWrap" in raw) raw.layoutWrap = spec.wrap ? "WRAP" : "NO_WRAP";
  if (spec.gap !== undefined && "itemSpacing" in raw) raw.itemSpacing = spec.gap;
  if (spec.counterGap !== undefined && "counterAxisSpacing" in raw) raw.counterAxisSpacing = spec.counterGap;
  if (spec.pad !== undefined && "paddingTop" in raw) {
    if (typeof spec.pad === "number") {
      raw.paddingTop = raw.paddingRight = raw.paddingBottom = raw.paddingLeft = spec.pad;
    } else if (Array.isArray(spec.pad)) {
      var p = spec.pad;
      raw.paddingTop = p[0] || 0;
      raw.paddingRight = p.length > 1 ? p[1] : p[0] || 0;
      raw.paddingBottom = p.length > 2 ? p[2] : p[0] || 0;
      raw.paddingLeft = p.length > 3 ? p[3] : (p.length > 1 ? p[1] : p[0] || 0);
    }
  }
  if (spec.align !== undefined) {
    if (raw.type === "TEXT") raw.textAlignHorizontal = spec.align;
    else if ("counterAxisAlignItems" in raw) raw.counterAxisAlignItems = spec.align;
  }
  if (spec.mainAlign !== undefined && "primaryAxisAlignItems" in raw) raw.primaryAxisAlignItems = spec.mainAlign;
  if (spec.crossAlign !== undefined && "counterAxisAlignItems" in raw) raw.counterAxisAlignItems = spec.crossAlign;
  if (spec.radius !== undefined && "cornerRadius" in raw) {
    if (typeof spec.radius === "number") raw.cornerRadius = spec.radius;
    else if (Array.isArray(spec.radius)) {
      raw.topLeftRadius = spec.radius[0] || 0;
      raw.topRightRadius = spec.radius[1] || 0;
      raw.bottomRightRadius = spec.radius[2] || 0;
      raw.bottomLeftRadius = spec.radius[3] || 0;
    }
  }
  if (spec.fill !== undefined && "fills" in raw) {
    raw.fills = spec.fill === null || spec.fill === "none" ? [] : [makeSolidPaint(spec.fill, spec.fillOpacity)];
  }
  if (spec.fills !== undefined && "fills" in raw) {
    raw.fills = spec.fills.map(function (f) { return makeSolidPaint(f); });
  }
  if (spec.stroke !== undefined && "strokes" in raw) {
    raw.strokes = spec.stroke === null || spec.stroke === "none" ? [] : [makeSolidPaint(spec.stroke, spec.strokeOpacity)];
  }
  if (spec.strokeWeight !== undefined && "strokeWeight" in raw) raw.strokeWeight = spec.strokeWeight;
  if (spec.strokeAlign !== undefined && "strokeAlign" in raw) raw.strokeAlign = spec.strokeAlign;
  if (spec.effects !== undefined && "effects" in raw) raw.effects = spec.effects;
  if (spec.x !== undefined) raw.x = spec.x;
  if (spec.y !== undefined) raw.y = spec.y;
  if ((spec.w !== undefined || spec.h !== undefined) && typeof raw.resize === "function") {
    raw.resize(spec.w !== undefined ? spec.w : raw.width, spec.h !== undefined ? spec.h : raw.height);
  }
  if (raw.type === "TEXT") {
    var targetFont = null;
    if (spec.font) {
      targetFont = Array.isArray(spec.font) ? { family: spec.font[0], style: spec.font[1] || "Regular" } : (typeof spec.font === "string" ? { family: spec.font, style: spec.weight || "Regular" } : spec.font);
      await loadFontCached(targetFont);
    } else if (spec.text !== undefined || spec.characters !== undefined || spec.size !== undefined || spec.lineHeight !== undefined || spec.letterSpacing !== undefined) {
      await loadNodeFonts(raw);
    }
    if (targetFont) raw.fontName = targetFont;
    if (spec.size !== undefined) raw.fontSize = spec.size;
    if (spec.lineHeight !== undefined) {
      raw.lineHeight = typeof spec.lineHeight === "number" ? { value: spec.lineHeight, unit: "PIXELS" } : spec.lineHeight;
    }
    if (spec.letterSpacing !== undefined) {
      raw.letterSpacing = typeof spec.letterSpacing === "number" ? { value: spec.letterSpacing, unit: "PIXELS" } : spec.letterSpacing;
    }
    if (spec.textAutoResize !== undefined) raw.textAutoResize = spec.textAutoResize;
    if (spec.text !== undefined) raw.characters = String(spec.text);
    else if (spec.characters !== undefined) raw.characters = String(spec.characters);
  }
  if (raw.type === "INSTANCE" && spec.props && typeof raw.setProperties === "function") {
    raw.setProperties(spec.props);
  }
  if (raw.type === "INSTANCE" && spec.textOverrides && typeof spec.textOverrides === "object") {
    var keys = Object.keys(spec.textOverrides);
    for (var t = 0; t < keys.length; t += 1) {
      var targetName = keys[t];
      var tnode = raw.findOne(function (n) { return n.type === "TEXT" && n.name === targetName; });
      if (tnode) {
        await loadNodeFonts(tnode);
        tnode.characters = String(spec.textOverrides[targetName]);
      }
    }
  }
  if (spec.vars && typeof spec.vars === "object") {
    var vkeys = Object.keys(spec.vars);
    for (var v = 0; v < vkeys.length; v += 1) {
      await bindVariableHelper(ctx, raw, vkeys[v], spec.vars[vkeys[v]]);
    }
  }
  if (spec.sizing) {
    var applySizing = function () {
      if (spec.sizing.w && "layoutSizingHorizontal" in raw) raw.layoutSizingHorizontal = spec.sizing.w;
      if (spec.sizing.h && "layoutSizingVertical" in raw) raw.layoutSizingVertical = spec.sizing.h;
    };
    if (deferredSizing) deferredSizing.push(applySizing);
    else applySizing();
  }
  if (spec.wSize || spec.hSize) {
    var applyWH = function () {
      if (spec.wSize && "layoutSizingHorizontal" in raw) raw.layoutSizingHorizontal = spec.wSize;
      if (spec.hSize && "layoutSizingVertical" in raw) raw.layoutSizingVertical = spec.hSize;
    };
    if (deferredSizing) deferredSizing.push(applyWH);
    else applyWH();
  }
  if (ctx.touched.size < 20000) ctx.touched.add(raw.id);
  return raw;
}

function collectSpecFonts(spec, out) {
  if (!spec || typeof spec !== "object") return;
  if (spec.font) {
    var f = Array.isArray(spec.font) ? { family: spec.font[0], style: spec.font[1] || "Regular" } : (typeof spec.font === "string" ? { family: spec.font, style: spec.weight || "Regular" } : spec.font);
    out[f.family + "\0" + f.style] = f;
  } else if (spec.type === "TEXT") {
    out["Inter\0Regular"] = { family: "Inter", style: "Regular" };
  }
  if (Array.isArray(spec.children)) {
    for (var i = 0; i < spec.children.length; i += 1) collectSpecFonts(spec.children[i], out);
  }
}

async function instantiateComponent(ctx, nameOrIdOrKey, opts) {
  if (ctx.readOnly) throw readOnlyError("bridge.instantiate()");
  ensureMutated(ctx);
  var rawComp = null;
  var q = String(nameOrIdOrKey).trim();
  if (/^\d+[:-]\d+$/.test(q)) {
    rawComp = await figma.getNodeByIdAsync(normalizeId(q));
  }
  if (!rawComp) {
    var idx = await getComponentIndex(false);
    var entry = idx.byId[q] || idx.byKey[q] || idx.byName[q] || idx.byName[q.toLowerCase()];
    if (entry) rawComp = await figma.getNodeByIdAsync(entry.id);
  }
  if (!rawComp && typeof figma.importComponentByKeyAsync === "function" && /^[a-f0-9]{20,}$/i.test(q)) {
    rawComp = await figma.importComponentByKeyAsync(q);
  }
  if (!rawComp) throw new Error("component not found: " + nameOrIdOrKey);
  if (rawComp.type === "COMPONENT_SET") {
    var variants = opts && opts.variants;
    var chosen = null;
    if (variants && rawComp.children) {
      var vkeys = Object.keys(variants);
      for (var i = 0; i < rawComp.children.length; i += 1) {
        var child = rawComp.children[i];
        var ok = true;
        for (var k = 0; k < vkeys.length; k += 1) {
          var want = vkeys[k] + "=" + String(variants[vkeys[k]]);
          if (child.name.indexOf(want) === -1) { ok = false; break; }
        }
        if (ok) { chosen = child; break; }
      }
    }
    rawComp = chosen || rawComp.defaultVariant || (rawComp.children && rawComp.children[0]);
  }
  if (!rawComp || typeof rawComp.createInstance !== "function") throw new Error("node is not instantiable: " + nameOrIdOrKey);
  var instance = placeOnJobPage(ctx, rawComp.createInstance());
  if (opts) await applyPatch(ctx, instance, opts, null);
  return instance;
}

async function buildTree(ctx, spec, parentNode) {
  if (ctx.readOnly) throw readOnlyError("bridge.build()");
  var parentRaw = parentNode ? unwrapNode(parentNode) : ctx.page;
  if (isProtectedNode(parentRaw)) throw guardError("bridge.build() inside protected node", parentRaw);
  ensureMutated(ctx);

  // Preload all fonts in parallel in one shot!
  var fontMap = Object.create(null);
  collectSpecFonts(spec, fontMap);
  var fontList = Object.keys(fontMap).map(function (k) { return fontMap[k]; });
  if (fontList.length) await Promise.all(fontList.map(function (f) { return loadFontCached(f); }));

  var namedIds = {};
  var count = 0;
  var maybeYield = makeYielder(FRAME_BUDGET_MS);

  async function buildOne(item, parent) {
    if ((count & 15) === 15) await maybeYield();
    var kind = String(item.type || "FRAME").toUpperCase();
    var node;
    if (kind === "FRAME") {
      node = figma.createFrame();
      if (item.fill === undefined && item.fills === undefined && (!item.vars || !item.vars.fill)) node.fills = [];
    } else if (kind === "TEXT") {
      node = figma.createText();
    } else if (kind === "RECT" || kind === "RECTANGLE") {
      node = figma.createRectangle();
    } else if (kind === "ELLIPSE") {
      node = figma.createEllipse();
    } else if (kind === "LINE") {
      node = figma.createLine();
    } else if (kind === "SVG" && typeof figma.createNodeFromSvg === "function") {
      node = figma.createNodeFromSvg(String(item.svg || ""));
    } else if (kind === "INSTANCE") {
      node = await instantiateComponent(ctx, item.component, { variants: item.variants });
    } else if (kind === "COMPONENT") {
      node = figma.createComponent();
    } else if (kind === "SECTION" && typeof figma.createSection === "function") {
      node = figma.createSection();
    } else {
      throw new Error("bridge.build: unsupported type " + kind);
    }
    markCreated(ctx, node);
    count += 1;
    if (parent && node.parent !== parent) {
      if (parent.type === "PAGE") ctx.placed.add(node.id);
      parent.appendChild(node);
    } else {
      placeOnJobPage(ctx, node);
    }
    var deferred = [];
    await applyPatch(ctx, node, item, deferred);
    if (Array.isArray(item.children)) {
      for (var c = 0; c < item.children.length; c += 1) {
        await buildOne(item.children[c], node);
      }
    }
    for (var d = 0; d < deferred.length; d += 1) {
      try { deferred[d](); } catch (e) {}
    }
    if (item.ref) namedIds[item.ref] = node.id;
    else if (item.name && !namedIds[item.name]) namedIds[item.name] = node.id;
    return node;
  }

  var root = await buildOne(spec, parentRaw);
  return { root: { id: root.id, type: root.type, name: root.name }, ids: namedIds, count: count };
}

// Time-sliced async node finder (prevents multi-second UI freezes on large files).
async function findNodesAsync(ctx, query, rootNode) {
  var q = typeof query === "string" ? { name: query } : (query || {});
  var limit = q.limit || 100;
  var types = q.type ? (Array.isArray(q.type) ? q.type : [q.type]) : null;
  var nameLower = q.name ? String(q.name).toLowerCase() : null;
  var textLower = q.text ? String(q.text).toLowerCase() : null;
  var roots = rootNode ? [unwrapNode(rootNode)] : (q.allPages ? figma.root.children : [ctx.page]);
  var results = [];
  var maybeYield = makeYielder(FRAME_BUDGET_MS);
  var visited = 0;

  for (var r = 0; r < roots.length && results.length < limit; r += 1) {
    var root = roots[r];
    var pageName = pageOf(root) ? pageOf(root).name : root.name;
    var stack = "children" in root ? root.children.slice().reverse() : [root];
    while (stack.length && results.length < limit) {
      if ((visited & 127) === 127) await maybeYield();
      visited += 1;
      var n = stack.pop();
      if (q.visibleOnly && n.visible === false) continue;
      var ok = true;
      if (types && types.indexOf(n.type) === -1) ok = false;
      if (ok && nameLower && (!n.name || n.name.toLowerCase().indexOf(nameLower) === -1)) ok = false;
      if (ok && textLower && (n.type !== "TEXT" || !n.characters || n.characters.toLowerCase().indexOf(textLower) === -1)) ok = false;
      if (ok) {
        var entry = { id: n.id, type: n.type, name: n.name, page: pageName };
        if (typeof n.width === "number") { entry.w = Math.round(n.width); entry.h = Math.round(n.height); }
        if (n.type === "TEXT") entry.text = n.characters.slice(0, 120);
        results.push(entry);
      }
      if ("children" in n && n.children && n.children.length) {
        if (n.type === "INSTANCE" && n.visible === false) continue;
        var ch = n.children;
        for (var i = ch.length - 1; i >= 0; i -= 1) stack.push(ch[i]);
      }
    }
  }
  return results;
}

function findNodes(ctx, query, rootNode) {
  var q = typeof query === "string" ? { name: query } : (query || {});
  var limit = q.limit || 100;
  var types = q.type ? (Array.isArray(q.type) ? q.type : [q.type]) : null;
  var nameLower = q.name ? String(q.name).toLowerCase() : null;
  var textLower = q.text ? String(q.text).toLowerCase() : null;
  var roots = rootNode ? [unwrapNode(rootNode)] : (q.allPages ? figma.root.children : [ctx.page]);
  var results = [];

  for (var r = 0; r < roots.length && results.length < limit; r += 1) {
    var root = roots[r];
    var pageName = pageOf(root) ? pageOf(root).name : root.name;
    var stack = "children" in root ? root.children.slice().reverse() : [root];
    while (stack.length && results.length < limit) {
      var n = stack.pop();
      if (q.visibleOnly && n.visible === false) continue;
      var ok = true;
      if (types && types.indexOf(n.type) === -1) ok = false;
      if (ok && nameLower && (!n.name || n.name.toLowerCase().indexOf(nameLower) === -1)) ok = false;
      if (ok && textLower && (n.type !== "TEXT" || !n.characters || n.characters.toLowerCase().indexOf(textLower) === -1)) ok = false;
      if (ok) {
        var entry = { id: n.id, type: n.type, name: n.name, page: pageName };
        if (typeof n.width === "number") { entry.w = Math.round(n.width); entry.h = Math.round(n.height); }
        if (n.type === "TEXT") entry.text = n.characters.slice(0, 120);
        results.push(entry);
      }
      if ("children" in n && n.children && n.children.length) {
        for (var i = n.children.length - 1; i >= 0; i -= 1) stack.push(n.children[i]);
      }
    }
  }
  return results;
}

// Native-speed design audit (replaces multi-second custom audit scripts).
async function auditTarget(ctx, rootOrId, opts) {
  var raw = rootOrId ? (typeof rootOrId === "string" ? await figma.getNodeByIdAsync(normalizeId(rootOrId)) : unwrapNode(rootOrId)) : ctx.page;
  if (!raw) throw new Error("bridge.audit: node not found: " + String(rootOrId));
  await loadPageOf(raw);
  var idx = await getTokenIndex(false);
  var varById = idx.varById;
  var includeHidden = Boolean(opts && opts.includeHidden);
  var sampleLimit = (opts && opts.sampleLimit) || 8;

  var nodeCount = 0;
  var hiddenNodes = 0;
  var zeroSizeNodes = [];
  var byType = Object.create(null);
  var unboundFills = Object.create(null);
  var unboundStrokes = Object.create(null);
  var boundVars = Object.create(null);
  var fonts = Object.create(null);
  var textWithoutStyle = { count: 0, sampleIds: [] };
  var instanceCount = 0;

  function bumpColor(map, hex, id) {
    var entry = map[hex];
    if (!entry) entry = map[hex] = { color: hex, count: 0, sampleIds: [] };
    entry.count += 1;
    if (entry.sampleIds.length < sampleLimit) entry.sampleIds.push(id);
  }

  function scanPaints(paints, unboundMap, id) {
    if (!Array.isArray(paints)) return;
    for (var i = 0; i < paints.length; i += 1) {
      var p = paints[i];
      if (!p || p.visible === false || p.type !== "SOLID") continue;
      if (p.boundVariables && p.boundVariables.color && p.boundVariables.color.id) {
        var v = varById[p.boundVariables.color.id];
        var vname = v ? v.name : p.boundVariables.color.id;
        boundVars[vname] = (boundVars[vname] || 0) + 1;
      } else {
        bumpColor(unboundMap, rgbaToHex(p.color, p.opacity) || "unknown", id);
      }
    }
  }

  var maybeYield = makeYielder(FRAME_BUDGET_MS);
  var prevSkip = figma.skipInvisibleInstanceChildren;
  if (includeHidden) {
    try { figma.skipInvisibleInstanceChildren = false; } catch (e) {}
  }
  var stack = [raw];
  try {
    while (stack.length) {
      if ((nodeCount & 127) === 127) await maybeYield();
      var n = stack.pop();
      if (n.visible === false) {
        hiddenNodes += 1;
        if (!includeHidden) continue;
      }
      nodeCount += 1;
      byType[n.type] = (byType[n.type] || 0) + 1;
      if (n.type !== "PAGE" && n.type !== "DOCUMENT" && n.type !== "LINE" && typeof n.width === "number" && (n.width === 0 || n.height === 0)) {
        if (zeroSizeNodes.length < 25) zeroSizeNodes.push({ id: n.id, type: n.type, name: n.name, w: n.width, h: n.height });
      }
      if ("fills" in n && n.fills !== figma.mixed) scanPaints(n.fills, unboundFills, n.id);
      if ("strokes" in n && n.strokes !== figma.mixed) scanPaints(n.strokes, unboundStrokes, n.id);
      if (n.type === "TEXT") {
        if (!n.textStyleId) {
          textWithoutStyle.count += 1;
          if (textWithoutStyle.sampleIds.length < sampleLimit) textWithoutStyle.sampleIds.push(n.id);
        }
        var fk = n.fontName && n.fontName !== figma.mixed ? (n.fontName.family + " / " + n.fontName.style) : "mixed";
        var fe = fonts[fk];
        if (!fe) fe = fonts[fk] = { count: 0, sizes: {} };
        fe.count += 1;
        if (typeof n.fontSize === "number") fe.sizes[n.fontSize] = true;
      }
      if (n.type === "INSTANCE") instanceCount += 1;
      if ("children" in n && n.children && n.children.length) {
        var ch = n.children;
        for (var c = ch.length - 1; c >= 0; c -= 1) stack.push(ch[c]);
      }
    }
  } finally {
    if (includeHidden) {
      try { figma.skipInvisibleInstanceChildren = prevSkip; } catch (e) {}
    }
  }

  var fontOut = {};
  Object.keys(fonts).forEach(function (k) {
    fontOut[k] = { count: fonts[k].count, sizes: Object.keys(fonts[k].sizes).map(Number).sort(function (a, b) { return a - b; }) };
  });

  function sortColors(map) {
    return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) { return b.count - a.count; });
  }

  return {
    root: { id: raw.id, type: raw.type, name: raw.name },
    nodeCount: nodeCount,
    hiddenNodes: hiddenNodes,
    instanceCount: instanceCount,
    byType: byType,
    unboundFills: sortColors(unboundFills),
    unboundStrokes: sortColors(unboundStrokes),
    boundVars: boundVars,
    fonts: fontOut,
    textWithoutStyle: textWithoutStyle,
    zeroSizeNodes: zeroSizeNodes,
  };
}

// Native-speed bulk variable rebinder across a subtree.
// rules: { fills?: { "#hex" | "Old Var": "New Var" }, strokes?: { "#hex" | "Old Var": "New Var" } }
async function rebindSubtree(ctx, rootOrId, rules) {
  if (ctx.readOnly) throw readOnlyError("bridge.rebind()");
  var raw = rootOrId ? (typeof rootOrId === "string" ? await figma.getNodeByIdAsync(normalizeId(rootOrId)) : unwrapNode(rootOrId)) : ctx.page;
  if (!raw) throw new Error("bridge.rebind: node not found: " + String(rootOrId));
  if (isProtectedNode(raw)) throw guardError("bridge.rebind()", raw);
  await loadPageOf(raw);
  var idx = await getTokenIndex(false);

  async function compileMap(obj) {
    if (!obj) return null;
    var out = Object.create(null);
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var target = await resolveVariable(obj[k]);
      if (!target) throw new Error("bridge.rebind: target variable not found: " + obj[k]);
      out[k.toLowerCase()] = target;
      out[k.replace(/\s*\/\s*/g, "/").toLowerCase()] = target;
    }
    return out;
  }

  var fillMap = await compileMap(rules && rules.fills);
  var strokeMap = await compileMap(rules && rules.strokes);
  var changed = 0;
  var skippedProtected = 0;

  function rebindPaints(node, prop, map) {
    if (!map || !(prop in node) || node[prop] === figma.mixed || !Array.isArray(node[prop])) return false;
    var paints = node[prop];
    var next = null;
    for (var i = 0; i < paints.length; i += 1) {
      var p = paints[i];
      if (!p || p.type !== "SOLID") continue;
      var matchVar = null;
      if (p.boundVariables && p.boundVariables.color && p.boundVariables.color.id) {
        var cur = idx.varById[p.boundVariables.color.id];
        if (cur) matchVar = map[cur.name.toLowerCase()] || map[cur.name.replace(/\s*\/\s*/g, "/").toLowerCase()] || map[cur.id.toLowerCase()];
      } else {
        var hex = rgbaToHex(p.color, p.opacity);
        if (hex) matchVar = map[hex.toLowerCase()];
      }
      if (matchVar) {
        if (!next) next = paints.slice();
        next[i] = figma.variables.setBoundVariableForPaint(p, "color", matchVar);
      }
    }
    if (!next) return false;
    ensureMutated(ctx);
    node[prop] = next;
    if (ctx.touched.size < 20000) ctx.touched.add(node.id);
    return true;
  }

  var maybeYield = makeYielder(FRAME_BUDGET_MS);
  var scanned = 0;
  var stack = [raw];
  while (stack.length) {
    if ((scanned & 63) === 63) await maybeYield();
    scanned += 1;
    var n = stack.pop();
    if (isProtectedNode(n)) { skippedProtected += 1; continue; }
    var did = false;
    if (rebindPaints(n, "fills", fillMap)) did = true;
    if (rebindPaints(n, "strokes", strokeMap)) did = true;
    if (did) changed += 1;
    if ("children" in n && n.children && n.children.length) {
      var ch = n.children;
      for (var c = ch.length - 1; c >= 0; c -= 1) stack.push(ch[c]);
    }
  }
  return { changed: changed, skippedProtected: skippedProtected };
}

// Switch Light/Dark or any variable collection mode by name or ID (handles dynamic-page collection objects).
async function setVariableMode(ctx, nodeOrId, collectionNameOrId, modeNameOrId) {
  if (ctx.readOnly) throw readOnlyError("bridge.setMode()");
  var raw = typeof nodeOrId === "string" ? await figma.getNodeByIdAsync(normalizeId(nodeOrId)) : unwrapNode(nodeOrId);
  if (!raw || typeof raw.setExplicitVariableModeForCollection !== "function") throw new Error("bridge.setMode: target node does not support variable modes");
  if (isProtectedNode(raw)) throw guardError("bridge.setMode()", raw);
  var idx = await getTokenIndex(false);
  var cq = String(collectionNameOrId).toLowerCase();
  var col = idx.colById[collectionNameOrId] || idx.collections.find(function (c) { return c.name.toLowerCase() === cq || c.name.toLowerCase().indexOf(cq) !== -1; });
  if (!col) throw new Error("bridge.setMode: collection not found: " + collectionNameOrId + " (available: " + idx.collections.map(function (c) { return c.name; }).join(", ") + ")");
  var mq = String(modeNameOrId).toLowerCase();
  var mode = (col.modes || []).find(function (m) { return m.modeId === modeNameOrId || m.name.toLowerCase() === mq || m.name.toLowerCase().indexOf(mq) !== -1; });
  if (!mode) throw new Error("bridge.setMode: mode not found: " + modeNameOrId + " (available: " + (col.modes || []).map(function (m) { return m.name; }).join(", ") + ")");
  ensureMutated(ctx);
  raw.setExplicitVariableModeForCollection(col, mode.modeId);
  if (ctx.touched.size < 20000) ctx.touched.add(raw.id);
  return { nodeId: raw.id, collection: col.name, mode: mode.name, modeId: mode.modeId };
}

// Safely copy a reference node (even from a protected page) into an unprotected target parent.
async function copyFromNode(ctx, sourceOrId, targetParent) {
  if (ctx.readOnly) throw readOnlyError("bridge.copyFrom()");
  var src = typeof sourceOrId === "string" ? await figma.getNodeByIdAsync(normalizeId(sourceOrId)) : unwrapNode(sourceOrId);
  if (!src || src.removed) throw new Error("bridge.copyFrom: source node not found: " + String(sourceOrId));
  if (typeof src.clone !== "function") throw new Error("bridge.copyFrom: node " + src.id + " (" + src.type + ") cannot be cloned");
  var target = targetParent ? (typeof targetParent === "string" ? await figma.getNodeByIdAsync(normalizeId(targetParent)) : unwrapNode(targetParent)) : ctx.page;
  if (!target || !("appendChild" in target)) throw new Error("bridge.copyFrom: invalid target parent");
  if (isProtectedNode(target)) throw guardError("bridge.copyFrom() into protected target", target);
  await loadPageOf(src);
  await loadPageOf(target);
  ensureMutated(ctx);
  var copy;
  ctx.copyingFromId = src.id;
  try {
    copy = src.clone();
    if (target.type === "PAGE") ctx.placed.add(copy.id);
    ctx.copyingOutId = copy.id;
    target.appendChild(copy);
  } finally {
    ctx.copyingFromId = null;
    ctx.copyingOutId = null;
  }
  markCreated(ctx, copy);
  if (ctx.touched.size < 20000) ctx.touched.add(copy.id);
  return wrapNode(copy, ctx);
}

function makeBridgeHelpers(job, ctx) {
  return {
    jobId: job.id,
    version: BRIDGE_VERSION,
    file: state.fileId,
    fileKey: state.fileKey,
    fileName: state.rootName,
    args: job.args !== undefined ? job.args : null,
    isProtected: function (node) { return isProtectedNode(node); },
    get allowRemove() { return ctx ? ctx.allowRemove : false; },
    set allowRemove(value) { if (ctx) ctx.allowRemove = value === true; },
    get readOnly() { return ctx ? ctx.readOnly : false; },
    pages: function () {
      return figma.root.children.map(function (p) {
        return { id: p.id, name: p.name, children: p.children ? p.children.length : 0, isScreenCurrent: p === figma.currentPage, isJobCurrent: p === ctx.page };
      });
    },
    page: function (nameOrId) {
      return useJobPage(ctx, nameOrId).then(function (p) { return wrapNode(p, ctx); });
    },
    selection: function () {
      var p = figma.currentPage;
      var sel = readSelection(p) || [];
      return {
        page: { id: p.id, name: p.name },
        viewport: { center: figma.viewport.center, zoom: figma.viewport.zoom, bounds: figma.viewport.bounds },
        nodes: sel.map(function (n) { return { id: n.id, type: n.type, name: n.name, x: n.x, y: n.y, w: n.width, h: n.height }; }),
      };
    },
    find: function (query, root) { return findNodes(ctx, query, root); },
    findAsync: function (query, root) { return findNodesAsync(ctx, query, root); },
    yield: function (ms) { return sleep(ms || 0); },
    each: async function (items, fn, budgetMs) {
      var list = Array.isArray(items) ? items : Array.from(items || []);
      var maybeYield = makeYielder(budgetMs || FRAME_BUDGET_MS);
      var out = new Array(list.length);
      for (var i = 0; i < list.length; i += 1) {
        out[i] = await fn(list[i], i);
        await maybeYield();
      }
      return out;
    },
    inspect: function (nodeOrId, opts) { return inspectTarget(nodeOrId, opts); },
    audit: function (rootOrId, opts) { return auditTarget(ctx, rootOrId, opts); },
    rebind: function (rootOrId, rules) { return rebindSubtree(ctx, rootOrId, rules); },
    setMode: function (nodeOrId, col, mode) { return setVariableMode(ctx, nodeOrId, col, mode); },
    copyFrom: function (src, target) { return copyFromNode(ctx, src, target); },
    tokens: function (opts) { return dumpTokens(opts); },
    var: function (nameOrId) { return resolveVariable(nameOrId); },
    bind: function (node, field, varNameOrId, index) { return bindVariableHelper(ctx, node, field, varNameOrId, index).then(function (n) { return wrapNode(n, ctx); }); },
    components: function (opts) {
      return getComponentIndex(Boolean(opts && opts.refresh)).then(function (idx) {
        var q = opts && opts.search ? String(opts.search).toLowerCase() : "";
        return idx.items.filter(function (c) {
          if (q && c.name.toLowerCase().indexOf(q) === -1 && c.pageName.toLowerCase().indexOf(q) === -1) return false;
          if (opts && opts.page && c.pageName.toLowerCase().indexOf(String(opts.page).toLowerCase()) === -1 && c.pageId !== opts.page) return false;
          return true;
        });
      });
    },
    instantiate: function (nameOrIdOrKey, opts) { return instantiateComponent(ctx, nameOrIdOrKey, opts).then(function (n) { return wrapNode(n, ctx); }); },
    font: loadFontCached,
    hex: hexToRgba,
    rgbaToHex: rgbaToHex,
    paint: makeSolidPaint,
    text: async function (nodeOrSpec, str) {
      if (isNodeLike(nodeOrSpec) || typeof nodeOrSpec === "string") {
        var raw = typeof nodeOrSpec === "string" ? await figma.getNodeByIdAsync(normalizeId(nodeOrSpec)) : unwrapNode(nodeOrSpec);
        if (!raw || raw.type !== "TEXT") throw new Error("bridge.text: target is not a TEXT node");
        await applyPatch(ctx, raw, typeof str === "object" ? str : { text: str }, null);
        return wrapNode(raw, ctx);
      }
      var res = await buildTree(ctx, Object.assign({ type: "TEXT" }, nodeOrSpec));
      return wrapNode(await figma.getNodeByIdAsync(res.root.id), ctx);
    },
    patch: async function (nodeOrId, spec) {
      var raw = typeof nodeOrId === "string" ? await figma.getNodeByIdAsync(normalizeId(nodeOrId)) : unwrapNode(nodeOrId);
      if (!raw) throw new Error("bridge.patch: node not found");
      await applyPatch(ctx, raw, spec, null);
      return wrapNode(raw, ctx);
    },
    build: function (spec, parent) { return buildTree(ctx, spec, parent); },
    png: function (node, scale) { return exportNodeBase64(unwrapNode(node), { format: "PNG", scale: scale || 2 }); },
    export: function (node, opts) { return exportNodeBytes(unwrapNode(node), opts || {}); },
    invalidateCache: function () { tokenCache = null; componentCache = null; },
  };
}

// ---- Serialization, Helpers & Export ----

function toBase64(bytes) {
  return figma.base64Encode(bytes);
}

function toJsonSafe(value, depth, seen) {
  if (value === undefined || value === null) return null;
  var kind = typeof value;
  if (kind === "string" || kind === "boolean") return value;
  if (kind === "number") return isFinite(value) ? value : String(value);
  if (kind === "bigint") return value.toString();
  if (kind === "function" || kind === "symbol") return "[" + kind + "]";
  if (depth > 60) return "[too deep]";
  var raw = unwrapNode(value);
  if (raw instanceof Uint8Array) return { base64: toBase64(raw), bytes: raw.length };
  if (seen.has(raw)) return "[circular]";
  if (isNodeLike(raw) && (raw.removed || "parent" in raw)) {
    return raw.removed ? { id: raw.id, type: raw.type, removed: true } : { id: raw.id, type: raw.type, name: raw.name };
  }
  seen.add(raw);
  var out;
  if (Array.isArray(raw)) out = raw.map(function (item) { return toJsonSafe(item, depth + 1, seen); });
  else if (typeof raw[Symbol.iterator] === "function" && !(raw instanceof Map)) {
    out = Array.from(raw).map(function (item) { return toJsonSafe(item, depth + 1, seen); });
  } else if (raw instanceof Map) {
    out = {};
    raw.forEach(function (v, k) { out[String(k)] = toJsonSafe(v, depth + 1, seen); });
  } else if (raw instanceof Error) {
    out = { error: raw.message };
  } else {
    out = {};
    Object.keys(raw).forEach(function (key) {
      out[key] = toJsonSafe(raw[key], depth + 1, seen);
    });
  }
  seen.delete(raw);
  return out;
}

function errorText(error) {
  if (error && typeof error === "object" && error.message) {
    var stack = typeof error.stack === "string" ? error.stack.split("\n").slice(0, 6).join("\n") : "";
    return stack && stack.indexOf(error.message) !== -1 ? stack : error.message + (stack ? "\n" + stack : "");
  }
  return String(error);
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function withTimeout(promise, ms) {
  var timer;
  var timeout = new Promise(function (_resolve, reject) {
    timer = setTimeout(function () {
      var error = new Error("job timed out after " + ms + " ms inside Figma (it may still be running)");
      error.bridgeCode = "TIMEOUT";
      reject(error);
    }, ms);
  });
  return Promise.race([promise, timeout]).then(
    function (value) { clearTimeout(timer); return value; },
    function (error) { clearTimeout(timer); throw error; },
  );
}

function compile(code) {
  var params = ["figma", "bridge", "console"];
  if (state.evalMode === "AsyncFunction") return new AsyncFunction(params[0], params[1], params[2], code + "\n");
  // eslint-disable-next-line no-eval
  return (0, eval)("(async function (" + params.join(", ") + ") {\n" + code + "\n})");
}

function makeConsole(logs) {
  function record() {
    var parts = [];
    for (var i = 0; i < arguments.length; i += 1) {
      var arg = arguments[i];
      parts.push(typeof arg === "string" ? arg : JSON.stringify(toJsonSafe(arg, 0, new Set())));
    }
    if (logs.length < 500) logs.push(parts.join(" "));
  }
  return { log: record, info: record, warn: record, error: record, debug: record };
}

function exportSettingsFor(node, opts) {
  var fmt = String((opts && opts.format) || "PNG").toUpperCase();
  if (fmt === "JPEG") fmt = "JPG";
  if (fmt === "SVG" || fmt === "PDF") return { format: fmt };
  var settings = { format: fmt === "JPG" ? "JPG" : "PNG" };
  if (opts && opts.width) {
    settings.constraint = { type: "WIDTH", value: Number(opts.width) };
  } else if (opts && opts.height) {
    settings.constraint = { type: "HEIGHT", value: Number(opts.height) };
  } else if (opts && opts.maxDim && typeof node.width === "number" && typeof node.height === "number") {
    var scale = Number(opts.scale || 2);
    var longer = Math.max(node.width, node.height);
    if (longer * scale > Number(opts.maxDim)) {
      settings.constraint = { type: node.width >= node.height ? "WIDTH" : "HEIGHT", value: Number(opts.maxDim) };
    } else {
      settings.constraint = { type: "SCALE", value: scale };
    }
  } else {
    settings.constraint = { type: "SCALE", value: Number((opts && opts.scale) || 1) };
  }
  return settings;
}

async function exportNodeBytes(node, opts) {
  if (!node || !("exportAsync" in node)) throw new Error("node " + (node ? node.id : "?") + " cannot be exported");
  await loadPageOf(node);
  return node.exportAsync(exportSettingsFor(node, opts));
}

async function exportNodeBase64(node, opts) {
  var bytes = await exportNodeBytes(node, opts);
  return toBase64(bytes);
}

// Bounded-concurrency parallel export (saturates Figma's native renderer cleanly).
async function runPng(job) {
  var rawIds = job.ids || [];
  var ids = [];
  for (var r = 0; r < rawIds.length; r += 1) {
    if (rawIds[r] === "selection") {
      var sel = readSelection(figma.currentPage) || [];
      if (!sel.length) return { ok: false, code: "JOB_ERROR", error: "no nodes are currently selected in Figma" };
      for (var s = 0; s < sel.length; s += 1) ids.push(sel[s].id);
    } else {
      ids.push(normalizeId(rawIds[r]));
    }
  }
  var scale = job.scale || 1;
  var format = String(job.format || "PNG").toUpperCase();
  if (format === "JPEG") format = "JPG";
  var useBinary = job.binary === true;
  var concurrency = Math.max(1, Math.min(8, Number(job.concurrency || 2)));

  // Resolve nodes and pre-load distinct pages in parallel.
  var nodes = await Promise.all(ids.map(function (id) { return figma.getNodeByIdAsync(id); }));
  var uniquePages = [];
  var seenPage = {};
  for (var p = 0; p < nodes.length; p += 1) {
    var pg = nodes[p] && pageOf(nodes[p]);
    if (pg && !seenPage[pg.id]) {
      seenPage[pg.id] = true;
      uniquePages.push(pg);
    }
  }
  await Promise.all(uniquePages.map(function (pg) { return typeof pg.loadAsync === "function" ? pg.loadAsync() : Promise.resolve(); }));

  var out = new Array(ids.length);
  var blobs = useBinary ? [] : null;
  var hasFailure = false;
  var nextIndex = 0;

  async function worker() {
    while (nextIndex < ids.length) {
      var idx = nextIndex;
      nextIndex += 1;
      var id = ids[idx];
      var node = nodes[idx];
      if (!node) {
        hasFailure = true;
        out[idx] = { id: id, error: "no node with this id" };
        continue;
      }
      try {
        var settings = exportSettingsFor(node, { format: format, scale: scale, width: job.width, height: job.height, maxDim: job.maxDim });
        var bytes = await node.exportAsync(settings);
        if (useBinary) {
          var blobIndex = blobs.length;
          blobs.push(bytes);
          out[idx] = { id: node.id, name: node.name, width: node.width, height: node.height, scale: scale, format: format, byteLength: bytes.length, blobIndex: blobIndex };
        } else {
          out[idx] = { id: node.id, name: node.name, width: node.width, height: node.height, scale: scale, format: format, base64: toBase64(bytes) };
        }
      } catch (error) {
        hasFailure = true;
        out[idx] = { id: id, error: errorText(error) };
      }
    }
  }

  var workers = [];
  var count = Math.min(concurrency, ids.length);
  for (var w = 0; w < count; w += 1) workers.push(worker());
  await Promise.all(workers);

  var failedSummary = hasFailure
    ? out.filter(function (x) { return x && x.error; }).slice(0, 5).map(function (x) { return x.id + " (" + String(x.error).split("\n")[0] + ")"; }).join("; ")
    : "";
  var outcome = hasFailure
    ? { ok: false, code: "JOB_ERROR", error: "export failed: " + failedSummary, result: out }
    : { ok: true, result: out };
  if (useBinary) outcome._blobs = blobs;
  return outcome;
}

async function runAudit(job, ctx) {
  if (job.page) await useJobPage(ctx, job.page);
  var target = job.ids && job.ids.length ? job.ids[0] : (job.target === "selection" ? (readSelection(figma.currentPage) || [])[0] : ctx.page);
  if (!target) return { ok: false, code: "JOB_ERROR", error: "no target node or selection to audit" };
  return { ok: true, result: await auditTarget(ctx, target, { includeHidden: Boolean(job.includeHidden), sampleLimit: job.sampleLimit }) };
}

async function runInspect(job, ctx) {
  if (job.page) await useJobPage(ctx, job.page);
  var opts = { depth: job.depth !== undefined ? job.depth : 4, compact: job.compact !== false, includeVars: job.includeVars !== false, maxNodes: job.maxNodes || 400 };
  var target = job.target || (job.ids && job.ids.length ? "ids" : "file");
  if (target === "file") {
    return {
      ok: true,
      result: {
        file: state.fileId,
        fileKey: state.fileKey,
        name: state.rootName,
        currentPage: { id: figma.currentPage.id, name: figma.currentPage.name },
        pages: figma.root.children.map(function (p) {
          return {
            id: p.id,
            name: p.name,
            childCount: p.children ? p.children.length : 0,
            topFrames: (p.children || []).slice(0, 30).map(function (n) {
              return { id: n.id, type: n.type, name: n.name, w: Math.round(n.width || 0), h: Math.round(n.height || 0) };
            }),
          };
        }),
      },
    };
  }
  if (target === "selection") {
    var sel = readSelection(figma.currentPage) || [];
    var inspected = [];
    for (var i = 0; i < sel.length; i += 1) inspected.push(await inspectTarget(sel[i], opts));
    return { ok: true, result: { page: { id: figma.currentPage.id, name: figma.currentPage.name }, count: sel.length, nodes: inspected } };
  }
  if (target === "page") {
    return { ok: true, result: await inspectTarget(ctx.page, opts) };
  }
  var ids = job.ids || [];
  var results = [];
  for (var j = 0; j < ids.length; j += 1) results.push(await inspectTarget(ids[j], opts));
  return { ok: true, result: results.length === 1 ? results[0] : results };
}

async function runTokens(job) {
  return { ok: true, result: await dumpTokens({ search: job.search, includeStyles: job.includeStyles, refresh: job.refresh }) };
}

async function runComponents(job) {
  var idx = await getComponentIndex(Boolean(job.refresh));
  var q = job.search ? String(job.search).toLowerCase() : "";
  var list = idx.items.filter(function (c) {
    if (q && c.name.toLowerCase().indexOf(q) === -1 && c.pageName.toLowerCase().indexOf(q) === -1) return false;
    if (job.page && c.pageName.toLowerCase().indexOf(String(job.page).toLowerCase()) === -1 && c.pageId !== job.page) return false;
    return true;
  });
  return { ok: true, result: { count: list.length, components: list } };
}

async function runFind(job, ctx) {
  if (job.page) await useJobPage(ctx, job.page);
  var matches = await findNodesAsync(ctx, { name: job.query, type: job.filterType || job.nodeType, text: job.text, limit: job.limit || 100, allPages: Boolean(job.allPages), visibleOnly: Boolean(job.visibleOnly) });
  return { ok: true, result: { count: matches.length, nodes: matches } };
}

function refusalFor(code) {
  if (typeof code !== "string") return "job has no code";
  for (var i = 0; i < FORBIDDEN_CODE.length; i += 1) {
    if (FORBIDDEN_CODE[i].pattern.test(code)) return FORBIDDEN_CODE[i].why;
  }
  // Reads of protected IDs are safe because the Node Proxy blocks all mutations pre-write;
  // still refuse scripts that combine a protected ID with a proxy-escape reference.
  if (PROTECTED_ID_PATTERN && PROTECTED_ID_PATTERN.test(code) && REACHES_REAL_API.test(code)) {
    return "the job names protected " + protectedListText() + " alongside a direct global reference; use the guarded figma/bridge APIs instead";
  }
  return null;
}

async function runCode(job, logs, ctx) {
  var refusal = refusalFor(job.code);
  if (refusal) return { ok: false, code: "GUARD", error: "figma bridge guard: " + refusal };
  if (job.page) await useJobPage(ctx, job.page);
  var fn;
  try {
    fn = compile(job.code);
  } catch (error) {
    return { ok: false, code: "JOB_ERROR", error: "could not compile the job: " + errorText(error) };
  }
  var running = fn(makeJobFigma(ctx), makeBridgeHelpers(job, ctx), makeConsole(logs));
  try {
    var value = await withTimeout(running, job.timeoutMs || 120000);
    return { ok: true, result: toJsonSafe(value, 0, new Set()) };
  } catch (error) {
    if (error && error.bridgeCode === "TIMEOUT") {
      zombie = running.then(function () {}, function () {});
      zombie.then(function () { zombie = null; });
    }
    return { ok: false, code: (error && error.bridgeCode) || "JOB_ERROR", error: errorText(error) };
  }
}

async function runBatch(job, logs, ctx) {
  var steps = Array.isArray(job.steps) ? job.steps : [];
  if (job.page) await useJobPage(ctx, job.page);
  var results = [];
  for (var i = 0; i < steps.length; i += 1) {
    var step = steps[i];
    var stepJob = Object.assign({}, step, { id: job.id + ":" + i, timeoutMs: step.timeoutMs || job.timeoutMs });
    var res;
    if (step.kind === "png") res = await runPng(stepJob);
    else if (step.kind === "inspect") res = await runInspect(stepJob, ctx);
    else if (step.kind === "audit") res = await runAudit(stepJob, ctx);
    else if (step.kind === "tokens") res = await runTokens(stepJob);
    else if (step.kind === "components") res = await runComponents(stepJob);
    else if (step.kind === "find") res = await runFind(stepJob, ctx);
    else res = await runCode(stepJob, logs, ctx);
    results.push({ step: i, label: step.label, ok: res.ok, code: res.code, result: res.result, error: res.error });
    if (!res.ok && !job.continueOnError) {
      return { ok: false, code: res.code || "JOB_ERROR", error: "batch step " + i + " failed: " + res.error, result: results };
    }
  }
  return { ok: true, result: results };
}

async function runSelftest(ctx) {
  var jobFigma = makeJobFigma(ctx);
  var report = { guard: state.guard, background: state.background, fileConfig: fileConfig, checks: [] };
  for (var i = 0; i < PROTECTED_IDS.length; i += 1) {
    var node = await jobFigma.getNodeByIdAsync(PROTECTED_IDS[i]);
    if (!node) {
      report.checks.push({ id: PROTECTED_IDS[i], result: "missing" });
      continue;
    }
    var check = { id: node.id, type: node.type, name: node.name };
    try {
      node.name = node.name;
      check.setter = "NOT GUARDED";
    } catch (error) {
      check.setter = error.bridgeCode === "GUARD" ? "guarded" : "threw: " + error.message;
    }
    try {
      node.remove();
      check.remove = "NOT GUARDED";
    } catch (error) {
      check.remove = error.bridgeCode === "GUARD" ? "guarded" : "threw: " + error.message;
    }
    report.checks.push(check);
  }
  report.ok = report.checks.every(function (c) { return c.result === "missing" || (c.setter === "guarded" && c.remove === "guarded"); });
  return { ok: report.ok, code: report.ok ? undefined : "GUARD", error: report.ok ? undefined : "guard selftest failed", result: report };
}

async function runJob(job) {
  var started = Date.now();
  var logs = [];
  await ready;
  if (zombie) await Promise.race([zombie, sleep(TIMEOUT_GRACE_FOR_ZOMBIE_MS)]);
  if (Array.isArray(job.fixedIds)) FIXED_IDS = job.fixedIds.slice();
  if (Array.isArray(job.guardIds)) await useProtectedIds(job.guardIds);
  if (typeof job.keepsExisting === "boolean") fileConfig.keepsExisting = job.keepsExisting;
  if (typeof job.autoPause === "boolean") fileConfig.autoPause = job.autoPause;

  var outcome;
  if (job.file && job.file !== state.fileId && job.file !== state.fileKey) {
    outcome = { ok: false, code: "WRONG_FILE", error: "figma bridge guard: the job is for file " + job.file + ", this plugin is in " + state.fileId };
  } else {
    var ctx = makeJobContext(job);
    var isReadKind = job.kind === "png" || job.kind === "inspect" || job.kind === "audit" || job.kind === "tokens" || job.kind === "components" || job.kind === "find" || job.kind === "selftest";
    if (isReadKind) ctx.readOnly = true;

    // Anti-freeze: if the person is actively clicking/editing in Figma, let write jobs wait
    // briefly until a natural pause (~1.5s), and give read jobs one 16ms frame breath to paint.
    if (lastUserActivityAt) {
      var sinceEdit = Date.now() - lastUserActivityAt;
      if (!ctx.readOnly && fileConfig.autoPause && sinceEdit < AUTO_PAUSE_QUIET_MS) {
        waitingForUser = true;
        postState();
        var waitStarted = Date.now();
        try {
          while (fileConfig.autoPause && (Date.now() - lastUserActivityAt) < AUTO_PAUSE_QUIET_MS && (Date.now() - waitStarted) < AUTO_PAUSE_MAX_WAIT_MS) {
            var remaining = AUTO_PAUSE_QUIET_MS - (Date.now() - lastUserActivityAt);
            await sleep(Math.max(50, Math.min(250, remaining)));
          }
        } finally {
          waitingForUser = false;
          postState();
        }
      } else if (sinceEdit < PAINT_BREATH_WINDOW_MS) {
        await sleep(16);
      }
    }

    var before = isReadKind ? null : snapshotView();
    currentJob = ctx;
    try {
      if (job.kind === "png") outcome = await runPng(job);
      else if (job.kind === "inspect") outcome = await runInspect(job, ctx);
      else if (job.kind === "audit") outcome = await runAudit(job, ctx);
      else if (job.kind === "tokens") outcome = await runTokens(job);
      else if (job.kind === "components") outcome = await runComponents(job);
      else if (job.kind === "find") outcome = await runFind(job, ctx);
      else if (job.kind === "batch") outcome = await runBatch(job, logs, ctx);
      else if (job.kind === "selftest") outcome = await runSelftest(ctx);
      else outcome = await runCode(job, logs, ctx);
    } catch (error) {
      outcome = { ok: false, code: (error && error.bridgeCode) || "JOB_ERROR", error: errorText(error) };
    }

    // Zero sleep on read-only jobs; minimal settle only when mutations occurred and a guard is active.
    var needsPostCheck = (ctx.didMutate || REACHES_REAL_API.test(ctx.code)) && (PROTECTED_IDS.length > 0 || fileConfig.keepsExisting);
    if (needsPostCheck) await sleep(15);

    var violations = ctx.violations;
    var warnings = ctx.warnings;
    currentJob = null;

    var texts = [];
    if (warnings.length) {
      texts.push(warnings.length + " protected node(s) changed indirectly (likely a component edit rippling into its instances): " + warnings.map(function (w) { return w.id; }).slice(0, 10).join(", "));
    }
    if (before && (ctx.didMutate || ctx.wroteRealViewport || Object.keys(ctx.realPageSwitches).length > 0 || REACHES_REAL_API.test(ctx.code))) {
      try {
        var restored = await restoreView(ctx, before);
        if (restored.length) {
          state.background.restored += 1;
          texts.push("the job moved the view (" + restored.join(", ") + "); it was put back");
        }
      } catch (error) {
        texts.push("could not put the view back: " + (error && error.message ? error.message : String(error)));
      }
    }
    if (notesText(ctx)) texts.push(notesText(ctx));
    if (texts.length) outcome.warning = texts.join("; ");

    var undone = null;
    if (violations.length && ctx.undoCommitted && typeof figma.triggerUndo === "function") {
      try {
        figma.triggerUndo();
        await sleep(25);
        undone = await violationsUndone(violations);
      } catch (error) {
        undone = false;
      }
    }
    ctx.undone = undone;

    if (ctx.didMutate && typeof figma.commitUndo === "function") figma.commitUndo();

    if (violations.length) {
      var ids = violations.map(function (v) { return v.id; }).slice(0, 20).join(", ");
      outcome = {
        ok: false,
        code: "GUARD_VIOLATION",
        error: "figma bridge guard: the job CHANGED protected nodes (" + ids + ")" + (violations.some(function (v) { return v.why; }) ? " or removed nodes that existed before it" : "") + (ctx.undone ? ". The bridge undid the whole job; nothing it did remains." : ". Undo in Figma (Cmd+Z) and review the job."),
        undone: ctx.undone,
        result: outcome.result,
        violations: violations.slice(0, 200),
      };
      figma.notify(ctx.undone ? "figma bridge: a job changed protected nodes " + ids + "; it was undone." : "figma bridge: a job changed protected nodes " + ids + ". Undo with Cmd+Z.", { error: true, timeout: 15000 });
    }

    if (ctx.didMutate) {
      if (/variables|Style/i.test(ctx.code)) {
        tokenCache = null;
        setTimeout(function () { void getTokenIndex(false).catch(function () {}); }, 40);
      }
      var recent = ctx.createdTop.length ? ctx.createdTop.slice(0, 12) : Array.from(ctx.touched).slice(0, 12);
      if (recent.length) state.lastTouched = recent;
    }
  }

  var ms = Date.now() - started;
  state.jobsDone += 1;
  state.totalMs += ms;
  if (!outcome.ok && outcome.error) state.lastError = String(outcome.error).split("\n")[0];

  var touchedIds = (ctx && ctx.didMutate) ? (ctx.createdTop.length ? ctx.createdTop.slice(0, 8) : Array.from(ctx.touched).slice(0, 8)) : [];
  postToUi({
    type: "activity",
    entry: {
      id: job.id,
      kind: job.kind || "code",
      label: job.label || job.kind || "code",
      ok: outcome.ok,
      ms: ms,
      error: outcome.ok ? "" : String(outcome.error || "").split("\n")[0],
      touched: touchedIds,
      at: Date.now(),
    },
  });

  var response = {
    type: "result",
    id: job.id,
    ok: outcome.ok,
    result: outcome.result === undefined ? null : outcome.result,
    error: outcome.error,
    code: outcome.code,
    violations: outcome.violations,
    undone: outcome.undone,
    warning: outcome.warning,
    logs: logs,
    ms: ms,
  };
  if (outcome._blobs) response._blobs = outcome._blobs;
  return response;
}

// ---- Startup ----

async function init() {
  try {
    state.fileKey = figma.fileKey || null;
  } catch (e) {
    state.fileKey = null;
  }
  state.rootName = figma.root.name;
  state.fileId = state.fileKey || ("name:" + slugName(state.rootName));
  FIXED_IDS = [];
  fileConfig.keepsExisting = false;
  state.allowed = true;

  try {
    new AsyncFunction("return 1");
  } catch (e) {
    state.evalMode = "eval";
  }

  state.reason = "loading pages";
  postState();
  // Official Figma optimization: skip traversing hidden children inside component instances (5-10x faster).
  try { figma.skipInvisibleInstanceChildren = true; } catch (e) {}
  await figma.loadAllPagesAsync();
  await useProtectedIds([]);

  // Quick single-node prototype probe (Node Proxy covers all node types even when prototypes are sealed).
  patchProtoChain(figma.root);
  if (figma.root.children[0]) {
    patchProtoChain(figma.root.children[0]);
    patchSelection(figma.root.children[0]);
    if (figma.root.children[0].children && figma.root.children[0].children[0]) {
      patchProtoChain(figma.root.children[0].children[0]);
    }
  }
  watchRealView();
  figma.on("documentchange", onDocumentChange);
  state.guard.documentChange = true;
  if (typeof figma.on === "function") {
    try {
      figma.on("selectionchange", function () { lastUserActivityAt = Date.now(); scheduleStatePost(250); });
      figma.on("currentpagechange", function () { lastUserActivityAt = Date.now(); scheduleStatePost(250); });
    } catch (e) {}
  }

  var page = figma.currentPage;
  state.ext = {
    createAutoLayout: typeof figma.createAutoLayout === "function",
    query: typeof page.query === "function",
    set: typeof page.set === "function",
    screenshot: typeof page.screenshot === "function",
  };
  state.reason = "ready";
  // Pre-warm variable & collection cache in background so setMode/tokens/rebind are instant on job #1.
  setTimeout(function () { void getTokenIndex(false).catch(function () {}); }, 25);
}

var ready = init().catch(function (error) {
  state.allowed = false;
  state.reason = "init failed: " + (error && error.message ? error.message : String(error));
});

// ---- Message loop (serialized jobs + instant UI interactions) ----

var chain = Promise.resolve();
figma.ui.onmessage = function (message) {
  if (!message || typeof message !== "object") return;

  if (message.type === "job") {
    chain = chain
      .then(function () { return runJob(message); })
      .then(function (result) {
        postToUi(result);
        postState();
      }, function (error) {
        postToUi({ type: "result", id: message.id, ok: false, code: "JOB_ERROR", error: errorText(error), ms: 0, logs: [] });
      });
    return;
  }

  if (message.type === "config") {
    void ready.then(async function () {
      if (Array.isArray(message.fixedIds)) FIXED_IDS = message.fixedIds.slice();
      if (typeof message.keepsExisting === "boolean") fileConfig.keepsExisting = message.keepsExisting;
      if (typeof message.readOnly === "boolean") fileConfig.readOnly = message.readOnly;
      if (typeof message.paused === "boolean") fileConfig.paused = message.paused;
      if (typeof message.autoPause === "boolean") fileConfig.autoPause = message.autoPause;
      if (Array.isArray(message.guardIds)) await useProtectedIds(message.guardIds);
      postState();
    });
    return;
  }

  if (message.type === "ui-ready") {
    void ready.then(postState);
    postState();
    return;
  }

  if (message.type === "ui-resize") {
    if (typeof figma.ui.resize === "function") {
      figma.ui.resize(Math.max(220, Number(message.width) || 268), Math.max(52, Number(message.height) || 64));
    }
    return;
  }

  if (message.type === "ui-focus") {
    void ready.then(async function () {
      var ids = Array.isArray(message.ids) ? message.ids : [];
      var nodes = [];
      for (var i = 0; i < ids.length; i += 1) {
        var n = await figma.getNodeByIdAsync(normalizeId(ids[i]));
        if (n && !n.removed) nodes.push(n);
      }
      if (!nodes.length) {
        figma.notify("figma bridge: node no longer exists");
        return;
      }
      var targetPage = nodes[0].type === "PAGE" ? nodes[0] : pageOf(nodes[0]);
      if (targetPage && targetPage !== figma.currentPage) await figma.setCurrentPageAsync(targetPage);
      if (nodes[0].type !== "PAGE") {
        writeSelection(targetPage, nodes);
        figma.viewport.scrollAndZoomIntoView(nodes);
      }
    });
    return;
  }

  if (message.type === "ui-get-selection") {
    var p = figma.currentPage;
    var sel = readSelection(p) || [];
    postToUi({
      type: "selection-info",
      requestId: message.requestId,
      page: p ? { id: p.id, name: p.name } : null,
      nodes: sel.map(function (n) { return { id: n.id, name: n.name, type: n.type }; }),
    });
    return;
  }

  if (message.type === "ui-resolve-ids") {
    void ready.then(async function () {
      var ids = Array.isArray(message.ids) ? message.ids : [];
      var items = [];
      for (var i = 0; i < ids.length; i += 1) {
        var n = await figma.getNodeByIdAsync(ids[i]);
        items.push(n ? { id: ids[i], name: n.name, type: n.type, fixed: FIXED_IDS.indexOf(ids[i]) !== -1 } : { id: ids[i], missing: true, fixed: FIXED_IDS.indexOf(ids[i]) !== -1 });
      }
      postToUi({ type: "resolved-ids", items: items });
    });
    return;
  }

  if (message.type === "ui-set-flag") {
    if (message.key === "readOnly") fileConfig.readOnly = Boolean(message.value);
    if (message.key === "keepsExisting") fileConfig.keepsExisting = Boolean(message.value);
    if (message.key === "paused") fileConfig.paused = Boolean(message.value);
    if (message.key === "autoPause") fileConfig.autoPause = Boolean(message.value);
    postState();
  }
};

void ready.then(postState);
