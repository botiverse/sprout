/**
 * [DO NOT MERGE] Experiment: Second-Host Kaze Browser Recommendation GenUI Pilot.
 *
 * Proves Sprout V2 works cleanly in a non-Raft host with ZERO `@sprout/catalog-raft-ui`
 * dependency:
 * - Thin-passthrough registration of Kaze's own minimal UI primitives (`kaze-ui@1`).
 * - Reverse `HostManifest` declaring Kaze's exact 5 offer actions (`take`, `schedule`,
 *   `edit`, `dismiss`, `undo`) and Kaze's product axioms ("evidence, not a pitch; one-tap
 *   direct action; permanent × with Toast Undo").
 * - Dynamic GenUI cards across all 5 Kaze `Place`s (`reply` / `address` / `welcome` /
 *   `skills` / `scheduled`) upgrading static `Offer` with inline schedule tuning and
 *   pre-run `draft.inputs[]` forms.
 */
import type { ReactNode } from "react";
import { useCallback, useMemo, useState } from "react";
import type { HostManifest } from "@sprout/core";
import { buildHostContract } from "@sprout/core/ax";
import { SproutView } from "@sprout/react";
import { createComponentRegistry, formatRegistrySignatures } from "@sprout/react/registry";
import type { SproutComponentRegistry } from "@sprout/react/registry";
import type { KazeOfferActionLog, KazePlace, KazeSkillSuggestion } from "./kazeTypes.js";

export const KAZE_CATALOG_VERSION = "kaze-ui@1" as const;

// ---- Minimal Kaze native UI primitives (zero Raft UI dependency!) ----

function KazeOfferSection({ children }: { readonly children?: ReactNode }) {
  return (
    <section
      data-kaze-offer=""
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        padding: "12px",
        borderRadius: "12px",
        backgroundColor: "var(--sprout-bg-raised)",
        border: "1px solid var(--sprout-border)",
      }}
    >
      {children}
    </section>
  );
}

function KazeEvidenceHeader({
  why,
  onDismiss,
  dismissLabel = "Not this",
}: {
  readonly why?: string;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
}) {
  return (
    <div style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
      <p style={{ margin: 0, flex: 1, fontSize: "13px", color: "var(--sprout-fg)" }}>
        <span aria-hidden="true" style={{ marginRight: "6px", color: "var(--sprout-accent)" }}>
          ✦
        </span>
        {why ?? ""}
      </p>
      <button
        type="button"
        aria-label={dismissLabel}
        data-kaze-dismiss=""
        onClick={onDismiss}
        style={{
          border: "none",
          background: "transparent",
          color: "var(--sprout-fg-muted)",
          cursor: "pointer",
          padding: "2px 6px",
          fontSize: "14px",
        }}
      >
        ×
      </button>
    </div>
  );
}

function KazeSkillCard({
  name,
  description,
  site,
}: {
  readonly name?: string;
  readonly description?: string;
  readonly site?: string;
}) {
  return (
    <div
      data-kaze-skill-card=""
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "2px",
        padding: "8px 10px",
        borderRadius: "10px",
        backgroundColor: "var(--sprout-bg)",
        border: "1px solid var(--sprout-border)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
        <strong style={{ fontSize: "13.5px", color: "var(--sprout-fg)" }}>{name}</strong>
        {site ? (
          <span style={{ fontSize: "11px", color: "var(--sprout-fg-muted)" }}>{site}</span>
        ) : null}
      </div>
      {description ? (
        <span style={{ fontSize: "12px", color: "var(--sprout-fg-muted)" }}>{description}</span>
      ) : null}
    </div>
  );
}

function KazeActionButton({
  variant = "secondary",
  disabled,
  onClick,
  children,
}: {
  readonly variant?: "primary" | "secondary" | "tertiary";
  readonly disabled?: boolean;
  readonly onClick?: () => void;
  readonly children?: ReactNode;
}) {
  const isPrimary = variant === "primary";
  const isTertiary = variant === "tertiary";
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{
        padding: "6px 12px",
        borderRadius: "8px",
        fontSize: "12.5px",
        fontWeight: 600,
        cursor: disabled ? "not-allowed" : "pointer",
        border: isTertiary ? "none" : "1px solid var(--sprout-border)",
        backgroundColor: isPrimary
          ? "var(--sprout-accent)"
          : isTertiary
            ? "transparent"
            : "var(--sprout-bg)",
        color: isPrimary ? "var(--sprout-accent-fg)" : "var(--sprout-fg)",
      }}
    >
      {children}
    </button>
  );
}

export function createKazeThinRegistry(): SproutComponentRegistry {
  return createComponentRegistry({
    version: KAZE_CATALOG_VERSION,
    includeHostSecretInput: false,
    isolateErrorsByDefault: true,
    components: {
      KazeOfferSection: {
        component: KazeOfferSection,
        signature: "KazeOfferSection({ children })",
      },
      KazeEvidenceHeader: {
        component: KazeEvidenceHeader,
        signature: "KazeEvidenceHeader({ why, onDismiss, dismissLabel? })",
      },
      KazeSkillCard: {
        component: KazeSkillCard,
        signature: "KazeSkillCard({ name, description?, site? })",
      },
      KazeActionButton: {
        component: KazeActionButton,
        signature: "KazeActionButton({ variant?, disabled?, onClick?, children })",
      },
    },
  });
}

export const kazeThinRegistry = createKazeThinRegistry();
export const kazeThinSignatures = formatRegistrySignatures(kazeThinRegistry);

export function buildKazeHostManifest(place: KazePlace): HostManifest {
  return {
    hostId: `kaze-browser:${place}`,
    catalogVersion: KAZE_CATALOG_VERSION,
    whenToUse: [
      `Active Kaze recommendation offer in place "${place}" where interactive schedule tuning or skill input prefill improves one-tap adoption.`,
    ],
    whenNotToUse: [
      "Generic web content feeds, ads, or speculative pitches without observed user repetition evidence.",
    ],
    componentNames: Object.keys(kazeThinRegistry.catalog.components),
    catalogPolicy: kazeThinRegistry.catalog.policy,
    actions: {
      "kaze.offer.take": {
        description: "Save (reply/market) or save-and-run (address/welcome/skills) the recommended skill with optional filled inputs.",
        params: { offerId: "string", runNow: "boolean", inputs: "Record<string, string> (optional)" },
        maxPerEvent: 1,
      },
      "kaze.offer.schedule": {
        description: "Save the skill with a recurring schedule (daily or weekdays at HH:MM).",
        params: { offerId: "string", freq: "'daily' | 'weekdays'", hour: "number", minute: "number" },
        maxPerEvent: 1,
      },
      "kaze.offer.edit": {
        description: "Open the skill draft in Kaze's SkillEditor before saving.",
        params: { offerId: "string" },
        maxPerEvent: 1,
      },
      "kaze.offer.dismiss": {
        description: "Permanently dismiss this recommendation (host shows Toast Undo).",
        params: { offerId: "string" },
        maxPerEvent: 1,
      },
    },
    hostNotes: [
      "Kaze principle: state observed objective evidence first ('the evidence, not a pitch').",
      "Every offer MUST include a top-right × calling host.invoke('kaze.offer.dismiss', { offerId }).",
      "Never auto-install skills without an explicit user button press.",
    ].join(" "),
  };
}

export function buildKazeAuthoringContract(place: KazePlace): string {
  return buildHostContract(buildKazeHostManifest(place));
}

/**
 * Generates an interactive Sprout V2 recommendation card for any of Kaze's 5 `Place`s,
 * upgrading Kaze's static `Offer` component with inline schedule tuning and pre-run input controls.
 */
export function buildKazeSproutOfferSource(offer: KazeSkillSuggestion, place: KazePlace): string {
  const site = offer.draft.sites?.[0] ?? "";
  const inputs = offer.draft.inputs ?? [];
  const initHour = offer.schedule?.hour ?? 9;
  const initMin = offer.schedule?.minute ?? 0;
  const initFreq = offer.schedule?.freq ?? "weekdays";
  const hasSchedule = Boolean(offer.schedule);
  const primaryLabel =
    offer.source === "market"
      ? "Add"
      : place === "reply"
        ? "Save as Skill"
        : "Try it";
  const runNow = offer.source !== "market" && place !== "reply";

  return [
    `export const catalogVersion = ${JSON.stringify(KAZE_CATALOG_VERSION)};`,
    "",
    "export default function KazeGenUiOffer() {",
    `  const offerId = ${JSON.stringify(offer.id)};`,
    `  const inputSpecs = ${JSON.stringify(inputs)};`,
    "  const [values, setValues] = useState(() => {",
    "    const init = {};",
    "    for (const spec of inputSpecs) init[spec.name] = spec.defaultValue || '';",
    "    return init;",
    "  });",
    `  const [freq, setFreq] = useState(${JSON.stringify(initFreq)});`,
    `  const [hour, setHour] = useState(${initHour});`,
    `  const [minute] = useState(${initMin});`,
    "  const [status, setStatus] = useState('idle');",
    "  const pad = (n) => (n < 10 ? '0' + n : String(n));",
    "  const timeStr = pad(hour) + ':' + pad(minute);",
    "  const whenLabel = (freq === 'weekdays' ? 'Weekdays ' : 'Daily ') + timeStr;",
    "  useSemanticValue('offer', { offerId, place: " + JSON.stringify(place) + ", status, schedule: " + JSON.stringify(hasSchedule) + " ? whenLabel : null });",
    "  return (",
    "    <KazeOfferSection>",
    "      <KazeEvidenceHeader",
    `        why={${JSON.stringify(offer.why)}}`,
    "        onDismiss={() => {",
    "          setStatus('dismissed');",
    "          host.invoke('kaze.offer.dismiss', { offerId });",
    "        }}",
    "      />",
    "      <KazeSkillCard",
    `        name={${JSON.stringify(offer.draft.name)}}`,
    `        description={${JSON.stringify(offer.draft.description ?? "")}}`,
    `        site={${JSON.stringify(site)}}`,
    "      />",
    "      {inputSpecs.length > 0 && (",
    '        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>',
    "          {inputSpecs.map((spec) => (",
    '            <label key={spec.name} style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "12px" }}>',
    "              <span>{spec.label}</span>",
    "              <input",
    '                type="text"',
    "                value={values[spec.name] || ''}",
    "                placeholder={spec.placeholder || ''}",
    "                onChange={(e) => setValues({ ...values, [spec.name]: e.target.value })}",
    '                style={{ padding: "5px 8px", borderRadius: "6px", border: "1px solid var(--sprout-border)", background: "var(--sprout-bg)", color: "var(--sprout-fg)" }}',
    "              />",
    "            </label>",
    "          ))}",
    "        </div>",
    "      )}",
    hasSchedule
      ? [
          '      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px" }}>',
          '        <select aria-label="Schedule frequency" value={freq} onChange={(e) => setFreq(e.target.value)} style={{ padding: "4px 6px", borderRadius: "6px", border: "1px solid var(--sprout-border)" }}>',
          '          <option value="weekdays">Weekdays</option>',
          '          <option value="daily">Daily</option>',
          "        </select>",
          '        <select aria-label="Schedule hour" value={String(hour)} onChange={(e) => setHour(Number(e.target.value))} style={{ padding: "4px 6px", borderRadius: "6px", border: "1px solid var(--sprout-border)" }}>',
          "          {[8, 9, 10, 14, 18, 21].map((h) => (",
          "            <option key={h} value={String(h)}>{pad(h) + ':00'}</option>",
          "          ))}",
          "        </select>",
          "      </div>",
        ].join("\n")
      : "",
    '      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>',
    hasSchedule && (place === "reply" || place === "scheduled")
      ? [
          "        <KazeActionButton",
          '          variant="primary"',
          "          onClick={() => {",
          "            setStatus('scheduled');",
          "            host.invoke('kaze.offer.schedule', { offerId, freq, hour, minute });",
          "          }}",
          "        >",
          "          {'Auto-run ' + whenLabel}",
          "        </KazeActionButton>",
        ].join("\n")
      : "",
    "        <KazeActionButton",
    `          variant={${JSON.stringify(hasSchedule && (place === "reply" || place === "scheduled") ? "secondary" : "primary")}}`,
    "          onClick={() => {",
    "            setStatus('accepted');",
    `            host.invoke('kaze.offer.take', { offerId, runNow: ${runNow}, inputs: values });`,
    "          }}",
    "        >",
    `          {${JSON.stringify(primaryLabel)}}`,
    "        </KazeActionButton>",
    place === "skills"
      ? [
          "        <KazeActionButton",
          '          variant="tertiary"',
          "          onClick={() => host.invoke('kaze.offer.edit', { offerId })}",
          "        >",
          "          Edit",
          "        </KazeActionButton>",
        ].join("\n")
      : "",
    "      </div>",
    "    </KazeOfferSection>",
    "  );",
    "}",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface KazeSproutOfferCardProps {
  readonly offer: KazeSkillSuggestion;
  readonly place: KazePlace;
  readonly theme?: "light" | "dark";
  readonly onHostAction?: (entry: KazeOfferActionLog) => void;
}

export function KazeSproutOfferCard({
  offer,
  place,
  theme = "light",
  onHostAction,
}: KazeSproutOfferCardProps) {
  const manifest = useMemo(() => buildKazeHostManifest(place), [place]);
  const source = useMemo(() => buildKazeSproutOfferSource(offer, place), [offer, place]);
  const [dismissedToast, setDismissedToast] = useState(false);

  const handleHostAction = useCallback(
    (action: string, params: unknown) => {
      const rec = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
      if (action === "kaze.offer.dismiss") {
        setDismissedToast(true);
      }
      onHostAction?.({ action, offerId: offer.id, params: rec });
    },
    [offer.id, onHostAction],
  );

  if (dismissedToast) {
    return (
      <div data-kaze-undo-toast="" role="status" style={{ display: "flex", gap: "8px", alignItems: "center" }}>
        <span>Recommendation hidden permanently.</span>
        <button
          type="button"
          onClick={() => {
            setDismissedToast(false);
            onHostAction?.({ action: "kaze.offer.undo", offerId: offer.id, params: { offerId: offer.id } });
          }}
        >
          Undo
        </button>
      </div>
    );
  }

  return (
    <SproutView
      messageId={`kaze_${place}_${offer.id}`}
      source={source}
      actor={{ actorId: "kaze_local_user", isAuthor: false, isChannelMember: true, isAgent: false }}
      catalog={kazeThinRegistry.catalog}
      manifest={manifest}
      hydrateMode="eager"
      theme={theme}
      onHostAction={handleHostAction}
    />
  );
}
