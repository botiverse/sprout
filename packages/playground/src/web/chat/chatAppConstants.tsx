import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { AttentionDotType, SegmentedControlOption, SelectOption } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout/protocol";
import { PROVIDER_ID, STORAGE_KEY, UI_MODE } from "../../shared/constants";
import type { PlaygroundUiMode } from "../usePikaAppearance";
import { ModelBrandIcon } from "./icons";
import type { ConnectionInfo } from "./usePlaygroundClient";

export interface ModelSelectOption extends SelectOption<string> {
  readonly provider: string;
  readonly model: string | null;
}

export type DebugRightPane = "inspector" | "second-viewer";
export type ReplyDeliveryOption = "stream" | "oneshot";

export const UI_MODE_OPTIONS: readonly SegmentedControlOption<PlaygroundUiMode>[] = [
  { label: "Normal", value: UI_MODE.NORMAL },
  { label: "Debug", value: UI_MODE.DEBUG },
];

export const DEBUG_RIGHT_PANE_OPTIONS: readonly SegmentedControlOption<DebugRightPane>[] = [
  { label: "Inspector", value: "inspector" },
  { label: "2nd Viewer", value: "second-viewer" },
];

export const REPLY_DELIVERY_OPTIONS: readonly SegmentedControlOption<ReplyDeliveryOption>[] = [
  { label: "Streaming", value: "stream" },
  { label: "One-shot", value: "oneshot" },
];

export const COMPACT_DEBUG_PANE_OPTIONS: readonly SegmentedControlOption<"chat" | "inspector">[] = [
  { label: "Chat", value: "chat" },
  { label: "Inspector", value: "inspector" },
];

export const VIEWER_ROLE_OPTIONS: readonly SelectOption<"member" | "guest" | "agent">[] = [
  { label: "Member · Can edit", value: "member" },
  { label: "Guest · Read-only", value: "guest" },
  { label: "Agent · Bot", value: "agent" },
];

export const ANONYMITY_OPTIONS: readonly SelectOption<AnonymityMode>[] = [
  { label: "Editable (HMAC)", value: "hmac_persistent" },
  { label: "Editable until locked", value: "hmac_until_lock" },
  { label: "Strictly one-way", value: "one_way" },
];

export const MEDIA_DESKTOP = "(min-width: 768px)";
export const MEDIA_WIDE = "(min-width: 1120px)";

export function readInitialStreaming(): boolean {
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY.STREAMING);
    if (saved === "0" || saved === "false") return false;
    if (saved === "1" || saved === "true") return true;
  } catch {
    // Ignore storage restrictions.
  }
  return true;
}

export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const change = () => setMatches(media.matches);
    media.addEventListener("change", change);
    change();
    return () => media.removeEventListener("change", change);
  }, [query]);
  return matches;
}

export function conciseModelLabel(label: string, model: string | null): string {
  if (!model) return label;
  const suffix = ` (${model})`;
  return label.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
}

export function statusMeta(
  conn: ConnectionInfo | null,
  activeModelLabel?: string | null,
): { dot: AttentionDotType; text: string } {
  if (!conn || !conn.authenticated) return { dot: "neutral", text: "signed out" };
  if (conn.link === "live") {
    const label =
      activeModelLabel ??
      (conn.provider === PROVIDER_ID.SCRIPTED ? "scripted (mock)" : (conn.model ?? conn.provider ?? "live"));
    return { dot: "success", text: label };
  }
  if (conn.link === "connecting") return { dot: "warning", text: "connecting…" };
  return { dot: "error", text: "server unreachable" };
}

export function renderModelOptionLabel(opt: ModelSelectOption): ReactNode {
  return (
    <span className="chat-model-opt">
      <ModelBrandIcon provider={opt.provider} model={opt.model} size={14} />
      <span className="chat-model-opt-text">{opt.label}</span>
    </span>
  );
}
