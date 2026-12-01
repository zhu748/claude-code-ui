// Shared lightweight test utilities for @claude-ui/web tests.
// Keeps pure-logic storage tests off jsdom and avoids duplicating mount/flush boilerplate.

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

/** Minimal in-memory Storage implementation so localStorage/sessionStorage tests run in pure Node without jsdom. */
export function installMemoryStorage(slot: "localStorage" | "sessionStorage" = "localStorage"): Storage {
  if (typeof globalThis.Storage === "undefined") {
    Object.defineProperty(globalThis, "Storage", { value: MemoryStorage, configurable: true, writable: true });
  }
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, slot, { value: storage, configurable: true, writable: true });
  return storage;
}
