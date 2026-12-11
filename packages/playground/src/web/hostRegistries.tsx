/**
 * Thin-passthrough host component registries for `@sprout-build/playground` (note.md §3 & §9).
 *
 * Uses `createComponentRegistry()` from `@sprout-build/react/registry` to register real React
 * component libraries directly with `@sprout-build/protocol`'s generic boundary sanitization —
 * zero hand-written prop whitelists, zero bespoke wrapper dialects:
 * - Pika (`@pika-lab/react`)
 * - Raft Design (`@botiverse/raft-ui`)
 * - Free HTML / CSS (`open`)
 * All three include host-registered `<ECharts>`, `<Canvas>`, `<Mermaid>`, and `<HostSecretInput>`.
 */
import type { CSSProperties, ReactNode } from "react";
import * as RaftUi from "@botiverse/raft-ui";
import * as Pika from "@pika-lab/react";
import { ConfigProvider, ScrollArea } from "@pika-lab/react";
import type { PikaTheme, ThemeMode } from "@pika-lab/react";
import { createComponentRegistry } from "@sprout-build/react/registry";
import type { ComponentRegistration } from "@sprout-build/react/registry";
import type { SproutComponentRegistry, SproutTheme } from "@sprout-build/react/static";
import type { DesignSystemId } from "../shared/hostConfig";
import { HostCanvas, HostECharts, HostMermaid } from "./hostVisuals";

export type { DesignSystemId };

export const DESIGN_SYSTEM_META: Readonly<Record<DesignSystemId, { label: string; subtitle: string; badge: string }>> = {
  "raft-ui": {
    label: "Raft Design",
    subtitle: "@botiverse/raft-ui (thin passthrough) + ECharts/Canvas/Mermaid",
    badge: "Raft Design",
  },
  pika: {
    label: "Pika",
    subtitle: "@pika-lab/react (thin passthrough) + ECharts/Canvas/Mermaid",
    badge: "Pika",
  },
  open: {
    label: "HTML / CSS",
    subtitle: "Pure HTML, CSS & SVG + ECharts/Canvas/Mermaid",
    badge: "HTML / CSS",
  },
};

export function createPikaSproutTheme(mode: ThemeMode): SproutTheme {
  return {
    mode,
    fg: "var(--pw-alias-label-primary)",
    fgMuted: "var(--pw-alias-label-secondary)",
    bg: "var(--pw-alias-bg-panel)",
    bgRaised: "var(--pw-alias-surface-neutral)",
    border: "var(--pw-alias-border-neutral)",
    accent: "var(--pw-alias-fill-primary)",
    accentFg: "var(--pw-alias-text-on-fill-primary)",
    success: "var(--pw-alias-text-success)",
    warning: "var(--pw-alias-text-warning)",
    danger: "var(--pw-alias-text-error)",
    radius: "var(--p-card-radius)",
  };
}

const PIKA_THEME_BRIDGE: CSSProperties = {
  ["--sprout-fg" as string]: "var(--pw-alias-label-primary)",
  ["--sprout-fg-muted" as string]: "var(--pw-alias-label-secondary)",
  ["--sprout-bg" as string]: "var(--pw-alias-bg-panel)",
  ["--sprout-bg-raised" as string]: "var(--pw-alias-surface-neutral)",
  ["--sprout-border" as string]: "var(--pw-alias-border-neutral)",
  ["--sprout-accent" as string]: "var(--pw-alias-fill-primary)",
  ["--sprout-accent-fg" as string]: "var(--pw-alias-text-on-fill-primary)",
  ["--sprout-accent-text" as string]: "var(--pw-alias-text-primary)",
  ["--sprout-success" as string]: "var(--pw-alias-text-success)",
  ["--sprout-success-text" as string]: "var(--pw-alias-text-success)",
  ["--sprout-warning" as string]: "var(--pw-alias-text-warning)",
  ["--sprout-warning-text" as string]: "var(--pw-alias-text-warning)",
  ["--sprout-danger" as string]: "var(--pw-alias-text-error)",
  ["--sprout-danger-text" as string]: "var(--pw-alias-text-error)",
  ["--sprout-radius" as string]: "var(--p-card-radius)",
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
      <ScrollArea orientation="horizontal" size="small" className="sprout-pika-host" style={PIKA_THEME_BRIDGE}>
        {children}
      </ScrollArea>
    </ConfigProvider>
  );
}

const HOST_VISUAL_REGISTRATIONS: Readonly<Record<string, ComponentRegistration>> = {
  ECharts: { component: HostECharts, isolateErrors: true },
  Canvas: { component: HostCanvas, isolateErrors: true },
  Mermaid: { component: HostMermaid, isolateErrors: true },
};

// oxlint-disable-next-line typescript/no-explicit-any -- Thin passthrough readOnly/submit adapter.
type P = Record<string, any>;

const withReadOnlyDisabled = (props: P, view: { readonly readOnly?: boolean } | null): P =>
  view?.readOnly ? { ...props, disabled: true } : props;

const SAFE_CSS_LENGTH_RE = /^\d+(?:\.\d+)?(?:px|rem|em|%)$/;
const VIEWER_SIZES = new Set(["small", "medium"]);
const TOKEN_VIEWER_MODES = new Set<Pika.TokenViewerViewMode>(["text", "ids", "structured"]);
const TOKEN_VIEWER_TONES = new Set<Pika.TokenViewerTone>([
  "neutral",
  "info",
  "success",
  "warning",
  "accent",
  "primary",
  "error",
]);

function sanitizeViewerDimension(value: unknown): number | string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(80, Math.min(1200, Math.round(value)));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (SAFE_CSS_LENGTH_RE.test(trimmed)) return trimmed;
  }
  return undefined;
}

function sanitizeViewerSize(value: unknown): "small" | "medium" | undefined {
  return typeof value === "string" && VIEWER_SIZES.has(value) ? (value as "small" | "medium") : undefined;
}

function sanitizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function sanitizeBooleanOrAuto(value: unknown): boolean | "auto" | undefined {
  if (typeof value === "boolean" || value === "auto") return value;
  return undefined;
}

function sanitizeTokenMeta(value: unknown): Record<string, string | number | boolean> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      out[k] = v;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function sanitizeViewerTokens(value: unknown): Pika.TokenViewerToken[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sanitized: Pika.TokenViewerToken[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.text !== "string") continue;
    const tone =
      typeof item.tone === "string" && TOKEN_VIEWER_TONES.has(item.tone as Pika.TokenViewerTone)
        ? (item.tone as Pika.TokenViewerTone)
        : undefined;
    const meta = sanitizeTokenMeta(item.meta);
    sanitized.push({
      text: item.text,
      ...(typeof item.id === "number" && Number.isFinite(item.id) ? { id: Math.trunc(item.id) } : {}),
      ...(typeof item.special === "boolean" ? { special: item.special } : {}),
      ...(typeof item.group === "string" ? { group: item.group } : {}),
      ...(tone ? { tone } : {}),
      ...(typeof item.bytes === "number" && Number.isFinite(item.bytes) && item.bytes >= 0
        ? { bytes: Math.floor(item.bytes) }
        : {}),
      ...(meta ? { meta } : {}),
    });
  }
  return sanitized;
}

function mapJsonViewerProps(props: P): P {
  const {
    renderValue: _renderValue,
    actionsRef: _actionsRef,
    ref: _ref,
    height,
    maxHeight,
    size,
    expandedPaths,
    defaultExpandedPaths,
    searchQuery,
    defaultSearchQuery,
    defaultExpandedDepth,
    virtualScroll,
    onUpdateExpandedPaths,
    onUpdateSearchQuery,
    onCopy,
    ...rest
  } = props;
  const safeHeight = sanitizeViewerDimension(height);
  const safeMaxHeight = sanitizeViewerDimension(maxHeight);
  const safeSize = sanitizeViewerSize(size);
  const safeExpandedPaths = sanitizeStringArray(expandedPaths);
  const safeDefaultExpandedPaths = sanitizeStringArray(defaultExpandedPaths);
  const safeVirtualScroll = sanitizeBooleanOrAuto(virtualScroll);
  return {
    ...rest,
    ...(safeHeight !== undefined ? { height: safeHeight } : {}),
    ...(safeMaxHeight !== undefined ? { maxHeight: safeMaxHeight } : {}),
    ...(safeSize !== undefined ? { size: safeSize } : {}),
    ...(safeExpandedPaths !== undefined ? { expandedPaths: safeExpandedPaths } : {}),
    ...(safeDefaultExpandedPaths !== undefined ? { defaultExpandedPaths: safeDefaultExpandedPaths } : {}),
    ...(typeof searchQuery === "string" ? { searchQuery } : {}),
    ...(typeof defaultSearchQuery === "string" ? { defaultSearchQuery } : {}),
    ...(typeof defaultExpandedDepth === "number" && Number.isFinite(defaultExpandedDepth) && defaultExpandedDepth >= 0
      ? { defaultExpandedDepth: Math.floor(defaultExpandedDepth) }
      : {}),
    ...(safeVirtualScroll !== undefined ? { virtualScroll: safeVirtualScroll } : {}),
    ...(typeof onUpdateExpandedPaths === "function" ? { onUpdateExpandedPaths } : {}),
    ...(typeof onUpdateSearchQuery === "function" ? { onUpdateSearchQuery } : {}),
    ...(typeof onCopy === "function" ? { onCopy } : {}),
  };
}

function mapTokenViewerProps(props: P): P {
  const {
    tokenizer: _tokenizer,
    renderToken: _renderToken,
    actionsRef: _actionsRef,
    ref: _ref,
    height,
    maxHeight,
    size,
    tokens,
    text,
    parseHarmony,
    viewMode,
    defaultViewMode,
    showBreakdown,
    virtualScroll,
    tokenBudget,
    selectedIndex,
    defaultSelectedIndex,
    activeGroup,
    defaultActiveGroup,
    onUpdateViewMode,
    onUpdateShowWhitespace,
    onUpdateSelectedIndex,
    onUpdateActiveGroup,
    ...rest
  } = props;
  const safeHeight = sanitizeViewerDimension(height);
  const safeMaxHeight = sanitizeViewerDimension(maxHeight);
  const safeSize = sanitizeViewerSize(size);
  const safeTokens = sanitizeViewerTokens(tokens);
  const safeParseHarmony = sanitizeBooleanOrAuto(parseHarmony);
  const safeShowBreakdown = sanitizeBooleanOrAuto(showBreakdown);
  const safeVirtualScroll = sanitizeBooleanOrAuto(virtualScroll);
  const safeViewMode =
    typeof viewMode === "string" && TOKEN_VIEWER_MODES.has(viewMode as Pika.TokenViewerViewMode)
      ? (viewMode as Pika.TokenViewerViewMode)
      : undefined;
  const safeDefaultViewMode =
    typeof defaultViewMode === "string" && TOKEN_VIEWER_MODES.has(defaultViewMode as Pika.TokenViewerViewMode)
      ? (defaultViewMode as Pika.TokenViewerViewMode)
      : undefined;
  return {
    ...rest,
    ...(safeHeight !== undefined ? { height: safeHeight } : {}),
    ...(safeMaxHeight !== undefined ? { maxHeight: safeMaxHeight } : {}),
    ...(safeSize !== undefined ? { size: safeSize } : {}),
    ...(safeTokens !== undefined ? { tokens: safeTokens } : {}),
    ...(typeof text === "string" ? { text } : {}),
    ...(safeParseHarmony !== undefined ? { parseHarmony: safeParseHarmony } : {}),
    ...(safeViewMode !== undefined ? { viewMode: safeViewMode } : {}),
    ...(safeDefaultViewMode !== undefined ? { defaultViewMode: safeDefaultViewMode } : {}),
    ...(safeShowBreakdown !== undefined ? { showBreakdown: safeShowBreakdown } : {}),
    ...(safeVirtualScroll !== undefined ? { virtualScroll: safeVirtualScroll } : {}),
    ...(typeof tokenBudget === "number" && Number.isFinite(tokenBudget) && tokenBudget > 0
      ? { tokenBudget: Math.floor(tokenBudget) }
      : {}),
    ...(selectedIndex === null || (typeof selectedIndex === "number" && Number.isFinite(selectedIndex) && selectedIndex >= 0)
      ? { selectedIndex: selectedIndex === null ? null : Math.floor(selectedIndex) }
      : {}),
    ...(defaultSelectedIndex === null ||
    (typeof defaultSelectedIndex === "number" && Number.isFinite(defaultSelectedIndex) && defaultSelectedIndex >= 0)
      ? { defaultSelectedIndex: defaultSelectedIndex === null ? null : Math.floor(defaultSelectedIndex) }
      : {}),
    ...(activeGroup === null || typeof activeGroup === "string" ? { activeGroup } : {}),
    ...(defaultActiveGroup === null || typeof defaultActiveGroup === "string" ? { defaultActiveGroup } : {}),
    ...(typeof onUpdateViewMode === "function" ? { onUpdateViewMode } : {}),
    ...(typeof onUpdateShowWhitespace === "function" ? { onUpdateShowWhitespace } : {}),
    ...(typeof onUpdateSelectedIndex === "function" ? { onUpdateSelectedIndex } : {}),
    ...(typeof onUpdateActiveGroup === "function" ? { onUpdateActiveGroup } : {}),
  };
}

export const PIKA_REGISTRY = createComponentRegistry({
  includeHostSecretInput: true,
  components: {
    Avatar: Pika.Avatar,
    Badge: Pika.Badge,
    Banner: Pika.Banner,
    Button: {
      component: Pika.Button,
      mapProps: (props, view) => {
        const readOnly = Boolean(view?.readOnly);
        const attrType =
          props.attrType ??
          (props.type === "submit" || props.type === "reset" || props.type === "button"
            ? props.type
            : props.onClick
              ? "button"
              : "submit");
        const type =
          props.type === "submit" || props.type === "reset" || props.type === "button"
            ? "default"
            : props.type;
        return {
          ...props,
          attrType,
          ...(type !== undefined ? { type } : {}),
          disabled: Boolean(props.disabled) || readOnly,
          ...(readOnly ? { onClick: undefined } : {}),
        };
      },
    },
    ButtonGroup: Pika.ButtonGroup,
    Card: Pika.Card,
    Checkbox: {
      component: Pika.Checkbox,
      mapProps: (props, view) => {
        const readOnly = Boolean(view?.readOnly);
        const { onUpdateChecked, onChange, ...rest } = props;
        return {
          ...rest,
          disabled: Boolean(props.disabled) || readOnly,
          ...(readOnly
            ? {}
            : onUpdateChecked || onChange
              ? {
                  onUpdateChecked: (next: boolean) => {
                    onUpdateChecked?.(next);
                    onChange?.({ $event: { type: "change", checked: next, value: String(next) } });
                  },
                }
              : {}),
        };
      },
    },
    CircularProgress: Pika.CircularProgress,
    Code: Pika.Code,
    Empty: Pika.Empty,
    Flex: Pika.Flex,
    Grid: {
      component: Pika.Grid,
      mapProps: (props) => {
        const rawCols = props.cols;
        const parsedCols =
          typeof rawCols === "number" && Number.isFinite(rawCols)
            ? Math.round(rawCols)
            : typeof rawCols === "string" && /^\s*\d+\s*$/.test(rawCols)
              ? Number.parseInt(rawCols.trim(), 10)
              : null;
        return {
          ...props,
          ...(parsedCols !== null && parsedCols >= 1
            ? { "data-sprout-grid-cols": String(parsedCols) }
            : {}),
        };
      },
    },
    Heading: Pika.Heading,
    Input: {
      component: Pika.Input,
      mapProps: (props, view) => {
        const readOnly = Boolean(view?.readOnly);
        const { onUpdateValue, onChange, ...rest } = props;
        return {
          ...rest,
          disabled: Boolean(props.disabled) || readOnly,
          ...(readOnly
            ? {}
            : onUpdateValue || onChange
              ? {
                  onUpdateValue: (next: string) => {
                    onUpdateValue?.(next);
                    onChange?.({ $event: { type: "change", value: next } });
                  },
                }
              : {}),
        };
      },
    },
    JsonViewer: { component: Pika.JsonViewer, isolateErrors: true, mapProps: mapJsonViewerProps },
    Kbd: Pika.Kbd,
    LinearProgress: Pika.LinearProgress,
    Link: Pika.Link,
    Paragraph: Pika.Paragraph,
    Popover: Pika.Popover,
    Rate: { component: Pika.Rate, mapProps: withReadOnlyDisabled },
    ScrollArea: Pika.ScrollArea,
    SegmentedControl: { component: Pika.SegmentedControl, mapProps: withReadOnlyDisabled },
    Select: { component: Pika.Select, mapProps: withReadOnlyDisabled },
    Separator: Pika.Separator,
    Slider: {
      component: Pika.Slider,
      mapProps: (props, view) => {
        const readOnly = Boolean(view?.readOnly);
        const { onUpdateValue, onChange, style, ...rest } = props;
        return {
          ...rest,
          disabled: Boolean(props.disabled) || readOnly,
          style: props.vertical
            ? style
            : { width: "100%", minWidth: 96, flex: "1 1 120px", ...(style ?? {}) },
          ...(readOnly
            ? {}
            : onUpdateValue || onChange
              ? {
                  onUpdateValue: (next: number) => {
                    onUpdateValue?.(next);
                    onChange?.({ $event: { type: "change", value: String(next) } });
                  },
                }
              : {}),
        };
      },
    },
    Spinner: Pika.Spinner,
    Switch: {
      component: Pika.Switch,
      mapProps: (props, view) => {
        const readOnly = Boolean(view?.readOnly);
        const { onUpdateValue, onChange, ...rest } = props;
        return {
          ...rest,
          disabled: Boolean(props.disabled) || readOnly,
          ...(readOnly
            ? {}
            : onUpdateValue || onChange
              ? {
                  onUpdateValue: (next: boolean) => {
                    onUpdateValue?.(next);
                    onChange?.({ $event: { type: "change", checked: next, value: String(next) } });
                  },
                }
              : {}),
        };
      },
    },
    Tab: Pika.Tab,
    TabPanel: Pika.TabPanel,
    Tabs: Pika.Tabs,
    TabsList: Pika.TabsList,
    Tag: Pika.Tag,
    Text: Pika.Text,
    TokenViewer: { component: Pika.TokenViewer, isolateErrors: true, mapProps: mapTokenViewerProps },
    Tooltip: Pika.Tooltip,
    ...HOST_VISUAL_REGISTRATIONS,
  },
});

export const RAFT_UI_REGISTRY = createComponentRegistry({
  includeHostSecretInput: true,
  components: {
    Avatar: RaftUi.Avatar,
    AvatarFallback: RaftUi.AvatarFallback,
    Badge: RaftUi.Badge,
    Banner: RaftUi.Banner,
    BannerAction: RaftUi.BannerAction,
    BannerDescription: RaftUi.BannerDescription,
    BannerTitle: RaftUi.BannerTitle,
    Button: {
      component: RaftUi.Button,
      mapProps: (props, view) => {
        const readOnly = Boolean(view?.readOnly);
        return {
          ...props,
          type: props.type ?? (props.onClick ? "button" : "submit"),
          disabled: Boolean(props.disabled) || readOnly,
          ...(readOnly ? { onClick: undefined } : {}),
        };
      },
    },
    Card: RaftUi.Card,
    CardContent: RaftUi.CardContent,
    CardDescription: RaftUi.CardDescription,
    CardFooter: RaftUi.CardFooter,
    CardHeader: RaftUi.CardHeader,
    CardTitle: RaftUi.CardTitle,
    Checkbox: { component: RaftUi.Checkbox, mapProps: withReadOnlyDisabled },
    DescriptionDetails: RaftUi.DescriptionDetails,
    DescriptionItem: RaftUi.DescriptionItem,
    DescriptionList: RaftUi.DescriptionList,
    DescriptionTerm: RaftUi.DescriptionTerm,
    EmptyState: RaftUi.EmptyState,
    EmptyStateActions: RaftUi.EmptyStateActions,
    EmptyStateContent: RaftUi.EmptyStateContent,
    EmptyStateDescription: RaftUi.EmptyStateDescription,
    EmptyStateTitle: RaftUi.EmptyStateTitle,
    Input: { component: RaftUi.Input, mapProps: withReadOnlyDisabled },
    Label: RaftUi.Label,
    Progress: RaftUi.Progress,
    ProgressHeader: RaftUi.ProgressHeader,
    ProgressIndicator: RaftUi.ProgressIndicator,
    ProgressLabel: RaftUi.ProgressLabel,
    ProgressTrack: RaftUi.ProgressTrack,
    ProgressValue: RaftUi.ProgressValue,
    RadioGroup: { component: RaftUi.RadioGroup, mapProps: withReadOnlyDisabled },
    RadioGroupItem: { component: RaftUi.RadioGroupItem, mapProps: withReadOnlyDisabled },
    SegmentedControl: { component: RaftUi.SegmentedControl, mapProps: withReadOnlyDisabled },
    SegmentedControlCount: RaftUi.SegmentedControlCount,
    SegmentedControlItem: RaftUi.SegmentedControlItem,
    SegmentedControlLabel: RaftUi.SegmentedControlLabel,
    Separator: RaftUi.Separator,
    Skeleton: RaftUi.Skeleton,
    Spinner: RaftUi.Spinner,
    Status: RaftUi.Status,
    Switch: { component: RaftUi.Switch, mapProps: withReadOnlyDisabled },
    Table: RaftUi.Table,
    TableBody: RaftUi.TableBody,
    TableCell: RaftUi.TableCell,
    TableHead: RaftUi.TableHead,
    TableHeader: RaftUi.TableHeader,
    TableRow: RaftUi.TableRow,
    Tabs: RaftUi.Tabs,
    TabsList: RaftUi.TabsList,
    TabsPanel: RaftUi.TabsPanel,
    TabsTab: RaftUi.TabsTab,
    Textarea: { component: RaftUi.Textarea, mapProps: withReadOnlyDisabled },
    ...HOST_VISUAL_REGISTRATIONS,
  },
});

export const OPEN_REGISTRY = createComponentRegistry({
  includeHostSecretInput: true,
  components: {
    ...HOST_VISUAL_REGISTRATIONS,
  },
});

export function registryForDesignSystem(ds: DesignSystemId): SproutComponentRegistry {
  if (ds === "pika") return PIKA_REGISTRY;
  if (ds === "open") return OPEN_REGISTRY;
  return RAFT_UI_REGISTRY;
}
