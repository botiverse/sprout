import { canRegexFollow, readSpecifierName, scanNextToken, unquoteJsString } from "./esmLexer.js";
import type { EsmToken } from "./esmLexer.js";

/**
 * Converts a single-file ES module bundle (from `esm.sh`, `jsDelivr /+esm`, `unpkg`, etc.)
 * into CommonJS (`require` / `exports`) executable inside QuickJS `requireGuest()`.
 * Leaves already-CommonJS bundles untouched (fast zero-change path).
 */
export function esmBundleToCjs(source: string): string {
  const replacements: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
  const deferredExports: Array<{ readonly local: string; readonly exported: string }> = [];
  let tempId = 0;

  let pos = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let prev: EsmToken | null = null;

  const peek = (fromPos: number, prevTok: EsmToken | null) =>
    scanNextToken(source, fromPos, canRegexFollow(prevTok));

  const nextDefaultExpr = (varName: string): string =>
    `(${varName}&&typeof ${varName}==="object"&&"default" in ${varName}?${varName}.default:${varName})`;

  while (pos < source.length) {
    const { token, nextPos } = scanNextToken(source, pos, canRegexFollow(prev));
    if (!token) break;

    const atTopLevel = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
    const isStmtStart =
      atTopLevel &&
      (prev === null ||
        prev.text === ";" ||
        prev.text === "}" ||
        (token.newlineBefore && prev.text !== "." && prev.text !== "?." && prev.text !== ":"));

    if (isStmtStart && token.kind === "ident" && token.text === "import") {
      const p1 = peek(nextPos, token);
      if (p1.token && p1.token.text !== "." && p1.token.text !== "(") {
        const stmtStart = token.start;
        let curTok: EsmToken | null = p1.token;
        let curPos = p1.nextPos;

        // 1. Side-effect import: `import "spec";`
        if (curTok.kind === "string") {
          const spec = unquoteJsString(curTok.text);
          const semi = peek(curPos, curTok);
          const stmtEnd = semi.token?.text === ";" ? semi.nextPos : curPos;
          replacements.push({ start: stmtStart, end: stmtEnd, text: `require(${JSON.stringify(spec)});` });
          pos = stmtEnd;
          prev = semi.token?.text === ";" ? semi.token : curTok;
          continue;
        }

        // 2. Clause imports: default, namespace, named, or combined
        let defaultBind: string | null = null;
        let namespaceBind: string | null = null;
        const namedBinds: Array<{ imported: string; local: string }> = [];
        let ok = true;

        if (curTok.kind === "ident") {
          defaultBind = curTok.text;
          const afterDef = peek(curPos, curTok);
          curTok = afterDef.token;
          curPos = afterDef.nextPos;
          if (curTok?.text === ",") {
            const afterComma = peek(curPos, curTok);
            curTok = afterComma.token;
            curPos = afterComma.nextPos;
          }
        }

        if (curTok?.text === "*") {
          const asTok = peek(curPos, curTok);
          const nsTok = asTok.token?.text === "as" ? peek(asTok.nextPos, asTok.token) : null;
          if (nsTok?.token?.kind === "ident") {
            namespaceBind = nsTok.token.text;
            const afterNs = peek(nsTok.nextPos, nsTok.token);
            curTok = afterNs.token;
            curPos = afterNs.nextPos;
          } else {
            ok = false;
          }
        } else if (curTok?.text === "{") {
          let innerPos = curPos;
          let innerPrev: EsmToken | null = curTok;
          while (innerPos < source.length) {
            const t = peek(innerPos, innerPrev);
            if (!t.token) {
              ok = false;
              break;
            }
            innerPos = t.nextPos;
            innerPrev = t.token;
            if (t.token.text === "}") break;
            if (t.token.text === ",") continue;
            if (t.token.kind !== "ident" && t.token.kind !== "string") {
              ok = false;
              break;
            }
            const imported = readSpecifierName(t.token);
            let local = imported;
            const maybeAs = peek(innerPos, innerPrev);
            if (maybeAs.token?.kind === "ident" && maybeAs.token.text === "as") {
              const locTok = peek(maybeAs.nextPos, maybeAs.token);
              if (locTok.token?.kind === "ident") {
                local = locTok.token.text;
                innerPos = locTok.nextPos;
                innerPrev = locTok.token;
              } else {
                ok = false;
                break;
              }
            }
            namedBinds.push({ imported, local });
          }
          if (ok) {
            const afterBrace = peek(innerPos, innerPrev);
            curTok = afterBrace.token;
            curPos = afterBrace.nextPos;
          }
        }

        if (ok && curTok?.kind === "ident" && curTok.text === "from") {
          const specRes = peek(curPos, curTok);
          if (specRes.token?.kind === "string") {
            const spec = unquoteJsString(specRes.token.text);
            const semi = peek(specRes.nextPos, specRes.token);
            const stmtEnd = semi.token?.text === ";" ? semi.nextPos : specRes.nextPos;
            const decls: string[] = [];
            if (namespaceBind && !defaultBind && namedBinds.length === 0) {
              decls.push(`${namespaceBind}=require(${JSON.stringify(spec)})`);
            } else {
              const tmp = namespaceBind ?? `__sp_m${tempId++}`;
              decls.push(`${tmp}=require(${JSON.stringify(spec)})`);
              if (defaultBind) decls.push(`${defaultBind}=${nextDefaultExpr(tmp)}`);
              for (const b of namedBinds) {
                if (b.imported === "default") {
                  decls.push(`${b.local}=${nextDefaultExpr(tmp)}`);
                } else {
                  decls.push(`${b.local}=${tmp}[${JSON.stringify(b.imported)}]`);
                }
              }
            }
            replacements.push({ start: stmtStart, end: stmtEnd, text: `var ${decls.join(",")};` });
            pos = stmtEnd;
            prev = semi.token?.text === ";" ? semi.token : specRes.token;
            continue;
          }
        }
      }
    }

    if (isStmtStart && token.kind === "ident" && token.text === "export") {
      const stmtStart = token.start;
      const p1 = peek(nextPos, token);
      if (p1.token) {
        // 1. `export * [as ns] from "spec";`
        if (p1.token.text === "*") {
          let cur = peek(p1.nextPos, p1.token);
          let nsName: string | null = null;
          if (cur.token?.kind === "ident" && cur.token.text === "as") {
            const nameRes = peek(cur.nextPos, cur.token);
            if (nameRes.token?.kind === "ident") {
              nsName = nameRes.token.text;
              cur = peek(nameRes.nextPos, nameRes.token);
            }
          }
          if (cur.token?.kind === "ident" && cur.token.text === "from") {
            const specRes = peek(cur.nextPos, cur.token);
            if (specRes.token?.kind === "string") {
              const spec = unquoteJsString(specRes.token.text);
              const semi = peek(specRes.nextPos, specRes.token);
              const stmtEnd = semi.token?.text === ";" ? semi.nextPos : specRes.nextPos;
              const emit = nsName
                ? `exports.__esModule=true;exports[${JSON.stringify(nsName)}]=require(${JSON.stringify(spec)});`
                : `exports.__esModule=true;Object.assign(exports,require(${JSON.stringify(spec)}));`;
              replacements.push({ start: stmtStart, end: stmtEnd, text: emit });
              pos = stmtEnd;
              prev = semi.token?.text === ";" ? semi.token : specRes.token;
              continue;
            }
          }
        }

        // 2. `export { a, b as c, d as default } [from "spec"];`
        if (p1.token.text === "{") {
          let innerPos = p1.nextPos;
          let innerPrev: EsmToken | null = p1.token;
          const specs: Array<{ local: string; exported: string }> = [];
          let ok = true;
          while (innerPos < source.length) {
            const t = peek(innerPos, innerPrev);
            if (!t.token) {
              ok = false;
              break;
            }
            innerPos = t.nextPos;
            innerPrev = t.token;
            if (t.token.text === "}") break;
            if (t.token.text === ",") continue;
            if (t.token.kind !== "ident" && t.token.kind !== "string") {
              ok = false;
              break;
            }
            const local = readSpecifierName(t.token);
            let exported = local;
            const maybeAs = peek(innerPos, innerPrev);
            if (maybeAs.token?.kind === "ident" && maybeAs.token.text === "as") {
              const expTok = peek(maybeAs.nextPos, maybeAs.token);
              if (expTok.token && (expTok.token.kind === "ident" || expTok.token.kind === "string")) {
                exported = readSpecifierName(expTok.token);
                innerPos = expTok.nextPos;
                innerPrev = expTok.token;
              } else {
                ok = false;
                break;
              }
            }
            specs.push({ local, exported });
          }
          if (ok) {
            const afterBrace = peek(innerPos, innerPrev);
            if (afterBrace.token?.kind === "ident" && afterBrace.token.text === "from") {
              const specRes = peek(afterBrace.nextPos, afterBrace.token);
              if (specRes.token?.kind === "string") {
                const spec = unquoteJsString(specRes.token.text);
                const semi = peek(specRes.nextPos, specRes.token);
                const stmtEnd = semi.token?.text === ";" ? semi.nextPos : specRes.nextPos;
                const tmp = `__sp_re${tempId++}`;
                const assigns = specs.map((s) =>
                  s.local === "default"
                    ? `exports[${JSON.stringify(s.exported)}]=${nextDefaultExpr(tmp)}`
                    : `exports[${JSON.stringify(s.exported)}]=${tmp}[${JSON.stringify(s.local)}]`,
                );
                const emit = `var ${tmp}=require(${JSON.stringify(spec)});exports.__esModule=true;${assigns.join(";")};`;
                replacements.push({ start: stmtStart, end: stmtEnd, text: emit });
                pos = stmtEnd;
                prev = semi.token?.text === ";" ? semi.token : specRes.token;
                continue;
              }
            }
            const stmtEnd = afterBrace.token?.text === ";" ? afterBrace.nextPos : innerPos;
            for (const s of specs) deferredExports.push(s);
            replacements.push({ start: stmtStart, end: stmtEnd, text: ";" });
            pos = stmtEnd;
            prev = afterBrace.token?.text === ";" ? afterBrace.token : innerPrev;
            continue;
          }
        }

        // 3. `export default ...`
        if (p1.token.kind === "ident" && p1.token.text === "default") {
          const p2 = peek(p1.nextPos, p1.token);
          let namedDecl: string | null = null;
          if (p2.token?.kind === "ident") {
            if (p2.token.text === "function") {
              let p3 = peek(p2.nextPos, p2.token);
              if (p3.token?.text === "*") p3 = peek(p3.nextPos, p3.token);
              if (p3.token?.kind === "ident") namedDecl = p3.token.text;
            } else if (p2.token.text === "async") {
              const pFn = peek(p2.nextPos, p2.token);
              if (pFn.token?.kind === "ident" && pFn.token.text === "function") {
                let p3 = peek(pFn.nextPos, pFn.token);
                if (p3.token?.text === "*") p3 = peek(p3.nextPos, p3.token);
                if (p3.token?.kind === "ident") namedDecl = p3.token.text;
              }
            } else if (p2.token.text === "class") {
              const p3 = peek(p2.nextPos, p2.token);
              if (p3.token?.kind === "ident" && p3.token.text !== "extends") {
                namedDecl = p3.token.text;
              }
            }
          }
          if (namedDecl) {
            replacements.push({ start: stmtStart, end: p2.token!.start, text: "" });
            deferredExports.push({ local: namedDecl, exported: "default" });
          } else {
            replacements.push({
              start: stmtStart,
              end: p1.nextPos,
              text: 'exports.__esModule=true;exports["default"]=',
            });
          }
          pos = p1.nextPos;
          prev = p1.token;
          continue;
        }

        // 4. `export [async] function|class Name`
        if (
          p1.token.kind === "ident" &&
          (p1.token.text === "function" || p1.token.text === "class" || p1.token.text === "async")
        ) {
          let nameTok: EsmToken | null = null;
          if (p1.token.text === "async") {
            const pFn = peek(p1.nextPos, p1.token);
            if (pFn.token?.kind === "ident" && pFn.token.text === "function") {
              let pName = peek(pFn.nextPos, pFn.token);
              if (pName.token?.text === "*") pName = peek(pName.nextPos, pName.token);
              if (pName.token?.kind === "ident") nameTok = pName.token;
            }
          } else if (p1.token.text === "function") {
            let pName = peek(p1.nextPos, p1.token);
            if (pName.token?.text === "*") pName = peek(pName.nextPos, pName.token);
            if (pName.token?.kind === "ident") nameTok = pName.token;
          } else if (p1.token.text === "class") {
            const pName = peek(p1.nextPos, p1.token);
            if (pName.token?.kind === "ident") nameTok = pName.token;
          }
          if (nameTok) {
            replacements.push({ start: stmtStart, end: p1.token.start, text: "" });
            deferredExports.push({ local: nameTok.text, exported: nameTok.text });
            pos = p1.token.start;
            prev = null;
            continue;
          }
        }

        // 5. `export const|let|var a = ..., { b, c: d } = ...;`
        if (
          p1.token.kind === "ident" &&
          (p1.token.text === "const" || p1.token.text === "let" || p1.token.text === "var")
        ) {
          replacements.push({ start: stmtStart, end: p1.token.start, text: "" });
          // Scan declared binding names in this variable statement
          let scanPos = p1.nextPos;
          let scanPrev: EsmToken | null = p1.token;
          let inInit = false;
          let dBrace = 0;
          let dParen = 0;
          let dBracket = 0;
          while (scanPos < source.length) {
            const r = peek(scanPos, scanPrev);
            if (!r.token) break;
            const t = r.token;
            const flat = dBrace === 0 && dParen === 0 && dBracket === 0;
            if (flat && t.text === ";") break;
            if (flat && inInit && t.newlineBefore && t.kind === "ident") {
              if (
                t.text === "export" ||
                t.text === "import" ||
                t.text === "const" ||
                t.text === "let" ||
                t.text === "var" ||
                t.text === "function" ||
                t.text === "class" ||
                t.text === "return"
              ) {
                break;
              }
            }
            if (flat && t.text === ",") {
              inInit = false;
              scanPos = r.nextPos;
              scanPrev = t;
              continue;
            }
            if (flat && t.text === "=") {
              inInit = true;
              scanPos = r.nextPos;
              scanPrev = t;
              continue;
            }
            if (!inInit) {
              if (t.kind === "ident") {
                const after = peek(r.nextPos, t);
                // In `{ key: alias }`, skip `key:` and capture `alias`
                if (dBrace > 0 && after.token?.text === ":") {
                  scanPos = after.nextPos;
                  scanPrev = after.token;
                  continue;
                }
                deferredExports.push({ local: t.text, exported: t.text });
              } else if (t.text === "=" && (dBrace > 0 || dBracket > 0)) {
                // Skip default initializer inside destructuring pattern up to `,`, `}`, or `]`
                let pDepth = 0;
                let bDepth = 0;
                let kDepth = 0;
                scanPos = r.nextPos;
                scanPrev = t;
                while (scanPos < source.length) {
                  const dr = peek(scanPos, scanPrev);
                  if (!dr.token) break;
                  const dt = dr.token;
                  if (pDepth === 0 && bDepth === 0 && kDepth === 0 && (dt.text === "," || dt.text === "}" || dt.text === "]")) {
                    break;
                  }
                  if (dt.text === "(") pDepth++;
                  else if (dt.text === ")") pDepth = Math.max(0, pDepth - 1);
                  else if (dt.text === "{") bDepth++;
                  else if (dt.text === "}") bDepth = Math.max(0, bDepth - 1);
                  else if (dt.text === "[") kDepth++;
                  else if (dt.text === "]") kDepth = Math.max(0, kDepth - 1);
                  scanPos = dr.nextPos;
                  scanPrev = dt;
                }
                continue;
              }
            }
            if (t.text === "{") dBrace++;
            else if (t.text === "}") dBrace = Math.max(0, dBrace - 1);
            else if (t.text === "(") dParen++;
            else if (t.text === ")") dParen = Math.max(0, dParen - 1);
            else if (t.text === "[") dBracket++;
            else if (t.text === "]") dBracket = Math.max(0, dBracket - 1);
            scanPos = r.nextPos;
            scanPrev = t;
          }
          pos = p1.token.start;
          prev = null;
          continue;
        }
      }
    }

    if (token.kind === "punct") {
      if (token.text === "{") braceDepth++;
      else if (token.text === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (token.text === "(") parenDepth++;
      else if (token.text === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (token.text === "[") bracketDepth++;
      else if (token.text === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    }
    prev = token;
    pos = nextPos;
  }

  if (replacements.length === 0 && deferredExports.length === 0) {
    return source;
  }

  let out = "";
  let cursor = 0;
  for (const r of replacements) {
    out += source.slice(cursor, r.start) + r.text;
    cursor = r.end;
  }
  out += source.slice(cursor);

  if (deferredExports.length > 0) {
    const assigns = deferredExports.map((e) => `exports[${JSON.stringify(e.exported)}]=${e.local};`).join("");
    out += `\nexports.__esModule=true;${assigns}`;
  }
  return out;
}
