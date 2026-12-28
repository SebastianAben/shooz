import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RankedStatus } from "@/contracts/ranked";
import { useRankedStatus } from "@/components/ranked/useRankedStatus";

const RESET = Date.parse("2027-01-04T00:00:00.000Z");
const week = (matchesLeft: number, endsAtMs: number): RankedStatus => ({
  open: true, weekId: "w", weekEndsAtIso: new Date(endsAtMs).toISOString(), rating: 0,
  division: "sunday_league", bestDivision: "sunday_league", matchesUsed: 15 - matchesLeft, matchesLeft,
  weeklyScore: 0, countedScores: [], openMatchId: null, news: null,
});
/** The server's clock is `skewMs` behind the browser's. */
function server(skewMs = 0) {
  return vi.fn(async (): Promise<RankedStatus> =>
    Date.now() - skewMs < RESET ? week(0, RESET) : week(15, RESET + 7 * 86_400_000)
  );
}
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const left = (status: RankedStatus | null) => (status?.open ? status.matchesLeft : null);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(RESET - 60_000);
});
afterEach(() => vi.useRealTimers());

const mount = (getStatus: () => Promise<RankedStatus>, signedIn: boolean | null = true, accountsEnabled = true) => {
  const repo = { getStatus, markNewsSeen: async () => {} };
  return renderHook(() => useRankedStatus({ repo, accountsEnabled, signedIn }));
};

it("asks nothing for guests and on a server without accounts", async () => {
  const getStatus = server();
  expect(mount(getStatus, false).result.current.status).toEqual({ open: false, reason: "sign_in" });
  expect(mount(getStatus, null).result.current.status).toBeNull();
  expect(mount(getStatus, true, false).result.current.status).toEqual({ open: false, reason: "accounts_off" });
  await wait(1000);
  expect(getStatus).not.toHaveBeenCalled();
});

it.each([0, 5_000])("gives the matches of the new week, with a browser clock %i ms fast", async (skewMs) => {
  const { result } = mount(server(skewMs));
  await wait(0);
  expect(left(result.current.status)).toBe(0);
  await wait(61_000);
  await wait(15_000);
  expect(left(result.current.status)).toBe(15);
});

it("does not hurry the server when the browser's clock is a day ahead", async () => {
  const getStatus = server(24 * 3_600_000);
  mount(getStatus);
  for (let i = 0; i < 60; i += 1) await wait(60_000);
  expect(getStatus.mock.calls.length).toBeLessThan(12);
});

it("tries again after a lost connection at the reset, and at once when it is back", async () => {
  let online = true;
  const answer = server();
  const getStatus = vi.fn(async () => {
    if (!online) throw new Error("offline");
    return answer();
  });
  const { result } = mount(getStatus);
  await wait(0);
  online = false;
  await wait(20 * 60_000);
  expect(left(result.current.status)).toBe(0);
  online = true;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  expect(left(result.current.status)).toBe(15);
});

it("asks again when the tab comes back", async () => {
  const getStatus = server();
  mount(getStatus);
  await wait(0);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(getStatus).toHaveBeenCalledTimes(2);
});
