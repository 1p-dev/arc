import { CircleAlert, TriangleAlert } from "lucide-react";
import type { RoutingDiagnostic } from "@/gateway/routing";
import { Notice, NoticeText } from "@/components/ui/notice";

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
      className={`flex flex-col gap-1.5 ${props.compact ? "items-start " : ""}${props.className ?? ""}`}
      data-testid="routing-diagnostics"
    >
      {props.diagnostics.map((diagnostic, index) => {
        const isError = diagnostic.severity === "error";
        const Icon = isError ? CircleAlert : TriangleAlert;
        return (
          <Notice
            key={`${diagnostic.code}:${diagnostic.ruleIndex ?? "global"}:${diagnostic.predicateIndex ?? "rule"}:${index}`}
            tone={isError ? "danger" : "warning"}
            accent
            compact={props.compact}
            data-severity={diagnostic.severity}
          >
            <Icon aria-hidden="true" />
            <NoticeText>
              {diagnostic.message}
            </NoticeText>
          </Notice>
        );
      })}
    </div>
  );
}
