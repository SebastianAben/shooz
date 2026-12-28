export const PLAYER_TAG_HEADER = "x-fk-player-tag" as const;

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
  readonly krillCoins: number;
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
  startGoogleSignIn(returnPath?: string): Promise<string>;
  start(input: StartAccountInput): Promise<StartAccountResult>;
  changeName(displayName: string): Promise<ChangeDisplayNameResult>;
  signOut(): Promise<void>;
  signOutEverywhere(): Promise<void>;
  deleteAccount(input?: DeleteAccountInput): Promise<void>;
}
