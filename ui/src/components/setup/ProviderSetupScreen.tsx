import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { reconnectProfileLabel } from "@/lib/reconnectProfileLabel";
import { comparableAddress, isMaskedAddress, isSameRouterAddress, type AddressAlsoMoves } from "@/lib/routerAddress";
import { parseRouterReplaceConfirmFacts, shortRouterAddress, type RouterReplaceChats, type RouterReplaceConfirmFacts } from "@/lib/routerReplaceConfirm";
import { AddressMoveConfirm } from "@/components/setup/AddressMoveConfirm";
import { hasRouterReplaceChats, RouterReplaceChatsText } from "@/components/setup/RouterReplaceChatsText";
import { RouterReplaceConfirm } from "@/components/setup/RouterReplaceConfirm";
import { rotateRouterPanelClientKey } from "@/gateway/routerPanelApi";
import { Check, ChevronDown, ExternalLink, Eye, EyeOff, Loader2, X, Zap } from "lucide-react";
import { toast } from "sonner";
import { ConnectAside } from "@/components/add-account/ConnectAside";
import { CUSTOM_CHOICE_ID } from "@/components/add-account/catalogue";
import { STEP_COLUMNS } from "@/components/add-account/frame";
import { useConnectableProviders } from "@/components/add-account/useProviderCatalogue";
import { PlanSwitch } from "@/components/PlanSwitch";
import { clearedWithPlanAnswer } from "@/components/settings/used-for/usedForWords";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useProject } from "@/contexts/ProjectContext";
import { clearedAllowedOf } from "@/gateway/accountUsedFor";
import { useGateway } from "@/gateway/hooks";
import type { ResponseFrame } from "@/gateway/types";
import { createVaultApi, type VaultItemKind, type VaultRef } from "@/gateway/vaultApi";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";
import { AssistantSetupForm } from "@/components/setup/AssistantSetupForm";
import { useAccountConnectStatus } from "@/components/setup/useSavedPlanAnswer";
import { GitHubDeviceSignIn } from "@/components/setup/GitHubDeviceSignIn";
import {
  type DeviceSignIn,
  type DeviceSignInDone,
  GITHUB_SIGN_IN_PROVIDER,
  readDeviceSignIn,
} from "@/lib/github-device-sign-in";
import { ProviderDataTermsConsent } from "@/components/setup/ProviderDataTermsConsent";
import { planWordsFor } from "@/lib/planQuestion";
import { dataTermsLinks } from "@/lib/provider-links";
import {
  connectionKindForAuthMethod,
  customEndpointProviderId,
  isProviderDataTermsConfirmed,
  providerDataTermsId,
  setProviderDataTermsConfirmed,
} from "@/lib/provider-data-terms";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import { useSurface } from "@/hooks/use-surface";
import { isConfirmedSignIn, signInNoAnswerMessage } from "@/lib/signInErrors";
import { defaultEndpoint } from "@/lib/providerConnectCards";
import { Notice, NoticeText } from "@/components/ui/notice";
import {
  applyProviderRowCopy,
  catalogueIdOf,
  fallbackProviderDefById,
  isRowOwnConnectCard,
  providerDefs,
  type ProviderDef,
} from "@/components/setup/provider-defs";
import { dataTermsCompany, providerDisplayName } from "@/lib/provider-display";
import { cn } from "@/lib/utils";

/** Under the plan switch on a reconnect whose saved answer can't be read, until the person moves the switch. */
const SAVED_PLAN_UNREAD = "Arc couldn't read the saved answer, so it stays as it is unless you move this switch.";

const REDIRECT_WARNING_WORDS = ["When", "it", "FAILS,", "copy", "the", "URL"];

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface Props {
  recheck: () => void;
  /** Called once the account is connected, with the account the runtime wrote when it named one. */
  onSuccess?: (connected?: ProviderConnected) => void;
  /**
   * The card to connect, by its id (`provider-defs.ts`: "claude-code", "codex",
   * "openrouter", a generic card's provider id), or "custom" for an endpoint of
   * the operator's own.
   */
  initialProviderId: string;
  /** Back to the chooser: the screen's own Back, and a card this build does not have. */
  onBack?: () => void;
  /** Reconnect intent (#485): the profile row the operator initiated from. A key or token saved here goes back
   *  onto that same account (its own label), never a second `<provider>:default`. */
  initialProfileId?: string;
  /** The address a card with an address field starts from: the router's current one, when changing it. A shown
   *  address with a hidden segment (`***`) is not used, since it is not the stored one. */
  initialBaseUrl?: string;
  /** What else a change of the router's address moves (its other accounts, its management key): named, and asked
   *  about once, before the card saves a new address. */
  addressAlsoMoves?: AddressAlsoMoves;
  /** Why the operator is being asked to sign in, shown above the sign-in
   *  (the refresh that fell back to it says what the provider answered). */
  notice?: string;
  /** Reports while a sign-in's finishing call is in flight, so an embedding
   *  dialog can refuse to close on a stray click or Escape and lose the
   *  answer. The wait is bounded by the gateway client's own timeout. */
  onBusyChange?: (busy: boolean) => void;
  /** Fingerprint acknowledging replacement of an existing CLIProxyAPI connection (T-1212). */
  acknowledgeReplace?: string;
  /** Change address: the chats set to the router's accounts, said once the address differs. */
  routerChats?: RouterReplaceChats;
  /** Existing CLIProxyAPI connection facts when one is already connected (T-1212 PR 2). */
  existingRouter?: RouterReplaceConfirmFacts;
  /** Called if `providers.connect` still requires a replace confirmation (for example after a race). */
  onReplaceRequired?: (facts: RouterReplaceConfirmFacts) => void;
}

/**
 * The account a connect or a sign-in wrote, as the runtime named it, so the
 * embedding dialog can end with what it will be used for (routing experience,
 * section 05). `signIn` is a subscription's sign-in or token, not a key.
 */
export interface ProviderConnected {
  profileId: string;
  signIn: boolean;
  /** Normalized router base URL returned by `providers.connect`, when present. */
  baseUrl?: string;
  /** True when the save rotated an existing CLIProxyAPI client key in place on the same router address (T-1212). */
  rotated?: boolean;
}

/** The account a connect's answer names, or nothing. */
function connectedAccount(payload: unknown, signIn: boolean, fallbackBaseUrl?: string): ProviderConnected | undefined {
  const rec = payload as { profileId?: unknown; baseUrl?: unknown; rotated?: unknown } | undefined;
  const profileId = rec?.profileId;
  const baseUrl =
    typeof rec?.baseUrl === "string" && rec.baseUrl.trim()
      ? rec.baseUrl.trim()
      : fallbackBaseUrl?.trim() || undefined;
  return typeof profileId === "string" && profileId.length > 0
    ? { profileId, signIn, ...(baseUrl ? { baseUrl } : {}), ...(rec?.rotated === true ? { rotated: true } : {}) }
    : undefined;
}

type Phase =
  | "pending"
  | "enter-key"
  | "confirm-replace"
  | "enter-token"
  | "oauth-flow"
  | "device-flow"
  | "assistant-setup"
  | "custom-provider"
  | "saving"
  | "restarting"
  | "error";

// Strip trailing slashes and a trailing API-version segment so URL composition
// stays correct whether the operator pastes the base with or without it.
// OpenAI-compatible: tolerates a trailing `/v1`. Ollama: tolerates a trailing `/api`.
function stripApiSuffix(input: string, isOllama: boolean): string {
  const trimmed = input.replace(/\/+$/, "");
  if (isOllama) return trimmed.replace(/\/api$/i, "");
  return trimmed.replace(/\/v1$/i, "");
}

// Normalise an OpenAI-compatible base URL: append the conventional `/v1` ONLY for
// a bare host. A base that already carries a path (e.g. z.ai's /api/paas/v4, or an
// explicit .../v1) is used as-is, so we never double up to .../v4/v1 (which 404s
// on /models and /chat/completions). Mirrors openaiBaseUrl in plugin/src/tools/providers.ts.
function openaiBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    if (!u.pathname || u.pathname === "/") return `${trimmed}/v1`;
    return trimmed;
  } catch {
    return trimmed;
  }
}

function isValidRouterAddress(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

// Slugify a provider display name into a stable id (shared by the discover probe
// and the save path so both reference the same provider record).
function providerIdFromName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

// Result shape of the providers.discover RPC (mirrors the runtime's DiscoverResult).
type DiscoverResult = {
  reachable: boolean;
  status?: number;
  authRequired?: boolean;
  models: string[];
  error?: string;
};

/**
 * The connect step of the Add an account dialog (`components/add-account/`): the
 * chosen card's own flow, its form beside what the provider brings
 * (`ConnectAside`). An API key, a token or an endpoint is captured into the vault
 * and only its reference is linked; a sign-in starts at once and finishes on the
 * code or address the operator pastes back. Nothing is sent before the
 * provider's data terms are ticked, and every connect holds the uses that can
 * bill until the last step's Done (`holdBillingUses`).
 */
export function ProviderSetupScreen({ recheck, onSuccess, initialProviderId, onBack, initialProfileId, initialBaseUrl, addressAlsoMoves, notice, onBusyChange, acknowledgeReplace, routerChats, existingRouter, onReplaceRequired }: Props) {
  const gw = useGateway();
  const wide = useSurface().desktop;
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const projectGuard = useProjectActionGuard();
  const projectId = projectsEnabled ? requireProjectId() : lastProjectId;
  const vault = useMemo(
    () => projectId ? createVaultApi(gw, { projectId }) : null,
    [gw, projectId],
  );

  const [phase, setPhase] = useState<Phase>("pending");
  const [selected, setSelected] = useState<ProviderDef | null>(null);

  // The sign-in's finishing call is in flight. Only that call: it is the one
  // whose answer must not be lost, and the gateway client bounds it.
  const [finishing, setFinishing] = useState(false);
  useEffect(() => {
    onBusyChange?.(finishing);
  }, [finishing, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  // The connectable list (providers.available): the generic cards, and the
  // catalogue's account notes, links and what a new account would serve and
  // bill, for every provider. A failed read shows the hand-written cards alone.
  const { rows: connectable, loaded: connectableLoaded, failed: connectableFailed } = useConnectableProviders();
  const allProviderDefs = useMemo(() => providerDefs(connectable), [connectable]);
  const accountNotesById = useMemo(
    () => new Map(connectable.flatMap((row) => (row.account ? [[row.id, row.account] as const] : []))),
    [connectable],
  );
  const selectedAccount = selected
    ? (selected.account ?? accountNotesById.get((selected.connect?.providerId ?? selected.id).toLowerCase()))
    : undefined;
  // The provider's own pages, by the catalogue id the card connects as (a
  // sign-in card names it as its OAuth provider).
  const linksById = useMemo(
    () => new Map(connectable.flatMap((row) => (row.links ? [[row.id, row.links] as const] : []))),
    [connectable],
  );
  const selectedLinks = selected
    ? (selected.links ??
      linksById.get((selected.connect?.providerId ?? selected.oauthProvider ?? selected.id).toLowerCase()))
    : undefined;
  // What a new account would serve and how it would bill, as the runtime
  // answers it: a sign-in card reads the sign-in's answer, a key card the key's,
  // a custom endpoint the custom row's.
  const previewRow = connectable.find((row) =>
    phase === "custom-provider" ? row.id === CUSTOM_CHOICE_ID : selected ? row.id === catalogueIdOf(selected) : false,
  );
  const resolvedSelected = useMemo(
    () => (selected ? applyProviderRowCopy(selected, phase === "custom-provider" ? undefined : previewRow) : null),
    [selected, phase, previewRow],
  );
  const selectedName = resolvedSelected?.name ?? selected?.name ?? "";
  const selectedPreview = previewRow?.newAccount?.[selected && selected.auth !== "api-key" ? "signIn" : "key"];
  const signInPreview = previewRow?.newAccount?.signIn;
  const keyPreview = previewRow?.newAccount?.key;
  const [apiKey, setApiKey] = useState("");
  // The generic card's two questions: which regional endpoint, and whether
  // the account is on a plan (asked only where the catalogue offers it).
  const [endpointBaseUrl, setEndpointBaseUrl] = useState("");
  // The operator's answer to "this account is on a plan"; undefined until they
  // touch the switch, which starts at the answer saved for the account the key
  // goes onto, else where the catalogue says (on, for a provider whose accounts
  // are on a plan unless declined).
  const [onPlanAnswer, setOnPlan] = useState<boolean | undefined>(undefined);
  // The regions a card offers: a generic card's own, or, for a hand-written
  // card, those its provider's registry entry declares (Kimi Code's Overseas
  // and China services), found by the id it connects as.
  const endpointsById = useMemo(
    () =>
      new Map(
        connectable.flatMap((row) =>
          row.card?.endpoints
            ? [[row.id, { endpoints: row.card.endpoints, defaultBaseUrl: defaultEndpoint(row.card.endpoints, row.baseUrl) }] as const]
            : [],
        ),
      ),
    [connectable],
  );
  const selectedRegions = useMemo(
    () =>
      selected
        ? selected.endpoints
          ? { endpoints: selected.endpoints, defaultBaseUrl: selected.defaultBaseUrl ?? "" }
          : endpointsById.get((selected.connect?.providerId ?? selected.id).toLowerCase())
        : undefined,
    [selected, endpointsById],
  );
  const selectedEndpoints = selectedRegions?.endpoints;
  // A hand-written card's regions can arrive after it was chosen (its row is
  // read once per mount): start it on its provider's own endpoint then.
  useEffect(() => {
    if (selectedRegions && !endpointBaseUrl) setEndpointBaseUrl(selectedRegions.defaultBaseUrl);
  }, [selectedRegions, endpointBaseUrl]);
  // The key page: the chosen region's console where the regions have their
  // own, else the catalogue's key page, else the card's own.
  const chosenEndpoint = selectedEndpoints?.find((endpoint) => endpoint.baseUrl === endpointBaseUrl);
  // A card that names no key page of its own (OpenAI's, Google's) still links the catalogue's, so every key form
  // says where to get one.
  const selectedKeyHelp = selected?.apiKeyHelp
    ? { ...selected.apiKeyHelp, url: chosenEndpoint?.keysUrl ?? selectedLinks?.keys ?? selected.apiKeyHelp.url }
    : selectedLinks?.keys && selected?.auth === "api-key"
      ? { url: selectedLinks.keys, linkText: "Open its API keys page", hint: "create a key there, then paste it here." }
      : undefined;
  // A sign-in card's token form, folded under "Use a token instead" until asked for.
  const [tokenFormOpen, setTokenFormOpen] = useState(false);
  const keyProviderId = selected?.connect ? (selected.connect.providerId ?? selected.id) : undefined;
  const reconnectLabel = keyProviderId ? reconnectProfileLabel(initialProfileId, keyProviderId) : undefined;
  const isReconnect = Boolean(initialProfileId);
  // Key/token reconnects go through `providers.connect`, which lifts a standing disable and can end the free AI;
  // read `onboard.status` once for those (and for any accountPlan switch).
  const needsKeyReconnectCheck =
    isReconnect && (selected?.auth === "api-key" || selected?.auth === "paste-token" || tokenFormOpen);
  const statusProfileId = needsKeyReconnectCheck
    ? initialProfileId
    : keyProviderId && selectedAccount?.accountPlan
      ? `${keyProviderId}:${reconnectLabel ?? selected?.connect?.label ?? "default"}`
      : undefined;
  const { savedPlan, reconnectTrial } = useAccountConnectStatus(
    statusProfileId,
    needsKeyReconnectCheck || reconnectLabel !== undefined,
  );
  const onPlan =
    onPlanAnswer ?? (savedPlan === "on" || (savedPlan !== "off" && selectedAccount?.planUnlessDeclined === true));
  // While the saved answer isn't known, the runtime keeps it unless the person gives one here.
  const savedPlanKnown = savedPlan !== "unread" && savedPlan !== "failed";
  const sendsPlan = selectedAccount?.accountPlan === true && (onPlanAnswer !== undefined || savedPlanKnown);
  // The switch then shows the provider's default, which may not be what is saved. A new account has nothing saved.
  const savedPlanNote =
    savedPlan === "failed" && onPlanAnswer === undefined && reconnectLabel !== undefined ? SAVED_PLAN_UNREAD : undefined;
  const [tokenValue, setTokenValue] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [pendingReplaceFacts, setPendingReplaceFacts] = useState<RouterReplaceConfirmFacts | null>(null);
  const [rotatingMinted, setRotatingMinted] = useState(false);
  const [oauthAuthUrl, setOauthAuthUrl] = useState<string | null>(null);
  const [oauthSessionId, setOauthSessionId] = useState<string | null>(null);
  const [oauthFlowType, setOauthFlowType] = useState<"redirect" | "code">("redirect");
  // GitHub Copilot's "Sign in with GitHub" (GitHub's device flow), while its code waits to be entered.
  const [deviceSignIn, setDeviceSignIn] = useState<DeviceSignIn | null>(null);
  // Scope key reveal to the active provider, phase and token-fallback fold so switching cards,
  // retrying after an error, or reopening the token form never mounts a fresh input as type="text".
  // Reset at render time rather than in a passive useEffect: an effect scheduled after a phase
  // transition can flush after an immediate Show click and snap the input back to password.
  const showKeyScope = `${initialProviderId}:${selected?.id ?? ""}:${phase}:${tokenFormOpen ? "1" : "0"}`;
  const [prevShowKeyScope, setPrevShowKeyScope] = useState(showKeyScope);
  const [shownKeyScope, setShownKeyScope] = useState<string | null>(null);
  if (prevShowKeyScope !== showKeyScope) {
    setPrevShowKeyScope(showKeyScope);
    if (shownKeyScope !== null) setShownKeyScope(null);
  }
  const showKey = shownKeyScope === showKeyScope;
  const tokenFormId = useId();
  const [callbackUrl, setCallbackUrl] = useState("");
  const [showRedirectWarning, setShowRedirectWarning] = useState(false);
  const [redirectWarningPhase, setRedirectWarningPhase] = useState<"words" | "buttons" | "explain" | null>(null);
  const [visibleWords, setVisibleWords] = useState(0);
  const redirectWarningTriggerRef = useRef<HTMLButtonElement>(null);

  const closeRedirectWarning = useCallback(() => {
    setShowRedirectWarning(false);
    setRedirectWarningPhase(null);
    setVisibleWords(0);
  }, []);

  useEffect(() => {
    if (!showRedirectWarning || redirectWarningPhase !== "words") return;

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setVisibleWords(REDIRECT_WARNING_WORDS.length);
      setRedirectWarningPhase("buttons");
      return;
    }

    const timers = REDIRECT_WARNING_WORDS.map((_, index) => (
      window.setTimeout(() => setVisibleWords(index + 1), (index + 1) * 200)
    ));
    timers.push(window.setTimeout(
      () => setRedirectWarningPhase("buttons"),
      REDIRECT_WARNING_WORDS.length * 200 + 1000,
    ));

    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [redirectWarningPhase, showRedirectWarning]);

  // Custom provider fields
  const [cpName, setCpName] = useState("");
  const [cpBaseUrl, setCpBaseUrl] = useState("");
  const [cpApiKey, setCpApiKey] = useState("");
  const [cpCredentialRef, setCpCredentialRef] = useState<VaultRef | null>(null);
  const [cpCredentialProjectId, setCpCredentialProjectId] = useState<string | null>(null);
  const [cpApiType, setCpApiType] = useState<"openai" | "ollama">("openai");
  const [cpTestStatus, setCpTestStatus] = useState<"idle" | "testing" | "ok" | "fail">("idle");
  const [cpTestMessage, setCpTestMessage] = useState("");
  const [cpTestRaw, setCpTestRaw] = useState<string | null>(null);
  const [cpTestShowRaw, setCpTestShowRaw] = useState(false);
  // Model ids discovered from the endpoint, surfaced for the operator to confirm
  // before saving (the "discover, then confirm" step). Display-only.
  const [cpDiscovered, setCpDiscovered] = useState<string[] | null>(null);

  // The provider's own data terms (lib/provider-data-terms.ts). Every connect
  // action below waits for this tick; it is remembered in this browser per
  // provider AND per kind of connection, so an API account and a subscription
  // with the same company are each confirmed once. A custom endpoint's
  // "provider" is the host it points at, so editing the URL asks again.
  const dataTermsKind =
    phase === "custom-provider" || selected?.baseUrlField
      ? "custom_endpoint"
      : selected
        ? connectionKindForAuthMethod(selected.auth)
        : null;
  const dataTermsId = useMemo(() => {
    if (phase === "custom-provider") {
      const host = customEndpointProviderId(cpBaseUrl);
      return host ? providerDataTermsId(host, "custom_endpoint") : null;
    }
    if (selected?.baseUrlField) {
      const host = customEndpointProviderId(endpointBaseUrl);
      return host ? providerDataTermsId(host, "custom_endpoint") : null;
    }
    return selected ? providerDataTermsId(selected.id, connectionKindForAuthMethod(selected.auth)) : null;
  }, [cpBaseUrl, endpointBaseUrl, phase, selected]);
  const [termsTicked, setTermsTicked] = useState(false);
  useEffect(() => {
    setTermsTicked(isProviderDataTermsConfirmed(dataTermsId));
  }, [dataTermsId]);
  // A tick made before the address is typed is for the address typed next: it stays while that is typed, and is
  // remembered for its host once the field is left or the address is saved. Changing the address after that asks again.
  const addressCard = phase === "custom-provider" ? phase : selected?.baseUrlField ? selected.id : null;
  const [tickedBeforeAddress, setTickedBeforeAddress] = useState<string | null>(null);
  const tickAwaitsAddress = addressCard !== null && tickedBeforeAddress === addressCard;
  const dataTermsConfirmed = termsTicked || tickAwaitsAddress;
  const handleDataTermsChange = useCallback(
    (checked: boolean) => {
      setTickedBeforeAddress(checked && dataTermsId === null ? addressCard : null);
      setTermsTicked(checked);
      setProviderDataTermsConfirmed(dataTermsId, checked);
    },
    [addressCard, dataTermsId],
  );
  const settleAddressTick = useCallback(() => {
    if (!tickAwaitsAddress) return;
    setTickedBeforeAddress(null);
    setTermsTicked(true);
    setProviderDataTermsConfirmed(dataTermsId, true);
  }, [dataTermsId, tickAwaitsAddress]);
  const handleAddressLeft = () => {
    if (dataTermsId !== null) settleAddressTick();
  };
  // Platform-owned providers are covered by the platform terms accepted at sign-up;
  // custom endpoints (including self-hosted routers with a baseUrlField) always require the third-party box.
  const needsThirdPartyDataTerms =
    phase === "custom-provider" || Boolean(selected?.baseUrlField) || !selected?.coveredByPlatformTerms;
  const dataTermsSatisfied = !needsThirdPartyDataTerms || dataTermsConfirmed;

  const needsUserBaseUrl = Boolean(selected?.baseUrlField);
  const validUserBaseUrl = !needsUserBaseUrl || isValidRouterAddress(endpointBaseUrl);
  const isCliProxyCard = Boolean(
    selected && (selected.connect?.providerId ?? selected.id).trim().toLowerCase() === "cliproxy",
  );
  // A new address sends the router's other accounts' keys to the new address and unlinks its management key: asked once, before Save.
  const [movesConfirmed, setMovesConfirmed] = useState(false);
  const addressMasked = isMaskedAddress(initialBaseUrl) || isMaskedAddress(existingRouter?.existingBaseUrl);
  const isSameExistingRouter = Boolean(
    isCliProxyCard &&
    existingRouter &&
    !addressMasked &&
    isSameRouterAddress(existingRouter.existingBaseUrl, endpointBaseUrl),
  );
  const canRotateMintedInline = Boolean(
    isSameExistingRouter && existingRouter?.isMintedKey && existingRouter.managementKeyLinked,
  );
  const addressDiffers = addressMasked || comparableAddress(endpointBaseUrl) !== comparableAddress(initialBaseUrl);
  const addressMoves =
    needsUserBaseUrl &&
    addressAlsoMoves &&
    (addressAlsoMoves.accounts.length > 0 || addressAlsoMoves.managementKey) &&
    addressDiffers
      ? addressAlsoMoves
      : undefined;
  const canSaveKey =
    Boolean(selected?.connect) &&
    validUserBaseUrl &&
    apiKey.trim().length > 0 &&
    dataTermsSatisfied &&
    (!addressMoves || movesConfirmed) &&
    !rotatingMinted;
  const canSaveToken = tokenValue.trim().length > 0 && dataTermsSatisfied; // secret-scan-ok: boolean form readiness flag

  const captureProviderCredential = useCallback(async (input: {
    value: string;
    provider: string;
    label: string;
    title: string;
    kind?: VaultItemKind;
    description?: string;
  }): Promise<VaultRef> => {
    if (projectGuard.disabled || !projectId || !vault) {
      throw new Error(projectGuard.reason ?? "Project scope is still loading");
    }
    const captured = await vault.create(
      {
        kind: input.kind ?? "api-key",
        title: input.title,
        description: input.description ?? `Credential for the ${input.provider} provider.`,
        tags: ["provider", input.provider],
        aliases: [input.provider, `${input.provider}:${input.label}`],
        provenance: {
          sourceType: "provider-ui-capture",
          sourceId: `provider-connect:${input.provider}:${input.label}`,
          sourceName: `${input.provider}:${input.label}`,
          provider: input.provider,
          accountHint: input.label,
          consumers: [`provider:${input.provider}`],
        },
      },
      input.value,
    );
    return captured.item.ref;
  }, [projectGuard.disabled, projectGuard.reason, projectId, vault]);

  const discardCustomCredential = useCallback(() => {
    if (!cpCredentialRef) return;
    const staleRef = cpCredentialRef;
    setCpCredentialRef(null);
    const capturedProjectId = cpCredentialProjectId;
    setCpCredentialProjectId(null);
    if (!capturedProjectId) return;
    void createVaultApi(gw, { projectId: capturedProjectId }).delete(staleRef).catch(() => {});
  }, [cpCredentialProjectId, cpCredentialRef, gw]);

  // The card is opened once per initialProviderId.
  const autoSelectedRef = useRef<string | null>(null);
  // The account the last connect or sign-in wrote, handed to onSuccess.
  const connectedRef = useRef<ProviderConnected | undefined>(undefined);

  const proceedSelect = (provider: ProviderDef) => {
    setSelected(provider);
    setApiKey("");
    setEndpointBaseUrl(
      (provider.baseUrlField && !isMaskedAddress(initialBaseUrl) ? initialBaseUrl : undefined) ??
        (provider.baseUrlField &&
        existingRouter?.existingBaseUrl &&
        !isMaskedAddress(existingRouter.existingBaseUrl)
          ? existingRouter.existingBaseUrl
          : undefined) ??
        provider.defaultBaseUrl ??
        "",
    );
    setPendingReplaceFacts(null);
    setOnPlan(undefined);
    setTokenValue("");
    setShownKeyScope(null);
    setCallbackUrl("");
    setErrorMsg(null);
    setOauthAuthUrl(null);
    setOauthSessionId(null);
    setDeviceSignIn(null);
    setTokenFormOpen(false);
    if (provider.auth === "assistant-setup") {
      setPhase("assistant-setup");
    } else if (provider.auth === "paste-token") {
      setPhase("enter-token");
    } else if (provider.auth === "browser-oauth") {
      void startOAuthFlow(provider);
    } else {
      setPhase("enter-key");
    }
  };

  const handleSelect = (provider: ProviderDef) => {
    // No pre-screen: the subscription caveat + authorization-code hint render
    // inline on the sign-in screen (oauth-flow phase) instead of a gate modal.
    proceedSelect(provider);
  };

  // Back to the chooser (the redirect warning's Cancel): the screen goes, and a
  // key already captured for a custom endpoint is let go with it.
  const handleBack = () => {
    discardCustomCredential();
    onBack?.();
  };

  // Capture API keys over the isolated HTTP backchannel, then link only the ref.
  const handleSaveKey = useCallback(async (confirmedFingerprint?: string) => {
    if (projectGuard.disabled || !projectId || !vault || !canSaveKey || !selected?.connect) return;
    // Enter saves from inside the address field, which is then never left.
    settleAddressTick();
    const effectiveAcknowledge = confirmedFingerprint ?? acknowledgeReplace;
    // Different router address (or masked/missing stored address) when a CLIProxyAPI connection
    // already exists: show the one-time replace confirm BEFORE capturing any key into the Vault
    // so choosing Keep makes zero writes (T-1212 PR 2).
    if (isCliProxyCard && existingRouter && !isSameExistingRouter && !effectiveAcknowledge) {
      setPendingReplaceFacts(existingRouter);
      setPhase("confirm-replace");
      return;
    }
    setPendingReplaceFacts(null);
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);

    let capturedRef: VaultRef | undefined;
    let discardCapturedRef = false;
    try {
      const providerId = selected.connect.providerId ?? selected.id;
      const profileLabel = reconnectProfileLabel(initialProfileId, providerId) ?? selected.connect.label;
      const label = profileLabel ?? "default";
      capturedRef = await captureProviderCredential({
        value: apiKey.trim(),
        provider: providerId,
        label,
        title: `${selectedName} credential`,
      });
      const connectBaseUrl = selectedEndpoints
        ? endpointBaseUrl
        : selected.baseUrlField
          ? endpointBaseUrl.trim()
          : undefined;
      const connectRes = await gw.request("providers.connect", {
        provider: {
          id: providerId,
          type: selected.connect.type,
          ...(connectBaseUrl ? { baseUrl: connectBaseUrl } : {}),
          ...(selected.baseUrlField ? { discovery: true } : {}),
        },
        credentialRef: capturedRef,
        projectId,
        ...(profileLabel ? { profileLabel } : {}),
        ...(sendsPlan ? { accountPlan: onPlan } : {}),
        ...(effectiveAcknowledge ? { acknowledgeReplace: effectiveAcknowledge } : {}),
        // Nothing the key can bill for is used until the last step of adding confirms it.
        holdBillingUses: true,
      });
      if (!connectRes.ok) {
        // Only a pre-link validation rejection is guaranteed not to have
        // committed the auth profile. Later structured failures and transport
        // errors are ambiguous, so the runtime marks the safe case explicitly.
        discardCapturedRef = connectRes.error?.details?.safeToDiscardCredentialRef === true;
        const replaceFacts = parseRouterReplaceConfirmFacts(
          (connectRes.error?.details as Record<string, unknown> | undefined)?.routerReplaceConfirm,
        );
        if (replaceFacts) {
          if (capturedRef && discardCapturedRef) await vault.delete(capturedRef).catch(() => {});
          if (onReplaceRequired) {
            setPhase("enter-key");
            onReplaceRequired(replaceFacts);
          } else {
            setPendingReplaceFacts(replaceFacts);
            setPhase("confirm-replace");
          }
          return;
        }
        throw new Error(connectRes.error?.message ?? "Failed to connect provider");
      }

      setApiKey("");
      connectedRef.current = connectedAccount(connectRes.payload, false, selected.baseUrlField ? connectBaseUrl : undefined);
      // A reconnect that corrected the saved plan answer can switch off models allowed one by one.
      const cleared = clearedWithPlanAnswer(clearedAllowedOf(connectRes.payload), selectedName);
      if (cleared) toast.success(cleared);
      await gw.request("models.flushCaches", {}).catch(() => {});
      setPhase("restarting");
    } catch (err) {
      if (capturedRef && discardCapturedRef) await vault.delete(capturedRef).catch(() => {});
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [acknowledgeReplace, apiKey, canSaveKey, captureProviderCredential, endpointBaseUrl, existingRouter, gw, initialProfileId, isCliProxyCard, isSameExistingRouter, onPlan, onReplaceRequired, projectGuard.disabled, projectId, selected, selectedEndpoints, selectedName, sendsPlan, settleAddressTick, vault]);

  const handleRotateMintedKey = useCallback(async () => {
    if (!existingRouter || rotatingMinted) return;
    setRotatingMinted(true);
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);
    try {
      const res = await rotateRouterPanelClientKey(gw, existingRouter.provider);
      connectedRef.current = {
        profileId: res.profileId,
        signIn: false,
        ...(existingRouter.existingBaseUrl ? { baseUrl: existingRouter.existingBaseUrl } : {}),
        rotated: true,
      };
      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setRotatingMinted(false);
    }
  }, [existingRouter, gw, rotatingMinted]);

  // Save a custom provider connection and link only its captured vault ref.
  const canSaveCustom = cpName.trim().length > 0 && cpBaseUrl.trim().length > 0 && dataTermsConfirmed;
  const canTestCustom = cpBaseUrl.trim().length > 0;

  const handleTestCustomProvider = useCallback(async () => {
    if (projectGuard.disabled || !projectId || !canTestCustom) return;
    setCpTestStatus("testing");
    setCpTestMessage("");
    setCpTestRaw(null);
    setCpTestShowRaw(false);
    const startMs = Date.now();

    try {
      const isOllama = cpApiType === "ollama";
      const base = stripApiSuffix(cpBaseUrl.trim(), isOllama);
      const key = cpApiKey.trim();
      const baseUrl = isOllama ? base : openaiBaseUrl(cpBaseUrl);
      const providerId = providerIdFromName(cpName) || "custom-provider";
      let credentialRef = cpCredentialRef;
      if (key && !credentialRef) {
        credentialRef = await captureProviderCredential({
          value: key,
          provider: providerId,
          label: "default",
          title: `${cpName.trim() || providerId} credential`,
        });
        setCpCredentialRef(credentialRef);
        setCpCredentialProjectId(projectId);
      }

      // Discover the live model list via the purpose-built RPC (it resolves the
      // ollama /api/tags vs OpenAI-compatible /models shape and is fail-open).
      // This is the "discover, then confirm" list the operator sees before save.
      const discRes = await gw.request("providers.discover", {
        provider: {
          id: providerId,
          type: isOllama ? "ollama" : "openai_compat",
          api: isOllama ? "ollama" : "openai-completions",
          baseUrl,
        },
        ...(credentialRef ? { credentialRef } : {}),
        projectId,
      });
      if (!discRes.ok) {
        setCpTestRaw(JSON.stringify(discRes, null, 2));
        throw new Error(discRes.error?.message ?? "Could not discover models");
      }
      const disc = (discRes.payload as { result?: DiscoverResult }).result;
      const availableModels = disc?.models ?? [];
      setCpDiscovered(availableModels);
      if (availableModels.length === 0) {
        throw new Error(
          disc?.authRequired
            ? "Endpoint reachable but the key was rejected (401/403)."
            : (disc?.error ?? "No models found at this endpoint."),
        );
      }
      const latencyMs = Date.now() - startMs;
      setCpTestStatus("ok");
      setCpTestMessage(`${availableModels.length} model${availableModels.length === 1 ? "" : "s"} found · ${latencyMs}ms`);
    } catch (err) {
      setCpTestStatus("fail");
      setCpTestMessage(err instanceof Error ? err.message : String(err));
    }
  }, [canTestCustom, captureProviderCredential, cpApiKey, cpApiType, cpBaseUrl, cpCredentialRef, cpName, gw, projectGuard.disabled, projectId]);

  const handleSaveCustomProvider = useCallback(async () => {
    if (projectGuard.disabled || !projectId || !canSaveCustom) return;
    settleAddressTick();
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);

    try {
      const providerId = providerIdFromName(cpName);
      const isOllama = cpApiType === "ollama";
      const base = stripApiSuffix(cpBaseUrl.trim(), isOllama);
      const enteredKey = cpApiKey.trim();
      const api = isOllama ? "ollama" : "openai-completions";
      const baseUrl = isOllama ? base : openaiBaseUrl(cpBaseUrl);
      let credentialRef = cpCredentialRef;
      if (!isOllama && !credentialRef) {
        credentialRef = await captureProviderCredential({
          value: enteredKey || `${providerId}-local`,
          provider: providerId,
          label: "default",
          title: `${cpName.trim()} credential`,
          description: enteredKey
            ? `Credential for the ${cpName.trim()} provider.`
            : `Compatibility marker for the keyless ${cpName.trim()} endpoint.`,
        });
        setCpCredentialRef(credentialRef);
        setCpCredentialProjectId(projectId);
      }

      const provider = {
        id: providerId,
        type: isOllama ? "ollama" : "openai_compat",
        baseUrl,
        api,
        enabled: true,
        discovery: true,
      };
      const saveRes = isOllama
        ? await gw.request("providers.set", { provider })
        : await gw.request("providers.connect", {
            provider,
            credentialRef,
            projectId,
            holdBillingUses: true,
          });
      if (!saveRes.ok) {
        throw new Error(saveRes.error?.message ?? "Failed to save provider connection");
      }
      // The typed key stays until here: a failed save goes back to the form as it was filled in.
      setCpApiKey("");
      connectedRef.current = connectedAccount(saveRes.payload, false);

      // Flush model/provider caches so discovery re-runs for the custom
      // provider -- no runtime restart.
      await gw.request("models.flushCaches", {}).catch(() => {});

      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [canSaveCustom, captureProviderCredential, cpApiKey, cpApiType, cpBaseUrl, cpCredentialRef, cpName, gw, projectGuard.disabled, projectId, settleAddressTick]);

  // Future paste-token providers use the same isolated capture path as API keys.
  const handleSaveToken = useCallback(async () => {
    if (projectGuard.disabled || !projectId || !canSaveToken || !selected?.tokenProvider || !selected.connect) return;
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);

    try {
      const providerId = selected.connect.providerId ?? selected.tokenProvider;
      const profileLabel = reconnectProfileLabel(initialProfileId, providerId) ?? selected.connect.label;
      const label = profileLabel ?? "default";
      const credentialRef = await captureProviderCredential({
        value: tokenValue.trim(),
        provider: providerId,
        label,
        title: `${selectedName} token`,
        kind: "secret-text",
      });
      setTokenValue("");
      const res = await gw.request("providers.connect", {
        provider: { id: providerId, type: selected.connect.type },
        credentialRef,
        projectId,
        ...(profileLabel ? { profileLabel } : {}),
        holdBillingUses: true,
      });

      if (!res.ok) {
        throw new Error(res.error?.message ?? "Failed to save auth token");
      }
      connectedRef.current = connectedAccount(res.payload, true);

      setPhase("restarting");
    } catch (err) {
      setPhase("error");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [canSaveToken, captureProviderCredential, gw, initialProfileId, projectGuard.disabled, projectId, selected, selectedName, tokenValue]);

  // Every sign-in failure lands here and stays on screen until the operator
  // goes Back, starts again or closes the dialog.
  const failSignIn = useCallback((message: string) => {
    setPhase("error");
    setErrorMsg(message);
  }, []);

  // Start browser OAuth flow (ChatGPT / Claude / xAI).
  const startOAuthFlow = useCallback(async (provider: ProviderDef) => {
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);
    let res: ResponseFrame;
    try {
      res = await gw.request("onboard.oauth.start", {
        provider: provider.oauthProvider,
        // Reconnect intent (#485): lets the callback rebind or retire the
        // originating row instead of silently creating a parallel profile.
        ...(initialProfileId ? { profileId: initialProfileId } : {}),
      });
    } catch (err) {
      failSignIn(signInNoAnswerMessage("start", err));
      return;
    }
    if (!res.ok) {
      failSignIn(res.error?.message ?? "Arc could not start the sign-in and gave no reason. Try again.");
      return;
    }
    const payload = res.payload as { authUrl?: string; sessionId?: string; flowType?: string } | undefined;
    if (!payload?.authUrl || !payload.sessionId) {
      failSignIn("Arc started the sign-in but did not send the address to sign in at. Try again.");
      return;
    }
    setOauthAuthUrl(payload.authUrl);
    setOauthSessionId(payload.sessionId);
    setOauthFlowType((payload.flowType as "redirect" | "code") ?? "redirect");
    setPhase("oauth-flow");
  }, [failSignIn, gw, initialProfileId]);

  // Device-code sign-in (e.g. GitHub Copilot): started only on press, after data terms,
  // using the card's provider id and verification URL metadata.
  const startDeviceSignIn = useCallback(async () => {
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);
    const providerId = selected ? catalogueIdOf(selected) : GITHUB_SIGN_IN_PROVIDER;
    const label = selected?.oauthProviderLabel ?? (providerId === GITHUB_SIGN_IN_PROVIDER ? "GitHub" : selectedName || providerDisplayName(providerId));
    let res: ResponseFrame;
    try {
      res = await gw.request("onboard.oauth.start", {
        provider: providerId,
        ...(initialProfileId ? { profileId: initialProfileId } : {}),
      });
    } catch (err) {
      failSignIn(signInNoAnswerMessage("start", err));
      return;
    }
    if (!res.ok) {
      failSignIn(res.error?.message ?? "Arc could not start the sign-in and gave no reason. Try again.");
      return;
    }
    const signIn = readDeviceSignIn(res.payload);
    if (!signIn) {
      failSignIn(`Arc started the sign-in but did not send the code to enter on ${label}. Try again.`);
      return;
    }
    setDeviceSignIn(signIn);
    setPhase("device-flow");
  }, [failSignIn, gw, initialProfileId, selected, selectedName]);

  const handleGitHubSignedIn = useCallback(({ profileId }: DeviceSignInDone) => {
    setDeviceSignIn(null);
    connectedRef.current = { profileId, signIn: true };
    setPhase("restarting");
  }, []);

  // Open the card on mount or when initialProviderId changes. A generic card's id
  // resolves once the connectable list has loaded; a card this build does not have
  // goes back to the chooser.
  useEffect(() => {
    if (autoSelectedRef.current === initialProviderId) return;
    if (initialProviderId === CUSTOM_CHOICE_ID) {
      if (!connectableLoaded) return;
      autoSelectedRef.current = initialProviderId;
      setSelected(null);
      setShownKeyScope(null);
      setPhase("custom-provider");
      return;
    }
    const match =
      allProviderDefs.find((p) => p.id === initialProviderId) ??
      (connectableLoaded ? fallbackProviderDefById(initialProviderId) : undefined);
    if (match) {
      autoSelectedRef.current = initialProviderId;
      handleSelect(match);
    } else if (connectableLoaded) {
      autoSelectedRef.current = initialProviderId;
      onBack?.();
    }
  }, [initialProviderId, allProviderDefs, connectableLoaded, connectable.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Finish the browser sign-in: send the pasted code or address to the runtime.
  // The dialog closes as a success ONLY on the runtime's confirmation, which
  // names the row it wrote and where it landed. A refusal shows the runtime's
  // own words; silence (a timeout, a dropped connection) says so, and that the
  // sign-in may have gone through regardless.
  const handleOAuthComplete = useCallback(async (urlOverride?: string) => {
    const url = (urlOverride ?? callbackUrl).trim();
    if (!oauthSessionId || !url) return;
    setPhase("saving");
    connectedRef.current = undefined;
    setErrorMsg(null);
    let res: ResponseFrame;
    setFinishing(true);
    try {
      res = await gw.request("onboard.oauth.callback", {
        sessionId: oauthSessionId,
        callbackUrl: url,
        // Names the row for the runtime's record if the pending sign-in is
        // gone (a restart), since the session that knew it is what is missing.
        ...(initialProfileId ? { profileId: initialProfileId } : {}),
      });
    } catch (err) {
      failSignIn(signInNoAnswerMessage("finish", err));
      return;
    } finally {
      setFinishing(false);
    }
    if (!res.ok) {
      failSignIn(res.error?.message ?? "The sign-in failed and Arc gave no reason. Start the sign-in again.");
      return;
    }
    if (!isConfirmedSignIn(res.payload)) {
      failSignIn(
        "Arc answered without confirming the sign-in. Check this account's card: if it still needs signing in, start the sign-in again.",
      );
      return;
    }
    connectedRef.current = connectedAccount(res.payload, true);
    setPhase("restarting");
  }, [callbackUrl, failSignIn, gw, initialProfileId, oauthSessionId]);

  const handleRetry = () => {
    setShownKeyScope(null);
    if (!selected) {
      // A custom provider has no card of its own: back to its form.
      setPhase("custom-provider");
    } else if (selected.auth === "paste-token") {
      setPhase("enter-token");
    } else if (selected.auth === "browser-oauth") {
      setCallbackUrl("");
      setErrorMsg(null);
      void startOAuthFlow(selected);
      return;
    } else {
      setPhase("enter-key");
    }
    setErrorMsg(null);
  };

  // Hand the result over once the connect is in and the caches flushed.
  // Managed in a cleaned-up effect so closing the dialog on rotation (which re-renders during exit
  // animation) never schedules an orphaned second timer that closes the next dialog opening (T-1212).
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  const recheckRef = useRef(recheck);
  recheckRef.current = recheck;
  const restartingFiredRef = useRef(false);
  useEffect(() => {
    if (phase !== "restarting") {
      restartingFiredRef.current = false;
      return;
    }
    if (restartingFiredRef.current) return;
    const timer = window.setTimeout(() => {
      restartingFiredRef.current = true;
      onSuccessRef.current?.(connectedRef.current);
      recheckRef.current();
    }, 1500);
    return () => {
      window.clearTimeout(timer);
    };
  }, [phase]);

  const oauthProviderName =
    previewRow?.fromExtension && previewRow.extensionLabel && !(selected && isRowOwnConnectCard(selected, previewRow))
      ? previewRow.extensionLabel
      : selected?.oauthProviderLabel ??
        (selected?.oauthProvider ? providerDisplayName(selected.oauthProvider) : selectedName || "your provider");

  const cardCanServeChat = phase === "custom-provider" || (selected?.judgement !== true && selected?.id !== "fal");
  // Hold connect forms and actions until the runtime has answered whether this ends the free Player One AI,
  // so no button can fire before the warning line or jump down when the line arrives.
  const signInTrialPending = !isReconnect && !connectableLoaded && cardCanServeChat;
  const keyTrialPending =
    cardCanServeChat && (isReconnect ? needsKeyReconnectCheck && reconnectTrial === "loading" : !connectableLoaded);
  const tokenTrialPending = isReconnect ? keyTrialPending : signInTrialPending;
  const trialStatusPending =
    (phase === "enter-key" && keyTrialPending) ||
    (phase === "enter-token" && tokenTrialPending) ||
    (phase === "custom-provider" && keyTrialPending) ||
    (phase === "oauth-flow" && signInTrialPending);
  const showSavingLoader = useDelayedTrue(
    phase === "saving" || phase === "pending" || trialStatusPending,
    LOADER_DELAY_MS,
  );
  const callbackInputId = useId();
  const asideName = phase === "custom-provider" ? cpName.trim() || "this endpoint" : selectedName || undefined;
  const aside = asideName ? (
    <ConnectAside
      name={asideName}
      serves={selectedPreview?.serves ?? []}
      // A custom or self-hosted endpoint may be a free local server or a paid API: it says nothing it cannot know.
      phrase={phase === "custom-provider" || selected?.baseUrlField ? undefined : (selectedPreview?.phrase ?? selected?.phrase)}
      notes={phase === "custom-provider" ? undefined : selectedAccount}
      links={phase === "custom-provider" ? undefined : selectedLinks}
      docsUrl={phase === "custom-provider" ? undefined : selected?.docsUrl}
      known={phase === "custom-provider" ? undefined : selected?.known}
      phraseMeaning={phase === "custom-provider" ? undefined : selected?.phraseMeaning}
    />
  ) : null;

  const selectedId = selected ? catalogueIdOf(selected) : null;
  const termsId = selectedId && !selectedId.startsWith("player-one-") ? selectedId : null;
  const rowName = previewRow?.uiMeta?.displayName ?? (previewRow?.label !== previewRow?.id ? previewRow?.label : "");
  const dataTerms = (providerName: string, judgement?: boolean) =>
    needsThirdPartyDataTerms && dataTermsKind ? (
      <ProviderDataTermsConsent
        providerName={termsId ? dataTermsCompany(termsId, rowName || providerName) : providerName}
        judgement={judgement}
        kind={dataTermsKind}
        checked={dataTermsConfirmed}
        onChange={handleDataTermsChange}
        links={dataTermsLinks(selectedLinks, dataTermsKind)}
      />
    ) : null;

  const revealButton = (
    <button
      type="button"
      onClick={() => setShownKeyScope((prev) => (prev === showKeyScope ? null : showKeyScope))}
      className="absolute right-1 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
      aria-label={showKey ? "Hide" : "Show"}
      tabIndex={-1}
    >
      {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
    </button>
  );

  const signInFreeAiNoteId = useId();
  const keyFreeAiNoteId = useId();
  const endsFreeAiCopy = selected?.deviceSignIn
    ? "This can end your free Player One AI."
    : "This ends your free Player One AI.";
  const unknownFreeAiCopy = "Arc can't tell whether this ends your free Player One AI.";
  const signInFreeAiNote: string | undefined = isReconnect
    ? undefined
    : connectableFailed && cardCanServeChat
      ? unknownFreeAiCopy
      : signInPreview?.endsTrialOnConnect === true
        ? endsFreeAiCopy
        : signInPreview?.endsTrialUnknown === true
          ? unknownFreeAiCopy
          : undefined;
  const keyFreeAiNote: string | undefined = isReconnect
    ? !cardCanServeChat
      ? undefined
      : reconnectTrial === "unknown"
        ? unknownFreeAiCopy
        : reconnectTrial === "ends"
          ? endsFreeAiCopy
          : reconnectTrial === "ends_if_on_plan"
            ? !savedPlanKnown && onPlanAnswer === undefined
              ? unknownFreeAiCopy
              : onPlan
                ? endsFreeAiCopy
                : undefined
            : undefined
    : connectableFailed && cardCanServeChat
      ? unknownFreeAiCopy
      : keyPreview?.endsTrialOnConnect === true
        ? endsFreeAiCopy
        : selectedAccount?.accountPlan && onPlan && keyPreview?.endsTrialIfOnPlan === true
          ? endsFreeAiCopy
          : keyPreview?.endsTrialUnknown === true
            ? unknownFreeAiCopy
            : selectedAccount?.accountPlan && onPlan && keyPreview?.endsTrialUnknownIfOnPlan === true
              ? unknownFreeAiCopy
              : undefined;
  const tokenConnectFreeAiNote = isReconnect ? keyFreeAiNote : signInFreeAiNote;
  const withEndsFreeAiNote = (button: ReactNode, note: string | undefined, noteId: string) => (
    <div className="space-y-2">
      {note ? (
        <p id={noteId} className="text-sm text-muted-foreground" data-ends-free-ai-note>
          {note}
        </p>
      ) : null}
      {button}
    </div>
  );

  /** The step's one action, under the form: full width on a phone, its own width beside a desktop's form. */
  const primaryAction = (label: string, onClick: () => void, enabled: boolean, freeAiNote?: string, noteId = keyFreeAiNoteId) => {
    const btn = (
      <ProjectActionGuardTooltip reason={projectGuard.reason} className="block w-full sm:w-auto">
        <Button
          type="button"
          onClick={onClick}
          disabled={projectGuard.disabled || !enabled}
          aria-describedby={freeAiNote ? noteId : undefined}
          className="w-full sm:w-auto [@media(pointer:coarse)]:min-h-11"
        >
          {label}
        </Button>
      </ProjectActionGuardTooltip>
    );
    return withEndsFreeAiNote(btn, freeAiNote, noteId);
  };

  let form: ReactNode = null;

  if (phase === "enter-token" && selected) {
    form = (
      <>
        {selected.tokenInstructions && selected.tokenInstructions.length > 0 && (
          <div className="space-y-2">
            {selected.tokenInstructions.map((line, i) => (
              <p key={i} className="text-sm text-muted-foreground">{line}</p>
            ))}
          </div>
        )}
        <Field label="Setup token" hint={selected.tokenHint}>
          <div className="relative">
            <input
              type={showKey ? "text" : "password"}
              value={tokenValue}
              disabled={projectGuard.disabled}
              onChange={(e) => setTokenValue(e.target.value)}
              placeholder={selected.placeholder || "Paste your token"}
              autoFocus
              aria-label="Setup token"
              className={inputCls + " pr-10 font-mono"}
              onKeyDown={(e) => { if (e.key === "Enter" && canSaveToken && !tokenTrialPending) void handleSaveToken(); }}
            />
            {revealButton}
          </div>
        </Field>
        {dataTerms(selectedName, selected.judgement)}
        {primaryAction("Save and connect", () => void handleSaveToken(), canSaveToken && !tokenTrialPending, tokenConnectFreeAiNote, signInFreeAiNoteId)}
      </>
    );
  } else if (phase === "oauth-flow" && selected && oauthAuthUrl) {
    form = (
      <>
        {notice && (
          <Notice role="status" tone="danger" accent>
            <NoticeText>{notice}</NoticeText>
          </Notice>
        )}
        {/* The subscription caveat and the authorization-code guidance sit on the sign-in screen itself. */}
        {selected.subscriptionWarning && (
          <p className="text-sm leading-relaxed text-muted-foreground">{selected.subscriptionWarning}</p>
        )}
        {selected.oauthInstructions && oauthFlowType !== "redirect" && (
          <ol className="list-inside list-decimal space-y-1.5">
            {selected.oauthInstructions.map((line, i) => (
              <li key={i} className="text-sm text-muted-foreground">{line}</li>
            ))}
          </ol>
        )}
        {selected.connectHint && oauthFlowType !== "redirect" && (
          <p className="text-sm leading-relaxed text-muted-foreground">{selected.connectHint}</p>
        )}

        {dataTerms(oauthProviderName)}

        {withEndsFreeAiNote(
          !dataTermsSatisfied || signInTrialPending ? (
            <Button
              type="button"
              disabled
              aria-describedby={signInFreeAiNote ? signInFreeAiNoteId : undefined}
              className="w-full gap-2 [@media(pointer:coarse)]:min-h-11"
            >
              {`Sign in with ${oauthProviderName}`}
              <ExternalLink aria-hidden="true" className="h-4 w-4" />
            </Button>
          ) : oauthFlowType === "redirect" ? (
            <Button
              ref={redirectWarningTriggerRef}
              type="button"
              aria-describedby={signInFreeAiNote ? signInFreeAiNoteId : undefined}
              onClick={() => {
                setShowRedirectWarning(true);
                setRedirectWarningPhase("words");
                setVisibleWords(0);
              }}
              className="w-full gap-2 [@media(pointer:coarse)]:min-h-11"
            >
              {`Sign in with ${oauthProviderName}`}
              <ExternalLink aria-hidden="true" className="h-4 w-4" />
            </Button>
          ) : (
            <Button asChild className="w-full gap-2 [@media(pointer:coarse)]:min-h-11">
              <a
                href={oauthAuthUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-describedby={signInFreeAiNote ? signInFreeAiNoteId : undefined}
              >
                {`Sign in with ${oauthProviderName}`}
                <ExternalLink aria-hidden="true" className="h-4 w-4" />
              </a>
            </Button>
          ),
          signInFreeAiNote,
          signInFreeAiNoteId,
        )}

        {/* Redirect warning dialog. It must portal outside the provider dialog,
            whose transform would otherwise constrain a fixed descendant. */}
        <Dialog
          open={showRedirectWarning}
          onOpenChange={(open) => {
            if (!open) closeRedirectWarning();
          }}
        >
          <DialogContent
            scrolls
            className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] sm:max-w-sm"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              redirectWarningTriggerRef.current?.focus();
            }}
          >
            <DialogHeader className="sr-only">
              <DialogTitle>Before You Sign In</DialogTitle>
              <DialogDescription>
                Instructions for completing ChatGPT sign-in after the browser redirect.
              </DialogDescription>
            </DialogHeader>

              {/* Phase 1: Animated words */}
              {redirectWarningPhase === "words" && (
                  <p className="text-lg font-semibold text-foreground text-center py-8">
                    {REDIRECT_WARNING_WORDS.map((word, i) => (
                      <span
                        key={i}
                        className="transition-opacity duration-200 motion-reduce:transition-none"
                        style={{ opacity: i < visibleWords ? 1 : 0 }}
                      >
                        {word}{" "}
                      </span>
                    ))}
                  </p>
              )}

              {/* Phase 2: Two buttons */}
              {redirectWarningPhase === "buttons" && (
                <div className="space-y-4 py-4">
                  <p className="text-lg font-semibold text-foreground text-center">
                    When it FAILS, copy the URL
                  </p>
                  <div className="flex flex-col gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        closeRedirectWarning();
                        window.open(oauthAuthUrl!, "_blank", "noopener,noreferrer");
                      }}
                      className="h-11 w-full rounded-full bg-primary text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
                    >
                      I won't freak out
                    </button>
                    <button
                      type="button"
                      onClick={() => setRedirectWarningPhase("explain")}
                      className="h-11 w-full rounded-full text-sm font-medium text-muted-foreground shadow-[inset_0_0_0_1px_hsl(var(--input))] transition-colors hover:bg-accent hover:text-foreground"
                    >
                      I don’t understand
                    </button>
                  </div>
                </div>
              )}

              {/* Phase 3: Explanation */}
              {redirectWarningPhase === "explain" && (
                <div className="space-y-4">
                  <h3 className="text-sm font-semibold text-foreground">Here’s What Will Happen</h3>
                  <div className="space-y-3 text-sm text-muted-foreground">
                    <p>You’ll sign in to {oauthProviderName} in a new browser tab. That part is normal.</p>
                    <p>After you sign in, {oauthProviderName} will redirect your browser to a page that <strong className="text-foreground">won’t load</strong>. It will look broken: a connection error, a blank page or something similar.</p>
                    <p><strong className="text-foreground">This is expected.</strong> The page doesn’t need to load.</p>
                    <p>What you need is the <strong className="text-foreground">URL in your address bar</strong>. It will look something like:</p>
                    <code className="block text-xs bg-muted px-3 py-2 rounded-lg break-all">
                      http://localhost:1455/auth/callback?code=...&state=...
                    </code>
                    <p>Copy that entire URL and paste it back here.</p>
                  </div>
                  <div className="flex gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        closeRedirectWarning();
                        window.open(oauthAuthUrl!, "_blank", "noopener,noreferrer");
                      }}
                      className="h-11 flex-1 rounded-full bg-primary text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
                    >
                      Got it, sign in
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        closeRedirectWarning();
                        handleBack();
                      }}
                      className="h-11 flex-1 rounded-full text-sm font-medium text-muted-foreground shadow-[inset_0_0_0_1px_hsl(var(--input))] transition-colors hover:bg-accent hover:text-foreground"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

          </DialogContent>
        </Dialog>

        <div className="space-y-2">
          <label
            htmlFor={callbackInputId}
            className={`text-sm font-medium ${oauthFlowType === "code" ? "text-foreground" : "text-destructive"}`}
          >
            {oauthFlowType === "code" ? "Your Authorization Code" : "Copy the broken url here"}
          </label>
          <input
            id={callbackInputId}
            type="text"
            value={callbackUrl}
            onChange={(e) => setCallbackUrl(e.target.value)}
            placeholder={oauthFlowType === "code"
              ? "Paste code here"
              : "http://localhost:1455/auth/callback?code=...&state=..."}
            autoFocus={wide}
            className={inputCls + (oauthFlowType === "code" ? "" : " font-mono text-xs")}
            onKeyDown={(e) => { if (e.key === "Enter" && callbackUrl.trim() && dataTermsSatisfied && !signInTrialPending) void handleOAuthComplete(); }}
            onPaste={(e) => {
              const pasted = e.clipboardData.getData("text");
              if (pasted.length > 5) {
                e.preventDefault();
                setCallbackUrl(pasted);
                if (dataTermsSatisfied && !signInTrialPending) void handleOAuthComplete(pasted);
              }
            }}
          />
        </div>

        <Button
          type="button"
          onClick={() => void handleOAuthComplete()}
          disabled={!callbackUrl.trim() || !dataTermsSatisfied || signInTrialPending}
          className="w-full sm:w-auto [@media(pointer:coarse)]:min-h-11"
        >
          Complete setup
        </Button>
      </>
    );
  } else if (phase === "assistant-setup" && selected) {
    form = <AssistantSetupForm />;
  } else if (phase === "confirm-replace" && pendingReplaceFacts) {
    form = (
      <RouterReplaceConfirm
        facts={pendingReplaceFacts}
        onKeep={() => {
          setPendingReplaceFacts(null);
          setApiKey("");
          if (onBack) {
            onBack();
          } else {
            setPhase("enter-key");
          }
        }}
        onReplace={() => {
          void handleSaveKey(pendingReplaceFacts.fingerprint);
        }}
      />
    );
  } else if (phase === "enter-key" && selected) {
    // The key's field, its help and its questions: the whole form for a key card, and the fallback under a sign-in.
    const deviceProviderLabel =
      selected.oauthProviderLabel ??
      (catalogueIdOf(selected) === GITHUB_SIGN_IN_PROVIDER ? "GitHub" : selectedName || "Provider");
    const keyLabel = selected.deviceSignIn ? `${deviceProviderLabel} token` : "API key";
    const keyFields = (
      <>
        {selected.apiKeyWarning && (
          <Notice tone="warning" accent>
            <NoticeText>{selected.apiKeyWarning}</NoticeText>
          </Notice>
        )}

        {selectedKeyHelp && (
          <p className="text-sm leading-relaxed text-muted-foreground" data-key-help>
            <a
              href={selectedKeyHelp.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2"
            >
              {selectedKeyHelp.linkText}
              <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
            </a>
            {selectedKeyHelp.hint && <>{" "}{selectedKeyHelp.hint}</>}
          </p>
        )}

        {selectedEndpoints && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">Region</legend>
            <p className="text-xs text-muted-foreground">Choose the region your key was created in.</p>
            <div className="space-y-1.5">
              {selectedEndpoints.map((endpoint) => (
                <label key={endpoint.baseUrl} className="flex min-w-0 items-center gap-2.5 text-sm text-foreground">
                  <input
                    type="radio"
                    name="provider-endpoint"
                    value={endpoint.baseUrl}
                    checked={endpointBaseUrl === endpoint.baseUrl}
                    disabled={projectGuard.disabled}
                    onChange={() => setEndpointBaseUrl(endpoint.baseUrl)}
                    className="h-4 w-4 shrink-0 accent-foreground"
                  />
                  <span className="shrink-0">{endpoint.label}</span>
                  <span className="truncate font-mono text-xs text-muted-foreground">{endpoint.baseUrl}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}

        {isCliProxyCard && existingRouter && isSameExistingRouter ? (
          <Notice tone="info" accent data-router-same-address-rotation>
            <div className="space-y-2">
              <NoticeText>
                Connected to{" "}
                <span className="font-mono text-xs text-foreground">
                  {shortRouterAddress(existingRouter.existingBaseUrl) ?? existingRouter.existingBaseUrl}
                </span>
                . Saving a new key for this address rotates the client key in place and keeps your places, order, and
                billing.
              </NoticeText>
              {canRotateMintedInline ? (
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={rotatingMinted}
                    onClick={() => void handleRotateMintedKey()}
                    data-router-rotate-minted-key
                    className="h-8 text-xs [@media(pointer:coarse)]:min-h-10"
                  >
                    {rotatingMinted ? "Rotating…" : "Rotate Arc-managed key"}
                  </Button>
                </div>
              ) : null}
            </div>
          </Notice>
        ) : isCliProxyCard && existingRouter && !acknowledgeReplace ? (
          <Notice tone="warning" accent data-router-different-address-note>
            <NoticeText>
              {existingRouter.existingBaseUrl
                ? `Saving a different router address replaces the existing CLIProxyAPI connection at ${shortRouterAddress(existingRouter.existingBaseUrl) ?? existingRouter.existingBaseUrl}.`
                : "Saving here replaces the existing CLIProxyAPI connection."}
            </NoticeText>
          </Notice>
        ) : null}

        {selected.baseUrlField && (
          <Field
            label={selected.baseUrlField.label ?? "Base URL"}
            hint={
              endpointBaseUrl.trim().length > 0 && !validUserBaseUrl
                ? "Enter an http:// or https:// address with no embedded credentials."
                : selected.baseUrlField.hint
            }
          >
            <input
              type="url"
              value={endpointBaseUrl}
              disabled={projectGuard.disabled}
              onChange={(e) => setEndpointBaseUrl(e.target.value)}
              onBlur={handleAddressLeft}
              placeholder={selected.baseUrlField.placeholder}
              autoFocus
              aria-label={selected.baseUrlField.label ?? "Base URL"}
              aria-invalid={endpointBaseUrl.trim().length > 0 && !validUserBaseUrl}
              className={inputCls + " font-mono text-xs"}
              onKeyDown={(e) => { if (e.key === "Enter" && canSaveKey && !keyTrialPending) void handleSaveKey(); }}
            />
          </Field>
        )}
        {needsUserBaseUrl && addressDiffers && validUserBaseUrl && hasRouterReplaceChats(routerChats) ? (
          <Notice tone="warning" compact data-address-chats>
            <NoticeText>
              If the new address is another router, chats set to this router's accounts will run on that router's accounts with the same names, so a different account may
              pay.
            </NoticeText>
            <RouterReplaceChatsText chats={routerChats} />
          </Notice>
        ) : null}
        {addressMoves ? (
          <AddressMoveConfirm
            moves={addressMoves}
            maskedAddress={addressMasked}
            checked={movesConfirmed}
            onChange={setMovesConfirmed}
            disabled={projectGuard.disabled}
          />
        ) : null}

        <Field label={keyLabel} hint="Sent directly to the encrypted vault. Provider setup receives only a reference.">
          <div className="relative">
            <input
              type={showKey ? "text" : "password"}
              value={apiKey}
              disabled={projectGuard.disabled}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={selected.placeholder || "Paste your API key"}
              autoFocus={!selected.deviceSignIn && !selected.baseUrlField}
              aria-label={keyLabel}
              className={inputCls + " pr-10 font-mono"}
              onKeyDown={(e) => { if (e.key === "Enter" && canSaveKey && !keyTrialPending) void handleSaveKey(); }}
            />
            {revealButton}
          </div>
        </Field>

        {selectedAccount?.accountPlan && (
          <div className={cn(SECTION_LIST_CLASS, "px-4 py-3")}>
            <PlanSwitch
              words={planWordsFor(selectedAccount.planWords, selectedName)}
              onPlan={onPlan}
              note={savedPlanNote}
              disabled={projectGuard.disabled}
              onChange={setOnPlan}
            />
          </div>
        )}
      </>
    );
    form = selected.deviceSignIn ? (
      // Device-code sign-in leads with its browser-code flow, with a pasted token behind "Use a token instead".
      <>
        {notice && (
          <Notice role="status" tone="danger" accent>
            <NoticeText>{notice}</NoticeText>
          </Notice>
        )}
        <p className="text-sm leading-relaxed text-muted-foreground" data-github-sign-in-lead>
          Sign in with your {deviceProviderLabel} account. Arc shows a code; you enter it on {deviceProviderLabel} and
          approve Arc.
        </p>
        {dataTerms(selectedName, selected.judgement)}
        {primaryAction(`Sign in with ${deviceProviderLabel}`, () => void startDeviceSignIn(), dataTermsSatisfied && !signInTrialPending, signInFreeAiNote, signInFreeAiNoteId)}
        <div className="space-y-4 border-t border-border pt-4" data-github-token-fallback>
          <button
            type="button"
            aria-expanded={tokenFormOpen}
            aria-controls={tokenFormId}
            onClick={() => setTokenFormOpen((open) => !open)}
            className="inline-flex items-center gap-1 rounded-md text-sm font-medium text-foreground underline-offset-2 hover:underline [@media(pointer:coarse)]:min-h-11"
          >
            Use a token instead
            <ChevronDown
              aria-hidden="true"
              className={cn("h-4 w-4 transition-transform motion-reduce:transition-none", tokenFormOpen && "rotate-180")}
            />
          </button>
          {tokenFormOpen && (
            <div id={tokenFormId} className="space-y-4">
              {keyFields}
              {withEndsFreeAiNote(
                <ProjectActionGuardTooltip reason={projectGuard.reason} className="block w-full sm:w-auto">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleSaveKey()}
                    disabled={projectGuard.disabled || !canSaveKey || keyTrialPending}
                    aria-describedby={keyFreeAiNote ? keyFreeAiNoteId : undefined}
                    className="w-full sm:w-auto [@media(pointer:coarse)]:min-h-11"
                  >
                    Save token
                  </Button>
                </ProjectActionGuardTooltip>,
                keyFreeAiNote,
                keyFreeAiNoteId,
              )}
            </div>
          )}
        </div>
      </>
    ) : (
      <>
        {keyFields}
        {dataTerms(selectedName, selected.judgement)}
        {primaryAction("Save provider", () => void handleSaveKey(), canSaveKey && !keyTrialPending, keyFreeAiNote, keyFreeAiNoteId)}
      </>
    );
  } else if (phase === "device-flow" && selected && deviceSignIn) {
    form = (
      <>
        {notice && (
          <Notice role="status" tone="danger" accent>
            <NoticeText>{notice}</NoticeText>
          </Notice>
        )}
        <GitHubDeviceSignIn
          signIn={deviceSignIn}
          providerLabel={
            selected.oauthProviderLabel ??
            (catalogueIdOf(selected) === GITHUB_SIGN_IN_PROVIDER ? "GitHub" : selectedName || "Provider")
          }
          verifyUrl={selected.deviceVerifyUrl}
          onDone={handleGitHubSignedIn}
          onFail={failSignIn}
        />
      </>
    );
  } else if (phase === "custom-provider") {
    form = (
      <>
        <Field label="Provider name">
          <input
            type="text"
            value={cpName}
            onChange={(e) => {
              discardCustomCredential();
              setCpName(e.target.value);
            }}
            placeholder="e.g. My Provider"
            autoFocus
            aria-label="Provider name"
            className={inputCls}
          />
        </Field>
        <div className="space-y-2">
          <p className="text-sm font-medium text-foreground">API type</p>
          <SegmentedFilter
            label="API type"
            value={cpApiType}
            options={[
              { value: "openai", label: "OpenAI-compatible" },
              { value: "ollama", label: "Ollama" },
            ]}
            onChange={(next) => {
              discardCustomCredential();
              setCpApiType(next);
              setCpTestStatus("idle");
              setCpTestMessage("");
              setCpDiscovered(null);
            }}
          />
        </div>
        <Field
          label="Base URL"
          hint={cpApiType === "ollama"
            ? "Base URL only, without /api (e.g. https://my-server:11434). For Ollama's own cloud, choose Ollama Cloud instead."
            : "Host URL without /v1 or /chat/completions (e.g. https://api.example.com). A trailing /v1 is tolerated."}
        >
          <input
            type="text"
            value={cpBaseUrl}
            onChange={(e) => setCpBaseUrl(e.target.value)}
            onBlur={handleAddressLeft}
            placeholder={cpApiType === "ollama" ? "https://my-domain.com:11434" : "https://api.example.com"}
            aria-label="Base URL"
            className={inputCls + " font-mono text-xs"}
          />
        </Field>
        <Field label="API key">
          <div className="relative">
            <input
              type={showKey ? "text" : "password"}
              value={cpApiKey}
              disabled={projectGuard.disabled}
              onChange={(e) => {
                discardCustomCredential();
                setCpApiKey(e.target.value);
              }}
              placeholder={cpApiType === "ollama" ? "a1b2c3d4e5f6..." : "sk-..."}
              aria-label="API key"
              className={inputCls + " pr-10 font-mono"}
            />
            {revealButton}
          </div>
        </Field>
        {/* Test connection */}
        <div className="space-y-2">
          <ProjectActionGuardTooltip reason={projectGuard.reason}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleTestCustomProvider()}
              disabled={projectGuard.disabled || !canTestCustom || cpTestStatus === "testing"}
              className="gap-1.5 [@media(pointer:coarse)]:min-h-11"
            >
              {cpTestStatus === "testing" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : cpTestStatus === "ok" ? (
                <Check className="h-3.5 w-3.5 text-[hsl(var(--status-done))]" aria-hidden="true" />
              ) : cpTestStatus === "fail" ? (
                <X className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />
              ) : (
                <Zap className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Test connection
            </Button>
          </ProjectActionGuardTooltip>
          {cpTestStatus === "ok" && (
            <div className="flex items-center gap-1.5 px-1">
              <Check className="h-3 w-3 shrink-0 text-[hsl(var(--tone-success-fg))]" />
              <span className="text-xs text-[hsl(var(--tone-success-fg))]">{cpTestMessage}</span>
            </div>
          )}
          {cpTestStatus === "fail" && (
            <div className="space-y-1 px-1">
              <div className="flex items-center gap-1.5">
                <X className="h-3 w-3 shrink-0 text-destructive" />
                <span className="text-xs text-destructive">{cpTestMessage}</span>
                {cpTestRaw && (
                  <button
                    type="button"
                    onClick={() => setCpTestShowRaw((v) => !v)}
                    className="ml-1 text-[10px] text-muted-foreground underline hover:text-foreground"
                  >
                    {cpTestShowRaw ? "hide" : "debug"}
                  </button>
                )}
              </div>
              {cpTestShowRaw && cpTestRaw && (
                <pre className="max-h-40 overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-[10px] text-muted-foreground">
                  {cpTestRaw}
                </pre>
              )}
            </div>
          )}
          {cpDiscovered && cpDiscovered.length > 0 && (
            <div className="space-y-1 px-1">
              <p className="text-xs text-muted-foreground">
                Discovered {cpDiscovered.length} model{cpDiscovered.length === 1 ? "" : "s"}. The live list is kept up to date automatically:
              </p>
              <div className="flex flex-wrap gap-1">
                {cpDiscovered.slice(0, 30).map((m) => (
                  <span key={m} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
                    {m}
                  </span>
                ))}
                {cpDiscovered.length > 30 && (
                  <span className="text-[10px] text-muted-foreground">+{cpDiscovered.length - 30} more</span>
                )}
              </div>
            </div>
          )}
        </div>

        {dataTerms(cpName)}
        {primaryAction("Save provider", () => void handleSaveCustomProvider(), canSaveCustom && !keyTrialPending, keyFreeAiNote, keyFreeAiNoteId)}
      </>
    );
  } else if (phase === "error") {
    form = (
      <>
        <Notice role="alert" tone="danger" accent>
          <NoticeText>{errorMsg ?? "An unknown error occurred."}</NoticeText>
        </Notice>
        <Button type="button" onClick={handleRetry} className="w-full sm:w-auto [@media(pointer:coarse)]:min-h-11">
          {selected?.auth === "browser-oauth" ? "Start sign-in again" : "Try again"}
        </Button>
      </>
    );
  }

  if (phase === "saving" || phase === "pending" || trialStatusPending) {
    return (
      <div className="flex min-h-40 flex-col items-center justify-center gap-3" aria-busy="true">
        {showSavingLoader ? (
          <>
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden="true" />
            <p className="text-sm text-muted-foreground">
              {phase === "saving"
                ? selected?.auth === "browser-oauth" && !oauthSessionId
                  ? "Starting the sign-in…"
                  : "Connecting…"
                : "Loading…"}
            </p>
          </>
        ) : null}
      </div>
    );
  }

  if (phase === "restarting") {
    const isRotated = connectedRef.current?.rotated === true;
    return (
      <div className="flex min-h-40 flex-col items-center justify-center gap-3" role="status">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(var(--status-done)/0.12)] [corner-shape:round]">
          <Check className="h-5 w-5 text-[hsl(var(--tone-success-fg))]" aria-hidden="true" />
        </div>
        <p className="text-sm font-medium text-foreground">{isRotated ? "Key rotated" : "Connected"}</p>
        <p className="text-sm text-muted-foreground">
          {isRotated ? "Keeping places, order, and billing…" : "Applying your changes…"}
        </p>
      </div>
    );
  }

  return (
    <div className={STEP_COLUMNS} data-connect-phase={phase}>
      <div className="min-w-0 space-y-6" data-connect-form>
        {form}
      </div>
      {aside ? <div className="min-w-0">{aside}</div> : null}
    </div>
  );
}

/** A labelled field with one quiet line of help under it. */
function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-foreground">{label}</p>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared input class
// ---------------------------------------------------------------------------

// The house's field (ui-surfaces: inputs keep the hairline the operator looks for; focus swaps it for the ring).
const inputCls =
  "w-full h-10 rounded-xl border border-input bg-background px-3.5 text-sm placeholder:text-muted-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/20 disabled:cursor-not-allowed disabled:bg-muted [@media(pointer:coarse)]:h-11";
