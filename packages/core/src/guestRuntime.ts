/**
 * Minimal hardened React runtime that executes INSIDE QuickJS.
 *
 * Security & correctness invariants:
 * - Captures primordials before any agent code runs (Reflect.apply, Map, Object.*, JSON.*).
 * - Entry points are guarded by host-only `__enter` so untrusted code can never self-invoke
 *   `__dispatch`, `__load`, `__tick`, etc.
 * - Strict origin check: ONLY real user event handlers (`origin === "event"`) may call
 *   `host.chat.draft`, `host.chat.send`, `host.openLink`, or write `useSharedState`.
 * - Path-keyed hook storage survives streaming incremental reloads without resetting user state.
 * - Emits a plain JSON tree `{ id, kind, tag, props, events?, children }` for host sanitization.
 *
 * String.raw preserves regex backslashes; never use backticks or "${" inside the template.
 */
export const GUEST_RUNTIME_SOURCE: string = String.raw`
(function (G) {
  "use strict";
  var rApply = Reflect.apply;
  var defineProp = Object.defineProperty, freeze = Object.freeze, objectIs = Object.is;
  var hasOwnFn = Object.prototype.hasOwnProperty;
  function hasOwn(o, k) { return rApply(hasOwnFn, o, [k]); }
  var jsonParse = JSON.parse, jsonStringify = JSON.stringify;
  var isArray = Array.isArray, StringC = String, NumberC = Number, ErrorC = Error, FunctionC = Function, ProxyC = Proxy, MapC = Map;
  var mGet = MapC.prototype.get, mSet = MapC.prototype.set, mDelete = MapC.prototype.delete, mForEach = MapC.prototype.forEach;
  var mSize = Object.getOwnPropertyDescriptor(MapC.prototype, "size").get;
  function mapGet(m, k) { return rApply(mGet, m, [k]); }
  function mapSet(m, k, v) { rApply(mSet, m, [k, v]); }
  function mapDelete(m, k) { rApply(mDelete, m, [k]); }
  function mapForEach(m, fn) { rApply(mForEach, m, [fn]); }
  function mapSize(m) { return rApply(mSize, m, []); }
  function mapFirstKey(m) {
    var first, found = false;
    mapForEach(m, function (v, k) { if (!found) { found = true; first = k; } });
    return first;
  }
  var sSlice = StringC.prototype.slice;
  function strSlice(s, a, b) { return rApply(sSlice, s, [a, b]); }
  var getProto = Object.getPrototypeOf, arrayProto = Array.prototype, objectProto = Object.prototype, ownKeys = Object.keys;

  var FRAGMENT = freeze({ $frag: true });

  // Pull host bindings off globalThis immediately so agent code cannot reach them directly.
  var hostLog = G.__log; delete G.__log;
  var hostNow = G.__now; delete G.__now;
  var hostEnter = G.__enter; delete G.__enter;
  var hostDenied = G.__denied; delete G.__denied;
  var hostChatDraft = G.__chatDraft; delete G.__chatDraft;
  var hostChatSend = G.__chatSend; delete G.__chatSend;
  var hostOpenLink = G.__openLink; delete G.__openLink;
  var hostSharedWrite = G.__sharedWrite; delete G.__sharedWrite;

  if (typeof hostLog !== "function" || typeof hostNow !== "function" || typeof hostEnter !== "function") {
    throw new ErrorC("sprout guest runtime: __log, __now, and __enter are required");
  }

  var origin = "none";
  function denied(what, detail) {
    if (typeof hostDenied === "function") hostDenied(what, origin, strSlice(StringC(detail || ""), 0, 200));
    else hostLog("warn", what + " blocked from " + origin + ": only user event handlers may perform this action");
  }

  function entry(name, fn) {
    var guarded = function (a, b, c, d, e, f) {
      if (hostEnter(name) !== 1) throw new ErrorC(name + " is host-only");
      origin = "none";
      try { return fn(a, b, c, d, e, f); } finally { origin = "none"; }
    };
    defineProp(G, name, { value: guarded, writable: false, configurable: false, enumerable: false });
  }

  var instances = new MapC();
  var handlers = [];
  var building = [];
  var jsxNames = {};
  var root = null;
  var goodRoot = null;
  var cur = null;
  var hookIdx = 0;
  var dirty = false;
  var gen = 0;
  var pendingEffects = [];
  var nodeCount = 0;
  var codeVersion = 0;
  var frameSeq = 0;
  var notes = [];
  var MAX_NOTES = 16;
  var MAX_NODES = 12000;
  var MAX_DEPTH = 96;
  var SHARED_MAX = 65536;
  var CHAT_TEXT_MAX = 4000;
  var CHAT_PAYLOAD_MAX = 16384;

  function note(code, message, nodeId) {
    if (notes.length >= MAX_NOTES) return;
    var d = { code: code, message: strSlice(StringC(message), 0, 300) };
    if (nodeId !== undefined) d.nodeId = nodeId;
    notes.push(d);
  }

  // ---- stream compiler cell memoization ------------------------------------
  var cellEpoch = 1;
  var cellFns = {};
  var MAX_COMPARED = 64;
  function agentRan() { cellEpoch++; }
  function sameDep(a, b, depth) {
    if (objectIs(a, b)) return true;
    var t = typeof a, i;
    if (t !== typeof b || a === null || b === null || depth > 2) return false;
    if (t === "function") {
      if (a.$i === undefined || a.$i !== b.$i) return false;
      var x = a.$d, y = b.$d;
      if (x.length !== y.length) return false;
      for (i = 0; i < x.length; i++) if (!sameDep(x[i], y[i], depth + 1)) return false;
      return true;
    }
    if (t !== "object") return false;
    var proto = getProto(a);
    if (proto !== getProto(b)) return false;
    if (proto === arrayProto) {
      if (a.length !== b.length || a.length > MAX_COMPARED) return false;
      for (i = 0; i < a.length; i++) if (!objectIs(a[i], b[i]) && !(typeof a[i] === "function" && sameDep(a[i], b[i], depth + 1))) return false;
      return true;
    }
    if (proto !== objectProto || a.$el === true) return false;
    var keys = ownKeys(a);
    if (keys.length > MAX_COMPARED || keys.length !== ownKeys(b).length) return false;
    for (i = 0; i < keys.length; i++) {
      var k = keys[i], u = a[k], v = b[k];
      if (!objectIs(u, v) && !(typeof u === "function" && sameDep(u, v, depth + 1))) return false;
      if (v === undefined && !(k in b)) return false;
    }
    return true;
  }
  function newCell() { return { g: gen, n: 0, d: null, v: undefined, e: 0 }; }
  function cell(id, deps, thunk) {
    var inst = cur;
    if (inst === null) return thunk ? thunk() : rApply(cellFns[id], undefined, deps);
    var cells = inst.cells;
    if (cells === undefined) cells = inst.cells = {};
    var c = cells[id];
    if (c === undefined) c = cells[id] = newCell();
    else if (c.g === gen) {
      var k = id + "#" + (++c.n), o = cells[k];
      if (o === undefined) o = cells[k] = newCell();
      c = o;
    } else { c.g = gen; c.n = 0; }
    if (c.e === cellEpoch) {
      var d = c.d, n = deps.length, i = 0;
      if (d.length === n) {
        for (; i < n; i++) if (!sameDep(d[i], deps[i], 0)) break;
        if (i === n) return c.v;
      }
    }
    var fn = cellFns[id];
    if (!thunk && typeof fn !== "function") throw new ErrorC("Unknown cell " + id);
    var v = thunk ? thunk() : rApply(fn, undefined, deps);
    c.d = deps; c.v = v; c.e = cellEpoch;
    return v;
  }
  function tagFunction(id, deps, fn, name) {
    if (typeof fn !== "function") return fn;
    fn.$i = id; fn.$d = deps;
    if (name && fn.name === "") { try { defineProp(fn, "name", { value: name, configurable: true }); } catch (e) {} }
    return fn;
  }

  function h(type, props) {
    var children = [];
    for (var i = 2; i < arguments.length; i++) children.push(arguments[i]);
    var p = props || {};
    if (children.length === 0 && p.children !== undefined) children = [p.children];
    return { $el: true, type: type, props: p, key: p.key != null ? StringC(p.key) : null, children: children };
  }

  // ---- hooks ---------------------------------------------------------------
  function slot(kind, make) {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    var i = hookIdx++;
    var s = cur.hooks[i];
    if (!s || s.kind !== kind) { s = make(); s.kind = kind; cur.hooks[i] = s; }
    return s;
  }
  function depsChanged(a, b) {
    if (!a || !b || a.length !== b.length) return true;
    for (var i = 0; i < a.length; i++) if (!objectIs(a[i], b[i])) return true;
    return false;
  }
  function signature(v) {
    if (typeof v === "function") return "fn:" + v.toString();
    try { return jsonStringify(v); } catch (e) { return "?"; }
  }
  function useReducer(reducer, initArg, init) {
    var s = slot("state", function () {
      var st = { v: init ? init(initArg) : initArg, reducer: reducer, sig: signature(initArg), ver: codeVersion, touched: false };
      st.set = function (action) {
        var next = st.reducer(st.v, action);
        st.touched = true;
        if (!objectIs(next, st.v)) { st.v = next; dirty = true; }
      };
      return st;
    });
    if (s.ver !== codeVersion) {
      s.ver = codeVersion;
      var sig = signature(initArg);
      if (sig !== s.sig) { s.sig = sig; if (!s.touched) s.v = init ? init(initArg) : initArg; }
    }
    s.reducer = reducer;
    return [s.v, s.set];
  }
  function stateReducer(prev, action) { return typeof action === "function" ? action(prev) : action; }
  function useState(init) {
    return useReducer(stateReducer, init, function (v) { return typeof v === "function" ? v() : v; });
  }

  var shared = {};
  function hasShared(key) { return hasOwn(shared, key); }
  function useSharedState(key, init) {
    if (typeof key !== "string" || key === "") throw new ErrorC("useSharedState(key, initial): key must be a non-empty string");
    var s = slot("shared", function () {
      var st = { key: key, initV: undefined, ver: -1 };
      st.set = function (action) {
        var k = st.key;
        if (origin !== "event") { denied("sharedState", k); return; }
        var prev = hasShared(k) ? shared[k] : st.initV;
        var next = typeof action === "function" ? action(prev) : action;
        var json = jsonStringify(next === undefined ? null : next);
        if (typeof json !== "string") throw new ErrorC("useSharedState(\"" + k + "\"): value must be JSON-serializable");
        var had = hasShared(k), old = shared[k];
        shared[k] = jsonParse(json);
        var whole = jsonStringify(shared);
        if (whole.length > SHARED_MAX) {
          if (had) shared[k] = old; else delete shared[k];
          throw new ErrorC("useSharedState: total state exceeds " + SHARED_MAX + " characters");
        }
        dirty = true;
        if (typeof hostSharedWrite === "function") hostSharedWrite(whole);
      };
      return st;
    });
    s.key = key;
    if (s.ver !== codeVersion) {
      s.ver = codeVersion;
      s.initV = typeof init === "function" ? init() : init;
    }
    return [hasShared(key) ? shared[key] : s.initV, s.set];
  }

  var chatContext = null;
  function useChatContext() {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    return chatContext;
  }

  var motionReduced = false;
  function useReducedMotion() {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    return motionReduced;
  }

  function useMemo(fn, deps) {
    var s = slot("memo", function () { return { deps: null, v: undefined, ver: -1 }; });
    if (s.ver !== codeVersion || depsChanged(s.deps, deps)) { s.v = fn(); s.deps = deps || null; s.ver = codeVersion; }
    return s.v;
  }
  function useCallback(fn, deps) { return useMemo(function () { return fn; }, deps); }
  function useRef(init) {
    var s = slot("ref", function () { return { ref: { current: init }, init: init, sig: signature(init), ver: codeVersion }; });
    if (s.ver !== codeVersion) {
      s.ver = codeVersion;
      var sig = signature(init);
      if (sig !== s.sig) { s.sig = sig; if (objectIs(s.ref.current, s.init)) s.ref.current = init; s.init = init; }
    }
    return s.ref;
  }
  function useEffect(fn, deps) {
    var s = slot("effect", function () { return { deps: null, cleanup: null, fn: null, ran: false }; });
    if (!s.ran || depsChanged(s.deps, deps)) { s.fn = fn; s.deps = deps || null; pendingEffects.push(s); }
  }
  function runCleanup(s) {
    var c = s.cleanup; s.cleanup = null;
    if (typeof c === "function") {
      agentRan();
      var before = origin; origin = "effect";
      try { c(); } finally { origin = before; }
    }
  }
  function flushEffects() {
    var list = pendingEffects; pendingEffects = [];
    if (list.length) agentRan();
    var before = origin; origin = "effect";
    try {
      for (var i = 0; i < list.length; i++) {
        var s = list[i];
        runCleanup(s);
        s.ran = true;
        s.cleanup = s.fn();
      }
    } finally { origin = before; }
  }
  function unmount(inst) {
    for (var i = 0; i < inst.hooks.length; i++) if (inst.hooks[i].kind === "effect") runCleanup(inst.hooks[i]);
  }
  function sweep() {
    mapForEach(instances, function (inst, path) {
      if (inst.gen !== gen) { unmount(inst); mapDelete(instances, path); }
    });
  }

  // ---- render -> plain JSON VNode tree -------------------------------------
  function eventName(k) {
    var c = k.charCodeAt(2);
    return k.charCodeAt(0) === 111 && k.charCodeAt(1) === 110 && c >= 65 && c <= 90 ? k.charAt(2).toLowerCase() + k.slice(3) : null;
  }
  function serializeProps(props, tag, id) {
    var p = {}, ev = null;
    for (var k in props) {
      if (k === "key" || k === "children") continue;
      var v = props[k], t = typeof v;
      if (t === "function") {
        var name = eventName(k);
        if (name === null) { note("PROP_DROPPED", "<" + tag + ">: function prop \"" + k + "\" is not an event handler", id); continue; }
        building.push(v);
        if (ev === null) ev = {};
        ev[name] = building.length - 1;
      } else if (v && v.$evt === true) {
        p[k] = StringC(v);
      } else if (t === "string" || t === "number" || t === "boolean") {
        p[k] = v;
      } else if (v && t === "object" && !v.$el) {
        try { p[k] = jsonParse(jsonStringify(v)); } catch (e) {}
      }
    }
    return { p: p, e: ev };
  }
  function escapeKey(key) { return key.indexOf("~") < 0 && key.indexOf("/") < 0 ? key : key.replace(/~/g, "~0").replace(/\//g, "~1"); }
  function emit(node, path, out, depth) {
    if (node == null || typeof node === "boolean") return;
    if (typeof node === "string") { out.push(node); return; }
    if (typeof node === "number") { out.push(StringC(node)); return; }
    if (depth > MAX_DEPTH) throw new ErrorC("UI tree is too deep");
    if (isArray(node)) {
      var used = {};
      for (var i = 0; i < node.length; i++) {
        var child = node[i];
        var s = child && child.$el && child.key != null ? "k:" + escapeKey(child.key) : "n:" + i;
        if (used[s] === true) { note("DUPLICATE_KEY", "Duplicate sibling key \"" + strSlice(StringC(child && child.key), 0, 60) + "\""); s = "n:" + i; }
        used[s] = true;
        emit(child, path + "/" + s, out, depth);
      }
      return;
    }
    if (node.$evt === true) { out.push(StringC(node)); return; }
    if (!node.$el) throw new ErrorC("Objects are not valid as a UI child");
    if (++nodeCount > MAX_NODES) throw new ErrorC("UI tree is too large");
    var type = node.type;
    if (type === FRAGMENT) { emit(node.children, path, out, depth + 1); return; }
    if (typeof type === "function") {
      var name = type.name || "Anonymous";
      var inst = mapGet(instances, path);
      if (!inst || inst.name !== name) {
        if (inst) unmount(inst);
        inst = { name: name, hooks: [], gen: gen };
        mapSet(instances, path, inst);
      }
      inst.gen = gen;
      var props = {};
      for (var k in node.props) if (k !== "key") props[k] = node.props[k];
      if (node.children.length) props.children = node.children.length === 1 ? node.children[0] : node.children;
      var prevCur = cur, prevIdx = hookIdx, res;
      cur = inst; hookIdx = 0;
      try { res = type(props); } finally { cur = prevCur; hookIdx = prevIdx; }
      emit(res, path + "/r", out, depth + 1);
      return;
    }
    var isComponent = typeof type !== "string";
    var tag = isComponent ? (type && typeof type.$host === "string" ? type.$host : "?") : type;
    var c = [];
    emit(node.children, path, c, depth + 1);
    var ser = serializeProps(node.props, tag, path);
    var el = { id: path, kind: isComponent ? "component" : "html", tag: tag, props: ser.p, children: c };
    if (ser.e !== null) el.events = ser.e;
    out.push(el);
  }

  function renderTree() {
    if (!root) throw new ErrorC("Nothing loaded");
    var out, loops = 0;
    try {
      do {
        if (loops > 0) agentRan();
        dirty = false; cur = null; hookIdx = 0; gen++; building = []; pendingEffects = []; nodeCount = 0; notes = [];
        out = [];
        origin = "render";
        emit([h(root, null)], "", out, 0);
        origin = "none";
        sweep();
        flushEffects();
      } while (dirty && ++loops < 10);
    } catch (e) {
      cur = null; root = goodRoot; origin = "none";
      throw e;
    }
    goodRoot = root;
    handlers = building;
    var frame = { revision: ++frameSeq, root: out };
    if (notes.length) frame.diagnostics = notes;
    return frame;
  }

  // ---- host-ticked timers --------------------------------------------------
  var MIN_DELAY = 4, MAX_TIMERS = 64;
  var timers = new MapC();
  var nextTimerId = 1, loading = 0, runningTimer = 0;
  function addTimer(fn, delay, every, raf) {
    if (typeof fn !== "function") return 0;
    var ms = NumberC(delay);
    if (!(ms >= MIN_DELAY)) ms = MIN_DELAY;
    var id = nextTimerId++;
    mapSet(timers, id, { fn: fn, at: raf ? 0 : hostNow() + ms, every: every ? ms : 0, raf: raf, load: loading });
    while (mapSize(timers) > MAX_TIMERS) mapDelete(timers, mapFirstKey(timers));
    return id;
  }
  function clearTimer(id) { mapDelete(timers, id); }
  G.setTimeout = function (fn, ms) { return addTimer(fn, ms, false, false); };
  G.setInterval = function (fn, ms) { return addTimer(fn, ms, true, false); };
  G.requestAnimationFrame = function (fn) { return addTimer(fn, 0, false, true); };
  G.clearTimeout = G.clearInterval = G.cancelAnimationFrame = clearTimer;
  G.performance = { now: function () { return hostNow(); } };

  function schedule() {
    var next = null, raf = false;
    mapForEach(timers, function (t) {
      if (t.raf) { if (!motionReduced) raf = true; }
      else if (next === null || t.at < next) next = t.at;
    });
    return { raf: raf, nextAt: next, count: mapSize(timers) };
  }

  // ---- host entries --------------------------------------------------------
  entry("__defineHosts", function (json) {
    var names = jsonParse(json);
    for (var i = 0; i < names.length; i++) if (/^[A-Z]/.test(names[i])) G[names[i]] = freeze({ $host: names[i] });
  });
  entry("__setShared", function (json) {
    var next = jsonParse(json);
    if (!next || typeof next !== "object" || isArray(next)) return "";
    if (jsonStringify(next) === jsonStringify(shared)) return "";
    shared = next;
    agentRan();
    cur = null; dirty = false;
    return root ? jsonStringify(renderTree()) : "";
  });
  entry("__setChatContext", function (value) {
    var next = typeof value === "string" ? strSlice(value, 0, CHAT_TEXT_MAX) : null;
    if (next === chatContext) return "";
    chatContext = next;
    agentRan();
    cur = null; dirty = false;
    return root ? jsonStringify(renderTree()) : "";
  });
  entry("__setMotion", function (reduce) {
    var next = reduce === 1;
    if (next === motionReduced) return "";
    motionReduced = next;
    agentRan();
    cur = null; dirty = false;
    return root ? jsonStringify(renderTree()) : "";
  });
  entry("__schedule", function () { return jsonStringify(schedule()); });
  entry("__render", function () { return jsonStringify(renderTree()); });
  entry("__tick", function (nowMs) {
    if (runningTimer) { mapDelete(timers, runningTimer); runningTimer = 0; }
    cur = null; dirty = false;
    var due = [];
    mapForEach(timers, function (t, id) { if (t.raf ? !motionReduced : t.at <= nowMs) due.push(id); });
    if (due.length) agentRan();
    for (var i = 0; i < due.length; i++) {
      var id = due[i], t = mapGet(timers, id);
      if (!t) continue;
      if (t.every) t.at = nowMs + t.every;
      else mapDelete(timers, id);
      runningTimer = t.every ? id : 0;
      origin = "timer";
      try { t.fn(t.raf ? nowMs : undefined); }
      catch (e) { hostLog("error", "timer callback: " + (e && e.message ? e.message : StringC(e))); }
      origin = "none";
      runningTimer = 0;
    }
    var frame = dirty && root ? renderTree() : null;
    var s = schedule();
    s.frame = frame;
    return jsonStringify(s);
  });

  // Unknown capitalized JSX tags resolve to a host marker so sanitizer renders a clean notice.
  var scope = new ProxyC({}, {
    has: function (_, k) { return typeof k === "string" && jsxNames[k] === true && !(k in G); },
    get: function (_, k) { return typeof k === "string" ? { $host: k } : undefined; }
  });
  function requireStub(name) {
    throw new ErrorC('import is not supported in Sprout UI code (tried to import "' + name + '"). React hooks and registered components are globals.');
  }

  entry("__load", function (code, requireDefault) {
    var m, tags = {}, tagRe = /\b(?:__)?h\(\s*([A-Z][\w$]*)\s*[,)]/g;
    while ((m = tagRe.exec(code))) tags[m[1]] = true;
    jsxNames = tags;
    var names = [], re = /^[ \t]?(?:async[ \t]+)?(?:function[ \t]+|(?:const|let|var)[ \t]+)([A-Z][\w$]*)/gm;
    while ((m = re.exec(code))) names.push(m[1]);
    var tail = "\n;return [" + names.map(function (n) { return "typeof " + n + " === 'function' ? " + n + " : undefined"; }).join(",") + "];";
    var exportsObj = {}, moduleObj = { exports: exportsObj };
    var fn = new FunctionC("exports", "module", "require", "__scope", "with (__scope) {\n" + code + tail + "\n}");
    mapForEach(timers, function (t, id) { if (t.load) mapDelete(timers, id); });
    var cands;
    loading = 1; origin = "module";
    try { cands = fn(exportsObj, moduleObj, requireStub, scope); } finally { loading = 0; origin = "none"; }
    var next = typeof exportsObj.default === "function" ? exportsObj.default : null;
    if (!next && requireDefault) throw new ErrorC("Waiting for default export");
    for (var i = cands.length - 1; !next && i >= 0; i--) if (cands[i]) next = cands[i];
    if (!next) throw new ErrorC("No root component: export default a function component");
    root = next;
    codeVersion++;
    agentRan();
  });

  var mod = {}, modExports = {}, modOrder = [], modTags = {}, tailNames = [];
  var tagRe2 = /\b(?:__)?h\(\s*([A-Z][\w$]*)\s*[,)]/g;
  function runPart(part, kind, tags) {
    var m, names = part.n, ret = [];
    tagRe2.lastIndex = 0;
    while ((m = tagRe2.exec(part.c))) tags[m[1]] = true;
    for (var i = 0; i < names.length; i++) ret.push(jsonStringify(names[i]) + ":typeof " + names[i] + "==='undefined'?undefined:" + names[i]);
    var fn = new FunctionC("exports", "module", "require", "__scope", "__mod",
      "with (__scope) { with (__mod) {\n" + part.c + "\n;return {" + ret.join(",") + "};\n} }");
    var vals;
    loading = kind; origin = "module";
    try { vals = fn(modExports, { exports: modExports }, requireStub, scope, mod); } finally { loading = 0; origin = "none"; }
    for (var j = 0; j < names.length; j++) {
      mod[names[j]] = vals[names[j]];
      if (modOrder.indexOf(names[j]) < 0) modOrder.push(names[j]);
    }
  }
  entry("__loadParts", function (reset, appendedJson, tailJson, requireDefault, stale, cellsJson) {
    var appended = jsonParse(appendedJson), tail = jsonParse(tailJson), i;
    if (reset || stale) agentRan();
    if (reset) {
      cellFns = {}; mod = {}; modExports = {}; modOrder = []; modTags = {}; tailNames = [];
      mapForEach(timers, function (t, id) { if (t.load) mapDelete(timers, id); });
    }
    mapForEach(timers, function (t, id) { if (t.load === 2) mapDelete(timers, id); });
    for (i = 0; i < tailNames.length; i++) delete mod[tailNames[i]];
    tailNames = [];
    var defs = cellsJson ? jsonParse(cellsJson) : [], m;
    for (i = 0; i < defs.length; i++) {
      tagRe2.lastIndex = 0;
      while ((m = tagRe2.exec(defs[i].c))) modTags[m[1]] = true;
      cellFns[defs[i].i] = new FunctionC("__scope", "__mod",
        "with (__scope) { with (__mod) { return function (" + defs[i].p.join(",") + ") { return " + defs[i].c + "\n; }; } }")(scope, mod);
    }
    var tags = {};
    for (var k in modTags) tags[k] = true;
    jsxNames = tags;
    for (i = 0; i < appended.length; i++) {
      try { runPart(appended[i], 1, modTags); }
      catch (e) { throw new ErrorC("finished statement: " + (e && e.message ? e.message : StringC(e))); }
    }
    for (k in modTags) tags[k] = true;
    for (i = 0; i < tail.length; i++) {
      for (var j = 0; j < tail[i].n.length; j++) tailNames.push(tail[i].n[j]);
      runPart(tail[i], 2, tags);
    }
    var next = typeof modExports.default === "function" ? modExports.default : null;
    if (!next && requireDefault) throw new ErrorC("Waiting for default export");
    for (i = modOrder.length - 1; !next && i >= 0; i--) {
      if (/^[A-Z]/.test(modOrder[i]) && typeof mod[modOrder[i]] === "function") next = mod[modOrder[i]];
    }
    if (!next) throw new ErrorC("No root component: export default a function component");
    root = next;
    codeVersion++;
  });

  function noop() {}
  function makeEvent(d) {
    var value = typeof d.value === "string" ? d.value : undefined;
    var checked = typeof d.checked === "boolean" ? d.checked : undefined;
    var target = { value: value, checked: checked };
    var e = {
      $evt: true, target: target, currentTarget: target, value: value, checked: checked,
      preventDefault: noop, stopPropagation: noop,
      toString: function () { return value === undefined ? StringC(checked) : value; }
    };
    for (var k in d) if (!(k in e)) { var v = d[k]; if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") e[k] = v; }
    return e;
  }

  entry("__dispatch", function (id, argsJson) {
    var f = hasOwn(handlers, id) ? handlers[id] : undefined;
    if (typeof f !== "function") return "";
    cur = null; dirty = false;
    agentRan();
    var args = jsonParse(argsJson);
    for (var i = 0; i < args.length; i++) {
      if (args[i] && typeof args[i] === "object" && args[i].$event) args[i] = makeEvent(args[i].$event);
    }
    origin = "event";
    try { rApply(f, undefined, args); } finally { origin = "none"; }
    return dirty ? jsonStringify(renderTree()) : "";
  });

  // ---- frozen host API (zero legacy raft.* aliases) ------------------------
  var hostChat = freeze({
    draft: function (text) {
      if (origin !== "event") { denied("host.chat.draft", text); return; }
      if (typeof text !== "string") throw new ErrorC("host.chat.draft(text): text must be a string");
      if (text.length > CHAT_TEXT_MAX) throw new ErrorC("host.chat.draft: text exceeds " + CHAT_TEXT_MAX + " characters");
      if (typeof hostChatDraft === "function") hostChatDraft(text);
    },
    send: function (payload) {
      if (origin !== "event") { denied("host.chat.send", payload && payload.action ? payload.action : ""); return; }
      if (!payload || typeof payload !== "object" || isArray(payload)) {
        throw new ErrorC("host.chat.send({ text?, action?, data? }): expected an object");
      }
      var out = {};
      var hasText = typeof payload.text === "string" && payload.text.trim().length > 0;
      var hasAction = typeof payload.action === "string" && payload.action.trim().length > 0;
      if (!hasText && !hasAction) {
        throw new ErrorC("host.chat.send: provide non-empty text or action");
      }
      if (payload.text !== undefined) {
        if (typeof payload.text !== "string") throw new ErrorC("host.chat.send: text must be a string");
        if (payload.text.length > CHAT_TEXT_MAX) throw new ErrorC("host.chat.send: text exceeds " + CHAT_TEXT_MAX + " characters");
        out.text = payload.text;
      }
      if (payload.action !== undefined) {
        if (typeof payload.action !== "string" || payload.action.length > 120) throw new ErrorC("host.chat.send: invalid action");
        out.action = payload.action;
      }
      if (payload.data !== undefined) {
        var dataJson = jsonStringify(payload.data);
        if (typeof dataJson !== "string") throw new ErrorC("host.chat.send: data must be JSON-serializable");
        out.data = jsonParse(dataJson);
      }
      var whole = jsonStringify(out);
      if (whole.length > CHAT_PAYLOAD_MAX) throw new ErrorC("host.chat.send: payload exceeds " + CHAT_PAYLOAD_MAX + " characters");
      if (typeof hostChatSend === "function") hostChatSend(whole);
    }
  });
  var hostApi = freeze({
    chat: hostChat,
    openLink: function (url) {
      if (origin !== "event") { denied("host.openLink", url); return; }
      if (typeof url !== "string") throw new ErrorC("host.openLink(url): url must be a string");
      if (typeof hostOpenLink === "function") hostOpenLink(url);
    }
  });
  defineProp(G, "host", { value: hostApi, writable: false, configurable: false, enumerable: true });

  // ---- agent globals -------------------------------------------------------
  function fmt(args) {
    var parts = [];
    for (var i = 0; i < args.length; i++) {
      var a = args[i];
      if (typeof a === "string") parts.push(a);
      else { try { parts.push(jsonStringify(a)); } catch (e) { parts.push(StringC(a)); } }
    }
    return strSlice(parts.join(" "), 0, 2000);
  }
  function logger(level) { return function () { hostLog(level, fmt(arguments)); }; }
  G.console = { log: logger("log"), info: logger("log"), warn: logger("warn"), error: logger("error"), debug: logger("log") };

  var hooks = {
    useState: useState,
    useSharedState: useSharedState,
    useChatContext: useChatContext,
    useReducer: useReducer,
    useMemo: useMemo,
    useCallback: useCallback,
    useRef: useRef,
    useEffect: useEffect,
    useReducedMotion: useReducedMotion
  };
  G.h = h;
  G.__h = h;
  G.__F = FRAGMENT;
  G.__c = cell;
  G.__f = tagFunction;
  G.Fragment = FRAGMENT;
  G.React = { createElement: h, Fragment: FRAGMENT };
  for (var name in hooks) { G[name] = hooks[name]; G.React[name] = hooks[name]; }
})(globalThis);
`;
