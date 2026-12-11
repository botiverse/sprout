import type { SegmentedControlOption, SelectOption } from "@pika-lab/react";
import type { ActorIdentity, AnonymityMode, SharedSnapshot } from "@sprout-build/protocol";
import { DESIGN_SYSTEM_ID } from "../../shared/constants";
import type { DesignSystemId } from "../hostRegistries";
import { DEMO_SAMPLES } from "../samples";

export interface InspectedChatCard {
  readonly key: string;
  readonly surfaceId: string;
  readonly label: string;
  readonly designSystem: DesignSystemId;
  readonly source: string;
  readonly streaming?: boolean;
  readonly modelLabel?: string | null;
  readonly snapshot?: SharedSnapshot;
}

export type ActorPresetId = "author" | "member" | "guest" | "agent";
export type InspectorTabId = "source" | "compiled" | "vnode" | "budgets" | "ax" | "chaos";
export type ChaosFaultMode =
  | "none"
  | "transport"
  | "conflict"
  | "stage_locked"
  | "not_writer"
  | "rate_limited";

export const DS_SEGMENT_OPTIONS: readonly SegmentedControlOption<DesignSystemId>[] = [
  { label: "Pika", value: DESIGN_SYSTEM_ID.PIKA },
  { label: "Raft", value: DESIGN_SYSTEM_ID.RAFT_UI },
  { label: "HTML", value: DESIGN_SYSTEM_ID.OPEN },
];

export const VIEWPORT_OPTIONS: readonly SegmentedControlOption<string>[] = [
  { label: "100%", value: "100%" },
  { label: "720", value: "720px" },
  { label: "480", value: "480px" },
  { label: "390", value: "390px" },
];

export const ACTOR_PRESETS: Readonly<Record<ActorPresetId, { label: string; actor: ActorIdentity }>> = {
  author: {
    label: "You",
    actor: { actorId: "u_you", isAuthor: true, isChannelMember: true, isAgent: false },
  },
  member: {
    label: "Teammate",
    actor: { actorId: "u_mate", isAuthor: false, isChannelMember: true, isAgent: false },
  },
  guest: {
    label: "Guest",
    actor: { actorId: "u_guest", isAuthor: false, isChannelMember: false, isAgent: false },
  },
  agent: {
    label: "Agent",
    actor: { actorId: "u_agent", isAuthor: false, isChannelMember: true, isAgent: true },
  },
};

export const ACTOR_SELECT_OPTIONS: readonly SelectOption<ActorPresetId>[] = [
  { label: "Creator (you)", value: "author" },
  { label: "Member (can edit)", value: "member" },
  { label: "Guest (read-only)", value: "guest" },
  { label: "Agent", value: "agent" },
];

export const ANONYMITY_SELECT_OPTIONS: readonly SelectOption<AnonymityMode>[] = [
  { label: "Editable (HMAC)", value: "hmac_persistent" },
  { label: "Editable until locked", value: "hmac_until_lock" },
  { label: "Strictly one-way", value: "one_way" },
];

export const LATENCY_OPTIONS: readonly SelectOption<number>[] = [
  { label: "0 ms (instant)", value: 0 },
  { label: "400 ms (fast)", value: 400 },
  { label: "1.5 s (shows saving bar)", value: 1500 },
  { label: "3.0 s (slow network)", value: 3000 },
];

export const CHAOS_FAULTS: readonly { id: ChaosFaultMode; label: string }[] = [
  { id: "none", label: "None" },
  { id: "transport", label: "Network error" },
  { id: "conflict", label: "Version conflict" },
  { id: "stage_locked", label: "Stage locked" },
  { id: "not_writer", label: "Permission denied" },
  { id: "rate_limited", label: "Rate limited" },
];

export const DEFAULT_SAMPLE = DEMO_SAMPLES.find((s) => s.id === "pika-poll") ?? DEMO_SAMPLES[0]!;

export function measureBudgetPct(used: number, max: number): number {
  if (max <= 0) return 0;
  return Math.min(100, Math.round((used / max) * 100));
}
