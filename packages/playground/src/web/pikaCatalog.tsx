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
import type { PikaTheme, ThemeMode } from "@pika-lab/react";
import { RAFT_UI_V1_CATALOG } from "@sprout/catalog-raft-ui";
import type { VNodeCatalogPolicy } from "@sprout/protocol";
import { useSproutSurface } from "@sprout/react/static";
import { HOST_SECRET_INPUT_POLICY, HostSecretInput } from "@sprout/react/registry";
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
  ["--sprout-bg" as string]: "var(--pw-alias-bg-panel, #ffffff)",
  ["--sprout-bg-raised" as string]: "var(--pw-alias-surface-neutral, #f4f4f5)",
  ["--sprout-border" as string]: "var(--pw-alias-border-neutral, #e4e4e7)",
  ["--sprout-accent" as string]: "var(--pw-alias-fill-primary, #18a058)",
  ["--sprout-success" as string]: "var(--pw-alias-fill-success, #18a058)",
  ["--sprout-warning" as string]: "var(--pw-alias-fill-warning, #f0a020)",
  ["--sprout-danger" as string]: "var(--pw-alias-fill-error, #d03050)",
};

export function PikaSurfaceHost({
  children,
  theme,
  themeMode,
}: {
  children?: ReactNode;
  theme?: PikaTheme;
  themeMode?: ThemeMode;
}): ReactNode {
  return (
    <ConfigProvider theme={theme} themeMode={themeMode}>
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

const ALIGN_MAP: Record<string, "start" | "end" | "center" | "baseline" | "stretch"> = {
  start: "start",
  end: "end",
  "flex-start": "start",
  "flex-end": "end",
  center: "center",
  baseline: "baseline",
  stretch: "stretch",
};

const JUSTIFY_MAP: Record<
  string,
  "start" | "end" | "center" | "flex-start" | "flex-end" | "space-between" | "space-around" | "space-evenly"
> = {
  start: "start",
  end: "end",
  center: "center",
  between: "space-between",
  around: "space-around",
  evenly: "space-evenly",
  "flex-start": "flex-start",
  "flex-end": "flex-end",
  "space-between": "space-between",
  "space-around": "space-around",
  "space-evenly": "space-evenly",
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

function PikaInput({ value, defaultValue, onUpdateValue, onValueChange, onChange, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Input
      {...rest}
      defaultValue={value === undefined ? defaultValue : undefined}
      value={value === undefined && defaultValue !== undefined ? undefined : (value ?? "")}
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

function PikaSwitch({
  value,
  checked,
  defaultValue,
  onUpdateValue,
  onUpdateChecked,
  onChange,
  onCheckedChange,
  disabled,
  ...rest
}: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  const controlled = value !== undefined || checked !== undefined;
  return (
    <Switch
      {...rest}
      defaultValue={!controlled && defaultValue !== undefined ? Boolean(defaultValue) : undefined}
      value={controlled || defaultValue === undefined ? Boolean(value ?? checked) : undefined}
      disabled={Boolean(disabled) || readOnly}
      onUpdateValue={(next: boolean) => {
        if (readOnly) return;
        onUpdateValue?.(next);
        onUpdateChecked?.(next);
        onCheckedChange?.(next);
        onChange?.({ $event: { type: "change", checked: next, value: String(next) } });
      }}
    />
  );
}

function PikaCheckbox({
  checked,
  value,
  defaultChecked,
  onUpdateChecked,
  onCheckedChange,
  onUpdateValue,
  onChange,
  onClick,
  disabled,
  ...rest
}: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  const controlled = checked !== undefined || value !== undefined;
  return (
    <Checkbox
      {...rest}
      defaultChecked={!controlled && defaultChecked !== undefined ? Boolean(defaultChecked) : undefined}
      checked={controlled || defaultChecked === undefined ? Boolean(checked ?? value) : undefined}
      disabled={Boolean(disabled) || readOnly}
      onUpdateChecked={(next: boolean) => {
        if (readOnly) return;
        onUpdateChecked?.(next);
        onCheckedChange?.(next);
        onUpdateValue?.(next);
        onChange?.({ $event: { type: "change", checked: next, value: String(next) } });
        onClick?.({ $event: { type: "click", checked: next } });
      }}
    />
  );
}

function PikaSlider({ value, defaultValue, onUpdateValue, onValueChange, onChange, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  const controlled = value !== undefined;
  return (
    <Slider
      {...rest}
      range={false}
      defaultValue={!controlled && typeof defaultValue === "number" ? defaultValue : undefined}
      value={
        controlled
          ? typeof value === "number"
            ? value
            : Number(value ?? 0)
          : defaultValue !== undefined
            ? undefined
            : 0
      }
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

function PikaSeparator({ vertical, orientation, ...rest }: P) {
  return <Separator {...rest} orientation={orientation ?? (vertical ? "vertical" : "horizontal")} />;
}

function PikaFlex({ justify, align, children, ...rest }: P) {
  return (
    <Flex
      {...rest}
      justify={justify !== undefined ? (JUSTIFY_MAP[String(justify)] ?? "start") : undefined}
      align={align !== undefined ? ALIGN_MAP[String(align)] : undefined}
    >
      {children}
    </Flex>
  );
}

function PikaRow({ gap, justify, align, children, ...rest }: P) {
  return (
    <Flex
      {...rest}
      size={GAP_MAP[String(gap ?? "medium")] ?? "medium"}
      justify={JUSTIFY_MAP[String(justify ?? "flex-start")] ?? "flex-start"}
      align={align !== undefined ? ALIGN_MAP[String(align)] : undefined}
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
      align={align !== undefined ? ALIGN_MAP[String(align)] : undefined}
    >
      {children}
    </Flex>
  );
}

function PikaRate({ onUpdateValue, onValueChange, onChange, readonly, disabled, ...rest }: P) {
  const surfaceReadOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Rate
      {...rest}
      disabled={Boolean(disabled)}
      readonly={Boolean(readonly) || surfaceReadOnly}
      onUpdateValue={(next: number | null) => {
        if (surfaceReadOnly) return;
        onUpdateValue?.(next);
        onValueChange?.(next);
        onChange?.(next);
      }}
    />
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
  Separator: PikaSeparator,
  Heading,
  Text,
  Paragraph,
  Flex: PikaFlex,
  Row: PikaRow,
  Stack: PikaStack,
  Grid,
  Avatar,
  Rate: PikaRate,
  Empty,
  Link: PikaLink,
  Code,
  Kbd,
};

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
    type: { enum: ["default", "tertiary", "primary", "accent", "info", "success", "warning", "error", "button", "submit", "reset"] },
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
    value: "number",
    max: "number",
    type: { enum: ["default", "primary", "accent", "info", "success", "warning", "error"] },
    dot: "boolean",
    processing: "boolean",
    showZero: "boolean",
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
    type: { enum: ["default", "primary", "info", "success", "warning", "error"] },
  },
  Paragraph: { depth: "number" },
  Flex: {
    vertical: "boolean",
    inline: "boolean",
    reverse: "boolean",
    wrap: "boolean",
    size: { enum: ["small", "medium", "large"] },
    justify: { enum: ["start", "end", "center", "flex-start", "flex-end", "space-between", "space-around", "space-evenly", "between", "around"] },
    align: { enum: ["start", "end", "center", "baseline", "stretch", "flex-start", "flex-end"] },
  },
  Row: {
    gap: { enum: ["xs", "sm", "md", "lg", "small", "medium", "large"] },
    justify: { enum: ["start", "end", "center", "flex-start", "flex-end", "space-between", "space-around", "space-evenly", "between", "around"] },
    align: { enum: ["start", "end", "center", "baseline", "stretch", "flex-start", "flex-end"] },
  },
  Stack: {
    gap: { enum: ["xs", "sm", "md", "lg", "small", "medium", "large"] },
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

export const PIKA_V2_CATALOG: SproutCatalog = {
  version: "pika@1",
  componentNames: Object.keys(PIKA_V2_POLICY),
  policy: PIKA_V2_POLICY,
  components: PIKA_COMPONENTS,
};

export const PIKA_PLAYGROUND_CATALOG: SproutCatalog = {
  version: PIKA_V2_CATALOG.version,
  componentNames: [...PIKA_V2_CATALOG.componentNames, "HostSecretInput"],
  policy: { ...PIKA_V2_CATALOG.policy, HostSecretInput: HOST_SECRET_INPUT_POLICY },
  components: { ...PIKA_V2_CATALOG.components, HostSecretInput },
};

export const OPEN_V2_CATALOG: SproutCatalog = {
  version: "open@1",
  componentNames: ["HostSecretInput"],
  policy: { HostSecretInput: HOST_SECRET_INPUT_POLICY },
  components: { HostSecretInput },
};

export const RAFT_PLAYGROUND_CATALOG: SproutCatalog = {
  version: RAFT_UI_V1_CATALOG.version,
  componentNames: [...RAFT_UI_V1_CATALOG.componentNames, "HostSecretInput"],
  policy: { ...RAFT_UI_V1_CATALOG.policy, HostSecretInput: HOST_SECRET_INPUT_POLICY },
  components: { ...RAFT_UI_V1_CATALOG.components, HostSecretInput },
};

export function catalogForDesignSystem(ds: DesignSystemId): SproutCatalog {
  if (ds === "pika") return PIKA_PLAYGROUND_CATALOG;
  if (ds === "open") return OPEN_V2_CATALOG;
  return RAFT_PLAYGROUND_CATALOG;
}
