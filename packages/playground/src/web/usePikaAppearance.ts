import { useCallback, useEffect, useState } from "react";
import { defaultTheme, glowTheme, monoTheme, raftTheme } from "@pika-lab/react";
import type { PikaTheme, ThemeMode, ThemeName } from "@pika-lab/react";
import { STORAGE_KEY, UI_MODE } from "../shared/constants";

export type PlaygroundUiMode = (typeof UI_MODE)[keyof typeof UI_MODE];

export interface PikaThemePreset {
  readonly name: ThemeName;
  readonly label: string;
  readonly swatch: string;
  readonly theme: PikaTheme;
}

export const PIKA_THEME_PRESETS: readonly PikaThemePreset[] = [
  { name: "default", label: "Jade", swatch: "#18a058", theme: defaultTheme },
  { name: "mono", label: "Mono", swatch: "linear-gradient(135deg, #18181b 50%, #e4e4e7 50%)", theme: monoTheme },
  { name: "glow", label: "Glow", swatch: "#c7f235", theme: glowTheme },
  { name: "raft", label: "Raft", swatch: "linear-gradient(135deg, #141111 50%, #ff99c3 50%)", theme: raftTheme },
];

export function resolvePikaTheme(name: ThemeName): PikaTheme {
  return PIKA_THEME_PRESETS.find((p) => p.name === name)?.theme ?? defaultTheme;
}

function readInitialMode(): ThemeMode {
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY.THEME_MODE);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage restrictions.
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function readInitialThemeName(): ThemeName {
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY.THEME_NAME);
    if (saved === "default" || saved === "mono" || saved === "glow" || saved === "raft") return saved;
  } catch {
    // Ignore storage restrictions.
  }
  return "default";
}

function readInitialUiMode(): PlaygroundUiMode {
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY.UI_MODE);
    if (saved === UI_MODE.NORMAL || saved === UI_MODE.DEBUG) return saved;
  } catch {
    // Ignore storage restrictions.
  }
  return UI_MODE.NORMAL;
}

export function usePikaAppearance(): {
  themeName: ThemeName;
  pikaTheme: PikaTheme;
  themeMode: ThemeMode;
  uiMode: PlaygroundUiMode;
  setThemeName: (name: ThemeName) => void;
  setThemeMode: (mode: ThemeMode) => void;
  toggleThemeMode: () => void;
  setUiMode: (mode: PlaygroundUiMode) => void;
} {
  const [themeName, setThemeNameState] = useState<ThemeName>(readInitialThemeName);
  const [themeMode, setThemeModeState] = useState<ThemeMode>(readInitialMode);
  const [uiMode, setUiModeState] = useState<PlaygroundUiMode>(readInitialUiMode);

  const setThemeName = useCallback((name: ThemeName) => {
    setThemeNameState(name);
    try {
      sessionStorage.setItem(STORAGE_KEY.THEME_NAME, name);
    } catch {
      // Ignore storage restrictions.
    }
  }, []);

  const setThemeMode = useCallback((mode: ThemeMode) => {
    setThemeModeState(mode);
    try {
      sessionStorage.setItem(STORAGE_KEY.THEME_MODE, mode);
    } catch {
      // Ignore storage restrictions.
    }
  }, []);

  const toggleThemeMode = useCallback(() => {
    setThemeModeState((prev) => {
      const next: ThemeMode = prev === "dark" ? "light" : "dark";
      try {
        sessionStorage.setItem(STORAGE_KEY.THEME_MODE, next);
      } catch {
        // Ignore storage restrictions.
      }
      return next;
    });
  }, []);

  const setUiMode = useCallback((mode: PlaygroundUiMode) => {
    setUiModeState(mode);
    try {
      sessionStorage.setItem(STORAGE_KEY.UI_MODE, mode);
    } catch {
      // Ignore storage restrictions.
    }
  }, []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      const root = document.documentElement;
      if (themeName === "default") {
        delete root.dataset.pTheme;
      } else {
        root.dataset.pTheme = themeName;
      }
      root.dataset.pThemeMode = themeMode;
      root.classList.toggle("dark", themeMode === "dark");
      root.classList.toggle("light", themeMode === "light");
      root.style.colorScheme = themeMode;
    }
  }, [themeMode, themeName]);

  return {
    themeName,
    pikaTheme: resolvePikaTheme(themeName),
    themeMode,
    uiMode,
    setThemeName,
    setThemeMode,
    toggleThemeMode,
    setUiMode,
  };
}
