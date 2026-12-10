/**
 * Pure, idempotent client-side reducer for `SproutStreamPart[]` + `SproutStreamEvent`.
 *
 * Overlap-safe (`offset` trimming on `part.delta`), atomic replacement on `part.replace`,
 * and lossless helpers for reading reasoning/content from typed parts.
 */
import { SPROUT_STREAM_EVENT_TYPE, SPROUT_STREAM_PART_KIND } from "./types.js";
import type { SproutStreamEvent, SproutStreamPart } from "./types.js";

/** Apply one typed `SproutStreamEvent` to an existing parts list without duplicating overlap. */
export function applyStreamEventToParts(
  prev: readonly SproutStreamPart[],
  event: SproutStreamEvent,
): SproutStreamPart[] {
  if (event.type === SPROUT_STREAM_EVENT_TYPE.PART_START) {
    if (prev.some((p) => p.partId === event.partId)) return prev as SproutStreamPart[];
    if (event.kind === SPROUT_STREAM_PART_KIND.SPROUT) {
      return [
        ...prev,
        {
          kind: SPROUT_STREAM_PART_KIND.SPROUT,
          partId: event.partId,
          surfaceId: event.surfaceId ?? event.partId,
          segmentIndex: event.segmentIndex ?? prev.filter((p) => p.kind !== SPROUT_STREAM_PART_KIND.REASONING).length,
          content: "",
          closed: false,
        },
      ];
    }
    return [
      ...prev,
      {
        kind: event.kind,
        partId: event.partId,
        content: "",
        closed: false,
      },
    ];
  }

  if (event.type === SPROUT_STREAM_EVENT_TYPE.PART_DELTA) {
    if (!event.delta) return prev as SproutStreamPart[];
    const idx = prev.findIndex((p) => p.partId === event.partId);
    if (idx === -1) {
      // Synthesize part on out-of-band reconnect if `part.start` was already merged into snapshot.
      const created: SproutStreamPart =
        event.kind === SPROUT_STREAM_PART_KIND.SPROUT
          ? {
              kind: SPROUT_STREAM_PART_KIND.SPROUT,
              partId: event.partId,
              surfaceId: event.partId,
              segmentIndex: prev.filter((p) => p.kind !== SPROUT_STREAM_PART_KIND.REASONING).length,
              content: event.delta,
              closed: false,
            }
          : {
              kind: event.kind,
              partId: event.partId,
              content: event.delta,
              closed: false,
            };
      return [...prev, created];
    }
    const held = prev[idx]!;
    if (event.offset > held.content.length) return prev as SproutStreamPart[];
    const overlap = held.content.length - event.offset;
    const addition = overlap > 0 ? event.delta.slice(overlap) : event.delta;
    if (!addition) return prev as SproutStreamPart[];
    const next = [...prev];
    next[idx] = { ...held, content: held.content + addition };
    return next;
  }

  if (event.type === SPROUT_STREAM_EVENT_TYPE.PART_REPLACE) {
    const idx = prev.findIndex((p) => p.partId === event.partId);
    const replacement: SproutStreamPart =
      event.kind === SPROUT_STREAM_PART_KIND.SPROUT
        ? {
            kind: SPROUT_STREAM_PART_KIND.SPROUT,
            partId: event.partId,
            surfaceId:
              event.surfaceId ??
              (idx !== -1 && prev[idx]!.kind === SPROUT_STREAM_PART_KIND.SPROUT
                ? prev[idx]!.surfaceId
                : event.partId),
            segmentIndex:
              event.segmentIndex ??
              (idx !== -1 && prev[idx]!.kind === SPROUT_STREAM_PART_KIND.SPROUT
                ? prev[idx]!.segmentIndex
                : prev.filter((p) => p.kind !== SPROUT_STREAM_PART_KIND.REASONING).length),
            content: event.content,
            closed: event.closed,
          }
        : {
            kind: event.kind,
            partId: event.partId,
            content: event.content,
            closed: event.closed,
          };
    if (idx === -1) return [...prev, replacement];
    const held = prev[idx]!;
    if (held.content === replacement.content && held.closed === replacement.closed) {
      return prev as SproutStreamPart[];
    }
    const next = [...prev];
    next[idx] = replacement;
    return next;
  }

  if (event.type === SPROUT_STREAM_EVENT_TYPE.PART_END) {
    const idx = prev.findIndex((p) => p.partId === event.partId);
    if (idx === -1) return prev as SproutStreamPart[];
    const held = prev[idx]!;
    if (held.closed === event.closed) return prev as SproutStreamPart[];
    const next = [...prev];
    next[idx] = { ...held, closed: event.closed };
    return next;
  }

  if (event.type === SPROUT_STREAM_EVENT_TYPE.TURN_DONE && Array.isArray(event.parts)) {
    return [...event.parts];
  }

  return prev as SproutStreamPart[];
}

/** Join all `reasoning` parts into a single reasoning string (or undefined if empty). */
export function collectReasoningFromParts(parts: readonly SproutStreamPart[]): string | undefined {
  let out = "";
  for (const part of parts) {
    if (part.kind === SPROUT_STREAM_PART_KIND.REASONING) {
      out += part.content;
    }
  }
  return out.length > 0 ? out : undefined;
}

function chooseSafeFence(source: string): string {
  let longest = 2;
  for (const m of source.matchAll(/`+/g)) {
    if (m[0].length > longest) longest = m[0].length;
  }
  return "`".repeat(longest + 1);
}

/** Reconstruct canonical Markdown + ` ```sprout ` source from typed `text` & `sprout` parts. */
export function reconstructContentFromParts(parts: readonly SproutStreamPart[]): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.kind === SPROUT_STREAM_PART_KIND.TEXT) {
      chunks.push(part.content);
    } else if (part.kind === SPROUT_STREAM_PART_KIND.SPROUT) {
      const fence = chooseSafeFence(part.content);
      chunks.push(part.closed ? `${fence}sprout\n${part.content}\n${fence}` : `${fence}sprout\n${part.content}`);
    }
  }
  return chunks.join("\n");
}
