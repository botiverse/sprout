/// <reference types="node" />
// The canonical guest runtime asset (scripts/build-guest.mjs): dist/guest-runtime.js is
// byte for byte the script the web host evaluates, the manifest's digest is the file's,
// and the committed identity (src/guestRuntimeInfo.ts) is current.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { guestRuntime, writeGuestRuntime } from "../scripts/build-guest.mjs";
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
    expect(host.match(/evalCode\([^)]*"genui-runtime\.js"\)/g)).toEqual(['evalCode(GUEST_RUNTIME_SOURCE, "genui-runtime.js")']);
  });

  it("the committed identity (GUEST_RUNTIME_INFO) is current; the build is deterministic", async () => {
    expect(GUEST_RUNTIME_INFO).toEqual(manifest);
    const again = await guestRuntime();
    expect(again.manifest).toEqual(manifest);
    expect(again.info).toBe(readFileSync(at("src/guestRuntimeInfo.ts"), "utf8"));
  });

  it("is one self-contained script: it evaluates with nothing but the language's own globals", () => {
    const text = readFileSync(at("dist/guest-runtime.js"), "utf8");
    expect(/^\s*(import|export)\s/m.test(text)).toBe(false);
    // A bare object stands for the context's global: no DOM, no Node, no host function is
    // needed to evaluate the script (the host's functions are looked up when they are called).
    const bare: Record<string, unknown> = {};
    new Function("globalThis", "window", "document", "process", "require", "module", text)(bare, undefined, undefined, undefined, undefined, undefined);
    expect(typeof bare.useState).toBe("function");
    expect(Object.keys(bare.React as object)).toEqual(expect.arrayContaining(["createElement", "Fragment", "useState", "useEffect"]));
  });

  it("a block of the web host runs on it", () => {
    const block = createBlock(["Text"], { onLog() {}, onReply() {}, onOpenLink() {} }, {});
    block.load('exports.default = function A() { var s = useState(7); return h("Text", null, "n " + s[0]); };');
    expect(JSON.parse(block.render()).root[0]).toMatchObject({ t: "Text", c: ["n 7"] });
    block.dispose();
  });
});
