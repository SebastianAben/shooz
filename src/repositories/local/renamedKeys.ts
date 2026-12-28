/**
 * The game was called Football Krillion until 28 December 2026. This moves what that version
 * saved in this browser to the new names, so a guest keeps the collection and the settings.
 * It runs once when the page loads, before anything reads storage. Nobody outside development
 * has the old names, so it can go before the public release.
 */
const OLD_COOKIES: Readonly<Record<string, string>> = {
  fk_theme: "shooz_theme",
  fk_motion: "shooz_motion",
  fk_device_id: "shooz_device_id",
};

function newKey(key: string): string | null {
  if (key.startsWith("football_krillion:")) return key.replace("football_krillion:", "shooz:");
  return key === "fk_reports" ? "shooz_reports" : null;
}

function moveStorage(storage: Storage): void {
  for (const key of Object.keys(storage)) {
    const next = newKey(key);
    if (!next) continue;
    const value = storage.getItem(key);
    if (value !== null && storage.getItem(next) === null) {
      storage.setItem(next, value.replaceAll("krillCoins", "shoozCoins").replaceAll("krill_coins", "shooz_coins"));
    }
    storage.removeItem(key);
  }
}

function moveCookies(): void {
  const cookies = new Map(document.cookie.split("; ").map((pair) => {
    const at = pair.indexOf("=");
    return [pair.slice(0, at), pair.slice(at + 1)] as const;
  }));
  for (const [oldName, name] of Object.entries(OLD_COOKIES)) {
    const value = cookies.get(oldName);
    if (value === undefined) continue;
    if (!cookies.has(name)) {
      document.cookie = `${name}=${value}; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax`;
    }
    document.cookie = `${oldName}=; Path=/; Max-Age=0; SameSite=Lax`;
  }
}

export function moveOldBrowserData(): void {
  if (typeof window === "undefined") return;
  for (const move of [() => moveStorage(window.localStorage), () => moveStorage(window.sessionStorage), moveCookies]) {
    try {
      move();
    } catch {
      // A browser that blocks storage has nothing to move.
    }
  }
}

moveOldBrowserData();
