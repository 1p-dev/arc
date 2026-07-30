import { CircleAlert, TriangleAlert } from "lucide-react";
import type { RoutingDiagnostic } from "@/gateway/routing";

export function RoutingDiagnostics(props: {
  diagnostics: RoutingDiagnostic[];
  compact?: boolean;
  className?: string;
}) {
  if (props.diagnostics.length === 0) return null;
  const hasErrors = props.diagnostics.some((diagnostic) => diagnostic.severity === "error");

  return (
    <div
      role={hasErrors ? "alert" : "status"}
      className={`space-y-1.5 ${props.className ?? ""}`}
      data-testid="routing-diagnostics"
    >
      {props.diagnostics.map((diagnostic, index) => {
        const isError = diagnostic.severity === "error";
        const Icon = isError ? CircleAlert : TriangleAlert;
        return (
          <div
            key={`${diagnostic.code}:${diagnostic.ruleIndex ?? "global"}:${diagnostic.predicateIndex ?? "rule"}:${index}`}
            className={`flex items-start gap-2 rounded-lg border px-3 py-2 ${
              isError
                ? "border-destructive/35 bg-destructive/10 text-destructive"
                : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
            }`}
            data-severity={diagnostic.severity}
          >
            <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <p
              className={props.compact ? "text-[11px] leading-relaxed" : "text-sm leading-relaxed"}
            >
              {diagnostic.message}
            </p>
          </div>
        );
      })}
    </div>
  );
}
