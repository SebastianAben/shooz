/**
 * Dev/QA preload script for simulating Google's OAuth token endpoint locally.
 * Usage: NODE_OPTIONS="--import ./scripts/dev/fake-google.mjs" pnpm dev
 *
 * Lives strictly outside `src/` so zero test-login code exists in production bundles.
 * Never performs real outbound network calls to Google endpoints.
 */

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const BLOCKED_GOOGLE_PREFIXES = [
  "https://oauth2.googleapis.com/",
  "https://www.googleapis.com/",
  "https://openidconnect.googleapis.com/",
  "https://accounts.google.com/",
];

const DEFAULT_USERS = {
  alice: {
    sub: "fake-google-sub-alice",
    email: "alice@example.test",
    email_verified: true,
    name: "Alice RealName",
    picture: "https://example.test/alice.png",
  },
  bob: {
    sub: "fake-google-sub-bob",
    email: "bob@example.test",
    email_verified: true,
    name: "Bob RealName",
    picture: "https://example.test/bob.png",
  },
  "alice-second-sub": {
    sub: "fake-google-sub-alice-2",
    email: "alice@example.test",
    email_verified: true,
    name: "Alice SecondSub",
    picture: "https://example.test/alice2.png",
  },
  "no-email": {
    sub: "fake-google-sub-no-email",
    name: "No Email User",
  },
};

function base64UrlJson(obj) {
  return Buffer.from(JSON.stringify(obj), "utf-8").toString("base64url");
}

function loadCustomUsers() {
  const raw = process.env.FAKE_GOOGLE_USERS_JSON;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function extractAuthCode(input, init) {
  let rawBody = "";
  if (typeof init?.body === "string") {
    rawBody = init.body;
  } else if (init?.body instanceof URLSearchParams) {
    return init.body.get("code") ?? "alice";
  } else if (input instanceof Request) {
    try {
      rawBody = await input.clone().text();
    } catch {
      rawBody = "";
    }
  }
  if (!rawBody) return "alice";

  try {
    const parsedJson = JSON.parse(rawBody);
    if (parsedJson && typeof parsedJson.code === "string" && parsedJson.code) {
      return parsedJson.code;
    }
  } catch {
    // Fall through to form-urlencoded parsing.
  }

  const params = new URLSearchParams(rawBody);
  return params.get("code") || "alice";
}

function resolveUserClaims(code) {
  const custom = loadCustomUsers();
  const base =
    custom[code] ??
    DEFAULT_USERS[code] ??
    (() => {
      const rawDefault = process.env.FAKE_GOOGLE_DEFAULT_USER_JSON;
      if (rawDefault) {
        try {
          const parsed = JSON.parse(rawDefault);
          if (parsed && typeof parsed === "object") return parsed;
        } catch {
          // Ignore malformed override.
        }
      }
      return DEFAULT_USERS.alice;
    })();

  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: "https://accounts.google.com",
    aud: process.env.GOOGLE_CLIENT_ID || "fake-google-client",
    iat: nowSec,
    exp: nowSec + 3600,
    ...base,
  };
}

const originalFetch = globalThis.fetch;

globalThis.fetch = async function fakeGoogleFetch(input, init) {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input?.url ?? "";

  if (url.startsWith(GOOGLE_TOKEN_URL)) {
    const code = await extractAuthCode(input, init);
    const claims = resolveUserClaims(code);
    const idToken = `${base64UrlJson({ alg: "RS256", kid: "fake-google-kid" })}.${base64UrlJson(claims)}.c2ln`;

    return Response.json({
      access_token: "FAKE-GOOGLE-ACCESS-TOKEN",
      refresh_token: "FAKE-GOOGLE-REFRESH-TOKEN",
      expires_in: 3599,
      scope: "openid email",
      token_type: "Bearer",
      id_token: idToken,
    });
  }

  if (BLOCKED_GOOGLE_PREFIXES.some((prefix) => url.startsWith(prefix))) {
    throw new Error(`[fake-google] Blocked real network call to Google: ${url}`);
  }

  return originalFetch.call(globalThis, input, init);
};
