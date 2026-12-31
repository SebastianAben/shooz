import Link from "next/link";

export default function NotFound() {
  return (
    <main className="grid min-h-dvh place-content-center justify-items-center gap-4 px-4 text-center">
      <h1 className="font-display text-display-2 text-gold">Off target</h1>
      <p className="text-base text-fg-secondary">This page does not exist.</p>
      <Link href="/" className="tactile-press inline-flex h-11 items-center rounded-control border border-line-strong bg-raised px-4 text-sm font-semibold text-fg">
        Back to the game
      </Link>
    </main>
  );
}
