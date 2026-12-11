import type { ReactNode } from "react";
import { JsonViewer, ScrollArea } from "@pika-lab/react";
import type { SealedSecretEnvelope } from "@sprout-build/react/view";
import type { DesignSystemId } from "../hostRegistries";

export interface InspectorPreviewPaneProps {
  readonly viewportWidth: string;
  readonly designSystem: DesignSystemId;
  readonly renderedLiveNode: ReactNode;
  readonly renderedSnapshotNode: ReactNode | null;
  readonly sealedPreview: SealedSecretEnvelope | null;
}

export function InspectorPreviewPane({
  viewportWidth,
  designSystem,
  renderedLiveNode,
  renderedSnapshotNode,
  sealedPreview,
}: InspectorPreviewPaneProps): ReactNode {
  return (
    <div className="dbg-preview-pane">
      <ScrollArea
        className="dbg-preview-stage"
        contentClassName="dbg-preview-stage-content"
        orientation="both"
        size="small"
      >
        <div className="dbg-preview-box" style={{ width: viewportWidth }}>
          <div className="chat-block dbg-preview-card" data-mode="debug" data-design-system={designSystem}>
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
