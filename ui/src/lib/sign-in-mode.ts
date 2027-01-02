import { useEffect, useState } from "react";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";
import { getPlayerOneAuthUrl } from "@/gateway/settings";
import { usesPlatformSignIn } from "@/lib/platform-sign-in";

/** How this installation signs people in: its own passwords, or Player One accounts through the platform. */
export type SignInMode = "password" | "platform";

/** Where a platform-signed-in person manages their account and instances. */
export const PLAYER_ONE_DASHBOARD_URL = "https://dashboard.1p.dev";

let signInModeLoad: Promise<SignInMode> | null = null;
let resolvedSignInMode: SignInMode | null = null;

/**
 * How this installation signs people in, read once per page from the public
 * gateway status. An answer without the sign-in methods (the runtime could not
 * be reached) is not kept, so the next caller asks again.
 */
export function loadSignInMode(): Promise<SignInMode> {
  signInModeLoad ??= createPlayerOneAuthApi(getPlayerOneAuthUrl(), () => "")
    .gatewayStatus()
    .then((status) => {
      if (!status.signIn) {
        signInModeLoad = null;
        return "password";
      }
      const mode: SignInMode = usesPlatformSignIn(status.signIn) ? "platform" : "password";
      resolvedSignInMode = mode;
      return mode;
    });
  return signInModeLoad;
}

/** The sign-in mode, read when the component mounts; null until it is known. */
export function useSignInMode(): SignInMode | null {
  const [mode, setMode] = useState<SignInMode | null>(resolvedSignInMode);
  useEffect(() => {
    let live = true;
    void loadSignInMode().then((loaded) => {
      if (live) setMode(loaded);
    });
    return () => {
      live = false;
    };
  }, []);
  return mode;
}

/** Test seam: forget the sign-in mode read for this page. */
export function resetSignInModeForTests(): void {
  signInModeLoad = null;
  resolvedSignInMode = null;
}
