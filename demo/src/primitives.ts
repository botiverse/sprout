/**
 * The version of the portable primitives every surface of this demo is drawn with: the
 * host's choice (demo-server wire.ts, HOST_PRIMITIVES_VERSION), the same one the agent's
 * guide is written for (demo-server systemPrompt.ts). Both pages take it from here, so a
 * surface can not be mounted with another one by accident.
 *
 * Checked when the page loads: a version this build's React renderer does not draw would
 * make every block refuse its configuration (UNSUPPORTED_CAPABILITY) one by one; that is
 * a mistake of the build, said once and at once.
 */
import { RENDERER_PRIMITIVES_VERSIONS } from "@genui/renderer-react";
import { HOST_PRIMITIVES_VERSION } from "../../demo-server/src/wire";

if (!RENDERER_PRIMITIVES_VERSIONS.includes(HOST_PRIMITIVES_VERSION)) {
  throw new Error(`the demo is set to draw ${HOST_PRIMITIVES_VERSION}, which this React renderer does not draw (it draws ${RENDERER_PRIMITIVES_VERSIONS.join(", ")})`);
}

export const PRIMITIVES = HOST_PRIMITIVES_VERSION;
