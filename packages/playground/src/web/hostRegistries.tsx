/**
 * Thin-passthrough host component registries for `@sprout/playground` (note.md §3 & §9).
 *
 * Uses `createComponentRegistry()` from `@sprout/react/registry` to register real React
 * component libraries directly with `$passthrough: true` and `@sprout/protocol`'s generic
 * boundary sanitization — zero hand-written prop whitelists, zero bespoke wrapper dialects:
 * - Pika (`pika@1`, `@pika-lab/react`)
 * - Raft Design (`raft-ui@1`, `@botiverse/raft-ui`)
 * - Free HTML / CSS (`open@1`)
 * All three include host-registered `<ECharts>`, `<Canvas>`, `<Mermaid>`, and `<HostSecretInput>`.
 */
import "@pika-lab/react/pika.css";
import type { CSSProperties, ReactNode } from "react";
import * as RaftUi from "@botiverse/raft-ui";
import * as Pika from "@pika-lab/react";
import { ConfigProvider, ScrollArea } from "@pika-lab/react";
import type { PikaTheme, ThemeMode } from "@pika-lab/react";
import { createComponentRegistry } from "@sprout/react/registry";
import type { ComponentRegistration } from "@sprout/react/registry";
import type { SproutCatalog } from "@sprout/react/static";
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
    label: "Free HTML / CSS",
    subtitle: "Pure HTML, CSS & SVG + ECharts/Canvas/Mermaid",
    badge: "Free HTML/CSS",
  },
};

const PIKA_THEME_BRIDGE: CSSProperties = {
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

export const PIKA_REGISTRY = createComponentRegistry({
  version: "pika@1",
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
    Grid: Pika.Grid,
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
    Tooltip: Pika.Tooltip,
    ...HOST_VISUAL_REGISTRATIONS,
  },
});

export const RAFT_UI_REGISTRY = createComponentRegistry({
  version: "raft-ui@1",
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
  version: "open@1",
  includeHostSecretInput: true,
  components: {
    ...HOST_VISUAL_REGISTRATIONS,
  },
});

export function catalogForDesignSystem(ds: DesignSystemId): SproutCatalog {
  if (ds === "pika") return PIKA_REGISTRY.catalog;
  if (ds === "open") return OPEN_REGISTRY.catalog;
  return RAFT_UI_REGISTRY.catalog;
}
