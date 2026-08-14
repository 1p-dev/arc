import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { UserPromptCard } from "@/components/chat/UserPromptCard";

/**
 * Issue #372: a `user_prompt` tool call persisted with XML-coerced args
 * (`fields: { item: {...} }`) reached `getInitialAnswers`, which iterates
 * `fields` inside a `useState` initialiser. The throw escaped to the root and
 * React unmounted the whole app, so the chat area rendered black on every open
 * even though the transcript was intact.
 *
 * The card must survive any shape here. `args.fields` is unvalidated model
 * output, so these are real payloads, not hypotheticals.
 */
describe("user prompt malformed fields", () => {
  const cases: Array<{ name: string; fields: unknown }> = [
    // The exact shape from the reported tenant: arrays serialised XML-style,
    // where a repeated element collapses into a single `item` key.
    {
      name: "XML-coerced object wrapper",
      fields: {
        item: {
          name: "choice",
          description: "Pick one",
          type: "choice",
          options: { item: [{ value: "a" }, { value: "b" }] },
          skippable: "true",
        },
      },
    },
    { name: "raw JSON string", fields: '[{"id":"a","type":"text","label":"A"}]' },
    { name: "null", fields: null },
    { name: "undefined", fields: undefined },
    { name: "number", fields: 7 },
    { name: "array of non-objects", fields: ["a", 1, null] },
    { name: "array of objects missing id/type", fields: [{ label: "no id" }] },
    { name: "array with an unknown field type", fields: [{ id: "x", type: "wormhole" }] },
  ];

  for (const { name, fields } of cases) {
    it(`renders a notice instead of crashing: ${name}`, () => {
      expect(() =>
        render(
          <UserPromptCard
            args={{ fields } as { fields?: unknown }}
            toolCallId={`malformed-${name}`}
            isRunning
            onSubmit={vi.fn()}
          />,
        ),
      ).not.toThrow();

      expect(screen.getByText(/could not be displayed/i)).toBeInTheDocument();
    });
  }

  it("stays hidden when the malformed prompt already settled", () => {
    // The tool rejected these calls server-side with `no_fields`, so the prompt
    // is over. Surfacing a notice would put a dead question back in the
    // transcript -- the card must render nothing at all.
    const { container } = render(
      <UserPromptCard
        args={{ fields: { item: { type: "choice", name: "c" } } } as { fields?: unknown }}
        toolCallId="settled-malformed"
        result={{ promptId: "p1", status: "error" }}
        isRunning={false}
        onSubmit={vi.fn()}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });

  it("still renders a well-formed field, and keeps valid entries when some are junk", () => {
    render(
      <UserPromptCard
        args={{
          fields: [{ label: "junk, no id" }, { id: "name", type: "text", label: "Your name" }],
        }}
        toolCallId="mixed-validity"
        isRunning
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.getByText("Your name")).toBeInTheDocument();
    expect(screen.queryByText(/could not be displayed/i)).not.toBeInTheDocument();
  });
});
