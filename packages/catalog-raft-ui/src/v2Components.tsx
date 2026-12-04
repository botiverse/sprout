/**
 * `raft-ui@1` Tier 1 React component implementations for `@sprout/react`.
 *
 * Architecture & UX guarantees:
 * - Zero QuickJS / compiler dependency: imports strictly from `@sprout/react/static`.
 * - Aligned 1:1 with real `@botiverse/raft-ui` component props (zero blind multi-callback spraying).
 * - Native host overlays (`Tooltip`, `Popover`, `Dialog`) mount via Base UI Portals using `slots`,
 *   escaping `[data-sprout-content]` clipping cleanly with built-in Escape/backdrop/mobile sheet behavior.
 * - Host-owned node pending states (`useSproutNodeState`): renders inline `<Spinner>` for active
 *   stage transitions and subtle `"Saving…"` hints for ops pending > 1s — authors never hand-draw them.
 * - Container-responsive layout primitives (`Row stackBelow` uses `@container sprout-card`).
 * - Text fields (`Input`, `Textarea`) enforce CJK IME protection and draft retention via `useTextInputGuard`.
 */
import { useId } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
  Avatar,
  AvatarFallback,
  Badge,
  Banner,
  BannerAction,
  BannerDescription,
  BannerTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  DescriptionDetails,
  DescriptionItem,
  DescriptionList,
  DescriptionTerm,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  EmptyState,
  EmptyStateActions,
  EmptyStateContent,
  EmptyStateDescription,
  EmptyStateTitle,
  Input,
  Label,
  MarkdownLink,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
  Progress,
  ProgressHeader,
  ProgressIndicator,
  ProgressLabel,
  ProgressTrack,
  ProgressValue,
  RadioGroup,
  RadioGroupItem,
  SegmentedControl,
  SegmentedControlCount,
  SegmentedControlItem,
  SegmentedControlLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectItemText,
  SelectTrigger,
  SelectValue,
  Separator,
  Skeleton,
  Spinner,
  Status,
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
  Textarea,
  TextLink,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@botiverse/raft-ui";
import { isSafeHttpUrl } from "@sprout/protocol/vnode";
import { useSproutNodeState, useSproutSurface, useTextInputGuard } from "@sprout/react/static";
import type { SproutCatalog, V2ComponentMap } from "@sprout/react/static";
import {
  RAFT_UI_CATALOG_VERSION,
  RAFT_UI_V1_COMPONENT_NAMES,
  RAFT_UI_V1_POLICY,
} from "./policy";

type Handler = (...args: unknown[]) => boolean | void;
type Slots = Readonly<Record<string, ReactNode>>;
type BaseProps = {
  children?: ReactNode;
  slots?: Slots;
  "data-testid"?: string;
};

const GAP_PX: Readonly<Record<string, number>> = { none: 0, xs: 4, sm: 8, md: 12, lg: 20 };
const ALIGN_CSS: Readonly<Record<string, string>> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
};
const JUSTIFY_CSS: Readonly<Record<string, string>> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  between: "space-between",
};
const TEXT_SIZE_PX: Readonly<Record<string, number>> = { xs: 11.5, sm: 12.5, body: 14, lg: 16 };
const TEXT_WEIGHT: Readonly<Record<string, number | undefined>> = {
  regular: undefined,
  medium: 500,
  semibold: 600,
  bold: 700,
};
const TEXT_TONE_COLOR: Readonly<Record<string, string | undefined>> = {
  default: undefined,
  muted: "var(--foreground-muted, var(--sprout-fg-muted))",
  success: "var(--success-strong, var(--sprout-success))",
  warning: "var(--warning-strong, var(--sprout-warning))",
  danger: "var(--danger-strong, var(--sprout-danger))",
};
const HEADING_PX = [20, 17, 15, 14] as const;

const SAVING_HINT_STYLE: CSSProperties = {
  marginLeft: 6,
  fontSize: 11.5,
  color: "var(--foreground-hint, var(--sprout-fg-muted))",
  whiteSpace: "nowrap",
};

function SavingHint({ active }: { active: boolean }): ReactNode {
  if (!active) return null;
  return (
    <span data-sprout-saving="" style={SAVING_HINT_STYLE}>
      Saving…
    </span>
  );
}

// ---- Layout Primitives -----------------------------------------------------

const Stack = ({
  gap = "md",
  align = "stretch",
  padding = "none",
  "data-testid": testId,
  children,
}: BaseProps & { gap?: string; align?: string; padding?: string }) => (
  <div
    data-testid={testId}
    style={{
      display: "flex",
      minWidth: 0,
      flexDirection: "column",
      gap: GAP_PX[gap] ?? 12,
      alignItems: ALIGN_CSS[align] ?? "stretch",
      padding: GAP_PX[padding] ?? 0,
    }}
  >
    {children}
  </div>
);

const Row = ({
  gap = "sm",
  align = "center",
  justify = "start",
  wrap,
  stackBelow,
  "data-testid": testId,
  children,
}: BaseProps & {
  gap?: string;
  align?: string;
  justify?: string;
  wrap?: boolean;
  stackBelow?: "xs" | "sm" | "md";
}) => (
  <div
    data-testid={testId}
    data-sprout-row-stack={stackBelow}
    style={{
      display: "flex",
      minWidth: 0,
      flexDirection: "row",
      flexWrap: wrap ? "wrap" : "nowrap",
      gap: GAP_PX[gap] ?? 8,
      alignItems: ALIGN_CSS[align] ?? "center",
      justifyContent: JUSTIFY_CSS[justify] ?? "flex-start",
    }}
  >
    {children}
  </div>
);

const Grid = ({
  columns = 2,
  gap = "md",
  minItemWidth = 140,
  "data-testid": testId,
  children,
}: BaseProps & { columns?: number; gap?: string; minItemWidth?: number }) => {
  const count = Math.min(4, Math.max(1, Math.round(columns)));
  const px = GAP_PX[gap] ?? 12;
  const minW = Math.min(320, Math.max(80, Math.round(minItemWidth)));
  const col = `max(${minW}px, calc((100% - ${(count - 1) * px}px) / ${count}))`;
  return (
    <div
      data-testid={testId}
      style={{
        display: "grid",
        minWidth: 0,
        gap: px,
        gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${col}), 1fr))`,
      }}
    >
      {children}
    </div>
  );
};

const Box = ({
  padding = "none",
  surface = "transparent",
  bordered,
  clip,
  "data-testid": testId,
  children,
}: BaseProps & { padding?: string; surface?: string; bordered?: boolean; clip?: boolean }) => (
  <div
    data-testid={testId}
    style={{
      minWidth: 0,
      padding: GAP_PX[padding] ?? 0,
      backgroundColor:
        surface === "raised"
          ? "var(--sprout-bg-raised)"
          : surface === "subtle"
            ? "rgba(128,128,128,0.06)"
            : undefined,
      border: bordered ? "1px solid var(--sprout-border)" : undefined,
      borderRadius: bordered || surface !== "transparent" ? "var(--sprout-radius, 8px)" : undefined,
      overflow: clip ? "hidden" : undefined,
    }}
  >
    {children}
  </div>
);

// ---- Typography & Display --------------------------------------------------

const V2Text = ({
  size = "body",
  tone = "default",
  weight = "regular",
  mono,
  truncate,
  "data-testid": testId,
  children,
}: BaseProps & {
  size?: string;
  tone?: string;
  weight?: string;
  mono?: boolean;
  truncate?: boolean;
}) => (
  <span
    data-testid={testId}
    style={{
      overflowWrap: truncate ? undefined : "anywhere",
      fontSize: TEXT_SIZE_PX[size] ?? 14,
      color: TEXT_TONE_COLOR[tone],
      fontWeight: TEXT_WEIGHT[weight],
      fontFamily: mono ? "ui-monospace, SFMono-Regular, Menlo, monospace" : undefined,
      ...(truncate
        ? {
            display: "block",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            minWidth: 0,
          }
        : null),
    }}
  >
    {children}
  </span>
);

const V2Heading = ({
  level = 2,
  "data-testid": testId,
  children,
}: BaseProps & { level?: number }) => {
  const idx = Math.min(4, Math.max(1, Math.round(level))) - 1;
  const Tag = (["h2", "h3", "h4", "h5"] as const)[idx]!;
  return (
    <Tag
      data-testid={testId}
      style={{ margin: 0, fontWeight: 700, lineHeight: 1.25, fontSize: HEADING_PX[idx] }}
    >
      {children}
    </Tag>
  );
};

const V2Status = ({
  variant,
  presence,
  size,
  label,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: BaseProps & {
  variant?: Parameters<typeof Status>[0]["variant"];
  presence?: Parameters<typeof Status>[0]["presence"];
  size?: Parameters<typeof Status>[0]["size"];
  label?: string;
  "aria-label"?: string;
}) => {
  const dot = (
    <Status
      variant={variant}
      presence={presence}
      size={size}
      aria-label={!label ? (ariaLabel ?? presence ?? variant ?? "Status") : undefined}
      data-testid={!label ? testId : undefined}
    />
  );
  if (!label) return dot;
  return (
    <span
      data-testid={testId}
      style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}
    >
      {dot}
      <span>{label}</span>
    </span>
  );
};

const V2Avatar = ({
  name = "",
  size = "md",
  type = "human",
  "data-testid": testId,
}: BaseProps & {
  name?: string;
  size?: Parameters<typeof Avatar>[0]["size"];
  type?: Parameters<typeof Avatar>[0]["type"];
}) => {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join("");
  return (
    <Avatar size={size} type={type} aria-label={name || undefined} data-testid={testId}>
      <AvatarFallback>{initials || undefined}</AvatarFallback>
    </Avatar>
  );
};

const V2Banner = ({
  status = "info",
  size,
  title,
  description,
  slots,
  "data-testid": testId,
  children,
}: BaseProps & {
  status?: Parameters<typeof Banner>[0]["status"];
  size?: Parameters<typeof Banner>[0]["size"];
  title?: string;
  description?: string;
}) => (
  <Banner status={status} size={size} data-testid={testId}>
    {title ? <BannerTitle>{title}</BannerTitle> : null}
    {description || children ? (
      <BannerDescription>{description ?? children}</BannerDescription>
    ) : null}
    {slots?.action ? <BannerAction>{slots.action}</BannerAction> : null}
  </Banner>
);

const V2EmptyState = ({
  title,
  description,
  slots,
  "data-testid": testId,
  children,
}: BaseProps & { title?: string; description?: string }) => (
  <EmptyState data-testid={testId}>
    <EmptyStateContent>
      {title ? <EmptyStateTitle>{title}</EmptyStateTitle> : null}
      {description || children ? (
        <EmptyStateDescription>{description ?? children}</EmptyStateDescription>
      ) : null}
    </EmptyStateContent>
    {slots?.action ? <EmptyStateActions>{slots.action}</EmptyStateActions> : null}
  </EmptyState>
);

const V2Progress = ({
  value = 0,
  max = 100,
  label,
  showValue,
  variant,
  size,
  "data-testid": testId,
}: BaseProps & {
  value?: number;
  max?: number;
  label?: string;
  showValue?: boolean;
  variant?: Parameters<typeof Progress>[0]["variant"];
  size?: Parameters<typeof Progress>[0]["size"];
}) => {
  const safeMax = max > 0 ? max : 100;
  const clamped = Math.max(0, Math.min(value, safeMax));
  return (
    <Progress
      value={clamped}
      max={safeMax}
      variant={variant}
      size={size}
      aria-label={label ?? "Progress"}
      data-testid={testId}
    >
      {label || showValue ? (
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
};

const V2Link = ({
  href,
  variant,
  onClick,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: BaseProps & {
  href?: string;
  variant?: Parameters<typeof TextLink>[0]["variant"];
  onClick?: Handler;
  "aria-label"?: string;
}) => {
  const surface = useSproutSurface();
  const readOnly = surface?.readOnly === true;
  if (!href) {
    return (
      <TextLink
        variant={variant}
        aria-label={ariaLabel}
        data-testid={testId}
        onClick={readOnly || !onClick ? undefined : () => onClick({ $event: { type: "click" } })}
      >
        {children}
      </TextLink>
    );
  }
  const link = surface
    ? surface.linkProps(href, "_blank")
    : isSafeHttpUrl(href)
      ? { href, target: "_blank", rel: "noopener noreferrer" }
      : {};
  return (
    <MarkdownLink
      {...link}
      aria-label={ariaLabel}
      data-testid={testId}
      onClick={readOnly || !onClick ? undefined : () => onClick({ $event: { type: "click" } })}
    >
      {children}
    </MarkdownLink>
  );
};

// ---- Interactive Controls (canonical callbacks, host pending awareness) ----

const V2Button = ({
  variant,
  size,
  disabled,
  onClick,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: BaseProps & {
  variant?: Parameters<typeof Button>[0]["variant"];
  size?: Parameters<typeof Button>[0]["size"];
  disabled?: boolean;
  onClick?: Handler;
  "aria-label"?: string;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  const btn = (
    <Button
      type="button"
      variant={variant}
      size={size}
      disabled={disabled || readOnly || nodeState.stagePending}
      aria-busy={nodeState.stagePending || undefined}
      aria-label={ariaLabel}
      data-testid={testId}
      data-sprout-pending={nodeState.pending || nodeState.stagePending ? "" : undefined}
      onClick={
        readOnly || nodeState.stagePending || !onClick
          ? undefined
          : () => onClick({ $event: { type: "click" } })
      }
    >
      {nodeState.stagePending ? <Spinner size="xs" /> : null}
      {children}
    </Button>
  );
  if (!nodeState.pending || nodeState.stagePending) return btn;
  return (
    <span style={{ display: "inline-flex", alignItems: "center" }}>
      {btn}
      <SavingHint active />
    </span>
  );
};

const V2Input = ({
  label,
  value,
  placeholder,
  type,
  disabled,
  maxLength,
  onValueChange,
  onChange,
  onKeyDown,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: BaseProps & {
  label?: string;
  value?: string;
  placeholder?: string;
  type?: string;
  disabled?: boolean;
  maxLength?: number;
  onValueChange?: Handler;
  onChange?: Handler;
  onKeyDown?: Handler;
  "aria-label"?: string;
}) => {
  const id = useId();
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  const guard = useTextInputGuard<HTMLInputElement>(value, (ev) => {
    if (readOnly) return false;
    const next = ev.currentTarget.value;
    if (onValueChange) return onValueChange(next);
    if (onChange) return onChange({ $event: { type: "change", value: next } });
    return undefined;
  });
  const field = (
    <Input
      id={id}
      {...(guard.value !== undefined ? { value: guard.value } : {})}
      placeholder={placeholder}
      type={type}
      maxLength={maxLength}
      disabled={disabled || readOnly}
      readOnly={readOnly || undefined}
      aria-label={ariaLabel}
      data-testid={testId}
      data-sprout-pending={nodeState.pending ? "" : undefined}
      onChange={readOnly ? undefined : guard.onChange}
      onKeyDown={
        readOnly || !onKeyDown
          ? undefined
          : (ev) =>
              onKeyDown({
                $event: { type: "keydown", key: ev.key, code: ev.code, value: ev.currentTarget.value },
              })
      }
      onCompositionStart={readOnly ? undefined : guard.onCompositionStart}
      onCompositionEnd={readOnly ? undefined : guard.onCompositionEnd}
    />
  );
  if (!label && !nodeState.pending) return field;
  return (
    <div style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: 4 }}>
      {label ? <Label htmlFor={id}>{label}</Label> : null}
      {field}
      <SavingHint active={nodeState.pending} />
    </div>
  );
};

const V2Textarea = ({
  label,
  value,
  placeholder,
  rows = 3,
  disabled,
  maxLength,
  onValueChange,
  onChange,
  onKeyDown,
  "aria-label": ariaLabel,
  "data-testid": testId,
}: BaseProps & {
  label?: string;
  value?: string;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  maxLength?: number;
  onValueChange?: Handler;
  onChange?: Handler;
  onKeyDown?: Handler;
  "aria-label"?: string;
}) => {
  const id = useId();
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  const guard = useTextInputGuard<HTMLTextAreaElement>(value, (ev) => {
    if (readOnly) return false;
    const next = ev.currentTarget.value;
    if (onValueChange) return onValueChange(next);
    if (onChange) return onChange({ $event: { type: "change", value: next } });
    return undefined;
  });
  const field = (
    <Textarea
      id={id}
      {...(guard.value !== undefined ? { value: guard.value } : {})}
      placeholder={placeholder}
      rows={Math.min(12, Math.max(2, Math.round(rows)))}
      maxLength={maxLength}
      disabled={disabled || readOnly}
      readOnly={readOnly || undefined}
      aria-label={ariaLabel}
      data-testid={testId}
      data-sprout-pending={nodeState.pending ? "" : undefined}
      onChange={readOnly ? undefined : guard.onChange}
      onKeyDown={
        readOnly || !onKeyDown
          ? undefined
          : (ev) =>
              onKeyDown({
                $event: { type: "keydown", key: ev.key, code: ev.code, value: ev.currentTarget.value },
              })
      }
      onCompositionStart={readOnly ? undefined : guard.onCompositionStart}
      onCompositionEnd={readOnly ? undefined : guard.onCompositionEnd}
    />
  );
  if (!label && !nodeState.pending) return field;
  return (
    <div style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: 4 }}>
      {label ? <Label htmlFor={id}>{label}</Label> : null}
      {field}
      <SavingHint active={nodeState.pending} />
    </div>
  );
};

const CHOICE_STYLE: CSSProperties = { display: "inline-flex", cursor: "pointer", alignItems: "center", gap: 8 };

const V2Checkbox = ({
  label,
  checked = false,
  disabled,
  shape,
  onCheckedChange,
  onChange,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: BaseProps & {
  label?: string;
  checked?: boolean;
  disabled?: boolean;
  shape?: "square" | "circle";
  onCheckedChange?: Handler;
  onChange?: Handler;
  "aria-label"?: string;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  const handleCheckedChange = (c: boolean | "indeterminate") => {
    const next = c === true;
    if (onCheckedChange) onCheckedChange(next);
    else if (onChange) onChange({ $event: { type: "change", checked: next, value: String(next) } });
  };
  const box = (
    <Checkbox
      checked={Boolean(checked)}
      disabled={disabled || readOnly}
      shape={shape}
      aria-label={ariaLabel}
      data-testid={testId}
      onCheckedChange={readOnly ? undefined : handleCheckedChange}
    />
  );
  const content = label ?? children;
  if (!content && !nodeState.pending) return box;
  return (
    <label style={CHOICE_STYLE} data-sprout-pending={nodeState.pending ? "" : undefined}>
      {box}
      {content ? <span>{content}</span> : null}
      <SavingHint active={nodeState.pending} />
    </label>
  );
};

const V2Switch = ({
  label,
  checked = false,
  disabled,
  onCheckedChange,
  onChange,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: BaseProps & {
  label?: string;
  checked?: boolean;
  disabled?: boolean;
  onCheckedChange?: Handler;
  onChange?: Handler;
  "aria-label"?: string;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  const handleCheckedChange = (c: boolean) => {
    const next = c === true;
    if (onCheckedChange) onCheckedChange(next);
    else if (onChange) onChange({ $event: { type: "change", checked: next, value: String(next) } });
  };
  const sw = (
    <Switch
      checked={Boolean(checked)}
      disabled={disabled || readOnly}
      aria-label={ariaLabel}
      data-testid={testId}
      onCheckedChange={readOnly ? undefined : handleCheckedChange}
    />
  );
  const content = label ?? children;
  if (!content && !nodeState.pending) return sw;
  return (
    <label style={CHOICE_STYLE} data-sprout-pending={nodeState.pending ? "" : undefined}>
      {sw}
      {content ? <span>{content}</span> : null}
      <SavingHint active={nodeState.pending} />
    </label>
  );
};

const V2RadioGroup = ({
  value,
  defaultValue,
  disabled,
  onValueChange,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: BaseProps & {
  value?: string;
  defaultValue?: string;
  disabled?: boolean;
  onValueChange?: Handler;
  "aria-label"?: string;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  return (
    <div data-sprout-pending={nodeState.pending ? "" : undefined}>
      <RadioGroup
        {...(value !== undefined ? { value } : { defaultValue })}
        disabled={disabled || readOnly}
        aria-label={ariaLabel}
        data-testid={testId}
        onValueChange={readOnly || !onValueChange ? undefined : (v) => onValueChange(String(v))}
      >
        {children}
      </RadioGroup>
      <SavingHint active={nodeState.pending} />
    </div>
  );
};

const V2RadioItem = ({
  value = "",
  label,
  disabled,
  "data-testid": testId,
  children,
}: BaseProps & { value?: string; label?: string; disabled?: boolean }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const content = label ?? children;
  const radio = <RadioGroupItem value={value} disabled={disabled || readOnly} data-testid={testId} />;
  return content ? (
    <label style={CHOICE_STYLE}>
      {radio}
      <span>{content}</span>
    </label>
  ) : (
    radio
  );
};

const V2SegmentedControl = ({
  value,
  defaultValue,
  disabled,
  onValueChange,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: BaseProps & {
  value?: string;
  defaultValue?: string;
  disabled?: boolean;
  onValueChange?: Handler;
  "aria-label"?: string;
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  return (
    <span style={{ display: "inline-flex", alignItems: "center" }}>
      <SegmentedControl
        {...(value !== undefined ? { value } : { defaultValue })}
        disabled={disabled || readOnly}
        aria-label={ariaLabel}
        data-testid={testId}
        onValueChange={readOnly || !onValueChange ? undefined : (v) => onValueChange(String(v))}
      >
        {children}
      </SegmentedControl>
      <SavingHint active={nodeState.pending} />
    </span>
  );
};

const V2SegmentedItem = ({
  value = "",
  label,
  count,
  disabled,
  "data-testid": testId,
  children,
}: BaseProps & { value?: string; label?: string; count?: number; disabled?: boolean }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  return (
    <SegmentedControlItem value={value} disabled={disabled || readOnly} data-testid={testId}>
      <SegmentedControlLabel>{label ?? children}</SegmentedControlLabel>
      {count !== undefined ? <SegmentedControlCount>{count}</SegmentedControlCount> : null}
    </SegmentedControlItem>
  );
};

const V2Select = ({
  label,
  value,
  placeholder = "Select…",
  disabled,
  options,
  onValueChange,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: BaseProps & {
  label?: string;
  value?: string;
  placeholder?: string;
  disabled?: boolean;
  options?: readonly string[];
  onValueChange?: Handler;
  "aria-label"?: string;
}) => {
  const id = useId();
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  const control = (
    <Select
      value={value ?? null}
      disabled={disabled || readOnly}
      onValueChange={
        readOnly || !onValueChange
          ? undefined
          : (v) => {
              if (typeof v === "string") onValueChange(v);
            }
      }
    >
      <SelectTrigger id={id} aria-label={ariaLabel ?? label} data-testid={testId}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options
          ? options.map((opt) => (
              <SelectItem key={opt} value={opt}>
                <SelectItemText>{opt}</SelectItemText>
              </SelectItem>
            ))
          : children}
      </SelectContent>
    </Select>
  );
  if (!label && !nodeState.pending) return control;
  return (
    <div style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: 4 }}>
      {label ? <Label htmlFor={id}>{label}</Label> : null}
      {control}
      <SavingHint active={nodeState.pending} />
    </div>
  );
};

const V2SelectItem = ({
  value = "",
  label,
  disabled,
  children,
}: BaseProps & { value?: string; label?: string; disabled?: boolean }) => (
  <SelectItem value={value} disabled={disabled}>
    <SelectItemText>{label ?? children ?? value}</SelectItemText>
  </SelectItem>
);

const V2Tabs = ({
  value,
  defaultValue,
  onValueChange,
  "data-testid": testId,
  children,
}: BaseProps & { value?: string; defaultValue?: string; onValueChange?: Handler }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  return (
    <Tabs
      {...(value !== undefined ? { value } : { defaultValue })}
      data-testid={testId}
      onValueChange={readOnly || !onValueChange ? undefined : (v) => onValueChange(String(v))}
    >
      {children}
    </Tabs>
  );
};

const V2TabsTab = ({
  value = "",
  disabled,
  "data-testid": testId,
  children,
}: BaseProps & { value?: string; disabled?: boolean }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  return (
    <TabsTab value={value} disabled={disabled || readOnly} data-testid={testId}>
      {children}
    </TabsTab>
  );
};

// ---- Native Host Overlays via `slots` (Base UI Portals) --------------------

const V2Tooltip = ({
  content,
  side,
  align,
  slots,
  "data-testid": testId,
  children,
}: BaseProps & {
  content?: string;
  side?: Parameters<typeof TooltipContent>[0]["side"];
  align?: Parameters<typeof TooltipContent>[0]["align"];
}) => {
  const triggerNode = slots?.trigger ?? children;
  const contentNode = slots?.content ?? content;
  if (!triggerNode) return null;
  if (!contentNode) return <>{triggerNode}</>;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger render={<span data-testid={testId} style={{ display: "inline-flex" }} />}>
          {triggerNode}
        </TooltipTrigger>
        <TooltipContent side={side} align={align}>
          {contentNode}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

const V2Popover = ({
  title,
  description,
  side,
  align,
  slots,
  "data-testid": testId,
  children,
}: BaseProps & {
  title?: string;
  description?: string;
  side?: Parameters<typeof PopoverContent>[0]["side"];
  align?: Parameters<typeof PopoverContent>[0]["align"];
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const triggerNode = slots?.trigger;
  const bodyNode = slots?.content ?? children;
  if (!triggerNode) return null;
  return (
    <Popover>
      <PopoverTrigger
        disabled={readOnly}
        nativeButton={false}
        render={<span data-testid={testId} style={{ display: "inline-flex" }} />}
      >
        {triggerNode}
      </PopoverTrigger>
      <PopoverContent side={side} align={align}>
        {title || description ? (
          <PopoverHeader>
            {title ? <PopoverTitle>{title}</PopoverTitle> : null}
            {description ? <PopoverDescription>{description}</PopoverDescription> : null}
          </PopoverHeader>
        ) : null}
        {bodyNode}
      </PopoverContent>
    </Popover>
  );
};

const V2Dialog = ({
  title,
  description,
  size = "sm",
  slots,
  "data-testid": testId,
  children,
}: BaseProps & {
  title?: string;
  description?: string;
  size?: Parameters<typeof DialogContent>[0]["size"];
}) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const triggerNode = slots?.trigger;
  const bodyNode = slots?.content ?? children;
  if (!triggerNode) return null;
  return (
    <Dialog>
      <DialogTrigger
        disabled={readOnly}
        nativeButton={false}
        render={<span data-testid={testId} style={{ display: "inline-flex" }} />}
      >
        {triggerNode}
      </DialogTrigger>
      <DialogContent size={size}>
        {title || description ? (
          <DialogHeader>
            {title ? <DialogTitle>{title}</DialogTitle> : null}
            {description ? <DialogDescription>{description}</DialogDescription> : null}
          </DialogHeader>
        ) : null}
        {bodyNode ? <DialogBody>{bodyNode}</DialogBody> : null}
        {slots?.footer ? <DialogFooter>{slots.footer}</DialogFooter> : null}
      </DialogContent>
    </Dialog>
  );
};

// ---- Exported `raft-ui@1` Catalog ------------------------------------------

export const RAFT_UI_V1_COMPONENTS: V2ComponentMap = {
  Stack,
  Row,
  Grid,
  Box,
  Divider: ({ orientation }: { orientation?: "horizontal" | "vertical" }) => (
    <Separator orientation={orientation} />
  ),
  Separator: ({ orientation }: { orientation?: "horizontal" | "vertical" }) => (
    <Separator orientation={orientation} />
  ),
  Text: V2Text,
  Heading: V2Heading,
  Badge: ({
    variant,
    appearance,
    "data-testid": testId,
    children,
  }: BaseProps & {
    variant?: Parameters<typeof Badge>[0]["variant"];
    appearance?: Parameters<typeof Badge>[0]["appearance"];
  }) => (
    <Badge variant={variant} appearance={appearance} data-testid={testId}>
      {children}
    </Badge>
  ),
  Status: V2Status,
  Avatar: V2Avatar,
  Banner: V2Banner,
  EmptyState: V2EmptyState,
  Progress: V2Progress,
  Skeleton: ({ variant }: { variant?: Parameters<typeof Skeleton>[0]["variant"] }) => (
    <Skeleton variant={variant} />
  ),
  Spinner: ({ size }: { size?: Parameters<typeof Spinner>[0]["size"] }) => <Spinner size={size} />,
  Link: V2Link,
  Card: ({ "data-testid": testId, children }: BaseProps) => <Card data-testid={testId}>{children}</Card>,
  CardHeader: ({ "data-testid": testId, children }: BaseProps) => (
    <CardHeader data-testid={testId}>{children}</CardHeader>
  ),
  CardTitle: ({ "data-testid": testId, children }: BaseProps) => (
    <CardTitle data-testid={testId}>{children}</CardTitle>
  ),
  CardDescription: ({ "data-testid": testId, children }: BaseProps) => (
    <CardDescription data-testid={testId}>{children}</CardDescription>
  ),
  CardContent: ({ "data-testid": testId, children }: BaseProps) => (
    <CardContent data-testid={testId}>{children}</CardContent>
  ),
  CardFooter: ({ "data-testid": testId, children }: BaseProps) => (
    <CardFooter data-testid={testId}>{children}</CardFooter>
  ),
  Table: ({ "data-testid": testId, children }: BaseProps) => (
    <div style={{ minWidth: 0, overflowX: "auto" }} data-testid={testId}>
      <Table>{children}</Table>
    </div>
  ),
  TableHeader: ({ "data-testid": testId, children }: BaseProps) => (
    <TableHeader data-testid={testId}>{children}</TableHeader>
  ),
  TableBody: ({ "data-testid": testId, children }: BaseProps) => (
    <TableBody data-testid={testId}>{children}</TableBody>
  ),
  TableRow: ({ "data-testid": testId, children }: BaseProps) => (
    <TableRow data-testid={testId}>{children}</TableRow>
  ),
  TableHead: ({ align, "data-testid": testId, children }: BaseProps & { align?: "left" | "right" }) => (
    <TableHead align={align} data-testid={testId}>
      {children}
    </TableHead>
  ),
  TableCell: ({ align, "data-testid": testId, children }: BaseProps & { align?: "left" | "right" }) => (
    <TableCell align={align} data-testid={testId}>
      {children}
    </TableCell>
  ),
  DescriptionList: ({
    direction,
    "data-testid": testId,
    children,
  }: BaseProps & { direction?: Parameters<typeof DescriptionList>[0]["direction"] }) => (
    <DescriptionList direction={direction} data-testid={testId}>
      {children}
    </DescriptionList>
  ),
  DescriptionItem: ({
    term,
    detail,
    "data-testid": testId,
    children,
  }: BaseProps & { term?: string; detail?: string }) => (
    <DescriptionItem data-testid={testId}>
      {term ? <DescriptionTerm>{term}</DescriptionTerm> : null}
      <DescriptionDetails>{detail ?? children}</DescriptionDetails>
    </DescriptionItem>
  ),
  Button: V2Button,
  Input: V2Input,
  Textarea: V2Textarea,
  Checkbox: V2Checkbox,
  Switch: V2Switch,
  RadioGroup: V2RadioGroup,
  RadioItem: V2RadioItem,
  SegmentedControl: V2SegmentedControl,
  SegmentedItem: V2SegmentedItem,
  Select: V2Select,
  SelectItem: V2SelectItem,
  Tabs: V2Tabs,
  TabsList: ({
    variant,
    "data-testid": testId,
    children,
  }: BaseProps & { variant?: Parameters<typeof TabsList>[0]["variant"] }) => (
    <TabsList variant={variant} data-testid={testId}>
      {children}
    </TabsList>
  ),
  TabsTab: V2TabsTab,
  TabsPanel: ({ value = "", "data-testid": testId, children }: BaseProps & { value?: string }) => (
    <TabsPanel value={value} data-testid={testId}>
      {children}
    </TabsPanel>
  ),
  Tooltip: V2Tooltip,
  Popover: V2Popover,
  Dialog: V2Dialog,
};

export const RAFT_UI_V1_CATALOG: SproutCatalog = {
  version: RAFT_UI_CATALOG_VERSION,
  policy: RAFT_UI_V1_POLICY,
  components: RAFT_UI_V1_COMPONENTS,
  componentNames: RAFT_UI_V1_COMPONENT_NAMES,
};
