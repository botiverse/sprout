import type { ReactNode } from "react";
import { Button, JsonViewer, ScrollArea, SegmentedControl, Tooltip } from "@pika-lab/react";
import type { SealedSecretEnvelope } from "@sprout/react/view";
import { EyeIcon, ResetIcon } from "../chat/icons";
import type { DesignSystemId } from "../hostRegistries";
import { VIEWPORT_OPTIONS } from "./constants";

export interface InspectorPreviewPaneProps {
  readonly viewportWidth: string;
  readonly onChangeViewportWidth: (next: string) => void;
  readonly showSnapshot: boolean;
  readonly onToggleSnapshot: () => void;
  readonly canResetSnapshot: boolean;
  readonly onResetSnapshot: () => void;
  readonly designSystem: DesignSystemId;
  readonly renderedLiveNode: ReactNode;
  readonly renderedSnapshotNode: ReactNode | null;
  readonly sealedPreview: SealedSecretEnvelope | null;
}

export function InspectorPreviewPane({
  viewportWidth,
  onChangeViewportWidth,
  showSnapshot,
  onToggleSnapshot,
  canResetSnapshot,
  onResetSnapshot,
  designSystem,
  renderedLiveNode,
  renderedSnapshotNode,
  sealedPreview,
}: InspectorPreviewPaneProps): ReactNode {
  return (
    <div className="dbg-preview-pane">
      <div className="dbg-preview-head">
        <span className="dbg-section-label">Width</span>
        <SegmentedControl
          size="small"
          itemWidth="content"
          aria-label="Preview container width"
          options={VIEWPORT_OPTIONS}
          value={viewportWidth}
          onUpdateValue={onChangeViewportWidth}
        />
        <div className="dbg-spacer" />
        <Tooltip content="Compare against the zero-JS read-only static snapshot" placement="bottom">
          <Button
            attrType="button"
            size="small"
            type={showSnapshot ? "primary" : "default"}
            secondary={showSnapshot}
            quaternary={!showSnapshot}
            aria-pressed={showSnapshot}
            icon={<EyeIcon size={14} />}
            onClick={onToggleSnapshot}
          >
            Static preview
          </Button>
        </Tooltip>
        <Tooltip
          content={
            canResetSnapshot
              ? "Reset sandbox shared state"
              : "Synced with the live chat card — edit source or inject a fault to test in an isolated sandbox"
          }
          placement="bottom"
        >
          <Button
            attrType="button"
            quaternary
            size="small"
            disabled={!canResetSnapshot}
            aria-label="Reset shared state"
            icon={<ResetIcon size={14} />}
            onClick={onResetSnapshot}
          />
        </Tooltip>
      </div>

      <ScrollArea
        className="dbg-preview-stage"
        contentClassName="dbg-preview-stage-content"
        orientation="both"
        size="small"
      >
        <div className="dbg-preview-box" style={{ width: viewportWidth }}>
          <div className="chat-block" data-mode="debug" data-design-system={designSystem}>
            <div className="chat-block-surface">{renderedLiveNode}</div>
          </div>
          {renderedSnapshotNode ? (
            <div className="chat-block dbg-preview-snapshot-wrap" data-mode="debug" data-design-system={designSystem}>
              <div className="chat-block-surface">{renderedSnapshotNode}</div>
            </div>
          ) : null}
          {sealedPreview ? (
            <div className="dbg-sealed-box">
              <div className="dbg-sublabel">Sealed P-256 JWE envelope (host vault)</div>
              <JsonViewer data={sealedPreview} defaultExpandedDepth={2} maxHeight={260} size="small" />
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
