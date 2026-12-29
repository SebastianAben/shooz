import { afterEach, beforeEach, expect, it, vi } from "vitest";

const close = vi.hoisted(() => vi.fn());
vi.mock("@/db", () => ({ getDb: () => ({}), closeDb: async () => {} }));
vi.mock("@/server/trivia", () => ({ getServerTriviaService: () => ({}) }));
vi.mock("@/server/ranked/closeWeeks", () => ({ closeRankedWeeks: close }));
import { startRankedWeekJob } from "@/server/ranked/weekJob";

const MINUTE = 60_000;
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("runs every five minutes, also after an error, and only once when it is started twice", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let release: () => void = () => {};
  close.mockImplementationOnce(() => new Promise((_, reject) => { release = () => reject(new Error("database is down")); }));
  close.mockResolvedValue({ closedWeeks: [], paidPlayers: 0, failedPayments: 0 });
  startRankedWeekJob();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(close).toHaveBeenCalledTimes(1);
  // Started again while the first run is still at work.
  startRankedWeekJob();
  release();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(close).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10 * MINUTE);
  expect(close).toHaveBeenCalledTimes(4);
  log.mockRestore();
});
