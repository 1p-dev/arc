/*
 * The live arc's Organization tab (mock-up B, the map): the arc drawn as Arc's own org chart, which Arc ships to apps
 * (`__ui/org-chart.js`, `PlayerOneUI.orgChart`) and which drags and wheel-zooms as the flow map does (Frank, 23 Nov
 * 2026). The tree is `org-tree.js`'s: the arc's own chat alone on top, its chats in no division and its divisions under
 * it. The chart fits the whole tree in its box when it opens, each time the tab is shown and when the box changes size.
 * A press on a box opens its detail beside the map, or as a sheet from the bottom at a side panel's or a phone's width:
 * who it is, where it sits and whom it reports to, its status line and latest entry, and the sessions under it. Titles
 * are the click (Frank, 25 Nov 2026): the name at the top of the detail opens its chat, and so does each session's name,
 * with no separate Open buttons. A division shows at most 24 chats, and its rest are one counted box: a press on it
 * opens the group in place, with "Show fewer" after the whole list to fold it again, and the page keeps what was open
 * from read to read (Frank, 25 Nov 2026). A search above the map lists the boxes that match and lights them; a folded
 * chat it finds lights its group's box, and a press on it opens the group first, so its box is there to bring into
 * view. When the chart did not load, one calm line says so and the same boxes are a plain list, folded the same, which
 * the search and the detail work on just the same.
 *
 * It reads nothing of its own: every read of the arc brings `read.tree` and `read.entries`. Names, notes and status
 * lines were written by agents: text only, never markup.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var orgTree = window.ArcLiveOrgTree;
  var h = dom.h;

  /** A search's words are cut at this many characters when they are said back. */
  var SAY_MAX = 60;
  /** The map's stage is never shorter than this; otherwise it fills the window below its top. */
  var STAGE_MIN_PX = 320;
  /** The room the page keeps under its last part (`.c`'s padding in `pulse.css`). */
  var PAGE_FOOT_PX = 40;
  /** The gap above the hint line, when it shows. */
  var HINT_GAP_PX = 8;
  var SEARCH_WORDS = "Search agents, sessions, chats";
  var HINT = "Drag to pan · scroll to zoom · click a box for its detail";
  var DOT = { active: "running", waiting: "warn", blocked: "bad", failed: "bad", completed: "done", stopped: "off" };
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };
  /** How a lit box wears it: a ring and the accent's fill (opaque, as anything under text must be). */
  var LIT = "box-shadow: 0 0 0 2px hsl(var(--status-running)); background-color: hsl(var(--accent));";
  var ROW_FACE_PX = 24;
  var DETAIL_FACE_PX = 40;

  function cut(text, max) {
    var chars = Array.from(text);
    return chars.length > max ? chars.slice(0, max - 1).join("").replace(/\s+$/, "") + "…" : text;
  }

  function keyOf(item) {
    return item.id;
  }

  /**
   * A row of a list on this page: the agent's face, a name and a line. The name is the row's one control, a title that
   * does `press(id)`: in the detail it opens that chat (`chat`), in the search's results and the plain list it opens the
   * box's detail, as a press on the map does. A plain-list row carries the chart's box attribute, so a search lights it
   * as it lights the map. A group's row in the plain list ("6 more chats", "Show fewer") has no face, and its name is
   * the button that opens or folds the group, saying which it is (`aria-expanded`).
   */
  function rowSpec(press, opts) {
    var plain = !!(opts && opts.plain);
    var chat = !!(opts && opts.chat);
    function faceKey(item) {
      return (item.agentId || "") + "\n" + item.name;
    }
    function fill(row, item) {
      if (!item.toggle && row._face !== faceKey(item)) {
        row.replaceChild(dom.face(item.agentId, item.name, ROW_FACE_PX), row.firstChild);
        row._face = faceKey(item);
      }
      var name = row.querySelector(".n");
      name.textContent = item.name;
      if (item.toggle) name.setAttribute("aria-expanded", String(!!item.expanded));
      var line = row.querySelector("small");
      line.textContent = item.sub;
      line.hidden = !item.sub;
      row.classList.toggle("warn", !!item.warning);
      if (plain) row.style.setProperty("--d", String(Math.min(item.depth, 6)));
    }
    return {
      key: keyOf,
      make: function (item) {
        var name = h("button", {
          type: "button",
          class: "title-link n",
          title: chat ? "Open the chat" : null,
          onclick: function () {
            press(item.id);
          },
        });
        var lead = item.toggle ? h("span", { class: "org-gap", "aria-hidden": "true" }) : dom.face(item.agentId, item.name, ROW_FACE_PX);
        var row = h("li", { class: item.toggle ? "org-row org-more" : "org-row", "data-org-chart-node": plain ? item.id : null }, lead, h("span", { class: "org-rt" }, name, h("small")));
        row._face = faceKey(item);
        fill(row, item);
        return row;
      },
      update: fill,
    };
  }

  /**
   * The detail of the box last pressed. `lookup(id)` is what the last read knows of a box, `clock()` the time of that
   * read, and `onToggle(open)` hears it open and close. The name at its top opens the box's chat (a division's is its
   * lead's); a box gone from the arc keeps its name, as plain text, and says it has gone.
   */
  function mountDetail(ctx, lookup, clock, onToggle) {
    var openId = null;
    var opener = null;
    var shownName = null;
    var face = h("span", { class: "org-face" });
    var titleLink = h("button", {
      type: "button",
      class: "title-link",
      onclick: function () {
        var item = openId && lookup(openId);
        if (item && item.chat) ctx.openChat(item.chat);
      },
    });
    var titleText = h("span");
    var title = h("h2", { id: "org-detail-name", tabindex: "-1" }, titleLink, titleText);
    var meta = h("p", { class: "org-meta" });
    var close = h("button", { type: "button", class: "org-x", "aria-label": "Close", title: "Close", onclick: hide }, dom.icon("x", 16));
    var status = h("p", { class: "org-status" });
    var latestHead = h("p", { class: "hl" });
    var latestNote = h("p", { class: "note" });
    var latestDot = h("span", { class: "dot", "aria-hidden": "true" });
    var latestWhen = h("span", { class: "tnum" });
    var latest = h("div", { class: "org-latest" }, h("h3", { class: "org-lh" }, "Latest entry"), latestHead, latestNote, h("p", { class: "when" }, latestDot, latestWhen));
    var noLatest = h("p", { class: "quiet" }, "No journal entry from this chat yet.");
    var sessionWord = h("span");
    var sessionCount = h("span", { class: "count quiet tnum" });
    var sessionRows = h("ul", { class: "org-rows", "aria-label": "Sessions" });
    var sessions = dom.held(sessionRows, dom.keyedList(sessionRows, rowSpec(ctx.openChat, { chat: true })), keyOf);
    var noSessions = h("p", { class: "quiet" });
    var gone = h("p", { class: "quiet", hidden: true }, "This is no longer in the arc.");
    var body = h("div", { class: "org-pb" }, status, latest, noLatest, h("div", { class: "org-sess" }, h("h3", { class: "org-lh" }, sessionWord, sessionCount), sessions.pill, sessionRows, noSessions));
    var el = h("aside", { class: "org-panel", role: "dialog", "aria-labelledby": "org-detail-name", hidden: true }, h("div", { class: "org-ph" }, face, h("div", { class: "org-pt" }, title, meta), close), gone, body);

    /** The name at the top: the way into its chat while there is one, else plain text. */
    function name(text, chat, kind) {
      titleLink.hidden = !chat;
      titleText.hidden = !!chat;
      titleLink.textContent = chat ? text : "";
      titleText.textContent = chat ? "" : text;
      titleLink.title = kind === "division" ? "Open the lead's chat" : "Open the chat";
    }

    /** The open box's detail, from the last read. */
    function fill() {
      var item = openId && lookup(openId);
      gone.hidden = !!item;
      body.hidden = !item;
      if (!item) {
        if (shownName !== null) name(shownName, null, null);
        return;
      }
      shownName = item.name;
      var key = (item.agentId || "") + "\n" + item.name;
      if (face._key !== key) {
        face.textContent = "";
        face.appendChild(dom.face(item.agentId, item.name, DETAIL_FACE_PX));
        face._key = key;
      }
      name(item.name, item.chat, item.kind);
      meta.textContent = item.meta;
      status.textContent = item.status;
      status.hidden = !item.status;
      var entry = item.latest;
      latest.hidden = !entry;
      noLatest.hidden = item.kind !== "session" || !!entry;
      if (entry) {
        var head = model.titleOf(entry);
        latestHead.textContent = head;
        latestNote.textContent = entry.note;
        latestNote.hidden = !entry.note || entry.note.trim() === head;
        latestDot.className = "dot " + (DOT[entry.status] || "running");
        var word = STATUS_WORDS[entry.status] || entry.status || "";
        latestWhen.textContent = word;
        if (entry.at) latestWhen.append(word ? " · " : "", dom.time(entry.at, clock()));
      }
      sessionWord.textContent = item.kind === "division" ? "Chats" : "Sessions";
      sessionRows.setAttribute("aria-label", sessionWord.textContent);
      sessionCount.textContent = String(item.sessions.length);
      noSessions.hidden = item.sessions.length > 0;
      noSessions.textContent = item.kind === "division" ? "No chats in this division." : "No sessions under this one.";
      sessions.update(
        item.sessions
          .map(function (key) {
            var s = lookup(key);
            return s ? { id: key, name: s.name, sub: s.sublabel, warning: s.warning, agentId: s.agentId } : null;
          })
          .filter(Boolean),
      );
    }

    /** Opens a box's detail and puts focus on its name, so Enter opens its chat from there. */
    function show(id) {
      if (!lookup(id)) return;
      if (el.hidden) opener = document.activeElement;
      openId = id;
      el.hidden = false;
      onToggle(true);
      fill();
      (titleLink.hidden ? title : titleLink).focus({ preventScroll: true });
    }

    function hide() {
      if (el.hidden) return;
      el.hidden = true;
      openId = null;
      shownName = null;
      onToggle(false);
      var back = opener;
      opener = null;
      // A read closes it too (another arc): focus goes back only while this frame has the person's focus.
      if (back && back.isConnected && back.closest && back.closest(".org")) dom.focusHere(back, { preventScroll: true });
    }

    return {
      el: el,
      show: show,
      hide: hide,
      fill: fill,
      isOpen: function () {
        return !el.hidden;
      },
    };
  }

  /** `ctx` is what every page of the arc gets (`app.js`): here, `openChat(sessionKey)`. */
  function mount(ctx) {
    var info = new Map();
    var order = [];
    var nodes = [];
    var rootKey = null;
    var lastRead = null;
    // The groups the person opened (a division's id, or "top"), kept from read to read.
    var expanded = new Set();
    var chart = null;
    var plain = false;
    var hasRead = false;
    var now = Date.now();
    var stage = null;

    function lookup(id) {
      return info.get(id) || null;
    }

    var detail = mountDetail(
      ctx,
      lookup,
      function () {
        return now;
      },
      function (open) {
        if (open) stage.setAttribute("data-open", "");
        else stage.removeAttribute("data-open");
      },
    );

    // The search, and the small panel of what it found, over the top of the map so nothing below it moves.
    var input = h("input", { type: "search", class: "org-search", placeholder: SEARCH_WORDS, "aria-label": SEARCH_WORDS, autocomplete: "off", spellcheck: "false" });
    var found = h("p", { class: "org-found", role: "status" });
    var clear = h(
      "button",
      {
        type: "button",
        class: "org-clear",
        onclick: function () {
          clearSearch();
          input.focus();
        },
      },
      "Clear",
    );
    var resultRows = h("ul", { class: "org-rows", "aria-label": "What matches" });
    var results = dom.held(resultRows, dom.keyedList(resultRows, rowSpec(pressResult)), keyOf);
    var resultsBox = h("div", { class: "org-results", hidden: true }, h("div", { class: "org-rh" }, found, clear), results.pill, resultRows);
    var bar = h("div", { class: "org-bar" }, input, resultsBox);

    // The map, or the line that stands for it, and the plain list when the chart is not there.
    var chartBox = h("div", { class: "org-chart", hidden: true });
    var calm = h("p", { class: "quiet org-calm" }, "Reading the arc…");
    var plainRows = h("ul", { class: "org-rows", "aria-label": "Organization, as a list" });
    var plainList = dom.held(plainRows, dom.keyedList(plainRows, rowSpec(pressBox, { plain: true })), keyOf);
    var plainBox = h("div", { class: "org-plain", hidden: true }, plainList.pill, plainRows);
    stage = h("div", { class: "org-stage", "data-state": "reading" }, h("div", { class: "org-map" }, calm, chartBox, plainBox), detail.el);
    var hint = h("p", { class: "org-hint", hidden: true }, HINT);
    // The lit boxes' rule, by id: the chart's boxes are its own to draw, so they are found, never changed.
    var lit = h("style");
    var el = h("section", { class: "org" }, bar, stage, hint, lit);

    function chartApi() {
      var ui = window.PlayerOneUI;
      return ui && typeof ui.orgChart === "function" ? ui : null;
    }

    function visible() {
      return el.isConnected && !el.hidden;
    }

    /** The stage fills the window below its top, less the hint and the page's foot; 320px at least. */
    function measure() {
      if (!visible()) return;
      var top = stage.getBoundingClientRect().top + (window.scrollY || 0);
      var below = PAGE_FOOT_PX + (hint.offsetHeight ? hint.offsetHeight + HINT_GAP_PX : 0);
      stage.style.setProperty("--fill", Math.max(STAGE_MIN_PX, Math.round(window.innerHeight - top - below)) + "px");
    }

    /** What the stage shows: the line that waits, the map, or the plain list. */
    function showState(state) {
      stage.dataset.state = state;
      calm.hidden = state === "map";
      calm.textContent = { reading: "Reading the arc…", empty: "No chats in this arc yet.", plain: "The map could not be drawn here." }[state] || "";
      chartBox.hidden = state !== "map";
      plainBox.hidden = state !== "plain";
      hint.hidden = state !== "map";
    }

    /**
     * The map from the boxes of the last read. The chart is made the first time its tab is on screen, in a stage that
     * already has its height, and fits the whole tree as it opens; a chart drawn in a hidden tab would have no size to
     * fit. Every read after is handed to it, and it holds a new tree itself while the pointer or focus is on it.
     * `atOnce` draws the plain list at once, under the pointer too: a group the person opened or folded.
     */
    function drawMap(atOnce) {
      if (!plain && !chartApi()) plain = true;
      var state = !hasRead ? "reading" : !nodes.length ? "empty" : plain ? "plain" : "map";
      showState(state);
      if (state === "plain") plainList.update(orgTree.flatten(nodes, info), !!atOnce);
      if (state !== "map") return;
      if (chart && !atOnce) return chart.update(nodes);
      if (chart) {
        // A group the person opened or folded is their own doing and is drawn at once. A chart that takes { now: true }
        // does so; one that does not (main's, before Ada 995f2f59's) holds the update while the pointer is on it, so
        // when the box the press asked for is not drawn soon after, a fresh chart draws the tree, on that box.
        chart.update(nodes, { now: true });
        var expect = atOnce && atOnce.expect;
        // A short wait lets a chart that draws in its next frame do so before the check.
        if (expect) {
          window.setTimeout(function () {
            if (chart && !drawnBox(expect)) remount(expect);
          }, 50);
        }
        return;
      }
      if (!visible()) return;
      measure();
      mount(rootKey, true);
    }

    /** The chart's own box for this node id, when it has drawn one. */
    function drawnBox(id) {
      return Array.prototype.some.call(chartBox.querySelectorAll("[data-org-chart-node]"), function (box) {
        return box.getAttribute("data-org-chart-node") === id;
      });
    }

    /** A fresh chart over the current tree, brought to `focusId`; it draws at once, whatever the pointer is doing. */
    function remount(focusId) {
      try {
        chart.destroy();
      } catch (error) {
        // Already gone: a new one is made below either way.
      }
      chart = null;
      chartBox.textContent = "";
      mount(focusId, false);
    }

    function mount(focusId, fit) {
      try {
        chart = chartApi().orgChart(chartBox, {
          nodes: nodes,
          title: "Organization",
          focusId: focusId,
          onOpenNode: function (node) {
            pressBox(node.id);
          },
          zoom: true,
          fit: fit,
        });
      } catch (error) {
        chart = null;
        plain = true;
        chartBox.textContent = "";
        drawMap();
      }
    }

    /** The boxes from a read, with the groups the person opened. */
    function take(next) {
      rootKey = next.rootKey;
      nodes = next.nodes;
      info = next.info;
      order = next.order;
    }

    /**
     * A group opened or folded by the person: the last read drawn again, at once. In the plain list focus stays on the
     * group's own row, which is now "Show fewer" or the count again.
     */
    function regroup(group, open) {
      if (!lastRead || open === expanded.has(group)) return;
      if (open) expanded.add(group);
      else expanded.delete(group);
      var inList = dom.hasFocusIn(plainRows);
      take(orgTree.picture(lastRead, now, expanded));
      // The box that shows the change: Show fewer at the end of an opened group, the count again on a folded one.
      drawMap({ expect: (open ? orgTree.LESS : orgTree.MORE) + group });
      search();
      var toggle = inList && plainRows.querySelector(orgTree.selectorOf((open ? orgTree.LESS : orgTree.MORE) + group) + " .n");
      if (toggle) toggle.focus({ preventScroll: true });
    }

    /** A press on a box, on the map or in the plain list: a group's box opens or folds it in place, any other its detail. */
    function pressBox(id) {
      var toggle = orgTree.toggleOf(id);
      if (toggle) regroup(toggle.group, toggle.opens);
      else detail.show(id);
    }

    /** A press on a result: its detail, and its box brought into view on the map, its group opened first if folded. */
    function pressResult(id) {
      var item = info.get(id);
      if (item && item.folded) regroup(item.folded, true);
      detail.show(id);
      if (chart && typeof chart.focus === "function") chart.focus(id);
    }

    /** What a search found, or did not, listed under the field; what matches is lit on the map. */
    function search() {
      var q = input.value.trim().replace(/\s+/g, " ");
      resultsBox.hidden = !q;
      if (!q) {
        lit.textContent = "";
        results.update([]);
        return;
      }
      var needle = q.toLowerCase();
      var ids = order.filter(function (id) {
        return info.get(id).text.indexOf(needle) >= 0;
      });
      found.textContent = ids.length
        ? ids.length + (ids.length === 1 ? " result" : " results") + " · matching agents are lit " + (plain ? "in the list" : "on the map")
        : "Nothing matches “" + cut(q, SAY_MAX) + "”. Try an agent, a division or a word from a chat.";
      results.update(
        ids.map(function (id) {
          var item = info.get(id);
          return { id: id, name: item.name, sub: item.kind === "division" ? item.meta + " · " + item.status : item.meta, warning: item.warning, agentId: item.agentId };
        }),
      );
      // A folded chat has no box of its own: its group's box is lit for it.
      var boxes = new Set(
        ids.map(function (id) {
          var folded = info.get(id).folded;
          return folded ? orgTree.MORE + folded : id;
        }),
      );
      lit.textContent = boxes.size ? Array.from(boxes).map(orgTree.selectorOf).join(",\n") + " { " + LIT + " }" : "";
    }

    function clearSearch() {
      input.value = "";
      search();
    }

    function update(read, at) {
      now = at;
      lastRead = read;
      var next = orgTree.picture(read, at, expanded);
      // Another arc: its own chart, fitted to its own tree, every group folded.
      if (next.rootKey !== rootKey) {
        detail.hide();
        if (chart) chart.destroy();
        chart = null;
        chartBox.textContent = "";
        if (expanded.size) {
          expanded.clear();
          next = orgTree.picture(read, at, expanded);
        }
      }
      take(next);
      hasRead = true;
      // A line above the page (a notice) can come and go with a read: the stage keeps to the room left.
      measure();
      drawMap();
      search();
      if (detail.isOpen()) detail.fill();
    }

    /** The tab is on screen: the stage takes the room it has, and the map is made, or fitted again to that room. */
    function shown() {
      measure();
      var had = chart;
      drawMap();
      if (had && chart === had) chart.fit();
    }

    // A stage that changes size (the window, the side panel it sits in) fits the map again. The first size it is seen
    // at is the one the map was made or shown in, which fitted it already; a hidden tab's stage has no size at all.
    var seenSize = "";
    function resized(entries) {
      var box = entries.length ? entries[entries.length - 1].contentRect : null;
      var size = box && box.width > 0 && box.height > 0 ? Math.round(box.width) + "x" + Math.round(box.height) : "";
      var was = seenSize;
      seenSize = size;
      if (chart && visible() && was && size && size !== was) chart.fit();
    }
    if (window.ResizeObserver) new window.ResizeObserver(resized).observe(stage);

    input.addEventListener("input", search);
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || e.defaultPrevented || !visible()) return;
      if (detail.isOpen()) {
        e.preventDefault();
        detail.hide();
      } else if (e.target === input && input.value) {
        e.preventDefault();
        clearSearch();
      }
    });
    window.addEventListener("resize", measure);

    return { el: el, update: update, shown: shown };
  }

  window.ArcLiveOrg = Object.freeze({ mount: mount });
})();
