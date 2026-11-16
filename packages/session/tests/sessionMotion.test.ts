// The reducedMotion ruling in the session: the guest's requestAnimationFrame queue is a
// pausable animation queue, useReducedMotion() reads the host's trusted policy, a change
// renders at once, timers are not touched, and nothing is replayed afterwards.
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Prepared } from "../src/index";
import { allText, click, codes, fakeHost, feed, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

// A spinner driven by frame callbacks, a clock driven by an interval, and a static pose.
const SOURCE = `export default function A() {
  const reduce = useReducedMotion();
  const [frames, setFrames] = useState(0);
  const [ticks, setTicks] = useState(0);
  const [n, setN] = useSharedState("n", 0);
  useEffect(() => {
    let id = requestAnimationFrame(function step() { setFrames((v) => v + 1); id = requestAnimationFrame(step); });
    const timer = setInterval(() => setTicks((v) => v + 1), 100);
    return () => { cancelAnimationFrame(id); clearInterval(timer); };
  }, []);
  return <Stack><Text>{reduce ? "still" : "moving"} frames {frames} ticks {ticks} n {n} </Text><Button onClick={() => setN(n + 1)}>save</Button></Stack>;
}
`;

describe("reduced motion", () => {
  it("frame callbacks pause and are not replayed; an interval goes on; the hook's value arrives in the same call as the change", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now }, initialState: { revision: 1, state: { n: 0 } } });
    expect(surface.capabilities().reducedMotion).toBe(true);
    surface.setSource({ revision: 1, finished: true, source: SOURCE });
    expect(allText(surface.current()!.tree)).toBe("moving frames 0 ticks 0 n 0 save");
    expect(surface.schedule().frame).toBe(true);
    host.advance(16);
    expect(allText(surface.tick().frame!.tree)).toBe("moving frames 1 ticks 0 n 0 save");

    // The host's policy changes: one result, with the static pose. No effect leaves.
    const reduced = surface.setVisibility({ reducedMotion: true });
    expect(reduced).toMatchObject({ changed: true, effects: [], diagnostics: [] });
    expect(allText(reduced.frame!.tree)).toBe("still frames 1 ticks 0 n 0 save");
    // The queue has a callback waiting, and the surface asks for no frame.
    expect(surface.schedule().frame).toBe(false);
    for (let i = 0; i < 20; i++) {
      host.advance(16);
      surface.tick();
    }
    // 320 ms: three interval ticks, not one frame callback.
    expect(allText(surface.current()!.tree)).toBe("still frames 1 ticks 3 n 0 save");
    // Ordinary state updates still draw, and an event still saves.
    const saved = click(surface, "save");
    expect([saved.effects.map((e) => e.type), codes(saved)]).toEqual([["proposeState"], []]);
    expect(allText(surface.current()!.tree)).toBe("still frames 1 ticks 3 n 1 save");
    // The same policy again: nothing.
    expect(surface.setVisibility({ reducedMotion: true })).toMatchObject({ changed: false });

    // Motion comes back: the waiting callback runs ONCE at the next frame; the 20 missed frames are not made up.
    const back = surface.setVisibility({ reducedMotion: false });
    expect(allText(back.frame!.tree)).toBe("moving frames 1 ticks 3 n 1 save");
    expect(surface.schedule().frame).toBe(true);
    host.advance(16);
    expect(allText(surface.tick().frame!.tree)).toBe("moving frames 2 ticks 3 n 1 save");
    surface.dispose();
  });

  it("a surface that is reduced before its source arrives, and the new instance of a finish, start reduced", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now } });
    expect(surface.setVisibility({ reducedMotion: true })).toMatchObject({ changed: false, diagnostics: [] });
    feed(surface, SOURCE, 64);
    expect(allText(surface.current()!.tree)).toContain("still frames 0");
    // The finish runs the strict program in a NEW guest instance: it is told the policy too.
    const end = surface.finishSource({ revision: 1 });
    expect(end.status).toBe("ready");
    expect(allText(surface.current()!.tree)).toContain("still frames 0");
    expect(surface.schedule().frame).toBe(false);
    host.advance(50);
    surface.tick();
    expect(allText(surface.current()!.tree)).toContain("still frames 0");
    surface.dispose();
  });

  it("hidden and reduced are separate: a hidden surface runs nothing at all; a visible reduced one runs timers", () => {
    const host = fakeHost();
    const surface = surfaceOf(prepared, { host: { now: host.now } });
    surface.setSource({ revision: 1, finished: true, source: SOURCE });
    surface.setVisibility({ reducedMotion: true, visible: false });
    host.advance(500);
    expect(codes(surface.tick())).toEqual(["NOT_VISIBLE"]);
    expect(allText(surface.current()!.tree)).toContain("still frames 0 ticks 0");
    surface.setVisibility({ visible: true });
    host.advance(100);
    surface.tick();
    // Back: one overdue interval call (not five), still no frame callback.
    expect(allText(surface.current()!.tree)).toContain("still frames 0 ticks 1");
    surface.dispose();
  });
});
