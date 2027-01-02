# PB16: releasing Shooz on the home server

> Status on 2 January 2027: both sites run on the home server, first release `release-20270102-1`. Every further step on the server, in Cloudflare, in Nginx Proxy Manager, or in Google needs the owner's permission.

```text
player -> Cloudflare -> tunnel -> Nginx Proxy Manager -> 172.17.0.1:4400 -> app -> db (PostgreSQL 17)
                                                                            backup, once a day
```

| File | What it is |
| --- | --- |
| `Dockerfile` | One image with the game, the pictures, the migrations and the server tools |
| `deploy/home-server/docker-compose.server.yml` | `db`, `migrate`, `app`, `backup` |
| `deploy/home-server/.env.server.example` | Every setting. The filled-in copy stays on the server |
| `scripts/deploy-home-server.sh` | Backup, migration, new version, health check; puts the old version back when the new one is not healthy |
| `scripts/pick-release.sh` | Chooses the version for players: only one that already ran on the test site |
| `scripts/restore-home-server.sh` | Puts a backup back |
| `.github/workflows/check.yml` | Every push to `main`: tests, image, test site |
| `.github/workflows/release.yml` | Only by hand: the version from the test site to the players, or back |

## 1. Before the first release

1. **Done on 31 December 2026: two repositories.** `shooz-private` is for work, the image and the runner. `shooz` is public and has the same code and history without the questions, the answers and the notes about them (`scripts/public-copy/hidden.txt`). `scripts/public-copy/publish.sh` updates the public one and refuses when it still finds a question; `--check` only looks. The image contains the answers, so its GHCR package must stay private, and the runner must never belong to the public repository: a stranger's pull request could try to run on it.
2. **Address, decided by the owner on 31 December 2026: `shooz.albern.space`.** It becomes `BETTER_AUTH_URL`. Changing it later signs everybody out and makes guests lose their device's collection, because browser storage belongs to one address.
3. **Make a new Google client**, signed in as `playshooz.game@gmail.com` (the game's own account, so the owner's address never shows) (Google Cloud Console, APIs & Services, Credentials, OAuth client ID, Web application). Redirect address: `https://shooz.albern.space/api/auth/callback/google`. On the consent screen choose External, add the address of `/privacy`, use only the scopes `openid` and `email`, and publish the app. In "Testing" only listed test users can sign in.
   The test site needs a client of its own in the same project, `Shooz test`, with `https://shooz-test.albern.space/api/auth/callback/google`.
4. **Done on 31 December 2026:** the owner approved `/privacy`; its contact is `playshooz.game@gmail.com`.

## 2. First setup on the server

Two sites on one server, each with its own folder, settings, passwords and database:

| | Test site | Players |
| --- | --- | --- |
| Folder | `<base>/shooz/test` | `<base>/shooz/main` |
| Address | `shooz-test.albern.space` | `shooz.albern.space` |
| `COMPOSE_PROJECT_NAME` | `shooz-test` | `shooz-main` |
| `APP_PORT` | `4401` | `4400` |
| GitHub variable | `SHOOZ_TEST_DIR` | `SHOOZ_MAIN_DIR` |

For each of them:

```bash
mkdir -p <folder> && cd <folder>
# copy .env.server.example here; the workflows bring the other files
cp .env.server.example .env.server && chmod 600 .env.server
openssl rand -hex 32   # once for POSTGRES_PASSWORD, once more for BETTER_AUTH_SECRET
```

Fill in `.env.server`. Check that the ports are free: `ss -ltn | grep -E '440[01]'`.

**GitHub runner:** install a runner for `shooz-private` with the label `shooz-server`, as a user that may use Docker (here a user service without sudo: `systemctl --user status actions-runner-shooz`), and set the two variables above to the folders. Without `SHOOZ_TEST_DIR` the test site step is skipped. Moving to another server means: a runner there, and the variables.

**Test site only for the owner:** a Cloudflare Access rule on `shooz-test.albern.space` that lets in only the owner's email.

**Nginx Proxy Manager:** a proxy host with the address, scheme `http`, host `172.17.0.1`, port `4400`. Do not turn on "Cache Assets": the game sets its own times.

**Cloudflare:** a public hostname in the tunnel that points to Nginx Proxy Manager, as for the other projects, and "Always Use HTTPS" on. Never an `A` record to a local address. Do not add a cache rule for HTML or `/api`.

The port listens only on the Docker bridge, so nobody can go around Cloudflare and invent the `cf-connecting-ip` header, which the request limits trust.

## 3. Releasing

1. **Push to `main`.** `check.yml` runs typecheck, lint and all tests with PostgreSQL, builds one image, installs it once on an empty server inside GitHub, and puts it on the test site. Notes (`*.md`, `docs/`, `.agent/`) do not start it. It stops when strangers could download the image.
2. **Try it** on `shooz-test.albern.space`, on a phone.
3. **Release:** GitHub, Actions, Release to players, Run workflow, `release`. It takes the version that is on the test site at that moment, or the commit you type, as long as it has been there. Nothing is built again. When it is done the commit gets a tag `release-<date>-<number>`.

The script makes a backup, runs the migrations while the old version still runs, then starts the new version and waits until `/api/health` answers. When a migration fails, the old version keeps running. When the new version is not healthy, the script puts the old one back.

**An urgent fix while `main` holds unfinished work:** a branch from the last `release-` tag, the fix, Run workflow of Check and test site on that branch, try it, release, then bring the fix to `main` and remove the branch.

By hand on the server, after `docker login ghcr.io` with a token that may read packages: `./deploy-home-server.sh ghcr.io/sebastianaben/shooz:sha-<full commit>`.

**Look at it afterwards:** `https://<address>/api/health` says `{"ok":true}`; play one Casual match on a phone; sign in with Google, sign out; `/animation-lab` says 404.

The first start fills in the questions by itself. Pictures under `/art` stay in a browser for up to an hour, and an old copy may show once more after that. A changed picture that must show at once needs a new file name.

## 4. Going back

GitHub, Actions, Release to players, Run workflow, `go back`. It installs the version that the players had before this one. By hand: `releases.log` in the folder lists every version that ran well; give one to `./deploy-home-server.sh`.

This brings the old program back, not the old database. If the new version changed the database in a way the old one cannot read, also restore the backup from just before. Everything played since then is lost.

```bash
./restore-home-server.sh backups/before-deploy-<time>.dump
```

It reads the whole backup into a new database first, so a wrong or broken file changes nothing. The replaced database stays on the server under another name until somebody removes it.

## 5. Everyday work

```bash
dc() { docker compose --env-file .env.server -f docker-compose.server.yml "$@"; }
```

| Job | How |
| --- | --- |
| Close the Ranked week, give rewards | By itself |
| Remove guests after 400 days | By itself, once a day |
| Backup | By itself, once a day, kept 14 days in `backups/` on the same disk; the copies from just before a release 90 days. Copy them somewhere else now and then |
| Rename a player | `dc run --rm --no-deps app node tools/tools.mjs account-rename <old> <new>` |
| Look at the log | `dc logs --tail 100 app`. Unexpected errors start with `[api]` |
| Sign everybody out | A new `BETTER_AUTH_SECRET`, then deploy again |

Request limits per visitor and minute: 20 logins, 60 returns from Google, 60 new matches, 600 other changes (`src/server/security/rateLimit.ts`).
