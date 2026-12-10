import type { ReactNode } from "react";
import { Button, ScrollAreaTextarea } from "@pika-lab/react";
import { ResetIcon } from "../chat/icons";

export interface InspectorSourcePaneProps {
  readonly source: string;
  readonly isDirty: boolean;
  readonly onRevertEdits: () => void;
  readonly onChangeSource: (next: string) => void;
}

export function InspectorSourcePane({
  source,
  isDirty,
  onRevertEdits,
  onChangeSource,
}: InspectorSourcePaneProps): ReactNode {
  const lineCount = source ? source.split("\n").length : 0;

  return (
    <div className="dbg-editor-pane">
      <div className="dbg-editor-eyebrow">
        <span className="dbg-editor-eyebrow-title">Source · JSX</span>
        <span className="dbg-editor-eyebrow-meta">
          {lineCount} lines · {(source.length / 1024).toFixed(1)} KB
        </span>
        {isDirty ? (
          <Button
            attrType="button"
            quaternary
            size="small"
            className="dbg-editor-revert"
            icon={<ResetIcon size={12} />}
            onClick={onRevertEdits}
          >
            Revert
          </Button>
        ) : null}
      </div>
      <ScrollAreaTextarea
        size="small"
        wrapperClassName="dbg-editor-wrap"
        className="dbg-editor"
        aria-label="Sprout JSX source"
        value={source}
        onChange={(e) => onChangeSource(e.currentTarget.value)}
        spellCheck={false}
      />
    </div>
  );
}
