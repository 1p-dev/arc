import { useState } from "react";
import { Check, Copy } from "lucide-react";

/** A line of text the operator copies with one press (a command, a sign-in code), in the PairingPrompt pattern. */
export function CopyBox({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={label ? `${label}: ${text}. Copy` : undefined}
      className="w-full flex items-center justify-between gap-2 bg-muted rounded-lg px-3 py-2.5 text-left hover:bg-muted/80 transition-colors group"
    >
      <code className="text-sm font-mono text-foreground truncate">{text}</code>
      {copied ? (
        <Check className="w-3.5 h-3.5 text-green-500 shrink-0" />
      ) : (
        <Copy className="w-3.5 h-3.5 text-muted-foreground group-hover:text-foreground shrink-0" />
      )}
    </button>
  );
}
