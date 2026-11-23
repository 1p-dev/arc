/*
 * The live arc's pages as a tab row, mock-up C's: Now, Organization, Activity, Tasks, Decisions and Chats. Now is the
 * page that is built and the one that opens; each of the others opens, in its own tab, a calm "Coming soon" that says in
 * one line what it will show (operator, 23 Nov 2026). The row is a tablist: one tab stop, the arrow keys, Home and End
 * move between tabs and show each as they go, as a row of views does.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var h = dom.h;

  /** Each tab, and for those not built yet the line its panel says. `count` names a number the page keeps it. */
  var TABS = [
    { id: "now", name: "Now" },
    { id: "organization", name: "Organization", soon: "The whole organization, drawn: every division and position, and who works where." },
    { id: "activity", name: "Activity", soon: "Every journal entry as it happens, with filters by division, person and kind." },
    { id: "tasks", name: "Tasks", count: "tasks", soon: "Every task in one place, running, waiting, done or blocked, with who holds each." },
    { id: "decisions", name: "Decisions", count: "decisions", soon: "What waits on you and what is already settled, in one list." },
    { id: "chats", name: "Chats", count: "chats", soon: "Every chat in the arc, latest first, with search and a way in." },
  ];

  function soonPanel(tab) {
    return h(
      "section",
      { class: "soon", hidden: true, tabindex: "0" },
      h("span", { class: "soon-ic", "aria-hidden": "true" }, dom.icon("clock", 24, 1.5)),
      h("h2", null, "Coming soon"),
      h("p", null, tab.soon),
    );
  }

  /**
   * `nowPanel` is the page that is built; `onSelect(id)` hears each change of tab. Returns the row, the panels of the
   * tabs not built yet (to place after `nowPanel`), `counts({ tasks, decisions, chats })` and `current()`.
   */
  function mount(nowPanel, onSelect) {
    var row = h("div", { class: "tabs", role: "tablist", "aria-label": "Arc pages" });
    var tabs = [];
    var panels = [];
    var current = TABS[0].id;

    TABS.forEach(function (tab, i) {
      var panel = i === 0 ? nowPanel : soonPanel(tab);
      panel.id = "panel-" + tab.id;
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", "tab-" + tab.id);
      var count = tab.count ? h("span", { class: "count quiet tnum", hidden: true }) : null;
      var button = h(
        "button",
        {
          type: "button",
          role: "tab",
          id: "tab-" + tab.id,
          "aria-controls": panel.id,
          "aria-selected": i === 0 ? "true" : "false",
          tabindex: i === 0 ? "0" : "-1",
          onclick: function () {
            select(i, false);
          },
        },
        tab.name,
        count,
      );
      button._count = count;
      button._kind = tab.count;
      tabs.push(button);
      panels.push(panel);
      row.appendChild(button);
    });

    function select(index, focus) {
      tabs.forEach(function (button, i) {
        var on = i === index;
        button.setAttribute("aria-selected", on ? "true" : "false");
        button.tabIndex = on ? 0 : -1;
        panels[i].hidden = !on;
      });
      if (focus) tabs[index].focus();
      if (current === TABS[index].id) return;
      current = TABS[index].id;
      onSelect(current);
    }

    row.addEventListener("keydown", function (e) {
      var at = tabs.indexOf(document.activeElement);
      if (at < 0) return;
      var last = tabs.length - 1;
      var next = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      select(next, true);
    });

    /** The numbers on Tasks, Decisions and Chats; Decisions turns red while anything waits on the operator. */
    function counts(numbers) {
      tabs.forEach(function (button) {
        if (!button._count) return;
        var n = numbers[button._kind] || 0;
        button._count.hidden = n === 0;
        button._count.textContent = String(n);
        button._count.classList.toggle("quiet", !(button._kind === "decisions" && n > 0));
      });
    }

    /** Shows the tab with this id, as a click on it would; an unknown id changes nothing. */
    function show(id) {
      var index = TABS.findIndex(function (tab) {
        return tab.id === id;
      });
      if (index >= 0) select(index, false);
    }

    return {
      el: row,
      soonPanels: panels.slice(1),
      counts: counts,
      show: show,
      current: function () {
        return current;
      },
    };
  }

  window.ArcLiveTabs = Object.freeze({ mount: mount, TABS: TABS });
})();
