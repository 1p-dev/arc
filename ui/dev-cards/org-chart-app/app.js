/*
 * A test app for the shared org chart (`runtime/assets/apps/org-chart.js`): an arc's divisions and the agents in them,
 * drawn with `PlayerOneUI.orgChart` from nothing but the two tags in `index.html`. `window.__update(kind)` stands in
 * for a live read (`arc.changed`), so a browser can check what a new tree does to the chart; `body[data-opened]` names the
 * last node pressed. Nothing here ships: `org-chart-app.shoot.mjs` serves it under the runtime's own CSP.
 */
(function () {
  const node = (id, label, sublabel, children) => ({ id, label, sublabel, children });
  const base = () => [
    node("mai", "Mai", "Management", [
      node("ui", "UI manager", "Arc UI", [node("ada", "Ada", "Worker"), node("hawk", "Hawk", "Reviewer"), node("pip", "Pip", "Records"), node("wren", "Wren", "Worker")]),
      node("runtime", "Runtime manager", "Arc Runtime", [node("otto", "Otto", "Worker"), node("rec", "Runtime records", "Records")]),
      node("channels", "Channels manager", "Channels", [node("vox", "Vox", "Voice")]),
      node("trust", "Trust manager", "Trust", [node("bram", "Bram", "Worker"), node("sam", "Sam", "Worker")]),
      node("memory", "Memory manager", "Memory", []),
      node("flows", "Flows manager", "Flows", [node("june", "June", "Worker")]),
    ]),
  ];
  let tree = base();
  const chart = window.PlayerOneUI.orgChart(document.getElementById("chart"), {
    nodes: tree,
    title: "Arc organisation",
    focusId: "ui",
    onOpenNode: (opened) => { document.body.dataset.opened = opened.id; },
  });
  window.__chart = chart;
  /** A new tree arrives: "add" brings a worker under UI and drops Sam, "reorder" swaps two divisions. */
  window.__update = (kind) => {
    const next = JSON.parse(JSON.stringify(tree));
    const [top] = next;
    if (kind === "add") {
      top.children[0].children.splice(1, 0, node("new-worker", "Nova", "Worker"));
      top.children[3].children = top.children[3].children.filter((child) => child.id !== "sam");
    } else if (kind === "reorder") {
      top.children.reverse();
    } else if (kind === "reset") {
      tree = base();
      chart.update(tree);
      return;
    }
    tree = next;
    chart.update(tree);
  };
})();
