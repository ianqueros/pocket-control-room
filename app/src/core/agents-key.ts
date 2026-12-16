const storageKey = "pocket-agents-key";
const listeners = new Set<() => void>();
let revision = 0;
let blocked = false;

function read() {
  if (blocked) return null;
  try {
    return localStorage.getItem(storageKey) || null;
  } catch {
    return null;
  }
}

function changed() {
  revision++;
  for (const listener of listeners) listener();
}

function storageChanged(event: StorageEvent) {
  if (event.key === storageKey || event.key === null) changed();
}

function remove(rejected?: string) {
  try {
    if (rejected !== undefined && localStorage.getItem(storageKey) !== rejected) return true;
    localStorage.removeItem(storageKey);
    blocked = false;
  } catch {
    // Stop using the saved key even if the browser refused to remove it.
    blocked = true;
  }
  changed();
  return !blocked;
}

export const agentsKey = {
  read,
  get revision() {
    return revision;
  },
  snapshot() {
    return read() === null ? null : revision;
  },
  subscribe(listener: () => void) {
    if (listeners.size === 0) window.addEventListener("storage", storageChanged);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) window.removeEventListener("storage", storageChanged);
    };
  },
  remember(value: string) {
    try {
      localStorage.setItem(storageKey, value);
    } catch {
      return false;
    }
    blocked = false;
    changed();
    return true;
  },
  forget() {
    return remove();
  },
  reject(value: string, requestRevision: number) {
    if (requestRevision === revision) remove(value);
  },
};
