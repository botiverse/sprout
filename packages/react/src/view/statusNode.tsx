/**
 * Host status strip builder (streaming notice, >1s pending saves in `<bdi>` chips,
 * host errors) and out-of-box conflict field binding derivation.
 */
import type { ReactNode } from "react";
import { VIEW_HOST_COPY } from "../constants.js";
import { HOST_TOKEN_CHIP_STYLE } from "../hostState.js";
import { MAX_STAGE_NAME_CHARS, formatHostToken } from "../hostText.js";
import type {
  ConflictFieldMeta,
  HostConflictNotice,
  SproutLocale,
} from "../staticTypes.js";

export function deriveConflictFieldBindings(
  addressedConflicts: readonly HostConflictNotice[],
): {
  readonly conflictNodeIds: ReadonlySet<string>;
  readonly conflictDescribedBy: Readonly<Record<string, string>> | undefined;
  readonly conflictFields: Readonly<Record<string, ConflictFieldMeta>> | undefined;
} {
  if (addressedConflicts.length === 0) {
    return {
      conflictNodeIds: new Set<string>(),
      conflictDescribedBy: undefined,
      conflictFields: undefined,
    };
  }
  const ids = new Set<string>();
  const descMap: Record<string, string> = {};
  const fieldMap: Record<string, ConflictFieldMeta> = {};
  for (const c of addressedConflicts) {
    if (c.anchorNodeId) {
      ids.add(c.anchorNodeId);
      const prevDesc = descMap[c.anchorNodeId];
      const nextDesc = c.descriptionId
        ? prevDesc
          ? `${prevDesc} ${c.descriptionId}`
          : c.descriptionId
        : prevDesc;
      if (nextDesc) descMap[c.anchorNodeId] = nextDesc;
      fieldMap[c.anchorNodeId] = {
        describedBy: nextDesc,
        draft: c.draftValue ?? fieldMap[c.anchorNodeId]?.draft,
      };
    }
  }
  return {
    conflictNodeIds: ids,
    conflictDescribedBy: Object.keys(descMap).length > 0 ? descMap : undefined,
    conflictFields: Object.keys(fieldMap).length > 0 ? fieldMap : undefined,
  };
}

export function buildHostStatusNode(options: {
  readonly locale: SproutLocale;
  readonly effectiveHostNotice: string | null;
  readonly streaming: boolean;
  readonly visiblePendingStates: ReadonlySet<string>;
  readonly visiblePendingNodeIds: ReadonlySet<string>;
  readonly visibleStagePendingNodeIds: ReadonlySet<string>;
}): ReactNode {
  const {
    locale,
    effectiveHostNotice,
    streaming,
    visiblePendingStates,
    visiblePendingNodeIds,
    visibleStagePendingNodeIds,
  } = options;

  const statusNodes: ReactNode[] = [];
  if (effectiveHostNotice) {
    statusNodes.push(<span key="notice">{effectiveHostNotice}</span>);
  } else if (streaming) {
    statusNodes.push(<span key="stream">{VIEW_HOST_COPY.streamingPreview(locale)}</span>);
  }
  if (
    visiblePendingStates.size > 0 ||
    visiblePendingNodeIds.size > 0 ||
    visibleStagePendingNodeIds.size > 0
  ) {
    const pendingLabels: string[] = [];
    for (const stName of visiblePendingStates) {
      const clean = formatHostToken(stName, MAX_STAGE_NAME_CHARS, true);
      if (clean) pendingLabels.push(clean);
    }
    if (pendingLabels.length > 0) {
      const shown = pendingLabels.slice(0, 3);
      const extra = pendingLabels.length - shown.length;
      const chips: ReactNode[] = [];
      for (let idx = 0; idx < shown.length; idx++) {
        if (idx > 0) chips.push(locale === "zh" ? "、" : ", ");
        chips.push(
          <bdi key={`p_${idx}`} data-sprout-host-token="" style={HOST_TOKEN_CHIP_STYLE}>
            {shown[idx]}
          </bdi>,
        );
      }
      statusNodes.push(
        <span key="pending">
          {locale === "zh" ? (
            extra > 0 ? (
              <>
                {chips} 等 {pendingLabels.length} 项保存中…
              </>
            ) : (
              <>{chips} 保存中…</>
            )
          ) : extra > 0 ? (
            <>
              Saving {chips} (+{extra} more)…
            </>
          ) : (
            <>Saving {chips}…</>
          )}
        </span>,
      );
    } else {
      statusNodes.push(<span key="pending">{VIEW_HOST_COPY.savingChanges(locale)}</span>);
    }
  }

  if (statusNodes.length === 0) return null;
  if (statusNodes.length === 1) return statusNodes[0];
  return statusNodes.map((n, i) => (
    <span key={i}>
      {i > 0 ? " · " : null}
      {n}
    </span>
  ));
}
