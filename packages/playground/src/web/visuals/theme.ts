import { useEffect, useState } from "react";
import type { RefObject } from "react";

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function clampNum(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeJsonValue(val: unknown, depth = 0): unknown {
  if (depth > 16 || val === null || val === undefined) return val ?? null;
  const t = typeof val;
  if (t === "string" || t === "boolean") return val;
  if (t === "number") return Number.isFinite(val) ? val : 0;
  if (Array.isArray(val)) {
    const out: unknown[] = [];
    const lim = Math.min(val.length, 4_000);
    for (let i = 0; i < lim; i++) out.push(sanitizeJsonValue(val[i], depth + 1));
    return out;
  }
  if (t === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_JSON_KEYS.has(k) || typeof v === "function" || typeof v === "symbol") continue;
      out[k] = sanitizeJsonValue(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

function detectDarkTheme(el: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false;
  const sproutHost = el?.closest?.("[data-sprout-theme]");
  const sproutAttr = sproutHost?.getAttribute("data-sprout-theme");
  if (sproutAttr === "dark") return true;
  if (sproutAttr === "light") return false;
  const pikaHost = el?.closest?.("[data-p-theme-mode]");
  const pikaAttr = pikaHost?.getAttribute("data-p-theme-mode");
  if (pikaAttr === "dark") return true;
  if (pikaAttr === "light") return false;
  const root = document.documentElement;
  if (root.dataset.pThemeMode === "dark" || root.dataset.theme === "dark") return true;
  if (root.dataset.pThemeMode === "light" || root.dataset.theme === "light") return false;
  return root.classList.contains("dark");
}

export function useSproutVisualDarkMode(containerRef: RefObject<HTMLElement | null>): boolean {
  const [dark, setDark] = useState<boolean>(() => detectDarkTheme(null));

  useEffect(() => {
    const el = containerRef.current;
    const sync = () => setDark(detectDarkTheme(containerRef.current));
    sync();
    if (typeof MutationObserver === "undefined") return;
    const targets = new Set<Element>();
    const sproutHost = el?.closest?.("[data-sprout-theme]");
    const pikaHost = el?.closest?.("[data-p-theme-mode]");
    if (sproutHost) targets.add(sproutHost);
    if (pikaHost) targets.add(pikaHost);
    if (document.documentElement) targets.add(document.documentElement);
    const mo = new MutationObserver(sync);
    for (const t of targets) {
      mo.observe(t, {
        attributes: true,
        attributeFilter: ["data-sprout-theme", "data-p-theme-mode", "data-theme", "class"],
      });
    }
    return () => mo.disconnect();
  }, [containerRef]);

  return dark;
}
