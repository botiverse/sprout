/**
 * `raft-ui@1` Tier 1 React component implementations for `@sprout/react`.
 *
 * Architecture & UX guarantees (`raft-design#1608`):
 * - Zero QuickJS / compiler dependency: imports strictly from `@sprout/react/static`.
 * - Aligned 1:1 with real `@botiverse/raft-ui` component props (zero blind multi-callback spraying).
 * - Native host overlays (`Tooltip`, `Popover`) mount via Base UI Portals using `slots`,
 *   bounded to card attribution rules (no card modal `Dialog`, `Popover` <= 400px / 50vh with
 *   host-owned `sourceFooter`, `Tooltip` plain-text-only clamped to 2 lines).
 * - Host-owned node states (`useSproutNodeState`): renders passive pending opacity (`data-sprout-pending`),
 *   inline `<Spinner>` on stage-pending buttons, and passive neutral conflict outline + `aria-describedby`
 *   (`data-sprout-conflict-field`, never red `data-invalid` or `aria-invalid`, zero host text/buttons inside).
 * - Read-only / locked / offline >5s mode replaces interactive controls with clean read-only results
 *   (check/empty marks, selected `"Your choice"` / `"你的选择"` indicator, plain text values) —
 *   NEVER renders dead `disabled` buttons or dimmed gray forms.
 * - Text fields (`Input`, `Textarea`) enforce CJK IME protection and draft retention via `useTextInputGuard`.
 */
import { Children, Fragment, createContext, isValidElement, useContext, useId } from "react";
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
  cn,
  messageCard,
} from "@botiverse/raft-ui";
import { isSafeHttpUrl } from "@sprout/protocol/vnode";
import {
  MAX_HOST_NAME_CHARS,
  sanitizeHostDisplayText,
} from "@sprout/react/host-text";
import {
  SproutNodeContext,
  useSproutNodeState,
  useSproutSurface,
  useSproutView,
  useTextInputGuard,
} from "@sprout/react/static";
import type { SproutCatalog, SproutLocale, V2ComponentMap } from "@sprout/react/static";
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
  className?: string;
  style?: CSSProperties;
  "data-testid"?: string;
};

const SelectionValueContext = createContext<string | undefined>(undefined);
const InsideSelectContext = createContext(false);
const InsideTabsContext = createContext(false);
const InsideTabsListContext = createContext(false);
const cardRecipe = messageCard();
const SAFE_INPUT_TYPES = new Set(["text", "search", "email", "url", "number"]);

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
const TEXT_SIZE_PX: Readonly<Record<string, number>> = { xs: 12, sm: 13, body: 14, lg: 16 };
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

const READONLY_VALUE_STYLE: CSSProperties = {
  fontSize: 14,
  lineHeight: 1.5,
  color: "var(--foreground, var(--sprout-fg))",
  overflowWrap: "anywhere",
};

const READONLY_ROW_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
  fontSize: 14,
  lineHeight: 1.4,
  color: "var(--foreground, var(--sprout-fg))",
};

function useLocale(): SproutLocale {
  return useSproutView()?.locale ?? "en";
}

/**
 * Derives a per-card scoped control ID for `<Label htmlFor>` + `<Input>` / `<Textarea>` / `<Select>`
 * so multiple cards rendered in separate React roots never collide on bare React `useId()` (`_R_p_`).
 * Returns `undefined` during unseeded SSR (when `scopePrefix === ""`) to prevent cross-card SSR collisions.
 */
function useScopedControlId(): string | undefined {
  const reactId = useId();
  const view = useSproutView();
  const prefix = view?.scopePrefix;
  if (prefix === "") return undefined;
  const clean = reactId.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "0";
  return prefix ? `${prefix}ctl_${clean}` : reactId;
}

function ReadOnlyCheckMark({ checked }: { checked: boolean }): ReactNode {
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 16,
        height: 16,
        flexShrink: 0,
        borderRadius: 4,
        border: checked
          ? "1px solid var(--foreground-muted, var(--sprout-fg-muted))"
          : "1px solid var(--border, var(--sprout-border))",
        color: checked
          ? "var(--foreground, var(--sprout-fg))"
          : "var(--foreground-hint, var(--sprout-fg-muted))",
        fontSize: 12,
        fontWeight: 700,
      }}
    >
      {checked ? "✓" : ""}
    </span>
  );
}

// ---- Layout Primitives -----------------------------------------------------

const Stack = ({
  gap = "md",
  align = "stretch",
  padding = "none",
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { gap?: string; align?: string; padding?: string }) => (
  <div
    data-testid={testId}
    className={className}
    style={{
      display: "flex",
      minWidth: 0,
      flexDirection: "column",
      gap: GAP_PX[gap] ?? 12,
      alignItems: ALIGN_CSS[align] ?? "stretch",
      padding: GAP_PX[padding] ?? 0,
      ...style,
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
  className,
  style,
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
    className={className}
    style={{
      display: "flex",
      minWidth: 0,
      flexDirection: "row",
      flexWrap: wrap ? "wrap" : "nowrap",
      gap: GAP_PX[gap] ?? 8,
      alignItems: ALIGN_CSS[align] ?? "center",
      justifyContent: JUSTIFY_CSS[justify] ?? "flex-start",
      ...style,
    }}
  >
    {children}
  </div>
);

const Grid = ({
  columns = 2,
  gap = "md",
  minItemWidth = 140,
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { columns?: number; gap?: string; minItemWidth?: number }) => {
  const safeCols = typeof columns === "number" && Number.isFinite(columns) ? columns : 2;
  const safeMin = typeof minItemWidth === "number" && Number.isFinite(minItemWidth) ? minItemWidth : 140;
  const count = Math.min(4, Math.max(1, Math.round(safeCols)));
  const px = GAP_PX[gap] ?? 12;
  const minW = Math.min(320, Math.max(80, Math.round(safeMin)));
  const col = `max(${minW}px, calc((100% - ${(count - 1) * px}px) / ${count}))`;
  return (
    <div
      data-testid={testId}
      className={className}
      style={{
        display: "grid",
        minWidth: 0,
        gap: px,
        gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${col}), 1fr))`,
        ...style,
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
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { padding?: string; surface?: string; bordered?: boolean; clip?: boolean }) => (
  <div
    data-testid={testId}
    className={className}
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
      ...style,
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
  className,
  style,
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
    className={className}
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
      ...style,
    }}
  >
    {children}
  </span>
);

const V2Heading = ({
  level = 2,
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { level?: number }) => {
  const safeLevel = typeof level === "number" && Number.isFinite(level) ? level : 2;
  const idx = Math.min(4, Math.max(1, Math.round(safeLevel))) - 1;
  const Tag = (["h2", "h3", "h4", "h5"] as const)[idx]!;
  return (
    <Tag
      data-testid={testId}
      className={className}
      style={{ margin: 0, fontWeight: 700, lineHeight: 1.25, fontSize: HEADING_PX[idx], ...style }}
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
  className,
  style,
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
      className={!label ? className : undefined}
      style={!label ? style : undefined}
      aria-label={!label ? (ariaLabel ?? presence ?? variant ?? "Status") : undefined}
      data-testid={!label ? testId : undefined}
    />
  );
  if (!label) return dot;
  return (
    <span
      data-testid={testId}
      className={className}
      style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, ...style }}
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
  className,
  style,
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
    .map((w) => (Array.from(w)[0] ?? "").toUpperCase())
    .join("");
  return (
    <Avatar
      size={size}
      type={type}
      className={className}
      style={style}
      aria-label={name || undefined}
      data-testid={testId}
    >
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
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & {
  status?: Parameters<typeof Banner>[0]["status"];
  size?: Parameters<typeof Banner>[0]["size"];
  title?: string;
  description?: string;
}) => (
  <Banner status={status} size={size} className={className} style={style} data-testid={testId}>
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
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { title?: string; description?: string }) => (
  <EmptyState className={className} style={style} data-testid={testId}>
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
  className,
  style,
  "data-testid": testId,
}: BaseProps & {
  value?: number;
  max?: number;
  label?: string;
  showValue?: boolean;
  variant?: Parameters<typeof Progress>[0]["variant"];
  size?: Parameters<typeof Progress>[0]["size"];
}) => {
  const safeMax = typeof max === "number" && Number.isFinite(max) && max > 0 ? max : 100;
  const safeVal = typeof value === "number" && Number.isFinite(value) ? value : 0;
  const clamped = Math.max(0, Math.min(safeVal, safeMax));
  return (
    <Progress
      value={clamped}
      max={safeMax}
      variant={variant}
      size={size}
      className={className}
      style={style}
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
  className,
  style,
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
    if (readOnly) {
      return (
        <span
          data-testid={testId}
          data-sprout-readonly-control="link"
          className={className}
          style={{ ...READONLY_VALUE_STYLE, ...style }}
        >
          {children}
        </span>
      );
    }
    return (
      <TextLink
        variant={variant}
        className={className}
        style={style}
        aria-label={ariaLabel}
        data-testid={testId}
        onClick={!onClick ? undefined : () => onClick({ $event: { type: "click" } })}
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
      className={className}
      style={style}
      aria-label={ariaLabel}
      data-testid={testId}
      onClick={readOnly || !onClick ? undefined : () => onClick({ $event: { type: "click" } })}
    >
      {children}
    </MarkdownLink>
  );
};

// ---- Interactive Controls (read-only result mode + host pending awareness) --

const V2Button = ({
  type,
  variant,
  size,
  disabled,
  onClick,
  className,
  style,
  "aria-label": ariaLabel,
  "data-testid": testId,
  children,
}: BaseProps & {
  type?: "button" | "submit" | "reset";
  variant?: Parameters<typeof Button>[0]["variant"];
  size?: Parameters<typeof Button>[0]["size"];
  disabled?: boolean;
  onClick?: Handler;
  "aria-label"?: string;
}) => {
  const surface = useSproutSurface();
  const readOnly = surface?.readOnly === true;
  const nodeState = useSproutNodeState();
  const htmlButtonType =
    type === "submit" || type === "reset" || type === "button"
      ? type
      : onClick
        ? "button"
        : "submit";

  // Per raft-design#1608: locked / offline >5s cards NEVER show dead unclickable buttons.
  if (readOnly) {
    return (
      <span
        data-testid={testId}
        data-sprout-readonly-control="button"
        aria-label={ariaLabel}
        className={className}
        style={{
          ...READONLY_VALUE_STYLE,
          fontWeight: variant === "primary" || variant === "accent" ? 600 : undefined,
          ...style,
        }}
      >
        {children}
      </span>
    );
  }

  return (
    <Button
      type={htmlButtonType}
      variant={variant}
      size={size}
      className={className}
      style={style}
      disabled={disabled || nodeState.stagePending}
      aria-busy={nodeState.stagePending || undefined}
      aria-label={ariaLabel}
      data-testid={testId}
      data-sprout-pending={nodeState.pending || nodeState.stagePending ? "" : undefined}
      onClick={
        disabled || nodeState.stagePending || !onClick
          ? undefined
          : () => onClick({ $event: { type: "click" } })
      }
    >
      {nodeState.stagePending ? <Spinner size="xs" /> : null}
      {children}
    </Button>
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
  className,
  style,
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
  const id = useScopedControlId();
  const view = useSproutView();
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  const effectiveValue =
    nodeState.conflict && nodeState.conflictDraft !== undefined
      ? nodeState.conflictDraft
      : value;
  const guard = useTextInputGuard<HTMLInputElement>(effectiveValue, (ev) => {
    if (readOnly) return false;
    const next = ev.currentTarget.value;
    if (nodeState.conflict && nodeState.nodeId) {
      view?.onConflictDraftChange?.(nodeState.nodeId, next);
    }
    if (onValueChange) return onValueChange(next);
    if (onChange) return onChange({ $event: { type: "change", value: next } });
    return undefined;
  });

  if (readOnly) {
    const shown = guard.value && guard.value.length > 0 ? guard.value : "—";
    return (
      <div
        data-testid={testId}
        data-sprout-readonly-control="input"
        style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: 2 }}
      >
        {label ? <span style={{ fontSize: 12, color: "var(--foreground-muted, var(--sprout-fg-muted))" }}>{label}</span> : null}
        <span style={READONLY_VALUE_STYLE}>{shown}</span>
      </div>
    );
  }

  const safeType = typeof type === "string" && SAFE_INPUT_TYPES.has(type) ? type : "text";
  const safeMaxLength =
    typeof maxLength === "number" && Number.isFinite(maxLength) && maxLength > 0
      ? Math.min(10_000, Math.round(maxLength))
      : undefined;

  const field = (
    <Input
      id={id}
      {...(guard.value !== undefined ? { value: guard.value } : {})}
      placeholder={placeholder}
      type={safeType}
      maxLength={safeMaxLength}
      disabled={disabled}
      className={className}
      style={style}
      aria-label={ariaLabel}
      aria-describedby={nodeState.conflictDescribedBy || undefined}
      data-testid={testId}
      data-sprout-pending={nodeState.pending ? "" : undefined}
      data-sprout-conflict-field={nodeState.conflict ? "" : undefined}
      onChange={guard.onChange}
      onKeyDown={
        !onKeyDown
          ? undefined
          : (ev) => {
              if (
                guard.composing ||
                ev.nativeEvent.isComposing ||
                ev.keyCode === 229
              ) {
                return;
              }
              onKeyDown({
                $event: {
                  type: "keydown",
                  key: ev.key,
                  code: ev.code,
                  value: ev.currentTarget.value,
                  altKey: ev.altKey,
                  ctrlKey: ev.ctrlKey,
                  metaKey: ev.metaKey,
                  shiftKey: ev.shiftKey,
                  repeat: ev.repeat,
                  isComposing: false,
                },
              });
            }
      }
      onCompositionStart={guard.onCompositionStart}
      onCompositionEnd={guard.onCompositionEnd}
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
  className,
  style,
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
  const id = useScopedControlId();
  const view = useSproutView();
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();
  const effectiveValue =
    nodeState.conflict && nodeState.conflictDraft !== undefined
      ? nodeState.conflictDraft
      : value;
  const guard = useTextInputGuard<HTMLTextAreaElement>(effectiveValue, (ev) => {
    if (readOnly) return false;
    const next = ev.currentTarget.value;
    if (nodeState.conflict && nodeState.nodeId) {
      view?.onConflictDraftChange?.(nodeState.nodeId, next);
    }
    if (onValueChange) return onValueChange(next);
    if (onChange) return onChange({ $event: { type: "change", value: next } });
    return undefined;
  });

  if (readOnly) {
    const shown = guard.value && guard.value.length > 0 ? guard.value : "—";
    return (
      <div
        data-testid={testId}
        data-sprout-readonly-control="textarea"
        style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: 2 }}
      >
        {label ? <span style={{ fontSize: 12, color: "var(--foreground-muted, var(--sprout-fg-muted))" }}>{label}</span> : null}
        <span style={{ ...READONLY_VALUE_STYLE, whiteSpace: "pre-wrap" }}>{shown}</span>
      </div>
    );
  }

  const safeRows = typeof rows === "number" && Number.isFinite(rows) ? rows : 3;
  const safeMaxLength =
    typeof maxLength === "number" && Number.isFinite(maxLength) && maxLength > 0
      ? Math.min(20_000, Math.round(maxLength))
      : undefined;

  const field = (
    <Textarea
      id={id}
      {...(guard.value !== undefined ? { value: guard.value } : {})}
      placeholder={placeholder}
      rows={Math.min(12, Math.max(2, Math.round(safeRows)))}
      maxLength={safeMaxLength}
      disabled={disabled}
      className={className}
      style={style}
      aria-label={ariaLabel}
      aria-describedby={nodeState.conflictDescribedBy || undefined}
      data-testid={testId}
      data-sprout-pending={nodeState.pending ? "" : undefined}
      data-sprout-conflict-field={nodeState.conflict ? "" : undefined}
      onChange={guard.onChange}
      onKeyDown={
        !onKeyDown
          ? undefined
          : (ev) => {
              if (
                guard.composing ||
                ev.nativeEvent.isComposing ||
                ev.keyCode === 229
              ) {
                return;
              }
              onKeyDown({
                $event: {
                  type: "keydown",
                  key: ev.key,
                  code: ev.code,
                  value: ev.currentTarget.value,
                  altKey: ev.altKey,
                  ctrlKey: ev.ctrlKey,
                  metaKey: ev.metaKey,
                  shiftKey: ev.shiftKey,
                  repeat: ev.repeat,
                  isComposing: false,
                },
              });
            }
      }
      onCompositionStart={guard.onCompositionStart}
      onCompositionEnd={guard.onCompositionEnd}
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

const V2Checkbox = ({
  label,
  checked = false,
  disabled,
  shape,
  onCheckedChange,
  onChange,
  className,
  style,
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
  const isChecked = Boolean(checked);
  const content = label ?? children;

  // Per raft-design#1608: read-only / locked / offline >5s renders clean check/empty marks, NOT disabled checkboxes.
  if (readOnly) {
    return (
      <span
        data-testid={testId}
        data-sprout-readonly-control="checkbox"
        data-checked={isChecked ? "true" : "false"}
        aria-label={ariaLabel}
        className={className}
        style={{ ...READONLY_ROW_STYLE, ...style }}
      >
        <ReadOnlyCheckMark checked={isChecked} />
        {content ? <span>{content}</span> : null}
      </span>
    );
  }

  const handleCheckedChange = (c: boolean | "indeterminate") => {
    const next = c === true;
    if (onCheckedChange) onCheckedChange(next);
    else if (onChange) onChange({ $event: { type: "change", checked: next, value: String(next) } });
  };
  const box = (
    <Checkbox
      checked={isChecked}
      disabled={disabled}
      shape={shape}
      className={!content ? className : undefined}
      style={!content ? style : undefined}
      aria-label={ariaLabel}
      data-testid={testId}
      data-sprout-pending={!content && nodeState.pending ? "" : undefined}
      onCheckedChange={handleCheckedChange}
    />
  );
  if (!content) return box;
  return (
    <label className={className} style={{ ...CHOICE_STYLE, ...style }} data-sprout-pending={nodeState.pending ? "" : undefined}>
      {box}
      <span>{content}</span>
    </label>
  );
};

const V2Switch = ({
  label,
  checked = false,
  disabled,
  onCheckedChange,
  onChange,
  className,
  style,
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
  const isChecked = Boolean(checked);
  const content = label ?? children;

  if (readOnly) {
    return (
      <span
        data-testid={testId}
        data-sprout-readonly-control="switch"
        data-checked={isChecked ? "true" : "false"}
        aria-label={ariaLabel}
        className={className}
        style={{ ...READONLY_ROW_STYLE, ...style }}
      >
        <ReadOnlyCheckMark checked={isChecked} />
        {content ? <span>{content}</span> : null}
      </span>
    );
  }

  const handleCheckedChange = (c: boolean) => {
    const next = c === true;
    if (onCheckedChange) onCheckedChange(next);
    else if (onChange) onChange({ $event: { type: "change", checked: next, value: String(next) } });
  };
  const sw = (
    <Switch
      checked={isChecked}
      disabled={disabled}
      className={!content ? className : undefined}
      style={!content ? style : undefined}
      aria-label={ariaLabel}
      data-testid={testId}
      data-sprout-pending={!content && nodeState.pending ? "" : undefined}
      onCheckedChange={handleCheckedChange}
    />
  );
  if (!content) return sw;
  return (
    <label className={className} style={{ ...CHOICE_STYLE, ...style }} data-sprout-pending={nodeState.pending ? "" : undefined}>
      {sw}
      <span>{content}</span>
    </label>
  );
};

const V2RadioGroup = ({
  value,
  defaultValue,
  disabled,
  onValueChange,
  className,
  style,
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
  const selected = value ?? defaultValue;

  if (readOnly) {
    return (
      <SelectionValueContext.Provider value={selected}>
        <div
          data-testid={testId}
          data-sprout-readonly-control="radio-group"
          aria-label={ariaLabel}
          className={className}
          style={{ display: "flex", flexDirection: "column", gap: 6, ...style }}
        >
          {children}
        </div>
      </SelectionValueContext.Provider>
    );
  }

  return (
    <SelectionValueContext.Provider value={selected}>
      <div className={className} style={style} data-sprout-pending={nodeState.pending ? "" : undefined}>
        <RadioGroup
          {...(value !== undefined ? { value } : { defaultValue })}
          disabled={disabled}
          aria-label={ariaLabel}
          data-testid={testId}
          onValueChange={!onValueChange ? undefined : (v) => onValueChange(String(v))}
        >
          {children}
        </RadioGroup>
      </div>
    </SelectionValueContext.Provider>
  );
};

const V2RadioItem = ({
  value = "",
  label,
  disabled,
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { value?: string; label?: string; disabled?: boolean }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const locale = useLocale();
  const selectedVal = useContext(SelectionValueContext);
  const content = label ?? children;

  if (readOnly) {
    const isMine = selectedVal !== undefined && selectedVal === value;
    return (
      <div
        data-testid={testId}
        data-sprout-readonly-control="radio-item"
        data-selected={isMine ? "true" : "false"}
        className={className}
        style={{ ...READONLY_ROW_STYLE, ...style }}
      >
        <ReadOnlyCheckMark checked={isMine} />
        <span style={{ fontWeight: isMine ? 600 : undefined }}>{content}</span>
        {isMine ? (
          <Badge variant="you" appearance="soft" data-sprout-your-choice="">
            {locale === "zh" ? "你的选择" : "Your choice"}
          </Badge>
        ) : null}
      </div>
    );
  }

  const radio = (
    <RadioGroupItem
      value={value}
      disabled={disabled}
      className={!content ? className : undefined}
      style={!content ? style : undefined}
      data-testid={testId}
    />
  );
  return content ? (
    <label className={className} style={{ ...CHOICE_STYLE, ...style }}>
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
  className,
  style,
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
  const selected = value ?? defaultValue;

  if (readOnly) {
    return (
      <SelectionValueContext.Provider value={selected}>
        <div
          data-testid={testId}
          data-sprout-readonly-control="segmented-control"
          aria-label={ariaLabel}
          className={className}
          style={{ display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: 8, ...style }}
        >
          {children}
        </div>
      </SelectionValueContext.Provider>
    );
  }

  return (
    <SelectionValueContext.Provider value={selected}>
      <span
        className={className}
        style={{ display: "inline-flex", alignItems: "center", ...style }}
        data-sprout-pending={nodeState.pending ? "" : undefined}
      >
        <SegmentedControl
          {...(value !== undefined ? { value } : { defaultValue })}
          disabled={disabled}
          aria-label={ariaLabel}
          data-testid={testId}
          onValueChange={!onValueChange ? undefined : (v) => onValueChange(String(v))}
        >
          {children}
        </SegmentedControl>
      </span>
    </SelectionValueContext.Provider>
  );
};

const V2SegmentedItem = ({
  value = "",
  label,
  count,
  disabled,
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { value?: string; label?: string; count?: number; disabled?: boolean }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  const locale = useLocale();
  const selectedVal = useContext(SelectionValueContext);

  if (readOnly) {
    const isMine = selectedVal !== undefined && selectedVal === value;
    return (
      <span
        data-testid={testId}
        data-sprout-readonly-control="segmented-item"
        data-selected={isMine ? "true" : "false"}
        className={className}
        style={{
          ...READONLY_ROW_STYLE,
          fontWeight: isMine ? 600 : undefined,
          ...style,
        }}
      >
        <span>{label ?? children}</span>
        {count !== undefined ? (
          <span style={{ color: "var(--foreground-muted, var(--sprout-fg-muted))" }}>{count}</span>
        ) : null}
        {isMine ? (
          <Badge variant="you" appearance="soft" data-sprout-your-choice="">
            {locale === "zh" ? "你的选择" : "Your choice"}
          </Badge>
        ) : null}
      </span>
    );
  }

  return (
    <SegmentedControlItem value={value} disabled={disabled} className={className} style={style} data-testid={testId}>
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
  className,
  style,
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
  const id = useScopedControlId();
  const view = useSproutView();
  const locale = useLocale();
  const readOnly = useSproutSurface()?.readOnly === true;
  const nodeState = useSproutNodeState();

  const uniqueOptions = options
    ? Array.from(new Set(options.filter((o): o is string => typeof o === "string")))
    : undefined;

  // Per raft-design#1612 & review #3/#5: Select portal ONLY permits `SelectItem` children
  // (or a single `SelectItem` wrapped in host `SproutNodeContext.Provider` while pending — never
  // arbitrary Banner/Input/Button/Popover/conflict rows), caps height at 50vh, and ALWAYS
  // appends host `sourceFooter`. Also collect value -> display label so collapsed & readOnly
  // triggers show the resolved item label (e.g. "Apple") rather than raw `value` ("apple").
  const selectItems: Array<{ value: string; label: string }> = [];
  const labelByValue = new Map<string, string>();
  const recordItem = (itemValue: string, itemLabel: string) => {
    if (!labelByValue.has(itemValue)) {
      labelByValue.set(itemValue, itemLabel);
      selectItems.push({ value: itemValue, label: itemLabel });
    }
  };
  const collectSafeSelectItems = (nodes: ReactNode): ReactNode[] => {
    const out: ReactNode[] = [];
    for (const child of Children.toArray(nodes)) {
      if (!isValidElement(child)) continue;
      if (child.type === V2SelectItem) {
        const p = child.props as { value?: unknown; label?: unknown; children?: ReactNode };
        if (typeof p.value === "string") {
          recordItem(p.value, resolveSelectItemLabel(p.value, p.label, p.children));
        }
        out.push(child);
      } else if (child.type === SproutNodeContext.Provider) {
        const inner = (child.props as { children?: ReactNode }).children;
        if (isValidElement(inner) && inner.type === V2SelectItem) {
          const p = inner.props as { value?: unknown; label?: unknown; children?: ReactNode };
          if (typeof p.value === "string") {
            recordItem(p.value, resolveSelectItemLabel(p.value, p.label, p.children));
          }
          out.push(child);
        }
      } else if (child.type === Fragment) {
        out.push(...collectSafeSelectItems((child.props as { children?: ReactNode }).children));
      }
    }
    return out;
  };
  let safeChildren: ReactNode[] | undefined;
  if (uniqueOptions) {
    for (const opt of uniqueOptions) recordItem(opt, opt);
  } else {
    safeChildren = collectSafeSelectItems(children);
  }

  if (readOnly) {
    const resolvedSelected =
      typeof value === "string" && value.length > 0 ? (labelByValue.get(value) ?? value) : "";
    return (
      <div
        data-testid={testId}
        data-sprout-readonly-control="select"
        className={className}
        style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: 2, ...style }}
      >
        {label ? <span style={{ fontSize: 12, color: "var(--foreground-muted, var(--sprout-fg-muted))" }}>{label}</span> : null}
        <span style={READONLY_VALUE_STYLE}>{resolvedSelected || "—"}</span>
      </div>
    );
  }

  const sourceLabel =
    sanitizeHostDisplayText(view?.sourceName, MAX_HOST_NAME_CHARS) ||
    (locale === "zh" ? "互动卡片" : "Interactive card");

  const control = (
    <Select
      items={selectItems}
      value={typeof value === "string" ? value : null}
      disabled={disabled}
      onValueChange={
        !onValueChange
          ? undefined
          : (v) => {
              if (typeof v === "string") onValueChange(v);
            }
      }
    >
      <SelectTrigger
        id={id}
        className={!label ? className : undefined}
        style={!label ? style : undefined}
        aria-label={ariaLabel ?? label}
        data-testid={testId}
        data-sprout-pending={!label && nodeState.pending ? "" : undefined}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent
        data-sprout-card-overlay="select"
        className="flex flex-col overflow-hidden p-0"
        style={{ maxHeight: "min(50vh, var(--available-height, 50vh))" }}
      >
        <div
          data-sprout-select-list=""
          className="min-h-0 flex-1 overflow-y-auto p-1"
          style={{
            maxHeight: "calc(50vh - 36px)",
            contain: "layout style paint",
          }}
        >
          <InsideSelectContext.Provider value={true}>
            {uniqueOptions
              ? uniqueOptions.map((opt) => (
                  <SelectItem key={opt} value={opt}>
                    <SelectItemText>{opt}</SelectItemText>
                  </SelectItem>
                ))
              : safeChildren}
          </InsideSelectContext.Provider>
        </div>
        <div
          data-sprout-source-footer=""
          className={cn(cardRecipe.sourceFooter(), "flex shrink-0 items-center gap-1.5")}
        >
          {view?.sourceIcon ? (
            <span className={cardRecipe.sourceIcon()}>{view.sourceIcon}</span>
          ) : null}
          <span className={cardRecipe.sourceName()}>{sourceLabel}</span>
        </div>
      </SelectContent>
    </Select>
  );
  if (!label) return control;
  return (
    <div
      className={className}
      style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: 4, ...style }}
      data-sprout-pending={nodeState.pending ? "" : undefined}
    >
      <Label htmlFor={id}>{label}</Label>
      {control}
    </div>
  );
};

function extractPlainTextChildren(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (!Array.isArray(children)) return "";
  let out = "";
  for (const item of children) {
    if (typeof item === "string") out += item;
  }
  return out;
}

function resolveSelectItemLabel(value: unknown, label: unknown, children: ReactNode): string {
  const safeValue = typeof value === "string" ? value : "";
  const childText = extractPlainTextChildren(children);
  return typeof label === "string" && label.length > 0
    ? label
    : childText.length > 0
      ? childText
      : safeValue;
}

const V2SelectItem = ({
  value = "",
  label,
  disabled,
  children,
}: BaseProps & { value?: string; label?: string; disabled?: boolean }) => {
  const insideSelect = useContext(InsideSelectContext);
  if (!insideSelect) return null;
  const safeValue = typeof value === "string" ? value : "";
  const textLabel = resolveSelectItemLabel(value, label, children);
  return (
    <SelectItem value={safeValue} disabled={disabled}>
      <SelectItemText>{textLabel}</SelectItemText>
    </SelectItem>
  );
};

const V2Tabs = ({
  value,
  defaultValue,
  onValueChange,
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { value?: string; defaultValue?: string; onValueChange?: Handler }) => (
  <InsideTabsContext.Provider value={true}>
    <Tabs
      {...(value !== undefined ? { value } : { defaultValue })}
      className={className}
      style={style}
      data-testid={testId}
      onValueChange={!onValueChange ? undefined : (v) => onValueChange(String(v))}
    >
      {children}
    </Tabs>
  </InsideTabsContext.Provider>
);

const V2TabsList = ({
  variant,
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { variant?: Parameters<typeof TabsList>[0]["variant"] }) => {
  const insideTabs = useContext(InsideTabsContext);
  if (!insideTabs) return null;
  return (
    <InsideTabsListContext.Provider value={true}>
      <TabsList variant={variant} className={className} style={style} data-testid={testId}>
        {children}
      </TabsList>
    </InsideTabsListContext.Provider>
  );
};

const V2TabsTab = ({
  value = "",
  disabled,
  className,
  style,
  "data-testid": testId,
  children,
}: BaseProps & { value?: string; disabled?: boolean }) => {
  const insideTabs = useContext(InsideTabsContext);
  const insideList = useContext(InsideTabsListContext);
  if (!insideTabs || !insideList) return null;
  return (
    <TabsTab value={value} disabled={disabled} className={className} style={style} data-testid={testId}>
      {children}
    </TabsTab>
  );
};

const V2TabsPanel = ({ value = "", className, style, "data-testid": testId, children }: BaseProps & { value?: string }) => {
  const insideTabs = useContext(InsideTabsContext);
  if (!insideTabs) return null;
  return (
    <TabsPanel value={value} className={className} style={style} data-testid={testId}>
      {children}
    </TabsPanel>
  );
};

// ---- Native Host Overlays via `slots` (Base UI Portals) --------------------

/**
 * Per raft-design#1608: Tooltip renders PLAIN TEXT ONLY, clamped to 2 lines,
 * with zero interactive controls or arbitrary VNode subtrees inside.
 */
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
  const textContent = typeof content === "string" ? content.trim() : "";
  if (!triggerNode) return null;
  if (!textContent) return <>{triggerNode}</>;
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger render={<span data-testid={testId} style={{ display: "inline-flex" }} />}>
          {triggerNode}
        </TooltipTrigger>
        <TooltipContent side={side} align={align} data-sprout-card-overlay="tooltip">
          <span
            className="line-clamp-2"
            style={{
              display: "-webkit-box",
              WebkitLineClamp: 2,
              WebkitBoxOrient: "vertical",
              overflow: "hidden",
            }}
          >
            {textContent}
          </span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
};

/**
 * Per raft-design#1608: Card Popover renders as an item-sized popover anchored to its trigger
 * (<= 400px wide, <= 50vh tall with internal scroll) and ALWAYS appends a host-owned
 * `messageCard.sourceFooter` that card content cannot remove or obscure.
 */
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
  const view = useSproutView();
  const readOnly = useSproutSurface()?.readOnly === true;
  const locale = useLocale();
  const triggerNode = slots?.trigger;
  const bodyNode = slots?.content ?? children;
  if (!triggerNode) return null;
  if (readOnly) return <>{triggerNode}</>;

  const sourceLabel =
    sanitizeHostDisplayText(view?.sourceName, MAX_HOST_NAME_CHARS) ||
    (locale === "zh" ? "互动卡片" : "Interactive card");

  return (
    <Popover>
      <PopoverTrigger
        nativeButton={false}
        render={<span data-testid={testId} style={{ display: "inline-flex" }} />}
      >
        {triggerNode}
      </PopoverTrigger>
      <PopoverContent
        size="item"
        side={side}
        align={align}
        data-sprout-card-overlay="popover"
        className="flex flex-col overflow-hidden p-0"
        style={{ maxWidth: "min(400px, var(--available-width, 400px))" }}
      >
        <div
          data-sprout-popover-body=""
          data-sprout-reduced-motion={view?.reducedMotion ? "" : undefined}
          className={cn(cardRecipe.body(), view?.scopeClass)}
          style={{
            ...(view?.themeStyle ?? {}),
            maxHeight: "50vh",
            overflowY: "auto",
            overflowX: "hidden",
            contain: "layout style paint",
          }}
        >
          {title || description ? (
            <PopoverHeader className="min-h-0 p-0">
              <div className="flex min-w-0 flex-col gap-0.5">
                {title ? <PopoverTitle>{title}</PopoverTitle> : null}
                {description ? <PopoverDescription>{description}</PopoverDescription> : null}
              </div>
            </PopoverHeader>
          ) : null}
          {bodyNode}
        </div>
        <div
          data-sprout-source-footer=""
          className={cn(cardRecipe.sourceFooter(), "flex shrink-0 items-center gap-1.5")}
        >
          {view?.sourceIcon ? (
            <span className={cardRecipe.sourceIcon()}>{view.sourceIcon}</span>
          ) : null}
          <span className={cardRecipe.sourceName()}>{sourceLabel}</span>
        </div>
      </PopoverContent>
    </Popover>
  );
};

// ---- Exported `raft-ui@1` Catalog ------------------------------------------

export const RAFT_UI_V1_COMPONENTS: V2ComponentMap = {
  Stack,
  Row,
  Grid,
  Box,
  Divider: ({ orientation, className, style }: BaseProps & { orientation?: "horizontal" | "vertical" }) => (
    <Separator orientation={orientation} className={className} style={style} />
  ),
  Separator: ({ orientation, className, style }: BaseProps & { orientation?: "horizontal" | "vertical" }) => (
    <Separator orientation={orientation} className={className} style={style} />
  ),
  Text: V2Text,
  Heading: V2Heading,
  Badge: ({
    variant,
    appearance,
    className,
    style,
    "data-testid": testId,
    children,
  }: BaseProps & {
    variant?: Parameters<typeof Badge>[0]["variant"];
    appearance?: Parameters<typeof Badge>[0]["appearance"];
  }) => (
    <Badge variant={variant} appearance={appearance} className={className} style={style} data-testid={testId}>
      {children}
    </Badge>
  ),
  Status: V2Status,
  Avatar: V2Avatar,
  Banner: V2Banner,
  EmptyState: V2EmptyState,
  Progress: V2Progress,
  Skeleton: ({ variant, className, style }: BaseProps & { variant?: Parameters<typeof Skeleton>[0]["variant"] }) => (
    <Skeleton variant={variant} className={className} style={style} />
  ),
  Spinner: ({ size, className, style }: BaseProps & { size?: Parameters<typeof Spinner>[0]["size"] }) => (
    <Spinner size={size} className={className} style={style} />
  ),
  Link: V2Link,
  Card: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <Card className={className} style={style} data-testid={testId}>
      {children}
    </Card>
  ),
  CardHeader: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <CardHeader className={className} style={style} data-testid={testId}>
      {children}
    </CardHeader>
  ),
  CardTitle: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <CardTitle className={className} style={style} data-testid={testId}>
      {children}
    </CardTitle>
  ),
  CardDescription: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <CardDescription className={className} style={style} data-testid={testId}>
      {children}
    </CardDescription>
  ),
  CardContent: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <CardContent className={className} style={style} data-testid={testId}>
      {children}
    </CardContent>
  ),
  CardFooter: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <CardFooter className={className} style={style} data-testid={testId}>
      {children}
    </CardFooter>
  ),
  Table: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <div className={className} style={{ minWidth: 0, overflowX: "auto", ...style }} data-testid={testId}>
      <Table>{children}</Table>
    </div>
  ),
  TableHeader: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <TableHeader className={className} style={style} data-testid={testId}>
      {children}
    </TableHeader>
  ),
  TableBody: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <TableBody className={className} style={style} data-testid={testId}>
      {children}
    </TableBody>
  ),
  TableRow: ({ className, style, "data-testid": testId, children }: BaseProps) => (
    <TableRow className={className} style={style} data-testid={testId}>
      {children}
    </TableRow>
  ),
  TableHead: ({ align, className, style, "data-testid": testId, children }: BaseProps & { align?: "left" | "right" }) => (
    <TableHead align={align} className={className} style={style} data-testid={testId}>
      {children}
    </TableHead>
  ),
  TableCell: ({ align, className, style, "data-testid": testId, children }: BaseProps & { align?: "left" | "right" }) => (
    <TableCell align={align} className={className} style={style} data-testid={testId}>
      {children}
    </TableCell>
  ),
  DescriptionList: ({
    direction,
    className,
    style,
    "data-testid": testId,
    children,
  }: BaseProps & { direction?: Parameters<typeof DescriptionList>[0]["direction"] }) => (
    <DescriptionList direction={direction} className={className} style={style} data-testid={testId}>
      {children}
    </DescriptionList>
  ),
  DescriptionItem: ({
    term,
    detail,
    className,
    style,
    "data-testid": testId,
    children,
  }: BaseProps & { term?: string; detail?: string }) => (
    <DescriptionItem className={className} style={style} data-testid={testId}>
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
  TabsList: V2TabsList,
  TabsTab: V2TabsTab,
  TabsPanel: V2TabsPanel,
  Tooltip: V2Tooltip,
  Popover: V2Popover,
};

export const RAFT_UI_V1_CATALOG: SproutCatalog = {
  version: RAFT_UI_CATALOG_VERSION,
  policy: RAFT_UI_V1_POLICY,
  components: RAFT_UI_V1_COMPONENTS,
  componentNames: RAFT_UI_V1_COMPONENT_NAMES,
};
