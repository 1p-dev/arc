/* eslint-disable react-refresh/only-export-components */
import { CircleHelp, ExternalLink } from "lucide-react";
import { useNavigate } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";

const REACT_MARKDOWN_PLUGINS = [remarkGfm];

interface JobNeedsInputCardProps {
  jobId: string;
  body: string;
}

/**
 * Renders the operator-input request injected into the originating session
 * when a coordinator calls `job_request_input`. The plugin emits a
 * user-role message of the form:
 *
 *   [[e:job-needs-input]] {"jobId":"<id>"}
 *
 *   **Job "<title>" needs your input before it can finish.**
 *
 *   <summary>
 *
 *   1. <question 1>
 *   2. <question 2>
 *
 *   Reply with your decision. To unblock the job, call
 *   job_provide_input(jobId: "<id>", answer: "...").
 *
 * `UserMessage` detects the marker and swaps the raw text for this card:
 * an amber attention banner with the body rendered as markdown and a link
 * to the job's page. The "call job_provide_input(...)" footer line is the
 * LLM's copy and is stripped from the operator view.
 */
export function JobNeedsInputCard({ jobId, body }: JobNeedsInputCardProps) {
  const navigate = useNavigate();
  // Drop the trailing "Reply with your decision. To unblock the job, call
  // job_provide_input(...)" boilerplate -- it's the LLM's how-to-resume,
  // not something the operator reading the chat needs to see.
  const operatorBody = body
    .replace(/\n+Reply with your decision\. To unblock[\s\S]*$/i, "")
    .trim();

  return (
    <div className="flex w-full justify-start">
      <Notice tone="warning" accent className="w-full max-w-3xl">
        <CircleHelp aria-hidden="true" />
        <NoticeTitle>Job needs your input</NoticeTitle>
        <NoticeEnd>
          <button
            onClick={() => navigate(`/jobs/${jobId}`)}
            className="inline-flex items-center gap-1 text-[12px] text-muted-foreground underline hover:text-foreground"
            title="Open the job page"
          >
            <ExternalLink className="h-3 w-3" />
            Open job
          </button>
        </NoticeEnd>

        {operatorBody.length > 0 && (
          <div
            className="prose prose-sm dark:prose-invert max-w-none py-1 text-[13px] text-foreground
                       prose-headings:text-foreground prose-strong:text-foreground
                       prose-p:my-1 prose-ul:my-1 prose-ol:my-1"
          >
            <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS} components={OUTSIDE_LINK_COMPONENTS}>{operatorBody}</ReactMarkdown>
          </div>
        )}

        <NoticeText className="text-muted-foreground">
          Reply here with your decision and the coordinator will resume.
        </NoticeText>
      </Notice>
    </div>
  );
}

const MARKER = "[[e:job-needs-input]]";

export interface ParsedJobNeedsInput {
  jobId: string;
  body: string;
}

/**
 * Detects the job-needs-input marker on a user message and parses its
 * payload + body. Returns null when the message is a normal user message
 * or the marker payload is missing the jobId.
 */
export function parseJobNeedsInputMarker(text: string): ParsedJobNeedsInput | null {
  if (!text.startsWith(MARKER)) return null;
  const newlineIdx = text.indexOf("\n");
  const firstLine = newlineIdx === -1 ? text : text.slice(0, newlineIdx);
  const rest = newlineIdx === -1 ? "" : text.slice(newlineIdx + 1);
  const jsonPart = firstLine.slice(MARKER.length).trim();
  try {
    const data = JSON.parse(jsonPart);
    const jobId = typeof data?.jobId === "string" ? data.jobId : "";
    if (!jobId) return null;
    return { jobId, body: rest.trim() };
  } catch {
    return null;
  }
}
