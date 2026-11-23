/**
 * The implementations of the raft-ui catalog for @genui/renderer-react: one React
 * component per catalog name. Ported from the prototype's registry.tsx wrappers.
 *
 * Each wrapper forwards only its schema's props to the raft-ui component (the validator
 * has already dropped everything else; the wrapper is the second gate, so `className` /
 * `style` / `ref` can never pass through). The layout primitives (Stack, Row, Grid, Box,
 * Text, Heading) are this catalog's own: plain elements with inline styles from fixed
 * maps, so they need no stylesheet of this package. The raft-ui components need
 * raft-ui's own CSS, which the HOST loads (README.md).
 */
import { createElement, useId } from "react";
import type { CSSProperties, ComponentType, ReactNode } from "react";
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
import { useSproutSurface, useTextInputGuard } from "@genui/renderer-react/tree";
import type { RendererMap } from "@genui/renderer-react/tree";
import type { AVATAR_SIZES, AVATAR_TYPES, BADGE_APPEARANCE, BADGE_VARIANTS, BUTTON_SIZES, BUTTON_VARIANTS, CELL_ALIGN, LINK_VARIANTS, PROGRESS_SIZES, PROGRESS_VARIANTS, SEPARATOR_ORIENTATION, TABS_VARIANTS } from "./catalog";
import { INPUT_VALUE_MAX, RAFT_UI_SVG_EXTRAS } from "./catalog";

type Kids = { children?: ReactNode };
/** An event prop the renderer gives: false means the event was not delivered. */
type Handler = (...args: unknown[]) => boolean | void;

// ---- layout primitives (inline styles picked from fixed maps) -----------------------
const GAP_PX: Record<string, number> = { none: 0, xs: 4, sm: 8, md: 12, lg: 20 };
const ALIGN_CSS: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch" };
const JUSTIFY_CSS: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", between: "space-between" };
const TEXT_SIZE_PX: Record<string, number> = { small: 12, body: 14, title: 18 };
const TEXT_TONE_COLOR: Record<string, string | undefined> = { default: undefined, muted: "var(--foreground-muted)", danger: "var(--danger-strong)", success: "var(--success-strong)" };
const HEADING_PX = [20, 18, 16];
/** A grid column is never narrower than this: below it the columns fold (the prototype
 *  did this with a container query in a stylesheet; this needs none). */
const MIN_COLUMN_PX = 140;

type Motion = { opacity?: number; transform?: string; width?: number; height?: number; minHeight?: number };
function motionStyle({ opacity, transform, width, height, minHeight }: Motion): CSSProperties {
  const style: CSSProperties = {};
  if (opacity !== undefined) style.opacity = opacity;
  if (transform !== undefined) style.transform = transform;
  if (width !== undefined) style.width = width;
  if (height !== undefined) style.height = height;
  if (minHeight !== undefined) style.minHeight = minHeight;
  return style;
}
const gapOf = (gap: string, fallback: number): number => GAP_PX[gap] ?? fallback;

const Stack = ({ gap = "md", align = "stretch", children, ...motion }: Kids & Motion & { gap?: string; align?: string }) => (
  <div style={{ display: "flex", minWidth: 0, flexDirection: "column", gap: gapOf(gap, 12), alignItems: ALIGN_CSS[align] ?? "stretch", ...motionStyle(motion) }}>{children}</div>
);
const Row = ({ gap = "sm", align = "center", justify = "start", wrap, children, ...motion }: Kids & Motion & { gap?: string; align?: string; justify?: string; wrap?: boolean }) => (
  <div style={{ display: "flex", minWidth: 0, flexDirection: "row", flexWrap: wrap ? "wrap" : "nowrap", gap: gapOf(gap, 8), alignItems: ALIGN_CSS[align] ?? "center", justifyContent: JUSTIFY_CSS[justify] ?? "flex-start", ...motionStyle(motion) }}>{children}</div>
);
// At most `columns` columns; they fold with the width of the block.
const Grid = ({ columns = 2, gap = "md", children, ...motion }: Kids & Motion & { columns?: number; gap?: string }) => {
  const count = Math.min(4, Math.max(1, Math.round(columns)));
  const px = gapOf(gap, 12);
  const column = `max(${MIN_COLUMN_PX}px, calc((100% - ${(count - 1) * px}px) / ${count}))`;
  return (
    <div data-columns={count} style={{ display: "grid", minWidth: 0, gap: px, gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, ${column}), 1fr))`, ...motionStyle(motion) }}>
      {children}
    </div>
  );
};
// A plain box to size, move or fade: the stage and the actor of an animation without SVG.
const Box = ({ clip, children, ...motion }: Kids & Motion & { clip?: boolean }) => <div style={{ minWidth: 0, ...(clip ? { overflow: "hidden" } : null), ...motionStyle(motion) }}>{children}</div>;
const Text = ({ size = "body", tone = "default", weight = "regular", children }: Kids & { size?: string; tone?: string; weight?: string }) => (
  <span style={{ overflowWrap: "anywhere", fontSize: TEXT_SIZE_PX[size] ?? 14, color: TEXT_TONE_COLOR[tone], fontWeight: weight === "bold" ? 700 : undefined }}>{children}</span>
);
const Heading = ({ level = 2, children }: Kids & { level?: number }) => {
  const index = Math.min(3, Math.max(1, Math.round(level))) - 1;
  const Tag = (["h2", "h3", "h4"] as const)[index]!;
  return <Tag style={{ margin: 0, fontWeight: 700, lineHeight: 1.25, fontSize: HEADING_PX[index] }}>{children}</Tag>;
};
const Divider = () => <Separator />;

// ---- raft-ui components, wrapped so only schema props are forwarded --------------------
const GButton = ({ variant, size, disabled, onClick, children }: Kids & { variant?: (typeof BUTTON_VARIANTS)[number]; size?: (typeof BUTTON_SIZES)[number]; disabled?: boolean; onClick?: Handler }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  // The DOM event stays on the host: the guest's handler is called without arguments.
  return <Button variant={variant} size={size} disabled={disabled || readOnly} onClick={readOnly ? undefined : () => onClick?.()}>{children}</Button>;
};

const GBadge = ({ variant, appearance, children }: Kids & { variant?: (typeof BADGE_VARIANTS)[number]; appearance?: (typeof BADGE_APPEARANCE)[number] }) => (
  <Badge variant={variant} appearance={appearance}>{children}</Badge>
);

const GCard = ({ children }: Kids) => <Card>{children}</Card>;
const GCardHeader = ({ children }: Kids) => <CardHeader>{children}</CardHeader>;
const GCardTitle = ({ children }: Kids) => <CardTitle>{children}</CardTitle>;
const GCardDescription = ({ children }: Kids) => <CardDescription>{children}</CardDescription>;
const GCardContent = ({ children }: Kids) => <CardContent>{children}</CardContent>;
const GCardFooter = ({ children }: Kids) => <CardFooter>{children}</CardFooter>;

const FIELD_STYLE: CSSProperties = { display: "flex", minWidth: 0, flexDirection: "column", gap: 4 };
const GInput = ({ label, value, placeholder, type, disabled, onChange }: { label?: string; value?: string; placeholder?: string; type?: string; disabled?: boolean; onChange?: Handler }) => {
  const id = useId();
  const readOnly = useSproutSurface()?.readOnly === true;
  // The input-method rule (renderer-react, textInput.tsx): while a composition is open
  // the field keeps the native text and the guest is not told; compositionend sends it.
  // The handler gets an event-like object built in the guest ({ target: { value }, value }).
  // What the handler returns (false: the session refused the change) keeps the text in the field.
  const guard = useTextInputGuard<HTMLInputElement>(value, (event) => (readOnly ? false : onChange?.({ $event: { value: event.currentTarget.value } })));
  const input = (
    <Input
      id={id}
      // Controlled only when the agent passes a value.
      {...(guard.value !== undefined ? { value: guard.value } : {})}
      placeholder={placeholder}
      type={type}
      disabled={disabled || readOnly}
      readOnly={readOnly || undefined}
      onChange={readOnly ? undefined : guard.onChange}
      onCompositionStart={readOnly ? undefined : guard.onCompositionStart}
      onCompositionEnd={readOnly ? undefined : guard.onCompositionEnd}
      // The last change was refused (the text is over the limit): the field keeps it and says so.
      // raft-ui's Input sets aria-invalid itself, from data-invalid (an aria-invalid
      // passed to it is overwritten with nothing): the invalid state is given its way.
      {...(!readOnly && guard.unsent ? { "data-invalid": true, "data-sprout-unsent": "" } : {})}
    />
  );
  // Said at the field: the text is kept as typed (never cut) and was not sent.
  const note = !readOnly && guard.unsent ? <div role="status" data-sprout-field-note="" style={NOTE_STYLE}>Not sent: over the limit of {INPUT_VALUE_MAX} characters, or the block could not show it. The text is kept here.</div> : null;
  if (!label && !note) return input;
  return (
    <div style={FIELD_STYLE}>
      {label ? <Label htmlFor={id}>{label}</Label> : null}
      {input}
      {note}
    </div>
  );
};

const NOTE_STYLE: CSSProperties = { fontSize: 12, opacity: 0.8 };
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
  return <Tabs {...(value !== undefined ? { value } : { defaultValue })} onValueChange={readOnly ? undefined : (v) => onValueChange?.(String(v))}>{children}</Tabs>;
};
const GTabsList = ({ variant, children }: Kids & { variant?: (typeof TABS_VARIANTS)[number] }) => <TabsList variant={variant}>{children}</TabsList>;
const GTabsTab = ({ value = "", disabled, children }: Kids & { value?: string; disabled?: boolean }) => {
  const readOnly = useSproutSurface()?.readOnly === true;
  return <TabsTab value={value} disabled={disabled || readOnly}>{children}</TabsTab>;
};
const GTabsPanel = ({ value = "", children }: Kids & { value?: string }) => <TabsPanel value={value}>{children}</TabsPanel>;

type ProgressProps = { value?: number; max?: number; label?: string; showValue?: boolean; variant?: (typeof PROGRESS_VARIANTS)[number]; size?: (typeof PROGRESS_SIZES)[number] };
const progress = (fallbackLabel: string) =>
  function GProgress({ value = 0, max = 100, label, showValue, variant, size }: ProgressProps) {
    return (
      <Progress value={Math.min(value, max)} max={max} variant={variant} size={size} aria-label={label ?? fallbackLabel}>
        {(label || showValue) && (
          <ProgressHeader>
            <ProgressLabel>{label}</ProgressLabel>
            {showValue && <ProgressValue />}
          </ProgressHeader>
        )}
        <ProgressTrack>
          <ProgressIndicator />
        </ProgressTrack>
      </Progress>
    );
  };

type CellProps = Kids & { align?: (typeof CELL_ALIGN)[number] };
const GTable = ({ children }: Kids) => (
  // A wide table scrolls sideways inside the block, as a Markdown table does.
  <div style={{ minWidth: 0, overflowX: "auto" }}><Table>{children}</Table></div>
);
const GTableHeader = ({ children }: Kids) => <TableHeader>{children}</TableHeader>;
const GTableBody = ({ children }: Kids) => <TableBody>{children}</TableBody>;
const GTableRow = ({ children }: Kids) => <TableRow>{children}</TableRow>;
const GTableHead = ({ align, children }: CellProps) => <TableHead align={align}>{children}</TableHead>;
const GTableCell = ({ align, children }: CellProps) => <TableCell align={align}>{children}</TableCell>;

const GAvatar = ({ name = "", size = "md", type = "human" }: { name?: string; size?: (typeof AVATAR_SIZES)[number]; type?: (typeof AVATAR_TYPES)[number] }) => {
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join("");
  return (
    <Avatar size={size} type={type} aria-label={name || undefined}>
      <AvatarFallback>{initials || undefined}</AvatarFallback>
    </Avatar>
  );
};

const GSeparator = ({ orientation }: { orientation?: (typeof SEPARATOR_ORIENTATION)[number] }) => <Separator orientation={orientation} />;

const GLink = ({ href, variant, onClick, children }: Kids & { href?: string; variant?: (typeof LINK_VARIANTS)[number]; onClick?: Handler }) => {
  const surface = useSproutSurface();
  const readOnly = surface?.readOnly === true;
  if (!href) return <TextLink variant={variant} onClick={readOnly ? undefined : () => onClick?.()}>{children}</TextLink>;
  // An http(s) page (the `url` schema). The click does not navigate: the surface stops
  // it at its root and hands the URL to the host (SproutHostAdapters.openLink).
  // The anchor's address comes from the surface (linkProps): href, target "_blank" and
  // rel "noopener noreferrer" when links are live; in a preview without a source
  // revision NO href and NO target are rendered at all (the surface keeps the address
  // in its own memory), so there is never an address in the document to follow.
  // Outside a surface (the component drawn on its own) it is the plain external link.
  const link = surface ? surface.linkProps(href, "_blank") : { href, target: "_blank", rel: "noopener noreferrer" };
  return <MarkdownLink {...link} onClick={readOnly ? undefined : () => onClick?.()}>{children}</MarkdownLink>;
};

// ---- SVG elements beyond the portable primitives ------------------------------------------
type SvgProps = Record<string, unknown> & { children?: ReactNode; onClick?: Handler };
function svgElement(tag: string): ComponentType<SvgProps> {
  const allowed = RAFT_UI_SVG_EXTRAS[tag]!.props;
  // Only the schema's attributes; the DOM event stays on the host.
  const SvgElement = ({ children, onClick, ...attributes }: SvgProps) => {
    const readOnly = useSproutSurface()?.readOnly === true;
    const props: Record<string, unknown> = {};
    for (const name of Object.keys(attributes)) if (Object.hasOwn(allowed, name)) props[name] = attributes[name];
    if (onClick && !readOnly) props.onClick = () => onClick();
    return createElement(tag, props, children);
  };
  SvgElement.displayName = `RaftUiSvg(${tag})`;
  return SvgElement;
}

export interface RaftUiComponentsOptions {
  /** The accessible name of a Progress that has no label. Default "Progress". */
  progressLabel?: string;
}

/** Catalog name -> implementation, for every entry of RAFT_UI_CATALOG. */
export function createRaftUiComponents(options: RaftUiComponentsOptions = {}): RendererMap {
  const svg: Record<string, ComponentType<SvgProps>> = {};
  for (const tag of Object.keys(RAFT_UI_SVG_EXTRAS)) svg[tag] = svgElement(tag);
  return {
    Stack,
    Row,
    Grid,
    Box,
    Text,
    Heading,
    Divider,
    Button: GButton,
    Badge: GBadge,
    Card: GCard,
    CardHeader: GCardHeader,
    CardTitle: GCardTitle,
    CardDescription: GCardDescription,
    CardContent: GCardContent,
    CardFooter: GCardFooter,
    Input: GInput,
    Checkbox: GCheckbox,
    Switch: GSwitch,
    Tabs: GTabs,
    TabsList: GTabsList,
    TabsTab: GTabsTab,
    TabsPanel: GTabsPanel,
    Progress: progress(options.progressLabel ?? "Progress"),
    Table: GTable,
    TableHeader: GTableHeader,
    TableBody: GTableBody,
    TableRow: GTableRow,
    TableHead: GTableHead,
    TableCell: GTableCell,
    Avatar: GAvatar,
    Separator: GSeparator,
    Link: GLink,
    ...svg,
  };
}

/** The map with the default options. */
export const RAFT_UI_RENDERERS: RendererMap = createRaftUiComponents();
