"use client";

import { Check } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  DISPLAY_NAME_MAX_LENGTH,
  DISPLAY_NAME_PATTERN,
  type AccountStartChoice,
  type AccountStatus,
} from "@/contracts/account";
import { SKIN_RARITIES, type SkinDefinition } from "@/contracts/skins";
import { ShoozIcon } from "@/components/shell/ShoozIcon";
import { amount } from "@/components/tabs/gachaText";
import { useDevicePixelRatio } from "@/components/tabs/LockerRoomCanvas";
import { Sheet } from "@/components/ui/Sheet";
import { SkinShirt } from "./SkinShirt";
import { CONFIRM_DELETE_PATH, errorCode, type AccountController } from "./useAccount";

const FINE_PRINT = "text-center text-xs text-fg-muted";
const TEXT_BUTTON =
  "tactile-press min-h-11 w-full rounded-control text-sm font-semibold text-fg-secondary hover:text-fg disabled:opacity-60";
const NO_CONNECTION = "The server could not be reached. Try again.";

const NAME_ERRORS: Readonly<Record<string, string>> = {
  NAME_TAKEN: "That name is taken. Try another one.",
  NAME_NOT_ALLOWED: "That name is not allowed. Try another one.",
  INVALID_DISPLAY_NAME: "Use 3 to 16 letters, digits or underscores.",
};

function longDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function ErrorText({ children }: { readonly children: ReactNode }) {
  return children ? (
    <p role="alert" className="text-sm font-semibold text-danger">
      {children}
    </p>
  ) : null;
}

function GoogleButton({ onPress }: { readonly onPress: () => Promise<void> }) {
  const [state, setState] = useState<"idle" | "opening" | "failed">("idle");
  return (
    <div className="grid gap-2">
      <button
        type="button"
        disabled={state === "opening"}
        onClick={() => {
          setState("opening");
          onPress().catch(() => setState("failed"));
        }}
        className="tactile-press inline-flex h-12 w-full items-center justify-center gap-3 rounded-control bg-white px-4 text-base font-semibold text-[#1f1f1f] disabled:opacity-80"
      >
        <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">
          <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
          <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
          <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
          <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
        </svg>
        {state === "opening" ? "Opening Google…" : "Continue with Google"}
      </button>
      <ErrorText>{state === "failed" ? "Sign-in does not work right now. Try again later." : null}</ErrorText>
    </div>
  );
}

function NameField({
  id,
  label,
  value,
  onChange,
  isFree = false,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** The server suggested this name, so nobody has it. */
  readonly isFree?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-sm font-semibold text-fg-secondary">
        {label}
      </label>
      <div className="flex gap-2">
        <span className="relative min-w-0 flex-1">
          <input
            id={id}
            type="text"
            value={value}
            maxLength={DISPLAY_NAME_MAX_LENGTH}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="done"
            onChange={(event) => onChange(event.target.value.trim())}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            className="h-11 w-full rounded-control border border-line-strong bg-canvas px-3 pr-10 text-base font-semibold text-fg focus-visible:outline-2 focus-visible:outline-focus"
          />
          {isFree ? (
            <Check className="pointer-events-none absolute top-3 right-3 h-5 w-5 text-emerald" strokeWidth={3} aria-hidden="true" />
          ) : null}
        </span>
        {children}
      </div>
    </div>
  );
}

type SetupStatus = Extract<AccountStatus, { readonly setupNeeded: true }>;

function SetupForm({
  status,
  skins,
  account,
}: {
  readonly status: SetupStatus;
  readonly skins: readonly SkinDefinition[];
  readonly account: AccountController;
}) {
  const { guest } = status;
  const dpr = useDevicePixelRatio();
  const [name, setName] = useState(status.suggestedDisplayName);
  const [busy, setBusy] = useState<AccountStartChoice | "name" | "leave" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The rarest first: that is what the player is afraid to lose.
  const owned = guest
    ? skins
        .filter((skin) => guest.ownedSkinIds.includes(skin.id))
        .sort((a, b) => SKIN_RARITIES.indexOf(b.rarity) - SKIN_RARITIES.indexOf(a.rarity))
    : [];
  const shown = owned.length > 5 ? owned.slice(0, 4) : owned;

  const run = async (step: NonNullable<typeof busy>, action: () => Promise<unknown>) => {
    setBusy(step);
    setError(null);
    try {
      await action();
    } catch (reason) {
      const code = errorCode(reason);
      // The guest was moved or removed in the meantime: ask again with what is there now.
      if (code === "GUEST_MOVED" || code === "GUEST_NOT_FOUND") await account.load();
      else setError(NAME_ERRORS[code] ?? NO_CONNECTION);
    }
    setBusy(null);
  };
  const start = (choice: AccountStartChoice) => {
    if (!DISPLAY_NAME_PATTERN.test(name)) {
      setError(NAME_ERRORS.INVALID_DISPLAY_NAME!);
      return;
    }
    void run(choice, () => account.start({ choice, displayName: name }));
  };

  return (
    <div className="grid gap-4">
      {guest ? (
        <div className="grid gap-3 rounded-control border border-line bg-raised p-3" data-testid="setup-collection">
          <ul className="flex flex-wrap gap-1.5" aria-label={`${owned.length} skins`}>
            {shown.map((skin) => (
              <SkinShirt key={skin.id} skin={skin} dpr={dpr} />
            ))}
            {owned.length > shown.length ? (
              <li className="grid min-w-10 place-items-center self-stretch border border-line px-2 font-semibold text-fg">
                +{owned.length - shown.length}
              </li>
            ) : null}
          </ul>
          <p className="tabular flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-fg-secondary">
            <span className="inline-flex items-center gap-1.5">
              <ShoozIcon className="h-4 w-4 shrink-0" />
              <span className="sr-only">Shooz Coins</span>
              <span className="font-display text-display-1 text-coin">{amount(guest.shoozCoins)}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              Shards <span className="font-display text-display-1 text-shard">{amount(guest.jerseyShards)}</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              Tickets <span className="font-display text-display-1 text-gold">{amount(guest.gachaTickets)}</span>
            </span>
          </p>
        </div>
      ) : null}

      <div className="grid gap-1.5">
        <NameField
          id="shooz-player-name"
          label="Your player name"
          value={name}
          onChange={setName}
          isFree={name === status.suggestedDisplayName}
        >
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              void run("name", async () => {
                const next = await account.load();
                if (next?.signedIn && next.setupNeeded) setName(next.suggestedDisplayName);
                else if (!next) throw new Error("No new name.");
              })
            }
            aria-label="Suggest another name"
            className="tactile-press h-11 rounded-control border border-line-strong bg-raised px-3.5 text-sm font-semibold text-fg disabled:opacity-60"
          >
            Another
          </button>
        </NameField>
        <p className="text-xs text-fg-muted">
          3 to 16 letters, digits or underscores. You can change it once every 30 days.
        </p>
        <ErrorText>{error}</ErrorText>
      </div>

      <div className="grid gap-2.5">
        <button type="button" disabled={busy !== null} onClick={() => start(guest ? "bring" : "fresh")} className="btn btn-primary h-12 w-full">
          <span className="btn-face px-4 text-base">
            {guest ? (busy === "bring" ? "Moving…" : "Bring it") : busy === "fresh" ? "Starting…" : "Start playing"}
          </span>
        </button>
        {guest ? (
          <button type="button" disabled={busy !== null} onClick={() => start("fresh")} className="btn btn-secondary h-12 w-full">
            <span className="btn-face px-4 text-base">{busy === "fresh" ? "Starting…" : "Start fresh"}</span>
          </button>
        ) : null}
        {guest ? (
          <p className={FINE_PRINT}>
            Start fresh leaves these skins on this device. They are back when you sign out.
          </p>
        ) : null}
        <button type="button" disabled={busy !== null} onClick={() => void run("leave", account.signOut)} className={TEXT_BUTTON}>
          Not now, sign out
        </button>
      </div>
    </div>
  );
}

/** The questions around signing in. At most one is open. */
export function AccountSheets({
  account,
  skins,
}: {
  readonly account: AccountController;
  readonly skins: readonly SkinDefinition[];
}) {
  const { sheet, status } = account;
  const [leaveFailed, setLeaveFailed] = useState(false);
  if (!sheet) return null;

  if (sheet.kind === "sign-in") {
    return (
      <Sheet open title="Save your collection" subtitle="Sign in and your skins and coins are safe." onClose={account.closeSheet}>
        <div className="grid gap-4">
          {sheet.error ? <ErrorText>{sheet.error}</ErrorText> : null}
          <ul className="grid gap-2.5 text-[0.9375rem] leading-snug text-fg">
            {[
              "Play on your phone and your computer with the same collection.",
              "Nothing is lost when this browser is cleared.",
              "You keep playing for free. No password needed.",
            ].map((line) => (
              <li key={line} className="flex gap-3">
                <i aria-hidden="true" className="mt-1.5 ml-1.5 h-2 w-2 shrink-0 bg-emerald" />
                {line}
              </li>
            ))}
          </ul>
          <div className="grid gap-1">
            <GoogleButton onPress={() => account.signIn()} />
            <button type="button" onClick={account.closeSheet} className={TEXT_BUTTON}>
              Not now
            </button>
            <p className={FINE_PRINT}>
              We keep your Google account number and email. Not your name or photo.{" "}
              <a href="/privacy" className="inline-block py-1 text-fg-secondary underline underline-offset-2">
                Privacy
              </a>
            </p>
          </div>
        </div>
      </Sheet>
    );
  }

  if (sheet.kind === "setup") {
    if (!status?.signedIn || !status.setupNeeded) return null;
    return (
      <Sheet
        open
        wide
        title={status.guest ? "Bring your collection?" : "Choose your name"}
        subtitle={
          status.guest
            ? "This device has skins and coins from playing as a guest."
            : "This is how you are called in the game."
        }
      >
        <SetupForm status={status} skins={skins} account={account} />
      </Sheet>
    );
  }

  if (sheet.kind === "again") {
    return (
      <Sheet
        open
        title="Sign in again"
        subtitle={`Your session has ended. Sign in to go on with ${account.displayName ?? "your collection"}.`}
      >
        <div className="grid gap-1">
          <GoogleButton onPress={() => account.signIn()} />
          <button
            type="button"
            onClick={() => {
              setLeaveFailed(false);
              account.signOut().catch(() => setLeaveFailed(true));
            }}
            className={TEXT_BUTTON}
          >
            Play as a guest
          </button>
          <ErrorText>{leaveFailed ? NO_CONNECTION : null}</ErrorText>
        </div>
      </Sheet>
    );
  }

  if (sheet.kind === "name") return <ChangeNameSheet account={account} onClose={account.closeSheet} />;
  if (sheet.kind === "delete") return <DeleteAccountSheet account={account} onClose={account.closeSheet} />;

  return (
    <Sheet open title="Player changed" subtitle="Another tab of this browser signed in or out.">
      <button type="button" onClick={account.reload} className="btn btn-primary h-12 w-full">
        <span className="btn-face px-4 text-base">Continue</span>
      </button>
    </Sheet>
  );
}

function ChangeNameSheet({
  account,
  onClose,
}: {
  readonly account: AccountController;
  readonly onClose: () => void;
}) {
  const [name, setName] = useState(account.displayName ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nextChange = account.nextNameChangeAtIso;

  // The server only sends a date that is still to come.
  if (nextChange && !busy) {
    return (
      <Sheet open title="Change name" subtitle={`You can change it again on ${longDate(nextChange)}.`} onClose={onClose}>
        <button type="button" onClick={onClose} className="btn btn-primary h-12 w-full">
          <span className="btn-face px-4 text-base">OK</span>
        </button>
      </Sheet>
    );
  }

  const save = async () => {
    if (!DISPLAY_NAME_PATTERN.test(name)) {
      setError(NAME_ERRORS.INVALID_DISPLAY_NAME!);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await account.changeName(name);
      onClose();
    } catch (reason) {
      const code = errorCode(reason);
      setError(code === "NAME_CHANGE_TOO_SOON" ? "You can change your name once every 30 days." : (NAME_ERRORS[code] ?? NO_CONNECTION));
      setBusy(false);
    }
  };

  return (
    <Sheet open title="Change name" subtitle="You can do this once every 30 days." onClose={onClose}>
      <div className="grid gap-4">
        <div className="grid gap-1.5">
          <NameField id="shooz-new-name" label="New name" value={name} onChange={setName} />
          <p className="text-xs text-fg-muted">3 to 16 letters, digits or underscores.</p>
          <ErrorText>{error}</ErrorText>
        </div>
        <button
          type="button"
          disabled={busy || name === account.displayName}
          onClick={() => void save()}
          className="btn btn-primary h-12 w-full"
        >
          <span className="btn-face px-4 text-base">{busy ? "Saving…" : "Save name"}</span>
        </button>
      </div>
    </Sheet>
  );
}

function DeleteAccountSheet({
  account,
  onClose,
}: {
  readonly account: AccountController;
  readonly onClose: () => void;
}) {
  const name = account.displayName ?? "";
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signInFirst, setSignInFirst] = useState(false);

  if (signInFirst) {
    return (
      <Sheet open title="Sign in again first" subtitle="Your last sign-in was more than a day ago. After it you come back to this question." onClose={onClose}>
        <GoogleButton onPress={() => account.signIn(CONFIRM_DELETE_PATH)} />
      </Sheet>
    );
  }

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await account.deleteAccount(typed);
    } catch (reason) {
      const code = errorCode(reason);
      if (code === "RECENT_SIGN_IN_NEEDED") setSignInFirst(true);
      else setError(code === "DISPLAY_NAME_MISMATCH" ? "That is not your current name." : NO_CONNECTION);
      setBusy(false);
    }
  };

  return (
    <Sheet
      open
      title="Delete account?"
      subtitle="This removes your name, skins, coins and results at once. It cannot be undone."
      onClose={onClose}
    >
      <div className="grid gap-4">
        <div className="grid gap-1.5">
          <NameField id="shooz-delete-name" label={`Type ${name} to confirm`} value={typed} onChange={setTyped} />
          <ErrorText>{error}</ErrorText>
        </div>
        <div className="grid gap-2.5">
          <button type="button" onClick={onClose} className="btn btn-primary h-12 w-full">
            <span className="btn-face px-4 text-base">Keep my account</span>
          </button>
          <button
            type="button"
            disabled={busy || typed.toLowerCase() !== name.toLowerCase()}
            onClick={() => void remove()}
            className="btn btn-secondary btn-danger h-12 w-full"
          >
            <span className="btn-face px-4 text-base">{busy ? "Deleting…" : "Delete account"}</span>
          </button>
        </div>
      </div>
    </Sheet>
  );
}
