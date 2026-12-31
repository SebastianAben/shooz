import type { NextRequest } from "next/server";
import { TriviaServiceError } from "@/server/wallet/serviceError";
import { handleRouteError } from "@/server/trivia/http";
import { limitRequests } from "./rateLimit";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The proxy in front of the game speaks http to it and may say so, although the player uses https. */
function isPublicHttpsHost(request: Request): boolean {
  try {
    const site = new URL(process.env.BETTER_AUTH_URL?.trim() ?? "");
    return site.protocol === "https:" && normalizeHost(request.headers.get("host") ?? "", "https:") === site.host;
  } catch {
    return false;
  }
}

export function isHttpsRequest(request: Request): boolean {
  if (isPublicHttpsHost(request)) return true;
  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (forwardedProto) {
    const firstProto = forwardedProto.split(",")[0]?.trim().toLowerCase();
    if (firstProto === "https") return true;
    if (firstProto === "http") return false;
  }
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeHost(rawHost: string, protocol?: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return "";
  if (protocol === "http:" && trimmed.endsWith(":80")) {
    return trimmed.slice(0, -3);
  }
  if (protocol === "https:" && trimmed.endsWith(":443")) {
    return trimmed.slice(0, -4);
  }
  if (!protocol) {
    if (trimmed.endsWith(":80")) return trimmed.slice(0, -3);
    if (trimmed.endsWith(":443")) return trimmed.slice(0, -4);
  }
  return trimmed;
}

function collectAllowedHosts(request: Request): {
  readonly hosts: Set<string>;
  readonly httpsRequiredHosts: Set<string>;
} {
  const hosts = new Set<string>();
  const httpsRequiredHosts = new Set<string>();

  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  const isForwardedHttps = forwardedProto === "https";

  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  if (forwardedHost) {
    const normalized = normalizeHost(
      forwardedHost,
      isForwardedHttps ? "https:" : undefined
    );
    if (normalized) {
      hosts.add(normalized);
      if (isForwardedHttps) httpsRequiredHosts.add(normalized);
    }
  }

  const hostHeader = request.headers.get("host")?.trim();
  if (hostHeader) {
    const normalized = normalizeHost(
      hostHeader,
      isForwardedHttps ? "https:" : undefined
    );
    if (normalized) {
      hosts.add(normalized);
      if (isForwardedHttps) httpsRequiredHosts.add(normalized);
    }
  }

  try {
    const parsedReqUrl = new URL(request.url);
    const normalized = normalizeHost(parsedReqUrl.host, parsedReqUrl.protocol);
    if (normalized) {
      hosts.add(normalized);
      if (parsedReqUrl.protocol === "https:" || isForwardedHttps) {
        httpsRequiredHosts.add(normalized);
      }
    }
  } catch {
    // Ignore malformed request URL; headers above still apply.
  }

  const authUrl = process.env.BETTER_AUTH_URL?.trim();
  if (authUrl) {
    try {
      const parsedAuth = new URL(authUrl);
      if (parsedAuth.protocol === "http:" || parsedAuth.protocol === "https:") {
        const normalized = normalizeHost(parsedAuth.host, parsedAuth.protocol);
        if (normalized) {
          hosts.add(normalized);
          if (parsedAuth.protocol === "https:") {
            httpsRequiredHosts.add(normalized);
          }
        }
      }
    } catch {
      // Malformed BETTER_AUTH_URL is ignored here.
    }
  }

  return { hosts, httpsRequiredHosts };
}

function foreignOriginError(): TriviaServiceError {
  return new TriviaServiceError(
    403,
    "FOREIGN_ORIGIN",
    "Cross-site requests are not allowed."
  );
}

/**
 * Enforces same-origin rules on state-changing requests (PB10 R9).
 * Supports localhost, LAN Wi-Fi IPs, and reverse proxies (Cloudflare Tunnel -> NPM).
 */
export function assertSameOrigin(request: Request): void {
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return;
  }

  const originHeader = request.headers.get("origin");
  if (originHeader !== null) {
    const trimmed = originHeader.trim();
    if (!trimmed || trimmed.toLowerCase() === "null") {
      throw foreignOriginError();
    }

    let originUrl: URL;
    try {
      originUrl = new URL(trimmed);
    } catch {
      throw foreignOriginError();
    }

    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
      throw foreignOriginError();
    }

    const originHost = normalizeHost(originUrl.host, originUrl.protocol);
    if (!originHost) {
      throw foreignOriginError();
    }

    const { hosts, httpsRequiredHosts } = collectAllowedHosts(request);
    if (!hosts.has(originHost)) {
      throw foreignOriginError();
    }
    if (originUrl.protocol === "http:" && httpsRequiredHosts.has(originHost)) {
      throw foreignOriginError();
    }
    return;
  }

  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite !== undefined && fetchSite.length > 0) {
    if (fetchSite === "same-origin" || fetchSite === "none") {
      return;
    }
    throw foreignOriginError();
  }
}

/**
 * Shared wrapper for every mutating API route handler so origin checks and limits cannot be missed.
 */
export function withSameOrigin<TArgs extends unknown[]>(
  handler: (request: NextRequest, ...args: TArgs) => Promise<Response>
): (request: NextRequest, ...args: TArgs) => Promise<Response> {
  return async (request: NextRequest, ...args: TArgs) => {
    try {
      assertSameOrigin(request);
      limitRequests(request, "write");
    } catch (error) {
      return handleRouteError(error);
    }
    return await handler(request, ...args);
  };
}
