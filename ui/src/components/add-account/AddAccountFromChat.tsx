import { createContext, Suspense, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Plug2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { ONBOARDING_SESSION_KEY } from "@/lib/onboardingSession";
import type { AddAccountOpening } from "./AddAccountDialog";

const AddAccountDialog = lazyWithRetry(() =>
  import("./AddAccountDialog").then((module) => ({ default: module.AddAccountDialog })),
);

/** The card action that opens the window (the runtime's `OPEN_ADD_ACCOUNT_ACTION`, `ui-cards/types.ts`). */
export const OPEN_ADD_ACCOUNT_ACTION = "open_add_account";

const CHOOSE: AddAccountOpening = { step: "choose" };

export interface AddAccountFromChat {
  /** Whether this connection may add accounts; unknown until the runtime has answered. */
  allowed: boolean | undefined;
  /** The welcome chat of somebody whose only AI is the free trial. */
  offerInCorner: boolean;
  isOpen: boolean;
  open: () => void;
  /** Ask the runtime: may this connection add accounts, and has this chat still to hear of one it connected. */
  ask: () => void;
}

const AddAccountFromChatContext = createContext<AddAccountFromChat | null>(null);

// eslint-disable-next-line react-refresh/only-export-components -- the provider's own hook
export function useAddAccountFromChat(): AddAccountFromChat | null {
  return useContext(AddAccountFromChatContext);
}

/**
 * The Add account window over one chat, for the buttons that open it: a card's, and the one at the top right of the
 * welcome. The page only says when the window opens and closes. Whether an account was connected, and whether the chat
 * is told, is the runtime's to know (`onboarding.ownAccount`).
 */
export function AddAccountFromChatProvider({
  sessionKey,
  readOnly,
  children,
}: {
  sessionKey: string | undefined;
  readOnly: boolean;
  children: ReactNode;
}) {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [isOpen, setIsOpen] = useState(false);
  // Downloaded with the first opening, then kept, so the window closes as it does everywhere else.
  const [wanted, setWanted] = useState(false);
  const [allowed, setAllowed] = useState<boolean | undefined>(undefined);
  const [freeTrial, setFreeTrial] = useState(false);
  const usable = Boolean(sessionKey) && !readOnly;
  const isWelcome = usable && sessionKey === ONBOARDING_SESSION_KEY;

  const request = useCallback(
    (opening: boolean) => {
      if (!usable) return;
      gateway.request("onboarding.ownAccount", { sessionKey, ...(opening ? { opening } : {}) }).then(
        (res) => {
          const payload = res.payload as { freeTrial?: unknown; error?: unknown } | undefined;
          if (res.ok) {
            setAllowed(true);
            setFreeTrial(payload?.freeTrial === true);
          } else if (payload?.error === "owner_only") {
            setAllowed(false);
          }
        },
        () => {
          // Not reached: the next opening, closing or reconnect asks again.
        },
      );
    },
    [gateway, sessionKey, usable],
  );
  const ask = useCallback(() => request(false), [request]);

  // The welcome chat asks as it opens, so an account connected before a reload is still heard of.
  useEffect(() => {
    if (isWelcome && status === "connected") ask();
  }, [isWelcome, status, ask]);

  const open = useCallback(() => {
    request(true);
    setWanted(true);
    setIsOpen(true);
  }, [request]);

  const value = useMemo<AddAccountFromChat>(
    () => ({ allowed: usable ? allowed : false, offerInCorner: isWelcome && freeTrial, isOpen, open, ask }),
    [usable, allowed, isWelcome, freeTrial, isOpen, open, ask],
  );

  return (
    <AddAccountFromChatContext.Provider value={value}>
      {children}
      {wanted ? (
        <Suspense fallback={null}>
          <AddAccountDialog
            open={isOpen}
            opensOn={CHOOSE}
            onClose={() => {
              setIsOpen(false);
              ask();
            }}
            onAdded={ask}
          />
        </Suspense>
      ) : null}
    </AddAccountFromChatContext.Provider>
  );
}

/** "Add AI account" at the top right of the welcome: the setup screen, and its chat in the app. */
export function AddAiAccountButton() {
  const addAccount = useAddAccountFromChat();
  if (!addAccount || addAccount.allowed === false) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="pointer-events-auto h-8 gap-1.5 bg-background/95 px-3 text-xs shadow-sm backdrop-blur"
      aria-haspopup="dialog"
      aria-expanded={addAccount.isOpen}
      onClick={addAccount.open}
    >
      <Plug2 className="h-3.5 w-3.5" aria-hidden="true" />
      Add AI account
    </Button>
  );
}
