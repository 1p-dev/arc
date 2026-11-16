import { Copy } from "lucide-react";
import { SECTION_LIST_CLASS, SubsectionHeader } from "@/components/SectionHeader";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { copyText } from "@/lib/copy-text";
import type { SignedRequestsInstance } from "@/lib/signed-requests";

/**
 * This installation's public identity, under Signed connections: its key ID
 * and public key, each a row with a copy button, which the operator gives a
 * service so it can link the installation to their account. Both are public.
 */

function IdentityRow({ label, value }: { label: string; value: string }) {
  return (
    <li className="flex items-center gap-3 px-4 py-3 sm:px-5" data-signed-identity-row={label}>
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="text-xs text-muted-foreground">{label}</div>
        <code className="block break-all font-mono text-xs text-foreground" data-signed-identity-value={label}>
          {value}
        </code>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-11 w-11 shrink-0 text-muted-foreground hover:text-foreground sm:h-8 sm:w-8"
        title={`Copy ${label}`}
        aria-label={`Copy ${label}`}
        onClick={() => copyText(value, label)}
      >
        <Copy aria-hidden="true" />
      </Button>
    </li>
  );
}

export function SignedIdentity({ instance }: { instance: SignedRequestsInstance }) {
  return (
    <div className="space-y-3" data-signed-identity={"unavailable" in instance ? "unavailable" : "ready"}>
      <SubsectionHeader
        title="This installation’s identity"
        description="Give both to the service so it can link this installation to your account. Neither is a secret."
      />
      {"unavailable" in instance ? (
        <Notice tone="warning" accent compact>
          <NoticeText>This installation&rsquo;s identity could not be read, so it cannot sign requests.</NoticeText>
        </Notice>
      ) : (
        <ul className={SECTION_LIST_CLASS} aria-label="This installation’s identity">
          <IdentityRow label="Key ID" value={instance.keyId} />
          <IdentityRow label="Public key" value={instance.publicKey} />
        </ul>
      )}
    </div>
  );
}
