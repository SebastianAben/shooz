/** PB15 on the screen: two banners, the festive filter, and counts that leave festive skins out. */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GachaPage } from "@/components/tabs/GachaPage";
import { LockerRoomPreview } from "@/components/tabs/LockerRoomPreview";
import { skinsOnShow } from "@/components/tabs/festiveSkins";
import { ALL_STAR_MIX, SKIN_ROSTER, gachaBannersAt } from "@/repositories/local";
import { createMemoryWallet } from "../helpers/memoryWallet";

vi.mock("@/engine/tunnel/player", () => ({ mountTunnel: () => ({ show: vi.fn(), update: vi.fn(), dispose: vi.fn(), skip: vi.fn() }) }));
beforeEach(() => {
  window.sessionStorage.clear();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const open = gachaBannersAt(new Date("2026-12-30T00:00:00Z"));
const christmas = open[1]!;
const yearRoundIds = [...ALL_STAR_MIX.poolSkinIds];

function gacha(props: Partial<Parameters<typeof GachaPage>[0]> = {}, ownedSkinIds?: string[]) {
  const memory = createMemoryWallet({ jerseyShards: 5000, ...(ownedSkinIds ? { ownedSkinIds } : {}) });
  const onSelectBanner = vi.fn();
  render(<GachaPage
    skins={SKIN_ROSTER} banners={open} banner={christmas} onSelectBanner={onSelectBanner} wallet={memory.current()} walletRepo={memory.repo}
    onWalletChange={vi.fn()} onReloadWallet={vi.fn(async () => {})} onEquip={vi.fn()} goalSkinId={null} onSelectGoal={vi.fn()}
    quickReveal={false} onToggleQuickReveal={vi.fn()} theme="christmas" reducedMotion={false} onCue={vi.fn()} onShards={vi.fn()} {...props}
  />);
  return { ...memory, onSelectBanner };
}

it("shows both banners, the last day, and pulls from the chosen one", () => {
  const { repo, onSelectBanner } = gacha();
  const picker = within(screen.getByRole("radiogroup", { name: "Banner" }));
  expect(picker.getByRole("radio", { name: "Christmas Limited" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText(/^Until 15 January, every Rare or better is festive\. You own 1 of 8\.$/)).toBeTruthy();
  fireEvent.click(picker.getByRole("radio", { name: "All-Star Mix" }));
  expect(onSelectBanner).toHaveBeenCalledWith("all-star-mix");
  repo.pull.mockReturnValue(new Promise(() => {}));
  fireEvent.click(screen.getByRole("button", { name: /^Pull ×1 for/ }));
  expect(repo.pull.mock.calls[0]![0].bannerId).toBe("christmas-limited");
});

it("out of season there is one banner, and the shop has no festive skins", () => {
  gacha({ banners: [ALL_STAR_MIX], banner: ALL_STAR_MIX });
  expect(screen.queryByRole("radiogroup")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Shard Shop" }));
  expect(screen.queryByText("Santa Bear #25")).toBeNull();
});

it("a full year-round squad finishes All-Star Mix but not the Christmas banner or its shop shelf", () => {
  gacha({ banner: ALL_STAR_MIX }, yearRoundIds);
  expect(screen.getByTestId("gacha-complete").textContent).toContain("You own all 14 skins");
  fireEvent.click(screen.getByRole("tab", { name: "Shard Shop" }));
  expect(screen.getByText("Santa Bear #25")).toBeTruthy();
  cleanup();
  gacha({}, yearRoundIds);
  expect(screen.queryByTestId("gacha-complete")).toBeNull();
});

function locker(inSeason: boolean, owned: string[], props: Partial<Parameters<typeof LockerRoomPreview>[0]> = {}) {
  const skins = skinsOnShow(SKIN_ROSTER, inSeason, owned);
  const onOpenGacha = vi.fn();
  render(<LockerRoomPreview
    skins={skins} equippedSkin={SKIN_ROSTER.find((s) => s.id === "skin-penguin")!} ownedSkinIds={owned} onSelectSkin={vi.fn()} onCelebrate={vi.fn()}
    onOpenGacha={onOpenGacha} filter="all" onFilterChange={vi.fn()} onBack={vi.fn()} theme="christmas" reducedMotion={false} {...props}
  />);
  return onOpenGacha;
}

it("counts festive skins under Christmas only", () => {
  locker(true, [...yearRoundIds, "skin-santa-bear"]);
  expect(screen.getByRole("button", { name: "All, 14 of 14 owned" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Animals, 3 of 3 owned" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Christmas, 1 of 4 owned" })).toBeTruthy();
});

it("out of season the room keeps the festive skins that are owned, and only those", () => {
  locker(false, ["skin-penguin", "skin-santa-bear"], { filter: "christmas" });
  expect(screen.getByTestId("skin-card-skin-santa-bear")).toBeTruthy();
  expect(screen.queryByTestId("skin-card-skin-snow-keeper")).toBeNull();
  cleanup();
  locker(false, ["skin-penguin"], { filter: "christmas" });
  expect(screen.queryByRole("button", { name: /^Christmas/ })).toBeNull();
  expect(screen.getByRole("button", { name: "All, 1 of 14 owned" }).getAttribute("aria-pressed")).toBe("true");
});

it("a festive skin that is tried on leads to its banner", () => {
  const onOpenGacha = locker(true, ["skin-penguin"]);
  fireEvent.click(screen.getByTestId("skin-card-skin-snow-keeper"));
  expect(screen.getByTestId("locker-info").textContent).toContain("In the Christmas banner, or 2,000 shards");
  fireEvent.click(screen.getByRole("button", { name: "Go to Gacha" }));
  expect(onOpenGacha.mock.calls[0]![0].id).toBe("skin-snow-keeper");
});
