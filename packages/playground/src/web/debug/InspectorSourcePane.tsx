import type { ReactNode } from "react";
import { Button, ScrollAreaTextarea, Tag } from "@pika-lab/react";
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
        <Button
          attrType="button"
          type={isStreaming ? "warning" : "primary"}
          secondary={!isStreaming}
          size="tiny"
          title="Locally step through this static source to inspect tolerant streaming compilation (live chat always uses real model streaming)."
          icon={isStreaming ? <StopIcon size={12} /> : <PlayIcon size={12} />}
          onClick={isStreaming ? onStopStream : onStartStream}
        >
          {isStreaming ? `Stop (${streamLen}/${source.length})` : "Simulate stream"}
        </Button>
        <Button attrType="button" quaternary size="tiny" onClick={onTogglePace}>
          Pace: {streamPaceMs === 80 ? "Slow (80ms)" : "Fast (24ms)"}
        </Button>
        {isDirty ? (
          <Button
            attrType="button"
            quaternary
            size="tiny"
            icon={<ResetIcon size={12} />}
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
