import {
  MAX_REPORTED_MATCH_LINES,
  SCHEMA_ALL_STATE_KEYS,
  SCHEMA_KEY_ALIASES,
  SCHEMA_READ_ALIASES,
  SCHEMA_READ_RULES,
  SCHEMA_STATE_KINDS,
  SCHEMA_VALUE_SPEC_KEYS,
  SCHEMA_WAKE_KEYS,
  SCHEMA_WRITE_ALIASES,
  SCHEMA_WRITE_RULES,
  firstLineOf,
  singleLine,
  suggestClosest,
} from "./diagnosticTables.js";
import type { DiagnosticLocation, RawDiagEntry } from "./diagnosticTables.js";

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function camelToKebab(prop: string): string {
  return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function isCommentOnlyLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

function findMatchingLines(lines: readonly string[], re: RegExp, skipRe?: RegExp): number[] {
  const primary: number[] = [];
  const fallback: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length === 0 || isCommentOnlyLine(line)) continue;
    if (!re.test(line)) continue;
    if (skipRe && skipRe.test(line)) {
      if (fallback.length <= MAX_REPORTED_MATCH_LINES) fallback.push(i + 1);
      continue;
    }
    primary.push(i + 1);
    if (primary.length > MAX_REPORTED_MATCH_LINES) return primary;
  }
  return primary.length > 0 ? primary : fallback;
}

export function locateDiagnosticLines(lines: readonly string[], entry: RawDiagEntry): number[] {
  if (lines.length === 0) return [];
  const msg = firstLineOf(entry.message);

  switch (entry.code) {
    case "UNSUPPORTED_COMPONENT": {
      const tag = /<([A-Za-z][A-Za-z0-9]*)>/.exec(msg)?.[1];
      if (!tag) return [];
      return findMatchingLines(lines, new RegExp(`<${escapeRegExp(tag)}(?=[\\s/>])`));
    }

    case "TAG_BLOCKED": {
      const inputType = /<input\s+type="([^"]+)"/i.exec(msg)?.[1];
      if (inputType) {
        const hits = findMatchingLines(
          lines,
          new RegExp(`type\\s*=\\s*(?:["']${escapeRegExp(inputType)}["']|\\{\\s*["']${escapeRegExp(inputType)}["']\\s*\\})`, "i"),
        );
        if (hits.length > 0) return hits;
        return findMatchingLines(lines, /<input(?=[\s/>])/i);
      }
      const tag = /<([A-Za-z][A-Za-z0-9]*)>/.exec(msg)?.[1];
      if (!tag) return [];
      return findMatchingLines(
        lines,
        new RegExp(`(?:<${escapeRegExp(tag)}(?=[\\s/>])|createElement\\(\\s*["']${escapeRegExp(tag)}["'])`),
      );
    }

    case "PROP_DROPPED": {
      const sanitizeMatch = /"([^"]+)"\s+on\s+<([A-Za-z][A-Za-z0-9]*)>/.exec(msg);
      const fnPropMatch = /<([A-Za-z][A-Za-z0-9]*)>:\s*function prop "([^"]+)"/.exec(msg);
      const prop = sanitizeMatch ? sanitizeMatch[1] : fnPropMatch ? fnPropMatch[2] : undefined;
      const tag = sanitizeMatch ? sanitizeMatch[2] : fnPropMatch ? fnPropMatch[1] : undefined;
      if (prop) {
        const escProp = escapeRegExp(prop);
        const propRe = new RegExp(`\\b${escProp}\\s*(?:=|:)`);
        const tagPropRe = new RegExp(`(?:\\b${escProp}\\s*(?:=|:)|(?:^|\\s)${escProp}(?=[\\s/>]|$))`);
        if (tag) {
          const tagRe = new RegExp(`<${escapeRegExp(tag)}(?=[\\s/>])`);
          const tagMatches: number[] = [];
          const seen = new Set<number>();
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]!;
            if (line.length === 0 || isCommentOnlyLine(line)) continue;
            if (!tagRe.test(line)) continue;
            for (let j = i; j < Math.min(lines.length, i + 32); j++) {
              const candLine = lines[j]!;
              if (j > i && /<\/?[A-Za-z]/.test(candLine)) break;
              if (tagPropRe.test(candLine) && !seen.has(j + 1)) {
                seen.add(j + 1);
                tagMatches.push(j + 1);
                if (tagMatches.length > MAX_REPORTED_MATCH_LINES) return tagMatches;
              }
              if (j > i && /\/?>\s*$/.test(candLine.trim())) break;
            }
          }
          if (tagMatches.length > 0) return tagMatches;
        }
        return findMatchingLines(lines, propRe);
      }
      if (/duplicate element id/i.test(msg)) {
        const idVal = /"([^"]+)"/.exec(msg)?.[1];
        if (idVal) {
          return findMatchingLines(lines, new RegExp(`\\bid\\s*=\\s*["']${escapeRegExp(idVal)}["']`));
        }
      }
      return [];
    }

    case "STYLE_DROPPED": {
      const prop = /in\s+"([^"]+)"/.exec(msg)?.[1];
      if (!prop) return [];
      if (prop === "<style>") return findMatchingLines(lines, /<style(?=[\s>])/);
      const kebab = camelToKebab(prop);
      return findMatchingLines(
        lines,
        new RegExp(`\\b(?:${escapeRegExp(prop)}|${escapeRegExp(kebab)})\\s*:`),
      );
    }

    case "RESOURCE_BLOCKED": {
      if (/host\.openLink/i.test(msg)) return findMatchingLines(lines, /\bhost\.openLink\s*\(/);
      const tag = /on\s+<([A-Za-z][A-Za-z0-9]*)/.exec(msg)?.[1];
      if (tag) return findMatchingLines(lines, new RegExp(`<${escapeRegExp(tag)}(?=[\\s/>])`));
      return [];
    }

    case "ORIGIN_DENIED": {
      const skipEvent = /\bon[A-Z][A-Za-z0-9]*\s*=/;
      if (/host\.chat\.draft/i.test(msg)) {
        return findMatchingLines(lines, /\bhost\.chat\.draft\s*\(/, skipEvent);
      }
      if (/host\.openLink/i.test(msg)) {
        return findMatchingLines(lines, /\bhost\.openLink\s*\(/, skipEvent);
      }
      const opMatch = /useShared\.([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)/.exec(msg);
      if (opMatch) {
        return findMatchingLines(lines, new RegExp(`\\.${escapeRegExp(opMatch[2]!)}\\s*\\(`), skipEvent);
      }
      return [];
    }

    case "RUNTIME_ERROR": {
      const unknownState = /Unknown shared state "([^"]+)"/.exec(msg)?.[1];
      if (unknownState) {
        return findMatchingLines(lines, new RegExp(`\\buseShared\\(\\s*["']${escapeRegExp(unknownState)}["']\\s*\\)`));
      }
      if (/\buseSharedState\b/.test(msg)) return findMatchingLines(lines, /\buseSharedState\b/);
      if (/host\.chat\.send|chat\.send/i.test(msg)) return findMatchingLines(lines, /\bhost\.chat\.send\b/);
      return [];
    }

    case "DUPLICATE_KEY": {
      const key = /key\s+"([^"]+)"/i.exec(msg)?.[1];
      if (key) {
        return findMatchingLines(lines, new RegExp(`\\bkey\\s*=\\s*(?:["']${escapeRegExp(key)}["']|\\{\\s*["']${escapeRegExp(key)}["']\\s*\\})`));
      }
      return [];
    }

    default:
      return [];
  }
}

export function formatSourceExcerpt(lines: readonly string[], loc: DiagnosticLocation): string {
  if (loc.kind !== "exact") return "";
  const { line } = loc;
  if (line < 1 || line > lines.length) return "";
  const raw = singleLine(lines[line - 1] ?? "");
  if (!raw) return "";
  const clipped = raw.length > 100 ? `${raw.slice(0, 99)}…` : raw;
  return `\n  ${line} | ${clipped}`;
}

export function formatSharedSchemaFix(msg: string): string {
  const unknownKey = /^([^:]+):\s*Unknown schema property "([^"]+)"/.exec(msg);
  if (unknownKey) {
    const fullPath = unknownKey[1]!.trim();
    const key = unknownKey[2]!;
    const parentPath = fullPath.endsWith(`.${key}`)
      ? fullPath.slice(0, -(key.length + 1))
      : fullPath;
    const isWake = fullPath.startsWith("wake");
    const isWriteObj = parentPath.endsWith(".write");
    const isValueSpec = /\.value(?:\.[^.]+)?$/.test(parentPath) || /\.item\.[^.]+$/.test(parentPath);

    let validKeys: readonly string[];
    let keysLabel: string;
    let alias: string | undefined;
    if (isWake) {
      validKeys = SCHEMA_WAKE_KEYS;
      keysLabel = "valid wake keys";
    } else if (isWriteObj) {
      validKeys = ["users"];
      keysLabel = "valid write object key";
    } else if (isValueSpec) {
      validKeys = SCHEMA_VALUE_SPEC_KEYS;
      keysLabel = "valid value spec keys";
    } else {
      validKeys = SCHEMA_ALL_STATE_KEYS;
      keysLabel = "valid state keys";
      alias = SCHEMA_KEY_ALIASES[key.toLowerCase()];
    }

    if (key === "initial" && !isWake && !isWriteObj && !isValueSpec) {
      return 'remove `initial` (only `stage` states take `initial`; lists/sets/perUser start empty — keep default options or seed rows in component code).';
    }
    const cand = (alias && alias !== key ? alias : undefined) ?? suggestClosest(key, validKeys);
    if (cand) {
      return `rename \`${key}\` to \`${cand}\`.`;
    }
    return `remove \`${key}\`; ${keysLabel}: ${validKeys.join(", ")}.`;
  }

  if (/export const sprout\b/i.test(msg)) {
    return "replace `export const sprout = {...}` with separate top-level `export const shared = {...}`, `wake`, and `fallbackTemplate` declarations.";
  }

  if (/^shared:\s*Shared schema must be a plain object/i.test(msg)) {
    return "declare `export const shared = { ... }` as a plain object (never an array), or omit `export const shared` entirely for local `useState` UIs.";
  }

  if (/Scalar value spec must be/i.test(msg)) {
    return 'set `value` to a valid scalar spec such as `"string"`, `"string<=120"`, `"number"`, `"boolean"`, or `{ enum: ["Option A", "Option B"] }`.';
  }

  if (/List item spec must be a plain object/i.test(msg)) {
    return 'set `item` to a plain object mapping field names to scalar specs, e.g. `item: { text: "string<=120", done: "boolean" }` (lists do not accept `initial`).';
  }

  if (/Stage state must define at least 2 stages|stages/i.test(msg) && /stage/i.test(msg)) {
    return 'set `stages` to an array of 2+ stage names (e.g. `["open", "closed"]`), `initial` to one of them, and `advance` to `{ "open->closed": "author" }`.';
  }

  if (/advance.*must be|transition/i.test(msg) && !/Invalid stage transition/.test(msg)) {
    return 'set `advance` to a transition map such as `{ "open->closed": "author" }` (allowed rules: `"author"`, `"channelMembers"`, `"agent"`).';
  }

  const unknownKind = /Unknown shared state kind "([^"]+)"/.exec(msg);
  if (unknownKind) {
    const cand = suggestClosest(unknownKind[1]!, SCHEMA_STATE_KINDS);
    if (cand) {
      return `change \`kind\` to \`"${cand}"\`.`;
    }
    return `set \`kind\` to one of: ${SCHEMA_STATE_KINDS.map((k) => `"${k}"`).join(", ")}.`;
  }

  const badWrite = /Invalid write rule "([^"]+)"/.exec(msg);
  if (badWrite) {
    const rawWrite = badWrite[1]!;
    const cand =
      SCHEMA_WRITE_ALIASES[rawWrite.toLowerCase()] ??
      suggestClosest(rawWrite, SCHEMA_WRITE_RULES);
    if (cand) {
      return `change \`write\` to \`"${cand}"\`.`;
    }
    return 'set `write` to "author", "channelMembers", "agent", or `{ users: [...] }`.';
  }
  if (/Write rule must be/.test(msg)) {
    return 'set `write` to "author", "channelMembers", "agent", or `{ users: [...] }`.';
  }
  const badRead = /Invalid read rule "([^"]+)"/.exec(msg);
  if (badRead || /Read rule must be/.test(msg)) {
    const cand = badRead
      ? (SCHEMA_READ_ALIASES[badRead[1]!.toLowerCase()] ?? suggestClosest(badRead[1]!, SCHEMA_READ_RULES))
      : null;
    if (cand) {
      return `change \`read\` to \`"${cand}"\`.`;
    }
    return `set \`read\` to one of: ${SCHEMA_READ_RULES.map((r) => `"${r}"`).join(", ")}.`;
  }
  if (/Wake rule `on` must be/.test(msg)) {
    return 'use `{ on: "advance", state: "<stage>", to: "<target>" }` or `{ on: "op", state: "<name>", op: "<op>" }`.';
  }
  if (/Invalid stage transition|Lock stage|Lock target/.test(msg)) {
    return "ensure stage names exist in `stages` and lock targets match declared non-stage keys in `shared`.";
  }
  if (/`conflictMode` must be/.test(msg)) {
    return 'set `conflictMode` to "ifSeq" or "lww".';
  }
  if (/`aggregate` must be/.test(msg)) {
    return 'set `aggregate` to "count" or "none".';
  }
  if (/`entries` must be/.test(msg)) {
    return 'set `entries` to "none", "recent", or "all".';
  }
  if (/`itemWrite` must be/.test(msg)) {
    return 'set `itemWrite` to "ownerOrAuthor" or "writers".';
  }
  if (/pure JSON-style literal|Computed property|Spread |shorthand properties|static literal/i.test(msg)) {
    return "replace variables, spreads, and expressions in `export const shared` / `wake` with plain JSON literals at the top of the file.";
  }
  return "declare `export const shared` / `wake` / `fallbackTemplate` as valid plain JSON literals at the very top of the file.";
}
