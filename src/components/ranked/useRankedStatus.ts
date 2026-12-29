"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RankedRepository, RankedStatus } from "@/contracts/ranked";

const ACCOUNTS_OFF: RankedStatus = { open: false, reason: "accounts_off" };
const SIGN_IN: RankedStatus = { open: false, reason: "sign_in" };
const REGULAR_MS = 30 * 60_000;
const AFTER_RESET_MS = 15_000;
const MAX_AFTER_RESET_MS = 60 * 60_000;
const MAX_RETRY_MS = 5 * 60_000;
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
  /** Counts failed requests in a row; each one plans the next try. */
  const [failures, setFailures] = useState(0);
  const requestRef = useRef(0);
  const askedAfterResetRef = useRef(0);
  const asks = accountsEnabled && signedIn === true;

  const refresh = useCallback((): Promise<void> => {
    if (!asks) return Promise.resolve();
    const request = ++requestRef.current;
    return repo.getStatus().then(
      (next) => {
        if (requestRef.current !== request) return;
        setLoaded(next);
        setFailures(0);
      },
      () => {
        // The last numbers stay. The server checks every start again anyway.
        if (requestRef.current === request) setFailures((count) => count + 1);
      }
    );
  }, [asks, repo]);

  useEffect(() => {
    void refresh();
    return () => {
      requestRef.current += 1;
    };
  }, [refresh]);

  useEffect(() => {
    if (!asks || failures === 0) return;
    const again = () => void refresh();
    const timer = window.setTimeout(again, Math.min(MAX_RETRY_MS, 5_000 * 2 ** (failures - 1)));
    window.addEventListener("online", again);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("online", again);
    };
  }, [asks, failures, refresh]);

  // Another device may have played, or a new week may have begun.
  useEffect(() => {
    if (!asks) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    // The last week is closed and paid two hours into the new one, while the lobby may stay open.
    const regular = window.setInterval(onVisible, REGULAR_MS);
    // On a clock that runs fast the old week comes back; then ask again, each time a little later.
    const left = loaded?.open ? Date.parse(loaded.weekEndsAtIso) - Date.now() + 1000 : Infinity;
    if (left > 0) askedAfterResetRef.current = 0;
    const untilReset = left > 0 ? left : Math.min(MAX_AFTER_RESET_MS, AFTER_RESET_MS * 2 ** askedAfterResetRef.current++);
    const timer = untilReset < MAX_TIMEOUT_MS ? window.setTimeout(() => void refresh(), untilReset) : undefined;
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.clearTimeout(timer);
      window.clearInterval(regular);
    };
  }, [asks, refresh, loaded]);

  const status = !accountsEnabled ? ACCOUNTS_OFF : signedIn === false ? SIGN_IN : asks ? loaded : null;
  return { status, refresh };
}
