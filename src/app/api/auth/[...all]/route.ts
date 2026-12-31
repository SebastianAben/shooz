import { NextResponse, type NextRequest } from "next/server";
import {
  buildClearSessionCookieHeaders,
  buildSessionMarkerCookieHeader,
  getAuthInstance,
  responseSetsActiveSessionCookie,
  validateReturnPath,
} from "@/server/auth";
import { isHttpsRequest, limitRequests, withSameOrigin } from "@/server/security";
import {
  TriviaServiceError,
  handleRouteError,
  jsonNoStore,
  parseJsonObject,
} from "@/server/trivia";

export const dynamic = "force-dynamic";

function notFoundResponse(): NextResponse {
  return jsonNoStore(
    { error: { code: "NOT_FOUND", message: "Not found." } },
    404
  );
}

function accountsOffResponse(): NextResponse {
  return jsonNoStore(
    {
      error: {
        code: "ACCOUNTS_OFF",
        message: "Accounts are not enabled on this server.",
      },
    },
    503
  );
}

/** Google sent the player here, so there must be a page to see: the game, with the reason. */
function backToGameResponse(): NextResponse {
  return new NextResponse(null, {
    status: 302,
    headers: { Location: "/?error=sign_in_unavailable", "Cache-Control": "no-store" },
  });
}

function normalizeSegments(all: readonly string[] | undefined): string {
  return (all ?? []).join("/");
}

function cloneResponseWithCookies(
  source: Response,
  extraCookies: readonly string[]
): Response {
  const headers = new Headers(source.headers);
  headers.set("Cache-Control", "no-store");
  for (const cookie of extraCookies) {
    headers.append("set-cookie", cookie);
  }
  return new Response(source.body, {
    status: source.status,
    statusText: source.statusText,
    headers,
  });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ all: string[] }> }
) {
  const routeKey = normalizeSegments((await context.params).all);
  if (routeKey !== "callback/google") {
    return notFoundResponse();
  }

  try {
    limitRequests(request, "callback");
    const auth = getAuthInstance();
    if (!auth) {
      return accountsOffResponse();
    }
    const authRes = await auth.handler(request);
    if (authRes.status >= 500) {
      return backToGameResponse();
    }
    const extraCookies: string[] = [];
    if (responseSetsActiveSessionCookie(authRes)) {
      extraCookies.push(
        buildSessionMarkerCookieHeader(isHttpsRequest(request), false)
      );
    }
    return cloneResponseWithCookies(authRes, extraCookies);
  } catch (error) {
    // Writes an unexpected error to the log.
    handleRouteError(error);
    return backToGameResponse();
  }
}

export const POST = withSameOrigin(
  async (
    request: NextRequest,
    context: { params: Promise<{ all: string[] }> }
  ) => {
    const routeKey = normalizeSegments((await context.params).all);
    if (routeKey !== "sign-in/social" && routeKey !== "sign-out") {
      return notFoundResponse();
    }

    try {
      if (routeKey === "sign-in/social") limitRequests(request, "login");
      const auth = getAuthInstance();
      if (!auth) {
        return accountsOffResponse();
      }

      if (routeKey === "sign-in/social") {
        const body = await parseJsonObject(request);
        if (body.provider !== "google") {
          throw new TriviaServiceError(
            404,
            "PROVIDER_NOT_FOUND",
            "Only Google sign-in is supported."
          );
        }

        const callbackURL = validateReturnPath(body.callbackURL, "/");
        const errorCallbackURL =
          body.errorCallbackURL !== undefined
            ? validateReturnPath(body.errorCallbackURL, "/")
            : "/";
        const newUserCallbackURL =
          body.newUserCallbackURL !== undefined
            ? validateReturnPath(body.newUserCallbackURL, "/")
            : undefined;

        const sanitizedBody: Record<string, unknown> = {
          provider: "google",
          callbackURL,
          errorCallbackURL,
        };
        if (newUserCallbackURL !== undefined) {
          sanitizedBody.newUserCallbackURL = newUserCallbackURL;
        }
        if (typeof body.disableRedirect === "boolean") {
          sanitizedBody.disableRedirect = body.disableRedirect;
        }

        const headers = new Headers(request.headers);
        headers.set("content-type", "application/json");
        headers.delete("content-length");

        const sanitizedRequest = new Request(request.url, {
          method: "POST",
          headers,
          body: JSON.stringify(sanitizedBody),
        });
        const authRes = await auth.handler(sanitizedRequest);
        if (authRes.status >= 500) {
          throw new TriviaServiceError(
            503,
            "SIGN_IN_UNAVAILABLE",
            "Sign-in is temporarily unavailable."
          );
        }
        return cloneResponseWithCookies(authRes, []);
      }

      // POST /api/auth/sign-out: always succeeds and clears cookies even with an expired/invalid session.
      const isHttps = isHttpsRequest(request);
      try {
        // No body: the library refuses an empty one that is announced as JSON.
        const headers = new Headers(request.headers);
        headers.delete("content-type");
        headers.delete("content-length");
        const authRes = await auth.handler(
          new Request(request.url, { method: "POST", headers })
        );
        if (authRes.ok) {
          return cloneResponseWithCookies(authRes, [
            buildSessionMarkerCookieHeader(isHttps, true),
          ]);
        }
      } catch {
        // The browser is signed out below even when the library fails.
      }
      const res = jsonNoStore({ success: true }, 200);
      for (const cookie of buildClearSessionCookieHeaders(isHttps)) {
        res.headers.append("set-cookie", cookie);
      }
      return res;
    } catch (error) {
      return handleRouteError(error);
    }
  }
);

export const PUT = withSameOrigin(async () => notFoundResponse());
export const PATCH = withSameOrigin(async () => notFoundResponse());
export const DELETE = withSameOrigin(async () => notFoundResponse());
