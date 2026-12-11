import { checkOutput, checkTransformStep } from "../budget.js";
import { EMIT_RUNTIME_SYMBOL, IMPORT_KIND } from "../constants.js";
import { IdentifierRole } from "../sucrase/parser/tokenizer/index.js";
import { ContextualKeyword } from "../sucrase/parser/tokenizer/keywords.js";
import { TokenType as tt } from "../sucrase/parser/tokenizer/types.js";
import { cursor, tokText } from './state.js';
import type { CompiledStatement, ImportDescriptor } from './state.js';
import { decodeStringLiteral } from "./stringLiteral.js";

export function topLevelNames(from: number, to: number): string[] {
  const names: string[] = [];
  for (let k = from; k < to; k++) {
    checkTransformStep();
    const t = cursor.toks[k]!;
    if (t.identifierRole === IdentifierRole.TopLevelDeclaration || t.identifierRole === IdentifierRole.ObjectShorthandTopLevelDeclaration) {
      names.push(cursor.src.slice(t.start, t.end));
    }
  }
  return names;
}

/**
 * The module string of an import / re-export, only when it is all there: the token ends
 * inside the real text (a quote the tolerant parser wrote for a string that is still
 * arriving lies after it). Until then the statement emits nothing, so a half-written
 * module name is never asked for.
 */
export function completeModule(from: number, to: number, realLength: number): string | null {
  for (let k = to - 1; k > from; k--) {
    checkTransformStep();
    const t = cursor.toks[k]!;
    if (t.type === tt.string && !t.isType) {
      const before = cursor.toks[k - 1]!;
      if (before.type !== tt._import && before.contextualKeyword !== ContextualKeyword._from) continue;
      const text = cursor.src.slice(t.start, t.end);
      return t.end <= realLength && text.length >= 2 && text[text.length - 1] === text[0] ? text : null;
    }
  }
  return null;
}

/** Collect any static-literal dynamic `import("spec")` descriptors inside [from, to). */
export function collectDynamicImports(from: number, to: number, realLength: number): ImportDescriptor[] {
  const found: ImportDescriptor[] = [];
  for (let k = from; k + 2 < to; k++) {
    const t = cursor.toks[k]!;
    if (t.type !== tt._import || t.isType) continue;
    if (cursor.toks[k + 1]!.type !== tt.parenL) continue;
    const arg = cursor.toks[k + 2]!;
    if (arg.type !== tt.string || arg.isType) continue;
    const close = cursor.toks[k + 3];
    if (!close || (close.type !== tt.parenR && close.type !== tt.comma)) continue;
    const raw = cursor.src.slice(arg.start, arg.end);
    if (arg.end <= realLength && raw.length >= 2 && raw[raw.length - 1] === raw[0]) {
      found.push({
        specifier: decodeStringLiteral(raw),
        kind: IMPORT_KIND.DYNAMIC,
        sideEffectOnly: false,
        namedImports: [],
        complete: true,
      });
    }
  }
  return found;
}

/**
 * `import` -> one line of CommonJS that keeps the bindings (tokens [from, to), the first
 * is `import`, `module` is the module string as written):
 *   import "m"                    require("m");
 *   import X from "m"             const X = require("m").default;
 *   import { a, b as c } from "m" const { a, b: c } = require("m");
 *   import * as N from "m"        const N = require("m");
 *   import X, { a } from "m"      const X = require("m").default, { a } = require("m");
 *   import X, * as N from "m"     const X = require("m").default, N = require("m");
 * Type-only bindings (`import { type T }`, TypeScript) are left out; an import that has
 * only those, or `{}`, still asks for the module. The code is one line whatever the
 * source's line breaks, as every import was before (`require("m");`).
 */
export function importStatement(from: number, to: number, module: string): CompiledStatement {
  const request = `${EMIT_RUNTIME_SYMBOL.REQUIRE}(${module})`;
  const names: string[] = [];
  const parts: string[] = [];
  const namedImports: string[] = [];
  let defaultBinding: string | undefined;
  let namespaceBinding: string | undefined;
  let k = from + 1;
  // `import type { T } from "m"`, `import type * as N from "m"`, `import type T from "m"`:
  // nothing at run time. (`import type from "m"` imports the default under the name "type".)
  const second = cursor.toks[k]!;
  const third = cursor.toks[k + 1];
  if (second.contextualKeyword === ContextualKeyword._type && third && k + 1 < to && (third.type === tt.braceL || third.type === tt.star || (third.type === tt.name && third.contextualKeyword !== ContextualKeyword._from))) {
    return { code: "", names: [], declaration: true };
  }
  // P1-11: `from` only terminates the clause when followed by the module string (`import from from "m"`!).
  const end = (): boolean =>
    k >= to ||
    (cursor.toks[k]!.type === tt.string && !cursor.toks[k]!.isType) ||
    (cursor.toks[k]!.contextualKeyword === ContextualKeyword._from && cursor.toks[k + 1]?.type === tt.string);
  while (!end()) {
    checkTransformStep();
    const t = cursor.toks[k]!;
    if (t.isType) {
      k++;
    } else if (t.type === tt.name) {
      // The default binding.
      const localName = tokText(t);
      defaultBinding = localName;
      names.push(localName);
      parts.push(`${localName} = ${request}.default`);
      k++;
    } else if (t.type === tt.star) {
      // `* as N`
      const local = cursor.toks[k + 2];
      if (cursor.toks[k + 1]?.contextualKeyword === ContextualKeyword._as && local && local.type === tt.name && k + 2 < to) {
        const localName = tokText(local);
        namespaceBinding = localName;
        names.push(localName);
        parts.push(`${localName} = ${request}`);
      }
      k += 3;
    } else if (t.type === tt.braceL) {
      const specifiers: string[] = [];
      k++;
      while (k < to && cursor.toks[k]!.type !== tt.braceR) {
        checkTransformStep();
        const imported = cursor.toks[k]!;
        if (imported.isType || imported.type === tt.comma) {
          k++;
          continue;
        }
        const renamed = cursor.toks[k + 1]?.contextualKeyword === ContextualKeyword._as && !cursor.toks[k + 1]!.isType && k + 2 < to && cursor.toks[k + 2]!.type === tt.name;
        const local = renamed ? cursor.toks[k + 2]! : imported;
        k += renamed ? 3 : 1;
        // `{ default as X }`, `{ "a-b" as c }`: a name that is not an identifier needs `as`.
        if (local.type !== tt.name || local.isType) continue;
        const key = tokText(imported);
        const importedName = imported.type === tt.string ? decodeStringLiteral(key) : key;
        namedImports.push(importedName);
        names.push(tokText(local));
        specifiers.push(renamed ? `${key}: ${tokText(local)}` : key);
      }
      k++;
      if (specifiers.length > 0) parts.push(`{ ${specifiers.join(", ")} } = ${request}`);
    } else {
      k++;
    }
  }
  const code = parts.length > 0 ? `const ${parts.join(", ")};` : `${request};`;
  checkOutput(code.length);
  const descriptor: ImportDescriptor = {
    specifier: decodeStringLiteral(module),
    kind: IMPORT_KIND.STATIC,
    sideEffectOnly: parts.length === 0,
    ...(defaultBinding !== undefined ? { defaultBinding } : {}),
    ...(namespaceBinding !== undefined ? { namespaceBinding } : {}),
    namedImports,
    complete: true,
  };
  return { code, names, declaration: true, imports: [descriptor] };
}

/** Extract exported specifiers `{ local, exported }` from `export { a, b as c }` (skipping `type` specifiers). */
export function exportBraceSpecifiers(from: number, to: number): Array<{ local: string; exported: string }> {
  const result: Array<{ local: string; exported: string }> = [];
  let k = from + 2;
  while (k < to && cursor.toks[k]!.type !== tt.braceR) {
    checkTransformStep();
    const local = cursor.toks[k]!;
    if (local.isType || local.type === tt.comma) {
      k++;
      continue;
    }
    const renamed =
      cursor.toks[k + 1]?.contextualKeyword === ContextualKeyword._as &&
      !cursor.toks[k + 1]!.isType &&
      k + 2 < to;
    const target = renamed ? cursor.toks[k + 2]! : local;
    k += renamed ? 3 : 1;
    if (target.isType) continue;
    const rawLocal = cursor.src.slice(local.start, local.end);
    const rawTarget = cursor.src.slice(target.start, target.end);
    const localName = local.type === tt.string ? decodeStringLiteral(rawLocal) : rawLocal;
    const targetName = target.type === tt.string ? decodeStringLiteral(rawTarget) : rawTarget;
    if (targetName.length > 0) {
      result.push({ local: localName, exported: targetName });
    }
  }
  return result;
}

/**
 * Emit the top-level statement whose tokens are [from, to) of `tokens` over `source`.
 * `realLength`: where the real text ends in `source` when a tolerant parse wrote more
 * after it (only an import's module string is checked against it here).
 * `map` (without cursor.cells only): gets three numbers for every piece of the source that is
 * in the code as it was written: its start in the statement's code, its start in the
 * source, its length. In code order. What lies between two pieces was generated.
 */
