import { TriviaServiceError } from "@/server/wallet/serviceError";

/**
 * Requests per visitor and minute. Many phones can share one address of a mobile network, so the
 * numbers leave room for a crowd: one player sends about 10 changes a minute.
 */
export const RATE_LIMITS = {
  /** Starting a login. */
  login: 20,
  /** Coming back from Google. Apart, so a login that was allowed to start can also end. */
  callback: 60,
  /** New matches. Each one is a row in the database. */
  match: 60,
  /** Everything else that changes something, also reading the wallet: that can pay a match. */
  write: 600,
} as const;

export type RateLimitBucket = keyof typeof RATE_LIMITS;

const WINDOW_MS = 60_000;

// On globalThis, so every route counts together. In memory is enough: there is one server process.
const holder = globalThis as unknown as {
  __shoozRequestCounts?: { endsAtMs: number; readonly counts: Map<string, number> };
};

/** An IPv6 home gets a whole /64, so only the first half of the address says who it is. */
function visitorKey(address: string): string {
  if (!address.includes(":")) return address;
  const ipv4 = /^::ffff:(.+)$/i.exec(address);
  if (ipv4) return ipv4[1]!;
  const [head = "", tail] = address.toLowerCase().split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(":") : [];
    while (groups.length + after.length < 8) groups.push("0");
    groups.push(...after);
  }
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

/**
 * Off until SHOOZ_CLIENT_IP_HEADER names the header in which the proxy puts the visitor's address
 * (Cloudflare: cf-connecting-ip). Without it all players would look like one visitor.
 */
export function limitRequests(request: Request, bucket: RateLimitBucket): void {
  const header = process.env.SHOOZ_CLIENT_IP_HEADER?.trim();
  const address = header ? request.headers.get(header)?.trim() : undefined;
  if (!address) return;

  const now = Date.now();
  let window = holder.__shoozRequestCounts;
  if (!window || now >= window.endsAtMs) {
    window = holder.__shoozRequestCounts = { endsAtMs: now + WINDOW_MS, counts: new Map() };
  }
  const key = `${bucket}|${visitorKey(address)}`;
  const count = (window.counts.get(key) ?? 0) + 1;
  window.counts.set(key, count);
  if (count > RATE_LIMITS[bucket]) {
    throw new TriviaServiceError(429, "TOO_MANY_REQUESTS", "Too many requests. Please wait a minute.");
  }
}

export function resetRateLimitsForTesting(): void {
  holder.__shoozRequestCounts = undefined;
}
