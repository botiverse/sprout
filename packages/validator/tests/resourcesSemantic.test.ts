import { describe, expect, it } from "vitest";
import type { Catalog, Profile } from "@genui/protocol";
import { validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";
import vectors from "../../protocol/vectors/resources-semantic.json";

// vectors/resources-semantic.json is hand-derived from the resource ruling (remote
// resources are denied unless the host's resolver returns a URL). Only what a case states is compared.
interface Case {
  name: string;
  profile: Profile;
  resolver: Record<string, string> | null;
  policy?: { origins?: string[]; httpOrigins?: string[]; blobs?: string[]; resourceBase?: string };
  publicClasses?: Record<string, string>;
  steps: { frame: unknown; expect: { codes: string[]; tree?: unknown } }[];
}

describe("resources-semantic.json (hand-derived)", () => {
  expect(vectors.handDerived).toBe(true);
  it.each((vectors.cases as unknown as Case[]).map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const asked: [string, string][] = [];
    const map = c.resolver;
    const resolveResource = map
      ? (url: string, kind: string): string | null => {
          asked.push([url, kind]);
          return Object.hasOwn(map, url) ? map[url]! : null;
        }
      : undefined;
    for (const step of c.steps) {
      const policy = c.policy ? { ...(c.policy.origins ? { origins: c.policy.origins } : {}), ...(c.policy.httpOrigins ? { httpOrigins: c.policy.httpOrigins } : {}), ...(c.policy.resourceBase ? { resourceBase: c.policy.resourceBase } : {}), ...(c.policy.blobs ? { ownsBlob: (url: string) => c.policy!.blobs!.includes(url) } : {}) } : undefined;
      const r = validateFrame(step.frame, catalog as unknown as Catalog, { idPrefix: "t-", profile: c.profile, ...(resolveResource ? { resolveResource } : {}), ...(policy ? { resourcePolicy: policy } : {}), ...(c.publicClasses ? { publicClasses: c.publicClasses } : {}) });
      expect(r.rejected).toBe(false);
      expect(r.diagnostics.map((d) => d.code).sort()).toEqual([...step.expect.codes].sort());
      if (step.expect.tree !== undefined) expect(r.tree).toEqual(step.expect.tree);
      // No URL of the program is in the tree unless it is inline, a link, or exactly what the resolver returned.
      const text = JSON.stringify(r.tree);
      for (const [url] of asked) if (!map || map[url] !== url) expect(text.includes(`"${url}"`), url).toBe(false);
    }
    // Only absolute http(s) URLs are ever shown to a resolver.
    for (const [url] of asked) expect(url).toMatch(/^https?:\/\//);
  });
});
