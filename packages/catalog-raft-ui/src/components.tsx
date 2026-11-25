/**
 * Optional Raft UI component registry for @sprout/react.
 * Uses `@sprout/react/tree` so importing this catalog never pulls QuickJS WASM.
 * Arbitrary HTML, CSS, and SVG work natively alongside these components.
 */
import { useId } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
  Avatar,
  AvatarFallback,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Input,
  Label,
  MarkdownLink,
  Progress,
  ProgressHeader,
  ProgressIndicator,
  ProgressLabel,
  ProgressTrack,
  ProgressValue,
  Separator,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
  TextLink,
} from "@botiverse/raft-ui";
import { useSproutSurface, useTextInputGuard } from "@sprout/react/tree";
import type { ComponentMap } from "@sprout/react/tree";

type Kids = { children?: ReactNode; style?: CSSProperties };
type Handler = (...args: unknown[]) => boolean | void;

const GAP_PX: Record<string, number> = { none: 0, xs: 4, sm: 8, md: 12, lg: 20 };
const ALIGN_CSS: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" };
const JUSTIFY_CSS: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", between: "space-between" };
const TEXT_SIZE_PX: Record<string, number> = { small: 12, body: 14, title: 18 };
const TEXT_TONE_COLOR: Record<string, string | undefined> = {
  default: undefined,
  muted: "var(--foreground-muted, var(--sprout-fg-muted))",
  danger: "var(--danger-strong, var(--sprout-danger))",
  success: "var(--success-strong, var(--sprout-success))",
};
const HEADING_PX = [20, 18, 16];

const Stack = ({ gap = "md", align = "stretch", style, children }: Kids & { gap?: string; align?: string }) => (
  <div style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: GAP_PX[gap] ?? 12, alignItems: ALIGN_CSS[align] ?? "stretch", ...style }}>
    {children}
  </div>
);

const Row = ({ gap = "sm", align = "center", justify = "start", wrap, style, children }: Kids & { gap?: string; align?: string; justify?: string; wrap?: boolean }) => (
  <div style={{ display: "flex", minWidth: 0, flexDirection: "row", flexWrap: wrap ? "wrap" : "nowrap", gap: GAP_PX[gap] ?? 8, alignItems: ALIGN_CSS[align] ?? "center", justifyContent: JUSTIFY_CSS[justify] ?? "flex-start", ...style }}>
    {children}
  </div>
);

const Grid = ({ columns = 2, gap = "md", style, children }: Kids & { columns?: number; gap?: string }) => {
  const count = Math.min(4, Math.max(1, Math.round(columns)));
  const px = GAP_PX[gap] ?? 12;
  const col = `max(140px, calc((100% - ${(count - 1) * px}px) / ${count}))`;
  return (
    <div style={{ display: "grid", minWidth: 0, gap: px, gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${col}), 1fr))`, ...style }}>
      {children}
    </div>
  );
};

const Box = ({ clip, style, children }: Kids & { clip?: boolean }) => (
  <div style={{ minWidth: 0, ...(clip ? { overflow: "hidden" } : null), ...style }}>{children}</div>
);

const Text = ({ size = "body", tone = "default", weight = "regular", style, children }: Kids & { size?: string; tone?: string; weight?: string }) => (
  <span style={{ overflowWrap: "anywhere", fontSize: TEXT_SIZE_PX[size] ?? 14, color: TEXT_TONE_COLOR[tone], fontWeight: weight === "bold" ? 700 : undefined, ...style }}>
    {children}
  </span>
);

const Heading = ({ level = 2, style, children }: Kids & { level?: number }) => {
  const idx = Math.min(3, Math.max(1, Math.round(level))) - 1;
  const Tag = (["h2", "h3", "h4"] as const)[idx]!;
  return <Tag style={{ margin: 0, fontWeight: 700, lineHeight: 1.25, fontSize: HEADING_PX[idx], ...style }}>{children}</Tag>;
};

const Divider = () => <Separator />;

const GButton = ({ variant, size, disabled, onClick, children }: Kids & { variant?: Parameters<typeof Button>[0]["variant"]; size?: Parameters<typeof Button>[0]["size"]; disabled?: boolean; onClick?: Handler }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  return (
    <Button variant={variant} size={size} disabled={disabled || readOnly} onClick={readOnly ? undefined : () => onClick?.()}>
      {children}
    </Button>
  );
};

const GBadge = ({ variant, appearance, children }: Kids & { variant?: Parameters<typeof Badge>[0]["variant"]; appearance?: Parameters<typeof Badge>[0]["appearance"] }) => (
  <Badge variant={variant} appearance={appearance}>{children}</Badge>
);

const GInput = ({ label, value, placeholder, type, disabled, onChange }: { label?: string; value?: string; placeholder?: string; type?: string; disabled?: boolean; onChange?: Handler }) => {
  const id = useId();
  const readOnly = useSproutSurface()?.readOnly === true;
  const guard = useTextInputGuard<HTMLInputElement>(value, (ev) => (readOnly ? false : onChange?.({ $event: { value: ev.currentTarget.value } })));
  const field = (
    <Input
      id={id}
      {...(guard.value !== undefined ? { value: guard.value } : {})}
      placeholder={placeholder}
      type={type}
      disabled={disabled || readOnly}
      readOnly={readOnly || undefined}
      onChange={readOnly ? undefined : guard.onChange}
      onCompositionStart={readOnly ? undefined : guard.onCompositionStart}
      onCompositionEnd={readOnly ? undefined : guard.onCompositionEnd}
    />
  );
  if (!label) return field;
  return (
    <div style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: 4 }}>
      <Label htmlFor={id}>{label}</Label>
      {field}
    </div>
  );
};

const CHOICE_STYLE: CSSProperties = { display: "inline-flex", cursor: "pointer", alignItems: "center", gap: 8 };
const GCheckbox = ({ label, checked, disabled, onCheckedChange }: { label?: string; checked?: boolean; disabled?: boolean; onCheckedChange?: Handler }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const box = <Checkbox checked={checked ?? false} disabled={disabled || readOnly} onCheckedChange={readOnly ? undefined : (c) => onCheckedChange?.(c === true)} />;
  return label ? <label style={CHOICE_STYLE}>{box}<span>{label}</span></label> : box;
};

const GSwitch = ({ label, checked, disabled, onCheckedChange }: { label?: string; checked?: boolean; disabled?: boolean; onCheckedChange?: Handler }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const sw = <Switch checked={checked ?? false} disabled={disabled || readOnly} onCheckedChange={readOnly ? undefined : (c) => onCheckedChange?.(c === true)} />;
  return label ? <label style={CHOICE_STYLE}>{sw}<span>{label}</span></label> : sw;
};

const GTabs = ({ value, defaultValue, onValueChange, children }: Kids & { value?: string; defaultValue?: string; onValueChange?: Handler }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  return (
    <Tabs {...(value !== undefined ? { value } : { defaultValue })} onValueChange={readOnly ? undefined : (v) => onValueChange?.(String(v))}>
      {children}
    </Tabs>
  );
};

const GTabsTab = ({ value = "", disabled, children }: Kids & { value?: string; disabled?: boolean }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  return <TabsTab value={value} disabled={disabled || readOnly}>{children}</TabsTab>;
};

const GProgress = ({ value = 0, max = 100, label, showValue, variant, size }: { value?: number; max?: number; label?: string; showValue?: boolean; variant?: Parameters<typeof Progress>[0]["variant"]; size?: Parameters<typeof Progress>[0]["size"] }) => (
  <Progress value={Math.min(value, max)} max={max} variant={variant} size={size} aria-label={label ?? "Progress"}>
    {(label || showValue) ? (
      <ProgressHeader>
        <ProgressLabel>{label}</ProgressLabel>
        {showValue ? <ProgressValue /> : null}
      </ProgressHeader>
    ) : null}
    <ProgressTrack>
      <ProgressIndicator />
    </ProgressTrack>
  </Progress>
);

const GTable = ({ children }: Kids) => (
  <div style={{ minWidth: 0, overflowX: "auto" }}><Table>{children}</Table></div>
);

const GAvatar = ({ name = "", size = "md", type = "human" }: { name?: string; size?: Parameters<typeof Avatar>[0]["size"]; type?: Parameters<typeof Avatar>[0]["type"] }) => {
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join("");
  return (
    <Avatar size={size} type={type} aria-label={name || undefined}>
      <AvatarFallback>{initials || undefined}</AvatarFallback>
    </Avatar>
  );
};

const GLink = ({ href, variant, onClick, children }: Kids & { href?: string; variant?: Parameters<typeof TextLink>[0]["variant"]; onClick?: Handler }) => {
  const surface = useSproutSurface();
  const readOnly = surface?.readOnly === true;
  if (!href) return <TextLink variant={variant} onClick={readOnly ? undefined : () => onClick?.()}>{children}</TextLink>;
  const link = surface ? surface.linkProps(href, "_blank") : { href, target: "_blank", rel: "noopener noreferrer" };
  return <MarkdownLink {...link} onClick={readOnly ? undefined : () => onClick?.()}>{children}</MarkdownLink>;
};

export const RAFT_UI_COMPONENTS: ComponentMap = {
  Stack,
  Row,
  Grid,
  Box,
  Text,
  Heading,
  Divider,
  Button: GButton,
  Badge: GBadge,
  Card: ({ children }: Kids) => <Card>{children}</Card>,
  CardHeader: ({ children }: Kids) => <CardHeader>{children}</CardHeader>,
  CardTitle: ({ children }: Kids) => <CardTitle>{children}</CardTitle>,
  CardDescription: ({ children }: Kids) => <CardDescription>{children}</CardDescription>,
  CardContent: ({ children }: Kids) => <CardContent>{children}</CardContent>,
  CardFooter: ({ children }: Kids) => <CardFooter>{children}</CardFooter>,
  Input: GInput,
  Checkbox: GCheckbox,
  Switch: GSwitch,
  Tabs: GTabs,
  TabsList: ({ variant, children }: Kids & { variant?: Parameters<typeof TabsList>[0]["variant"] }) => <TabsList variant={variant}>{children}</TabsList>,
  TabsTab: GTabsTab,
  TabsPanel: ({ value = "", children }: Kids & { value?: string }) => <TabsPanel value={value}>{children}</TabsPanel>,
  Progress: GProgress,
  Table: GTable,
  TableHeader: ({ children }: Kids) => <TableHeader>{children}</TableHeader>,
  TableBody: ({ children }: Kids) => <TableBody>{children}</TableBody>,
  TableRow: ({ children }: Kids) => <TableRow>{children}</TableRow>,
  TableHead: ({ align, children }: Kids & { align?: "left" | "right" }) => <TableHead align={align}>{children}</TableHead>,
  TableCell: ({ align, children }: Kids & { align?: "left" | "right" }) => <TableCell align={align}>{children}</TableCell>,
  Avatar: GAvatar,
  Separator: ({ orientation }: { orientation?: "horizontal" | "vertical" }) => <Separator orientation={orientation} />,
  Link: GLink,
};

export const RAFT_UI_COMPONENT_NAMES: readonly string[] = Object.keys(RAFT_UI_COMPONENTS);
