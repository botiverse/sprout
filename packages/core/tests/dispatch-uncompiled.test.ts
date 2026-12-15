import { beforeAll, describe, expect, it } from "vitest";
import type { ActorIdentity } from "@sprout-build/protocol";
import { SandboxPool, SproutRuntime, initEngine } from "../src/index";

const VIEWER: ActorIdentity = {
  actorId: "u_viewer",
  isAuthor: false,
  isChannelMember: true,
  isAgent: false,
};

beforeAll(async () => {
  await initEngine();
});

describe("@sprout-build/core dispatch on uncompiled or disposed runtime", () => {
  it("returns an explicit RUNTIME_ERROR instead of silently succeeding before updateSource()", () => {
    const pool = new SandboxPool({ maxActive: 4 });
    const rt = new SproutRuntime({
      messageId: "msg_uncompiled",
      actor: VIEWER,
      pool,
    });

    const res = rt.dispatch("n0:r:click", [{ $event: { isTrusted: true, type: "click" } }]);

    expect(res.frame).toBeNull();
    expect(res.replayed).toBe(false);
    expect(res.error?.code).toBe("RUNTIME_ERROR");
    expect(res.diagnostics.length).toBeGreaterThan(0);
    expect(res.diagnostics[0]?.code).toBe("RUNTIME_ERROR");

    rt.dispose();
  });

  it("returns an explicit RUNTIME_ERROR instead of silently succeeding after dispose()", () => {
    const pool = new SandboxPool({ maxActive: 4 });
    const rt = new SproutRuntime({
      messageId: "msg_disposed",
      actor: VIEWER,
      pool,
    });

    const init = rt.updateSource(`
      export default function Counter() {
        const [n, setN] = useState(0);
        return <button onClick={() => setN((v) => v + 1)}>Count {n}</button>;
      }
    `);
    expect(init.frame).not.toBeNull();
    const clickHandler = (init.frame!.root[0] as { events?: { click?: string } }).events?.click;
    expect(clickHandler).toBeTruthy();

    rt.dispose();

    const res = rt.dispatch(clickHandler!, [{ $event: { isTrusted: true, type: "click" } }]);

    expect(res.frame).toBeNull();
    expect(res.replayed).toBe(false);
    expect(res.error?.code).toBe("RUNTIME_ERROR");
    expect(res.diagnostics.length).toBeGreaterThan(0);
    expect(res.diagnostics[0]?.code).toBe("RUNTIME_ERROR");
  });
});
