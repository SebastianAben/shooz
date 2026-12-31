import { afterEach, beforeEach, expect, it, vi } from "vitest";

const clean = vi.hoisted(() => vi.fn());
vi.mock("@/db/cleanGuests", () => ({ cleanOldGuests: clean }));
import { startOldGuestsJob } from "@/server/identity/oldGuestsJob";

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
