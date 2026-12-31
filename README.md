# Shooz

Shooz is a football trivia game you play in the browser, on a phone or a computer. Every question has many right answers, and the rarer yours is, the better the goal you score.

The game's address is https://shooz.albern.space. It is not open yet.

![The goalkeeper catches a burning ball that was shot from the halfway line](docs/readme/goal.png)

| Your answer | Goal | Points |
| --- | --- | --- |
| Common | Tap In | 10 |
| Uncommon | Inside the Box | 25 |
| Rare | Outside the Box | 50 |
| Very rare | Screamer | 75 |
| One in a Shoozillion | Half Field Shot | 100 |

A match is seven questions with 25 seconds for each. Answering faster earns nothing extra, so use the time to think of a name nobody else will. A wrong answer or an empty clock scores zero, and you watch the shot miss. Each kind of goal has three pixel-art animations.

## Modes

- Daily: the same seven questions for everybody, new at 00:00 UTC.
- Casual: as many matches as you like. Your skin gives a small bonus.
- Ranked: 15 matches a week, and your best five count. You climb from Sunday League to Shooz Legend. Skins give no bonus here. Needs an account.

## Skins

There are 18 to collect, among them a penguin, a gorilla and a red heron, and each has its own celebration. You get them with coins earned by playing. Nothing costs real money.

![The Locker Room, where the red heron sits among the shirts](docs/readme/locker-room.png)

Four of them belong to the Christmas season, when snow also falls in the stadium (1 December to 15 January).

![A bear in a Santa hat takes a selfie while his shot flies towards the goal behind him](docs/readme/christmas.png)

## Run it on your computer

You need Node 22 and pnpm.

```bash
pnpm install
pnpm dev
```

Then open http://localhost:3000. Without a database, progress is saved in `.data/` and everybody plays as a guest.

Accounts, Ranked and the leaderboards need PostgreSQL and a Google login client. Put these in `.env.local`:

```
DATABASE_URL=
BETTER_AUTH_SECRET=
BETTER_AUTH_URL=http://localhost:3000
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```

Create the tables with `DATABASE_URL=... pnpm db:migrate`.

To check a change, run `pnpm typecheck`, `pnpm lint` and `pnpm test`. `pnpm test:db` also runs the database tests and expects a local database called `shooz_test`.

## The real questions are not in this repository

With the answers in the open, Ranked would not be fair. This copy plays with a few made-up practice questions instead, and the tests that need the real ones fail.

## Built with

Next.js, React and TypeScript. PixiJS draws the stadium, PostgreSQL with Drizzle stores the data, Better Auth handles the login, and Vitest runs the tests.

## About the names and kits

Shooz is a fan project and is not connected to any club, player or league. The skins are tributes in pixel art and use no official logos.

Questions or problems: playshooz.game@gmail.com
