// Persistence for practice-session preferences, in localStorage like
// the display preferences in themePreferences.js.

export const AUTO_FINISH_STORAGE_KEY = 'maistro-auto-finish';

// On unless the musician has explicitly switched it off.
export function getStoredAutoFinish() {
  try {
    return localStorage.getItem(AUTO_FINISH_STORAGE_KEY) !== 'off';
  } catch {
    // Private browsing / blocked storage -- fall back silently.
    return true;
  }
}

export function storeAutoFinish(enabled) {
  try {
    localStorage.setItem(AUTO_FINISH_STORAGE_KEY, enabled ? 'on' : 'off');
  } catch {
    // The setting still applies for this page view.
  }
}
