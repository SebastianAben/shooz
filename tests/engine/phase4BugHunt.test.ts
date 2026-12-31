/** Phase 4 bug hunt, drawing engine: one test per bug that was found and fixed. */
import { bootMocks, pixi } from "./pb05c/controllerHarness";
import { decodeShippedRgbaPng } from "./decodeTestPng";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GOAL_ANIMATIONS, type GoalAnimationId } from "@/contracts/game";
import { markStageError } from "@/engine/stage/stageState";
import { PixelBuffer } from "@/engine/stage/pixelArtFactory";
import { StadiumStageController } from "@/engine/stage/stadiumStageController";
import { computeStageCoverFit } from "@/engine/stage/fitStage";
import { SKIN_ROSTER } from "@/repositories/local/skinRoster";

const heads = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("@/engine/stage/mascotHeads", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/engine/stage/mascotHeads")>(),
  loadSkinArt: heads.load,
}));

const base = "public/art/sprites/option-a/";
const sheet = (name: string) => {
  const png = decodeShippedRgbaPng(`${base}${name}.png`);
  return new PixelBuffer(png.width, png.height, png.data);
};
const sources = () => ({
  manifest: JSON.parse(readFileSync(`${base}atlas-manifest.json`, "utf8")),
  strikerSheet: sheet("striker-option-a-sheet"),
  bearSheet: sheet("bear-option-a-sheet"),
  keeperSheet: sheet("keeper-option-a-sheet"),
});

async function boot(skinId = "fixture-skin-direct-player") {
  bootMocks(sources());
  const skin = SKIN_ROSTER.find((s) => s.id === skinId)!;
  const stage = new StadiumStageController({
    pauseOnHidden: false, theme: "matchday", reducedMotion: false, equippedSkinId: skin.id, equippedRig: skin.rig,
  });
  await stage.init(document.createElement("div"));
  return stage;
}
const play = (stage: StadiumStageController, animationId: GoalAnimationId = "tap_in_back_post") => stage.dispatch({
  type: "PLAY_ANIMATION", animationId, outcome: GOAL_ANIMATIONS[animationId].outcome, pointsAwarded: 0, skinBonusPoints: 0, cosmeticSeed: 42,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Phase 4 bug hunt: the stadium", () => {
  it("a mascot head that failed at the start is not fetched again before the first clip", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
    heads.load.mockResolvedValue(null);
    const stage = await boot("fixture-skin-mascot-crossover");
    play(stage);
    expect(stage["skinArtLoading"]).toBeNull();
    expect(stage["activeAnimation"]?.animationId).toBe("tap_in_back_post");
    expect(heads.load).toHaveBeenCalledTimes(1);
    stage.destroy();
  }, 30_000);

  it("goes on celebrating when the graphics come back during a celebration", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
    const stage = await boot();
    play(stage, "outside_box_edge_half_volley");
    for (let i = 0; i < 600 && stage.getState().phase !== "celebrating"; i += 1) pixi.tick({ deltaMS: 1000 / 60, FPS: 60 });
    expect(stage.getState().phase).toBe("celebrating");
    stage["state"] = markStageError(stage["state"], "lost");
    stage["onWebGLContextRestored"]();
    expect(stage.getState()).toMatchObject({ phase: "celebrating", errorMessage: null });
    stage.destroy();
  }, 30_000);

  it("uses the new picture window when only its place changed while the graphics were lost", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
    const stage = await boot();
    const fit = computeStageCoverFit({ viewportWidth: 390, viewportHeight: 844, dpr: 3, insets: { hudBottom: 120, hudCompactBottom: 80, pillReserve: 90, dockReserve: 60, bannerHeights: { 2: 40, 3: 60, 4: 80 } } });
    stage.setFitMode(fit);
    stage["isContextLost"] = true;
    stage.setFitMode({ ...fit, window: { ...fit.window, x: fit.window.x + 12 } });
    expect(stage.getPresentConfig().window.x).toBe(fit.window.x);
    stage["onWebGLContextRestored"]();
    expect(stage.getPresentConfig().window.x).toBe(fit.window.x + 12);
    stage.destroy();
  }, 30_000);
});
