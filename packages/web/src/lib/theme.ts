// Two-state color-scheme override helper following modern-web-guidance `dark-mode-toggle`:
// - Default (no localStorage entry): `<meta name="color-scheme" content="light dark">` (system).
// - Toggling switches to the opposite of the currently rendered scheme.
// - If the target matches the current system preference, the override is REMOVED so the app
//   resumes following the OS; otherwise the literal override ("light" | "dark") is stored.

export const COLOR_SCHEME_STORAGE_KEY = "librarian-color-scheme";

export type ColorScheme = "light" | "dark";
export type StoredColorScheme = ColorScheme | null;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function readStoredColorScheme(storage?: StorageLike | null): StoredColorScheme {
  if (!storage) return null;
  try {
    const raw = storage.getItem(COLOR_SCHEME_STORAGE_KEY);
    return raw === "light" || raw === "dark" ? raw : null;
  } catch {
    return null;
  }
}

export function resolveRenderedScheme(
  stored: StoredColorScheme,
  systemPrefersDark: boolean,
): ColorScheme {
  if (stored === "light" || stored === "dark") return stored;
  return systemPrefersDark ? "dark" : "light";
}

/**
 * Compute the next stored override given the current stored value and system preference.
 * Returns `null` when toggling back to match the OS preference (never invisibly pins OS).
 */
export function computeNextStoredScheme(
  currentStored: StoredColorScheme,
  systemPrefersDark: boolean,
): StoredColorScheme {
  const rendered = resolveRenderedScheme(currentStored, systemPrefersDark);
  const target: ColorScheme = rendered === "dark" ? "light" : "dark";
  const systemScheme: ColorScheme = systemPrefersDark ? "dark" : "light";
  return target === systemScheme ? null : target;
}

export function applyColorSchemeToDocument(
  stored: StoredColorScheme,
  doc: Document = document,
): void {
  const meta = doc.querySelector('meta[name="color-scheme"]');
  if (meta) {
    meta.setAttribute("content", stored ?? "light dark");
  }
  if (stored) {
    doc.documentElement.dataset.theme = stored;
  } else {
    delete doc.documentElement.dataset.theme;
  }
}

export function persistColorScheme(stored: StoredColorScheme, storage?: StorageLike | null): void {
  if (!storage) return;
  try {
    if (stored === null) {
      storage.removeItem(COLOR_SCHEME_STORAGE_KEY);
    } else {
      storage.setItem(COLOR_SCHEME_STORAGE_KEY, stored);
    }
  } catch {
    // Ignore storage quota / blocked site-data errors; document theme still applies.
  }
}
