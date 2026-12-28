import type { GoalTier } from "./game";
import type { RankedDivision } from "./leaderboard";

export const PLAYER_TAG_HEADER = "x-shooz-player-tag" as const;

export type IdentityEventCode =
  | "PLAYER_CHANGED"
  | "SIGN_IN_AGAIN"
  | "GUEST_MOVED"
  | "ACCOUNT_SETUP_NEEDED";

export interface IdentityEvent {
  readonly code: IdentityEventCode;
  readonly message?: string;
}

export interface GuestPreview {
  readonly shoozCoins: number;
  readonly gachaTickets: number;
  readonly jerseyShards: number;
  readonly ownedSkinIds: readonly string[];
  readonly equippedSkinId: string;
}

export type AccountStatus =
  | {
      readonly accountsEnabled: false;
      readonly signedIn: false;
    }
  | {
      readonly accountsEnabled: true;
      readonly signedIn: false;
    }
  | {
      readonly accountsEnabled: true;
      readonly signedIn: true;
      readonly setupNeeded: true;
      readonly suggestedDisplayName: string;
      readonly guest: GuestPreview | null;
    }
  | {
      readonly accountsEnabled: true;
      readonly signedIn: true;
      readonly setupNeeded: false;
      readonly displayName: string | null;
      readonly nextNameChangeAtIso: string | null;
    };

/** The form of a player name. The server also refuses rude and reserved words. */
export const DISPLAY_NAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/;
export const DISPLAY_NAME_MAX_LENGTH = 16;

/** The player's Ranked ladder summary on their profile. */
export interface AccountProfileRanked {
  readonly rating: number;
  readonly division: RankedDivision;
  readonly bestDivision: RankedDivision;
  readonly matchesPlayed: number;
  /** Rewarded weeks per division. */
  readonly badges: readonly { readonly division: RankedDivision; readonly weeks: number }[];
}

/** The numbers on the player's own profile. All of them are counted by the server. */
export interface AccountProfile {
  readonly playingSinceIso: string;
  readonly streak: { readonly current: number; readonly best: number };
  readonly matchesPlayed: number;
  /** Null until the first finished match of that mode. */
  readonly bestDailyScore: number | null;
  readonly bestCasualScore: number | null;
  readonly goals: Readonly<Record<GoalTier, number>>;
  /** Null before the first finished Ranked match. */
  readonly ranked: AccountProfileRanked | null;
}

export type AccountStartChoice = "bring" | "fresh";

export interface StartAccountInput {
  readonly choice: AccountStartChoice;
  readonly displayName: string;
}

export interface StartAccountResult {
  readonly ok: true;
  readonly choice: AccountStartChoice;
  readonly displayName: string;
}

export interface ChangeDisplayNameResult {
  readonly ok: true;
  readonly displayName: string;
  readonly nextNameChangeAtIso: string;
}

export interface DeleteAccountInput {
  readonly displayName?: string;
}

export interface AccountRepository {
  getAccount(): Promise<AccountStatus>;
  getProfile(): Promise<AccountProfile>;
  startGoogleSignIn(returnPath?: string): Promise<string>;
  start(input: StartAccountInput): Promise<StartAccountResult>;
  changeName(displayName: string): Promise<ChangeDisplayNameResult>;
  signOut(): Promise<void>;
  signOutEverywhere(): Promise<void>;
  deleteAccount(input?: DeleteAccountInput): Promise<void>;
}
