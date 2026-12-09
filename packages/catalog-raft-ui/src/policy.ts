/**
 * Versioned Tier 1 VNode catalog policy for `raft-ui@1` (ZERO React / DOM dependencies).
 * Safe to import in servers, compilers, workers, and `@sprout/core` `SproutRuntime`.
 */
import type { VNodeCatalogPolicy, VNodePropSchema } from "@sprout/protocol";

export const RAFT_UI_CATALOG_VERSION = "raft-ui@1" as const;

const GAP_SCHEMA: VNodePropSchema = { enum: ["none", "xs", "sm", "md", "lg"] };
const ALIGN_SCHEMA: VNodePropSchema = { enum: ["start", "center", "end", "stretch"] };
const JUSTIFY_SCHEMA: VNodePropSchema = { enum: ["start", "center", "end", "between"] };
const STACK_BELOW_SCHEMA: VNodePropSchema = { enum: ["xs", "sm", "md"] };
const OVERLAY_SIDE_SCHEMA: VNodePropSchema = { enum: ["top", "right", "bottom", "left"] };
const OVERLAY_ALIGN_SCHEMA: VNodePropSchema = { enum: ["start", "center", "end"] };

const BUTTON_VARIANT_SCHEMA: VNodePropSchema = {
  enum: [
    "primary",
    "accent",
    "default",
    "outline",
    "ghost",
    "muted",
    "information",
    "success",
    "warning",
    "danger",
    "danger-secondary",
    "danger-outline",
  ],
};

const BADGE_VARIANT_SCHEMA: VNodePropSchema = {
  enum: [
    "default",
    "primary",
    "you",
    "busy",
    "information",
    "muted",
    "accent",
    "success",
    "warning",
    "danger",
  ],
};

const STATUS_VARIANT_SCHEMA: VNodePropSchema = {
  enum: [
    "default",
    "primary",
    "information",
    "muted",
    "accent",
    "success",
    "warning",
    "danger",
  ],
};

const PROGRESS_VARIANT_SCHEMA: VNodePropSchema = {
  enum: ["primary", "information", "accent", "success", "warning", "danger"],
};

const SIZE_SM_LG_SCHEMA: VNodePropSchema = { enum: ["sm", "md", "lg"] };
const SIZE_XS_LG_SCHEMA: VNodePropSchema = { enum: ["xs", "sm", "md", "lg"] };

/**
 * Strict fail-closed prop policy for `raft-ui@1`.
 * Every prop NOT declared here (including `style`, `className`, `dangerouslySetInnerHTML`)
 * is rejected by `@sprout/protocol`'s `validateVNodeTree` and `@sprout/core`'s `sanitizeV2Frame`.
 */
export const RAFT_UI_V1_POLICY: VNodeCatalogPolicy = {
  // Layout primitives (container-responsive via `@container sprout-card`)
  Stack: {
    gap: GAP_SCHEMA,
    align: ALIGN_SCHEMA,
    padding: GAP_SCHEMA,
    "data-testid": "string",
  },
  Row: {
    gap: GAP_SCHEMA,
    align: ALIGN_SCHEMA,
    justify: JUSTIFY_SCHEMA,
    wrap: "boolean",
    stackBelow: STACK_BELOW_SCHEMA,
    "data-testid": "string",
  },
  Grid: {
    columns: "number",
    gap: GAP_SCHEMA,
    minItemWidth: "number",
    "data-testid": "string",
  },
  Box: {
    padding: GAP_SCHEMA,
    surface: { enum: ["transparent", "raised", "subtle"] },
    bordered: "boolean",
    clip: "boolean",
    "data-testid": "string",
  },
  Divider: {
    orientation: { enum: ["horizontal", "vertical"] },
  },
  Separator: {
    orientation: { enum: ["horizontal", "vertical"] },
  },

  // Typography & Display
  Text: {
    size: { enum: ["xs", "sm", "body", "lg"] },
    tone: { enum: ["default", "muted", "success", "warning", "danger"] },
    weight: { enum: ["regular", "medium", "semibold", "bold"] },
    mono: "boolean",
    truncate: "boolean",
    "data-testid": "string",
  },
  Heading: {
    level: "number",
    "data-testid": "string",
  },
  Badge: {
    variant: BADGE_VARIANT_SCHEMA,
    appearance: { enum: ["solid", "soft", "outline"] },
    "data-testid": "string",
  },
  Status: {
    variant: STATUS_VARIANT_SCHEMA,
    presence: { enum: ["online", "busy", "error", "offline", "external"] },
    size: SIZE_XS_LG_SCHEMA,
    label: "string",
    "aria-label": "string",
    "data-testid": "string",
  },
  Avatar: {
    name: "string",
    size: { enum: ["3xs", "2xs", "xs", "sm", "md", "lg", "xl"] },
    type: { enum: ["human", "agent", "server"] },
    "data-testid": "string",
  },
  Banner: {
    status: { enum: ["default", "info", "success", "warning", "destructive"] },
    size: SIZE_SM_LG_SCHEMA,
    title: "string",
    description: "string",
    "data-testid": "string",
  },
  EmptyState: {
    title: "string",
    description: "string",
    "data-testid": "string",
  },
  Progress: {
    value: "number",
    max: "number",
    label: "string",
    showValue: "boolean",
    variant: PROGRESS_VARIANT_SCHEMA,
    size: SIZE_SM_LG_SCHEMA,
    "data-testid": "string",
  },
  Skeleton: {
    variant: { enum: ["line", "block", "circle"] },
  },
  Spinner: {
    size: SIZE_XS_LG_SCHEMA,
  },
  Link: {
    href: "url",
    variant: { enum: ["muted", "strong"] },
    "aria-label": "string",
    "data-testid": "string",
  },

  // Structured Containers & Data Display
  Card: { "data-testid": "string" },
  CardHeader: { "data-testid": "string" },
  CardTitle: { "data-testid": "string" },
  CardDescription: { "data-testid": "string" },
  CardContent: { "data-testid": "string" },
  CardFooter: { "data-testid": "string" },
  Table: { "data-testid": "string" },
  TableHeader: { $ancestor: ["Table"], "data-testid": "string" },
  TableBody: { $ancestor: ["Table"], "data-testid": "string" },
  TableRow: { $ancestor: ["Table"], "data-testid": "string" },
  TableHead: { $parent: ["TableRow"], $ancestor: ["TableRow"], align: { enum: ["left", "right"] }, "data-testid": "string" },
  TableCell: { $parent: ["TableRow"], $ancestor: ["TableRow"], align: { enum: ["left", "right"] }, "data-testid": "string" },
  DescriptionList: {
    direction: { enum: ["vertical", "horizontal", "inline"] },
    "data-testid": "string",
  },
  DescriptionItem: {
    term: "string",
    detail: "string",
    "data-testid": "string",
  },

  // Interactive Controls
  Button: {
    type: { enum: ["button", "submit", "reset"] },
    variant: BUTTON_VARIANT_SCHEMA,
    size: { enum: ["xs", "sm", "md", "lg", "xl"] },
    disabled: "boolean",
    "aria-label": "string",
    "data-testid": "string",
  },
  Input: {
    label: "string",
    value: "string",
    placeholder: "string",
    type: { enum: ["text", "search", "email", "url", "number"] },
    disabled: "boolean",
    maxLength: "number",
    "aria-label": "string",
    "data-testid": "string",
  },
  Textarea: {
    label: "string",
    value: "string",
    placeholder: "string",
    rows: "number",
    disabled: "boolean",
    maxLength: "number",
    "aria-label": "string",
    "data-testid": "string",
  },
  Checkbox: {
    label: "string",
    checked: "boolean",
    disabled: "boolean",
    shape: { enum: ["square", "circle"] },
    "aria-label": "string",
    "data-testid": "string",
  },
  Switch: {
    label: "string",
    checked: "boolean",
    disabled: "boolean",
    "aria-label": "string",
    "data-testid": "string",
  },
  RadioGroup: {
    value: "string",
    defaultValue: "string",
    disabled: "boolean",
    "aria-label": "string",
    "data-testid": "string",
  },
  RadioItem: {
    $ancestor: ["RadioGroup"],
    value: "string",
    label: "string",
    disabled: "boolean",
    "data-testid": "string",
  },
  SegmentedControl: {
    value: "string",
    defaultValue: "string",
    disabled: "boolean",
    "aria-label": "string",
    "data-testid": "string",
  },
  SegmentedItem: {
    $ancestor: ["SegmentedControl"],
    value: "string",
    label: "string",
    count: "number",
    disabled: "boolean",
    "data-testid": "string",
  },
  Select: {
    $children: ["SelectItem"],
    $slots: [],
    label: "string",
    value: "string",
    placeholder: "string",
    disabled: "boolean",
    options: { arrayOf: "string" },
    "aria-label": "string",
    "data-testid": "string",
  },
  SelectItem: {
    $parent: ["Select"],
    $ancestor: ["Select"],
    $children: ["$text"],
    $slots: [],
    value: "string",
    label: "string",
    disabled: "boolean",
  },
  Tabs: {
    value: "string",
    defaultValue: "string",
    "data-testid": "string",
  },
  TabsList: {
    $parent: ["Tabs"],
    $ancestor: ["Tabs"],
    variant: { enum: ["default", "underline"] },
    "data-testid": "string",
  },
  TabsTab: {
    $parent: ["TabsList"],
    $ancestor: ["TabsList"],
    value: "string",
    disabled: "boolean",
    "data-testid": "string",
  },
  TabsPanel: {
    $parent: ["Tabs"],
    $ancestor: ["Tabs"],
    value: "string",
    "data-testid": "string",
  },

  // Native Host Overlays (mount into Base UI Portals via named `slots`)
  // Per raft-design#1608: cards cannot open modal Dialogs; Tooltip is plain text only;
  // Popover is item-sized (<=400px, <=50vh) with a host-owned sourceFooter.
  Tooltip: {
    $slots: ["trigger"],
    content: "string",
    side: OVERLAY_SIDE_SCHEMA,
    align: OVERLAY_ALIGN_SCHEMA,
    "data-testid": "string",
  },
  Popover: {
    $slots: ["trigger", "content"],
    title: "string",
    description: "string",
    side: OVERLAY_SIDE_SCHEMA,
    align: OVERLAY_ALIGN_SCHEMA,
    "data-testid": "string",
  },
};

export const RAFT_UI_V1_COMPONENT_NAMES: readonly string[] = Object.keys(RAFT_UI_V1_POLICY);
