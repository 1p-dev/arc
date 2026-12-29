import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ChevronLeft, Globe, X } from "lucide-react";
import { toast } from "sonner";
import { QuietScroller } from "@/components/QuietScroller";
import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { ProviderLogo } from "@/components/ProviderLogo";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { MemoriesLeftOnOldKey } from "@/components/memory-providers/MemoriesLeftOnOldKey";
import { MemoryAccountForm } from "@/components/memory-providers/MemoryAccountForm";
import { MemoryLastStep } from "@/components/memory-providers/MemoryLastStep";
import { MemorySpacesStep } from "@/components/memory-providers/MemorySpacesStep";
import { AddProviderLastStep } from "@/components/settings/used-for/AddProviderLastStep";
import { PlayerOnePlansCard } from "./PlayerOnePlansCard";
import { isPlayerOneTrialProvider, PLAYER_ONE_PROVIDER_ID } from "./playerOnePlans";
import { ProviderSetupScreen, type ProviderConnected } from "@/components/setup/ProviderSetupScreen";
import type { AddressAlsoMoves } from "@/lib/routerAddress";
import {
  parseRouterReplaceConfirmFacts,
  routerConnectedAccountName,
  type RouterReplaceChats,
  type RouterReplaceConfirmFacts,
} from "@/lib/routerReplaceConfirm";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useGateway } from "@/gateway/hooks";
import type { AccountSpace, MemoryAccount, MemoryLeftOnOldKey } from "@/gateway/memoryAccountsApi";
import { useSurface } from "@/hooks/use-surface";
import { accountDisplayName } from "@/lib/accountName";
import { providerDisplayName } from "@/lib/provider-display";
import { ALL_PROVIDERS, groupViewWords, type ProviderGroupView } from "@/lib/provider-groups";
import type { RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";
import { AddAccountChooser } from "./AddAccountChooser";
import {
  connectLabelOf,
  connectedByChoice,
  CUSTOM_CHOICE_ID,
  memoryProviderChoices,
  providerChoices,
  type ProviderChoice,
} from "./catalogue";
import { FRAME_DESKTOP, FRAME_PHONE, FRAME_SCROLLER, STEP_BODY } from "./frame";
import { useConnectableProviders, useConnectedAccounts, useMemoryProviderCatalogue } from "./useProviderCatalogue";

/**
 * Where the dialog opens: the chooser (on a group, from a kind's page), a card's
 * connect step (an empty Accounts page's quick picks, a reconnect from an
 * account's row, with the account and why), or the last step of an account
 * whose last step was closed early. A caller hands a new object each time it
 * opens it.
 */
export type AddAccountOpening =
  | { step: "choose"; group?: ProviderGroupView }
  | {
      step: "connect";
      providerId: string;
      profileId?: string;
      notice?: string;
      address?: AddressChange;
      /** Opened from Router Settings -> Change key to rotate a pasted client key in place (T-1212 PR 2). */
      rotateKey?: boolean;
    }
  | { step: "used-for"; profileId: string; accountName: string }
  | { step: "memory-used-for"; account: MemoryAccount };

/**
 * The connect step opened to set or change a router's address (CLIProxyAPI) on the account it names: `current` is the
 * address it has, to start the field from, absent when it was saved without one. The address belongs to the router,
 * so `alsoMoves` names what changes with the new address: the router's other accounts (which move) and its linked management
 * key, which the card states and asks about once before it saves.
 */
export type AddressChange = {
  current?: string;
  alsoMoves?: AddressAlsoMoves;
};

export interface AddAccountDialogProps {
  open: boolean;
  opensOn: AddAccountOpening;
  /** The operator closed it, at any step. */
  onClose: () => void;
  /** A connect or a sign-in went through: the accounts are worth reading again. */
  onConnected?: () => void;
  /**
   * Something was added and the dialog is done with it: the last step's Done, a
   * reconnect, or a close after the account went in. The first-run gate lets
   * the operator in on this, so it never takes the dialog away mid-step.
   */
  onAdded?: () => void;
  /** The kinds the last step lists first: what the page it was opened from is about. */
  firstKinds?: readonly RoutingKind[];
  /** Names an account the runtime says covers a kind ("Claude"), in the last step. */
  nameOf?: (profileId: string) => string | undefined;
  /**
   * A connect for a new account started (a card picked, or the dialog opened on one): the Accounts page sets the pool
   * open there as the pool the new account joins (D-1207). Not called for a sign in again.
   */
  onConnectStart?: (providerId: string) => void;
}

/** The frame's close: the band's 32px round button, with the floating row's touch reach on a touch screen. */
function CloseButton({ disabled }: { disabled?: boolean }) {
  return (
    <DialogClose asChild>
      <button
        type="button"
        aria-label="Close"
        disabled={disabled}
        data-add-account-close
        className={cn(PANEL_BAND_BUTTON, "relative shrink-0")}
      >
        <X aria-hidden="true" className="h-4 w-4" />
        <ShellTouchReach />
      </button>
    </DialogClose>
  );
}

/**
 * The Add an account dialog, one component for every way in: the Accounts
 * page's title button, its empty state's quick picks, an account row's sign in
 * again, the last step offered again, and each kind's page ("Add an image
 * provider" opens it on Images). It is the house's large dialog on a desktop and
 * a sheet on a phone (`frame.ts`), in three steps:
 *
 * 1. **Choose** (`AddAccountChooser`): a rail of groups beside a searchable grid
 *    of cards, each saying what the provider offers, how it connects, how it
 *    bills and whether it is connected already.
 * 2. **Connect** (`ProviderSetupScreen`): the card's own form, with where to get
 *    a key and the data terms tick, beside what the provider brings.
 * 3. **Used for** (`AddProviderLastStep`): what the new account will be used for.
 *    Every connect holds the uses that can bill until its Done; closing before
 *    it writes nothing, so they stay off and the account's row offers the step
 *    again.
 *
 * Steps rather than a list beside a form, because choosing a sign-in card starts
 * its sign-in at once, a form holds a typed key, and a phone has room for one
 * thing at a time; the chooser keeps its groups and search one click away.
 */
function isMemoryOpening(opensOn: AddAccountOpening): boolean {
  return opensOn.step === "memory-used-for" || (opensOn.step === "choose" && opensOn.group === "memory");
}

export function AddAccountDialog({
  open,
  opensOn,
  onClose,
  onConnected,
  onAdded,
  firstKinds,
  nameOf,
  onConnectStart,
}: AddAccountDialogProps) {
  const wide = useSurface().desktop;
  const memoryOnly = isMemoryOpening(opensOn);
  // A sign-in's finishing call is in flight: the dialog refuses to close, or its answer would reach nobody.
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  // Something went in during this opening, so closing announces it.
  const addedRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  // Where focus goes back to, taken as it opens and before the dialog takes focus.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    // An account whose last step is offered again was added before: finishing it announces it as an add does.
    addedRef.current = opensOn.step === "used-for" || opensOn.step === "memory-used-for";
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps -- taken as it opens, from what it opens on then
  const searchRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const close = () => {
    onClose();
    if (addedRef.current) onAdded?.();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next || busyRef.current) return;
        close();
      }}
    >
      <DialogContent
        ref={contentRef}
        showCloseButton={false}
        data-add-account-dialog
        data-add-account-layout={wide ? "rail" : "sheet"}
        // The sheet reaches the screen's foot: the dialog keeps the home indicator's room under the last step's buttons.
        safeArea={wide ? undefined : "foot"}
        // The frame itself takes focus where no control should (a phone's chooser, the last step): it draws no ring.
        className={cn(
          wide ? FRAME_DESKTOP : FRAME_PHONE,
          wide ? "[--add-account-gutter:2rem]" : "[--add-account-gutter:1rem]",
          "outline-none focus:outline-none focus-visible:outline-none",
        )}
        onInteractOutside={(event) => {
          if (busyRef.current) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (busyRef.current) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          // The search on a desktop's AI chooser; on a phone, in the Memory chooser, and on the last step,
          // the dialog itself, so no keyboard rises unasked, no control wears a ring it was not given, and
          // a phone's sign-in sheet stays at the top over the steps and data terms.
          // A desktop connect step's field takes the caret itself.
          if (wide && opensOn.step === "connect") return;
          event.preventDefault();
          if (wide && opensOn.step === "choose" && !memoryOnly) searchRef.current?.focus();
          else contentRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          const opener = returnFocusRef.current;
          returnFocusRef.current = null;
          if (!opener?.isConnected) return;
          event.preventDefault();
          opener.focus();
        }}
      >
        <AddAccountSteps
          wide={wide}
          opensOn={opensOn}
          onConnectStart={onConnectStart}
          firstKinds={firstKinds}
          nameOf={nameOf}
          searchRef={searchRef}
          busy={busy}
          onBusyChange={setBusy}
          onConnected={(account, reconnectOf) => {
            onConnected?.();
            if (account?.rotated) {
              toast.success("CLIProxyAPI client key rotated. Places, order, and billing kept.");
            }
            // The operator closed the dialog before the answer came: nothing to show, and the account's row offers
            // its last step.
            if (!openRef.current) {
              onAdded?.();
              return "closed";
            }
            addedRef.current = true;
            return account?.profileId && account.profileId !== reconnectOf && !account.rotated ? "used-for" : "done";
          }}
          onDone={close}
        />
      </DialogContent>
    </Dialog>
  );
}

type Step =
  | { step: "choose" }
  | { step: "memory-spaces"; account: MemoryAccount; spaces: AccountSpace[] }
  /** `keyForm`: Player One Provider's key form, which its plans card hands over to ("Connect with a key"). */
  | {
      step: "connect";
      providerId: string;
      profileId?: string;
      notice?: string;
      address?: AddressChange;
      rotateKey?: boolean;
      fromChooser: boolean;
      keyForm?: boolean;
      acknowledgeReplace?: string;
      /** Change address: the chats set to the router's accounts, said beside the new address. */
      routerChats?: RouterReplaceChats;
    }
  /** `keyJustAdded`: straight from the connect step, for an account with a key of its own. */
  | { step: "used-for"; profileId: string; accountName: string; keyJustAdded?: boolean }
  /** `afterSave`: straight from the connect step, with nothing shown since the save. */
  | { step: "memory-used-for"; account: MemoryAccount; afterSave?: boolean };

function firstStep(opensOn: AddAccountOpening): Step {
  if (opensOn.step === "connect") return { ...opensOn, fromChooser: false };
  if (opensOn.step === "used-for" || opensOn.step === "memory-used-for") return opensOn;
  return { step: "choose" };
}

/**
 * The steps inside the frame. Mounted afresh each time the dialog opens (Radix
 * mounts the content on open), so every opening starts on what it was asked
 * for, and kept while it closes, so the step on screen never flashes another.
 */
function AddAccountSteps({
  wide,
  opensOn,
  onConnectStart,
  firstKinds,
  nameOf,
  searchRef,
  busy,
  onBusyChange,
  onConnected,
  onDone,
}: {
  wide: boolean;
  opensOn: AddAccountOpening;
  onConnectStart?: (providerId: string) => void;
  firstKinds?: readonly RoutingKind[];
  nameOf?: (profileId: string) => string | undefined;
  searchRef: RefObject<HTMLInputElement | null>;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  /** What comes after a connect: the last step, the end, or nothing (the dialog closed meanwhile). */
  onConnected: (account: ProviderConnected | undefined, reconnectOf: string | undefined) => "used-for" | "done" | "closed";
  onDone: () => void;
}) {
  const gateway = useGateway();
  const gatewayRef = useRef(gateway);
  gatewayRef.current = gateway;
  const memoryOnly = isMemoryOpening(opensOn);
  const [step, setStep] = useState<Step>(() => firstStep(opensOn));
  // Inspect an existing CLIProxyAPI connection so the form knows whether a submitted address
  // is an in-place same-router rotation or a different-router replace (T-1212 PR 2).
  const [routerCheck, setRouterCheck] = useState<{
    key: string;
    loading: boolean;
    facts?: RouterReplaceConfirmFacts;
  } | null>(null);
  const isCliProxyConnect = step.step === "connect" && step.providerId.trim().toLowerCase() === "cliproxy";
  const routerCheckKey =
    step.step === "connect" && isCliProxyConnect
      ? `${step.providerId}:${step.profileId ?? ""}:${step.rotateKey ? "rotate" : ""}:${step.acknowledgeReplace ?? ""}`
      : null;
  useEffect(() => {
    if (!routerCheckKey || step.step !== "connect" || step.acknowledgeReplace) {
      setRouterCheck(null);
      return;
    }
    let cancelled = false;
    setRouterCheck({ key: routerCheckKey, loading: true });
    void (async () => {
      let facts: RouterReplaceConfirmFacts | undefined;
      try {
        const res = await gatewayRef.current.request("providers.get", { id: "cliproxy" });
        if (res?.ok) {
          facts = parseRouterReplaceConfirmFacts((res.payload as { replaceConfirm?: unknown } | undefined)?.replaceConfirm);
        }
      } catch {
        // If the pre-check fails, providers.connect still enforces the gate server-side.
      }
      if (cancelled) return;
      // An explicit Change address from Router Settings (profileId set without rotateKey) already targets that row.
      if (step.profileId && !step.rotateKey && facts) {
        setStep((prev) =>
          prev.step === "connect" && prev.providerId === step.providerId && prev.profileId === step.profileId
            ? { ...prev, acknowledgeReplace: facts.fingerprint, ...(facts.chats ? { routerChats: facts.chats } : {}) }
            : prev,
        );
        setRouterCheck({ key: routerCheckKey, loading: false, facts });
        return;
      }
      setRouterCheck({ key: routerCheckKey, loading: false, ...(facts ? { facts } : {}) });
    })();
    return () => {
      cancelled = true;
    };
  }, [routerCheckKey]); // eslint-disable-line react-hooks/exhaustive-deps -- keyed on the active connect step
  const connectStartRef = useRef(onConnectStart);
  connectStartRef.current = onConnectStart;
  // Mounted only while open (see above), so a connect step here is a live one. Memory cards do not create AI pool accounts,
  // and a CLIProxyAPI add waits for the replace check/confirm before registering a pool add target (so No writes nothing).
  const awaitingRouterCheckForStart =
    isCliProxyConnect &&
    !step.profileId &&
    !step.acknowledgeReplace &&
    (routerCheck === null || routerCheck.key !== routerCheckKey || routerCheck.loading || Boolean(routerCheck.facts));
  const connectingTo =
    step.step === "connect" && !step.profileId && !step.providerId.startsWith("memory:") && !awaitingRouterCheckForStart
      ? step.providerId
      : undefined;
  useEffect(() => {
    if (connectingTo) connectStartRef.current?.(connectingTo);
  }, [connectingTo]);
  const [group, setGroup] = useState<ProviderGroupView>(opensOn.step === "choose" ? (opensOn.group ?? ALL_PROVIDERS) : ALL_PROVIDERS);
  const [query, setQuery] = useState("");
  const { rows, loaded: aiLoaded } = useConnectableProviders(!memoryOnly);
  const accounts = useConnectedAccounts(!memoryOnly);
  const memory = useMemoryProviderCatalogue(memoryOnly);
  const loaded = memoryOnly ? memory.loaded : aiLoaded;
  // The memories the add's key did not reach, and those connected again since: held here, so the spaces step
  // and the last step show one notice.
  const [left, setLeft] = useState<MemoryLeftOnOldKey[]>([]);
  const [movedAgain, setMovedAgain] = useState<ReadonlySet<string>>(() => new Set());
  const leftNotice = (account: MemoryAccount, takeFocus: boolean) =>
    left.length > 0 ? (
      <MemoriesLeftOnOldKey
        account={account}
        left={left}
        memories={memory.memories}
        moved={movedAgain}
        onMoved={(id) => setMovedAgain((ids) => new Set(ids).add(id))}
        takeFocus={takeFocus}
      />
    ) : undefined;
  const choices = useMemo(
    () => (memoryOnly ? memoryProviderChoices(memory.providers) : providerChoices(rows)),
    [memoryOnly, rows, memory.providers],
  );
  // Hidden cards (a card with hiddenFromAdd) stay out of the Add an account chooser, while
  // existing accounts of that provider still resolve their header when reconnecting.
  const allChoices = useMemo(
    () => (memoryOnly ? memoryProviderChoices(memory.providers) : providerChoices(rows, { includeHidden: true })),
    [memoryOnly, rows, memory.providers],
  );
  const connected = useMemo(() => {
    if (memoryOnly) {
      const counts = new Map<string, number>();
      for (const account of memory.accounts) {
        if (!account.own) counts.set(`memory:${account.provider}`, (counts.get(`memory:${account.provider}`) ?? 0) + 1);
      }
      return counts;
    }
    return connectedByChoice(accounts, rows);
  }, [memoryOnly, accounts, rows, memory.accounts]);

  // Back on the chooser from a card, the search takes the caret again on a desktop AI chooser.
  const backedRef = useRef(false);
  useEffect(() => {
    if (step.step === "choose" && backedRef.current && wide && !memoryOnly) searchRef.current?.focus();
  }, [step.step, wide, memoryOnly, searchRef]);

  const toChooser = () => {
    backedRef.current = true;
    setStep({ step: "choose" });
  };

  if (step.step === "choose") {
    return (
      <div className="contents" data-assist-surface={memoryOnly ? "Add a memory account › Choose a provider" : "Add an account › Choose a provider"}>
        <AddAccountChooser
          wide={wide}
          close={<CloseButton />}
          choices={choices}
          loaded={loaded}
          connected={connected}
          group={group}
          onGroupChange={setGroup}
          query={query}
          onQueryChange={setQuery}
          onPick={(choice) => setStep({ step: "connect", providerId: choice.id, fromChooser: true })}
          searchRef={searchRef}
          memoryOnly={memoryOnly}
        />
      </div>
    );
  }

  if (step.step === "memory-spaces") {
    return (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-add-account-step="memory-spaces"
        data-assist-surface="Add an account › Its spaces"
      >
        <MemorySpacesStep
          key={step.account.id}
          account={step.account}
          spaces={step.spaces}
          close={<CloseButton disabled={busy} />}
          notice={leftNotice(step.account, true)}
          onBusyChange={onBusyChange}
          onNext={() => setStep({ step: "memory-used-for", account: step.account })}
        />
      </div>
    );
  }

  if (step.step === "memory-used-for") {
    return (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-add-account-step="memory-used-for"
        data-assist-surface="Add an account › What it is used for"
      >
        <MemoryLastStep
          key={step.account.id}
          account={step.account}
          close={<CloseButton />}
          notice={leftNotice(step.account, step.afterSave === true)}
          onFinished={onDone}
        />
      </div>
    );
  }

  if (step.step === "used-for") {
    return (
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        data-add-account-step="used-for"
        data-assist-surface="Add an account › What it is used for"
      >
        <AddProviderLastStep
          key={step.profileId}
          gateway={gateway}
          profileId={step.profileId}
          accountName={step.accountName}
          keyJustAdded={step.keyJustAdded}
          nameOf={nameOf}
          firstKinds={firstKinds}
          close={<CloseButton />}
          onFinished={onDone}
        />
      </div>
    );
  }

  const choice = allChoices.find((entry) => entry.id === step.providerId);
  const reconnecting = Boolean(step.profileId);
  const awaitingRouterCheck =
    isCliProxyConnect &&
    (!reconnecting || step.rotateKey === true) &&
    !step.acknowledgeReplace &&
    (routerCheck === null || routerCheck.key !== routerCheckKey || routerCheck.loading);
  const existingRouterFacts =
    isCliProxyConnect && routerCheck?.key === routerCheckKey && !routerCheck.loading ? routerCheck.facts : undefined;
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-add-account-step="connect"
      data-assist-surface="Add an account › Connect"
    >
      <div className="shrink-0 space-y-3 px-[var(--add-account-gutter)] pt-4">
        <div className="flex min-h-8 items-center justify-between gap-3">
          {reconnecting ? (
            <span />
          ) : (
            <button
              type="button"
              onClick={toChooser}
              disabled={busy}
              data-add-account-back
              className="-ml-2 inline-flex h-8 items-center gap-1 rounded-lg px-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-60 [@media(pointer:coarse)]:min-h-11"
            >
              <ChevronLeft aria-hidden="true" className="h-4 w-4" />
              {step.fromChooser ? (memoryOnly ? "Memory providers" : groupViewWords(group).label) : "All providers"}
            </button>
          )}
          <CloseButton disabled={busy} />
        </div>
        <ConnectHeader
          choice={choice}
          providerId={step.providerId}
          reconnecting={reconnecting}
          address={step.address}
          rotateKey={step.rotateKey}
        />
      </div>
      <QuietScroller frameClassName="flex-1" className={cn("px-[var(--add-account-gutter)] pb-8 pt-6", FRAME_SCROLLER, STEP_BODY)}>
        {choice?.memory ? (
          <MemoryAccountForm
            provider={choice.memory}
            onBusyChange={onBusyChange}
            onAdded={(account, spaces, leftOnOldKey) => {
              // The runtime proved the address and the key before keeping the account. The spaces the key reaches
              // come next, to connect before the last step; an account that reaches none goes straight to it.
              // Both say which memories the key did not reach, when it was added again with a new one.
              if (onConnected(undefined, undefined) === "closed") return;
              setLeft(leftOnOldKey);
              setMovedAgain(new Set());
              setStep(
                spaces.length > 0
                  ? { step: "memory-spaces", account, spaces }
                  : { step: "memory-used-for", account, afterSave: true },
              );
            }}
          />
        ) : isPlayerOneTrialProvider(step.providerId) ? (
          // Player One Trial is managed centrally and comes only with a plan (T-1207): reconnecting it opens the
          // plans card with no key form.
          <PlayerOnePlansCard onDone={onDone} />
        ) : step.providerId === PLAYER_ONE_PROVIDER_ID && !reconnecting && !step.keyForm ? (
          // A new Player One Provider account comes with a plan: its card checks for one first (A-1201-11). A
          // reconnect of a key account opens the key form, as before.
          <PlayerOnePlansCard onDone={onDone} onUseKey={() => setStep({ ...step, keyForm: true })} />
        ) : awaitingRouterCheck ? (
          <div className="flex min-h-40 items-center justify-center text-sm text-muted-foreground" aria-busy="true">
            Checking existing connection…
          </div>
        ) : (
        <ProviderSetupScreen
          key={`${step.providerId} ${step.profileId ?? ""}`}
          recheck={() => {}}
          initialProviderId={step.providerId}
          initialProfileId={step.profileId}
          {...(step.address?.current ? { initialBaseUrl: step.address.current } : {})}
          {...(step.address?.alsoMoves ? { addressAlsoMoves: step.address.alsoMoves } : {})}
          {...(step.acknowledgeReplace ? { acknowledgeReplace: step.acknowledgeReplace } : {})}
          {...(step.routerChats ? { routerChats: step.routerChats } : {})}
          {...(existingRouterFacts ? { existingRouter: existingRouterFacts } : {})}
          notice={step.notice}
          onBusyChange={onBusyChange}
          onBack={step.fromChooser ? toChooser : onDone}
          onSuccess={(account) => {
            const next = onConnected(account, step.profileId);
            if (next === "closed") return;
            if (next === "done" || !account) {
              onDone();
              return;
            }
            const provider = account.profileId.split(":")[0] ?? account.profileId;
            const baseName = accountDisplayName({ providerName: providerDisplayName(provider) });
            setStep({
              step: "used-for",
              profileId: account.profileId,
              accountName: account.baseUrl ? routerConnectedAccountName(baseName, account.baseUrl) : baseName,
              // An address of the person's own can run with no key, and then there is none to speak of.
              keyJustAdded: !account.signIn && step.providerId !== CUSTOM_CHOICE_ID,
            });
          }}
        />
        )}
      </QuietScroller>
    </div>
  );
}

/** The connect step's title: the provider as the account window draws it, its logo, name and how it connects and bills. */
function ConnectHeader({
  choice,
  providerId,
  reconnecting,
  address,
  rotateKey,
}: {
  choice?: ProviderChoice;
  providerId: string;
  reconnecting: boolean;
  address?: AddressChange;
  rotateKey?: boolean;
}) {
  const name = choice?.name ?? providerDisplayName(providerId);
  const facts: ReactNode[] = [];
  if (choice) facts.push(<span key="method" className={cn(CHIP_BASE, CHIP_NEUTRAL)}>{connectLabelOf(choice)}</span>);
  if (choice?.phrase) facts.push(<BillingChip key="bills" phrase={choice.phrase} />);
  return (
    <div className="flex min-w-0 items-start gap-3.5">
      <ProviderLogo
        providerId={choice?.logo.providerId ?? providerId}
        src={choice?.logo.src}
        name={name}
        className="mt-0.5 h-11 w-11 rounded-xl"
        fallbackClassName={choice?.logo.colorClass}
        fallback={choice?.method === "endpoint" ? <Globe className="h-5 w-5" /> : undefined}
      />
      <div className="min-w-0 flex-1">
        <DialogTitle className="text-xl font-semibold leading-8 text-foreground [overflow-wrap:anywhere]">
          {rotateKey
            ? `Change ${name}'s key`
            : address
              ? `${address.current ? "Change" : "Set"} ${name}'s address`
              : reconnecting
                ? isPlayerOneTrialProvider(providerId)
                  ? "Check your Player One plan"
                  : `Sign in to ${name} again`
                : `Connect ${name}`}
        </DialogTitle>
        <DialogDescription asChild>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            {choice?.description ? <span className="min-w-0">{choice.connectDescription ?? choice.description}</span> : null}
            {facts.length > 0 ? <span className="flex items-center gap-1.5">{facts}</span> : null}
          </div>
        </DialogDescription>
      </div>
    </div>
  );
}
