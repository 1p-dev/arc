/**
 * A form's description and every field's description draw through the same
 * inline Markdown a caption takes (Text.tsx, InlineMarkdown): a setup form
 * showed its links literally before. Links obey the card's allow-list and
 * open in a new tab, bold and inline code render, a single newline is a line
 * break, and HTML stays text.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import FormFlow from "./FormFlow";
import TextField from "./TextField";
import { host } from "./test-host";
import { host as hostB } from "./test-host-b";

const submit = { event: { name: "submit" } };

describe("descriptions in Markdown", () => {
  it("draws a field's description with its link, bold, code and line break, and keeps it the field's description", () => {
    const { container } = render(
      <TextField
        {...host()}
        label="Secret key"
        description={"Find it under **Developers** in [the dashboard](https://dashboard.stripe.com/apikeys).\nIt starts with `sk_live_`."}
      />,
    );
    const link = screen.getByRole("link", { name: "the dashboard" });
    expect(link).toHaveAttribute("href", "https://dashboard.stripe.com/apikeys");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    const desc = container.querySelector(".uc-field-desc") as HTMLElement;
    expect(desc.querySelector("strong")?.textContent).toBe("Developers");
    expect(desc.querySelector("code")?.textContent).toBe("sk_live_");
    expect(desc.querySelector("br")).not.toBeNull();
    expect(desc.textContent).not.toContain("**");
    expect(screen.getByLabelText("Secret key")).toHaveAccessibleDescription(/Find it under Developers in the dashboard/);
  });

  it("keeps a link outside the allow-list as text, and HTML as text", () => {
    const { container } = render(
      <TextField {...host()} label="Notes" description={"[click](javascript:alert(1)) and <b>bold</b> <img src=x onerror=alert(1)>"} />,
    );
    const desc = container.querySelector(".uc-field-desc") as HTMLElement;
    expect(desc.querySelector("a")).toBeNull();
    expect(desc.querySelector("b, img, script")).toBeNull();
    expect(desc.textContent).toContain("click");
  });

  it("draws the form's own description the same way", () => {
    const { container } = render(
      <FormFlow {...hostB("f")} action={submit} title="Connect Stripe" description={"Keys from [Stripe](https://dashboard.stripe.com).\n**Test** first."}>
        <TextField {...host({ id: "acct" })} label="Account name" />
      </FormFlow>,
    );
    const sub = container.querySelector(".uc-form-sub") as HTMLElement;
    expect(sub.querySelector("a")).toHaveAttribute("href", "https://dashboard.stripe.com");
    expect(sub.querySelector("strong")?.textContent).toBe("Test");
    expect(sub.querySelector("br")).not.toBeNull();
    expect(sub.textContent).not.toContain("[Stripe]");
  });
});
