import { useState, type ReactNode } from "react";
import { Copy, KeyRound, Plus } from "lucide-react";
import { CopyablePrompt } from "@/components/CopyablePrompt";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { copyText } from "@/lib/copy-text";
import {
  DEFAULT_HARNESS,
  HARNESS_KEY_PLACEHOLDER,
  HARNESSES,
  harnessAddByHand,
  harnessAgentPrompt,
  harnessSetupPrompt,
  type HarnessId,
} from "@/lib/harnessConnect";
import { PasteKeyField } from "@/components/mcp/PasteKeyField";
import { heldKeySecret, type HarnessKeyRecord, type HeldHarnessKey, type KeySecret } from "@/lib/harnessKeys";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { KEYS_ACTION_BUTTON_CLASS } from "@/components/api-keys/page-classes";
import { cn } from "@/lib/utils";

/**
 * Connecting a harness, drawn the same way everywhere it is shown: the MCP
 * page, and the API keys MCP tab once a key is held. The words and lines come
 * from `lib/harnessConnect`; nothing here restates them.
 */

export function CopyBlock({
  label,
  hint,
  text,
  copyWhat,
  wrap = false,
  secret,
}: {
  label: string;
  hint?: string;
  text: string;
  /** Names the thing copied, for the button and the confirmation. */
  copyWhat: string;
  /** Wrap long lines (a prompt) rather than scroll them (a command). */
  wrap?: boolean;
  /** A key inside the text: masked on screen until revealed, always copied in full. */
  secret?: KeySecret;
}) {
  const shown = secret && !secret.revealed && secret.value ? text.split(secret.value).join(secret.masked) : text;
  // A figure named for what it holds: a code block has no role of its own,
  // so a name on the <pre> itself would be dropped by assistive technology.
  return (
    <figure className="min-w-0 space-y-1.5" aria-label={copyWhat}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{label}</span>
          {hint ? <> · {hint}</> : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            copyText(text, copyWhat);
            if (secret?.value && text.includes(secret.value)) secret.onCopied?.();
          }}
          className={cn(KEYS_ACTION_BUTTON_CLASS, "-mr-2 shrink-0 text-muted-foreground hover:text-foreground")}
          title={`Copy ${copyWhat}`}
          aria-label={`Copy ${copyWhat}`}
        >
          <Copy className="h-4 w-4" aria-hidden="true" /> Copy
        </Button>
      </div>
      <CopyablePrompt
        text={text}
        shown={shown}
        copyWhat={copyWhat}
        wrap={wrap}
        onCopied={() => {
          if (secret?.value && text.includes(secret.value)) secret.onCopied?.();
        }}
      />
    </figure>
  );
}

function SubStep({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="space-y-2">
      <div className="text-xs font-medium text-foreground">
        {n}. {title}
      </div>
      {children}
    </li>
  );
}

type ConnectMode = "agent" | "manual";

/**
 * The MCP page's Harnesses tab: pick the harness (Claude Code first), then either
 * one prompt that has the harness do everything itself, or the command and
 * the short setup prompt to do it by hand. Every block carries the held key,
 * or `<your key>` with a way back to the key step when there is none.
 */
export function HarnessConnect({
  origin,
  held,
  revealed,
  onNeedKey,
  onKeyCopied,
  chosen = null,
  onPasted,
  onNewKey,
}: {
  origin: string;
  held: HeldHarnessKey | null;
  revealed: boolean;
  /** Takes the operator back to the key step; omitted where the key is chosen just above. */
  onNeedKey?: () => void;
  /** An existing key the operator chose whose secret this page does not hold: said plainly, with a field for it. */
  chosen?: HarnessKeyRecord | null;
  /** Takes the secret pasted for `chosen`. */
  onPasted?: (token: string) => void;
  /** Goes to making a new key instead. */
  onNewKey?: () => void;
  /** Told when a block carrying the key is copied. */
  onKeyCopied?: () => void;
}) {
  const [harness, setHarness] = useState<HarnessId>(DEFAULT_HARNESS);
  const [mode, setMode] = useState<ConnectMode>("agent");
  const key = held?.token ?? null;
  const secret = heldKeySecret(held, revealed, onKeyCopied);

  return (
    <div className="space-y-3" data-harness-connect>
      {key ? null : chosen && onPasted ? (
        <Notice tone="warning" accent className="space-y-3" data-harness-key-secret-missing={chosen.id}>
          <NoticeText>
            You chose <span className="font-medium text-foreground">{chosen.name}</span>. This key&rsquo;s secret was
            shown only when it was made. Make a new key, or paste it in. Until then everything below says{" "}
            <code className="font-mono text-foreground">{HARNESS_KEY_PLACEHOLDER}</code>.
          </NoticeText>
          <PasteKeyField record={chosen} onPasted={onPasted} />
          {onNewKey ? (
            <Button variant="outline" size="sm" className={KEYS_ACTION_BUTTON_CLASS} onClick={onNewKey}>
              <Plus aria-hidden="true" />
              Make a new key
            </Button>
          ) : null}
        </Notice>
      ) : (
        <Notice tone="warning" accent data-harness-no-key>
          <NoticeText>
            No key yet, so everything below says <code className="font-mono text-foreground">{HARNESS_KEY_PLACEHOLDER}</code>
            . Choose or create one on Access and it fills in.
          </NoticeText>
          {onNeedKey ? (
            <NoticeEnd>
              <Button variant="outline" size="sm" className={KEYS_ACTION_BUTTON_CLASS} onClick={onNeedKey}>
                <KeyRound aria-hidden="true" />
                Choose a key
              </Button>
            </NoticeEnd>
          ) : null}
        </Notice>
      )}

      <Tabs value={harness} onValueChange={(value) => setHarness(value as HarnessId)}>
        <TabsList variant="segmented" aria-label="Harness" className="h-9">
          {HARNESSES.map((entry) => (
            <TabsTrigger key={entry.id} variant="segmented" value={entry.id} className="h-7 text-xs">
              {entry.label}
            </TabsTrigger>
          ))}
        </TabsList>
        {HARNESSES.map((entry) => (
          <TabsContent key={entry.id} value={entry.id} className="mt-3" data-harness={entry.id}>
            <Tabs value={mode} onValueChange={(value) => setMode(value as ConnectMode)}>
              <TabsList variant="underline" aria-label={`How to connect ${entry.label}`}>
                <TabsTrigger variant="underline" value="agent" className="pb-2 text-xs">
                  Let the agent do it
                </TabsTrigger>
                <TabsTrigger variant="underline" value="manual" className="pb-2 text-xs">
                  Do it myself
                </TabsTrigger>
              </TabsList>
              <TabsContent value="agent" className="mt-3 space-y-2">
                <p className="text-xs text-muted-foreground">
                  Paste this into {entry.called}. It adds Player One, sets
                  itself up and tells you what it can do.
                </p>
                <CopyBlock
                  label="Agent prompt"
                  text={harnessAgentPrompt(entry.id, origin, key)}
                  copyWhat={`${entry.label} agent prompt`}
                  secret={secret}
                  wrap
                />
              </TabsContent>
              <TabsContent value="manual" className="mt-3">
                <ol className="space-y-4">
                  <SubStep n={1} title="Add the server">
                    {harnessAddByHand(entry.id, origin, key).map((snippet) => (
                      <CopyBlock
                        key={snippet.label}
                        label={snippet.label}
                        hint={snippet.where}
                        text={snippet.text}
                        copyWhat={`${snippet.label} setup`}
                        secret={secret}
                      />
                    ))}
                  </SubStep>
                  <SubStep n={2} title={`Then paste this into ${entry.called}`}>
                    <CopyBlock
                      label="Setup prompt"
                      text={harnessSetupPrompt(origin, held?.record.name ?? chosen?.name)}
                      copyWhat="Setup prompt"
                      wrap
                    />
                  </SubStep>
                </ol>
              </TabsContent>
            </Tabs>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
