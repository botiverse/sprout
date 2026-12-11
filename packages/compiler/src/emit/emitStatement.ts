import { checkOutput } from "../budget.js";
import { IdentifierRole } from "../sucrase/parser/tokenizer/index.js";
import type { Token } from "../sucrase/parser/tokenizer/index.js";
import { ContextualKeyword } from "../sucrase/parser/tokenizer/keywords.js";
import { TokenType as tt } from "../sucrase/parser/tokenizer/types.js";
import { accessedNames, startCells } from "./cellAnalysis.js";
import { emitToken } from "./jsxEmit.js";
import {
  collectDynamicImports,
  completeModule,
  exportBraceSpecifiers,
  importStatement,
  topLevelNames,
} from "./moduleEmit.js";
import { PLAIN_KEY, cursor, pushOut } from './state.js';
import type { CellContext, CompiledStatement, ImportDescriptor } from './state.js';
import { decodeStringLiteral } from "./stringLiteral.js";

export function emitStatement(source: string, tokens: Token[], from: number, to: number, cellContext: CellContext | null = null, realLength: number = Infinity, map: number[] | null = null): CompiledStatement {
  cursor.src = source;
  cursor.toks = tokens;
  cursor.out = [];
  cursor.copied = null;
  cursor.i = from;
  cursor.cells = null;
  cursor.info = null;
  cursor.insertBefore = null;
  cursor.insertAfter = null;
  cursor.elementCount = 0;
  try {
    // Tokens the parser pushed at the very end of the input have no text.
    while (to > from && tokens[to - 1]!.type === tt.eof) to--;
    if (from >= to) return { code: "", names: [], declaration: true };
    const names = topLevelNames(from, to);
    const first = tokens[from]!;
    cursor.last = first.start;
    let after = "";
    let exportsDefault = false;
    let exportedNames: string[] | undefined;

    if (first.type === tt._import && !first.isType) {
      const next = tokens[from + 1];
      if (next && next.type !== tt.parenL && next.type !== tt.dot) {
        // What require() answers is the sandbox's business (no module table: it says so).
        const module = completeModule(from, to, realLength);
        if (module === null) return { code: "", names: [], declaration: true };
        return importStatement(from, to, module);
      }
    } else if (first.type === tt._export && !first.isType) {
      const second = tokens[from + 1];
      if (!second || second.isType) {
        cursor.i++;
      } else if (second.type === tt._default) {
        exportsDefault = true;
        let k = from + 2;
        if (tokens[k]?.contextualKeyword === ContextualKeyword._async && tokens[k + 1]?.type === tt._function) k++;
        const head = tokens[k];
        let name: Token | undefined;
        if (head?.type === tt._function) name = tokens[k + 1]?.type === tt.star ? tokens[k + 2] : tokens[k + 1];
        else if (head?.type === tt._class) name = tokens[k + 1];
        cursor.i = from + 2;
        if (cursor.i < to) cursor.last = tokens[cursor.i]!.start;
        if (name && name.type === tt.name && name.identifierRole !== null && name.identifierRole !== IdentifierRole.Access) {
          after = `\nexports.default = ${cursor.src.slice(name.start, name.end)};`;
        } else {
          pushOut("exports.default = ");
          after = ";";
        }
      } else if (second.type === tt.braceL || second.type === tt.star) {
        const specs = second.type === tt.braceL ? exportBraceSpecifiers(from, to) : [];
        if (specs.length > 0) exportedNames = specs.map((s) => s.exported);
        const module = completeModule(from, to, realLength);
        const defaultSpec = specs.find((s) => s.exported === "default");
        let code = "";
        let isDefaultExport = false;
        const reexportImports: ImportDescriptor[] = [];
        if (module !== null) {
          reexportImports.push({
            specifier: decodeStringLiteral(module),
            kind: "reexport",
            sideEffectOnly: specs.length === 0 && second.type !== tt.star,
            namedImports: specs.map((s) => s.local),
            complete: true,
          });
          if (defaultSpec) {
            isDefaultExport = true;
            code = `exports.default = require(${module})[${JSON.stringify(defaultSpec.local)}];`;
          } else {
            code = `require(${module});`;
          }
        } else if (defaultSpec && PLAIN_KEY.test(defaultSpec.local)) {
          // P1-12: `export { App as default };` assigns `exports.default = App;` and sets `exportsDefault = true`.
          isDefaultExport = true;
          code = `exports.default = ${defaultSpec.local};`;
        }
        checkOutput(code.length);
        const statement: CompiledStatement = { code, names: [], declaration: true };
        if (isDefaultExport) statement.exportsDefault = true;
        if (exportedNames) statement.exportedNames = exportedNames;
        if (reexportImports.length > 0) statement.imports = reexportImports;
        return statement;
      } else {
        // `export const`, `export function`, ...: the declaration without the keyword.
        if (names.length > 0) exportedNames = names;
        cursor.i = from + 1;
        cursor.last = second.start;
      }
    }
    if (cellContext !== null) startCells(cellContext, from, to);
    else if (map !== null) cursor.copied = [];
    while (cursor.i < to) emitToken(to);
    if (cursor.copied !== null && map !== null) {
      let at = 0;
      let next = 0;
      for (let k = 0; k < cursor.out.length && next < cursor.copied.length; k++) {
        const length = cursor.out[k]!.length;
        if (cursor.copied[next] === k) {
          map.push(at, cursor.copied[next + 1]!, length);
          next += 2;
        }
        at += length;
      }
      cursor.copied = null;
    }
    const kind = first.type;
    const declaration =
      kind === tt._const || kind === tt._let || kind === tt._var || kind === tt._function || kind === tt._class || kind === tt._export || first.isType ||
      (first.contextualKeyword === ContextualKeyword._async && tokens[from + 1]?.type === tt._function);
    checkOutput(after.length);
    const code = cursor.out.join("") + after;
    const accessed = cellContext !== null && cellContext.collectAccessed ? accessedNames(from, to) : undefined;
    const dynamicImports = collectDynamicImports(from, to, realLength);
    const statement: CompiledStatement = { code, names, declaration };
    if (exportsDefault) statement.exportsDefault = true;
    if (exportedNames) statement.exportedNames = exportedNames;
    if (dynamicImports.length > 0) statement.imports = dynamicImports;
    if (accessed) statement.accessed = accessed;
    return statement;
  } finally {
    cursor.out = [];
    cursor.toks = [];
    cursor.src = "";
    cursor.copied = null;
    cursor.cells = null;
    cursor.info = null;
    cursor.insertBefore = null;
    cursor.insertAfter = null;
    cursor.elementCount = 0;
    cursor.i = 0;
    cursor.last = 0;
  }
}

