/**
 * Deterministic base-62 ASCII-ordered Fractional Indexing.
 *
 * Uses strict ASCII code-point order (`0-9 < A-Z < a-z`), so keys compare identically
 * across TypeScript/JS, Go, Kotlin, Swift, and SQLite/PostgreSQL C-locale `ORDER BY`.
 */

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length; // 62

const SMALLEST_INTEGER = `A${"0".repeat(26)}`;
const INTEGER_ZERO = "a0";

function getIntegerLength(head: string): number {
  const code = head.charCodeAt(0);
  if (code >= 97 && code <= 122) {
    // 'a'..'z' => 2..27
    return code - 97 + 2;
  }
  if (code >= 65 && code <= 90) {
    // 'Z'..'A' => 2..27
    return 90 - code + 2;
  }
  throw new Error(`Invalid order key head: ${head}`);
}

function getIntegerPart(key: string): string {
  const len = getIntegerLength(key[0]!);
  if (len > key.length) {
    throw new Error(`Invalid order key (truncated integer part): ${key}`);
  }
  return key.slice(0, len);
}

export function validateOrderKey(key: string): boolean {
  if (typeof key !== "string" || key.length < 2 || key.length > 512) return false;
  if (key === SMALLEST_INTEGER) return false;
  const headCode = key.charCodeAt(0);
  const validHead = (headCode >= 65 && headCode <= 90) || (headCode >= 97 && headCode <= 122);
  if (!validHead) return false;

  const intLen = getIntegerLength(key[0]!);
  if (key.length < intLen) return false;

  for (let i = 1; i < key.length; i++) {
    if (DIGITS.indexOf(key[i]!) === -1) return false;
  }

  // Canonical form forbids trailing '0' in the fractional tail.
  if (key.length > intLen && key.endsWith("0")) return false;
  return true;
}

function incrementInteger(x: string): string | null {
  const head = x[0]!;
  const digs = x.slice(1).split("");
  let carry = true;

  for (let i = digs.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]!) + 1;
    if (d === BASE) {
      digs[i] = "0";
    } else {
      digs[i] = DIGITS[d]!;
      carry = false;
    }
  }

  if (!carry) return head + digs.join("");
  if (head === "Z") return INTEGER_ZERO;
  if (head === "z") return null;

  const nextHead = String.fromCharCode(head.charCodeAt(0) + 1);
  if (nextHead > "a") {
    digs.push("0");
  } else {
    digs.pop();
  }
  return nextHead + digs.join("");
}

function decrementInteger(x: string): string | null {
  const head = x[0]!;
  const digs = x.slice(1).split("");
  let borrow = true;

  for (let i = digs.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]!) - 1;
    if (d === -1) {
      digs[i] = DIGITS[BASE - 1]!;
    } else {
      digs[i] = DIGITS[d]!;
      borrow = false;
    }
  }

  if (!borrow) return head + digs.join("");
  if (head === "a") return "Zz";
  if (head === "A") return null;

  const prevHead = String.fromCharCode(head.charCodeAt(0) - 1);
  if (prevHead < "Z") {
    digs.push(DIGITS[BASE - 1]!);
  } else {
    digs.pop();
  }
  return prevHead + digs.join("");
}

function midpoint(aInit: string, bInit: string | null): string {
  let a = aInit;
  let b = bInit;
  let prefix = "";
  while (true) {
    if (b !== null && a >= b) {
      throw new Error(`Invalid midpoint bounds: ${a} >= ${b}`);
    }

    if (b !== null) {
      let n = 0;
      while ((a[n] ?? "0") === b[n]) {
        n++;
      }
      if (n > 0) {
        prefix += b.slice(0, n);
        a = a.slice(n);
        b = b.slice(n);
        continue;
      }
    }

    const digitA = a.length > 0 ? DIGITS.indexOf(a[0]!) : 0;
    const digitB = b !== null && b.length > 0 ? DIGITS.indexOf(b[0]!) : BASE;

    if (digitB - digitA > 1) {
      const mid = Math.floor((digitA + digitB) / 2);
      return prefix + DIGITS[mid]!;
    }

    if (b !== null && b.length > 1) {
      return prefix + b.slice(0, 1);
    }

    prefix += DIGITS[digitA]!;
    a = a.slice(1);
    b = null;
  }
}

/**
 * Generates a deterministic order key strictly between `before` and `after`
 * in standard ASCII code-point order (`before < key < after`).
 */
export function generateOrderKey(before: string | null, after: string | null): string {
  if (before !== null && !validateOrderKey(before)) {
    throw new Error(`Invalid before order key: ${before}`);
  }
  if (after !== null && !validateOrderKey(after)) {
    throw new Error(`Invalid after order key: ${after}`);
  }
  if (before !== null && after !== null && before >= after) {
    throw new Error(`Order key bounds must satisfy before < after (${before} >= ${after})`);
  }

  if (before === null) {
    if (after === null) return INTEGER_ZERO;
    const ib = getIntegerPart(after);
    const fb = after.slice(ib.length);
    if (ib === SMALLEST_INTEGER) {
      return ib + midpoint("", fb);
    }
    if (ib < after) {
      return ib;
    }
    const dec = decrementInteger(ib);
    if (dec === null || dec === SMALLEST_INTEGER) {
      return SMALLEST_INTEGER + midpoint("", null);
    }
    return dec;
  }

  if (after === null) {
    const ia = getIntegerPart(before);
    const fa = before.slice(ia.length);
    const inc = incrementInteger(ia);
    if (inc === null) {
      return ia + midpoint(fa, null);
    }
    return inc;
  }

  const ia = getIntegerPart(before);
  const fa = before.slice(ia.length);
  const ib = getIntegerPart(after);
  const fb = after.slice(ib.length);

  if (ia === ib) {
    return ia + midpoint(fa, fb);
  }

  const inc = incrementInteger(ia);
  if (inc !== null && inc < after) {
    return inc;
  }
  return ia + midpoint(fa, null);
}

/**
 * Generates `count` deterministic minimal sequential order keys (`a0`, `a1`, ..., `az`, `b00`, ...).
 * Used for deterministic list rebalancing whenever fractional keys exceed `MAX_ORDER_KEY_LENGTH`.
 */
export function generateSequentialOrderKeys(count: number): string[] {
  const keys: string[] = [];
  let prev: string | null = null;
  for (let i = 0; i < count; i++) {
    const next = generateOrderKey(prev, null);
    keys.push(next);
    prev = next;
  }
  return keys;
}

/**
 * ASCII code-point comparator (matches SQL C-locale, Go, Kotlin, Swift `<`).
 */
export function compareOrderKeys(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
