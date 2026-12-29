import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice, NoticeText } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { captureVaultMaterial } from "@/gateway/vaultApi";
import {
  buildCustomOAuthCapturePayload,
  canDrawSteps,
  firstProblem,
  initialValues,
  managedCapabilityLabel,
  optionsFrom,
  safeLink,
  textList,
  type ConnectionManifest,
  type CustomOAuthNormalizedConfig,
  type FieldValues,
  type Requirements,
  type VaultClientOption,
} from "./connection-model";
import { CredentialsStep } from "./connect/CredentialsStep";
import { CustomOAuthReview } from "./connect/CustomOAuthReview";
import { OptionsStep } from "./connect/OptionsStep";
import { Connected, SignIn } from "./connect/SignInOutcome";
import { BrandButton, BrandMark, Progress } from "./connect/brand";
import { brandOf } from "./connect/brand-model";

const POLL_MS = 2500;
const CUSTOM_OAUTH_ADAPTER_ID = "custom-oauth";

/** The states a sign-in does not come back from, in words for the person. */
const STATUS_WORDS: Record<string, string> = {
  failed: "The sign-in did not finish. Start it again, or ask the assistant to look at what went wrong.",
  expired: "The sign-in took too long and ran out. Start it again.",
  not_found: "This sign-in is no longer known here. Start it again.",
};

const ERROR_CODE_WORDS: Record<string, string> = {
  pkce_verifier_missing: "Arc restarted or this sign-in session expired before finishing. Start again from this page.",
  issuer_mismatch: "The provider's issuer did not match the configured authorization server. Check your endpoints and try again.",
  missing_refresh_token:
    "The provider did not return a refresh token. Ensure offline access is requested (for Google, add access_type=offline&prompt=consent under More options) and try again.",
};

type Phase =
  | { kind: "managed" }
  | { kind: "form"; index: number }
  | { kind: "review"; config: CustomOAuthNormalizedConfig }
  | { kind: "sign-in"; connectionId: string; authorizationUrl: string }
  | { kind: "done"; accountEmail?: string };

/**
 * One connection, step by step, drawn from what the server says it needs and
 * dressed in the provider's own mark and colour. `reconnect` names a connection
 * already held: its stored app is used again, so it asks no secret.
 */
export function ConnectDialog({
  manifest,
  ownerAgentId,
  reconnect,
  onClose,
  onConnected,
  onAskAssistant,
}: {
  manifest: ConnectionManifest;
  /** The agent the secret is saved for: this installation's default agent, from the catalogue. */
  ownerAgentId: string;
  reconnect?: { itemId: string; capabilities?: string[] };
  onClose: () => void;
  onConnected: () => void;
  /** Hands the connection to the assistant: with a prompt of its own for what is left after connecting. */
  onAskAssistant: (prompt?: string) => void;
}) {
  const gw = useGateway();
  const isCustomOAuth = manifest.id === CUSTOM_OAUTH_ADAPTER_ID;
  const managedOffered = !reconnect && manifest.brokered?.offered === true;
  const managedBlockedReason =
    !reconnect && manifest.brokered && manifest.brokered.offered === false ? manifest.brokered.reason : null;
  const managedCapabilities = manifest.brokered?.offered === true ? manifest.brokered.capabilities : [];
  const brand = useMemo(() => brandOf(manifest), [manifest]);
  const steps = useMemo(
    () => manifest.setup.steps.filter((step) => !reconnect || step.stage !== "credentials"),
    [manifest, reconnect],
  );
  const drawable = canDrawSteps(steps);
  const [usingOwnApp, setUsingOwnApp] = useState(!managedOffered);
  const [phase, setPhase] = useState<Phase>(() => (managedOffered ? { kind: "managed" } : { kind: "form", index: 0 }));
  const [values, setValues] = useState<FieldValues>(() => initialValues(steps));
  const [requirements, setRequirements] = useState<Requirements | null>(null);
  const [vaultClientMode, setVaultClientMode] = useState<"capture" | "existing">("capture");
  const [vaultClients, setVaultClients] = useState<VaultClientOption[]>([]);
  const [loadingVaultClients, setLoadingVaultClients] = useState(false);
  const [selectedVaultClientId, setSelectedVaultClientId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(Boolean(reconnect));
  const triedReconnect = useRef(false);

  // For custom OAuth, load owner-captured Vault items so the owner may reuse an existing client.
  useEffect(() => {
    if (!isCustomOAuth || reconnect) return;
    let active = true;
    setLoadingVaultClients(true);
    void gw
      .request("connections.vaultClients", {})
      .then((res) => {
        if (!active || !res.ok) return;
        const payload = res.payload as { items?: VaultClientOption[] };
        setVaultClients(Array.isArray(payload.items) ? payload.items : []);
      })
      .finally(() => {
        if (active) setLoadingVaultClients(false);
      });
    return () => {
      active = false;
    };
  }, [gw, isCustomOAuth, reconnect]);

  const begin = async (credentialItemId: string | undefined, options: Record<string, unknown>) => {
    const res = await gw.request("connections.start", {
      adapter: manifest.id,
      ...(credentialItemId ? { credentialItemId } : {}),
      options,
    });
    if (!res.ok) throw new Error(res.error?.message ?? "The connection could not start.");
    const started = res.payload as { connectionId?: unknown; authorizationUrl?: unknown };
    const authorizationUrl = safeLink(started.authorizationUrl);
    if (!authorizationUrl || typeof started.connectionId !== "string") {
      throw new Error("The server did not give a sign-in address.");
    }
    setPhase({ kind: "sign-in", connectionId: started.connectionId, authorizationUrl });
  };

  const startManaged = async () => {
    setBusy(true);
    setError(null);
    try {
      await begin(undefined, { capabilities: managedCapabilities });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  };

  // A reconnect first asks nothing: most providers keep all they need in the stored
  // connection. Those that want answers again refuse, and their questions then show.
  useEffect(() => {
    if (!reconnect || triedReconnect.current) return;
    triedReconnect.current = true;
    const reconnectOptions =
      reconnect.capabilities && reconnect.capabilities.length > 0 ? { capabilities: reconnect.capabilities } : {};
    void begin(reconnect.itemId, reconnectOptions)
      .catch((failure: unknown) => {
        // With no questions to fall back on, the refusal is all there is to say.
        if (steps.length === 0) setError(failure instanceof Error ? failure.message : "That did not work.");
      })
      .finally(() => setPreparing(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, [reconnect]);

  // While the person is with the provider, watch for the answer. The provider's
  // own page says when it is done; this page only has to notice.
  const signInGenRef = useRef(0);
  useEffect(() => {
    signInGenRef.current += 1;
    return () => {
      signInGenRef.current += 1;
    };
  }, [phase]);

  const checkSignIn = useCallback(async () => {
    if (phase.kind !== "sign-in") return;
    const gen = signInGenRef.current;
    const res = await gw.request("connections.status", { adapter: manifest.id, connectionId: phase.connectionId });
    if (signInGenRef.current !== gen || !res.ok) return;
    const status = res.payload as { status?: string; accountEmail?: string; errorCode?: string };
    if (status.status === "complete") {
      setPhase({ kind: "done", accountEmail: status.accountEmail });
      onConnected();
    } else if (status.status && STATUS_WORDS[status.status]) {
      const asked = textList(requirements?.permissions);
      setError(
        status.errorCode === "missing_scopes"
          ? `The app did not grant every permission it needs${asked.length ? `: ${asked.join(", ")}` : ""}. Turn them on in the provider's console and save them, then connect again.`
          : (status.errorCode && ERROR_CODE_WORDS[status.errorCode]) || STATUS_WORDS[status.status],
      );
      setPhase(managedOffered ? { kind: "managed" } : { kind: "form", index: 0 });
    }
  }, [gw, managedOffered, manifest.id, onConnected, phase, requirements]);

  useVisiblePolling(() => {
    void checkSignIn();
  }, phase.kind === "sign-in", POLL_MS);

  const step = phase.kind === "form" ? steps[phase.index] : undefined;

  const confirmCustomOAuth = async (config: CustomOAuthNormalizedConfig) => {
    setBusy(true);
    setError(null);
    try {
      const credentialsStep = steps.find((entry) => entry.stage === "credentials");
      const held = credentialsStep?.form.fields.find((field) => field.type === "secret");
      const clientId = typeof values.clientId === "string" && values.clientId.trim() ? values.clientId.trim() : undefined;

      if (vaultClientMode === "existing") {
        if (!selectedVaultClientId) {
          throw new Error("Select a saved Vault client item, or switch to entering your client secret.");
        }
        const bound = await gw.request("connections.bindCustomOAuthClient", {
          sourceItemId: selectedVaultClientId,
          ...(clientId ? { clientId } : {}),
          config,
        });
        if (!bound.ok) throw new Error(bound.error?.message ?? "Could not bind the selected Vault client.");
        const payload = bound.payload as { credentialItemId?: unknown };
        if (typeof payload.credentialItemId !== "string" || !payload.credentialItemId) {
          throw new Error("The server did not return a Vault item for the bound client.");
        }
        await begin(payload.credentialItemId, {});
        return;
      }

      const heldValue = held ? values[held.id] : undefined;
      const rawSecret = typeof heldValue === "string" ? heldValue : "";
      if (!held?.persist) throw new Error("This step has nothing to save.");
      const captureBody = buildCustomOAuthCapturePayload({ rawSecret, clientId, config });
      const baseUrl = gw.httpBaseUrl;
      const token = gw.token; // secret-scan-ok
      if (!baseUrl || !token) throw new Error("Reconnect to the runtime and try again.");
      const captured = await captureVaultMaterial(baseUrl, token, captureBody, {
        operation: "user-prompt",
        agentId: ownerAgentId,
        promptId: `connections-page:${manifest.id}`,
        fieldId: held.id,
        fieldLabel: held.label,
        persist: { ...held.persist, title: `${config.name} client` },
      });
      setValues((current) => ({ ...current, [held.id]: "" }));
      const itemId = captured.persisted?.ref.id;
      if (!itemId) throw new Error("The client credentials were not saved.");
      // Endpoints, scopes, and access are locked inside the Vault item; start takes no endpoint options.
      await begin(itemId, {});
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (phase.kind === "review") {
      await confirmCustomOAuth(phase.config);
      return;
    }
    if (!step || phase.kind !== "form") return;
    if (!(isCustomOAuth && step.stage === "credentials" && vaultClientMode === "existing")) {
      const problem = firstProblem(step, values);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      const options = optionsFrom(steps.slice(0, phase.index + 1), values);
      if (reconnect && phase.index === steps.length - 1) {
        await begin(reconnect.itemId, isCustomOAuth ? {} : options);
      } else if (step.stage === "options") {
        const res = await gw.request("connections.requirements", { adapter: manifest.id, options });
        if (!res.ok) throw new Error(res.error?.message ?? "These answers could not be used.");
        setRequirements(res.payload as Requirements);
        setPhase({ kind: "form", index: phase.index + 1 });
      } else if (isCustomOAuth) {
        const normalized = requirements?.normalized;
        if (!normalized) {
          throw new Error("Return to the previous step to validate your endpoints first.");
        }
        if (vaultClientMode === "existing") {
          if (!selectedVaultClientId) {
            throw new Error("Select a saved Vault item, or switch to entering your client secret.");
          }
        } else {
          const held = step.form.fields.find((field) => field.type === "secret");
          const heldValue = held ? values[held.id] : undefined;
      const rawSecret = typeof heldValue === "string" ? heldValue : "";
          const clientId = typeof values.clientId === "string" ? values.clientId : undefined;
          // Validate JSON/clientId syntax locally before moving to the Review & Confirm screen.
          buildCustomOAuthCapturePayload({ rawSecret, clientId, config: normalized });
        }
        setPhase({ kind: "review", config: normalized });
      } else {
        const held = step.form.fields.find((field) => field.type === "secret");
        const value = held ? values[held.id] : undefined;
        if (!held?.persist || typeof value !== "string") {
          throw new Error("This step has nothing to save.");
        }
        const baseUrl = gw.httpBaseUrl;
        const token = gw.token; // secret-scan-ok
        if (!baseUrl || !token) throw new Error("Reconnect to the runtime and try again.");
        const captured = await captureVaultMaterial(baseUrl, token, value, {
          operation: "user-prompt",
          agentId: ownerAgentId,
          promptId: `connections-page:${manifest.id}`,
          fieldId: held.id,
          fieldLabel: held.label,
          persist: held.persist,
        });
        setValues((current) => ({ ...current, [held.id]: "" }));
        const itemId = captured.persisted?.ref.id;
        if (!itemId) throw new Error("The secret was not saved.");
        await begin(itemId, optionsFrom(steps, values));
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  };

  const title =
    phase.kind === "done"
      ? `${brand.label} is connected`
      : phase.kind === "managed"
        ? `Connect ${brand.label}`
        : phase.kind === "review"
          ? `Confirm ${phase.config.name}`
          : phase.kind === "form" && step
            ? step.form.title
            : `Sign in with ${brand.name}`;
  const description =
    phase.kind === "managed"
      ? `Sign in with your ${brand.name} account: no app setup needed.`
      : phase.kind === "review"
        ? "Confirm the exact endpoints, scopes, and HTTP access before locking them into Vault."
        : phase.kind === "form" && step?.form.description
          ? step.form.description
          : undefined;
  // Without a colour of its own the accents fall back to the theme's ring, which reads in both themes.
  const style = { "--brand": brand.accent ?? "hsl(var(--ring))" } as CSSProperties;
  const stage =
    phase.kind === "form"
      ? phase.index
      : phase.kind === "review"
        ? Math.max(0, steps.length - 1)
        : phase.kind === "sign-in"
          ? steps.length
          : steps.length + 1;
  const showOwnAppProgress = drawable && usingOwnApp && phase.kind !== "done" && phase.kind !== "managed";
  const selectedVaultClient = vaultClients.find((item) => item.id === selectedVaultClientId);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
        style={style}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          if (phase.kind === "managed") {
            event.preventDefault();
          }
        }}
      >
        <div className="h-1 w-full shrink-0 bg-[var(--brand)]" aria-hidden="true" />
        <DialogHeader className="shrink-0 space-y-3 px-5 pb-4 pt-5 text-left sm:px-6">
          <div className="flex items-center gap-3 pr-6">
            <BrandMark brand={brand} />
            <div className="min-w-0">
              <DialogTitle className="text-lg leading-tight">{title}</DialogTitle>
              {description && <DialogDescription className="mt-1">{description}</DialogDescription>}
            </div>
          </div>
          {showOwnAppProgress && <Progress steps={steps} stage={stage} brand={brand} />}
        </DialogHeader>

        <QuietScroller frameClassName="flex-auto border-t" className="overflow-y-auto px-5 py-5 sm:px-6">
          {managedBlockedReason && phase.kind === "form" && phase.index === 0 && (
            <Notice tone="info" accent compact className="mb-4">
              <NoticeText>{managedBlockedReason}</NoticeText>
            </Notice>
          )}
          {phase.kind === "managed" ? (
            <div className="space-y-4">
              {managedCapabilities.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">What this connects</p>
                  <ul className="flex flex-wrap gap-2" aria-label="What this connects">
                    {managedCapabilities.map((cap) => (
                      <li key={cap} className="inline-flex items-center rounded-full border bg-muted/40 px-2.5 py-1 text-xs font-medium">
                        {managedCapabilityLabel(manifest.id, cap)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {manifest.id === "google-workspace" ? (
                <p className="text-xs text-muted-foreground">
                  {"Reading your inbox isn't included. To let your agent read mail too,"}
                  {" "}
                  <button
                    type="button"
                    className="inline rounded-sm font-medium text-[var(--brand)] underline-offset-2 hover:underline focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setUsingOwnApp(true);
                      setPhase({ kind: "form", index: 0 });
                    }}
                  >
                    use your own app
                  </button>
                  {" "}
                  {"(Personal mode)."}
                </p>
              ) : manifest.id === "microsoft-365" ? (
                <p className="text-xs text-muted-foreground">
                  {"Reading your inbox isn't included. To let your agent read mail too,"}
                  {" "}
                  <button
                    type="button"
                    className="inline rounded-sm font-medium text-[var(--brand)] underline-offset-2 hover:underline focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setUsingOwnApp(true);
                      setPhase({ kind: "form", index: 0 });
                    }}
                  >
                    use your own app
                  </button>
                  {"."}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {"Want to connect directly?"}
                  {" "}
                  <button
                    type="button"
                    className="inline rounded-sm font-medium text-[var(--brand)] underline-offset-2 hover:underline focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setUsingOwnApp(true);
                      setPhase({ kind: "form", index: 0 });
                    }}
                  >
                    Use your own app
                  </button>
                  {"."}
                </p>
              )}
            </div>
          ) : !drawable ? (
            <p className="text-sm text-muted-foreground">
              This one needs answers this page cannot ask yet. The assistant can take you through it.
            </p>
          ) : preparing ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              Getting the sign-in ready
            </p>
          ) : phase.kind === "done" ? (
            <Connected
              brand={brand}
              accountEmail={phase.accountEmail}
              steps={steps}
              values={values}
              onAfterConnect={(prompt) => onAskAssistant(prompt)}
            />
          ) : phase.kind === "sign-in" ? (
            <SignIn brand={brand} authorizationUrl={phase.authorizationUrl} />
          ) : phase.kind === "review" ? (
            <CustomOAuthReview
              config={phase.config}
              clientSourceLabel={
                vaultClientMode === "existing"
                  ? `Existing Vault item: ${selectedVaultClient?.title ?? selectedVaultClientId}`
                  : "New owner capture (encrypted into Vault together with these endpoints)"
              }
            />
          ) : step?.stage === "credentials" ? (
            <CredentialsStep
              brand={brand}
              step={step}
              requirements={requirements}
              values={values}
              onChange={(id, value) => setValues((current) => ({ ...current, [id]: value }))}
              vaultPicker={
                isCustomOAuth
                  ? {
                      mode: vaultClientMode,
                      onModeChange: (mode) => {
                        setError(null);
                        setVaultClientMode(mode);
                      },
                      items: vaultClients,
                      loading: loadingVaultClients,
                      selectedItemId: selectedVaultClientId,
                      onSelectItem: (id) => {
                        setError(null);
                        setSelectedVaultClientId(id);
                      },
                    }
                  : undefined
              }
            />
          ) : step ? (
            <OptionsStep
              brand={brand}
              step={step}
              values={values}
              onChange={(id, value) => setValues((current) => ({ ...current, [id]: value }))}
            />
          ) : null}

          {error && (
            <Notice tone="danger" accent compact className="mt-4">
              <NoticeText>{error}</NoticeText>
            </Notice>
          )}
        </QuietScroller>

        <div className="flex shrink-0 flex-col-reverse gap-2 border-t bg-muted/30 px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          {phase.kind === "done" ? (
            <span />
          ) : (
            <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => onAskAssistant()}>
              <Sparkles className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Set up with the assistant
            </Button>
          )}
          <div className="flex gap-2 sm:justify-end">
            {managedOffered && phase.kind === "form" && phase.index === 0 && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setUsingOwnApp(false);
                  setPhase({ kind: "managed" });
                }}
              >
                Back
              </Button>
            )}
            {((phase.kind === "form" && phase.index > 0) || phase.kind === "review") && !reconnect && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setPhase({
                    kind: "form",
                    index: phase.kind === "review" ? Math.max(0, steps.length - 1) : phase.index - 1,
                  });
                }}
              >
                Back
              </Button>
            )}
            {phase.kind === "done" ? (
              <BrandButton branded={Boolean(brand.accent)} onClick={onClose}>Done</BrandButton>
            ) : phase.kind === "managed" ? (
              <BrandButton branded={Boolean(brand.accent)} disabled={busy} onClick={() => void startManaged()}>
                {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                Continue with {brand.name}
              </BrandButton>
            ) : (
              drawable &&
              !preparing &&
              (phase.kind === "review" || (phase.kind === "form" && step)) && (
                <BrandButton branded={Boolean(brand.accent)} disabled={busy} onClick={() => void submit()}>
                  {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  {phase.kind === "review" ? "Confirm & continue to sign in" : (step?.form.submitLabel ?? "Continue")}
                </BrandButton>
              )
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
