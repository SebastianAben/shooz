"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RankedRepository, RankedStatus } from "@/contracts/ranked";

const ACCOUNTS_OFF: RankedStatus = { open: false, reason: "accounts_off" };
const SIGN_IN: RankedStatus = { open: false, reason: "sign_in" };
/** setTimeout cannot wait longer than this. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export interface UseRankedStatusOptions {
  readonly repo: RankedRepository;
  readonly accountsEnabled: boolean;
  /** Null while the account is not known yet. */
  readonly signedIn: boolean | null;
}

/** The player's Ranked numbers from the server. Null until they are known. */
export function useRankedStatus({ repo, accountsEnabled, signedIn }: UseRankedStatusOptions) {
  const [loaded, setLoaded] = useState<RankedStatus | null>(null);
  const requestRef = useRef(0);
  const asks = accountsEnabled && signedIn === true;

  const refresh = useCallback((): Promise<void> => {
    if (!asks) return Promise.resolve();
    const request = ++requestRef.current;
    return repo.getStatus().then(
      (next) => {
        if (requestRef.current === request) setLoaded(next);
      },
      () => {
        // The last numbers stay. The server checks every start again anyway.
      }
    );
  }, [asks, repo]);

  useEffect(() => {
    void refresh();
    return () => {
      requestRef.current += 1;
    };
  }, [refresh]);

  // Another device may have played, or a new week may have begun.
  const weekEndsAtIso = loaded?.open ? loaded.weekEndsAtIso : null;
  useEffect(() => {
    if (!asks) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    const untilReset = weekEndsAtIso === null ? null : Date.parse(weekEndsAtIso) - Date.now() + 1000;
    const timer =
      untilReset !== null && untilReset > 0 && untilReset < MAX_TIMEOUT_MS
        ? window.setTimeout(() => void refresh(), untilReset)
        : undefined;
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearTimeout(timer);
    };
  }, [asks, refresh, weekEndsAtIso]);

  const status = !accountsEnabled ? ACCOUNTS_OFF : signedIn === false ? SIGN_IN : asks ? loaded : null;
  return { status, refresh };
}
