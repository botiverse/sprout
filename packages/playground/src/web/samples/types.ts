import type { DesignSystemId } from "../hostRegistries";

export interface DemoSample {
  id: string;
  title: string;
  description: string;
  designSystem: DesignSystemId;
  source: string;
}
