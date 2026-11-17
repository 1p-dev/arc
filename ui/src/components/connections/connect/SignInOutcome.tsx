import { Check, Loader2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { afterConnectSteps, fieldShown, type ConnectionStep, type FieldValues } from "../connection-model";
import { BrandMark } from "./brand";
import { tileLabel, type Brand } from "./brand-model";

/** Off to the provider: its own sign-in, in a new tab, and this window waits. */
export function SignIn({ brand, authorizationUrl }: { brand: Brand; authorizationUrl: string }) {
  return (
    <div className="flex flex-col items-center gap-4 py-4 text-center">
      <BrandMark brand={brand} size="lg" />
      <p className="max-w-sm text-sm text-muted-foreground">
        Sign in with your {brand.name} account and allow access. It opens in a new tab, and this window notices when you are done.
      </p>
      <a
        href={authorizationUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-10 items-center gap-3 rounded-full border border-[#747775] bg-white px-5 text-sm font-medium text-[#1f1f1f] shadow-sm transition-colors hover:bg-[#f8f9fa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] dark:border-[#8e918f] dark:bg-[#131314] dark:text-[#e3e3e3] dark:hover:bg-[#1f1f20]"
      >
        {brand.icon && <img src={brand.icon} alt="" className="h-5 w-5" />}
        Continue with {brand.name}
      </a>
      <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
        Waiting for you to finish signing in
      </p>
    </div>
  );
}

/** Done: who is signed in, and what the agents can now use. */
export function Connected({
  brand,
  accountEmail,
  steps,
  values,
  onAfterConnect,
}: {
  brand: Brand;
  accountEmail?: string;
  steps: ConnectionStep[];
  values: FieldValues;
  /** Hands what is left, such as setting an inbox up, to the assistant. */
  onAfterConnect: (prompt: string) => void;
}) {
  const left = afterConnectSteps(steps, values, accountEmail);
  const chosen = steps
    .flatMap((step) => step.form.fields)
    .filter((field) => field.type === "multi-choice" && fieldShown(field, values))
    .flatMap((field) => {
      const picked = values[field.id];
      return (field.options ?? []).filter((option) => Array.isArray(picked) && picked.includes(option.value));
    });
  return (
    <div className="flex flex-col items-center gap-3 py-2 text-center">
      <div className="relative">
        <BrandMark brand={brand} size="lg" />
        <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full bg-emerald-600 text-white ring-2 ring-background">
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </div>
      <p className="text-sm text-muted-foreground">
        {accountEmail ? <>Signed in as <span className="font-medium text-foreground">{accountEmail}</span>.</> : "You are signed in."} Your agents can use it now.
      </p>
      {chosen.length > 0 && (
        <ul className="flex flex-wrap justify-center gap-2" aria-label="Connected">
          {chosen.map((option) => (
            <li key={option.value} className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs">
              {brand.optionIcons[option.value] && <img src={brand.optionIcons[option.value]} alt="" className="h-3.5 w-3.5" />}
              {tileLabel(option.label, brand.name)}
            </li>
          ))}
        </ul>
      )}
      {left.map((next) => (
        <div key={next.title} className="mt-2 w-full space-y-2 rounded-lg border px-4 py-3 text-left">
          <p className="text-sm font-medium">{next.title}</p>
          <p className="text-xs text-muted-foreground">{next.description}</p>
          <Button size="sm" variant="outline" onClick={() => onAfterConnect(next.assistantPrompt)}>
            <Sparkles className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            {next.title} with the assistant
          </Button>
        </div>
      ))}
    </div>
  );
}
