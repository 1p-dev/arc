/*
 * The live arc's pages as a tab row, mock-up C's: Now, Organization, Activity, Tasks, Decisions and Chats. Now opens
 * first. A page stands in its tab once it is built (`org.js`, `activity.js`, `records.js`, `chats.js`); a page that is
 * not built yet has no tab at all, so nothing on the row promises what is not there (Frank, 25 Nov 2026: hide the tabs
 * that are not ready, and ship each as it is). With Now alone there is no row. The row is a tablist: one tab stop, and
 * the arrow keys, Home and End move between tabs and show each as they go, as a row of views does. In a narrow side
 * panel the row scrolls sideways, and the tab shown is always scrolled into it.
 *
 * Both ways (Frank, 25 Nov 2026): the whole app can be a side panel, with its row, or one page can be a panel of its
 * own. `?tab=<id>` opens at that tab, and `single=1` hides the row, so the page opened is the only one (`app.js`).
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var h = dom.h;

  /** What a tab's number counts, in words, for its hover and its name read aloud. */
  var COUNTED = {
    inbox: function (n) {
      return n + " waiting on you";
    },
    tasks: function (n) {
      return n + " under way: running, waiting or blocked";
    },
  };

  /** Every tab, in order. `count` names a number the page keeps on it; `arcOnly` hides when the scope has no arc. */
  var TABS = [
    { id: "inbox", name: "Inbox", count: "inbox" },
    { id: "now", name: "Now" },
    { id: "organization", name: "Organization", arcOnly: true },
    { id: "activity", name: "Activity" },
    { id: "tasks", name: "Tasks", count: "tasks", arcOnly: true },
    { id: "decisions", name: "Decisions", count: "decisions", arcOnly: true },
    { id: "chats", name: "Chats", count: "chats" },
  ];

  /**
   * `nowPanel` is Now's page; `built` holds the other pages that are built, by tab id (each `{ el }`). When `built.inbox`
   * is present, Inbox is tab 0 and Now follows as tab 1; otherwise Now stays tab 0. `onSelect(id)` hears each change of
   * tab. `opts.single` hides the row for good: one page alone, as a panel of its own. Returns the row (hidden when fewer
   * than two tabs are visible), the extra panels (excluding `nowPanel`), `counts({ inbox, tasks, decisions, chats })`,
   * `setHasArc(flag)`, `hasArc()`, `show(id)`, `current()`, `defaultId` and `single`.
   */
  function mount(nowPanel, onSelect, built, opts) {
    var shown = TABS.filter(function (tab) {
      return tab.id === "now" || !!(built && built[tab.id]);
    });
    var single = !!(opts && opts.single);
    var hasArc = true;
    var row = h("div", { class: "tabs", role: "tablist", "aria-label": "Arc pages", hidden: single || shown.length < 2 });
    var tabs = [];
    var panels = [];
    var extraPanels = [];
    var defaultId = shown[0].id;
    var current = defaultId;

    shown.forEach(function (tab, i) {
      var panel = tab.id === "now" ? nowPanel : built[tab.id].el;
      panel.hidden = i !== 0;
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
        h("span", { class: "tab-name", "data-name": tab.name }, tab.name),
        count,
      );
      button._count = count;
      button._kind = tab.count;
      button._arcOnly = !!tab.arcOnly;
      tabs.push(button);
      panels.push(panel);
      if (tab.id !== "now") extraPanels.push(panel);
      row.appendChild(button);
    });

    function select(index, focus) {
      if (index < 0 || index >= tabs.length || tabs[index].hidden) return;
      tabs.forEach(function (button, i) {
        var on = i === index;
        button.setAttribute("aria-selected", on ? "true" : "false");
        button.tabIndex = on ? 0 : -1;
        panels[i].hidden = !on;
      });
      if (focus) tabs[index].focus();
      // A narrow row scrolls sideways: the tab shown is always in it.
      if (!row.hidden && tabs[index].scrollIntoView) tabs[index].scrollIntoView({ block: "nearest", inline: "nearest" });
      if (current === shown[index].id) return;
      current = shown[index].id;
      onSelect(current);
    }

    function visibleIndices() {
      var out = [];
      for (var i = 0; i < tabs.length; i += 1) {
        if (!tabs[i].hidden) out.push(i);
      }
      return out;
    }

    row.addEventListener("keydown", function (e) {
      var visible = visibleIndices();
      if (!visible.length) return;
      var at = visible.indexOf(tabs.indexOf(document.activeElement));
      if (at < 0) return;
      var last = visible.length - 1;
      var nextPos = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[e.key];
      if (nextPos === undefined) return;
      e.preventDefault();
      select(visible[nextPos], true);
    });

    /** The numbers on Inbox, Tasks, Decisions and Chats, where those tabs are built. */
    function counts(numbers) {
      tabs.forEach(function (button) {
        if (!button._count) return;
        var n = numbers[button._kind] || 0;
        button._count.hidden = n === 0;
        button._count.textContent = String(n);
        var said = COUNTED[button._kind];
        if (said) {
          button._count.title = said(n);
          if (n === 0) button.removeAttribute("aria-label");
          else button.setAttribute("aria-label", button.querySelector(".tab-name").textContent + ", " + said(n));
        }
        var isInbox = button._kind === "inbox" && n > 0;
        var isDecisions = button._kind === "decisions" && n > 0;
        button._count.classList.toggle("primary", isInbox);
        button._count.classList.toggle("quiet", !(isInbox || isDecisions));
      });
    }

    /** Shows or hides arc-only tabs (Organization, Tasks, Decisions). Falls back to tab 0 if the active tab hides. */
    function setHasArc(flag) {
      hasArc = !!flag;
      var visibleCount = 0;
      tabs.forEach(function (button) {
        button.hidden = !hasArc && button._arcOnly;
        if (!button.hidden) visibleCount += 1;
      });
      row.hidden = single || visibleCount < 2;
      var activeIndex = shown.findIndex(function (tab) {
        return tab.id === current;
      });
      if (activeIndex >= 0 && tabs[activeIndex].hidden) select(0, false);
    }

    /** Shows the tab with this id, as a click on it would; a hidden or unknown tab changes nothing. */
    function show(id) {
      var index = shown.findIndex(function (tab) {
        return tab.id === id;
      });
      if (index >= 0 && !tabs[index].hidden) select(index, false);
    }

    return {
      el: row,
      panels: extraPanels,
      counts: counts,
      setHasArc: setHasArc,
      hasArc: function () {
        return hasArc;
      },
      show: show,
      defaultId: defaultId,
      current: function () {
        return current;
      },
      single: single,
    };
  }

  window.ArcLiveTabs = Object.freeze({ mount: mount, TABS: TABS });
})();
