import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { AttentionDotType, SegmentedControlOption, SelectOption } from "@pika-lab/react";
import type { AnonymityMode } from "@sprout/protocol";
import { DESIGN_SYSTEM_ID, PROVIDER_ID, STORAGE_KEY, UI_MODE } from "../../shared/constants";
import type { DesignSystemId } from "../hostRegistries";
import type { PlaygroundUiMode } from "../usePikaAppearance";
import { ModelBrandIcon } from "./icons";
import type { ConnectionInfo } from "./usePlaygroundClient";

export interface ModelSelectOption extends SelectOption<string> {
  readonly provider: string;
  readonly model: string | null;
}

export const DS_SHORT: Record<DesignSystemId, string> = {
  [DESIGN_SYSTEM_ID.PIKA]: "Pika",
  [DESIGN_SYSTEM_ID.RAFT_UI]: "Raft",
  [DESIGN_SYSTEM_ID.OPEN]: "HTML",
};

export const DS_SEGMENT_OPTIONS: readonly SegmentedControlOption<DesignSystemId>[] = [
  { label: "Pika", value: DESIGN_SYSTEM_ID.PIKA },
  { label: "Raft", value: DESIGN_SYSTEM_ID.RAFT_UI },
  { label: "HTML", value: DESIGN_SYSTEM_ID.OPEN },
];

export const UI_MODE_OPTIONS: readonly SegmentedControlOption<PlaygroundUiMode>[] = [
  { label: "Normal", value: UI_MODE.NORMAL },
  { label: "Debug", value: UI_MODE.DEBUG },
];

export const COMPACT_DEBUG_PANE_OPTIONS: readonly SegmentedControlOption<"chat" | "inspector">[] = [
  { label: "Chat", value: "chat" },
  { label: "Inspector", value: "inspector" },
];

export const VIEWER_ROLE_OPTIONS: readonly SelectOption<"member" | "guest" | "agent">[] = [
  { label: "Viewer 2: Member", value: "member" },
  { label: "Viewer 2: Guest (RO)", value: "guest" },
  { label: "Viewer 2: Agent", value: "agent" },
];

export const ANONYMITY_OPTIONS: readonly SelectOption<AnonymityMode>[] = [
  { label: "Tier A: HMAC", value: "hmac_persistent" },
  { label: "Tier B: Until Lock", value: "hmac_until_lock" },
  { label: "Tier C: One-Way", value: "one_way" },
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
