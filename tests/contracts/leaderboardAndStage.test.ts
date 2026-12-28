import { describe, expect, it } from "vitest";
import { RANKED_DIVISIONS } from "@/contracts/leaderboard";
import {
  DEFAULT_STAGE_VIEWPORT_CONFIG,
  INITIAL_STAGE_STATE,
} from "@/contracts/stage";

describe("leaderboard & stage contracts", () => {
  it("orders all 6 ranked divisions from Sunday League to Shooz Legend", () => {
    expect(RANKED_DIVISIONS.map((d) => d.id)).toEqual([
      "sunday_league",
      "amateur",
      "semi_pro",
      "pro",
      "world_class",
      "shooz_legend",
    ]);

    for (let i = 1; i < RANKED_DIVISIONS.length; i += 1) {
      expect(RANKED_DIVISIONS[i]!.minRating).toBeGreaterThan(
        RANKED_DIVISIONS[i - 1]!.minRating
      );
    }
  });

  it("locks PixiJS v8 viewport defaults to crisp 640x360 nearest-neighbor 60 FPS config", () => {
    expect(DEFAULT_STAGE_VIEWPORT_CONFIG.logicalWidth).toBe(640);
    expect(DEFAULT_STAGE_VIEWPORT_CONFIG.logicalHeight).toBe(360);
    expect(DEFAULT_STAGE_VIEWPORT_CONFIG.pixelScaleMode).toBe("nearest");
    expect(DEFAULT_STAGE_VIEWPORT_CONFIG.targetFps).toBe(60);
    expect(DEFAULT_STAGE_VIEWPORT_CONFIG.pauseOnHidden).toBe(true);
    expect(INITIAL_STAGE_STATE.phase).toBe("booting");
    expect(INITIAL_STAGE_STATE.isReady).toBe(false);
  });
});
