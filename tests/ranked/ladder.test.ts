import { describe, expect, it } from "vitest";
import { RANKED_DIVISIONS } from "@/contracts/leaderboard";
import {
  computeWeeklyScore,
  getNextDivision,
  getNextRating,
  getRankedWeek,
} from "@/engine/ranked/ladder";

describe("Ranked rating", () => {
  it("moves an eighth of the way to five times the score", () => {
    expect(getNextRating(1000, 300)).toBe(1063);
    expect(getNextRating(1000, 150)).toBe(969);
    expect(getNextRating(0, 0)).toBe(0);
  });

  it("follows the average and never passes it, however many matches are played", () => {
    let rating = 0;
    for (let i = 0; i < 500; i += 1) rating = getNextRating(rating, 400);
    expect(rating).toBeLessThanOrEqual(2000);
    expect(rating).toBeGreaterThan(1990);
  });

  it("stays inside 0 to 3,500", () => {
    let rating = 0;
    for (let i = 0; i < 500; i += 1) rating = getNextRating(rating, 700);
    expect(rating).toBeLessThanOrEqual(3500);
    for (let i = 0; i < 500; i += 1) rating = getNextRating(rating, 0);
    expect(rating).toBeGreaterThanOrEqual(0);
  });
});

describe("Ranked division", () => {
  it("goes up on reaching each limit", () => {
    for (let i = 1; i < RANKED_DIVISIONS.length; i += 1) {
      const { id, minRating } = RANKED_DIVISIONS[i]!;
      const below = RANKED_DIVISIONS[i - 1]!.id;
      expect(getNextDivision(below, minRating - 1)).toBe(below);
      expect(getNextDivision(below, minRating)).toBe(id);
    }
  });

  it("goes down only at more than 100 below the limit", () => {
    expect(getNextDivision("pro", 1300)).toBe("pro");
    expect(getNextDivision("pro", 1299)).toBe("semi_pro");
    expect(getNextDivision("sunday_league", 0)).toBe("sunday_league");
  });

  it("can pass more than one division at once", () => {
    expect(getNextDivision("sunday_league", 1500)).toBe("pro");
    expect(getNextDivision("shooz_legend", 0)).toBe("sunday_league");
  });
});

describe("Ranked week", () => {
  it("adds up the best five scores", () => {
    expect(computeWeeklyScore([120, 300, 180, 250, 90, 310, 200, 270, 150, 220])).toEqual({
      weeklyScore: 1350,
      countedScores: [310, 300, 270, 250, 220],
    });
    expect(computeWeeklyScore([])).toEqual({ weeklyScore: 0, countedScores: [] });
  });

  it("starts on Monday 00:00 UTC, also across a year", () => {
    expect(getRankedWeek(Date.parse("2027-01-03T23:59:59.999Z")).weekId).toBe("2026-W53");
    expect(getRankedWeek(Date.parse("2027-01-04T00:00:00.000Z"))).toEqual({
      weekId: "2027-W01",
      startsAtMs: Date.parse("2027-01-04T00:00:00.000Z"),
      endsAtMs: Date.parse("2027-01-11T00:00:00.000Z"),
    });
  });
});
