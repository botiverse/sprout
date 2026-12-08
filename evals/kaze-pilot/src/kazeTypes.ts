/**
 * Exact Kaze Browser v0.45.0 (`jackwener/kaze-inner`, `8943fae1`) recommendation
 * contract mirrored from `src/shared/recommend.ts` & `src/shared/skill-suggestions.ts`.
 */
export type KazePlace = "reply" | "address" | "welcome" | "skills" | "scheduled";
export type KazeRepeatFreq = "daily" | "weekdays";

export interface KazeSkillInput {
  readonly name: string;
  readonly label: string;
  readonly defaultValue?: string;
  readonly placeholder?: string;
}

export interface KazeSkillDraft {
  readonly kind?: "task" | "site";
  readonly name: string;
  readonly description?: string;
  readonly instructions: string;
  readonly inputs?: readonly KazeSkillInput[];
  readonly sites?: readonly string[];
  readonly startUrl?: string;
}

export interface KazeSkillSuggestion {
  readonly id: string;
  readonly draft: KazeSkillDraft;
  /** Objective evidence observed ("You've asked me to summarise Bilibili videos 4 times this month"). */
  readonly why: string;
  readonly source: "chats" | "browsing" | "both" | "market";
  readonly times?: number;
  readonly basis?: string;
  readonly anchor?: { readonly chatPath: string; readonly replyId: string };
  readonly schedule?: { readonly hour: number; readonly minute: number; readonly freq: KazeRepeatFreq };
  readonly createdAt: number;
  readonly state: "new" | "seen" | "accepted" | "dismissed";
}

export interface KazeOfferActionLog {
  readonly action: string;
  readonly offerId: string;
  readonly params: Record<string, unknown>;
}
