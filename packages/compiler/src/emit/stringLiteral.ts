/** Decode a JS single- or double-quoted string literal into its canonical string value. */
export function decodeStringLiteral(raw: string): string {
  if (raw.length < 2) return raw;
  const inner = raw.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  let result = "";
  for (let idx = 0; idx < inner.length; idx++) {
    const ch = inner[idx]!;
    if (ch !== "\\" || idx + 1 >= inner.length) {
      result += ch;
      continue;
    }
    const next = inner[++idx]!;
    switch (next) {
      case "n":
        result += "\n";
        break;
      case "r":
        result += "\r";
        break;
      case "t":
        result += "\t";
        break;
      case "b":
        result += "\b";
        break;
      case "f":
        result += "\f";
        break;
      case "v":
        result += "\v";
        break;
      case "0":
        result += "\0";
        break;
      case "\\":
      case "'":
      case '"':
        result += next;
        break;
      case "x": {
        const hex = inner.slice(idx + 1, idx + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          result += String.fromCharCode(parseInt(hex, 16));
          idx += 2;
        } else {
          result += "x";
        }
        break;
      }
      case "u": {
        if (inner[idx + 1] === "{") {
          const close = inner.indexOf("}", idx + 2);
          if (close !== -1) {
            const hex = inner.slice(idx + 2, close);
            const cp = parseInt(hex, 16);
            if (/^[0-9a-fA-F]+$/.test(hex) && cp >= 0 && cp <= 0x10ffff) {
              result += String.fromCodePoint(cp);
              idx = close;
              break;
            }
          }
          result += "u";
        } else {
          const hex = inner.slice(idx + 1, idx + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            result += String.fromCharCode(parseInt(hex, 16));
            idx += 4;
          } else {
            result += "u";
          }
        }
        break;
      }
      case "\n":
        break;
      case "\r":
        if (inner[idx + 1] === "\n") idx++;
        break;
      default:
        result += next;
        break;
    }
  }
  return result;
}
