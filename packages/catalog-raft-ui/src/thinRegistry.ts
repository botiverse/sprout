/**
 * Thin-passthrough `@botiverse/raft-ui` registry built via `createComponentRegistry`.
 *
 * Replaces hand-written prop whitelists and bespoke wrapper dialects with direct registration
 * of real `@botiverse/raft-ui` components (`$passthrough: true` + protocol-level security
 * filtering), plus optional `<HostSecretInput>` trusted secret collection.
 */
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
} from "@botiverse/raft-ui";
import { createComponentRegistry } from "@sprout/react/registry";
import type { SproutComponentRegistry } from "@sprout/react/registry";

export interface RaftThinRegistryOptions {
  readonly version?: string;
  readonly includeHostSecretInput?: boolean;
  readonly isolateErrorsByDefault?: boolean;
}

/**
 * Creates a thin-passthrough Sprout registry exposing real `@botiverse/raft-ui` primitives directly
 * (no wrapper dialects, no manual prop whitelists; protocol `$passthrough` boundary enforced).
 */
export function createRaftThinRegistry(
  options: RaftThinRegistryOptions = {},
): SproutComponentRegistry {
  return createComponentRegistry({
    version: options.version ?? "raft-ui@2",
    includeHostSecretInput: options.includeHostSecretInput ?? true,
    isolateErrorsByDefault: options.isolateErrorsByDefault ?? false,
    components: {
      Button: {
        component: Button,
        signature:
          'variant?: "primary"|"secondary"|"outline"|"ghost"|"destructive", size?: "xs"|"sm"|"md"|"lg", disabled?: boolean, onClick?',
      },
      Badge: {
        component: Badge,
        signature: 'variant?: "neutral"|"primary"|"success"|"warning"|"danger", size?: "sm"|"md"',
      },
      Card: { component: Card },
      CardHeader: { component: CardHeader },
      CardTitle: { component: CardTitle },
      CardDescription: { component: CardDescription },
      CardContent: { component: CardContent },
      CardFooter: { component: CardFooter },
      Input: {
        component: Input,
        signature: "value?: string, placeholder?: string, disabled?: boolean, onChange?, onKeyDown?",
      },
      Textarea: {
        component: Textarea,
        signature:
          "value?: string, placeholder?: string, rows?: number, disabled?: boolean, onChange?, onKeyDown?",
      },
      Label: { component: Label },
      Checkbox: {
        component: Checkbox,
        signature: "checked?: boolean, disabled?: boolean, onCheckedChange?",
      },
      Switch: {
        component: Switch,
        signature: "checked?: boolean, disabled?: boolean, onCheckedChange?",
      },
      RadioGroup: {
        component: RadioGroup,
        signature: "value?: string, onValueChange?",
      },
      RadioGroupItem: {
        component: RadioGroupItem,
        signature: "value: string, disabled?: boolean",
      },
      SegmentedControl: {
        component: SegmentedControl,
        signature: "value?: string, onValueChange?",
      },
      SegmentedControlItem: { component: SegmentedControlItem, signature: "value: string" },
      SegmentedControlLabel: { component: SegmentedControlLabel },
      SegmentedControlCount: { component: SegmentedControlCount },
      Progress: {
        component: Progress,
        signature: "value?: number, max?: number",
      },
      ProgressHeader: { component: ProgressHeader },
      ProgressLabel: { component: ProgressLabel },
      ProgressValue: { component: ProgressValue },
      ProgressTrack: { component: ProgressTrack },
      ProgressIndicator: { component: ProgressIndicator },
      Tabs: {
        component: Tabs,
        signature: "value?: string, defaultValue?: string, onValueChange?",
      },
      TabsList: { component: TabsList },
      TabsTab: { component: TabsTab, signature: "value: string" },
      TabsPanel: { component: TabsPanel, signature: "value: string" },
      DescriptionList: { component: DescriptionList },
      DescriptionItem: { component: DescriptionItem },
      DescriptionTerm: { component: DescriptionTerm },
      DescriptionDetails: { component: DescriptionDetails },
      Avatar: { component: Avatar, signature: 'size?: "xs"|"sm"|"md"|"lg"' },
      AvatarFallback: { component: AvatarFallback },
      Status: { component: Status, signature: "variant?: string, presence?: string" },
      Banner: { component: Banner, signature: 'status?: "info"|"success"|"warning"|"danger"' },
      BannerTitle: { component: BannerTitle },
      BannerDescription: { component: BannerDescription },
      BannerAction: { component: BannerAction },
      EmptyState: { component: EmptyState },
      EmptyStateContent: { component: EmptyStateContent },
      EmptyStateTitle: { component: EmptyStateTitle },
      EmptyStateDescription: { component: EmptyStateDescription },
      EmptyStateActions: { component: EmptyStateActions },
      Separator: { component: Separator },
      Skeleton: { component: Skeleton },
      Spinner: { component: Spinner },
      Table: { component: Table },
      TableHeader: { component: TableHeader },
      TableBody: { component: TableBody },
      TableRow: { component: TableRow },
      TableHead: { component: TableHead },
      TableCell: { component: TableCell },
    },
  });
}
