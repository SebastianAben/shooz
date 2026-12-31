import { cookies } from "next/headers";
import { ShoozShell } from "@/components/shell/ShoozShell";
import { getAuthConfig } from "@/server/auth/config";
import { devToolsAllowed } from "@/server/devTools";
import {
  MOTION_COOKIE_NAME,
  THEME_COOKIE_NAME,
  resolveInitialMotionPreference,
  resolveInitialTheme,
} from "@/ui/theme";

export default async function HomePage() {
  const cookieStore = await cookies();
  const requestTime = new Date();
  const initialTheme = resolveInitialTheme(
    cookieStore.get(THEME_COOKIE_NAME)?.value,
    requestTime
  );
  const initialMotionPreference = resolveInitialMotionPreference(
    cookieStore.get(MOTION_COOKIE_NAME)?.value
  );

  return (
    <ShoozShell
      initialTheme={initialTheme}
      initialMotionPreference={initialMotionPreference}
      initialUtcNowMs={requestTime.getTime()}
      accountsEnabled={getAuthConfig().enabled}
      devTools={devToolsAllowed()}
    />
  );
}
