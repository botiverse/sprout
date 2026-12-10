import type { ReactNode } from "react";
import { Button, ScrollAreaTextarea, Tag, Tooltip } from "@pika-lab/react";
import { PlayIcon, ResetIcon, StopIcon } from "../chat/icons";

export interface InspectorSourcePaneProps {
  readonly source: string;
  readonly isStreaming: boolean;
  readonly effectiveStreaming: boolean;
  readonly streamLen: number | null;
  readonly streamPaceMs: 24 | 80;
  readonly isDirty: boolean;
  readonly compileOk: boolean;
  readonly compileErrorCode?: string;
  readonly onStartStream: () => void;
  readonly onStopStream: () => void;
  readonly onTogglePace: () => void;
  readonly onRevertEdits: () => void;
  readonly onChangeSource: (next: string) => void;
}

export function InspectorSourcePane({
  source,
  isStreaming,
  effectiveStreaming,
  streamLen,
  streamPaceMs,
  isDirty,
  compileOk,
  compileErrorCode,
  onStartStream,
  onStopStream,
  onTogglePace,
  onRevertEdits,
  onChangeSource,
}: InspectorSourcePaneProps): ReactNode {
  return (
    <div className="dbg-editor-pane">
      <div className="dbg-editor-toolbar">
        <Tooltip
          content="Step through this source locally to inspect tolerant streaming compilation."
          placement="bottom"
        >
          <Button
            attrType="button"
            type={isStreaming ? "warning" : "default"}
            secondary={isStreaming}
            size="small"
            icon={isStreaming ? <StopIcon size={14} /> : <PlayIcon size={14} />}
            onClick={isStreaming ? onStopStream : onStartStream}
          >
            {isStreaming ? `Stop (${streamLen}/${source.length})` : "Simulate stream"}
          </Button>
        </Tooltip>
        <Button attrType="button" quaternary size="small" onClick={onTogglePace}>
          Pace: {streamPaceMs === 80 ? "slow (80 ms)" : "fast (24 ms)"}
        </Button>
        {isDirty ? (
          <Button
            attrType="button"
            quaternary
            size="small"
            icon={<ResetIcon size={14} />}
            onClick={onRevertEdits}
          >
            Revert edits
          </Button>
        ) : null}
        <div className="dbg-spacer" />
        <Tag
          size="tiny"
          bordered={false}
          type={effectiveStreaming ? "info" : compileOk ? "success" : "error"}
        >
          {effectiveStreaming
            ? "Streaming…"
            : compileOk
              ? "Compile OK"
              : (compileErrorCode ?? "Error")}
        </Tag>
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
