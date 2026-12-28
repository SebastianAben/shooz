import {
  PLAYER_TAG_HEADER,
  type AccountProfile,
  type AccountRepository,
  type AccountStatus,
  type ChangeDisplayNameResult,
  type DeleteAccountInput,
  type StartAccountInput,
  type StartAccountResult,
} from "@/contracts/account";
import { getDeviceId, rotateDeviceId } from "@/repositories/local/deviceId";
import { createSafeLocalStorage, type KeyValueStore } from "@/repositories/local/storage";
import {
  ApiRequestError,
  apiRequest,
  clearApiMatchSessionBridge,
  getDefaultApiSessionBridge,
  type ApiClientOptions,
  type ApiMatchSessionBridge,
} from "./apiClient";
import {
  clearPlayerBrowserData,
  readStoredPlayerTag,
  setCurrentPlayerTag,
  writeStoredPlayerTag,
} from "./clientIdentity";

export interface ApiAccountRepositoryOptions extends ApiClientOptions {
  readonly store?: KeyValueStore;
  readonly bridge?: ApiMatchSessionBridge;
  readonly deviceId?: () => string | null;
  readonly rotateDeviceId?: () => string | null;
}

export function createApiAccountRepository(
  options: ApiAccountRepositoryOptions = {}
): AccountRepository {
  const store = options.store ?? createSafeLocalStorage();
  const bridge = options.bridge ?? getDefaultApiSessionBridge();
  const deviceId = options.deviceId ?? (() => getDeviceId(store));
  const rotateId =
    options.rotateDeviceId ?? (() => rotateDeviceId(store));

  function clearBrowserState(): void {
    clearPlayerBrowserData({
      store,
      onClearMemory: () => clearApiMatchSessionBridge(bridge),
    });
  }

  return {
    async getAccount(): Promise<AccountStatus> {
      const guestId = deviceId();
      let responseTag: string | null = null;
      const status = await apiRequest<AccountStatus>(
        "/api/account",
        {
          method: "GET",
          headers: guestId ? { "x-shooz-client-id": guestId } : undefined,
        },
        options,
        (response) => {
          responseTag = response.headers.get(PLAYER_TAG_HEADER)?.trim() || null;
        },
        { observePlayerTag: false }
      );

      // Non-bring login to an existing account: wipe previous guest/player local data before adopting tag.
      if (status.signedIn && !status.setupNeeded && responseTag) {
        const storedTag = readStoredPlayerTag(store);
        if (storedTag !== responseTag) {
          clearBrowserState();
        }
        setCurrentPlayerTag(responseTag);
        writeStoredPlayerTag(responseTag, store);
      } else if (!status.signedIn && responseTag) {
        setCurrentPlayerTag(responseTag);
        if (readStoredPlayerTag(store) === null) {
          writeStoredPlayerTag(responseTag, store);
        }
      }

      return status;
    },

    async getProfile(): Promise<AccountProfile> {
      return await apiRequest<AccountProfile>(
        "/api/account/profile",
        { method: "GET" },
        options
      );
    },

    async startGoogleSignIn(returnPath = "/"): Promise<string> {
      const response = await apiRequest<{ readonly url?: unknown }>(
        "/api/auth/sign-in/social",
        {
          method: "POST",
          body: JSON.stringify({
            provider: "google",
            callbackURL: returnPath,
            disableRedirect: true,
          }),
        },
        options,
        undefined,
        { sendPlayerTag: false, observePlayerTag: false }
      );
      if (typeof response.url !== "string" || response.url.length === 0) {
        throw new ApiRequestError(
          503,
          "SIGN_IN_UNAVAILABLE",
          "Sign-in URL was not returned by the server."
        );
      }
      return response.url;
    },

    async start(input: StartAccountInput): Promise<StartAccountResult> {
      const guestId = deviceId();
      let responseTag: string | null = null;
      const result = await apiRequest<StartAccountResult>(
        "/api/account/start",
        {
          method: "POST",
          headers: guestId ? { "x-shooz-client-id": guestId } : undefined,
          body: JSON.stringify({
            choice: input.choice,
            displayName: input.displayName,
          }),
        },
        options,
        (response) => {
          responseTag = response.headers.get(PLAYER_TAG_HEADER)?.trim() || null;
        },
        { sendPlayerTag: false, observePlayerTag: false }
      );

      if (result.choice === "bring") {
        // Guest id moved to account; browser rotates to a fresh guest id while openPull & cache stay.
        rotateId();
      } else {
        // Fresh start: wipe guest local data so none of it is shown as the account's.
        clearBrowserState();
      }

      if (responseTag) {
        setCurrentPlayerTag(responseTag);
        writeStoredPlayerTag(responseTag, store);
      }

      return result;
    },

    async changeName(displayName: string): Promise<ChangeDisplayNameResult> {
      return await apiRequest<ChangeDisplayNameResult>(
        "/api/account/name",
        {
          method: "POST",
          body: JSON.stringify({ displayName }),
        },
        options
      );
    },

    async signOut(): Promise<void> {
      // Must reach the server first; if offline/failed, throw without pretending sign-out worked.
      await apiRequest<unknown>(
        "/api/auth/sign-out",
        { method: "POST" },
        options,
        undefined,
        { sendPlayerTag: false, observePlayerTag: false }
      );
      clearBrowserState();
    },

    async signOutEverywhere(): Promise<void> {
      await apiRequest<{ readonly ok: true }>(
        "/api/account/sign-out-everywhere",
        { method: "POST" },
        options,
        undefined,
        { sendPlayerTag: false, observePlayerTag: false }
      );
      clearBrowserState();
    },

    async deleteAccount(input?: DeleteAccountInput): Promise<void> {
      await apiRequest<{ readonly ok: true }>(
        "/api/account/delete",
        {
          method: "POST",
          body: JSON.stringify(
            input?.displayName !== undefined
              ? { displayName: input.displayName }
              : {}
          ),
        },
        options,
        undefined,
        { observePlayerTag: false }
      );
      clearBrowserState();
    },
  };
}

export function signOut(options?: ApiAccountRepositoryOptions): Promise<void> {
  return createApiAccountRepository(options).signOut();
}

export function signOutEverywhere(
  options?: ApiAccountRepositoryOptions
): Promise<void> {
  return createApiAccountRepository(options).signOutEverywhere();
}
