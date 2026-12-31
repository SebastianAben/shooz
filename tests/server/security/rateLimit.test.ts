import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as comeBack, POST as signIn } from "@/app/api/auth/[...all]/route";
import { GET as readWallet } from "@/app/api/wallet/route";
import { withSameOrigin } from "@/server/security";
import { RATE_LIMITS, limitRequests, resetRateLimitsForTesting } from "@/server/security/rateLimit";

const from = (ip: string | null) =>
  new NextRequest("http://localhost/api/reports", {
    method: "POST",
    headers: { origin: "http://localhost", host: "localhost", ...(ip ? { "cf-connecting-ip": ip } : {}) },
  });
const use = (times: number, ip: string | null, bucket: keyof typeof RATE_LIMITS = "login") => {
  for (let i = 0; i < times; i += 1) limitRequests(from(ip), bucket);
};

describe("Request limits per visitor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("SHOOZ_CLIENT_IP_HEADER", "cf-connecting-ip");
    resetRateLimitsForTesting();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetRateLimitsForTesting();
  });

  it("stops one visitor and leaves the others alone", () => {
    use(RATE_LIMITS.login, "203.0.113.7");
    expect(() => use(1, "203.0.113.7")).toThrowError(expect.objectContaining({ statusCode: 429, code: "TOO_MANY_REQUESTS" }));
    expect(() => use(1, "203.0.113.8")).not.toThrow();
    // Logins and other changes are counted apart.
    expect(() => use(1, "203.0.113.7", "write")).not.toThrow();
    vi.advanceTimersByTime(60_000);
    expect(() => use(1, "203.0.113.7")).not.toThrow();
  });

  it("counts one IPv6 home as one visitor, however the address is written", () => {
    use(RATE_LIMITS.login, "2001:db8:0:7::1");
    expect(() => use(1, "2001:0db8:0000:0007:aaaa:bbbb:cccc:dddd")).toThrow();
    expect(() => use(1, "2001:db8:0:8::1")).not.toThrow();
  });

  it("keeps IPv4 visitors apart when they are written as IPv6", () => {
    use(RATE_LIMITS.login, "::ffff:192.0.2.1");
    expect(() => use(1, "192.0.2.1")).toThrow();
    expect(() => use(1, "::ffff:198.51.100.7")).not.toThrow();
  });

  it("also covers reading the wallet, which can save a present or pay a match", async () => {
    use(RATE_LIMITS.write, "203.0.113.7", "write");
    expect((await readWallet(from("203.0.113.7"))).status).toBe(429);
  });

  it("sends a player who comes back from Google too often to the game, not to a page of code", async () => {
    use(RATE_LIMITS.callback, "203.0.113.7", "callback");
    const back = await comeBack(
      new NextRequest("http://localhost/api/auth/callback/google?code=x&state=y", { headers: { "cf-connecting-ip": "203.0.113.7" } }),
      { params: Promise.resolve({ all: ["callback", "google"] }) }
    );
    expect([back.status, back.headers.get("location")]).toEqual([302, "/?error=sign_in_unavailable"]);
  });

  it("does nothing without the setting or without the header, so nobody is counted together", () => {
    expect(() => use(RATE_LIMITS.login + 5, null)).not.toThrow();
    vi.stubEnv("SHOOZ_CLIENT_IP_HEADER", "");
    expect(() => use(RATE_LIMITS.login + 5, "203.0.113.7")).not.toThrow();
  });

  it("covers every route that changes something, and the login with a lower limit", async () => {
    const handler = vi.fn(async () => new Response("ok"));
    const route = withSameOrigin(handler);
    use(RATE_LIMITS.write, "203.0.113.7", "write");
    const refused = await route(from("203.0.113.7"));
    expect(refused.status).toBe(429);
    expect(handler).not.toHaveBeenCalled();

    use(RATE_LIMITS.login, "203.0.113.9");
    const login = await signIn(
      new NextRequest("http://localhost/api/auth/sign-in/social", {
        method: "POST",
        headers: { origin: "http://localhost", host: "localhost", "cf-connecting-ip": "203.0.113.9" },
        body: JSON.stringify({ provider: "google" }),
      }),
      { params: Promise.resolve({ all: ["sign-in", "social"] }) }
    );
    expect(login.status).toBe(429);
  });
});
