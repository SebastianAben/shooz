import { afterEach, beforeEach, expect, it, vi } from "vitest";

const clean = vi.hoisted(() => vi.fn());
vi.mock("@/db/cleanGuests", () => ({ cleanOldGuests: clean }));
import { startOldGuestsJob } from "@/server/identity/oldGuestsJob";
import { startRepeatingJob } from "@/server/repeatingJob";

const HOUR = 60 * 60_000;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("removes old guests once a day, also after an error", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  clean.mockRejectedValueOnce(new Error("database is down"));
  clean.mockResolvedValue({ deletedCount: 2 });
  startOldGuestsJob();
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(clean).toHaveBeenCalledTimes(1);
  expect(clean).toHaveBeenCalledWith({ apply: true });
  expect(log).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(48 * HOUR);
  expect(clean).toHaveBeenCalledTimes(3);
});

it("waits for a run that is still going when the job is started again", async () => {
  let running = 0;
  let most = 0;
  const job = (ms: number) => ({
    name: "Slow job", firstMs: 1000, everyMs: HOUR,
    run: async () => {
      most = Math.max(most, (running += 1));
      await new Promise((done) => setTimeout(done, ms));
      running -= 1;
    },
  });
  startRepeatingJob(job(10_000));
  await vi.advanceTimersByTimeAsync(2000);
  startRepeatingJob(job(10_000));
  await vi.advanceTimersByTimeAsync(60_000);
  expect([most, running]).toEqual([1, 0]);
});
