/*
 * The Organization page's picture of the arc (`org.js`): the tree Arc's org chart draws, and what the page knows of each
 * box, from one read of the arc. The arc's own chat is the top row, alone; under it are the chats in no division, then
 * each division with its chats (its lead first) and the divisions under it, nested as the lanes are (`lanesOf`). Every
 * chat is named as the rest of the app names it (`nameOf`) and every division by its name, so no box shows an id
 * (Frank, 25 Nov 2026). A division shows at most 24 chats, the running ones first and then the latest, and the rest
 * fold into one counted box that opens in place (`foldChats`; Frank, 25 Nov 2026: recent chats only, 24 at most, the
 * rest in a group that shows its number). Pure but for the clock words: `now` is an argument.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;

  /** A division's box id: kept apart from the session keys the chats' boxes use, and the same on every read. */
  var DIVISION = "division:";
  /** The most chats a division shows while its group is folded; the chats in no division count as one group too. */
  var MAX_PER_DIVISION = 24;
  /** The group of the chats in no division, under the arc's own chat. */
  var TOP_GROUP = "top";
  /** A group's folded box, and the box that folds it again once it is open: `more:<group>`, `less:<group>`. */
  var MORE = "more:";
  var LESS = "less:";

  function roleWord(role) {
    return role ? role.charAt(0).toUpperCase() + role.slice(1) : "";
  }

  /** When a chat last spoke or wrote, whichever is later, as the Latest list counts it. */
  function activeAt(session) {
    return Math.max(Date.parse(session.lastActiveAt || "") || 0, (session.latestEntry && session.latestEntry.at) || 0);
  }

  function isRunning(session) {
    return session.state === "running" && !session.halted;
  }

  /**
   * A group's chats in the order its boxes take: the lead first whatever its activity, then the running ones, then the
   * rest, each by latest activity newest first, and the tree's order between equals. Folded (`open` false), it shows
   * the first `max` (24 unless given) and hides the rest; open, it shows them all. `chats` is every one in that order,
   * `opened` says the group is one that folds and is open now.
   */
  function foldChats(sessions, open, max, leadKey) {
    var limit = typeof max === "number" && max > 0 ? max : MAX_PER_DIVISION;
    var chats = (sessions || [])
      .map(function (s, i) {
        return { s: s, i: i, lead: leadKey && s.key === leadKey ? 0 : 1, run: isRunning(s) ? 0 : 1, at: activeAt(s) };
      })
      .sort(function (a, b) {
        return a.lead - b.lead || a.run - b.run || b.at - a.at || a.i - b.i;
      })
      .map(function (x) {
        return x.s;
      });
    var folds = chats.length > limit;
    var cut = folds && !open;
    return { chats: chats, shown: cut ? chats.slice(0, limit) : chats, hidden: cut ? chats.slice(limit) : [], opened: folds && !!open };
  }

  /** The box that stands for a group's folded chats: their count, and no face. */
  function moreNode(group, count) {
    return { id: MORE + group, kind: "more", count: count, label: count + (count === 1 ? " more chat" : " more chats"), sublabel: "older, by latest activity" };
  }

  /** What a press on a box does to its group: `{ group, opens }` for a group's "more" or "Show fewer" box, else null. */
  function toggleOf(id) {
    var text = String(id);
    if (text.indexOf(MORE) === 0) return { group: text.slice(MORE.length), opens: true };
    if (text.indexOf(LESS) === 0) return { group: text.slice(LESS.length), opens: false };
    return null;
  }

  /** The agent a chat belongs to: the tree's own field, else its session key's. */
  function agentOf(session) {
    return typeof session.agentId === "string" && session.agentId ? session.agentId : dom.agentOfKey(session.key);
  }

  /** A division's name; one that is blank or machine-made never shows. */
  function divisionName(division) {
    return model.shownName(division.name) || "Unnamed division";
  }

  /**
   * The chart's tree (`nodes`), what the page knows of each box by its id (`info`), and every chat and division in the
   * map's order top to bottom (`order`), folded or not, so the search finds them all. `open` holds the groups the person
   * opened (a division's id, or "top"); a folded chat's `info` names its group (`folded`). Ids are the same from read
   * to read (a chat's session key, `division:<id>`, `more:<group>`), so the chart keeps its view and moves only what
   * changed.
   */
  function picture(read, now, open) {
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

    function nameOf(s) {
      return model.nameOf(s, null, index.names);
    }

    /** A chat's latest entry, with the journal's headline when the tree's copy has none. */
    function latestOf(s) {
      var latest = s.latestEntry;
      if (!latest) return null;
      var full = written.get(latest.id);
      return { at: latest.at, status: latest.status, note: String(latest.note || (full && full.note) || ""), headline: latest.headline || (full && full.headline) || "" };
    }

    function sessionNode(s, folded) {
      var name = nameOf(s);
      var latest = latestOf(s);
      var spoke = Date.parse(s.lastActiveAt || "");
      var sublabel = [roleWord(s.role), isNaN(spoke) ? "" : dom.ago(spoke, now)].filter(Boolean).join(" · ");
      var line = s.statusLine || (latest ? model.titleOf(latest) : "");
      var warning = !!(s.halted || (latest && (latest.status === "failed" || latest.status === "blocked")));
      var agentId = agentOf(s);
      var node = { id: s.key, label: name };
      if (sublabel) node.sublabel = sublabel;
      if (line) node.detail = line;
      if (warning) node.warning = true;
      // The agent's own picture; without one the chart wears the name's first letter.
      var face = dom.faceSrc(agentId);
      if (face) node.face = face;
      var parent = s.parentKey ? index.sessions.get(s.parentKey) : null;
      var division = index.divisions.get(model.laneOf(index, s.key));
      info.set(s.key, {
        kind: "session",
        id: s.key,
        name: name,
        agentId: agentId,
        sublabel: sublabel,
        meta: [roleWord(s.role), division ? divisionName(division) : "", parent ? "reports to " + nameOf(parent) : ""].filter(Boolean).join(" · "),
        status: s.statusLine || "",
        latest: latest,
        sessions: under.get(s.key) || [],
        chat: s.key,
        warning: warning,
        folded: folded || "",
        text: [name, agentId, s.role, s.statusLine, latest && latest.headline, latest && latest.note].filter(Boolean).join("\n").toLowerCase(),
      });
      order.push(s.key);
      return node;
    }

    /** A group's chats in their order (`foldChats`), folded unless the person opened it. */
    function foldOf(group, list, leadKey) {
      return foldChats(list, !!(open && open.has(group)), MAX_PER_DIVISION, leadKey);
    }

    /**
     * A group's chats as boxes: folded, the first 24 and one box counting the rest; open, all of them and a "Show fewer"
     * box last. A folded chat has no box, but the page still knows it, for the search.
     */
    function groupNodes(group, fold) {
      var nodes = fold.shown.map(function (s) {
        return sessionNode(s, "");
      });
      fold.hidden.forEach(function (s) {
        sessionNode(s, group);
      });
      if (fold.hidden.length) nodes.push(moreNode(group, fold.hidden.length));
      else if (fold.opened) nodes.push({ id: LESS + group, kind: "more", label: "Show fewer", count: 0 });
      return nodes;
    }

    function divisionNode(d) {
      var fold = foldOf(d.id, byLane.get(d.id) || [], d.leadKey);
      var members = fold.chats;
      var counts = d.counts || {};
      var running = typeof counts.running === "number" ? counts.running : members.filter(isRunning).length;
      var chats = typeof counts.sessions === "number" ? counts.sessions : members.length;
      var name = divisionName(d);
      var lead = d.leadKey ? index.sessions.get(d.leadKey) : null;
      var id = DIVISION + d.id;
      var node = { id: id, kind: "division", label: name, sublabel: running + " running · " + chats + (chats === 1 ? " chat" : " chats") };
      if (lead) node.detail = "Led by " + nameOf(lead);
      info.set(id, {
        kind: "division",
        id: id,
        name: name,
        agentId: "",
        sublabel: node.sublabel,
        meta: ["Division", lead ? "led by " + nameOf(lead) : ""].filter(Boolean).join(" · "),
        status: node.sublabel,
        latest: null,
        sessions: members.map(function (s) {
          return s.key;
        }),
        // A division's own chat is its lead's: its name opens that one.
        chat: lead ? lead.key : null,
        warning: false,
        text: name.toLowerCase(),
      });
      order.push(id);
      node.children = groupNodes(d.id, fold);
      return node;
    }

    var top = sessionNode(root, "");
    var loose = (byLane.get(model.TOP) || []).filter(function (s) {
      return s.key !== root.key;
    });
    var below = groupNodes(TOP_GROUP, foldOf(TOP_GROUP, loose, null));
    // The division last met at each depth: a lane one deeper sits under it, a top lane under the arc's chat.
    var above = [];
    model.lanesOf(tree, []).forEach(function (lane) {
      var d = index.divisions.get(lane.id);
      if (!d) return;
      var node = divisionNode(d);
      var parent = lane.depth > 0 ? above[lane.depth - 1] : null;
      above[lane.depth] = node;
      above.length = lane.depth + 1;
      if (parent) (parent.children = parent.children || []).push(node);
      else below.push(node);
    });
    if (below.length) top.children = below;
    return { nodes: [top], info: info, order: order, rootKey: root.key };
  }

  /**
   * Every box of the tree once, top to bottom, with how deep it sits: the plain list's rows. A group's "more" or "Show
   * fewer" box is a row that opens or folds it (`toggle`), open or not (`expanded`).
   */
  function flatten(nodes, info) {
    var rows = [];
    (function walk(list, depth) {
      list.forEach(function (node) {
        var known = info.get(node.id) || {};
        var toggle = toggleOf(node.id);
        var row = { id: node.id, name: node.label, sub: node.sublabel || "", depth: depth, warning: !!known.warning, agentId: known.agentId || "" };
        if (toggle) {
          row.toggle = true;
          row.expanded = !toggle.opens;
        }
        rows.push(row);
        walk(node.children || [], depth + 1);
      });
    })(nodes, 0);
    return rows;
  }

  /**
   * The selector that finds a box by its id, in the chart or the plain list. The id goes inside a quoted string, where
   * only a quote, a backslash and a line break could end it or bend it: those are written as CSS escapes, so no key
   * leaves its string.
   */
  function selectorOf(id) {
    var safe = String(id).replace(/["\\\n\r\f]/g, function (c) {
      return "\\" + c.charCodeAt(0).toString(16) + " ";
    });
    return '[data-org-chart-node="' + safe + '"]';
  }

  window.ArcLiveOrgTree = Object.freeze({
    DIVISION: DIVISION,
    MAX_PER_DIVISION: MAX_PER_DIVISION,
    MORE: MORE,
    LESS: LESS,
    foldChats: foldChats,
    toggleOf: toggleOf,
    picture: picture,
    flatten: flatten,
    selectorOf: selectorOf,
  });
})();
