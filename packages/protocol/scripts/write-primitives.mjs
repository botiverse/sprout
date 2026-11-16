// Writes schema/genui.primitives.v1.json from src/primitives.ts (after a build):
//   node scripts/write-primitives.mjs
// The file is the same data for implementations in other languages; tests/protocol.test.ts
// fails when the two differ.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PORTABLE_DEFAULTS, PORTABLE_PRIMITIVES, PORTABLE_STYLE_RULES, PORTABLE_SVG_RULES, PORTABLE_UNITS, PRIMITIVES_VERSION, PROFILES, PROTOCOL, WEB_OPEN_EVENTS } from "../dist/index.js";

const out = join(dirname(fileURLToPath(import.meta.url)), "../schema/genui.primitives.v1.json");
const body = {
  $comment: "The portable primitives of genui.tree/1 (profile portable/1) and the default event list of web-open/1. Each primitive is a component entry of genui.catalog.v1.schema.json. Generated from packages/protocol/src/primitives.ts.",
  protocol: PROTOCOL,
  version: PRIMITIVES_VERSION,
  profiles: PROFILES,
  primitives: PORTABLE_PRIMITIVES,
  defaults: PORTABLE_DEFAULTS,
  units: PORTABLE_UNITS,
  styleRules: PORTABLE_STYLE_RULES,
  svgRules: PORTABLE_SVG_RULES,
  webOpenEvents: WEB_OPEN_EVENTS,
};
writeFileSync(out, JSON.stringify(body, null, 2) + "\n");
console.log(out);
