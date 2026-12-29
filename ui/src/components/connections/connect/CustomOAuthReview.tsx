import { ShieldCheck, ShieldAlert } from "lucide-react";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { CustomOAuthNormalizedConfig } from "../connection-model";

/**
 * Owner confirmation summary shown before capturing/binding and starting a custom OAuth
 * flow. Displays the server-normalized punycode hosts, exact trailing-slash API prefix,
 * scopes, and HTTP method access so the owner confirms every destination on screen.
 */
export function CustomOAuthReview({
  config,
  clientSourceLabel,
}: {
  config: CustomOAuthNormalizedConfig;
  clientSourceLabel: string;
}) {
  const isWrite = config.access === "readwrite";
  const apiTarget = `https://${config.apiHost}${config.apiPathPrefixes[0] ?? "/"}`;

  return (
    <div className="space-y-4">
      <Notice tone={isWrite ? "warning" : "info"} accent compact>
        <NoticeText>
          Review every destination below before signing in. These endpoints, scopes, and access level are locked into
          the Vault item and cannot be changed by an agent or on reconnect.
        </NoticeText>
      </Notice>

      <dl className="divide-y divide-[hsl(var(--divider))] border-y border-[hsl(var(--divider))] text-xs">
        <Row label="Connection name" value={config.name} />
        <Row label="Authorization URL" value={config.authorizeUrl} mono />
        <Row label="Token URL" value={config.tokenUrl} mono detail={`Pinned host: ${config.tokenHost}`} />
        <Row
          label="Revocation URL"
          value={config.revocationUrl ?? "None configured"}
          mono={Boolean(config.revocationUrl)}
          detail={config.revocationHost ? `Pinned host: ${config.revocationHost}` : undefined}
        />
        <Row label="API target" value={apiTarget} mono detail={`Pinned host: ${config.apiHost}`} />
        <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
          <dt className="font-medium text-muted-foreground">HTTP access</dt>
          <dd className="space-y-1">
            <span
              className={
                isWrite
                  ? "inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 font-medium text-amber-700 dark:text-amber-300"
                  : "inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300"
              }
            >
              {isWrite ? (
                <ShieldAlert className="h-3 w-3" aria-hidden="true" />
              ) : (
                <ShieldCheck className="h-3 w-3" aria-hidden="true" />
              )}
              {isWrite ? "Read & write (GET, HEAD, POST, PUT, PATCH, DELETE)" : "Read-only (GET, HEAD)"}
            </span>
            {!isWrite && (
              <p className="text-[11px] text-muted-foreground">
                GET/HEAD filter only; your provider&apos;s OAuth scopes remain the authoritative boundary.
              </p>
            )}
          </dd>
        </div>
        <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
          <dt className="font-medium text-muted-foreground">OAuth scopes</dt>
          <dd className="flex flex-wrap gap-1.5">
            {config.requestedScopes.map((scope) => (
              <code key={scope} className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                {scope}
              </code>
            ))}
          </dd>
        </div>
        <Row
          label="Client auth & PKCE"
          value={`${config.clientAuthMethod === "basic" ? "HTTP Basic header" : "Request body"} · PKCE S256 (always on)`}
        />
        {config.issuer && <Row label="Expected issuer" value={config.issuer} mono />}
        {config.extraAuthorizeParams && Object.keys(config.extraAuthorizeParams).length > 0 && (
          <Row
            label="Extra authorize params"
            value={Object.entries(config.extraAuthorizeParams)
              .map(([key, value]) => `${key}=${value}`)
              .join("&")}
            mono
          />
        )}
        <Row label="Client credentials" value={clientSourceLabel} />
      </dl>
    </div>
  );
}

function Row({ label, value, mono, detail }: { label: string; value: string; mono?: boolean; detail?: string }) {
  return (
    <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-[9rem_1fr] sm:gap-3">
      <dt className="font-medium text-muted-foreground">{label}</dt>
      <dd className="min-w-0 space-y-0.5">
        <div className={mono ? "break-all font-mono text-[11px] text-foreground" : "break-words text-foreground"}>
          {value}
        </div>
        {detail && <div className="font-mono text-[11px] text-muted-foreground">{detail}</div>}
      </dd>
    </div>
  );
}
