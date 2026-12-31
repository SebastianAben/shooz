"use client";

/** Shown when the game itself breaks. A full reload is the safe way back: the server keeps the match. */
export default function GameError() {
  return (
    <main className="grid min-h-dvh place-content-center justify-items-center gap-4 px-4 text-center">
      <h1 className="font-display text-display-2 text-gold">Something went wrong</h1>
      <p className="text-base text-fg-secondary">Your coins and skins are safe. Load the game again to go on.</p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="tactile-press inline-flex h-11 items-center rounded-control border border-line-strong bg-raised px-4 text-sm font-semibold text-fg"
      >
        Load again
      </button>
    </main>
  );
}
