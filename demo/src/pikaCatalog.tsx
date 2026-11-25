/**
 * Pika (@pika-lab/react) host component catalog for multi-design-system Sprout experiments.
 * Coexists cleanly with @botiverse/raft-ui because Pika styles are strictly `.p-*` / `--p-*` scoped.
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
import { useSproutSurface } from "@sprout/react/tree";
import type { ComponentMap } from "@sprout/react/tree";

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

function PikaButton({ variant, type, size, onClick, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  const mappedType =
    type ??
    (variant === "primary"
      ? "primary"
      : variant === "destructive" || variant === "danger"
        ? "error"
        : variant === "accent"
          ? "accent"
          : "default");
  const secondary = rest.secondary ?? variant === "secondary";
  const ghost = rest.ghost ?? (variant === "outline" || variant === "ghost");
  return (
    <Button
      {...rest}
      type={mappedType}
      secondary={secondary}
      ghost={ghost}
      size={BTN_SIZE[String(size ?? "medium")] ?? "medium"}
      disabled={Boolean(disabled) || readOnly}
      onClick={readOnly ? undefined : onClick}
    />
  );
}

function PikaInput({ value, onUpdateValue, onChange, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Input
      {...rest}
      value={value ?? ""}
      disabled={Boolean(disabled) || readOnly}
      onUpdateValue={(next: string) => {
        if (readOnly) return;
        onUpdateValue?.(next);
        onChange?.({ target: { value: next }, value: next });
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
        onChange?.({ target: { checked: next }, checked: next });
      }}
    />
  );
}

function PikaCheckbox({ checked, onCheckedChange, onChange, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Checkbox
      {...rest}
      checked={Boolean(checked)}
      disabled={Boolean(disabled) || readOnly}
      onCheckedChange={(next: boolean) => {
        if (readOnly) return;
        onCheckedChange?.(next);
        onChange?.({ target: { checked: next }, checked: next });
      }}
    />
  );
}

function PikaSlider({ value, onUpdateValue, onChange, disabled, ...rest }: P) {
  const readOnly = useSproutSurface()?.readOnly ?? false;
  return (
    <Slider
      {...rest}
      value={typeof value === "number" ? value : Number(value ?? 0)}
      disabled={Boolean(disabled) || readOnly}
      onUpdateValue={(next: number) => {
        if (readOnly) return;
        onUpdateValue?.(next);
        onChange?.({ target: { value: String(next) }, value: next });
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

export const PIKA_COMPONENTS: ComponentMap = {
  Card,
  Button: PikaButton,
  ButtonGroup,
  Badge,
  Banner,
  Input: PikaInput,
  Checkbox: PikaCheckbox,
  Switch: PikaSwitch,
  Slider: PikaSlider,
  Tabs,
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
