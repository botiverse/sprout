import { useCallback, useEffect, useState } from "react";
import type { ThemeMode } from "@pika-lab/react";

const STORAGE_KEY = "sprout_pika_theme_mode";

function readInitialMode(): ThemeMode {
  try {
    const saved = sessionStorage.getItem(STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage restrictions.
  }
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function usePikaThemeMode(): { themeMode: ThemeMode; setThemeMode: (mode: ThemeMode) => void; toggleThemeMode: () => void } {
  const [themeMode, setThemeModeState] = useState<ThemeMode>(readInitialMode);

  const setThemeMode = useCallback((mode: ThemeMode) => {
    setThemeModeState(mode);
    try {
      sessionStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // Ignore storage restrictions.
    }
  }, []);

  const toggleThemeMode = useCallback(() => {
    setThemeMode(themeMode === "dark" ? "light" : "dark");
  }, [setThemeMode, themeMode]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.pThemeMode = themeMode;
      document.documentElement.style.colorScheme = themeMode;
    }
  }, [themeMode]);

  return { themeMode, setThemeMode, toggleThemeMode };
}
