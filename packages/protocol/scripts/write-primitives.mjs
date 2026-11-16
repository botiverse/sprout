// Writes schema/genui.primitives.v1.json and schema/genui.primitives.v2.json from src/primitives.ts (after a build):
//   node scripts/write-primitives.mjs
// The file is the same data for implementations in other languages; tests/protocol.test.ts
// fails when the two differ.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PORTABLE_DEFAULTS, PORTABLE_DEFAULTS_2, PORTABLE_PRIMITIVES, PORTABLE_PRIMITIVES_2, PORTABLE_STYLE_RULES, PORTABLE_SVG_RULES, PORTABLE_UNITS, PRIMITIVES_VERSION, PROFILES, PROTOCOL, WEB_OPEN_EVENTS } from "../dist/index.js";

const schema = (file) => join(dirname(fileURLToPath(import.meta.url)), "../schema", file);
const body = (version, primitives, defaults) => ({
  $comment: `The portable primitives of genui.tree/1 (profile portable/1), version ${version}, and the default event list of web-open/1. Each primitive is a component entry of genui.catalog.v1.schema.json. Generated from packages/protocol/src/primitives.ts.`,
  protocol: PROTOCOL,
  version,
  profiles: PROFILES,
  primitives,
  defaults,
  units: PORTABLE_UNITS,
  styleRules: PORTABLE_STYLE_RULES,
  svgRules: PORTABLE_SVG_RULES,
  webOpenEvents: WEB_OPEN_EVENTS,
});
// /1 is written as it always was (its $comment too): the file of a version does not change.
const v1 = body(PRIMITIVES_VERSION, PORTABLE_PRIMITIVES, PORTABLE_DEFAULTS);
v1.$comment = "The portable primitives of genui.tree/1 (profile portable/1) and the default event list of web-open/1. Each primitive is a component entry of genui.catalog.v1.schema.json. Generated from packages/protocol/src/primitives.ts.";
for (const [file, content] of [["genui.primitives.v1.json", v1], ["genui.primitives.v2.json", body("portable-primitives/2", PORTABLE_PRIMITIVES_2, PORTABLE_DEFAULTS_2)]]) {
  writeFileSync(schema(file), JSON.stringify(content, null, 2) + "\n");
  console.log(schema(file));
}
