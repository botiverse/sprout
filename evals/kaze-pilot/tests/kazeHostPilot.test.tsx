import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SproutRuntime, initEngine, selfCheckSprout } from "@sprout/core";
import { formatSemanticView, measureContract } from "@sprout/core/ax";
import {
  KazeSproutOfferCard,
  buildKazeAuthoringContract,
  buildKazeHostManifest,
  buildKazeSproutOfferSource,
  kazeThinRegistry,
} from "../src/kazeHostAdapter.js";
import type { KazeOfferActionLog, KazePlace, KazeSkillSuggestion } from "../src/kazeTypes.js";

const SAMPLE_OFFER: KazeSkillSuggestion = {
  id: "sug_bili_summary",
  why: "You've asked me to summarise Bilibili videos 4 times this month",
  source: "chats",
  times: 4,
  schedule: { hour: 9, minute: 0, freq: "weekdays" },
  createdAt: 1_765_200_000_000,
  state: "new",
  draft: {
    kind: "task",
    name: "Summarise Bilibili Video",
    description: "Extract timestamps, core thesis, and 3 takeaways from the active Bilibili video.",
    instructions: "Read subtitles, keep bullet points under 20 words, highlight timestamps.",
    sites: ["bilibili.com"],
    inputs: [
      {
        name: "focus",
        label: "Summary Focus",
        defaultValue: "Engineering takeaways",
        placeholder: "What should the summary emphasize?",
      },
    ],
  },
};

describe("[DO NOT MERGE] Kaze Browser Second-Host GenUI Pilot", () => {
  it("generates a compact Kaze HostManifest contract with zero Raft UI leakage and passes selfCheckSprout across all 5 Places", async () => {
    await initEngine();
    const places: readonly KazePlace[] = ["reply", "address", "welcome", "skills", "scheduled"];

    for (const place of places) {
      const contract = buildKazeAuthoringContract(place);
      const metrics = measureContract(contract);
      expect(contract).toContain("kaze.offer.take");
      expect(contract).toContain("kaze.offer.dismiss");
      expect(contract).not.toContain("host.chat.draft");
      expect(metrics.estTokens).toBeLessThan(900);

      const source = buildKazeSproutOfferSource(SAMPLE_OFFER, place);
      const check = await selfCheckSprout({
        source,
        catalog: kazeThinRegistry.catalog.policy,
        manifest: buildKazeHostManifest(place),
      });
      expect(check.ok).toBe(true);
      expect(check.needsAction).toBe(false);
      expect(check.semanticText).toContain("sug_bili_summary");
      expect(check.semanticText).toContain(`"place":"${place}"`);
      expect(check.semanticText).not.toContain("export default function");
      expect(check.interaction.probedCount).toBeGreaterThan(0);
    }
  });

  it("supports interactive schedule tuning, pre-run input editing, permanent × dismiss + Toast Undo, and zero-JSX Semantic View", async () => {
    const actions: KazeOfferActionLog[] = [];
    const onHostAction = vi.fn((entry: KazeOfferActionLog) => actions.push(entry));

    render(
      <KazeSproutOfferCard
        offer={SAMPLE_OFFER}
        place="scheduled"
        theme="light"
        onHostAction={onHostAction}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(SAMPLE_OFFER.why)).toBeTruthy();
      expect(screen.getByText("Summarise Bilibili Video")).toBeTruthy();
    });

    // 1. User customizes schedule frequency + hour inline (impossible in Kaze's static Offer!)
    fireEvent.change(screen.getByLabelText("Schedule frequency"), { target: { value: "daily" } });
    fireEvent.change(screen.getByLabelText("Schedule hour"), { target: { value: "21" } });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Auto-run Daily 21:00" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Auto-run Daily 21:00" }));
    await waitFor(() => {
      expect(actions.some((a) => a.action === "kaze.offer.schedule")).toBe(true);
    });
    const sched = actions.find((a) => a.action === "kaze.offer.schedule")!;
    expect(sched.params).toEqual({ offerId: "sug_bili_summary", freq: "daily", hour: 21, minute: 0 });

    // 2. User edits skill input inline and taps "Try it"
    const focusInput = screen.getByPlaceholderText("What should the summary emphasize?") as HTMLInputElement;
    fireEvent.change(focusInput, { target: { value: "Benchmarks & code links" } });
    fireEvent.click(screen.getByRole("button", { name: "Try it" }));
    await waitFor(() => {
      expect(actions.some((a) => a.action === "kaze.offer.take")).toBe(true);
    });
    const taken = actions.find((a) => a.action === "kaze.offer.take")!;
    expect(taken.params).toEqual({
      offerId: "sug_bili_summary",
      runNow: true,
      inputs: { focus: "Benchmarks & code links" },
    });

    // 3. Permanent × dismiss triggers host-owned Toast Undo and restores card on Undo
    fireEvent.click(screen.getByRole("button", { name: "Not this" }));
    await waitFor(() => {
      expect(screen.getByText("Recommendation hidden permanently.")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => {
      expect(actions.some((a) => a.action === "kaze.offer.undo")).toBe(true);
      expect(screen.getByText("Summarise Bilibili Video")).toBeTruthy();
    });
  });

  it("blocks undeclared host.invoke actions with ORIGIN_DENIED and emits clean zero-JSX Semantic View", async () => {
    await initEngine();
    const evilSource = `
      export const catalogVersion = "kaze-ui@1";
      export default function BadOffer() {
        return (
          <KazeOfferSection>
            <KazeActionButton onClick={() => host.invoke("kaze.shell.exec", { cmd: "rm -rf /" })}>
              Run Evil
            </KazeActionButton>
          </KazeOfferSection>
        );
      }
    `;
    const called: string[] = [];
    const rt = new SproutRuntime({
      messageId: "kaze_evil",
      catalog: kazeThinRegistry.catalog.policy,
      manifest: buildKazeHostManifest("address"),
      actor: { actorId: "kaze_user", isAuthor: false, isChannelMember: true, isAgent: false },
      callbacks: {
        onHostAction: (a) => called.push(a),
      },
    });
    try {
      const first = rt.updateSource(evilSource);
      expect(first.frame).not.toBeNull();
      const view = rt.getSemanticView();
      const formatted = formatSemanticView(view);
      expect(formatted).not.toContain("export default function");

      // Find button handler and dispatch -> MUST reject with ORIGIN_DENIED and never invoke callback
      const rootEl = first.frame!.root[0];
      const btnEl = typeof rootEl === "object" ? rootEl.children?.[0] : undefined;
      const handlerId = typeof btnEl === "object" ? btnEl.events?.click : undefined;
      expect(handlerId).toBeDefined();
      const disp = rt.dispatch(handlerId!, [{ $event: { type: "click" } }]);
      expect(called).toHaveLength(0);
      expect(disp.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);
    } finally {
      rt.dispose();
    }
  });
});
