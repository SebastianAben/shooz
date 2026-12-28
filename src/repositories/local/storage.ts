export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const memoryFallbackStore = new Map<string, string>();
const overrideKeys = new Set<string>();

function getBrowserLocalStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function createSafeLocalStorage(): KeyValueStore {
  return {
    getItem(key: string): string | null {
      if (overrideKeys.has(key)) {
        return memoryFallbackStore.get(key) ?? null;
      }
      const storage = getBrowserLocalStorage();
      if (storage) {
        try {
          return storage.getItem(key);
        } catch {
          // Fall through to in-memory fallback
        }
      }
      return memoryFallbackStore.get(key) ?? null;
    },

    setItem(key: string, value: string): void {
      const storage = getBrowserLocalStorage();
      if (storage) {
        try {
          storage.setItem(key, value);
          overrideKeys.delete(key);
          memoryFallbackStore.delete(key);
          return;
        } catch {
          // Fall through to in-memory fallback
        }
      }
      overrideKeys.add(key);
      memoryFallbackStore.set(key, value);
    },

    removeItem(key: string): void {
      memoryFallbackStore.delete(key);
      const storage = getBrowserLocalStorage();
      if (storage) {
        try {
          storage.removeItem(key);
          overrideKeys.delete(key);
          return;
        } catch {
          // Keep the in-memory deletion even if the durable value cannot be removed.
        }
      }
      overrideKeys.add(key);
    },
  };
}

/**
 * Removes every stored key starting with `prefix` from both `window.localStorage`
 * and the in-memory fallback store.
 */
export function removeStorageKeysByPrefix(
  prefix: string,
  store?: KeyValueStore
): void {
  for (const key of [...memoryFallbackStore.keys()]) {
    if (key.startsWith(prefix)) {
      memoryFallbackStore.delete(key);
      overrideKeys.delete(key);
    }
  }

  const storage = getBrowserLocalStorage();
  if (storage) {
    try {
      const matchingKeys: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && key.startsWith(prefix)) {
          matchingKeys.push(key);
        }
      }
      for (const key of matchingKeys) {
        storage.removeItem(key);
        if (store) {
          store.removeItem(key);
        }
      }
    } catch {
      // Ignore storage access errors in restricted browsers.
    }
  }
}
