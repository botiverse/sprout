package build.raft.sprout.compose

/**
 * Complete `raft-ui@1` native Tier A catalog allowlist (48 components + `HostSecretInput`).
 * Verified automatically in CI against `packages/catalog-raft-ui/src/policy.ts` (`RAFT_UI_V1_POLICY`).
 */
object RaftUiCatalogTags {
    const val CATALOG_VERSION: String = "raft-ui@1"

    val RAFT_UI_V1_TAGS: Set<String> = setOf(
        "Stack",
        "Row",
        "Grid",
        "Box",
        "Divider",
        "Separator",
        "Text",
        "Heading",
        "Badge",
        "Status",
        "Avatar",
        "Banner",
        "EmptyState",
        "Progress",
        "Skeleton",
        "Spinner",
        "Link",
        "Card",
        "CardHeader",
        "CardTitle",
        "CardDescription",
        "CardContent",
        "CardFooter",
        "Table",
        "TableHeader",
        "TableBody",
        "TableRow",
        "TableHead",
        "TableCell",
        "DescriptionList",
        "DescriptionItem",
        "Button",
        "Input",
        "Textarea",
        "Checkbox",
        "Switch",
        "RadioGroup",
        "RadioItem",
        "SegmentedControl",
        "SegmentedItem",
        "Select",
        "SelectItem",
        "Tabs",
        "TabsList",
        "TabsTab",
        "TabsPanel",
        "Tooltip",
        "Popover",
    )

    val NATIVE_SUPPORTED_TAGS: Set<String> = RAFT_UI_V1_TAGS + "HostSecretInput"
}
