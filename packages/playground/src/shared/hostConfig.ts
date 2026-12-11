/**
 * Thin-passthrough host configuration for `@sprout-build/playground` (zero React, zero QuickJS).
 *
 * Per `note.md` §3 & §9:
 * - Zero hand-written prop enum whitelists or bespoke wrapper dialects.
 * - Real UI library components (`@pika-lab/react`, `@botiverse/raft-ui`) and host visual
 *   components (`<ECharts>`, `<Canvas>`, `<Mermaid>`) are registered directly with
 *   `@sprout-build/protocol`'s component-agnostic security boundary.
 * - Single source of truth shared by browser `<SproutView>`, server `selfCheckSprout()`,
 *   Multi-CDN `ModulePolicy`, and Reverse `HostManifest`.
 */
import type { HostManifest, ModulePolicy, ModuleProvider } from "@sprout-build/core";
import type { ComponentRegistryPolicy, HostComponentRules } from "@sprout-build/protocol";

export type DesignSystemId = "raft-ui" | "pika" | "open";

export const HOST_VISUAL_COMPONENT_NAMES = ["ECharts", "Canvas", "Mermaid"] as const;

export const PIKA_COMPONENT_NAMES = [
  "Avatar",
  "Badge",
  "Banner",
  "Button",
  "ButtonGroup",
  "Card",
  "Checkbox",
  "CircularProgress",
  "Code",
  "Empty",
  "Flex",
  "Grid",
  "Heading",
  "Input",
  "JsonViewer",
  "Kbd",
  "LinearProgress",
  "Link",
  "Paragraph",
  "Popover",
  "Rate",
  "ScrollArea",
  "SegmentedControl",
  "Select",
  "Separator",
  "Slider",
  "Spinner",
  "Switch",
  "Tab",
  "TabPanel",
  "Tabs",
  "TabsList",
  "Tag",
  "Text",
  "TokenViewer",
  "Tooltip",
] as const;

export const RAFT_UI_COMPONENT_NAMES = [
  "Avatar",
  "AvatarFallback",
  "Badge",
  "Banner",
  "BannerAction",
  "BannerDescription",
  "BannerTitle",
  "Button",
  "Card",
  "CardContent",
  "CardDescription",
  "CardFooter",
  "CardHeader",
  "CardTitle",
  "Checkbox",
  "DescriptionDetails",
  "DescriptionItem",
  "DescriptionList",
  "DescriptionTerm",
  "EmptyState",
  "EmptyStateActions",
  "EmptyStateContent",
  "EmptyStateDescription",
  "EmptyStateTitle",
  "Input",
  "Label",
  "Progress",
  "ProgressHeader",
  "ProgressIndicator",
  "ProgressLabel",
  "ProgressTrack",
  "ProgressValue",
  "RadioGroup",
  "RadioGroupItem",
  "SegmentedControl",
  "SegmentedControlCount",
  "SegmentedControlItem",
  "SegmentedControlLabel",
  "Separator",
  "Skeleton",
  "Spinner",
  "Status",
  "Switch",
  "Table",
  "TableBody",
  "TableCell",
  "TableHead",
  "TableHeader",
  "TableRow",
  "Tabs",
  "TabsList",
  "TabsPanel",
  "TabsTab",
  "Textarea",
] as const;

export const HOST_SECRET_INPUT_RULES_SHARED: HostComponentRules = {
  $forbidEvents: true,
  $forbidAuthorStyle: true,
  $forbidFormAncestor: true,
};

function buildComponentRules(names: readonly string[]): ComponentRegistryPolicy {
  const rules: Record<string, HostComponentRules> = {};
  for (const name of names) {
    rules[name] = {};
  }
  for (const visual of HOST_VISUAL_COMPONENT_NAMES) {
    rules[visual] = {};
  }
  rules.HostSecretInput = HOST_SECRET_INPUT_RULES_SHARED;
  return rules;
}

const RULES_CACHE = new Map<DesignSystemId, ComponentRegistryPolicy>();

export function getPlaygroundComponentRules(ds: DesignSystemId): ComponentRegistryPolicy {
  let cached = RULES_CACHE.get(ds);
  if (!cached) {
    cached =
      ds === "pika"
        ? buildComponentRules(PIKA_COMPONENT_NAMES)
        : ds === "open"
          ? buildComponentRules([])
          : buildComponentRules(RAFT_UI_COMPONENT_NAMES);
    RULES_CACHE.set(ds, cached);
  }
  return cached;
}

/** Zero-QuickJS Multi-CDN provider chain shared identically by browser `<SproutView>` and server `selfCheckSprout()`. */
export const PLAYGROUND_CDN_PROVIDERS: readonly ModuleProvider[] = [
  {
    name: "esm.sh",
    allowedOrigins: ["https://esm.sh"],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `https://esm.sh/${pkg}${ver}${sub}?bundle&target=es2020&external=react,react/jsx-runtime`;
    },
  },
  {
    name: "jsdelivr",
    allowedOrigins: ["https://cdn.jsdelivr.net"],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `https://cdn.jsdelivr.net/npm/${pkg}${ver}${sub}/+esm`;
    },
  },
  {
    name: "unpkg",
    allowedOrigins: ["https://unpkg.com"],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `https://unpkg.com/${pkg}${ver}${sub}?module`;
    },
  },
];

const MODULE_POLICY_CACHE = new Map<DesignSystemId, ModulePolicy>();

export function getPlaygroundModulePolicy(ds: DesignSystemId): ModulePolicy {
  let cached = MODULE_POLICY_CACHE.get(ds);
  if (!cached) {
    const components = getPlaygroundComponentRules(ds);
    cached = {
      providers: PLAYGROUND_CDN_PROVIDERS,
      hostComponentNames: Object.keys(components),
    };
    MODULE_POLICY_CACHE.set(ds, cached);
  }
  return cached;
}

const HOST_MANIFEST_CACHE = new Map<DesignSystemId, HostManifest>();

/**
 * Canonical Reverse Host Manifest for `@sprout-build/playground` (note.md §4):
 * declares all host actions, registered real UI + visual components, and Multi-CDN import support.
 */
export function getPlaygroundHostManifest(ds: DesignSystemId): HostManifest {
  let cached = HOST_MANIFEST_CACHE.get(ds);
  if (!cached) {
    const components = getPlaygroundComponentRules(ds);
    cached = {
      hostId: "sprout-playground",
      allowImports: true,
      components,
      componentNames: Object.keys(components),
      actions: {
        copy_text: {
          description: "Copy plain text to the user's clipboard",
          params: { text: "string" },
        },
        draft_reply: {
          description: "Prefill the chat composer input with suggested follow-up text",
          params: { text: "string" },
        },
        notify: {
          description: "Display a brief host toast notification",
          params: { message: "string", type: '"info"|"success"|"warning"|"error"' },
        },
        open_url: {
          description: "Request host-confirmed navigation to an external https:// URL",
          params: { url: "string" },
          confirm: true,
        },
        seal_secret: {
          description: "Encrypt a filled <HostSecretInput> field via ECDH-ES+A256GCM (plaintext never enters QuickJS)",
          params: { field: "string" },
        },
      },
    };
    HOST_MANIFEST_CACHE.set(ds, cached);
  }
  return cached;
}
