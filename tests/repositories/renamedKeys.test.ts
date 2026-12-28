import { beforeEach, expect, it } from "vitest";
import { moveOldBrowserData } from "@/repositories/local/renamedKeys";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

it("moves what the browser saved under the game's old name", () => {
  localStorage.setItem("football_krillion:device_id:v1", "old-device");
  localStorage.setItem("football_krillion:recent_matches:v1", '[{"krillCoinsEarned":20}]');
  localStorage.setItem("fk_reports", "[]");
  sessionStorage.setItem("football_krillion:open_pull:v1", '{"payWith":"krill_coins"}');
  document.cookie = "fk_theme=matchday; path=/";
  moveOldBrowserData();
  expect({ ...localStorage }).toEqual({
    "shooz:device_id:v1": "old-device",
    "shooz:recent_matches:v1": '[{"shoozCoinsEarned":20}]',
    shooz_reports: "[]",
  });
  expect({ ...sessionStorage }).toEqual({ "shooz:open_pull:v1": '{"payWith":"shooz_coins"}' });
  expect(document.cookie).toContain("shooz_theme=matchday");
  expect(document.cookie).not.toContain("fk_theme");
});

it("never replaces newer data and leaves other keys alone", () => {
  localStorage.setItem("football_krillion:device_id:v1", "old-device");
  localStorage.setItem("shooz:device_id:v1", "new-device");
  localStorage.setItem("something_else", "1");
  moveOldBrowserData();
  expect({ ...localStorage }).toEqual({ "shooz:device_id:v1": "new-device", something_else: "1" });
});
