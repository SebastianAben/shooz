import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Privacy — Shooz",
};

function Part({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="grid gap-2">
      <h2 className="text-lg font-semibold text-fg">{title}</h2>
      {children}
    </section>
  );
}

const LIST = "grid list-disc gap-1.5 pl-5";

export default function PrivacyPage() {
  return (
    <main className="h-dvh overflow-y-auto overscroll-contain px-[max(1rem,env(safe-area-inset-left))] py-6">
      <article className="mx-auto grid max-w-[640px] gap-6 pb-[env(safe-area-inset-bottom)] text-base leading-relaxed text-fg-secondary">
        <header className="grid justify-items-start gap-4">
          <Link href="/" className="tactile-press inline-flex h-11 items-center rounded-control border border-line-strong bg-raised px-4 text-sm font-semibold text-fg">
            Back to the game
          </Link>
          <h1 className="font-display text-display-2 text-gold">Privacy</h1>
          <p>What Shooz keeps about you, and how to remove it.</p>
        </header>

        <Part title="When you play as a guest">
          <ul className={LIST}>
            <li>Your browser gets a random number. The server keeps your coins, skins and matches under it.</li>
            <li>We do not know who you are.</li>
            <li>Guests who have not played for 400 days can be removed.</li>
          </ul>
        </Part>

        <Part title="When you sign in with Google">
          <ul className={LIST}>
            <li>We keep your Google account number, your email address and the times you signed in.</li>
            <li>We do not ask Google for your name or photo, and we do not keep them.</li>
            <li>Your email is used to recognise your account. Other players never see it, and we do not send it to anyone.</li>
            <li>You choose your own player name. Other players see it on the leaderboards, so do not use your real name if you want to stay unknown.</li>
            <li>The leaderboards show your player name, your skin, your division and the numbers of your matches, such as points and correct answers, to everybody.</li>
          </ul>
        </Part>

        <Part title="Cookies and browser storage">
          <ul className={LIST}>
            <li>They keep you signed in, remember your guest number and your sound, theme and motion settings, and keep a copy of your last balance and results.</li>
            <li>There are no advertising or tracking cookies.</li>
            <li>Cloudflare also counts visits for us: the page, the site you came from, country, browser and loading speed. It uses no cookies for this.</li>
          </ul>
        </Part>

        <Part title="Your internet address">
          <ul className={LIST}>
            <li>The game looks at it for at most a minute, to stop floods of requests. It is never saved with your account or your matches.</li>
            <li>Cloudflare, the company that carries our traffic, sees it too, and it can be in the technical log of our server.</li>
          </ul>
        </Part>

        <Part title="Deleting your account">
          <ul className={LIST}>
            <li>Open your profile and choose Delete account. Your email, Google number, name, skins, coins, results, rating and division are removed at once.</li>
            <li>We keep how often each answer was given by all players together. That count does not say who gave it.</li>
          </ul>
        </Part>

        <Part title="Questions">
          <p>
            Ask us anything about your data:{" "}
            <a href="mailto:playshooz.game@gmail.com" className="inline-block py-1 text-fg underline underline-offset-2 [overflow-wrap:anywhere]">
              playshooz.game@gmail.com
            </a>
          </p>
        </Part>
      </article>
    </main>
  );
}
