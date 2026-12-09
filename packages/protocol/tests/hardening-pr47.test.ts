import { describe, expect, it } from "vitest";
import {
  MAX_SNAPSHOT_BYTES,
  analyzeSvgRefGraph,
  applySharedOp,
  bindVNodeEvents,
  buildPerUserCounts,
  canonicalJsonStringify,
  cloneBoundedJsonProp,
  createInitialSnapshot,
  deriveHostTransparency,
  extractVNodeEventArgument,
  formatSharedStateForAgent,
  generateOrderKey,
  hasForbiddenUnicode,
  isStatePermanentlyLocked,
  prepareCatalogRenderProps,
  prepareHtmlRenderProps,
  projectEventForViewer,
  projectOptimisticSnapshot,
  projectSnapshotForViewer,
  remapProvisionalItemId,
  renderPlainTextFallback,
  scopeCss,
  scopeStyleChildren,
  toVNodeSandboxArgs,
  utf8ByteLength,
  validateOrderKey,
  validateSchemaUpgrade,
  validateSharedSchema,
  validateVNodeTree,
  validateWakeRules,
} from "../src/index.js";
import type {
  SharedSchema,
  SharedSnapshot,
  StoredListState,
  VElement,
  VNodeCatalogPolicy,
} from "../src/index.js";

const TEST_CATALOG: VNodeCatalogPolicy = {
  Popover: { side: { enum: ["top", "bottom"] }, singleLine: "boolean" },
  Button: { label: "string" },
  Text: { weight: { enum: ["regular", "bold"] } },
};

describe("PR #47 protocol & VNode hardening", () => {
  it("PR #47 security & protocol hardening: P0-1..P0-8, P1-1..P1-17, Issues #30/#31/#35, and $passthrough JSON props", () => {
    // P0-1: 3x <textarea> with 1,500 empty strings CANNOT exhaust analyzeSvgRefGraph and bypass SVG checks
    const textareaSvgBypass = {
      id: "root",
      tag: "div",
      children: [
        { id: "ta1", tag: "textarea", children: Array<string>(1500).fill("") },
        { id: "ta2", tag: "textarea", children: Array<string>(1500).fill("") },
        { id: "ta3", tag: "textarea", children: Array<string>(1500).fill("") },
        {
          id: "svg1",
          tag: "svg",
          children: [
            { id: "df", tag: "defs", children: [{ id: "g1", tag: "g", props: { id: "bomb" }, children: [{ id: "r1", tag: "rect" }] }] },
            { id: "u1", tag: "use", props: { href: "#bomb" } },
          ],
        },
      ],
    };
    expect(validateVNodeTree(textareaSvgBypass, TEST_CATALOG).ok).toBe(false);
    const refRes = analyzeSvgRefGraph(textareaSvgBypass as unknown as VElement);
    // Even if passed directly to analyzeSvgRefGraph, non-style text-only children don't starve SVG indexing
    expect(refRes.issueCount).toBe(0);
    // Huge non-style nested elements still fail closed when exceeding visited limit
    const hugeTree: VElement = {
      id: "root",
      tag: "div",
      children: Array.from({ length: 4_100 }, (_, i) => ({ id: `n${i}`, tag: "span" })),
    };
    expect(analyzeSvgRefGraph(hugeTree).hasUnsafeSvgRef).toBe(true);

    // P0-2 & P1-1..P1-6: CSS containment, pseudo-classes, attr selectors, var() bombs, filter/backdrop-filter, cross-block keyframes, CDC
    const rootEscape = scopeCss(
      ":root{position:fixed;inset:0;z-index:9999;transform:scale(5);overflow:visible;--accent:#10b981;--sprout-bg:red} html{position:fixed} body{z-index:99}",
      "sp_root",
      "sp_",
    );
    expect(rootEscape.css).toContain(".sp_root{--accent:#10b981}");
    expect(rootEscape.css).not.toContain("position:fixed");
    expect(rootEscape.css).not.toContain("z-index");
    expect(rootEscape.css).not.toContain("transform");
    expect(rootEscape.css).not.toContain("--sprout-bg");

    const pseudoScoped = scopeCss(
      "li:nth-child(2n+1 of .item){color:blue} :-webkit-any(.bad){color:red} .a:has(+ .b){color:red}",
      "sp_root",
      "sp_",
      (c) => `sp_c-${c}`,
    );
    expect(pseudoScoped.css).toContain(".sp_root li:nth-child(2n +1 of .sp_c-item){color:blue}");
    expect(pseudoScoped.css).not.toContain("-webkit-any");
    expect(pseudoScoped.css).not.toContain(":has(");

    const attrHost = scopeCss(
      '[data-sprout-secret]{opacity:0}[data-raft-id]{color:red}[class*="root"]{color:red}[id^="sp_"]{color:red}[data-tab="one"]{color:green}',
      "sp_root",
      "sp_",
    );
    expect(attrHost.css).toContain('[data-tab="one"]{color:green}');
    expect(attrHost.css).not.toContain("data-sprout");
    expect(attrHost.css).not.toContain("data-raft");
    expect(attrHost.css).not.toContain("class*=");
    expect(attrHost.css).not.toContain("id^=");

    const varBomb = scopeCss(
      ".x{--a:0 0 1px red;--b:var(--a),var(--a);--ok:var(--a);backdrop-filter:blur(20px);filter:blur(500px);zoom:2;color:blue}",
      "sp_root",
      "sp_",
    );
    expect(varBomb.css).toContain("--ok:var(--a)");
    expect(varBomb.css).toContain("color:blue");
    expect(varBomb.css).not.toContain("--b:");
    expect(varBomb.css).not.toContain("backdrop-filter");
    expect(varBomb.css).not.toContain("blur(500px)");
    expect(varBomb.css).not.toContain("zoom");

    // Multi-<style> cross-block @keyframes prefixing & CDC prevention
    const crossStyle = scopeStyleChildren([".a{animation:spin 1s linear}"], "sp_", undefined, undefined, ["spin"]);
    expect(crossStyle).toContain("animation:sp_spin 1s linear");
    expect(scopeCss(".a{--x:foo--/*c*/>bar}", "sp_root", "sp_").css).not.toContain("-->");

    // P0-3: <HostSecretInput> boundary, event allowlist, secret event stripping, $passthrough JSON props, sandbox arg sanitization
    const bound = bindVNodeEvents({ click: "h1", keyDownCapture: "h2", load: "h3", animationStart: "h4" }, "n1", () => {});
    expect(Object.keys(bound)).toEqual(["onClick"]);
    const secretEvent = extractVNodeEventArgument({
      type: "input",
      isTrusted: true,
      target: {
        type: "password",
        value: "sk-live-secret-token",
        closest: () => null,
      },
      nativeEvent: { key: "s", code: "KeyS", isComposing: false },
    });
    expect(secretEvent.$event.value).toBeUndefined();
    expect(secretEvent.$event.key).toBeUndefined();
    expect(secretEvent.$event.isTrusted).toBe(true);
    const wrappedSecretEvent = extractVNodeEventArgument({
      type: "change",
      target: {
        type: "text",
        value: "secret-in-subtree",
        closest: (sel: string) => (sel === "[data-sprout-secret]" ? {} : null),
      },
    });
    expect(wrappedSecretEvent.$event.value).toBeUndefined();

    const safeArgs = toVNodeSandboxArgs(["ok", 42, { nested: true, fn: () => {} }, () => {}, new Map()]);
    expect(safeArgs).toEqual(["ok", 42, { nested: true }]);

    // $passthrough + $forbidEvents/$forbidAuthorStyle/$forbidFormAncestor + bounded JSON props
    const EXT_CATALOG: VNodeCatalogPolicy = {
      ...TEST_CATALOG,
      ECharts: { $passthrough: true, option: "json" },
      HostSecretInput: {
        $forbidEvents: true,
        $forbidAuthorStyle: true,
        $forbidFormAncestor: true,
        label: "string",
      },
    };
    expect(
      validateVNodeTree(
        {
          id: "c1",
          tag: "ECharts",
          props: {
            option: { series: [{ type: "bar", data: [1, 2, 3], online: true }] },
            customFlag: true,
          },
        },
        EXT_CATALOG,
      ).ok,
    ).toBe(true);
    expect(
      validateVNodeTree(
        { id: "c2", tag: "ECharts", props: { as: "script" } },
        EXT_CATALOG,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "s1", tag: "HostSecretInput", props: { label: "API Key" } },
        EXT_CATALOG,
      ).ok,
    ).toBe(true);
    expect(
      validateVNodeTree(
        { id: "s2", tag: "HostSecretInput", props: { label: "API Key", style: { opacity: 0 } } },
        EXT_CATALOG,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "s3", tag: "HostSecretInput", props: { label: "API Key" }, events: { click: "h1" } },
        EXT_CATALOG,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "f1", tag: "form", children: [{ id: "s4", tag: "HostSecretInput", props: { label: "API Key" } }] },
        EXT_CATALOG,
      ).ok,
    ).toBe(false);

    expect(cloneBoundedJsonProp({ __proto__: { hacked: true } })).toBeUndefined();
    const clonedJson = cloneBoundedJsonProp(
      JSON.parse('{"online":true,"items":[1,"a"],"__proto__":{"hacked":true},"innerHTML":"<x>"}'),
    );
    expect(clonedJson).toEqual({ online: true, items: [1, "a"] });
    const preparedCat = prepareCatalogRenderProps(
      "ECharts",
      { id: "mychart", "aria-labelledby": "lbl1", option: { a: 1 }, asChild: true },
      EXT_CATALOG.ECharts!,
      { id: "e1", scopePrefix: "sp_1_" },
    );
    expect(preparedCat.id).toBe("sp_1_mychart");
    expect(preparedCat["aria-labelledby"]).toBe("sp_1_lbl1");
    expect(preparedCat.asChild).toBeUndefined();

    // P1-7 & P1-8: <button type="SUBMIT"> downgraded case-insensitively; numeric HTML attr allowlist; tabIndex 0|-1
    expect(prepareHtmlRenderProps("button", { type: "SUBMIT" }, { scopePrefix: "sp_1_", inForm: false }).props.type).toBe("button");
    expect(validateVNodeTree({ id: "i1", tag: "input", props: { name: 123 as unknown as string } }, TEST_CATALOG).ok).toBe(false);
    expect(validateVNodeTree({ id: "d1", tag: "div", props: { tabIndex: 5 } }, TEST_CATALOG).ok).toBe(false);
    expect(validateVNodeTree({ id: "d2", tag: "div", props: { tabIndex: 0 } }, TEST_CATALOG).ok).toBe(true);

    // P0-4: NUL (U+0000) rejected everywhere; Unicode Tag chars escaped in canonicalJsonStringify
    expect(hasForbiddenUnicode("hi\u0000bye")).toBe(true);
    expect(canonicalJsonStringify("a\u{E0041}b")).toBe('"a\\udb40\\udc41b"');
    const nulSchema: SharedSchema = {
      title: { kind: "field", value: "string<=40", write: "channelMembers" },
    };
    const nulSnap = createInitialSnapshot(nulSchema);
    const nulRes = applySharedOp(
      nulSchema,
      nulSnap,
      { messageId: "m1", state: "title", op: { type: "set", value: "hi\u0000bye" }, opId: "o1" },
      { actorId: "u1", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: 1 },
    );
    expect(nulRes.ok).toBe(false);
    expect(validateSharedSchema({ f: { kind: "field", value: "string<=40", write: { users: ["u\u00001"] } } }).ok).toBe(false);

    // P0-6: SMALLEST_INTEGER + 1 prepend generates valid key < after
    const smallestPlusOne = "A" + "0".repeat(25) + "1";
    const prepended = generateOrderKey(null, smallestPlusOne);
    expect(validateOrderKey(prepended)).toBe(true);
    expect(prepended < smallestPlusOne).toBe(true);

    // P0-7 / Issue #30: stage.advance & shrink ops succeed even when snapshot is at 64 KiB cap
    const fullSchema: SharedSchema = {
      items: { kind: "list", item: { text: "string<=200" }, max: 500, write: "channelMembers" },
      phase: { kind: "stage", stages: ["open", "closed"], advance: { "open->closed": "author" }, locks: { closed: ["items"] } },
    };
    let fullSnap = createInitialSnapshot(fullSchema);
    let idx = 0;
    while (true) {
      const r = applySharedOp(
        fullSchema,
        fullSnap,
        { messageId: "m_cap", state: "items", op: { type: "append", item: { text: "x".repeat(200) } }, opId: `a_${idx}` },
        { actorId: "u_author", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: idx, generatedItemId: `it_${idx}` },
      );
      if (!r.ok) {
        expect(r.code).toBe("snapshot_too_large");
        break;
      }
      fullSnap = r.snapshot;
      idx++;
    }
    expect(utf8ByteLength(canonicalJsonStringify(fullSnap))).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
    const advanceAtCap = applySharedOp(
      fullSchema,
      fullSnap,
      { messageId: "m_cap", state: "phase", op: { type: "advance", to: "closed" }, opId: "adv_close" },
      { actorId: "u_author", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: 9999 },
    );
    expect(advanceAtCap.ok).toBe(true);

    // Issue #31: list.move preserves item.seq & updatedBy so concurrent list.update(ifSeq) succeeds
    const listSchema: SharedSchema = {
      items: { kind: "list", item: { text: "string<=40" }, order: true, write: "channelMembers", itemWrite: "writers" },
    };
    let ls = createInitialSnapshot(listSchema);
    const rA = applySharedOp(
      listSchema, ls,
      { messageId: "m_l", state: "items", op: { type: "append", item: { text: "A" } }, opId: "la" },
      { actorId: "u_alice", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: 1, generatedItemId: "i1" },
    );
    expect(rA.ok).toBe(true);
    if (!rA.ok) throw new Error("unreachable");
    ls = rA.snapshot;
    const rB = applySharedOp(
      listSchema, ls,
      { messageId: "m_l", state: "items", op: { type: "append", item: { text: "B" } }, opId: "lb" },
      { actorId: "u_bob", isAuthor: false, isChannelMember: true, isAgent: false, timestamp: 2, generatedItemId: "i2" },
    );
    expect(rB.ok).toBe(true);
    if (!rB.ok) throw new Error("unreachable");
    ls = rB.snapshot;
    // Carol moves i1 after i2 — i1.seq MUST remain 1 and i1.updatedBy MUST remain u_alice
    const rMove = applySharedOp(
      listSchema, ls,
      { messageId: "m_l", state: "items", op: { type: "move", id: "i1", afterId: "i2" }, opId: "lm" },
      { actorId: "u_carol", isAuthor: false, isChannelMember: true, isAgent: false, timestamp: 3 },
    );
    expect(rMove.ok).toBe(true);
    if (!rMove.ok) throw new Error("unreachable");
    ls = rMove.snapshot;
    const movedI1 = (ls.states.items as StoredListState).items.find((it) => it.id === "i1")!;
    expect(movedI1.seq).toBe(1);
    expect(movedI1.updatedBy).toBe("u_alice");
    // Alice's concurrent content update using ifSeq=1 succeeds without spurious conflict!
    const rUpd = applySharedOp(
      listSchema, ls,
      { messageId: "m_l", state: "items", op: { type: "update", id: "i1", item: { text: "A edited" } }, opId: "lu", ifSeq: 1 },
      { actorId: "u_alice", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: 4 },
    );
    expect(rUpd.ok).toBe(true);

    // Issue #35: deriveHostTransparency defeats decoy anonymous state spoofing
    const decoySchema: SharedSchema = {
      decoy: { kind: "perUser", value: { enum: ["x"] }, anonymous: true, write: "channelMembers" },
      realVote: { kind: "perUser", value: { enum: ["yes", "no"] }, anonymous: false, entries: "all", write: "channelMembers" },
    };
    const trans = deriveHostTransparency(decoySchema);
    expect(trans.anonymityScope).toBe("mixed");
    expect(trans.anonymousStates).toEqual(["decoy"]);
    expect(trans.nonAnonymousStates).toEqual(["realVote"]);
    const decoyListSchema: SharedSchema = {
      decoy: { kind: "perUser", value: { enum: ["x"] }, anonymous: true, write: "channelMembers" },
      comments: { kind: "list", item: { text: "string<=80" }, write: "channelMembers" },
    };
    expect(deriveHostTransparency(decoyListSchema).anonymityScope).toBe("mixed");
    const pureAnonSchema: SharedSchema = {
      title: { kind: "field", value: "string<=40", write: "author" },
      vote: { kind: "perUser", value: { enum: ["yes", "no"] }, anonymous: true, write: "channelMembers" },
    };
    expect(deriveHostTransparency(pureAnonSchema).anonymityScope).toBe("all");

    // P1-13 & P1-14: read="own" hides counts; precomputedCounts matches per-viewer projection
    const ownSchema: SharedSchema = {
      secretNote: { kind: "perUser", value: "string<=40", aggregate: "count", read: "own", write: "channelMembers" },
    };
    let ownSnap = createInitialSnapshot(ownSchema);
    const rOwn = applySharedOp(
      ownSchema, ownSnap,
      { messageId: "m_o", state: "secretNote", op: { type: "set", value: "Alice private" }, opId: "o_own" },
      { actorId: "u_alice", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: 1 },
    );
    expect(rOwn.ok).toBe(true);
    if (!rOwn.ok) throw new Error("unreachable");
    ownSnap = rOwn.snapshot;
    const bobView = projectSnapshotForViewer(ownSchema, ownSnap, { viewerId: "u_bob", isAuthor: false, isAgent: false });
    expect((bobView.states.secretNote as { counts?: unknown }).counts).toBeUndefined();
    const preCounts = buildPerUserCounts(ownSnap.states.secretNote as Parameters<typeof buildPerUserCounts>[0]);
    expect(preCounts).toEqual({ "Alice private": 1 });
    expect(rOwn.event).toBeDefined();
    const evBob = projectEventForViewer(
      ownSchema, ownSnap, rOwn.event!,
      { viewerId: "u_bob", isAuthor: false, isAgent: false },
      undefined,
      preCounts,
    );
    expect((evBob as { counts?: unknown }).counts).toBeUndefined();

    // P1-15: reversible lock does NOT destroy anonymous HMAC keys; actorKey === actorId rejected
    const revSchema: SharedSchema = {
      vote: { kind: "perUser", value: { enum: ["a", "b"] }, anonymous: true, write: "channelMembers" },
      phase: {
        kind: "stage",
        stages: ["open", "paused", "closed"],
        advance: { "open->paused": "author", "paused->open": "author", "paused->closed": "author" },
        locks: { paused: ["vote"], closed: ["vote"] },
      },
    };
    let revSnap = createInitialSnapshot(revSchema);
    // Reject raw actorId leaked as actorKey
    const badAnon = applySharedOp(
      revSchema, revSnap,
      { messageId: "m_r", state: "vote", op: { type: "set", value: "a" }, opId: "v_bad" },
      { actorId: "u_bob", actorKey: "u_bob", isAuthor: false, isChannelMember: true, isAgent: false, timestamp: 1 },
    );
    expect(badAnon.ok).toBe(false);
    const pauseRes = applySharedOp(
      revSchema, revSnap,
      { messageId: "m_r", state: "phase", op: { type: "advance", to: "paused" }, opId: "p_pause" },
      { actorId: "u_alice", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: 2 },
    );
    expect(pauseRes.ok).toBe(true);
    if (!pauseRes.ok) throw new Error("unreachable");
    expect(pauseRes.destroyAnonymousKeysFor).toEqual([]);
    expect(isStatePermanentlyLocked(revSchema, pauseRes.snapshot, "vote")).toBe(false);
    revSnap = pauseRes.snapshot;
    const closeRes = applySharedOp(
      revSchema, revSnap,
      { messageId: "m_r", state: "phase", op: { type: "advance", to: "closed" }, opId: "p_close" },
      { actorId: "u_alice", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: 3 },
    );
    expect(closeRes.ok).toBe(true);
    if (!closeRes.ok) throw new Error("unreachable");
    expect(closeRes.destroyAnonymousKeysFor).toEqual(["vote"]);
    expect(isStatePermanentlyLocked(revSchema, closeRes.snapshot, "vote")).toBe(true);

    // P1-17: seenOpIds checked AFTER canWrite; counter NaN rejected; transitive write upgrade
    const authSchema: SharedSchema = {
      title: { kind: "field", value: "string<=40", write: "author" },
      cnt: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
    };
    const authSnap = createInitialSnapshot(authSchema);
    const unauthReplay = applySharedOp(
      authSchema, authSnap,
      { messageId: "m_a", state: "title", op: { type: "set", value: "Hi" }, opId: "already_seen" },
      { actorId: "u_mallory", isAuthor: false, isChannelMember: true, isAgent: false, timestamp: 1, seenOpIds: new Set(["already_seen"]) },
    );
    expect(unauthReplay.ok).toBe(false);
    if (!unauthReplay.ok) expect(unauthReplay.code).toBe("not_writer");
    const nanSnap: SharedSnapshot = {
      ...authSnap,
      states: { ...authSnap.states, cnt: { kind: "counter", value: Number.NaN, seq: 0 } },
    };
    const nanRes = applySharedOp(
      authSchema, nanSnap,
      { messageId: "m_a", state: "cnt", op: { type: "add", delta: 1 }, opId: "c_nan" },
      { actorId: "u_alice", isAuthor: true, isChannelMember: true, isAgent: false, timestamp: 1 },
    );
    expect(nanRes.ok).toBe(false);
    expect(
      validateSchemaUpgrade(
        { x: { kind: "field", value: "string<=20", write: "agent" } },
        { x: { kind: "field", value: "string<=20", write: "channelMembers" } },
      ).ok,
    ).toBe(true);

    // P0-5 & P1-12: optimistic delayedRemove ordering, perUser.entries update, and remapProvisionalItemId
    const optSchema: SharedSchema = {
      items: { kind: "list", item: { text: "string<=40" }, max: 2, order: true, write: "channelMembers" },
      vote: { kind: "perUser", value: { enum: ["a", "b"] }, entries: "all", write: "channelMembers" },
    };
    const optConfirmed = projectSnapshotForViewer(optSchema, {
      protocolVersion: 2,
      seq: 2,
      states: {
        items: {
          kind: "list",
          seq: 2,
          items: [
            { id: "i1", value: { text: "A" }, owner: "u_alice", seq: 1, updatedBy: "u_alice", orderKey: "a0" },
            { id: "i2", value: { text: "B" }, owner: "u_alice", seq: 2, updatedBy: "u_alice", orderKey: "a1" },
          ],
        },
        vote: { kind: "perUser", seq: 0, entries: {} },
      },
    }, { viewerId: "u_alice", isAuthor: true, isAgent: false });
    const optProj = projectOptimisticSnapshot(
      optSchema,
      optConfirmed,
      [
        { messageId: "m", state: "items", op: { type: "remove", id: "i1" }, opId: "dr1", enqueuedAt: 1, delayedRemove: true },
        { messageId: "m", state: "items", op: { type: "append", item: { text: "C" } }, opId: "ap1", enqueuedAt: 2 },
        { messageId: "m", state: "vote", op: { type: "set", value: "a" }, opId: "vt1", enqueuedAt: 3 },
      ],
      { actorId: "u_alice", isAuthor: true, isChannelMember: true, isAgent: false },
    );
    // Immediate append sees server's 2 items and rejects over_max (matching wire execution order)
    expect(optProj.rejectedLocalOps).toEqual([
      expect.objectContaining({ opId: "ap1", code: "over_max" }),
    ]);
    // Non-anonymous perUser.entries is updated optimistically alongside mine
    expect((optProj.snapshot.states.vote as { entries?: unknown }).entries).toEqual([
      { userId: "u_alice", value: "a", seq: 3 },
    ]);
    const remapped = remapProvisionalItemId(
      [
        { messageId: "m", state: "items", op: { type: "update", id: "tmp_1", item: { text: "New" } }, opId: "u1", ifSeq: 3, enqueuedAt: 1 },
        { messageId: "m", state: "items", op: { type: "move", id: "i2", afterId: "tmp_1" }, opId: "m1", enqueuedAt: 2 },
      ],
      "items",
      "tmp_1",
      "item_9",
      9,
    );
    expect(remapped[0]).toMatchObject({ op: { type: "update", id: "item_9" }, ifSeq: 9 });
    expect(remapped[1]).toMatchObject({ op: { type: "move", id: "i2", afterId: "item_9" } });

    // P1-16 & P2-9: fallback template sanitization + null safety + wake op validation
    const fb = renderPlainTextFallback(
      optSchema,
      {
        ...optConfirmed,
        states: {
          ...optConfirmed.states,
          items: {
            kind: "list",
            seq: 2,
            items: [
              { id: "i1", value: { text: null as unknown as string }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
            ],
          },
        },
      },
      { template: "Status \x1b[31mRED\nINJECT {{vote}}" },
    );
    expect(fb).not.toContain("\x1b");
    expect(fb).not.toContain("\n");
    expect(formatSharedStateForAgent(optSchema, null as unknown as typeof optConfirmed)).toContain(
      '"kind":"sprout_shared_state_untrusted_data"',
    );
    expect(validateWakeRules(optSchema, [{ on: "op", state: "items", op: "not_a_list_op" }]).ok).toBe(false);
  });
});

