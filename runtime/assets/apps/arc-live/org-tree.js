/*
 * The Organization page's picture (`org.js`): a diagram of the arc, not of its workers (Frank, 27 Nov 2026, 23:09:
 * "a list of divisions, with the lead agent only shown .. it should clearly show the arcs, and what divisions they in
 * turn connect to .. more a diagram of the arc, than the individual workers"). Each arc is one node, its own chat; under
 * it is one node per division, showing only the division's lead and a short status: the tasks under way, how many of
 * its chats are at work, and when it was last active. A division sits under the division its lead sits in or reports
 * into (`ArcLiveModel.lanesOf`'s rule). A division the arc's map names that has no lead yet (the records-repos list,
 * `arc.records.list`'s `repos`) is drawn as one, and a division the map says serves others (its `serves` list) is joined
 * to each it serves. The other arcs that wrote lately are drawn too, each from its own tree. The workers are one press
 * away: a press on a node's count of chats opens its detail, which lists its people and chats. Every name is the app's
 * (`nameOf`), so no node shows an id (Frank, 25 Nov 2026). Each node also carries what its card draws (Frank, 28 Nov
 * 2026, 09:00: "better use of icons, more interesting card, information presented interestingly"): its mark (an icon
 * and a hue, `markOf`) and its numbers as figures (`facts`), with the same words in `parts` for the detail and the search.
 * Pure but for the clock words: `now` is an argument.
 */
(function () {
  "use strict";

  var model = window.ArcLiveModel;

  /** A division's node id: kept apart from the session keys the arcs' nodes use, and the same on every read. */
  var DIVISION = "division:";
  /** The sections of the Tasks page a task under way is in (`ArcLiveRecordsModel.taskRows`): the Tasks tab's number. */
  var UNDER_WAY = { running: true, waiting: true, blocked: true };
  /** A serves list's word for every division of the arc. */
  var ALL = "*";

  /**
   * The icon a division wears, by the words of its name or id: a plain match on a few common words, and the group mark
   * (`ArcLiveDom.icon("division")`) for any other. Only a picture: nothing is decided from a name, and the name is
   * written beside it. The icons are `dom.js`'s.
   */
  var MARKS = {
    ops: "wrench", operations: "wrench", devops: "wrench", platform: "layers", company: "building-2", business: "building-2", fold: "folder-open",
    meme: "smile", arc: "orbit", runtime: "cpu", ui: "layout-dashboard", design: "palette", memory: "brain", channels: "radio",
    flows: "workflow", orchestration: "workflow", trust: "shield-check", security: "shield-check", docs: "book-open", data: "database",
    research: "search", support: "life-buoy", sales: "trending-up", growth: "trending-up", marketing: "megaphone", legal: "scale",
    finance: "wallet", product: "package", infra: "server", infrastructure: "server", qa: "flask-conical", testing: "flask-conical",
    web: "globe", site: "globe", billing: "credit-card", payments: "credit-card", mobile: "smartphone", api: "plug",
    engineering: "code-xml", partners: "handshake", launch: "rocket",
  };
  /** The words of a name or an id: lower case, split at anything that is not a letter or a digit. */
  function wordsOf(text) {
    return String(text || "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
  }

  /** A name's hue, the same on every read; the division's own colour in its card (Frank, 28 Nov 2026: "a touch of each division's own colour"). */
  function hueOf(name) {
    var x = 7;
    var text = String(name || "").toLowerCase();
    for (var i = 0; i < text.length; i += 1) x = (x * 33 + text.charCodeAt(i)) % 360;
    return x;
  }

  /** A division's mark: its icon and its hue. */
  function markOf(id, name) {
    var words = wordsOf(name).concat(wordsOf(id));
    var icon = "division";
    for (var i = 0; i < words.length; i += 1) {
      if (Object.prototype.hasOwnProperty.call(MARKS, words[i])) {
        icon = MARKS[words[i]];
        break;
      }
    }
    return { icon: icon, hue: hueOf(name) };
  }

  function roleWord(role) {
    return role ? role.charAt(0).toUpperCase() + role.slice(1) : "";
  }

  function plural(n, one, many) {
    return n + " " + (n === 1 ? one : many);
  }

  var HOUR = 3600000;

  /**
   * When a node was last active, as its status says it (Frank, 28 Nov 2026, 08:44: "5 chats, active ... 4h ago", not
   * "yesterday 23:21"): "just now", "12 min ago", "9h ago" within a day, "yesterday" within two, then the day itself
   * ("Mon 23 Nov", `ArcLiveDom.day`). "" for no moment.
   */
  function ago(ms, now) {
    if (typeof ms !== "number" || !isFinite(ms) || ms <= 0) return "";
    var since = Math.max(0, now - ms);
    if (since < 60000) return "just now";
    if (since < HOUR) return Math.floor(since / 60000) + " min ago";
    if (since < 24 * HOUR) return Math.floor(since / HOUR) + "h ago";
    if (since < 48 * HOUR) return "yesterday";
    return window.ArcLiveDom.day(ms, now);
  }

  /** A count as a status part, or none for nothing (Frank, 28 Nov 2026: "I don't want to see the 0s"). */
  function counted(n, one, many) {
    return n > 0 ? [plural(n, one, many)] : [];
  }

  /** The agent a chat belongs to: the tree's own field, else its session key's. */
  function agentOf(session) {
    return typeof session.agentId === "string" && session.agentId ? session.agentId : window.ArcLiveDom.agentOfKey(session.key);
  }

  /** A division's name; one that is blank or machine-made never shows. */
  function divisionName(name) {
    return model.shownName(name) || "Unnamed division";
  }

  /**
   * The tasks under way in each division, by its id ("" for the arc's own lane): the journal's tasks as the Tasks page
   * sorts them (`ArcLiveRecordsModel.taskRows`, one rule for both), those running, waiting or blocked.
   */
  function tasksByLane(tree, entries) {
    var counts = new Map();
    var records = window.ArcLiveRecordsModel;
    if (!records || !entries || !entries.length) return counts;
    records.taskRows(tree, entries, []).forEach(function (row) {
      if (!UNDER_WAY[row.section]) return;
      var lane = row.divisionId || model.TOP;
      counts.set(lane, (counts.get(lane) || 0) + 1);
    });
    return counts;
  }

  /** The divisions a serves list joins `id` to: every other one for `*`, else those it names that the arc holds. */
  function servedBy(serves, id, known) {
    var line = (serves || []).find(function (s) {
      return s && s.division === id;
    });
    if (!line || !Array.isArray(line.serves)) return null;
    if (line.serves.indexOf(ALL) >= 0) {
      return {
        all: true,
        ids: known.filter(function (other) {
          return other !== id;
        }),
      };
    }
    return {
      all: false,
      ids: line.serves.filter(function (other) {
        return other !== id && known.indexOf(other) >= 0;
      }),
    };
  }

  /**
   * One arc as nodes: `tree` is its `arc.tree`, `entries` its journal (none for an arc that is not on screen), `map` the
   * arc's map (`repos` and `serves`, from `arc.records.list`; only the arc on screen has one), `current` whether it is the
   * arc on screen. `into` gathers what the page knows of each node and chat (`info`), the search's order (`order`) and
   * the lines (`edges`).
   */
  function arcOf(read, now, into, opts) {
    var tree = (read && read.tree) || {};
    var entries = (read && read.entries) || [];
    var index = model.indexTree(tree);
    var sessions = tree.sessions || [];
    var root = index.sessions.get(tree.rootKey) || sessions[0];
    if (!root) return null;
    var waitingKeys = read && (read.waiting || read.needs) ? model.waitingKeysOf(read) : new Set();
    var starts = entries.length ? model.runStartsOf(entries) : null;
    var tasks = tasksByLane(tree, entries);
    var written = new Map();
    entries.forEach(function (e) {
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

    function atWork(s) {
      return model.isAtWork(s, starts);
    }

    /** A chat's latest entry, with the journal's headline when the tree's copy has none. */
    function latestOf(s) {
      var latest = s.latestEntry;
      if (!latest) return null;
      var full = written.get(latest.id);
      return { at: latest.at, status: latest.status, note: String(latest.note || (full && full.note) || ""), headline: latest.headline || (full && full.headline) || "" };
    }

    /** What the page knows of a chat, for its detail and the search; `node` is the diagram's node that stands for it. */
    function sessionInfo(s, node) {
      var name = nameOf(s);
      var latest = latestOf(s);
      var spoke = Date.parse(s.lastActiveAt || "");
      var sublabel = [roleWord(s.role), window.ArcLiveDom.when(spoke, now)].filter(Boolean).join(" · ");
      var warning = !!(s.halted || (latest && (latest.status === "failed" || latest.status === "blocked")));
      var parent = s.parentKey ? index.sessions.get(s.parentKey) : null;
      var division = index.divisions.get(model.laneOf(index, s.key));
      var item = {
        kind: "session",
        id: s.key,
        name: name,
        agentId: agentOf(s),
        sublabel: sublabel,
        meta: [roleWord(s.role), division ? divisionName(division.name) : "", parent ? "reports to " + nameOf(parent) : ""].filter(Boolean).join(" · "),
        status: s.statusLine || "",
        latest: latest,
        sessions: under.get(s.key) || [],
        chat: s.key,
        warning: warning,
        node: node,
        text: [name, agentOf(s), s.role, s.statusLine, latest && latest.headline, latest && latest.note].filter(Boolean).join("\n").toLowerCase(),
      };
      into.info.set(s.key, item);
      into.order.push(s.key);
      return item;
    }

    /** The status parts a node shows: tasks under way (when the journal was read), chats at work of all, last active. */
    function statusOf(members, lane) {
      var last = 0;
      var working = 0;
      members.forEach(function (s) {
        last = Math.max(last, model.activeAt(s));
        if (atWork(s)) working += 1;
      });
      var parts = counted(tasks.get(lane) || 0, "task under way", "tasks under way")
        .concat(working > 0 ? [working + " at work"] : [])
        .concat(counted(members.length, "chat", "chats"));
      var said = ago(last, now);
      if (said) parts.push("active " + said);
      return { parts: parts, working: working, last: last, tasks: tasks.get(lane) || 0, chats: members.length };
    }

    var known = [];
    index.divisions.forEach(function (d) {
      known.push(d.id);
    });
    var map = (opts && opts.map) || null;
    // The divisions the map names that no session leads or sits in: drawn as divisions with no lead yet.
    var leadless = [];
    ((map && map.repos) || []).forEach(function (repo) {
      var folders = Array.isArray(repo && repo.divisions) ? repo.divisions : [];
      folders.forEach(function (id) {
        var met = leadless.some(function (d) {
          return d.id === id;
        });
        if (typeof id !== "string" || !id || known.indexOf(id) >= 0 || met) return;
        // A line that names one folder names it ("Company"); several are each named by their own id's words.
        var name = folders.length === 1 ? model.shownName(repo.name) : "";
        var records = window.ArcLiveRecordsModel;
        leadless.push({ id: id, name: name || (records && records.divisionName(index.names, id)) || "Unnamed division" });
      });
    });
    var allIds = known.concat(
      leadless.map(function (d) {
        return d.id;
      }),
    );

    /** The tasks the arc's map says a division has filed, none when the map is unknown. */
    function filedOf(id) {
      var n = map && map.filed && typeof map.filed[id] === "number" ? map.filed[id] : 0;
      return n > 0 ? n : 0;
    }

    function divisionNode(d) {
      var id = DIVISION + d.id;
      var members = model.orderChats(byLane.get(d.id) || [], waitingKeys, d.leadKey, starts);
      var lead = d.leadKey ? index.sessions.get(d.leadKey) : null;
      var status = statusOf(members, d.id);
      var name = divisionName(d.name);
      // Filed tasks are said on every division that has any (Frank, 28 Nov 2026: one rule for every card).
      var filed = filedOf(d.id);
      var parts = status.parts.slice();
      if (filed) parts.splice(parts.length - (parts.length && /^active /.test(parts[parts.length - 1]) ? 1 : 0), 0, plural(filed, "filed task", "filed tasks"));
      var node = {
        id: id,
        kind: "division",
        name: name,
        lead: null,
        parts: parts,
        facts: { working: status.working, tasks: status.tasks, chats: status.chats, filed: filed, last: ago(status.last, now) },
        mark: markOf(d.id, name),
        children: [],
        serves: null,
      };
      if (lead) node.lead = { key: lead.key, name: nameOf(lead), agentId: agentOf(lead), working: atWork(lead) };
      // The division before its people, in the search's order.
      into.order.push(id);
      members.forEach(function (s) {
        sessionInfo(s, id);
      });
      into.info.set(id, {
        kind: "division",
        id: id,
        name: name,
        agentId: "",
        sublabel: parts.join(" · "),
        meta: ["Division", lead ? "led by " + nameOf(lead) : "no lead yet"].join(" · "),
        status: parts.join(" · "),
        latest: null,
        sessions: members.map(function (s) {
          return s.key;
        }),
        // A division's own chat is its lead's: its name opens that one.
        chat: lead ? lead.key : null,
        warning: false,
        node: id,
        mark: node.mark,
        text: name.toLowerCase(),
      });
      return node;
    }

    function leadlessNode(d) {
      var id = DIVISION + d.id;
      var filed = filedOf(d.id);
      var parts = ["No lead yet"].concat(filed ? [plural(filed, "filed task", "filed tasks")] : []);
      into.info.set(id, {
        kind: "division",
        id: id,
        name: d.name,
        agentId: "",
        sublabel: parts.join(" · "),
        meta: "Division · no lead yet",
        status: parts.join(" · "),
        latest: null,
        sessions: [],
        chat: null,
        warning: false,
        node: id,
        mark: markOf(d.id, d.name),
        text: d.name.toLowerCase(),
      });
      into.order.push(id);
      return {
        id: id,
        kind: "division",
        name: d.name,
        lead: null,
        leadless: true,
        parts: parts,
        facts: { working: 0, tasks: 0, chats: 0, filed: filed, last: "" },
        mark: markOf(d.id, d.name),
        children: [],
        serves: null,
      };
    }

    var arcStatus = statusOf(sessions, null);
    var rootItem = sessionInfo(root, root.key);
    rootItem.kind = "arc";
    // The arc's own count of its tasks is all of them, every division's.
    var allTasks = 0;
    tasks.forEach(function (n) {
      allTasks += n;
    });
    var arcParts = counted(known.length + leadless.length, "division", "divisions")
      .concat(counted(allTasks, "task under way", "tasks under way"))
      .concat(arcStatus.working > 0 ? [arcStatus.working + " at work"] : []);
    if (arcStatus.last) arcParts.push("active " + ago(arcStatus.last, now));
    var arc = {
      id: root.key,
      kind: "arc",
      name: rootItem.name,
      agentId: rootItem.agentId,
      current: !!(opts && opts.current),
      parts: arcParts,
      facts: { divisions: known.length + leadless.length, tasks: allTasks, working: arcStatus.working, chats: 0, filed: 0, last: ago(arcStatus.last, now) },
      mark: { icon: "orbit", hue: hueOf(rootItem.name) },
      children: [],
      railed: false,
    };
    rootItem.meta = ["Arc"].concat(arcParts.slice(0, 1)).join(" · ");
    rootItem.sublabel = arcParts.join(" · ");
    // The chats in no division, beside the arc's own: in its detail, not on the map.
    (byLane.get(model.TOP) || []).forEach(function (s) {
      if (s.key !== root.key) sessionInfo(s, root.key);
    });

    // The division last met at each depth: a lane one deeper sits under it, a top lane under the arc.
    var above = [];
    var nodes = new Map();
    model.lanesOf(tree, []).forEach(function (lane) {
      var d = index.divisions.get(lane.id);
      if (!d) return;
      var node = divisionNode(d);
      nodes.set(d.id, node);
      var parent = lane.depth > 0 ? above[lane.depth - 1] : null;
      above[lane.depth] = node;
      above.length = lane.depth + 1;
      (parent || arc).children.push(node);
      into.edges.push({ from: (parent || arc).id, to: node.id, kind: "under" });
    });
    leadless.forEach(function (d) {
      var node = leadlessNode(d);
      nodes.set(d.id, node);
      arc.children.push(node);
      into.edges.push({ from: arc.id, to: node.id, kind: "under" });
    });
    // Who serves whom, as the map says: a line from the division that serves to each it serves.
    nodes.forEach(function (node, id) {
      var served = servedBy(map && map.serves, id, allIds);
      if (!served || !served.ids.length) return;
      var names = served.ids.map(function (other) {
        return nodes.get(other).name;
      });
      node.serves = served.all ? "Serves every division" : "Serves " + names.join(", ");
      arc.railed = true;
      served.ids.forEach(function (other) {
        into.edges.push({ from: node.id, to: DIVISION + other, kind: "serves" });
      });
      var item = into.info.get(node.id);
      item.status = [item.status, node.serves].filter(Boolean).join("\n");
    });
    return arc;
  }

  /**
   * The diagram: every arc's node with its divisions (`arcs`, the one on screen first), the lines between them
   * (`edges`: `under` from an arc or division to a division under it, `serves` from a division to one it serves), what
   * the page knows of each node and chat by its id (`info`), and every one in the map's order, for the search (`order`).
   * `extra.map` is the arc's map (`arc.records.list`'s `repos` and `serves`, and `filed`, its filed tasks by division);
   * `extra.others` the other arcs, each `{ tree }`, drawn from their trees alone. Ids are the same from read to read (an
   * arc's chat's key, `division:<id>`), so the page moves only what changed.
   */
  function picture(read, now, extra) {
    var into = { info: new Map(), order: [], edges: [] };
    var arcs = [];
    var first = arcOf(read, now, into, { current: true, map: extra && extra.map });
    if (first) arcs.push(first);
    ((extra && extra.others) || []).forEach(function (other) {
      if (!other || !other.tree || !other.tree.rootKey || into.info.has(other.tree.rootKey)) return;
      // A tree with no division is a chat with helpers, not an arc.
      if (!(other.tree.divisions || []).length) return;
      var arc = arcOf({ tree: other.tree }, now, into, { current: false });
      if (arc) arcs.push(arc);
    });
    return { arcs: arcs, edges: into.edges, info: into.info, order: into.order, rootKey: first ? first.id : null };
  }

  /**
   * The selector that finds a node by its id. The id goes inside a quoted string, where only a quote, a backslash and
   * a line break could end it or bend it: those are written as CSS escapes, so no key leaves its string.
   */
  function selectorOf(id) {
    var safe = String(id).replace(/["\\\n\r\f]/g, function (c) {
      return "\\" + c.charCodeAt(0).toString(16) + " ";
    });
    return '[data-org-node="' + safe + '"]';
  }

  window.ArcLiveOrgTree = Object.freeze({
    DIVISION: DIVISION,
    ALL: ALL,
    picture: picture,
    markOf: markOf,
    plural: plural,
    selectorOf: selectorOf,
  });
})();
