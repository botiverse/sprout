/**
 * Multi-design-system V2 catalogs for @sprout/playground:
 * - Raft Design (`raft-ui@1`, from `@sprout/catalog-raft-ui`)
 * - Pika (`pika@1`, wrapping `@pika-lab/react`, strictly `.p-*` / `--p-*` scoped)
 * - Free HTML / CSS (`open@1`, empty component policy — pure allowlisted HTML/CSS/SVG)
 */
import "@pika-lab/react/pika.css";
import type { CSSProperties, ReactNode } from "react";
import {
  Avatar,
  Badge,
  Banner,
  Button,
  ButtonGroup,
  Card,
  Checkbox,
  CircularProgress,
  Code,
  ConfigProvider,
  Empty,
  Flex,
  Grid,
  Heading,
  Input,
  Kbd,
  LinearProgress,
  Link,
  Paragraph,
  Rate,
  Separator,
  Slider,
  Switch,
  Tab,
  TabPanel,
  Tabs,
  TabsList,
  Text,
} from "@pika-lab/react";
import { RAFT_UI_V1_CATALOG } from "@sprout/catalog-raft-ui";
import type { VNodeCatalogPolicy } from "@sprout/protocol";
import { useSproutSurface } from "@sprout/react/static";
import type { SproutCatalog, V2ComponentMap } from "@sprout/react/static";

export type DesignSystemId = "raft-ui" | "pika" | "open";

export const DESIGN_SYSTEM_META: Readonly<Record<DesignSystemId, { label: string; subtitle: string; badge: string }>> = {
  "raft-ui": {
    label: "Raft Design",
    subtitle: "@botiverse/raft-ui + free HTML/CSS/SVG",
    badge: "Raft Design",
  },
  pika: {
    label: "Pika",
    subtitle: "@pika-lab/react + free HTML/CSS/SVG",
    badge: "Pika",
  },
  open: {
    label: "Free HTML / CSS",
    subtitle: "No component library — pure HTML, CSS & SVG",
    badge: "Free HTML/CSS",
  },
};

const PIKA_THEME_BRIDGE: CSSProperties = {
  // Map Pika's semantic tokens onto --sprout-* so custom HTML/CSS blends seamlessly inside a Pika host.
  ["--sprout-fg" as string]: "var(--pw-alias-label-primary, #18181b)",
  ["--sprout-fg-muted" as string]: "var(--pw-alias-label-secondary, #71717a)",
  ["--sprout-bg" as string]: "var(--pw-alias-bg-card, #ffffff)",
  ["--sprout-bg-raised" as string]: "var(--pw-alias-surface-neutral, #f4f4f5)",
  ["--sprout-border" as string]: "var(--pw-alias-border-neutral, #e4e4e7)",
  ["--sprout-accent" as string]: "var(--pw-alias-fill-primary, #18a058)",
  ["--sprout-success" as string]: "var(--pw-alias-fill-success, #18a058)",
  ["--sprout-warning" as string]: "var(--pw-alias-fill-warning, #f0a020)",
  ["--sprout-danger" as string]: "var(--pw-alias-fill-error, #d03050)",
};

export function PikaSurfaceHost({ children }: { children: ReactNode }): ReactNode {
  return (
    <ConfigProvider>
      <div className="sprout-pika-host" style={PIKA_THEME_BRIDGE}>
        {children}
      </div>
    </ConfigProvider>
  );
}

// oxlint-disable-next-line typescript/no-explicit-any -- Dynamic props from sandboxed guest JSX.
type P = Record<string, any>;

const GAP_MAP: Record<string, "small" | "medium" | "large"> = {
  xs: "small",
  sm: "small",
  md: "medium",
  lg: "large",
  small: "small",
  medium: "medium",
  large: "large",
};

const JUSTIFY_MAP: Record<string, "flex-start" | "flex-end" | "center" | "space-between" | "space-around"> = {
  start: "flex-start",
  end: "flex-end",
  center: "center",
  between: "space-between",
  around: "space-around",
  "flex-start": "flex-start",
  "flex-end": "flex-end",
  "space-between": "space-between",
  "space-around": "space-around",
};

const BTN_SIZE: Record<string, "tiny" | "small" | "medium" | "large"> = {
  xs: "tiny",
  sm: "small",
  md: "medium",
  lg: "large",
  tiny: "tiny",
  small: "small",
  medium: "medium",
  large: "large",
};

function PikaButton({ variant, type, attrType, size, onClick, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  const htmlButtonType =
    attrType ??
    (type === "submit" || type === "reset" || type === "button" ? type : "button");
  const visualType =
    type && type !== "submit" && type !== "reset" && type !== "button"
      ? type
      : variant === "primary"
        ? "primary"
        : variant === "destructive" || variant === "danger"
          ? "error"
          : variant === "accent"
            ? "accent"
            : "default";
  const secondary = rest.secondary ?? variant === "secondary";
  const ghost = rest.ghost ?? (variant === "outline" || variant === "ghost");
  return (
    <Button
      {...rest}
      attrType={htmlButtonType}
      type={visualType}
      secondary={secondary}
      ghost={ghost}
      size={BTN_SIZE[String(size ?? "medium")] ?? "medium"}
      disabled={Boolean(disabled) || readOnly}
      onClick={readOnly || !onClick ? undefined : () => onClick({ $event: { type: "click" } })}
    />
  );
}

function PikaInput({ value, onUpdateValue, onValueChange, onChange, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Input
      {...rest}
      value={value ?? ""}
      disabled={Boolean(disabled) || readOnly}
      onUpdateValue={(next: string) => {
        if (readOnly) return;
        onUpdateValue?.(next);
        onValueChange?.(next);
        onChange?.({ $event: { type: "change", value: next } });
      }}
    />
  );
}

function PikaSwitch({ value, checked, onUpdateValue, onChange, onCheckedChange, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Switch
      {...rest}
      value={Boolean(value ?? checked)}
      disabled={Boolean(disabled) || readOnly}
      onUpdateValue={(next: boolean) => {
        if (readOnly) return;
        onUpdateValue?.(next);
        onCheckedChange?.(next);
        onChange?.({ $event: { type: "change", checked: next, value: String(next) } });
      }}
    />
  );
}

function PikaCheckbox({ checked, value, onCheckedChange, onUpdateValue, onChange, onClick, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Checkbox
      {...rest}
      checked={Boolean(checked ?? value)}
      disabled={Boolean(disabled) || readOnly}
      onCheckedChange={(next: boolean) => {
        if (readOnly) return;
        onCheckedChange?.(next);
        onUpdateValue?.(next);
        onChange?.({ $event: { type: "change", checked: next, value: String(next) } });
        onClick?.({ $event: { type: "click", checked: next } });
      }}
    />
  );
}

function PikaSlider({ value, onUpdateValue, onValueChange, onChange, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Slider
      {...rest}
      value={typeof value === "number" ? value : Number(value ?? 0)}
      disabled={Boolean(disabled) || readOnly}
      onUpdateValue={(next: number) => {
        if (readOnly) return;
        onUpdateValue?.(next);
        onValueChange?.(next);
        onChange?.({ $event: { type: "change", value: String(next) } });
      }}
    />
  );
}

function PikaTabs({ onUpdateValue, onValueChange, onChange, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Tabs
      {...rest}
      onUpdateValue={(next: string | number) => {
        if (readOnly) return;
        const s = String(next);
        onUpdateValue?.(s);
        onValueChange?.(s);
        onChange?.(s);
      }}
    />
  );
}

function PikaRow({ gap, justify, align, children, ...rest }: P) {
  return (
    <Flex
      {...rest}
      size={GAP_MAP[String(gap ?? "medium")] ?? "medium"}
      justify={JUSTIFY_MAP[String(justify ?? "flex-start")] ?? "flex-start"}
      align={align === "center" || align === "flex-start" || align === "flex-end" || align === "stretch" ? align : undefined}
    >
      {children}
    </Flex>
  );
}

function PikaStack({ gap, align, children, ...rest }: P) {
  return (
    <Flex
      {...rest}
      vertical
      size={GAP_MAP[String(gap ?? "medium")] ?? "medium"}
      align={align === "center" || align === "flex-start" || align === "flex-end" || align === "stretch" ? align : undefined}
    >
      {children}
    </Flex>
  );
}

function PikaLink({ href, children, ...rest }: P) {
  const surface = useSproutSurface();
  return <Link {...rest} {...(surface ? surface.linkProps(String(href ?? "")) : {})}>{children}</Link>;
}

export const PIKA_COMPONENTS: V2ComponentMap = {
  Card,
  Button: PikaButton,
  ButtonGroup,
  Badge,
  Banner,
  Input: PikaInput,
  Checkbox: PikaCheckbox,
  Switch: PikaSwitch,
  Slider: PikaSlider,
  Tabs: PikaTabs,
  TabsList,
  Tab,
  TabPanel,
  LinearProgress,
  CircularProgress,
  Separator,
  Heading,
  Text,
  Paragraph,
  Flex,
  Row: PikaRow,
  Stack: PikaStack,
  Grid,
  Avatar,
  Rate,
  Empty,
  Link: PikaLink,
  Code,
  Kbd,
};

export const PIKA_V2_POLICY: VNodeCatalogPolicy = {
  Card: { title: "string", size: { enum: ["small", "medium", "large"] }, embedded: "boolean", bordered: "boolean" },
  Button: {
    type: { enum: ["default", "primary", "accent", "info", "success", "warning", "error", "button", "submit", "reset"] },
    variant: { enum: ["default", "primary", "secondary", "outline", "ghost", "accent", "destructive", "danger"] },
    attrType: { enum: ["button", "submit", "reset"] },
    size: { enum: ["tiny", "small", "medium", "large", "xs", "sm", "md", "lg"] },
    secondary: "boolean",
    ghost: "boolean",
    round: "boolean",
    disabled: "boolean",
  },
  ButtonGroup: { size: { enum: ["tiny", "small", "medium", "large"] }, vertical: "boolean" },
  Badge: {
    value: "number",
    type: { enum: ["default", "primary", "info", "success", "warning", "error"] },
    dot: "boolean",
  },
  Banner: {
    type: { enum: ["default", "info", "success", "warning", "error"] },
    title: "string",
  },
  Input: { value: "string", placeholder: "string", disabled: "boolean", size: { enum: ["small", "medium", "large"] } },
  Checkbox: { checked: "boolean", value: "boolean", disabled: "boolean" },
  Switch: { value: "boolean", checked: "boolean", disabled: "boolean", size: { enum: ["small", "medium", "large"] } },
  Slider: { value: "number", min: "number", max: "number", step: "number", disabled: "boolean" },
  Tabs: { value: "string", defaultValue: "string", type: { enum: ["bar", "line", "segment", "card"] } },
  TabsList: {},
  Tab: { value: "string", disabled: "boolean" },
  TabPanel: { value: "string" },
  LinearProgress: {
    percentage: "number",
    status: { enum: ["default", "info", "success", "warning", "error"] },
    processing: "boolean",
    showIndicator: "boolean",
  },
  CircularProgress: {
    percentage: "number",
    status: { enum: ["default", "info", "success", "warning", "error"] },
  },
  Separator: { vertical: "boolean" },
  Heading: { level: "number" },
  Text: { strong: "boolean", depth: "number", code: "boolean", italic: "boolean" },
  Paragraph: { depth: "number" },
  Flex: {
    vertical: "boolean",
    wrap: "boolean",
    size: { enum: ["small", "medium", "large"] },
    justify: { enum: ["flex-start", "flex-end", "center", "space-between", "space-around", "start", "end", "between", "around"] },
    align: { enum: ["flex-start", "flex-end", "center", "stretch"] },
  },
  Row: {
    gap: { enum: ["xs", "sm", "md", "lg", "small", "medium", "large"] },
    justify: { enum: ["flex-start", "flex-end", "center", "space-between", "space-around", "start", "end", "between", "around"] },
    align: { enum: ["flex-start", "flex-end", "center", "stretch"] },
  },
  Stack: {
    gap: { enum: ["xs", "sm", "md", "lg", "small", "medium", "large"] },
    align: { enum: ["flex-start", "flex-end", "center", "stretch"] },
  },
  Grid: { cols: "number", xGap: "number", yGap: "number" },
  Avatar: { size: { enum: ["small", "medium", "large"] }, round: "boolean" },
  Rate: { value: "number", count: "number", readonly: "boolean" },
  Empty: { description: "string" },
  Link: { href: "url" },
  Code: {},
  Kbd: {},
};

export const PIKA_V2_CATALOG: SproutCatalog = {
  version: "pika@1",
  componentNames: Object.keys(PIKA_V2_POLICY),
  policy: PIKA_V2_POLICY,
  components: PIKA_COMPONENTS,
};

export const OPEN_V2_CATALOG: SproutCatalog = {
  version: "open@1",
  componentNames: [],
  policy: {},
  components: {},
};

export function catalogForDesignSystem(ds: DesignSystemId): SproutCatalog {
  if (ds === "pika") return PIKA_V2_CATALOG;
  if (ds === "open") return OPEN_V2_CATALOG;
  return RAFT_UI_V1_CATALOG;
}
