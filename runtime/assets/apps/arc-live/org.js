/*
 * The live arc's Organization tab (mock-up B, the map): the arc drawn as Arc's own org chart, which Arc ships to apps
 * (`__ui/org-chart.js`, `PlayerOneUI.orgChart`) and which drags and wheel-zooms as the flow map does (Frank, 23 Nov
 * 2026). The management (the arc's chat, and any chat in no division) is the top row; under the arc's chat each
 * division is a node, with its chats under it (its manager first) and the divisions under it after them. A press on a
 * node opens its detail beside the map, or as a sheet from the bottom on a phone: who it is, where it sits and whom it
 * reports to, its status line and latest entry, the sessions under it, and a way into its chat. A search above the map
 * lists the nodes that match and lights them on the map. When the chart did not load, one calm line says so and the
 * same nodes are a plain list, which the search and the detail work on just the same.
 *
 * It reads nothing of its own: every read of the arc brings `read.tree` and `read.entries`. Names, notes and status
 * lines were written by agents: text only, never markup.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var h = dom.h;

  /** A division's node id: kept apart from the session keys the chats' nodes use, and the same on every read. */
  var DIVISION = "division:";
  /** Short titles are cut at this many characters (Frank, 23 Nov 2026). */
  var TITLE_MAX = 60;
  /** The map's stage is never shorter than this; on a wide page it fills the window below its top. */
  var STAGE_MIN_PX = 480;
  /** The room left under the stage: the hint line and the page's own padding. */
  var BELOW_STAGE_PX = 72;
  var SEARCH_WORDS = "Search agents, sessions, chats";
  var HINT = "Drag to pan · scroll to zoom · click a box for its detail";
  var DOT = { active: "running", waiting: "warn", blocked: "bad", failed: "bad", completed: "done", stopped: "off" };
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };
  /** How a lit node wears it: a ring and the accent's fill (opaque, as anything under text must be). */
  var LIT = "box-shadow: 0 0 0 2px hsl(var(--status-running)); background-color: hsl(var(--accent));";

  function cut(text, max) {
    var chars = Array.from(text);
    return chars.length > max ? chars.slice(0, max - 1).join("").replace(/\s+$/, "") + "…" : text;
  }

  /** An entry's short title: its headline, else its note's first sentence, cut at 60 characters. */
  function headlineOf(entry) {
    if (!entry) return "";
    if (entry.headline) return entry.headline;
    var line = String(entry.note || "").trim().split("\n")[0];
    var stop = line.search(/[.!?](\s|$)/);
    return cut(stop >= 0 ? line.slice(0, stop + 1) : line, TITLE_MAX);
  }

  function roleWord(role) {
    return role ? role.charAt(0).toUpperCase() + role.slice(1) : "";
  }

  /** When a chat last spoke or wrote, whichever is later, as the Latest list counts it. */
  function activeAt(session) {
    return Math.max(Date.parse(session.lastActiveAt || "") || 0, (session.latestEntry && session.latestEntry.at) || 0);
  }

  /**
   * The selector that finds a node of the chart by its id. The id goes inside a quoted string, where only a quote, a
   * backslash and a line break could end it or bend it: those are written as CSS escapes, so no key leaves its string.
   */
  function selectorOf(id) {
    var safe = String(id).replace(/["\\\n\r\f]/g, function (c) {
      return "\\" + c.charCodeAt(0).toString(16) + " ";
    });
    return '[data-org-chart-node="' + safe + '"]';
  }

  /**
   * The chart's tree from one read of the arc, and what the page knows of each node by its id (`info`), in the map's
   * order top to bottom (`order`). Ids are the same from read to read (a chat's session key, `division:<id>`), so the
   * chart keeps its view and moves only what changed. Divisions nest as the lanes do (`lanesOf`).
   */
  function picture(read, now) {
    var tree = (read && read.tree) || {};
    var sessions = tree.sessions || [];
    var index = model.indexTree(tree);
    var info = new Map();
    var order = [];
    var root = index.sessions.get(tree.rootKey) || sessions[0];
    if (!root) return { nodes: [], info: info, order: order, rootKey: null };
    var written = new Map();
    ((read && read.entries) || []).forEach(function (e) {
      if (!written.has(e.id)) written.set(e.id, e);
    });
    var under = new Map();
    var byLane = new Map();
    sessions.forEach(function (s) {
      if (s.parentKey) {
        if (!under.has(s.parentKey)) under.set(s.parentKey, []);
        under.get(s.parentKey).push(s.key);
      }
      var lane = s.key === root.key ? model.TOP : model.laneOf(index, s.key);
      if (!byLane.has(lane)) byLane.set(lane, []);
      byLane.get(lane).push(s);
    });

    /** A chat's latest entry, with the journal's headline when the tree's copy has none. */
    function latestOf(s) {
      var latest = s.latestEntry;
      if (!latest) return null;
      var full = written.get(latest.id);
      return { at: latest.at, status: latest.status, note: String(latest.note || (full && full.note) || ""), headline: latest.headline || (full && full.headline) || "" };
    }

    function sessionNode(s) {
      var name = model.nameOf(s);
      var latest = latestOf(s);
      var spoke = Date.parse(s.lastActiveAt || "");
      var sublabel = [roleWord(s.role), isNaN(spoke) ? "" : dom.ago(spoke, now)].filter(Boolean).join(" · ");
      var line = s.statusLine || (latest ? headlineOf(latest) : "");
      var node = { id: s.key, label: name };
      if (sublabel) node.sublabel = sublabel;
      if (line) node.detail = line;
      if (s.halted || (latest && (latest.status === "failed" || latest.status === "blocked"))) node.warning = true;
      var parent = s.parentKey ? index.sessions.get(s.parentKey) : null;
      var division = index.divisions.get(model.laneOf(index, s.key));
      info.set(s.key, {
        kind: "session",
        id: s.key,
        name: name,
        sublabel: sublabel,
        meta: [roleWord(s.role), division ? division.name : "", parent ? "reports to " + model.nameOf(parent) : ""].filter(Boolean).join(" · "),
        status: s.statusLine || "",
        latest: latest,
        sessions: under.get(s.key) || [],
        open: s.key,
        warning: node.warning === true,
        text: [name, s.agentId, s.role, s.statusLine, latest && latest.headline, latest && latest.note].filter(Boolean).join("\n").toLowerCase(),
      });
      order.push(s.key);
      return node;
    }

    /** Its lead first, then its other managers, then the rest, each group in the tree's order. */
    function rank(d, s) {
      if (s.key === d.leadKey) return 0;
      return s.role === "manager" || (d.managerKeys || []).indexOf(s.key) >= 0 ? 1 : 2;
    }

    function divisionNode(d) {
      var members = (byLane.get(d.id) || [])
        .map(function (s, i) {
          return { s: s, i: i };
        })
        .sort(function (a, b) {
          return rank(d, a.s) - rank(d, b.s) || a.i - b.i;
        })
        .map(function (x) {
          return x.s;
        });
      var counts = d.counts || {};
      var running =
        typeof counts.running === "number"
          ? counts.running
          : members.filter(function (s) {
              return s.state === "running" && !s.halted;
            }).length;
      var chats = typeof counts.sessions === "number" ? counts.sessions : members.length;
      var name = d.name || "Unnamed division";
      var lead = d.leadKey ? index.sessions.get(d.leadKey) : null;
      var latest = null;
      members.forEach(function (s) {
        if (!latest || activeAt(s) > activeAt(latest)) latest = s;
      });
      var id = DIVISION + d.id;
      var node = { id: id, label: name, sublabel: running + " running · " + chats + (chats === 1 ? " chat" : " chats") };
      if (lead) node.detail = "Led by " + model.nameOf(lead);
      info.set(id, {
        kind: "division",
        id: id,
        name: name,
        sublabel: node.sublabel,
        meta: ["Division", lead ? "led by " + model.nameOf(lead) : ""].filter(Boolean).join(" · "),
        status: node.sublabel,
        latest: null,
        sessions: members.map(function (s) {
          return s.key;
        }),
        open: latest ? latest.key : null,
        warning: false,
        text: name.toLowerCase(),
      });
      order.push(id);
      node.children = members.map(sessionNode);
      return node;
    }

    var top = sessionNode(root);
    var nodes = [top];
    (byLane.get(model.TOP) || []).forEach(function (s) {
      if (s.key !== root.key) nodes.push(sessionNode(s));
    });
    // The division last met at each depth: a lane one deeper sits under it.
    var above = [];
    model.lanesOf(tree, []).forEach(function (lane) {
      var d = index.divisions.get(lane.id);
      if (!d) return;
      var node = divisionNode(d);
      var parent = (lane.depth > 0 && above[lane.depth - 1]) || top;
      above[lane.depth] = node;
      above.length = lane.depth + 1;
      (parent.children = parent.children || []).push(node);
    });
    return { nodes: nodes, info: info, order: order, rootKey: root.key };
  }

  /** Every node of the tree once, top to bottom, with how deep it sits: the plain list's rows. */
  function flatten(nodes, info) {
    var rows = [];
    (function walk(list, depth) {
      list.forEach(function (node) {
        var known = info.get(node.id);
        rows.push({ id: node.id, name: node.label, sub: node.sublabel || "", depth: depth, warning: !!(known && known.warning) });
        walk(node.children || [], depth + 1);
      });
    })(nodes, 0);
    return rows;
  }

  function keyOf(item) {
    return item.id;
  }

  /**
   * A row of a list on this page: a face, a name and a line, the whole row one button. `press(id)` is what it does; a
   * plain-list row also carries the chart's node attribute, so a search lights it as it lights the map.
   */
  function rowSpec(press, plain) {
    function fill(row, item) {
      var button = row.firstChild;
      if (button._name !== item.name) {
        button.replaceChild(dom.avatar(item.name, 24), button.firstChild);
        button._name = item.name;
      }
      button.querySelector(".n").textContent = item.name;
      var line = button.querySelector("small");
      line.textContent = item.sub;
      line.hidden = !item.sub;
      button.classList.toggle("warn", !!item.warning);
      if (plain) row.style.setProperty("--d", String(Math.min(item.depth, 6)));
    }
    return {
      key: keyOf,
      make: function (item) {
        var button = h(
          "button",
          {
            type: "button",
            class: "org-row",
            "data-org-chart-node": plain ? item.id : null,
            onclick: function () {
              press(item.id);
            },
          },
          dom.avatar(item.name, 24),
          h("span", { class: "org-rt" }, h("span", { class: "n" }), h("small")),
        );
        button._name = item.name;
        var row = h("li", null, button);
        fill(row, item);
        return row;
      },
      update: fill,
    };
  }

  /** `ctx` is what every page of the arc gets (`app.js`): here, `openChat(sessionKey)`. */
  function mount(ctx) {
    var info = new Map();
    var order = [];
    var nodes = [];
    var rootKey = null;
    var chart = null;
    var plain = false;
    var hasRead = false;
    var openId = null;
    var opener = null;
    var now = Date.now();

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
    var results = dom.held(resultRows, dom.keyedList(resultRows, rowSpec(openPanel, false)), keyOf);
    var resultsBox = h("div", { class: "org-results", hidden: true }, h("div", { class: "org-rh" }, found, clear), results.pill, resultRows);
    var bar = h("div", { class: "org-bar" }, input, resultsBox);

    // The detail of the node last pressed.
    var face = h("span", { class: "org-face" });
    var title = h("h2", { id: "org-detail-name", tabindex: "-1" });
    var meta = h("p", { class: "org-meta" });
    var close = h("button", { type: "button", class: "org-x", "aria-label": "Close", title: "Close", onclick: closePanel }, dom.icon("x", 16));
    var status = h("p", { class: "org-status" });
    var latestHead = h("p", { class: "hl" });
    var latestNote = h("p", { class: "note" });
    var latestDot = h("span", { class: "dot", "aria-hidden": "true" });
    var latestWhen = h("span", { class: "tnum" });
    var latest = h("div", { class: "org-latest" }, h("h3", { class: "org-lh" }, "Latest entry"), latestHead, latestNote, h("p", { class: "when" }, latestDot, latestWhen));
    var noLatest = h("p", { class: "quiet" }, "No journal entry from this chat yet.");
    var sessionCount = h("span", { class: "count quiet tnum" });
    var sessionRows = h("ul", { class: "org-rows", "aria-label": "Sessions" });
    var sessions = dom.held(
      sessionRows,
      dom.keyedList(
        sessionRows,
        rowSpec(function (key) {
          ctx.openChat(key);
        }, false),
      ),
      keyOf,
    );
    var noSessions = h("p", { class: "quiet" });
    var openLatest = h(
      "button",
      {
        type: "button",
        class: "btn btn-outline",
        onclick: function () {
          var item = openId && info.get(openId);
          if (item && item.open) ctx.openChat(item.open);
        },
      },
      dom.icon("chat", 14),
      "Open latest chat",
    );
    var gone = h("p", { class: "quiet", hidden: true }, "This is no longer in the arc.");
    var body = h("div", { class: "org-pb" }, status, latest, noLatest, h("div", { class: "org-sess" }, h("h3", { class: "org-lh" }, "Sessions", sessionCount), sessions.pill, sessionRows, noSessions));
    var foot = h("div", { class: "org-pf" }, openLatest);
    var panel = h(
      "aside",
      { class: "org-panel", role: "dialog", "aria-labelledby": "org-detail-name", hidden: true },
      h("div", { class: "org-ph" }, face, h("div", { class: "org-pt" }, title, meta), close),
      gone,
      body,
      foot,
    );

    // The map, or the line that stands for it, and the plain list when the chart is not there.
    var chartBox = h("div", { class: "org-chart" });
    var calm = h("p", { class: "quiet org-calm" }, "Reading the arc…");
    var plainRows = h("ul", { class: "org-rows", "aria-label": "Organization, as a list" });
    var plainList = dom.held(plainRows, dom.keyedList(plainRows, rowSpec(openPanel, true)), keyOf);
    var plainBox = h("div", { class: "org-plain", hidden: true }, plainList.pill, plainRows);
    var stage = h("div", { class: "org-stage", "data-state": "reading" }, h("div", { class: "org-map" }, calm, chartBox, plainBox), panel);
    var hint = h("p", { class: "org-hint", hidden: true }, HINT);
    // The lit nodes' rule, by id: the chart's nodes are its own to draw, so they are found, never changed.
    var lit = h("style");
    var el = h("section", { class: "org" }, bar, stage, hint, lit);

    function chartApi() {
      var ui = window.PlayerOneUI;
      return ui && typeof ui.orgChart === "function" ? ui : null;
    }

    function visible() {
      return el.isConnected && !el.hidden;
    }

    /** The stage fills the window below its top, 480px at least; a phone's is 70% of its height (`org.css`). */
    function measure() {
      if (!visible()) return;
      var top = stage.getBoundingClientRect().top + (window.scrollY || 0);
      stage.style.setProperty("--fill", Math.max(STAGE_MIN_PX, Math.round(window.innerHeight - top - BELOW_STAGE_PX)) + "px");
    }

    /**
     * The map from the nodes of the last read. The chart is made the first time its tab is on screen (it centres on the
     * arc's chat by the size of its box, which a hidden tab does not have) and is handed every read after; it holds a
     * new tree itself while the pointer is on it.
     */
    function drawMap() {
      if (!plain && !chartApi()) plain = true;
      if (chart) chart.update(nodes);
      else if (!plain && nodes.length && visible()) {
        try {
          chart = chartApi().orgChart(chartBox, {
            nodes: nodes,
            title: "Organization",
            focusId: nodes[0].id,
            onOpenNode: function (node) {
              openPanel(node.id);
            },
            zoom: true,
          });
        } catch (error) {
          chart = null;
          plain = true;
          chartBox.textContent = "";
        }
      }
      var state = !hasRead ? "reading" : !nodes.length ? "empty" : plain ? "plain" : "map";
      stage.dataset.state = state;
      calm.hidden = state === "map";
      calm.textContent = { reading: "Reading the arc…", empty: "No chats in this arc yet.", plain: "The map could not be drawn here." }[state] || "";
      chartBox.hidden = plain;
      plainBox.hidden = state !== "plain";
      hint.hidden = state !== "map";
      if (state === "plain") plainList.update(flatten(nodes, info));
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
        : "Nothing matches “" + cut(q, TITLE_MAX) + "”. Try an agent, a division or a word from a chat.";
      results.update(
        ids.map(function (id) {
          var item = info.get(id);
          return { id: id, name: item.name, sub: item.kind === "division" ? item.meta + " · " + item.status : item.meta, warning: item.warning };
        }),
      );
      lit.textContent = ids.length ? ids.map(selectorOf).join(",\n") + " { " + LIT + " }" : "";
    }

    function clearSearch() {
      input.value = "";
      search();
    }

    function openPanel(id) {
      if (!info.has(id)) return;
      if (panel.hidden) opener = document.activeElement;
      openId = id;
      panel.hidden = false;
      stage.setAttribute("data-open", "");
      fillPanel();
      title.focus({ preventScroll: true });
    }

    function closePanel() {
      if (panel.hidden) return;
      panel.hidden = true;
      openId = null;
      stage.removeAttribute("data-open");
      var back = opener;
      opener = null;
      if (back && back.isConnected && el.contains(back) && typeof back.focus === "function") back.focus({ preventScroll: true });
    }

    /** The open node's detail, from the last read; a node gone from the arc says so and keeps its name. */
    function fillPanel() {
      var item = openId && info.get(openId);
      gone.hidden = !!item;
      body.hidden = !item;
      foot.hidden = !item || !item.open;
      if (!item) return;
      if (face._name !== item.name) {
        face.textContent = "";
        face.appendChild(dom.avatar(item.name, 40));
        face._name = item.name;
      }
      title.textContent = item.name;
      meta.textContent = item.meta;
      status.textContent = item.status;
      status.hidden = !item.status;
      var entry = item.latest;
      latest.hidden = !entry;
      noLatest.hidden = item.kind !== "session" || !!entry;
      if (entry) {
        var head = headlineOf(entry);
        latestHead.textContent = head;
        latestNote.textContent = entry.note;
        latestNote.hidden = !entry.note || entry.note.trim() === head;
        latestDot.className = "dot " + (DOT[entry.status] || "running");
        latestWhen.textContent = [STATUS_WORDS[entry.status] || entry.status, entry.at ? dom.ago(entry.at, now) : "", entry.at ? dom.clock(entry.at) : ""].filter(Boolean).join(" · ");
      }
      sessionCount.textContent = String(item.sessions.length);
      noSessions.hidden = item.sessions.length > 0;
      noSessions.textContent = item.kind === "division" ? "No chats in this division." : "No sessions under this one.";
      sessions.update(
        item.sessions
          .map(function (key) {
            var s = info.get(key);
            return s ? { id: key, name: s.name, sub: s.sublabel, warning: s.warning } : null;
          })
          .filter(Boolean),
      );
    }

    function update(read, at) {
      now = at;
      var next = picture(read, at);
      // Another arc: its own chart, centred on its own chat.
      if (next.rootKey !== rootKey) {
        closePanel();
        if (chart) chart.destroy();
        chart = null;
        chartBox.textContent = "";
      }
      rootKey = next.rootKey;
      nodes = next.nodes;
      info = next.info;
      order = next.order;
      hasRead = true;
      drawMap();
      search();
      if (openId) fillPanel();
    }

    function shown() {
      measure();
      drawMap();
    }

    input.addEventListener("input", search);
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || e.defaultPrevented || !visible()) return;
      if (!panel.hidden) {
        e.preventDefault();
        closePanel();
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
