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

type Kids = { children?: ReactNode; style?: CSSProperties; className?: string };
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

const Stack = ({ gap = "md", align = "stretch", style, className, children }: Kids & { gap?: string; align?: string }) => (
  <div className={className} style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: GAP_PX[gap] ?? 12, alignItems: ALIGN_CSS[align] ?? "stretch", ...style }}>
    {children}
  </div>
);

const Row = ({ gap = "sm", align = "center", justify = "start", wrap, style, className, children }: Kids & { gap?: string; align?: string; justify?: string; wrap?: boolean }) => (
  <div className={className} style={{ display: "flex", minWidth: 0, flexDirection: "row", flexWrap: wrap ? "wrap" : "nowrap", gap: GAP_PX[gap] ?? 8, alignItems: ALIGN_CSS[align] ?? "center", justifyContent: JUSTIFY_CSS[justify] ?? "flex-start", ...style }}>
    {children}
  </div>
);

const Grid = ({ columns = 2, gap = "md", style, className, children }: Kids & { columns?: number; gap?: string }) => {
  const count = Math.min(4, Math.max(1, Math.round(columns)));
  const px = GAP_PX[gap] ?? 12;
  const col = `max(140px, calc((100% - ${(count - 1) * px}px) / ${count}))`;
  return (
    <div className={className} style={{ display: "grid", minWidth: 0, gap: px, gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${col}), 1fr))`, ...style }}>
      {children}
    </div>
  );
};

const Box = ({ clip, style, className, children }: Kids & { clip?: boolean }) => (
  <div className={className} style={{ minWidth: 0, ...(clip ? { overflow: "hidden" } : null), ...style }}>{children}</div>
);

const Text = ({ size = "body", tone = "default", weight = "regular", style, className, children }: Kids & { size?: string; tone?: string; weight?: string }) => (
  <span className={className} style={{ overflowWrap: "anywhere", fontSize: TEXT_SIZE_PX[size] ?? 14, color: TEXT_TONE_COLOR[tone], fontWeight: weight === "bold" ? 700 : undefined, ...style }}>
    {children}
  </span>
);

const Heading = ({ level = 2, style, className, children }: Kids & { level?: number }) => {
  const idx = Math.min(3, Math.max(1, Math.round(level))) - 1;
  const Tag = (["h2", "h3", "h4"] as const)[idx]!;
  return <Tag className={className} style={{ margin: 0, fontWeight: 700, lineHeight: 1.25, fontSize: HEADING_PX[idx], ...style }}>{children}</Tag>;
};

const Divider = ({ style, className }: { style?: CSSProperties; className?: string }) => (
  <Separator style={style} className={className} />
);

type RaftButtonVariant = NonNullable<Parameters<typeof Button>[0]["variant"]>;
const BUTTON_VARIANT_MAP: Readonly<Record<string, RaftButtonVariant>> = {
  primary: "primary",
  secondary: "outline",
  outline: "outline",
  ghost: "ghost",
  danger: "danger",
  destructive: "danger",
  default: "outline",
};

const GButton = ({
  variant,
  size,
  type,
  disabled,
  onClick,
  style,
  className,
  "aria-label": ariaLabel,
  children,
}: Kids & {
  variant?: string;
  size?: Parameters<typeof Button>[0]["size"];
  type?: "button" | "submit" | "reset";
  disabled?: boolean;
  onClick?: Handler;
  "aria-label"?: string;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const mappedVariant = variant ? (BUTTON_VARIANT_MAP[variant] ?? (variant as RaftButtonVariant)) : undefined;
  const btnType = type === "submit" || type === "reset" ? type : "button";
  return (
    <Button
      type={btnType}
      variant={mappedVariant}
      size={size}
      disabled={disabled || readOnly}
      style={style}
      className={className}
      aria-label={ariaLabel}
      onClick={readOnly || !onClick ? undefined : () => onClick({ $event: { type: "click" } })}
    >
      {children}
    </Button>
  );
};

const GBadge = ({ variant, appearance, style, className, children }: Kids & { variant?: Parameters<typeof Badge>[0]["variant"]; appearance?: Parameters<typeof Badge>[0]["appearance"] }) => (
  <Badge variant={variant} appearance={appearance} style={style} className={className}>{children}</Badge>
);

const GInput = ({
  label,
  value,
  placeholder,
  type,
  disabled,
  onChange,
  onValueChange,
  onUpdateValue,
  onKeyDown,
  style,
  className,
}: {
  label?: string;
  value?: string;
  placeholder?: string;
  type?: string;
  disabled?: boolean;
  onChange?: Handler;
  onValueChange?: Handler;
  onUpdateValue?: Handler;
  onKeyDown?: Handler;
  style?: CSSProperties;
  className?: string;
}) => {
  const id = useId();
  const readOnly = useSproutSurface()?.readOnly === true;
  const guard = useTextInputGuard<HTMLInputElement>(value, (ev) => {
    if (readOnly) return false;
    const next = ev.currentTarget.value;
    const res = onChange?.({ $event: { value: next } });
    onValueChange?.(next);
    onUpdateValue?.(next);
    return res;
  });
  const field = (
    <Input
      id={id}
      {...(guard.value !== undefined ? { value: guard.value } : {})}
      placeholder={placeholder}
      type={type}
      disabled={disabled || readOnly}
      readOnly={readOnly || undefined}
      style={style}
      className={className}
      onChange={readOnly ? undefined : guard.onChange}
      onKeyDown={
        readOnly || !onKeyDown
          ? undefined
          : (ev) => onKeyDown({ $event: { type: "keydown", key: ev.key, code: ev.code, value: ev.currentTarget.value } })
      }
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
const GCheckbox = ({
  label,
  checked,
  value,
  disabled,
  onCheckedChange,
  onChange,
  onUpdateValue,
  onClick,
  style,
  className,
  children,
}: Kids & {
  label?: string;
  checked?: boolean;
  value?: boolean;
  disabled?: boolean;
  onCheckedChange?: Handler;
  onChange?: Handler;
  onUpdateValue?: Handler;
  onClick?: Handler;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const isChecked = Boolean(checked ?? value);
  const handleCheckedChange = (c: boolean | "indeterminate") => {
    const next = c === true;
    onCheckedChange?.(next);
    onUpdateValue?.(next);
    onChange?.({ $event: { type: "change", checked: next, value: String(next) } });
    onClick?.({ $event: { type: "click", checked: next } });
  };
  const box = (
    <Checkbox
      checked={isChecked}
      disabled={disabled || readOnly}
      style={style}
      className={className}
      onCheckedChange={readOnly ? undefined : handleCheckedChange}
    />
  );
  const content = label ?? children;
  return content ? <label style={CHOICE_STYLE}>{box}<span>{content}</span></label> : box;
};

const GSwitch = ({
  label,
  checked,
  value,
  disabled,
  onCheckedChange,
  onChange,
  onUpdateValue,
  style,
  className,
  children,
}: Kids & {
  label?: string;
  checked?: boolean;
  value?: boolean;
  disabled?: boolean;
  onCheckedChange?: Handler;
  onChange?: Handler;
  onUpdateValue?: Handler;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const isChecked = Boolean(checked ?? value);
  const handleCheckedChange = (c: boolean) => {
    const next = c === true;
    onCheckedChange?.(next);
    onUpdateValue?.(next);
    onChange?.({ $event: { type: "change", checked: next, value: String(next) } });
  };
  const sw = (
    <Switch
      checked={isChecked}
      disabled={disabled || readOnly}
      style={style}
      className={className}
      onCheckedChange={readOnly ? undefined : handleCheckedChange}
    />
  );
  const content = label ?? children;
  return content ? <label style={CHOICE_STYLE}>{sw}<span>{content}</span></label> : sw;
};

const GTabs = ({
  value,
  defaultValue,
  onValueChange,
  onChange,
  onUpdateValue,
  style,
  className,
  children,
}: Kids & {
  value?: string;
  defaultValue?: string;
  onValueChange?: Handler;
  onChange?: Handler;
  onUpdateValue?: Handler;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const handleValueChange = (v: unknown) => {
    const s = String(v);
    onValueChange?.(s);
    onUpdateValue?.(s);
    onChange?.(s);
  };
  return (
    <Tabs
      {...(value !== undefined ? { value } : { defaultValue })}
      style={style}
      className={className}
      onValueChange={readOnly ? undefined : handleValueChange}
    >
      {children}
    </Tabs>
  );
};

const GTabsTab = ({ value = "", disabled, style, className, children }: Kids & { value?: string; disabled?: boolean }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  return <TabsTab value={value} disabled={disabled || readOnly} style={style} className={className}>{children}</TabsTab>;
};

const GProgress = ({ value = 0, max = 100, label, showValue, variant, size, style, className }: { value?: number; max?: number; label?: string; showValue?: boolean; variant?: Parameters<typeof Progress>[0]["variant"]; size?: Parameters<typeof Progress>[0]["size"]; style?: CSSProperties; className?: string }) => (
  <Progress value={Math.min(value, max)} max={max} variant={variant} size={size} style={style} className={className} aria-label={label ?? "Progress"}>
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

const GTable = ({ style, className, children }: Kids) => (
  <div style={{ minWidth: 0, overflowX: "auto", ...style }} className={className}><Table>{children}</Table></div>
);

const GAvatar = ({ name = "", size = "md", type = "human" }: { name?: string; size?: Parameters<typeof Avatar>[0]["size"]; type?: Parameters<typeof Avatar>[0]["type"] }) => {
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join("");
  return (
    <Avatar size={size} type={type} aria-label={name || undefined}>
      <AvatarFallback>{initials || undefined}</AvatarFallback>
    </Avatar>
  );
};

const GLink = ({ href, variant, onClick, style, className, children }: Kids & { href?: string; variant?: Parameters<typeof TextLink>[0]["variant"]; onClick?: Handler }) => {
  const surface = useSproutSurface();
  const readOnly = surface?.readOnly === true;
  if (!href) return <TextLink variant={variant} style={style} className={className} onClick={readOnly ? undefined : () => onClick?.()}>{children}</TextLink>;
  const link = surface ? surface.linkProps(href, "_blank") : { href, target: "_blank", rel: "noopener noreferrer" };
  return <MarkdownLink {...link} style={style} className={className} onClick={readOnly ? undefined : () => onClick?.()}>{children}</MarkdownLink>;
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
  Card: ({ style, className, children }: Kids) => <Card style={style} className={className}>{children}</Card>,
  CardHeader: ({ style, className, children }: Kids) => <CardHeader style={style} className={className}>{children}</CardHeader>,
  CardTitle: ({ style, className, children }: Kids) => <CardTitle style={style} className={className}>{children}</CardTitle>,
  CardDescription: ({ style, className, children }: Kids) => <CardDescription style={style} className={className}>{children}</CardDescription>,
  CardContent: ({ style, className, children }: Kids) => <CardContent style={style} className={className}>{children}</CardContent>,
  CardFooter: ({ style, className, children }: Kids) => <CardFooter style={style} className={className}>{children}</CardFooter>,
  Input: GInput,
  Checkbox: GCheckbox,
  Switch: GSwitch,
  Tabs: GTabs,
  TabsList: ({ variant, style, className, children }: Kids & { variant?: Parameters<typeof TabsList>[0]["variant"] }) => <TabsList variant={variant} style={style} className={className}>{children}</TabsList>,
  TabsTab: GTabsTab,
  TabsPanel: ({ value = "", style, className, children }: Kids & { value?: string }) => <TabsPanel value={value} style={style} className={className}>{children}</TabsPanel>,
  Progress: GProgress,
  Table: GTable,
  TableHeader: ({ style, className, children }: Kids) => <TableHeader style={style} className={className}>{children}</TableHeader>,
  TableBody: ({ style, className, children }: Kids) => <TableBody style={style} className={className}>{children}</TableBody>,
  TableRow: ({ style, className, children }: Kids) => <TableRow style={style} className={className}>{children}</TableRow>,
  TableHead: ({ align, style, className, children }: Kids & { align?: "left" | "right" }) => <TableHead align={align} style={style} className={className}>{children}</TableHead>,
  TableCell: ({ align, style, className, children }: Kids & { align?: "left" | "right" }) => <TableCell align={align} style={style} className={className}>{children}</TableCell>,
  Avatar: GAvatar,
  Separator: ({ orientation, style, className }: { orientation?: "horizontal" | "vertical"; style?: CSSProperties; className?: string }) => <Separator orientation={orientation} style={style} className={className} />,
  Link: GLink,
};

export const RAFT_UI_COMPONENT_NAMES: readonly string[] = Object.keys(RAFT_UI_COMPONENTS);
