/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { hasBlockedScripts } from "@/components/workspace/html-blocked-scripts";

describe("hasBlockedScripts", () => {
  it.each([
    ["a script written into the page", "<div id=a></div><script>document.title = 'x'</script>"],
    ["a module written into the page", '<script type="module">console.log(1)</script>'],
    ["a click handler", '<button onclick="go()">Go</button>'],
    ["another site's script", '<script src="https://cdn.example.com/chart.js"></script>'],
    ["another site's script without a scheme", '<script src="//cdn.example.com/chart.js"></script>'],
  ])("is true for %s", (_what, html) => {
    expect(hasBlockedScripts(html)).toBe(true);
  });

  it.each([
    ["a page with no script", "<h1>Hello</h1>"],
    ["a script file beside the page", '<script src="main.js"></script><script src="./js/a.js" type="module"></script>'],
    ["data in a script element", '<script type="application/json">{"a":1}</script>'],
    ["an empty script element", "<script> </script>"],
    ["text that only looks like a handler", "<p>Write it as onclick = go in the notes.</p>"],
  ])("is false for %s", (_what, html) => {
    expect(hasBlockedScripts(html)).toBe(false);
  });
});
