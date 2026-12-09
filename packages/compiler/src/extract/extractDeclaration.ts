import {
  countCodePoints,
  hasForbiddenUnicode,
  hasLoneSurrogate,
  utf8ByteLength,
  validateSharedSchema,
  validateWakeRules,
} from "@sprout/protocol";
import type { SchemaDiagnostic, SharedSchema, SproutDeclaration, WakeRule } from "@sprout/protocol";
import {
  consumeHeaderImport,
  consumeHeaderInterface,
  consumeHeaderTypeAlias,
  scanTypeAnnotationUntilEquals,
} from "./headerTypes.js";
import { CATALOG_VERSION_RE, DECLARATION_EXPORTS, LineIndex, MAX_FALLBACK_TEMPLATE_CODE_POINTS, MAX_SOURCE_BYTES, isLineBreakCode, readIdentAt, scanQuotedStringEnd, skipTriviaAt } from './lexer.js';
import type { ExtractDeclarationResult, ExtractDiagnostic } from './lexer.js';
import { LiteralParser } from "./literalParser.js";

export function extractSproutDeclaration(source: string): ExtractDeclarationResult {
  if (typeof source !== "string") {
    return {
      ok: false,
      declaration: { shared: {} },
      hasSharedExport: false,
      diagnostics: [
        { path: "source", code: "INVALID_SOURCE", message: "Sprout source must be a string." },
      ],
    };
  }
  if (source.length > MAX_SOURCE_BYTES || utf8ByteLength(source) > MAX_SOURCE_BYTES) {
    return {
      ok: false,
      declaration: { shared: {} },
      hasSharedExport: false,
      diagnostics: [
        {
          path: "source",
          code: "SOURCE_TOO_LARGE",
          message: `Sprout source exceeds maximum allowed size (${MAX_SOURCE_BYTES} bytes).`,
        },
      ],
    };
  }

  const lineIndex = new LineIndex(source);
  const diagnostics: ExtractDiagnostic[] = [];
  const seenNames = new Set<string>();
  const declarationOffsets: Record<string, number> = {};

  let rawShared: unknown;
  let hasSharedExport = false;
  let sharedKeyOffsets: Map<string, number> | null = null;
  let sharedValOffsets: Map<string, number> | null = null;
  let rawWake: unknown;
  let wakeKeyOffsets: Map<string, number> | null = null;
  let wakeValOffsets: Map<string, number> | null = null;
  let fallbackTemplate: string | undefined;
  let catalogVersion: string | undefined;

  let pos = 0;
  const len = source.length;
  // P1-9: Skip optional hashbang `#!...` line at file start (matching parseStrict/parseTolerant).
  if (source.charCodeAt(0) === 35 && source.charCodeAt(1) === 33) {
    pos = 2;
    while (pos < len && !isLineBreakCode(source.charCodeAt(pos))) pos++;
  }

  while (pos < len) {
    const startTriv = skipTriviaAt(source, pos);
    if (startTriv.unterminatedComment) break;
    pos = startTriv.pos;
    while (pos < len && source[pos] === ";") {
      const semiTriv = skipTriviaAt(source, pos + 1);
      if (semiTriv.unterminatedComment) {
        pos = len;
        break;
      }
      pos = semiTriv.pos;
    }
    if (pos >= len) break;

    // Optional `"use strict";` directive prologue
    if (source[pos] === '"' || source[pos] === "'") {
      const end = scanQuotedStringEnd(source, pos);
      if (end !== -1 && source.slice(pos + 1, end - 1) === "use strict") {
        const after = skipTriviaAt(source, end);
        if (source[after.pos] === ";" || after.sawNewline || after.pos >= len) {
          pos = source[after.pos] === ";" ? after.pos + 1 : after.pos;
          continue;
        }
      }
      break;
    }

    const kw = readIdentAt(source, pos);
    if (!kw || kw.hasEscape) break;

    if (kw.name === "import") {
      const nextPos = consumeHeaderImport(source, kw.end);
      if (nextPos === -1) break;
      pos = nextPos;
      continue;
    }

    if (kw.name === "declare") {
      // Ambient header declaration (`declare const/let/var/function/type/interface ...;`)
      const afterDecl = skipTriviaAt(source, kw.end);
      if (afterDecl.unterminatedComment || afterDecl.sawNewline) break;
      const declKw = readIdentAt(source, afterDecl.pos);
      if (!declKw || declKw.hasEscape) break;
      if (declKw.name === "type") {
        const res = consumeHeaderTypeAlias(source, declKw.end);
        if (res.pos === -1) break;
        pos = res.pos;
        continue;
      }
      if (declKw.name === "interface") {
        const res = consumeHeaderInterface(source, declKw.end);
        if (res.pos === -1) break;
        pos = res.pos;
        continue;
      }
      if (declKw.name === "const" || declKw.name === "let" || declKw.name === "var" || declKw.name === "function") {
        // Consume ambient declaration up to `;` or balanced block end, without crossing bare `/`.
        let j = declKw.end;
        let depth = 0;
        let ok = false;
        while (j < len) {
          const t = skipTriviaAt(source, j);
          if (t.unterminatedComment) break;
          j = t.pos;
          if (j >= len) break;
          const ch = source[j]!;
          if (depth === 0 && ch === ";") {
            j++;
            ok = true;
            break;
          }
          if (depth === 0 && ch === "/") break;
          if (ch === '"' || ch === "'") {
            const end = scanQuotedStringEnd(source, j);
            if (end === -1) break;
            j = end;
            continue;
          }
          if (ch === "(" || ch === "{" || ch === "[" || ch === "<") depth++;
          else if (ch === ")" || ch === "}" || ch === "]" || ch === ">") {
            if (depth > 0) depth--;
          }
          j++;
        }
        if (!ok) break;
        pos = j;
        continue;
      }
      break;
    }

    if (kw.name === "interface") {
      const res = consumeHeaderInterface(source, kw.end);
      if (res.error) {
        const lc = lineIndex.at(res.errorPos ?? pos);
        diagnostics.push({
          path: "header",
          code: "INVALID_HEADER_TYPE",
          message: res.error,
          ...lc,
        });
        break;
      }
      if (res.pos === -1) break;
      pos = res.pos;
      continue;
    }

    if (kw.name === "type") {
      const res = consumeHeaderTypeAlias(source, kw.end);
      if (res.error) {
        const lc = lineIndex.at(res.errorPos ?? pos);
        diagnostics.push({
          path: "header",
          code: "INVALID_HEADER_TYPE",
          message: res.error,
          ...lc,
        });
        break;
      }
      if (res.pos === -1) break;
      pos = res.pos;
      continue;
    }

    if (kw.name !== "export") {
      // First runtime statement (const/let/function/class/JSX/if/exports...) ends the header.
      break;
    }

    const exportPos = pos;
    const afterExport = skipTriviaAt(source, kw.end).pos;
    const sub = readIdentAt(source, afterExport);

    // `export type ...` / `export interface ...` stay inside the header prologue.
    if (sub && !sub.hasEscape && sub.name === "type") {
      const res = consumeHeaderTypeAlias(source, sub.end);
      if (res.error) {
        const lc = lineIndex.at(res.errorPos ?? pos);
        diagnostics.push({
          path: "header",
          code: "INVALID_HEADER_TYPE",
          message: res.error,
          ...lc,
        });
        break;
      }
      if (res.pos === -1) break;
      pos = res.pos;
      continue;
    }
    if (sub && !sub.hasEscape && sub.name === "interface") {
      const res = consumeHeaderInterface(source, sub.end);
      if (res.error) {
        const lc = lineIndex.at(res.errorPos ?? pos);
        diagnostics.push({
          path: "header",
          code: "INVALID_HEADER_TYPE",
          message: res.error,
          ...lc,
        });
        break;
      }
      if (res.pos === -1) break;
      pos = res.pos;
      continue;
    }

    // `export default ...` starts the component — end of header.
    if (sub && !sub.hasEscape && sub.name === "default") {
      break;
    }

    // `export const <declName> [: Type] = <literal>`
    if (sub && !sub.hasEscape && sub.name === "const") {
      const namePos = skipTriviaAt(source, sub.end).pos;
      const varName = readIdentAt(source, namePos);
      if (!varName) break;

      if (varName.hasEscape) {
        const lc = lineIndex.at(exportPos);
        diagnostics.push({
          path: "shared",
          code: "SHARED_SCHEMA_NON_LITERAL",
          message: "Unicode-escaped export identifiers are not allowed in Sprout declarations.",
          ...lc,
        });
        break;
      }

      if (!DECLARATION_EXPORTS.has(varName.name)) {
        if (varName.name === "sprout") {
          const lc = lineIndex.at(exportPos);
          diagnostics.push({
            path: "sprout",
            code: "SHARED_SCHEMA_INVALID",
            message:
              "`export const sprout = {...}` is not supported; declare top-level `export const shared = {...}`, `wake`, `fallbackTemplate`, and `catalogVersion` separately.",
            ...lc,
          });
        }
        // Non-declaration `export const foo = ...` ends the header prologue.
        break;
      }

      if (seenNames.has(varName.name)) {
        const lc = lineIndex.at(exportPos);
        diagnostics.push({
          path: varName.name,
          code: "DUPLICATE_EXPORT",
          message: `Duplicate \`export const ${varName.name}\` declaration.`,
          ...lc,
        });
        break;
      }
      seenNames.add(varName.name);
      declarationOffsets[varName.name] = exportPos;

      let eqPos = skipTriviaAt(source, varName.end).pos;
      let typeErr: string | undefined;
      if (source[eqPos] === ":") {
        const scanned = scanTypeAnnotationUntilEquals(source, eqPos + 1);
        eqPos = scanned.pos;
        typeErr = scanned.error;
      }
      if (eqPos === -1 || source[eqPos] !== "=" || source[eqPos + 1] === "=") {
        const lc = lineIndex.at(exportPos);
        diagnostics.push({
          path: varName.name,
          code: "SHARED_SCHEMA_NON_LITERAL",
          message:
            typeErr ??
            `\`export const ${varName.name}\` must be initialized with a static literal.`,
          ...lc,
        });
        break;
      }

      const parser = new LiteralParser(source, eqPos + 1);
      let value: unknown;
      try {
        value = parser.parseValue(0, varName.name);
        parser.assertStatementEnd();
      } catch (err) {
        const e = err as { code?: string; message?: string; line?: number; column?: number };
        diagnostics.push({
          path: varName.name,
          code: e.code ?? "SHARED_SCHEMA_NON_LITERAL",
          message: e.message ?? `Failed to parse static literal for \`${varName.name}\`.`,
          ...(e.line !== undefined ? { line: e.line, column: e.column } : {}),
        });
        break;
      }

      if (varName.name === "shared") {
        hasSharedExport = true;
        rawShared = value;
        sharedKeyOffsets = parser.keyOffsets;
        sharedValOffsets = parser.valOffsets;
      } else if (varName.name === "wake") {
        rawWake = value;
        wakeKeyOffsets = parser.keyOffsets;
        wakeValOffsets = parser.valOffsets;
      } else if (varName.name === "fallbackTemplate") {
        if (
          typeof value !== "string" ||
          hasForbiddenUnicode(value) ||
          hasLoneSurrogate(value) ||
          countCodePoints(value) > MAX_FALLBACK_TEMPLATE_CODE_POINTS
        ) {
          const lc = lineIndex.at(exportPos);
          diagnostics.push({
            path: "fallbackTemplate",
            code: "INVALID_FALLBACK_TEMPLATE",
            message: `\`export const fallbackTemplate\` must be a valid Unicode string literal (<= ${MAX_FALLBACK_TEMPLATE_CODE_POINTS} code points).`,
            ...lc,
          });
        } else {
          fallbackTemplate = value;
        }
      } else if (varName.name === "catalogVersion") {
        if (typeof value !== "string" || !CATALOG_VERSION_RE.test(value)) {
          const lc = lineIndex.at(exportPos);
          diagnostics.push({
            path: "catalogVersion",
            code: "INVALID_CATALOG_VERSION",
            message:
              '`export const catalogVersion` must be a valid version identifier string (e.g. "raft-ui@1").',
            ...lc,
          });
        } else {
          catalogVersion = value;
        }
      }

      pos = parser.pos;
      continue;
    }

    // Reject non-const header declarations of the four reserved declaration names (`export let shared`, etc.).
    if (
      sub &&
      !sub.hasEscape &&
      (sub.name === "let" || sub.name === "var" || sub.name === "function" || sub.name === "class")
    ) {
      const targetPos = skipTriviaAt(source, sub.end).pos;
      const target = readIdentAt(source, targetPos);
      if (target && (target.hasEscape || DECLARATION_EXPORTS.has(target.name))) {
        const lc = lineIndex.at(exportPos);
        diagnostics.push({
          path: target.hasEscape ? "shared" : target.name,
          code: "SHARED_SCHEMA_NON_LITERAL",
          message: target.hasEscape
            ? "Unicode-escaped export identifiers are not allowed in Sprout declarations."
            : `\`${target.name}\` must be declared with \`export const ${target.name} = <literal>\` in the file header.`,
          ...lc,
        });
      }
      break;
    }

    // Any other export ends the header prologue.
    break;
  }

  const attachLocation = (
    diag: SchemaDiagnostic,
    keyMap: Map<string, number> | null,
    valMap: Map<string, number> | null,
  ): ExtractDiagnostic => {
    if (!keyMap && !valMap) return diag;
    const preferKey =
      diag.code === "UNKNOWN_SCHEMA_KEY" ||
      diag.code === "FORBIDDEN_IDENTIFIER" ||
      diag.code === "INVALID_STATE_KEY" ||
      diag.code === "INVALID_STAGE_TRANSITION";
    let curPath = diag.path;
    while (curPath) {
      const off = preferKey
        ? (keyMap?.get(curPath) ?? valMap?.get(curPath))
        : (valMap?.get(curPath) ?? keyMap?.get(curPath));
      if (off !== undefined) {
        return { ...diag, ...lineIndex.at(off) };
      }
      const bracketIdx = curPath.lastIndexOf("[");
      const dotIdx = curPath.lastIndexOf(".");
      const cut = Math.max(bracketIdx, dotIdx);
      if (cut <= 0) break;
      curPath = curPath.slice(0, cut);
    }
    return diag;
  };

  let shared: SharedSchema = {};
  if (hasSharedExport) {
    const schemaCheck = validateSharedSchema(rawShared);
    if (!schemaCheck.ok) {
      for (const d of schemaCheck.diagnostics) {
        diagnostics.push(attachLocation(d, sharedKeyOffsets, sharedValOffsets));
      }
    } else {
      shared = rawShared as SharedSchema;
    }
  }

  let wake: readonly WakeRule[] | undefined;
  if (rawWake !== undefined) {
    const wakeCheck = validateWakeRules(shared, rawWake);
    if (!wakeCheck.ok) {
      for (const d of wakeCheck.diagnostics) {
        diagnostics.push(attachLocation(d, wakeKeyOffsets, wakeValOffsets));
      }
    } else {
      wake = rawWake as readonly WakeRule[];
    }
  }

  const declaration: SproutDeclaration = {
    shared,
    ...(catalogVersion !== undefined ? { catalogVersion } : {}),
    ...(wake !== undefined ? { wake } : {}),
    ...(fallbackTemplate !== undefined ? { fallbackTemplate } : {}),
  };

  return {
    ok: diagnostics.length === 0,
    declaration,
    hasSharedExport,
    diagnostics,
    ...(Object.keys(declarationOffsets).length > 0 ? { declarationOffsets } : {}),
  };
}

