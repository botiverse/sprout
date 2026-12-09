/**
 * Shared zero-React VNode catalog policies for `@sprout/playground`.
 * Used identically by:
 * - Browser `<SproutView>` (`web/pikaCatalog.tsx`)
 * - Server-side pre-delivery `selfCheckSprout()` & auto-repair (`server/server.ts`)
 * - Authoring prompt component list (`server/providers.ts`)
 */
import { RAFT_UI_CATALOG_VERSION, RAFT_UI_V1_POLICY } from "@sprout/catalog-raft-ui/policy";
import type { VNodeCatalogPolicy } from "@sprout/protocol";

export type DesignSystemId = "raft-ui" | "pika" | "open";

export const PIKA_COMPONENT_NAMES = [
  "Card",
  "Button",
  "ButtonGroup",
  "Badge",
  "Tag",
  "Banner",
  "Input",
  "Checkbox",
  "Switch",
  "Slider",
  "Tabs",
  "TabsList",
  "Tab",
  "TabPanel",
  "LinearProgress",
  "CircularProgress",
  "Separator",
  "Heading",
  "Text",
  "Paragraph",
  "Flex",
  "Row",
  "Stack",
  "Grid",
  "Avatar",
  "Rate",
  "Empty",
  "Link",
  "Code",
  "Kbd",
] as const;

export const HOST_SECRET_INPUT_POLICY_SHARED = {
  name: "string",
  label: "string",
  placeholder: "string",
  helperText: "string",
  required: "boolean",
  disabled: "boolean",
  $forbidEvents: true,
  $forbidAuthorStyle: true,
  $forbidFormAncestor: true,
} as const;

export const PIKA_V2_POLICY: VNodeCatalogPolicy = {
  Card: {
    title: "string",
    size: { enum: ["small", "medium", "large", "huge"] },
    embedded: "boolean",
    bordered: "boolean",
    hoverable: "boolean",
    segmented: "boolean",
  },
  Button: {
    type: {
      enum: [
        "default",
        "tertiary",
        "primary",
        "accent",
        "info",
        "success",
        "warning",
        "error",
        "button",
        "submit",
        "reset",
      ],
    },
    variant: { enum: ["default", "primary", "secondary", "outline", "ghost", "accent", "destructive", "danger"] },
    attrType: { enum: ["button", "submit", "reset"] },
    size: { enum: ["tiny", "small", "medium", "large", "xs", "sm", "md", "lg"] },
    secondary: "boolean",
    tertiary: "boolean",
    quaternary: "boolean",
    ghost: "boolean",
    dashed: "boolean",
    text: "boolean",
    round: "boolean",
    circle: "boolean",
    block: "boolean",
    strong: "boolean",
    loading: "boolean",
    disabled: "boolean",
  },
  ButtonGroup: { size: { enum: ["tiny", "small", "medium", "large"] }, vertical: "boolean" },
  Badge: {
    value: "json",
    max: "number",
    type: { enum: ["default", "primary", "accent", "info", "success", "warning", "error"] },
    dot: "boolean",
    processing: "boolean",
    showZero: "boolean",
  },
  Tag: {
    type: { enum: ["default", "primary", "accent", "info", "success", "warning", "error"] },
    size: { enum: ["tiny", "small", "medium", "large"] },
    bordered: "boolean",
    round: "boolean",
    strong: "boolean",
    disabled: "boolean",
  },
  Banner: {
    type: { enum: ["default", "info", "success", "warning", "error"] },
    title: "string",
    bordered: "boolean",
    showIcon: "boolean",
  },
  Input: {
    value: "string",
    defaultValue: "string",
    placeholder: "string",
    disabled: "boolean",
    clearable: "boolean",
    round: "boolean",
    // P0-17: NEVER allowlist `type="password"` on untrusted inputs; secrets use `<HostSecretInput>`.
    type: { enum: ["text", "textarea"] },
    status: { enum: ["success", "warning", "error"] },
    size: { enum: ["tiny", "small", "medium", "large"] },
  },
  Checkbox: {
    checked: "boolean",
    defaultChecked: "boolean",
    value: "boolean",
    label: "string",
    indeterminate: "boolean",
    disabled: "boolean",
    size: { enum: ["small", "medium", "large"] },
  },
  Switch: {
    value: "boolean",
    checked: "boolean",
    defaultValue: "boolean",
    disabled: "boolean",
    loading: "boolean",
    round: "boolean",
    size: { enum: ["small", "medium", "large"] },
  },
  Slider: {
    value: "number",
    defaultValue: "number",
    min: "number",
    max: "number",
    step: "number",
    disabled: "boolean",
    tooltip: "boolean",
    vertical: "boolean",
    reverse: "boolean",
  },
  Tabs: {
    value: "string",
    defaultValue: "string",
    type: { enum: ["soft", "line", "card"] },
    size: { enum: ["small", "medium", "large"] },
    placement: { enum: ["top", "bottom", "left", "right"] },
  },
  TabsList: {
    justify: { enum: ["start", "center", "end", "space-between", "stretch"] },
  },
  Tab: { value: "string", disabled: "boolean" },
  TabPanel: { value: "string", keepMounted: "boolean" },
  LinearProgress: {
    percentage: "number",
    status: { enum: ["default", "info", "success", "warning", "error"] },
    processing: "boolean",
    showIndicator: "boolean",
    indicatorPlacement: { enum: ["inside", "outside"] },
    height: "number",
  },
  CircularProgress: {
    percentage: "number",
    status: { enum: ["default", "info", "success", "warning", "error"] },
    showIndicator: "boolean",
    size: "number",
    strokeWidth: "number",
    mini: "boolean",
    miniShape: { enum: ["ring", "pie"] },
  },
  Separator: {
    orientation: { enum: ["horizontal", "vertical"] },
    vertical: "boolean",
    dashed: "boolean",
    decorative: "boolean",
    labelPlacement: { enum: ["left", "center", "right"] },
  },
  Heading: {
    level: "number",
    prefix: { enum: ["bar"] },
    alignText: "boolean",
    type: { enum: ["default", "primary", "info", "success", "warning", "error"] },
  },
  Text: {
    strong: "boolean",
    depth: "number",
    code: "boolean",
    italic: "boolean",
    underline: "boolean",
    delete: "boolean",
    size: { enum: ["tiny", "small", "medium", "large", "xs", "sm", "md", "lg"] },
    type: { enum: ["default", "primary", "info", "success", "warning", "error"] },
  },
  Paragraph: { depth: "number" },
  Flex: {
    vertical: "boolean",
    inline: "boolean",
    reverse: "boolean",
    wrap: "boolean",
    size: { enum: ["small", "medium", "large"] },
    justify: {
      enum: [
        "start",
        "end",
        "center",
        "flex-start",
        "flex-end",
        "space-between",
        "space-around",
        "space-evenly",
        "between",
        "around",
      ],
    },
    align: { enum: ["start", "end", "center", "baseline", "stretch", "flex-start", "flex-end"] },
  },
  Row: {
    gap: { enum: ["xs", "sm", "md", "lg", "small", "medium", "large"] },
    size: { enum: ["xs", "sm", "md", "lg", "small", "medium", "large"] },
    justify: {
      enum: [
        "start",
        "end",
        "center",
        "flex-start",
        "flex-end",
        "space-between",
        "space-around",
        "space-evenly",
        "between",
        "around",
      ],
    },
    align: { enum: ["start", "end", "center", "baseline", "stretch", "flex-start", "flex-end"] },
  },
  Stack: {
    gap: { enum: ["xs", "sm", "md", "lg", "small", "medium", "large"] },
    size: { enum: ["xs", "sm", "md", "lg", "small", "medium", "large"] },
    align: { enum: ["start", "end", "center", "baseline", "stretch", "flex-start", "flex-end"] },
  },
  Grid: { cols: "number", xGap: "number", yGap: "number" },
  Avatar: { size: { enum: ["small", "medium", "large"] }, round: "boolean", bordered: "boolean", alt: "string" },
  Rate: {
    value: "number",
    defaultValue: "number",
    count: "number",
    allowHalf: "boolean",
    clearable: "boolean",
    readonly: "boolean",
    disabled: "boolean",
    size: { enum: ["small", "medium", "large"] },
  },
  Empty: {
    description: "string",
    title: "string",
    size: { enum: ["tiny", "small", "medium", "large", "huge"] },
    showIcon: "boolean",
    showDescription: "boolean",
  },
  Link: {
    href: "url",
    type: { enum: ["primary", "neutral"] },
    underline: { enum: ["auto", "hover", "always", "none"] },
    variant: { enum: ["plain", "marker", "wave", "line"] },
    color: { enum: ["yellow", "blue", "green", "pink"] },
  },
  Code: {
    code: "string",
    language: "string",
    inline: "boolean",
    copyable: "boolean",
    showLineNumbers: "boolean",
    wordWrap: "boolean",
    trim: "boolean",
  },
  Kbd: {
    keys: { arrayOf: "string" },
    separator: "string",
    size: { enum: ["small", "medium"] },
  },
};

export function getSelfCheckCatalogForDs(ds: DesignSystemId): {
  readonly catalog: VNodeCatalogPolicy;
  readonly catalogVersion: string;
} {
  if (ds === "pika") {
    return {
      catalogVersion: "pika@1",
      catalog: { ...PIKA_V2_POLICY, HostSecretInput: HOST_SECRET_INPUT_POLICY_SHARED },
    };
  }
  if (ds === "open") {
    return {
      catalogVersion: "open@1",
      catalog: { HostSecretInput: HOST_SECRET_INPUT_POLICY_SHARED },
    };
  }
  return {
    catalogVersion: RAFT_UI_CATALOG_VERSION,
    catalog: { ...RAFT_UI_V1_POLICY, HostSecretInput: HOST_SECRET_INPUT_POLICY_SHARED },
  };
}
