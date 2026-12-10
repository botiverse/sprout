import type { ReactNode } from "react";
import { Button, Code, ScrollArea, SegmentedControl, Tooltip } from "@pika-lab/react";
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
  readonly sealedPreview: string | null;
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
        <span className="dbg-section-label">Preview</span>
        <SegmentedControl
          size="small"
          itemWidth="content"
          aria-label="Preview container width"
          options={VIEWPORT_OPTIONS}
          value={viewportWidth}
          onUpdateValue={onChangeViewportWidth}
        />
        <div className="dbg-spacer" />
        <Tooltip content="Toggle zero-QuickJS read-only static snapshot" placement="bottom">
          <Button
            attrType="button"
            size="tiny"
            type={showSnapshot ? "primary" : "default"}
            secondary={showSnapshot}
            quaternary={!showSnapshot}
            icon={<EyeIcon size={13} />}
            onClick={onToggleSnapshot}
          >
            Snapshot
          </Button>
        </Tooltip>
        <Tooltip
          content={
            canResetSnapshot
              ? "Reset local shared state snapshot"
              : "Live synced with chat card (edit source or enable chaos to reset local sandbox)"
          }
          placement="bottom"
        >
          <Button
            attrType="button"
            quaternary
            circle
            size="tiny"
            disabled={!canResetSnapshot}
            aria-label="Reset shared state"
            icon={<ResetIcon size={13} />}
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
            {renderedLiveNode}
          </div>
          {renderedSnapshotNode ? (
            <div
              className="chat-block"
              data-mode="debug"
              data-design-system={designSystem}
              style={{ marginTop: 10 }}
            >
              {renderedSnapshotNode}
            </div>
          ) : null}
          {sealedPreview ? (
            <div className="dbg-sealed-box">
              <div className="dbg-sublabel">Sealed P-256 JWE Envelope (Host Vault)</div>
              <Code code={sealedPreview} language="json" copyable wordWrap />
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
