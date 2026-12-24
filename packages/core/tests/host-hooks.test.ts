import { beforeAll, describe, expect, it } from "vitest";
import { SproutRuntime, initEngine, toStaticTreeSnapshot } from "../src/index";
import { AUTHOR_ACTOR, TEST_COMPONENTS, findV2ByTag } from "./helpers";

beforeAll(async () => {
  await initEngine();
});

describe("@sprout-build/core host hooks", () => {
  it("frames and static snapshots carry the author-id scope prefix (idScope)", () => {
    const runtime = new SproutRuntime({
      messageId: "msg_id_scope",
      components: TEST_COMPONENTS,
      actor: AUTHOR_ACTOR,
      pool: null,
      scopeId: "sc_test_",
    });
    const res = runtime.updateSource(`export default function App() { return <p id="hero">x</p>; }`);
    const frame = res.frame!;
    expect(frame.idScope).toBe("sc_test_");
    const p = findV2ByTag(frame.root, "p")!;
    expect(p.props?.id).toBe("sc_test_hero");
    expect(toStaticTreeSnapshot(frame)?.idScope).toBe("sc_test_");
    runtime.dispose();
  });
});
