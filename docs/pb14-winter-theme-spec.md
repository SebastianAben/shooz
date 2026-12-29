# PB14: Winter Shooz theme

> **Status:** done, 29 Dec 2026. Everything the PRD asks for in §7 is in the game, except the limited skins and the festive trivia pack, which belong to PB15. The owner chose the music and the end of the season.

## 1. What was already there

Most of PB14 was built with the stage and the clips in PB04, PB05 and PB05c. Checked again in Chrome on 29 Dec 2026, on desktop and phone sizes, clip by clip:

| PRD §7 | In the game |
| --- | --- |
| Default in December, switch by hand | `getDefaultThemeForDate` (1 December to 15 January, UTC; the owner chose the end date on 29 Dec 2026); snowflake button and match menu |
| Snowy pitch, falling snow, lights, trees | Winter backdrop and pitch, three snow layers |
| Orange ball, candy cane goal | Yes |
| Screamer: burst of snow, red and gold fireworks | `snowburst`, two firework rings |
| Half Field Shot: aurora, Santa's sleigh | `aurora_sleigh`; the sleigh crosses during the celebration |
| Outside the Box: snow falls off the net | `net_snow_shake` |
| Winter colours, sleigh bells on a goal | `[data-theme="christmas"]`, `christmas_chime` |

No clip and no picture changed in PB14.

## 2. What was added: the winter tune

- "Jingle Bells" (James Pierpont, 1857, public domain), arranged for this game: verse and chorus, 32 bars, 176 BPM, about 44 seconds, then it starts over. Pulse melody, bells over the chorus, bass, off-beat chords, light drums and sleigh bells. The owner chose it from five tunes on 29 Dec 2026. Code: `src/engine/audio/winterMusic.ts`, made with Web Audio, no audio file.
- It plays only in the winter theme, with sound on, after the first tap, and while the page is visible.
- Full in the menus, quiet during a match (0.18 against 0.5). It steps back for the kick-off whistle, a goal, a miss, the final whistle and a gacha reveal.
- On by default. The setting is saved on the device as `musicOff`.

**Switching it off.** In winter the sound button in the top bar has three steps: music and sound, sound only, silent. A short message says which. In the match menu, "Sound" and "Winter music" are two switches. In the other theme the button is a plain on and off switch, as before.

## 3. Loudness, measured in Chrome

Recorded from the game's own sound engine, average level: menus −31 dB, match −40 dB, a Half Field goal −25 dB. In a match the clock tick peaks 10 dB above the music.

## 4. Open

- Not tested: Safari and real phones.
