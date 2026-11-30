// Theme + color-vision mode: persistence and DOM application. See
// index.css's THEME + COLOR-VISION TOKENS block for what these two
// attributes actually control, and store.js for how they're wired
// into Zustand state. Kept as a standalone module (not inlined in
// store.js) because index.html's own pre-paint script needs the
// same localStorage keys and default values, duplicated there on
// purpose since that script runs before any JS module loads and
// can't import this file.

export const THEME_STORAGE_KEY = 'maistro-theme';
export const COLOR_VISION_STORAGE_KEY = 'maistro-color-vision';

export const THEMES = ['dark', 'light', 'high-contrast'];
export const COLOR_VISION_MODES = ['default', 'colorblind-safe'];

export const DEFAULT_THEME = 'dark';
export const DEFAULT_COLOR_VISION_MODE = 'default';

function readStorage(key, validValues, fallback) {
  try {
    const value = localStorage.getItem(key);
    return validValues.includes(value) ? value : fallback;
  } catch {
    // Private browsing / blocked storage -- fall back silently.
    return fallback;
  }
}

export function getStoredTheme() {
  return readStorage(THEME_STORAGE_KEY, THEMES, DEFAULT_THEME);
}

export function getStoredColorVisionMode() {
  return readStorage(
    COLOR_VISION_STORAGE_KEY,
    COLOR_VISION_MODES,
    DEFAULT_COLOR_VISION_MODE,
  );
}

export function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);

  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Nothing to do if storage is unavailable -- the attribute is
    // still applied for this page view.
  }
}

export function applyColorVisionMode(mode) {
  document.documentElement.setAttribute('data-color-vision', mode);

  try {
    localStorage.setItem(COLOR_VISION_STORAGE_KEY, mode);
  } catch {
    // See applyTheme.
  }
}
