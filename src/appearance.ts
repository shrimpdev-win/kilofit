import type { ColorPalette, Locale, Settings, ThemeMode } from "./lib/types";
import { isLocale } from "./lib/i18n";

type Appearance = Pick<Settings, "colorPalette" | "themeMode"> & { locale?: Locale | null };
const defaults: Appearance = { colorPalette: "cobalt", themeMode: "system" };
const palettes: ColorPalette[] = ["cobalt", "terracotta", "emerald", "violet", "obsidian"];
const modes: ThemeMode[] = ["system", "light", "dark"];
const cacheKey = "imagefit.appearance";

export function readInitialAppearance(): Appearance {
  try {
    // Older browser builds stored these fields in settings.
    const raw = localStorage.getItem(cacheKey) ?? localStorage.getItem("imagefit.settings");
    const stored = raw && JSON.parse(raw);
    const appearance: Appearance = {
      colorPalette: palettes.includes(stored?.colorPalette) ? stored.colorPalette : defaults.colorPalette,
      themeMode: modes.includes(stored?.themeMode) ? stored.themeMode : defaults.themeMode,
    };
    if (isLocale(stored?.locale)) appearance.locale = stored.locale;
    return appearance;
  } catch {
    return { ...defaults };
  }
}

export function applyAppearance({ colorPalette, themeMode }: Appearance, systemDark: boolean) {
  const root = document.documentElement.dataset;
  root.palette = colorPalette;
  root.themeMode = themeMode;
  root.theme = themeMode === "system" ? (systemDark ? "dark" : "light") : themeMode;
}

export function cacheAppearance({ colorPalette, themeMode, locale }: Appearance) {
  try {
    localStorage.setItem(cacheKey, JSON.stringify(isLocale(locale) ? { colorPalette, themeMode, locale } : { colorPalette, themeMode }));
  } catch {
    // The backend remains authoritative when WebView storage is unavailable.
  }
}
