/*
 * The live arc's Organization tab: a diagram of the arc (Frank, 27 Nov 2026, 23:09), from `org-tree.js`, drawn as the
 * org chart's tree (Frank, 28 Nov 2026, 08:44: "i wanted to keep the tree style"): the arc's own chat on top, its
 * divisions side by side under it, joined by lines, a division under another drawn under that one, and a division that
 * serves others joined to those it serves by a dashed line. Where the tree does not fit across (a phone, a side panel,
 * beside the open detail when it is too wide), it is drawn as an indented list instead, as the org chart drew its lines
 * on a phone. Each node is a card (Frank, 28 Nov 2026, 09:00: "tabs equal heights ... clickable to lead to the actual
 * session by default, or the agent if that's clicked ... a bit prettier"): it shows only the division's lead and its
 * numbers as figures, in the division's own colour, with a glow while its chats are at work. The card opens its lead's
 * chat (the arc's its own); the lead's face and name open the agent (the arc's, its own); a division's count of chats
 * opens its detail beside the diagram, or as a sheet from the bottom at a side panel's or a phone's width, which lists
 * its people and chats, each name opening that chat (titles are the click, Frank 25 Nov 2026: no separate Open
 * buttons). The cards of one row are all as tall as the tallest. Every arc that wrote lately is drawn, the one on screen
 * first. The diagram takes its place in the page and adds no border, margin, padding or background of its own (Frank,
 * 27 Nov 2026, 23:11); its nodes wear the cards' container colour. A search above it lists the chats, divisions and arcs
 * that match and lights the nodes they sit in.
 *
 * Every read of the arc brings `read.tree` and `read.entries`; the page reads the arc's map (`arc.records.list`'s
 * `repos` and `serves`) and the other arcs' trees itself, when its tab is shown and at most once a minute after. Names,
 * notes and status lines were written by agents: text only, never markup.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var orgTree = window.ArcLiveOrgTree;
  var h = dom.h;
  var SVG = "http://www.w3.org/2000/svg";

  /** A search's words are cut at this many characters when they are said back. */
  var SAY_MAX = 60;
  /** How often, at most, the page reads the arc's map and the other arcs again while it is shown. */
  var REFRESH_MS = 60000;
  var SEARCH_WORDS = "Search agents, divisions, chats";
  var DOT = { active: "running", waiting: "warn", blocked: "bad", failed: "bad", completed: "done", stopped: "off" };
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };
  /** How a lit node wears it: a ring in the running tone. */
  var LIT = "box-shadow: 0 0 0 2px hsl(var(--status-running));";
  var ROW_FACE_PX = 24;
  var DETAIL_FACE_PX = 40;
  var ARC_FACE_PX = 48;
  var LEAD_FACE_PX = 22;
  /** The lines: the corner's radius, and the room a serves line keeps right of the nodes it joins. */
  var CORNER = 8;
  var RAIL_GAP = 14;
  var RAIL_STEP = 10;
  /** After a change, the lines are drawn again once the nodes have glided to their places (`ArcLiveDom.flip`, 220ms). */
  var SETTLE_MS = 260;
  /** In the tree, how far above the node under it a line turns across: half the room between the rows. */
  var TREE_TURN = 16;
  /** In the list, how far in from a node's edge the line down its mark runs at most: the middle of a division's mark. */
  var LIST_MARK_X = 30;
  /** The radius of the rounded corner where a line turns across, and of the dot where a line meets a node. */
  var TREE_RADIUS = 10;
  var DOT_R = 3;

  function cut(text, max) {
    var chars = Array.from(text);
    return chars.length > max ? chars.slice(0, max - 1).join("").replace(/\s+$/, "") + "…" : text;
  }

  function keyOf(item) {
    return item.id;
  }

  /**
   * A row of a list on this page: the agent's face, a name and a line. The name is the row's one control, a title that
   * does `press(id)`: in the detail it opens that chat (`chat`), in the search's results it opens the item's detail.
   */
  function rowSpec(press, opts) {
    var chat = !!(opts && opts.chat);
    function faceKey(item) {
      return (item.agentId || "") + "\n" + item.name;
    }
    function fill(row, item) {
      if (row._face !== faceKey(item)) {
        row.replaceChild(dom.face(item.agentId, item.name, ROW_FACE_PX), row.firstChild);
        row._face = faceKey(item);
      }
      row.querySelector(".n").textContent = item.name;
      var line = row.querySelector("small");
      line.textContent = item.sub;
      line.hidden = !item.sub;
      row.classList.toggle("warn", !!item.warning);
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
        var row = h("li", { class: "org-row" }, dom.face(item.agentId, item.name, ROW_FACE_PX), h("span", { class: "org-rt" }, name, h("small")));
        row._face = faceKey(item);
        fill(row, item);
        return row;
      },
      update: fill,
    };
  }

  /**
   * The detail of the node or row last pressed. `lookup(id)` is what the last read knows of it, `clock()` the time of
   * that read, and `onToggle(open)` hears it open and close. The name at its top opens its chat (a division's is its
   * lead's); one gone from the arc keeps its name, as plain text, and says it has gone.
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
    var scroll = h("div", { class: "org-scroll", "data-arc-overlay-scrollbar-box": "y" }, h("div", { class: "org-ph" }, face, h("div", { class: "org-pt" }, title, meta), close), gone, body);
    var el = h("aside", { class: "org-panel", role: "dialog", "aria-labelledby": "org-detail-name", hidden: true }, scroll);

    /** The name at the top: the way into its chat while there is one, else plain text. */
    function name(text, chat, kind) {
      titleLink.hidden = !chat;
      titleText.hidden = !!chat;
      titleLink.textContent = chat ? text : "";
      titleText.textContent = chat ? "" : text;
      titleLink.title = kind === "division" ? "Open the lead's chat" : "Open the chat";
    }

    /** The open item's detail, from the last read. */
    function fill() {
      var item = openId && lookup(openId);
      gone.hidden = !!item;
      body.hidden = !item;
      if (!item) {
        if (shownName !== null) name(shownName, null, null);
        return;
      }
      shownName = item.name;
      var key = item.kind + "\n" + (item.agentId || "") + "\n" + item.name + (item.mark ? "\n" + item.mark.icon + item.mark.hue : "");
      if (face._key !== key) {
        face.textContent = "";
        face.appendChild(
          item.kind === "division"
            ? h("span", { class: "og-mark og-mark-d og-accent", style: "--s:" + DETAIL_FACE_PX + "px;--dh:" + item.mark.hue }, dom.icon(item.mark.icon, 20))
            : dom.face(item.agentId, item.name, DETAIL_FACE_PX),
        );
        face._key = key;
      }
      name(item.name, item.chat, item.kind);
      meta.textContent = item.meta;
      status.textContent = item.status;
      status.hidden = !item.status;
      var entry = item.latest;
      latest.hidden = !entry;
      noLatest.hidden = item.kind === "division" || !!entry;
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
      var division = item.kind === "division";
      sessionWord.textContent = division ? "People and chats" : "Sessions";
      sessionRows.setAttribute("aria-label", sessionWord.textContent);
      sessionCount.textContent = String(item.sessions.length);
      noSessions.hidden = item.sessions.length > 0;
      noSessions.textContent = division ? "No chats in this division yet." : "No sessions under this one.";
      sessions.update(
        item.sessions
          .map(function (key) {
            var s = lookup(key);
            return s ? { id: key, name: s.name, sub: s.sublabel, warning: s.warning, agentId: s.agentId } : null;
          })
          .filter(Boolean),
      );
    }

    /** Opens an item's detail and puts focus on its name, so Enter opens its chat from there. */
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
      if (back && back.isConnected && back.closest && back.closest(".org") && typeof back.focus === "function") back.focus({ preventScroll: true });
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

  /**
   * One node of the diagram and the nodes under it, kept by id from read to read. A node is a card, one press wide:
   * the card is the way into its lead's chat (the arc's into its own), the lead's face and name (the arc's, on its
   * card) the way into the agent, and a division's count of chats the way into its detail. The card draws its numbers
   * as figures, each with its icon, none for a count of none; one sentence says the same to a screen reader.
   */
  function nodeSpec(press, openChat, openAgent) {
    /** A face and a name that open the agent: one button, the face drawn for the name beside it. */
    function who(person, size) {
      var button = h(
        "button",
        {
          type: "button",
          class: "title-link og-who",
          title: "Open agent: " + person.name,
          onclick: function () {
            openAgent(person.agentId, person.key);
          },
        },
        dom.face(person.agentId, person.name, size),
        h("span", { class: "og-ln" }, person.name),
      );
      if (person.working) button.append(h("span", { class: "dot running", role: "img", title: "At work", "aria-label": "at work" }));
      return button;
    }

    /** One figure of a card: its icon and number over what it counts. `button` makes it the way to the division's chats. */
    function figure(icon, label, word, opts) {
      var number = h("b", { class: "og-n tnum" });
      var body = [h("span", { class: "og-fv" }, dom.icon(icon, 14), number), h("span", { class: "og-fl" }, label)];
      var fig;
      if (opts && opts.press) {
        fig = h("button", { type: "button", class: "og-fig og-fig-press", onclick: opts.press }, body);
      } else {
        fig = h("span", { class: "og-fig", "aria-hidden": "true" }, body);
      }
      fig._n = number;
      fig.set = function (n) {
        fig.hidden = !(n > 0);
        number.textContent = String(n);
        var said = word(n);
        fig.title = opts && opts.press ? said + ": show its people and chats" : said;
        if (opts && opts.press) fig.setAttribute("aria-label", said + ", show its people and chats");
      };
      return fig;
    }

    var WORDS = {
      working: function (n) {
        return n + " at work";
      },
      tasks: function (n) {
        return orgTree.plural(n, "task under way", "tasks under way");
      },
      chats: function (n) {
        return orgTree.plural(n, "chat", "chats");
      },
      filed: function (n) {
        return orgTree.plural(n, "filed task", "filed tasks");
      },
      divisions: function (n) {
        return orgTree.plural(n, "division", "divisions");
      },
    };

    function fill(li, node) {
      li._node = node;
      var box = li.firstChild;
      var arc = node.kind === "arc";
      box.className = "og-node" + (arc ? " og-arc" : " og-div") + (node.leadless ? " og-nolead" : "") + (arc && node.current ? " og-here" : "");
      box.style.setProperty("--dh", String(node.mark.hue));
      if (node.facts.working > 0) box.setAttribute("data-live", "");
      else box.removeAttribute("data-live");
      // An arc whose divisions serve others keeps room on its right for the rails.
      li.classList.toggle("og-railed", !!node.railed);
      var markKey = arc ? "arc\n" + (node.agentId || "") + "\n" + node.name : node.mark.icon;
      if (li._mark !== markKey) {
        li._markBox.textContent = "";
        li._markBox.appendChild(arc ? dom.face(node.agentId, node.name, ARC_FACE_PX) : dom.icon(node.mark.icon, 18));
        li._mark = markKey;
      }
      li._name.textContent = node.name;
      li._name.title = node.name;
      var lead = node.lead;
      var hit = arc ? "Open the chat" : lead ? node.name + ": open " + lead.name + "'s chat" : node.name + ": show its people and chats";
      var go = arc || lead ? "chat" : "chevron-right";
      if (li._go !== go) {
        li._goBox.textContent = "";
        li._goBox.appendChild(dom.icon(go, 16));
        li._go = go;
      }
      li._hit.title = hit;
      li._hit.setAttribute("aria-label", hit);
      if (arc) {
        li._who.title = "Open agent: " + node.name;
      } else {
        li._lead.classList.toggle("quiet", !lead);
        var leadKey = lead ? (lead.agentId || "") + "\n" + lead.name + "\n" + lead.working : "none";
        if (li._leadKey !== leadKey) {
          li._lead.textContent = "";
          if (lead) li._lead.append(who(lead, LEAD_FACE_PX));
          else li._lead.append(dom.icon("user-plus", 14), h("span", {}, "No lead yet"));
          li._leadKey = leadKey;
        }
        li._serves.hidden = !node.serves;
        li._servesText.textContent = node.serves || "";
      }
      var facts = node.facts;
      Object.keys(li._figs).forEach(function (kind) {
        li._figs[kind].set(facts[kind] || 0);
      });
      li._figs.working.classList.toggle("og-live", facts.working > 0);
      li._facts.hidden = !Object.keys(li._figs).some(function (kind) {
        return facts[kind] > 0;
      });
      li._when.hidden = !facts.last;
      li._whenText.textContent = facts.last;
      li._when.title = facts.last ? "Last active " + facts.last : "";
      li._filed.hidden = !(facts.filed > 0);
      li._filedText.textContent = facts.filed > 0 ? facts.filed + " filed" : "";
      li._filed.title = facts.filed > 0 ? WORDS.filed(facts.filed) : "";
      var parts = node.leadless ? node.parts.slice(1) : node.parts;
      li._status.textContent = parts.join(" · ");
      li._status.hidden = !parts.length;
      li._foot.hidden = li._when.hidden && li._filed.hidden && (arc || !node.serves);
      li._kids.hidden = !node.children.length;
      li._draw(node.children);
    }
    var spec = {
      key: keyOf,
      make: function (node) {
        var arc = node.kind === "arc";
        var li = h("li", { class: "og-item" });
        var markBox = h("span", { class: "og-mark" + (arc ? "" : " og-mark-d"), style: arc ? "--s:" + ARC_FACE_PX + "px" : null });
        var name = h("span", { class: "og-name" });
        var glow = h("span", { class: "og-glow", "aria-hidden": "true" });
        var goBox = h("span", { class: "og-go", "aria-hidden": "true" });
        // The whole card: one stretched button under the card's own controls (`og-hit`, pages.css).
        var hit = h(
          "button",
          {
            type: "button",
            class: "og-hit",
            onclick: function () {
              var current = li._node;
              if (current.kind === "arc") openChat(current.id);
              else if (current.lead) openChat(current.lead.key);
              else press(current.id);
            },
          },
          goBox,
        );
        var figs = {};
        var parts;
        if (arc) {
          figs.divisions = figure("waypoints", "divisions", WORDS.divisions);
          figs.tasks = figure("list-checks", "tasks", WORDS.tasks);
          figs.working = figure("zap", "at work", WORDS.working);
          li._who = h(
            "button",
            {
              type: "button",
              class: "title-link og-who og-who-arc",
              onclick: function () {
                openAgent(li._node.agentId, li._node.id);
              },
            },
            markBox,
            h("span", { class: "og-head" }, name, h("span", { class: "og-kind" }, "The arc")),
          );
          parts = [li._who];
        } else {
          figs.working = figure("zap", "at work", WORDS.working);
          figs.tasks = figure("list-checks", "tasks", WORDS.tasks);
          figs.chats = figure("messages-square", "chats", WORDS.chats, {
            press: function () {
              press(li._node.id);
            },
          });
          li._lead = h("div", { class: "og-lead" });
          li._serves = h("p", { class: "og-serves" }, dom.icon("waypoints", 14));
          li._servesText = h("span");
          li._serves.append(li._servesText);
          parts = [h("div", { class: "og-top" }, markBox, h("div", { class: "og-head" }, name)), li._lead];
        }
        li._figs = figs;
        li._facts = h("div", { class: "og-facts" }, Object.keys(figs).map(function (kind) {
          return figs[kind];
        }));
        li._status = h("p", { class: "og-st sr tnum" });
        li._whenText = h("span", { class: "tnum" });
        li._when = h("span", { class: "og-when" }, dom.icon("clock", 13), li._whenText);
        // Filed tasks are the record, not the work under way: said in the foot, beside when the node was last active.
        li._filedText = h("span", { class: "tnum" });
        li._filed = h("span", { class: "og-filed" }, dom.icon("archive", 13), li._filedText);
        li._foot = h("div", { class: "og-foot" }, h("div", { class: "og-times" }, li._when, li._filed), li._serves || null);
        var box = h("div", { class: "og-node", "data-org-node": node.id }, glow, hit, parts, li._facts, li._status, li._foot);
        var kids = h("ol", { class: "og-kids" });
        li.append(box, kids);
        li._name = name;
        li._markBox = markBox;
        li._hit = hit;
        li._goBox = goBox;
        li._kids = kids;
        li._draw = dom.keyedList(kids, spec);
        fill(li, node);
        return li;
      },
      update: fill,
    };
    return spec;
  }

  /** An SVG element, with its attributes. */
  function svg(tag, attrs) {
    var el = document.createElementNS(SVG, tag);
    Object.keys(attrs || {}).forEach(function (name) {
      el.setAttribute(name, String(attrs[name]));
    });
    return el;
  }

  /**
   * The lines between the nodes, measured from where the page drew them: from a node's mark down its left and across to
   * each node under it, and for a division that serves others, a dashed rail right of the nodes it joins, with a tick to
   * each and a dot at the one that serves. Drawn again when the diagram changes size.
   */
  function drawLines(box, lines, edges, tree) {
    while (lines.firstChild) lines.removeChild(lines.firstChild);
    // The lines' own size is no part of what they measure: a diagram that narrowed would otherwise keep its old width.
    lines.setAttribute("width", "0");
    lines.setAttribute("height", "0");
    var origin = box.getBoundingClientRect();
    var width = box.scrollWidth;
    var height = box.scrollHeight;
    lines.setAttribute("width", String(width));
    lines.setAttribute("height", String(height));
    lines.setAttribute("viewBox", "0 0 " + width + " " + height);
    if (!width || !height) return;
    var rects = new Map();
    Array.prototype.forEach.call(box.querySelectorAll("[data-org-node]"), function (el) {
      var r = el.getBoundingClientRect();
      var markEl = el.querySelector(".og-mark");
      var mark = markEl ? markEl.getBoundingClientRect() : r;
      rects.set(el.getAttribute("data-org-node"), {
        hue: el.style.getPropertyValue("--dh"),
        live: el.hasAttribute("data-live"),
        left: r.left - origin.left,
        right: r.right - origin.left,
        top: r.top - origin.top,
        bottom: r.bottom - origin.top,
        // The line down a node's mark: a big face (the arc's) keeps it at the division marks' distance from the edge.
        markX: Math.min((mark.left + mark.right) / 2, r.left + LIST_MARK_X) - origin.left,
        markY: (mark.top + mark.bottom) / 2 - origin.top,
        midX: (r.left + r.right) / 2 - origin.left,
      });
    });
    if (tree) return treeLines(lines, edges, rects);
    var rails = new Map();
    edges.forEach(function (edge) {
      var from = rects.get(edge.from);
      var to = rects.get(edge.to);
      if (!from || !to) return;
      if (edge.kind === "under") {
        var x = from.markX;
        var y = to.markY;
        var bend = Math.min(CORNER, Math.max(0, y - from.bottom), Math.max(0, to.left - x));
        var d = "M" + x + " " + from.bottom + "V" + (y - bend) + "Q" + x + " " + y + " " + (x + bend) + " " + y + "H" + to.left;
        lines.appendChild(svg("path", { d: d, class: "og-line" }));
        return;
      }
      if (!rails.has(edge.from)) rails.set(edge.from, { from: from, to: [] });
      rails.get(edge.from).to.push(to);
    });
    var step = 0;
    rails.forEach(function (rail) {
      var all = [rail.from].concat(rail.to);
      var x =
        Math.max.apply(
          null,
          all.map(function (r) {
            return r.right;
          }),
        ) +
        RAIL_GAP +
        step * RAIL_STEP;
      step += 1;
      var mids = all.map(function (r) {
        return (r.top + r.bottom) / 2;
      });
      var d = "M" + x + " " + Math.min.apply(null, mids) + "V" + Math.max.apply(null, mids);
      all.forEach(function (r, i) {
        d += "M" + r.right + " " + mids[i] + "H" + x;
      });
      lines.appendChild(svg("path", { d: d, class: "og-line og-serve" }));
      lines.appendChild(svg("circle", { cx: rail.from.right, cy: mids[0], r: 3, class: "og-serve-dot" }));
    });
  }

  /**
   * The tree's lines: from the middle of a node's foot down, across and into the middle of the top of each node under it,
   * turning halfway between them, with rounded corners, as the org chart drew them. The last stretch into a node is in
   * its own colour, ending in a dot on its top, and runs while its chats are at work. A division that serves others
   * drops a dashed line from its foot to a rail under the row it sits in, with a dot where it starts, and each
   * division it serves in that row drops to the same rail; each drop is set a little right of the middle, clear of a
   * line down to the nodes under it.
   */
  function treeLines(lines, edges, rects) {
    var rails = new Map();
    var trunks = new Set();
    function mark(tag, attrs, rect) {
      var el = svg(tag, attrs);
      if (rect && rect.hue) el.style.setProperty("--dh", rect.hue);
      lines.appendChild(el);
    }
    edges.forEach(function (edge) {
      var from = rects.get(edge.from);
      var to = rects.get(edge.to);
      if (!from || !to) return;
      if (edge.kind === "under") {
        var turn = to.top - TREE_TURN;
        if (!trunks.has(edge.from)) {
          trunks.add(edge.from);
          mark("path", { d: "M" + from.midX + " " + from.bottom + "V" + turn, class: "og-line" });
          mark("circle", { cx: from.midX, cy: from.bottom, r: DOT_R, class: "og-end" }, from);
        }
        var dx = to.midX - from.midX;
        var r = Math.min(TREE_RADIUS, Math.abs(dx) / 2, TREE_TURN);
        var dir = dx > 0 ? 1 : -1;
        if (r >= 1) {
          mark("path", { d: "M" + from.midX + " " + turn + "H" + (to.midX - dir * r) + "Q" + to.midX + " " + turn + " " + to.midX + " " + (turn + r), class: "og-line" });
        }
        mark("path", { d: "M" + to.midX + " " + (r >= 1 ? turn + r : turn) + "V" + to.top, class: "og-line og-drop" + (to.live ? " og-flow" : "") }, to);
        mark("circle", { cx: to.midX, cy: to.top, r: DOT_R, class: "og-end" }, to);
        return;
      }
      if (!rails.has(edge.from)) rails.set(edge.from, { from: from, to: [] });
      // Only a division in the same row: one further down is reached through the division it sits under.
      if (Math.abs(to.top - from.top) < 1) rails.get(edge.from).to.push(to);
    });
    var step = 0;
    rails.forEach(function (rail) {
      if (!rail.to.length) return;
      var all = [rail.from].concat(rail.to);
      var y =
        Math.max.apply(
          null,
          all.map(function (r) {
            return r.bottom;
          }),
        ) +
        RAIL_GAP +
        step * RAIL_STEP;
      step += 1;
      var xs = all.map(function (r) {
        return r.midX + RAIL_GAP;
      });
      var d = "M" + Math.min.apply(null, xs) + " " + y + "H" + Math.max.apply(null, xs);
      all.forEach(function (r, i) {
        d += "M" + xs[i] + " " + r.bottom + "V" + y;
      });
      lines.appendChild(svg("path", { d: d, class: "og-line og-serve" }));
      lines.appendChild(svg("circle", { cx: xs[0], cy: rail.from.bottom, r: 3, class: "og-serve-dot" }));
    });
  }

  /** `ctx` is what every page of the arc gets (`app.js`): here `openChat(sessionKey)`, `gw()` and `arcs()`. */
  function mount(ctx) {
    var info = new Map();
    var order = [];
    var drawn = { arcs: [], edges: [] };
    var rootKey = null;
    var lastRead = null;
    var now = Date.now();
    var hasRead = false;
    // What the page reads itself: the arc's map and the other arcs' trees, for the arc they were read with.
    var extra = { map: null, others: [] };
    var extraFor = null;
    var extraAt = 0;
    var reading = false;
    var stage = null;

    function lookup(id) {
      return info.get(id) || null;
    }

    /** The agent's own page in Arc (`/agents/<id>`, through the page); the chat when the agent is not known. */
    function openAgent(agentId, chatKey) {
      if (agentId && typeof ctx.open === "function") ctx.open("agent", agentId);
      else if (chatKey) ctx.openChat(chatKey);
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

    // The search, and the small panel of what it found, over the top of the diagram so nothing below it moves.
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
    var results = dom.held(resultRows, dom.keyedList(resultRows, rowSpec(pressItem)), keyOf);
    var resultsScroll = h("div", { class: "org-scroll", "data-arc-overlay-scrollbar-box": "y" }, h("div", { class: "org-rh" }, found, clear), results.pill, resultRows);
    var resultsBox = h("div", { class: "org-results", hidden: true }, resultsScroll);
    var bar = h("div", { class: "org-bar" }, input, resultsBox);

    var calm = h("p", { class: "quiet org-calm" }, "Reading the arc…");
    var lines = svg("svg", { class: "og-lines", "aria-hidden": "true", focusable: "false" });
    var arcList = h("ol", { class: "og-arcs", "aria-label": "The arc and its divisions" });
    var drawArcs = dom.keyedList(arcList, nodeSpec(pressItem, ctx.openChat, openAgent));
    var diagram = h("div", { class: "og", "data-mode": "tree", hidden: true }, lines, arcList);
    stage = h("div", { class: "org-stage", "data-state": "reading" }, h("div", { class: "org-map" }, calm, diagram), detail.el);
    // The lit nodes' rule, by id.
    var lit = h("style");
    var el = h("section", { class: "org" }, bar, stage, lit);

    /** On screen: in the page, and neither it nor its tab's panel hidden. */
    function visible() {
      return el.isConnected && !el.closest("[hidden]");
    }

    /**
     * The tree when it fits across the diagram, else the indented list: drawn as a tree, then measured, so the choice
     * follows the room there is (the window, a side panel, the open detail) and never scrolls sideways.
     */
    function fit() {
      diagram.dataset.mode = "tree";
      var over = diagram.scrollWidth > diagram.clientWidth + 1;
      Array.prototype.forEach.call(arcList.children, function (arc) {
        if (arc.scrollWidth > arc.clientWidth + 1) over = true;
      });
      if (over) diagram.dataset.mode = "list";
    }

    /**
     * The cards of a row are all as tall as the tallest (Frank, 28 Nov 2026: "every card in a group has same height"):
     * each row's tallest card is measured on its own natural height, then set on the whole row (`--og-h`, pages.css).
     */
    function equalize() {
      var rows = Array.prototype.slice.call(arcList.querySelectorAll(".og-kids"));
      rows.forEach(function (row) {
        row.style.removeProperty("--og-h");
      });
      rows.forEach(function (row) {
        if (row.hidden) return;
        var tallest = 0;
        Array.prototype.forEach.call(row.children, function (item) {
          var card = item.firstChild;
          if (card && card.getBoundingClientRect) tallest = Math.max(tallest, card.getBoundingClientRect().height);
        });
        if (tallest > 0) row.style.setProperty("--og-h", Math.ceil(tallest) + "px");
      });
    }

    function relines() {
      if (diagram.hidden || !visible()) return;
      fit();
      equalize();
      drawLines(diagram, lines, drawn.edges, diagram.dataset.mode === "tree");
    }

    // Nodes that move glide there, and ones that go fade first: the lines are drawn now, and again where they settle.
    var settle = null;
    function relinesSettled() {
      relines();
      if (settle) window.clearTimeout(settle);
      settle = window.setTimeout(function () {
        settle = null;
        relines();
      }, SETTLE_MS);
    }

    /** The diagram from the last read, with the map and the other arcs the page read for it. */
    function draw() {
      var state = !hasRead ? "reading" : !drawn.arcs.length ? "empty" : "diagram";
      stage.dataset.state = state;
      calm.hidden = state === "diagram";
      calm.textContent = state === "reading" ? "Reading the arc…" : state === "empty" ? "No chats in this arc yet." : "";
      diagram.hidden = state !== "diagram";
      arcList.classList.toggle("og-many", drawn.arcs.length > 1);
      drawArcs(drawn.arcs);
      relinesSettled();
    }

    function take(next) {
      rootKey = next.rootKey;
      drawn = { arcs: next.arcs, edges: next.edges };
      info = next.info;
      order = next.order;
    }

    function redraw() {
      if (!lastRead) return;
      take(orgTree.picture(lastRead, now, extraFor === rootKey ? extra : null));
      draw();
      search();
      if (detail.isOpen()) detail.fill();
    }

    /**
     * The arc's map and the other arcs, read again when the arc on screen is not the one they were read for, or a minute
     * has passed; only while the tab is on screen. A read that fails leaves the diagram as the arc's tree draws it.
     */
    function refresh() {
      var gw = ctx.gw && ctx.gw();
      if (!gw || !rootKey || reading || !visible()) return;
      if (extraFor === rootKey && Date.now() - extraAt < REFRESH_MS) return;
      var forKey = rootKey;
      reading = true;
      var others = (ctx.arcs ? ctx.arcs() || [] : [])
        .map(function (choice) {
          return choice && choice.key;
        })
        .filter(function (key) {
          return key && key !== forKey;
        });
      Promise.all([window.ArcLiveReads.arcMap(gw, forKey), window.ArcLiveReads.trees(gw, others)])
        .then(function (got) {
          if (forKey !== rootKey) return;
          extra = { map: got[0], others: got[1] };
          extraFor = forKey;
          extraAt = Date.now();
          redraw();
        })
        .catch(function () {
          // Nothing more to show: the arc's own tree stays drawn.
        })
        .then(function () {
          reading = false;
        });
    }

    /** A press on a node or a result: its detail; a result's node is brought into view. */
    function pressItem(id) {
      var item = info.get(id);
      detail.show(id);
      var node = item && item.node ? diagram.querySelector(orgTree.selectorOf(item.node)) : null;
      if (node && typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }

    /** What a search found, or did not, listed under the field; the nodes it sits in are lit. */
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
        ? ids.length + (ids.length === 1 ? " result" : " results") + " · the divisions they are in are lit"
        : "Nothing matches “" + cut(q, SAY_MAX) + "”. Try an agent, a division or a word from a chat.";
      results.update(
        ids.map(function (id) {
          var item = info.get(id);
          return { id: id, name: item.name, sub: item.kind === "session" ? item.meta : item.meta + " · " + item.status, warning: item.warning, agentId: item.agentId };
        }),
      );
      var nodes = new Set(
        ids.map(function (id) {
          return info.get(id).node;
        }),
      );
      lit.textContent = nodes.size ? Array.from(nodes).map(orgTree.selectorOf).join(",\n") + " { " + LIT + " }" : "";
    }

    function clearSearch() {
      input.value = "";
      search();
    }

    function update(read, at) {
      now = at;
      var before = rootKey;
      lastRead = read;
      take(orgTree.picture(read, at, null));
      // Another arc: its own diagram, and its own map once read.
      if (rootKey !== before) detail.hide();
      hasRead = true;
      redraw();
      refresh();
    }

    /** The tab is on screen: the lines are measured, and the map and the other arcs read when due. */
    function shown() {
      relines();
      refresh();
    }

    if (window.ResizeObserver) new window.ResizeObserver(relines).observe(diagram);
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

    return { el: el, update: update, shown: shown };
  }

  window.ArcLiveOrg = Object.freeze({ mount: mount });
})();
