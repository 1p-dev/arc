import { Copy } from "lucide-react";
import { copyText } from "@/lib/copy-text";
import { harnessConnectLines, harnessSetupPrompt } from "@/lib/harnessConnect";

/**
 * The two steps that connect a coding harness to Easy, drawn the same way in
 * both places that show them: the MCP page, with `<key>` where the key goes,
 * and the dialog that shows a new key once, with the key already in. The words
 * and lines come from `lib/harnessConnect`; nothing here restates them.
 */

export function CopyBlock({
  label,
  hint,
  text,
  copyWhat,
  wrap = false,
}: {
  label: string;
  hint?: string;
  text: string;
  /** Names the thing copied, for the button and the confirmation. */
  copyWhat: string;
  /** Wrap long lines (a prompt) rather than scroll them (a command). */
  wrap?: boolean;
}) {
  // A figure named for what it holds: a code block has no role of its own,
  // so a name on the <pre> itself would be dropped by assistive technology.
  return (
    <figure className="space-y-1" aria-label={copyWhat}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{label}</span>
          {hint ? <> · {hint}</> : null}
        </div>
        <button
          type="button"
          onClick={() => copyText(text, copyWhat)}
          className="inline-flex shrink-0 items-center gap-1 rounded text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title={`Copy ${copyWhat}`}
          aria-label={`Copy ${copyWhat}`}
        >
          <Copy size={12} aria-hidden="true" /> Copy
        </button>
      </div>
      <pre
        className={`overflow-x-auto rounded-md bg-muted/60 p-2.5 font-mono text-[11px] leading-relaxed ${
          wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
        }`}
      >
        {text}
      </pre>
    </figure>
  );
}

/** Step 1: one line of setup per harness. */
export function HarnessConnectList({ origin, token }: { origin: string; token: string }) {
  return (
    <div className="space-y-3" data-harness-connect-lines>
      {harnessConnectLines(origin, token).map((entry) => (
        <CopyBlock
          key={entry.harness}
          label={entry.harness}
          hint={entry.where}
          text={entry.line}
          copyWhat={`${entry.harness} setup`}
        />
      ))}
    </div>
  );
}

/** Step 2: the prompt that has the harness set itself up. */
export function HarnessSetupPromptBox({ origin, keyLabel }: { origin: string; keyLabel?: string }) {
  return (
    <CopyBlock
      label="Setup prompt"
      hint="Paste it into your harness once the server is added."
      text={harnessSetupPrompt(origin, keyLabel)}
      copyWhat="Setup prompt"
      wrap
    />
  );
}
