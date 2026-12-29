import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShoozShell } from "@/components/shell/ShoozShell";
import { createLocalUserPreferencesRepository } from "@/repositories/local/userPreferencesRepository";
import type { SoundEngine } from "@/engine/audio";

vi.mock("@/components/stage/PixelStadiumStage", () => ({ PixelStadiumStage: () => null }));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function engine() {
  return {
    unlock: vi.fn(async () => true), attachAudioUnlockListeners: vi.fn(() => () => {}), setMuted: vi.fn(),
    isMuted: () => false, setTheme: vi.fn(), setMusic: vi.fn(), play: vi.fn(() => true),
  } satisfies SoundEngine;
}
const label = () => screen.getByTestId("header-sound-toggle").getAttribute("aria-label");
const saved = () => createLocalUserPreferencesRepository().getPreferences();

it("steps through music, sound only and silence in winter, and remembers it", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "offline" }, { status: 503 })));
  const audio = engine();
  const view = render(<ShoozShell initialTheme="christmas" initialMotionPreference="reduce" soundEngine={audio} />);
  await waitFor(() => expect(audio.setMusic).toHaveBeenLastCalledWith("full"));
  const press = () => fireEvent.click(screen.getByTestId("header-sound-toggle"));
  expect(label()).toBe("Sound: On with music");
  press();
  expect(label()).toBe("Sound: On");
  expect(audio.setMusic).toHaveBeenLastCalledWith("off");
  expect(audio.setMuted).toHaveBeenLastCalledWith(false);
  view.unmount();

  const next = engine();
  render(<ShoozShell initialTheme="christmas" initialMotionPreference="reduce" soundEngine={next} />);
  await waitFor(() => expect(label()).toBe("Sound: On"));
  expect(next.setMusic).not.toHaveBeenCalledWith("full");
  press();
  expect(label()).toBe("Sound: Muted");
  expect(next.setMuted).toHaveBeenLastCalledWith(true);
  press();
  expect(label()).toBe("Sound: On with music");
  expect(await saved()).toMatchObject({ isMuted: false, musicOff: false });
});

it("keeps the plain sound switch outside winter", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "offline" }, { status: 503 })));
  render(<ShoozShell initialTheme="matchday" initialMotionPreference="reduce" soundEngine={engine()} />);
  await waitFor(() => expect(label()).toBe("Sound: On"));
  fireEvent.click(screen.getByTestId("header-sound-toggle"));
  expect(label()).toBe("Sound: Muted");
  fireEvent.click(screen.getByTestId("header-sound-toggle"));
  expect(label()).toBe("Sound: On");
});
