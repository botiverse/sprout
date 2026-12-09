import { BASIC_DEMO_SAMPLES } from "./samples/basicSamples";
import { RICH_DEMO_SAMPLES } from "./samples/richSamples";
import type { DemoSample } from "./samples/types";

export type { DemoSample };

export const DEMO_SAMPLES: DemoSample[] = [...BASIC_DEMO_SAMPLES, ...RICH_DEMO_SAMPLES];
