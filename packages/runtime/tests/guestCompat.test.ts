/// <reference types="node" />
// `__reports` is an EXTENSION of ABI 2, not part of it: the entry points every ABI 2
// script has are the same as before, a host of today runs an ABI 2 script that was built
// before the extension existed, and a host from before runs today's script.
//
// The old script is test-fixtures/guest-runtime/guest-runtime.abi2.91fba6ee8587.js: the
// guest asset of commit e4b2b77 (43026 bytes). dist/ is not tracked, so it was made from
// that commit's packages/runtime/src/sandboxRuntime.ts the way scripts/build-guest.mjs
// makes dist/guest-runtime.js (bundle the module, take its SANDBOX_RUNTIME string, write
// it as UTF-8); its size and sha256 are the ones that commit's guestRuntimeInfo.ts states,
// and the first test holds it to them.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { compile } from "./helpers/legacyCompile";
import { EXTENSION_ENTRIES, readAbi } from "../scripts/build-guest.mjs";
import { GUEST_RUNTIME_INFO, GUEST_RUNTIME_SOURCE, GuestAbiError, checkGuestRuntime, createBlock, initEngine } from "../src/index";
import type { SandboxBlock } from "../src/index";

const OLD = readFileSync(fileURLToPath(new URL("../../../test-fixtures/guest-runtime/guest-runtime.abi2.91fba6ee8587.js", import.meta.url)), "utf8");
/** What the host of commit e4b2b77 verified and called (its GUEST_RUNTIME_INFO.entryPoints). */
const OLD_HOST_ENTRIES = ["__cellStats", "__defineHosts", "__delta", "__dispatch", "__epoch", "__load", "__loadParts", "__motion", "__render", "__schedule", "__sharedDefaults", "__sharedLoad", "__tick"];
const THROWER = `export default function A() { const [n, setN] = useState(0);
  useEffect(() => { setInterval(() => { setN((v) => v + 1); throw new Error("again"); }, 10); }, []);
  return <Text>{n}</Text>; }`;

function mount(guestSource: string | undefined, logs: string[]) {
  let now = 1000;
  const block: SandboxBlock = createBlock(["Text"], { onLog: (level, m) => logs.push(`${level}:${m}`), onReply() {}, onOpenLink() {} }, { now: () => now, isolated: true, ...(guestSource === undefined ? {} : { guestSource }) });
  block.load(compile(THROWER));
  block.render();
  return { block, tick: () => JSON.parse(block.tick((now += 10))) as { t: { root: { c: string[] }[] } | null } };
}

beforeAll(async () => {
  await initEngine();
});

describe("the old ABI 2 asset (fixture)", () => {
  it("is the asset of e4b2b77: 43026 bytes, sha256 91fba6ee...; it has no __reports", () => {
    const bytes = Buffer.from(OLD, "utf8");
    expect(bytes.length).toBe(43026);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("91fba6ee8587b9eb0d4efd447f751720049640cb0309c7f3da3096047328c75e");
    expect(OLD).not.toContain("__reports");
    expect(OLD).not.toBe(GUEST_RUNTIME_SOURCE);
  });
});

describe("ABI 2 is what it was: the extension is beside it", () => {
  it("the fixed entry points of today's host are exactly the old host's; __reports is only an extension", () => {
    expect(GUEST_RUNTIME_INFO.abiVersion).toBe(2);
    expect([...GUEST_RUNTIME_INFO.entryPoints]).toEqual(OLD_HOST_ENTRIES);
    expect([...GUEST_RUNTIME_INFO.extensionEntryPoints]).toEqual(["__reports"]);
    expect(EXTENSION_ENTRIES).toEqual(["__reports"]);
  });

  it("read off the two scripts: same abiVersion, same bindings, the same entry points with the same parameters, plus __reports in the new one", () => {
    const before = readAbi(OLD);
    const now = readAbi(GUEST_RUNTIME_SOURCE);
    expect(before.abiVersion).toBe(now.abiVersion);
    expect(before.entryPoints.map((e) => e.name)).toEqual(OLD_HOST_ENTRIES);
    expect(now.entryPoints.filter((e) => !e.extension)).toEqual(before.entryPoints);
    expect(now.entryPoints.filter((e) => e.extension).map((e) => e.name)).toEqual(["__reports"]);
    expect(now.requiredBindings).toEqual(before.requiredBindings);
    expect(now.hostBindings).toEqual(before.hostBindings);
    expect(now.hooks).toEqual(before.hooks);
    expect(now.programGlobals).toEqual(before.programGlobals);
    expect(now.compilerGlobals).toEqual(before.compilerGlobals);
  });
});

describe("a new host with the old ABI 2 asset", () => {
  it("accepts it (the check prepare() makes) and runs a program on it", () => {
    expect(() => checkGuestRuntime(OLD)).not.toThrow();
    const logs: string[] = [];
    const b = mount(OLD, logs);
    expect(b.tick().t!.root[0]!.c).toEqual(["1"]);
    expect(b.tick().t!.root[0]!.c).toEqual(["2"]);
    b.block.dispose();
  });

  it("says there are no merged counts (null, not an empty table), and that script logs every repeat as it always did", () => {
    const logs: string[] = [];
    const b = mount(OLD, logs);
    expect(b.block.reports()).toBe(null);
    for (let i = 0; i < 5; i++) b.tick();
    expect(logs).toEqual(Array.from({ length: 5 }, () => "error:timer callback: again"));
    expect(b.block.reports()).toBe(null);
    b.block.dispose();
  });

  it("today's asset on the same host: the table is there, empty before anything repeated", () => {
    const logs: string[] = [];
    const b = mount(undefined, logs);
    expect(JSON.parse(b.block.reports()!)).toEqual({ e: [], s: 0 });
    for (let i = 0; i < 5; i++) b.tick();
    expect(logs).toEqual(["error:timer callback: again"]);
    expect(JSON.parse(b.block.reports()!)).toEqual({ e: [{ l: "error", m: "timer callback: again", n: 5 }], s: 0 });
    b.block.dispose();
  });

  it("a script without an entry point of the FIXED set is still refused", () => {
    for (const name of ["__sharedDefaults", "__motion", "__tick"]) {
      const broken = OLD.replace(`entry("${name}"`, `entry("__renamed"`);
      expect(broken).not.toBe(OLD);
      expect(() => checkGuestRuntime(broken), name).toThrow(GuestAbiError);
      expect(() => checkGuestRuntime(GUEST_RUNTIME_SOURCE.replace(`entry("${name}"`, `entry("__renamed"`)), name).toThrow(new RegExp(`no entry point ${name}`));
    }
    // The extension missing from today's script: accepted, and reported as not available.
    const without = GUEST_RUNTIME_SOURCE.replace(`entry("__reports"`, `entry("__renamed"`);
    expect(() => checkGuestRuntime(without)).not.toThrow();
    const logs: string[] = [];
    const b = mount(without, logs);
    expect(b.block.reports()).toBe(null);
    b.block.dispose();
  });
});

describe("an old host with the new asset", () => {
  // The old host is its verification and its calls: every entry point it looked for is a
  // function of the new script (the lists above), it injects the same bindings, and it
  // calls nothing else. Here: a block driven through the old host's calls only.
  it("everything the old host calls works, and it never needs __reports", () => {
    const called: string[] = [];
    const logs: string[] = [];
    const b = mount(undefined, logs);
    const block = b.block;
    const old: Record<string, () => unknown> = {
      __schedule: () => block.schedule(),
      __render: () => block.render(),
      __tick: () => b.tick(),
      __cellStats: () => block.cellStats(),
      __sharedDefaults: () => block.sharedDefaults(),
      __sharedLoad: () => block.loadShared("{}"),
      __motion: () => block.setMotion(true),
      __delta: () => block.setReferences(false),
      __load: () => block.load(compile(THROWER)),
      __loadParts: () => block.loadParts(true, [], [{ code: "exports.default = function A() { return null; };", names: [], declaration: false } as never]),
      __dispatch: () => {
        try {
          block.dispatch(999999, "[]");
        } catch {
          // No such handler: the entry point was reached, which is what is asked here.
        }
      },
    };
    for (const name of OLD_HOST_ENTRIES.filter((n) => n !== "__defineHosts" && n !== "__epoch")) {
      expect(old[name], name).toBeTypeOf("function");
      expect(() => old[name]!(), name).not.toThrow();
      called.push(name);
    }
    // __defineHosts and __epoch ran when the block was made.
    expect([...called, "__defineHosts", "__epoch"].sort()).toEqual(OLD_HOST_ENTRIES);
    block.dispose();
  });

  it("what it sees differently: a report that repeats reaches its log once (it has no way to read the count)", () => {
    const logs: string[] = [];
    const b = mount(undefined, logs);
    for (let i = 0; i < 5; i++) b.tick();
    expect(logs).toEqual(["error:timer callback: again"]);
    // The program itself ran all five times.
    expect((JSON.parse(b.block.render()) as { root: { c: string[] }[] }).root[0]!.c).toEqual(["5"]);
    b.block.dispose();
  });
});
