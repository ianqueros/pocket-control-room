export function readPreference(key: string): unknown {
  try {
    const value = localStorage.getItem(key);
    return value === null ? undefined : JSON.parse(value);
  } catch {
    // Storage can be disabled, or an older value can be unreadable.
    return undefined;
  }
}

export function writePreference(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Keep in-memory preferences when writes are blocked.
  }
}
