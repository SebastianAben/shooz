"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AccountRepository, AccountStatus, StartAccountInput } from "@/contracts/account";
import { ApiRequestError, subscribeIdentityEvents } from "@/repositories/api";

/** What the login brings back in the address. The parameters are removed as soon as they are read. */
export type AccountReturn = "signed-in" | "confirm-delete" | "signed-out" | "deleted";

export type AccountSheetState =
  | { readonly kind: "sign-in"; readonly error?: string }
  | { readonly kind: "setup" }
  | { readonly kind: "again" }
  | { readonly kind: "changed" }
  | { readonly kind: "name" }
  | { readonly kind: "delete" }
  | null;

export const SIGNED_IN_PATH = "/?account=signed-in";
export const CONFIRM_DELETE_PATH = "/?account=confirm-delete";

const UNKNOWN_SIGN_IN_ERROR = "The sign-in did not work. Try again.";
const SIGN_IN_ERRORS: Readonly<Record<string, string>> = {
  account_not_linked:
    "This email already belongs to another account here. Use the Google account you signed in with before.",
  email_not_found: "Google did not send an email address, so no account was made.",
  state_mismatch: "The sign-in took too long. Try again.",
  sign_in_unavailable: "Sign-in does not work right now. Your collection on this device is safe.",
};

export function signInErrorText(code: string): string {
  return SIGN_IN_ERRORS[code] ?? UNKNOWN_SIGN_IN_ERROR;
}

export function errorCode(error: unknown): string {
  return error instanceof ApiRequestError ? error.code : "";
}

function takeReturnParams(): { readonly error: string | null; readonly account: string | null } {
  const url = new URL(window.location.href);
  const error = url.searchParams.get("error");
  const account = url.searchParams.get("account");
  if (error === null && account === null) return { error, account };
  for (const key of ["error", "error_description", "account"]) url.searchParams.delete(key);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return { error, account };
}

export interface UseAccountOptions {
  /** False on a server without accounts: everybody is a guest and nothing is asked. */
  readonly enabled: boolean;
  readonly repo: AccountRepository;
  readonly navigate: (url: string) => void;
  /** Called once, after the first answer, when the address said why the player is here. */
  readonly onReturn: (reason: AccountReturn, status: AccountStatus | null) => void;
  readonly onStarted: () => void;
}

export function useAccount({ enabled, repo, navigate, onReturn, onStarted }: UseAccountOptions) {
  const [status, setStatus] = useState<AccountStatus | null>(null);
  const [sheet, setSheet] = useState<AccountSheetState>(null);
  /** Until this is true the wallet and the Daily are not asked for: they could be somebody else's. */
  const [ready, setReady] = useState(!enabled);
  const loadRef = useRef(0);
  const returnRef = useRef<ReturnType<typeof takeReturnParams> | null>(null);
  const callbacksRef = useRef({ onReturn, onStarted });
  useEffect(() => {
    callbacksRef.current = { onReturn, onStarted };
  });

  const load = useCallback(async (): Promise<AccountStatus | null> => {
    const run = ++loadRef.current;
    try {
      const next = await repo.getAccount();
      if (loadRef.current !== run) return next;
      setStatus(next);
      if (next.signedIn && next.setupNeeded) {
        setReady(false);
        setSheet({ kind: "setup" });
      } else {
        setReady(true);
        setSheet((shown) => (shown?.kind === "setup" ? null : shown));
      }
      return next;
    } catch (error) {
      if (loadRef.current !== run) return null;
      if (errorCode(error) === "SIGN_IN_AGAIN") setSheet({ kind: "again" });
      // No connection: the game goes on with the last copy, as it does for a guest.
      else setReady(true);
      return null;
    }
  }, [repo]);

  useEffect(() => {
    if (!enabled) return;
    returnRef.current ??= takeReturnParams();
    const run = loadRef.current + 1;
    void (async () => {
      const next = await load();
      const params = returnRef.current;
      if (loadRef.current !== run || !params) return;
      returnRef.current = { error: null, account: null };
      // Closing Google's page is not an error to explain.
      if (params.error && params.error !== "access_denied" && !next?.signedIn) {
        setSheet({ kind: "sign-in", error: signInErrorText(params.error) });
      }
      if (params.account) callbacksRef.current.onReturn(params.account as AccountReturn, next);
    })();
    return () => {
      loadRef.current += 1;
    };
  }, [enabled, load]);

  useEffect(() => {
    if (!enabled) return;
    return subscribeIdentityEvents(({ code }) => {
      if (code === "SIGN_IN_AGAIN") setSheet({ kind: "again" });
      else if (code === "PLAYER_CHANGED") setSheet({ kind: "changed" });
      else if (code === "ACCOUNT_SETUP_NEEDED") void load();
      // GUEST_MOVED: the next read takes a new guest id by itself.
    });
  }, [enabled, load]);

  // Back from Google with the browser's Back button: the page is an old copy.
  useEffect(() => {
    if (!enabled) return;
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) navigate("/");
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [enabled, navigate]);

  const signIn = useCallback(
    async (returnPath: string = SIGNED_IN_PATH) => navigate(await repo.startGoogleSignIn(returnPath)),
    [repo, navigate]
  );

  const start = useCallback(
    async (input: StartAccountInput) => {
      try {
        const { displayName } = await repo.start(input);
        setStatus({
          accountsEnabled: true,
          signedIn: true,
          setupNeeded: false,
          displayName,
          nextNameChangeAtIso: null,
        });
        setSheet(null);
        setReady(true);
        callbacksRef.current.onStarted();
      } catch (error) {
        // Another tab was first: this one takes over what was chosen there.
        if (errorCode(error) === "ACCOUNT_HAS_COLLECTION") navigate(SIGNED_IN_PATH);
        else throw error;
      }
    },
    [repo, navigate]
  );

  const changeName = useCallback(
    async (name: string) => {
      const { displayName, nextNameChangeAtIso } = await repo.changeName(name);
      setStatus({ accountsEnabled: true, signedIn: true, setupNeeded: false, displayName, nextNameChangeAtIso });
    },
    [repo]
  );

  const signOut = useCallback(async () => {
    await repo.signOut();
    navigate("/?account=signed-out");
  }, [repo, navigate]);

  const signOutEverywhere = useCallback(async () => {
    await repo.signOutEverywhere();
    navigate("/?account=signed-out");
  }, [repo, navigate]);

  const deleteAccount = useCallback(
    async (displayName: string) => {
      await repo.deleteAccount({ displayName });
      navigate("/?account=deleted");
    },
    [repo, navigate]
  );

  return {
    status,
    ready,
    sheet,
    displayName: status?.signedIn && !status.setupNeeded ? status.displayName : null,
    isSignedIn: Boolean(status?.signedIn && !status.setupNeeded),
    nextNameChangeAtIso: status?.signedIn && !status.setupNeeded ? status.nextNameChangeAtIso : null,
    openSheet: useCallback((kind: "sign-in" | "name" | "delete") => setSheet({ kind }), []),
    closeSheet: useCallback(() => setSheet(null), []),
    reload: useCallback(() => navigate("/"), [navigate]),
    load,
    signIn,
    start,
    changeName,
    signOut,
    signOutEverywhere,
    deleteAccount,
  };
}

export type AccountController = ReturnType<typeof useAccount>;
