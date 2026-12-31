#!/usr/bin/env node
/**
 * Last step of a mascot bake. The mascots share the human figure's back-number spots, and a wide head
 * can cover the edge of one, so the digits would be painted on fur. Where the human sheet has shirt
 * inside a number spot, the mascot sheet gets the same shirt pixel back.
 * Runs on its own too: `node scripts/option-a-baker/keepNumbersClear.mjs <mascot dir> [bear]`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeRgbaPng, encodeRgbaPng } from "./png.mjs";

/** Opaque pixels of each number spot, per sheet: `[originX, originY, numberMask]`. `body`: "striker" or "bear". */
function numberSpots(humanDir, body) {
  const json = (name) => JSON.parse(readFileSync(join(humanDir, `${name}.json`), "utf8"));
  const atlas = json("atlas-manifest");
  const spots = (frames) =>
    frames.filter((f) => f.showNumber).map((f) => [f.rect[0], f.rect[1], f.numberMask]);
  const own = (frames) => Object.entries(frames).filter(([key]) => key.startsWith(`${body}:`)).map(([, f]) => f);
  return {
    "striker-option-a-sheet": spots(Object.values(atlas[body].frames)),
    "knee-slide": Object.values(atlas.kneeSlide[body]).map((f, i) => [i * atlas.cell, body === "bear" ? atlas.cell : 0, f.numberMask]),
    "striker-small": spots(Object.values(json("striker-small")[body])),
    ...Object.fromEntries([13, 14, 15].map((id) => [`scene${id}-striker`, spots(own(json(`scene${id}-striker`)))])),
  };
}

const SHIRT = new Set([0x541a28, 0xf49a6a, 0xe84c3d, 0xb42c1d]);

/** `body`: "bear" for a head that sits on the stout Bear. */
export function keepNumbersClear(mascotDir, humanDir, body = "striker") {
  for (const [name, spots] of Object.entries(numberSpots(humanDir, body))) {
    // The full-size Bear has a sheet of his own; on the others he has his own rows.
    const human = decodeRgbaPng(join(humanDir, `${name === "striker-option-a-sheet" ? `${body}-option-a-sheet` : name}.png`)).rgba;
    const file = join(mascotDir, `${name}.png`);
    const { width, height, rgba } = decodeRgbaPng(file);
    let changed = 0;
    for (const [x0, y0, { x, y, w, rows }] of spots) {
      rows.forEach((row, r) => {
        for (let c = 0; c < w; c += 1) {
          if (!((parseInt(row, 16) >> (w - 1 - c)) & 1)) continue;
          const at = ((y0 + y + r) * width + x0 + x + c) * 4;
          if (!SHIRT.has(human.readUIntBE(at, 3)) || human.readUInt32BE(at) === rgba.readUInt32BE(at)) continue;
          human.copy(rgba, at, at, at + 4);
          changed += 1;
        }
      });
    }
    if (changed) writeFileSync(file, encodeRgbaPng(width, height, rgba));
    console.log(`  ${name}: ${changed} shirt pixels put back`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  keepNumbersClear(resolve(process.argv[2]), resolve(fileURLToPath(new URL("../../public/art/sprites/option-a", import.meta.url))), process.argv[3]);
}
