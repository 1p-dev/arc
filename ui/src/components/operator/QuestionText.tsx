/**
 * A question to the operator, and its context, drawn from `@/lib/question-text`: the one reader of their words, so
 * the org pop-up, the bell and the Alerts page show the same formatting (Frank, 26 Nov 2026: "no formatting, links
 * dont work"). Text nodes only: nothing here sets HTML. A link is one the cards' allow-list passed, and it opens in a
 * new tab that cannot reach back to Arc.
 */
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { questionBlocks, questionInline, type QuestionBlock, type QuestionInline } from "@/lib/question-text";

function inlineNodes(nodes: QuestionInline[]): ReactNode[] {
  return nodes.map((node, i) => {
    switch (node.t) {
      case "text":
        return node.text;
      case "br":
        return <br key={i} />;
      case "strong":
        return (
          <strong key={i} className="font-semibold">
            {inlineNodes(node.children)}
          </strong>
        );
      case "em":
        return <em key={i}>{inlineNodes(node.children)}</em>;
      case "code":
        return (
          <code key={i} className="rounded bg-muted px-1 py-px font-mono text-[0.92em]">
            {node.text}
          </code>
        );
      case "link":
        return (
          <a key={i} href={node.href} target="_blank" rel="noopener noreferrer" className="break-all text-primary underline underline-offset-2 hover:no-underline">
            {inlineNodes(node.children)}
          </a>
        );
      default:
        return null;
    }
  });
}

function blockNode(block: QuestionBlock, i: number): ReactNode {
  if (block.t === "p") return <p key={i}>{inlineNodes(block.children)}</p>;
  const items = block.items.map((item, j) => <li key={j}>{inlineNodes(item)}</li>);
  return block.t === "ul" ? (
    <ul key={i} className="list-disc space-y-0.5 pl-4">
      {items}
    </ul>
  ) : (
    <ol key={i} start={block.start} className="list-decimal space-y-0.5 pl-4">
      {items}
    </ol>
  );
}

/** The question: bold, italic, code and line breaks, inside the caller's own element (it is a title, or sits in one). */
export function QuestionTitle({ text }: { text: string }) {
  return <>{inlineNodes(questionInline(text))}</>;
}

/** The context: paragraphs, short lists and links, as a block of its own. */
export function QuestionContext({ text, className, testId }: { text: string; className?: string; testId?: string }) {
  const blocks = questionBlocks(text);
  if (blocks.length === 0) return null;
  return (
    <div data-testid={testId} className={cn("space-y-1 break-words", className)}>
      {blocks.map(blockNode)}
    </div>
  );
}
