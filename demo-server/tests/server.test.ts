import { describe, expect, it } from "vitest";
import { ScriptedProvider } from "../src/providers";
import { createDemoServer } from "../src/server";

describe("demo-server", () => {
  it("handles auth, scripted streaming chat, and shared state updates", async () => {
    const server = createDemoServer({ provider: new ScriptedProvider(0, 64), accessToken: "secret-token" });
    const { url } = await server.listen(0);
    try {
      const health = await fetch(`${url}/api/health`).then((r) => r.json());
      expect(health).toEqual({ ok: true, provider: "scripted", model: null });

      const unauth = await fetch(`${url}/api/state`);
      expect(unauth.status).toBe(401);

      const headers = { Authorization: "Bearer secret-token", "Content-Type": "application/json" };
      const chatRes = await fetch(`${url}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "build a poll", designSystem: "pika" }),
      });
      expect(chatRes.status).toBe(202);

      await new Promise((r) => setTimeout(r, 80));
      const state = await fetch(`${url}/api/state`, { headers }).then((r) => r.json()) as {
        messages: { role: string; content: string; designSystem?: string }[];
      };
      expect(state.messages).toHaveLength(2);
      expect(state.messages[1]!.designSystem).toBe("pika");
      expect(state.messages[1]!.content).toContain("```sprout");
      expect(state.messages[1]!.content).toContain("LinearProgress");

      const saveRes = await fetch(`${url}/api/surfaces/m2-0/state`, {
        method: "POST",
        headers,
        body: JSON.stringify({ state: { votes: { Ramen: 5 } } }),
      });
      expect(saveRes.status).toBe(200);
      const after = await fetch(`${url}/api/state`, { headers }).then((r) => r.json()) as { surfaceStates: Record<string, unknown> };
      expect(after.surfaceStates["m2-0"]).toEqual({ votes: { Ramen: 5 } });
    } finally {
      await server.close();
    }
  });
});
