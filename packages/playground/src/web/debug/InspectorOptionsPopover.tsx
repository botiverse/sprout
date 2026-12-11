import type { ReactNode } from "react";
import { Button, Popover, SegmentedControl, Select, Separator, Switch } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout-build/protocol";
import { DESIGN_SYSTEM_ID } from "../../shared/constants";
import { ResetIcon, SlidersIcon } from "../chat/icons";
import type { DesignSystemId } from "../hostRegistries";
import {
  ACTOR_SELECT_OPTIONS,
  ANONYMITY_SELECT_OPTIONS,
  DS_SEGMENT_OPTIONS,
  VIEWPORT_OPTIONS,
} from "./constants";
import type { ActorPresetId } from "./constants";

export interface InspectorOptionsPopoverProps {
  readonly targetKey: string;
  readonly hasCustomOptions: boolean;
  readonly viewportWidth: string;
  readonly onChangeViewportWidth: (next: string) => void;
  readonly viewerRole: ActorPresetId;
  readonly onChangeViewerRole: (next: ActorPresetId) => void;
  readonly anonymityMode: AnonymityMode;
  readonly onChangeAnonymityMode: (next: AnonymityMode) => void;
  readonly designSystem: DesignSystemId;
  readonly onChangeDesignSystem: (next: DesignSystemId) => void;
  readonly streamPaceMs: 24 | 80;
  readonly onChangeStreamPaceMs: (next: 24 | 80) => void;
  readonly showSnapshot: boolean;
  readonly onChangeShowSnapshot: (next: boolean) => void;
  readonly reducedMotion: boolean;
  readonly onChangeReducedMotion: (next: boolean) => void;
  readonly isDirty: boolean;
  readonly isLiveSynced: boolean;
  readonly onRevertEdits: () => void;
  readonly onResetSnapshot: () => void;
}

export function InspectorOptionsPopover({
  targetKey,
  hasCustomOptions,
  viewportWidth,
  onChangeViewportWidth,
  viewerRole,
  onChangeViewerRole,
  anonymityMode,
  onChangeAnonymityMode,
  designSystem,
  onChangeDesignSystem,
  streamPaceMs,
  onChangeStreamPaceMs,
  showSnapshot,
  onChangeShowSnapshot,
  reducedMotion,
  onChangeReducedMotion,
  isDirty,
  isLiveSynced,
  onRevertEdits,
  onResetSnapshot,
}: InspectorOptionsPopoverProps): ReactNode {
  return (
    <Popover
      trigger="click"
      placement="bottom-end"
      width={300}
      showArrow={false}
      content={
        <div className="dbg-popover-stack" data-testid="inspector-options-popover">
          <div className="dbg-popover-field">
            <span className="dbg-popover-label">Preview width</span>
            <SegmentedControl
              size="small"
              block
              aria-label="Preview container width"
              options={VIEWPORT_OPTIONS}
              value={viewportWidth}
              onUpdateValue={onChangeViewportWidth}
            />
          </div>

          <div className="dbg-popover-field">
            <span className="dbg-popover-label">Preview as</span>
            <Select<ActorPresetId>
              aria-label="Preview viewer role"
              size="small"
              options={ACTOR_SELECT_OPTIONS}
              value={viewerRole}
              onUpdateValue={(val) => {
                if (val === "author" || val === "member" || val === "guest" || val === "agent") {
                  onChangeViewerRole(val);
                }
              }}
            />
          </div>

          <div className="dbg-popover-field">
            <span className="dbg-popover-label">Anonymous votes</span>
            <Select<AnonymityMode>
              aria-label="Anonymous voting mode"
              size="small"
              options={ANONYMITY_SELECT_OPTIONS}
              value={anonymityMode}
              onUpdateValue={(val) => {
                if (val === "hmac_persistent" || val === "hmac_until_lock" || val === "one_way") {
                  onChangeAnonymityMode(val);
                }
              }}
            />
          </div>

          {targetKey.startsWith("sample:") || designSystem !== DESIGN_SYSTEM_ID.PIKA ? (
            <div className="dbg-popover-field">
              <span className="dbg-popover-label">Host UI</span>
              <SegmentedControl
                size="small"
                block
                aria-label="Inspector host UI library"
                options={DS_SEGMENT_OPTIONS}
                value={designSystem}
                onUpdateValue={onChangeDesignSystem}
              />
            </div>
          ) : null}

          <div className="dbg-popover-field">
            <span className="dbg-popover-label">Stream replay pace</span>
            <SegmentedControl<string>
              size="small"
              block
              aria-label="Stream replay pace"
              options={[
                { label: "Fast (24 ms)", value: "24" },
                { label: "Slow (80 ms)", value: "80" },
              ]}
              value={String(streamPaceMs)}
              onUpdateValue={(val) => onChangeStreamPaceMs(val === "80" ? 80 : 24)}
            />
          </div>

          <Separator />

          <div className="dbg-popover-switches">
            <label className="dbg-popover-switch-row">
              <span>Static snapshot preview</span>
              <Switch
                size="small"
                value={showSnapshot}
                onUpdateValue={onChangeShowSnapshot}
                aria-label="Static snapshot preview"
              />
            </label>
            <label className="dbg-popover-switch-row">
              <span>Reduced motion</span>
              <Switch
                size="small"
                value={reducedMotion}
                onUpdateValue={onChangeReducedMotion}
                aria-label="Reduced motion"
              />
            </label>
          </div>

          {!isLiveSynced || isDirty ? (
            <>
              <Separator />
              <div className="dbg-popover-actions">
                {isDirty ? (
                  <Button
                    attrType="button"
                    size="small"
                    secondary
                    icon={<ResetIcon size={13} />}
                    onClick={onRevertEdits}
                  >
                    Revert edits
                  </Button>
                ) : null}
                {!isLiveSynced ? (
                  <Button
                    attrType="button"
                    size="small"
                    secondary
                    icon={<ResetIcon size={13} />}
                    onClick={onResetSnapshot}
                  >
                    Reset state
                  </Button>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      }
    >
      <Button
        attrType="button"
        quaternary={!hasCustomOptions}
        secondary={hasCustomOptions}
        type={hasCustomOptions ? "primary" : "default"}
        size="small"
        aria-label="Inspector simulation options"
        data-testid="inspector-options-btn"
        icon={<SlidersIcon size={13} />}
      >
        <span className="dbg-action-label">Options</span>
      </Button>
    </Popover>
  );
}
