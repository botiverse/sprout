/// <reference types="node" />
// The canonical guest runtime asset (scripts/build-guest.mjs): dist/guest-runtime.js is
// byte for byte the script the web host evaluates, the manifest's digest is the file's,
// and the committed identity (src/guestRuntimeInfo.ts) is current.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { ABI_VERSION, guestRuntime, readAbi, writeGuestRuntime } from "../scripts/build-guest.mjs";
import type { GuestRuntimeManifest } from "../scripts/build-guest.mjs";
import { GUEST_RUNTIME_INFO, GUEST_RUNTIME_SOURCE, SANDBOX_RUNTIME, createBlock, initEngine } from "../src/index";

const at = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
let manifest: GuestRuntimeManifest;
beforeAll(async () => {
  manifest = await writeGuestRuntime();
  await initEngine();
});

describe("dist/guest-runtime.js", () => {
  it("the manifest's digest and size are the file's; the version is the package version and the digest's first 12 characters", () => {
    const bytes = readFileSync(at("dist/guest-runtime.js"));
    const onDisk = JSON.parse(readFileSync(at("dist/guest-runtime.manifest.json"), "utf8")) as GuestRuntimeManifest;
    expect(onDisk).toEqual(manifest);
    expect(onDisk.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(onDisk.bytes).toBe(bytes.length);
    const version = (JSON.parse(readFileSync(at("package.json"), "utf8")) as { version: string }).version;
    expect(onDisk.guestRuntimeVersion).toBe(`${version}+${onDisk.sha256.slice(0, 12)}`);
    expect(onDisk.file).toBe("guest-runtime.js");
  });

  it("is exactly the script the web host evaluates", () => {
    const text = readFileSync(at("dist/guest-runtime.js"), "utf8");
    expect(text === GUEST_RUNTIME_SOURCE).toBe(true);
    expect(GUEST_RUNTIME_SOURCE === SANDBOX_RUNTIME).toBe(true);
    // The host has one place where a runtime script enters a context, and it is that constant.
    const host = readFileSync(at("src/sandbox.ts"), "utf8");
    expect(host.match(/evalCode\([^)]*"genui-runtime\.js"\)/g)).toEqual(['evalCode(options.guestSource ?? GUEST_RUNTIME_SOURCE, "genui-runtime.js")']);
  });

  it("the committed identity (GUEST_RUNTIME_INFO) is current; the build is deterministic", async () => {
    expect(GUEST_RUNTIME_INFO).toEqual({ guestRuntimeVersion: manifest.guestRuntimeVersion, sha256: manifest.sha256, bytes: manifest.bytes, file: manifest.file, abiVersion: manifest.abi.abiVersion, entryPoints: manifest.abi.entryPoints.filter((e) => !e.extension).map((e) => e.name), extensionEntryPoints: manifest.abi.entryPoints.filter((e) => e.extension).map((e) => e.name), requiredBindings: manifest.abi.requiredBindings });
    const again = await guestRuntime();
    expect(again.manifest).toEqual(manifest);
    expect(again.info).toBe(readFileSync(at("src/guestRuntimeInfo.ts"), "utf8"));
  });

  it("is one self-contained script: it evaluates with nothing but the language's own globals", () => {
    const text = readFileSync(at("dist/guest-runtime.js"), "utf8");
    expect(/^\s*(import|export)\s/m.test(text)).toBe(false);
    // A bare object stands for the context's global: no DOM, no Node; of the host only the
    // three required bindings (the script refuses to start without them).
    const bare: Record<string, unknown> = { __log() {}, __now: () => 0, __enter: () => 1 };
    new Function("globalThis", "window", "document", "process", "require", "module", text)(bare, undefined, undefined, undefined, undefined, undefined);
    expect(typeof bare.useState).toBe("function");
    expect(Object.keys(bare.React as object)).toEqual(expect.arrayContaining(["createElement", "Fragment", "useState", "useEffect"]));
  });

  it("the manifest's ABI lists are the built asset's: entry points, required bindings, hooks, capabilities", () => {
    const text = readFileSync(at("dist/guest-runtime.js"), "utf8");
    const abi = manifest.abi;
    expect(abi.abiVersion).toBe(ABI_VERSION);
    expect(GUEST_RUNTIME_INFO.abiVersion).toBe(ABI_VERSION);
    // Enumerated here, independently of the build script: evaluate the asset against a bare global.
    const required: Record<string, unknown> = { __log() {}, __now: () => 0, __enter: () => 1 };
    const store: Record<string, unknown> = { ...required };
    const read = new Set<string>();
    const bare = new Proxy(store, { get: (target, key) => (typeof key === "string" && (!(key in target) || target[key] === required[key]) && read.add(key), target[key as string]) });
    new Function("globalThis", text)(bare);
    expect(abi.requiredBindings).toEqual(Object.keys(required).sort());
    expect(abi.entryPoints.filter((e) => !e.required).map((e) => e.name)).toEqual(["__cellStats", "__delta", "__motion", "__reports"]);
    const own = Object.getOwnPropertyNames(store);
    const entries = own.filter((name) => name.startsWith("__") && typeof store[name] === "function" && !Object.getOwnPropertyDescriptor(store, name)!.writable);
    expect(abi.entryPoints.map((e) => e.name)).toEqual(entries.sort());
    // Every binding the script reads from the global is listed, and nothing else is.
    expect(abi.hostBindings).toEqual([...read].sort());
    // The web host injects exactly those, and calls only listed entry points.
    const host = readFileSync(at("src/sandbox.ts"), "utf8");
    expect([...new Set([...host.matchAll(/setProp\(ctx\.global, "([A-Za-z_]+)"/g)].map((m) => m[1]!))].sort()).toEqual(abi.hostBindings);
    const called = [...new Set([...host.matchAll(/call(?:Within)?\((?:STARTUP_BUDGET_MS, )?"(__\w+)"/g)].map((m) => m[1]!))].sort();
    expect(called).toEqual(entries);
    // Each entry point takes what the manifest says (read off the function's own text in the asset).
    for (const entry of abi.entryPoints) expect(text, entry.name).toContain(`entry("${entry.name}", function (${entry.params.join(", ")})`);
    // Hooks: listed means callable from a program and present on React; a stub is not listed as a hook.
    expect(abi.hooks).toEqual(own.filter((name) => /^use[A-Z]/.test(name) && name !== "useAction").sort());
    for (const hook of abi.hooks) expect((store.React as Record<string, unknown>)[hook], hook).toBe(store[hook]);
    expect(abi.capabilities).toMatchObject({ useState: "implemented", useSharedState: "implemented", useEffect: "implemented", useAction: "stub (throws UNSUPPORTED_CAPABILITY)", createContext: "absent", useContext: "absent", useLayoutEffect: "absent", useReducedMotion: "implemented" });
    expect(() => (store.useAction as () => void)()).toThrow(/UNSUPPORTED_CAPABILITY/);
    expect(readAbi(text)).toEqual(abi);
  });

  it("GUEST-ABI.md is the generated document of this asset", async () => {
    const doc = readFileSync(at("GUEST-ABI.md"), "utf8");
    expect(doc).toBe((await guestRuntime()).doc);
    expect(doc).toContain(manifest.sha256);
    for (const entry of manifest.abi.entryPoints) expect(doc, entry.name).toContain(`| \`${entry.name}\` |`);
    for (const binding of manifest.abi.hostBindings) expect(doc, binding).toContain(`- \`${binding}\`:`);
  });

  it("a block of the web host runs on it", () => {
    const block = createBlock(["Text"], { onLog() {}, onReply() {}, onOpenLink() {} }, {});
    block.load('exports.default = function A() { var s = useState(7); return h("Text", null, "n " + s[0]); };');
    expect(JSON.parse(block.render()).root[0]).toMatchObject({ t: "Text", c: ["n 7"] });
    block.dispose();
  });
});
