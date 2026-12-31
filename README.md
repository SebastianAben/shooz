# Shooz

A football trivia game for the browser. Every question has many right answers, and the rarer yours is, the better the goal: from a Tap In to a Half Field Shot, each with its own pixel-art animation.

- **Daily:** seven questions a day, the same for everybody.
- **Casual:** play as often as you like, with small bonuses from your skin.
- **Ranked:** divisions and a weekly board. Skins change only your looks.
- Skins come from coins earned by playing. Nothing costs real money.

Next.js, React, PixiJS, PostgreSQL and Drizzle, Better Auth, Vitest.

## Run it

Needs Node 22 and pnpm.

```bash
pnpm install
pnpm dev
```

Without a database the game saves in `.data/`, and everybody plays as a guest.

## The questions are not here

The public repository has the code and its history, but not the question bank and not the notes about it: with the answers in the open, Ranked would not be fair. Without the bank the game plays with a few made-up practice questions, and the tests that need the real ones fail.
