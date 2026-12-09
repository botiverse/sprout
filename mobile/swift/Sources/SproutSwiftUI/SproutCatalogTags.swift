import Foundation

/// Complete `raft-ui@1` native Tier A catalog allowlist (48 components + `HostSecretInput`).
/// Verified automatically in CI for 1:1 Swift <-> Kotlin mobile fallback parity.
public enum SproutCatalogTags {
    public static let catalogVersion = "raft-ui@1"

    public static let raftUiV1Tags: Set<String> = [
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
    ]

    public static let nativeSupportedTags: Set<String> = raftUiV1Tags.union(["HostSecretInput"])
}
