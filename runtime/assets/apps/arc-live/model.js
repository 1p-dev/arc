/*
 * What the live arc shows, decided from what it read: `arc.tree` (the chats and their divisions), `arc.waiting` (the
 * tasks the journal says wait: work status, counted on the lanes), `arc.needs` (the questions agents asked the
 * operator) and `journal.query` (the entries, newest first). Pure: no DOM and no clock of its own (`now` is an
 * argument), so the UI's tests run it as it is. The picture over time is `timeline.js`.
 */
(function () {
  "use strict";

  /** The lane of a chat in no division: the arc's management chat, and any chat not placed. */
  var TOP = "";
  var TOP_NAME = "Management chat";

  /**
   * A machine-made name: an agent key (`agent:...`), or text carrying a generated id, a run of 8 or more hex digits
   * between separators with at least one letter among them (`team-chat-ops-manager-89d554ad`, a division's
   * `ops-abcdef012345`), so a date such as `deploy-20261125` still names its chat. Frank's standing rule: nothing that
   * reaches him shows an id. The org pop-up's `org-model.ts` holds the same rule (the parity test).
   */
  var MACHINE_ID = /(^|[-_:./])(?=[0-9]*[a-f])[0-9a-f]{8,}(?=$|[-_:./])/i;

  /** The agent a session key belongs to (`agent:<id>:...`), or "". */
  function agentOfKey(key) {
    var m = /^agent:([^:]+):/.exec(typeof key === "string" ? key : "");
    return m ? m[1] : "";
  }

  /** Text that can name a chat: trimmed, and empty when it is blank or machine-made. */
  function shownName(text) {
    var name = typeof text === "string" ? text.trim() : "";
    return /^agent:/.test(name) || MACHINE_ID.test(name) ? "" : name;
  }

  /** A label made of a division's id and a role (`ops-abcdef012345:lead`): the division's name and the role. */
  var ROLE_LABEL = /^([a-z][a-z0-9-]*?)-([0-9a-f]{12}):([a-z][a-z-]*)$/i;

  /** "Ops lead" for `ops-abcdef012345:lead`: the division's name from the tree, else its id's readable start. */
  function roleName(text, divisionNames) {
    var m = ROLE_LABEL.exec(typeof text === "string" ? text.trim() : "");
    if (!m) return "";
    var known = shownName(divisionNames ? divisionNames.get(m[1] + "-" + m[2]) : "");
    var start = m[1].replace(/-/g, " ");
    var division = known || start.charAt(0).toUpperCase() + start.slice(1);
    return division + " " + m[3].replace(/-/g, " ");
  }

  /**
   * A chat's name, as the org pop-up's `nameOf` gives it (the parity test): its title, else a lead's label as its
   * division and role ("Ops lead"), else a label that is not machine-made, else its description, else the first line
   * of its first message, else its agent's chat ("record-keeper chat"). A chat the tree does not hold is named by its
   * entry's `who` the same way, and "Unnamed chat" when that is a key. `divisionNames` (`divisionNamesOf`) names the
   * divisions a lead's label points at.
   */
  function nameOf(session, entry, divisionNames) {
    if (session) {
      var title = shownName(session.title);
      if (title) return title;
      var role = roleName(session.label, divisionNames);
      if (role) return role;
      var fields = [session.label, session.description, session.firstLine];
      for (var i = 0; i < fields.length; i++) {
        var name = shownName(fields[i]);
        if (name) return name;
      }
      var agent = shownName(session.agentId);
      if (agent) return agent + " chat";
    }
    var who = entry && entry.who;
    return roleName(who, divisionNames) || shownName(who) || "Unnamed chat";
  }

  /** The tree's divisions' names by id, for `nameOf`. */
  function divisionNamesOf(tree) {
    var names = new Map();
    ((tree && tree.divisions) || []).forEach(function (d) {
      names.set(d.id, d.name);
    });
    return names;
  }

  /** The tree's sessions by key, and its divisions by id. */
  function indexTree(tree) {
    var sessions = new Map();
    var divisions = new Map();
    ((tree && tree.sessions) || []).forEach(function (s) {
      sessions.set(s.key, s);
    });
    ((tree && tree.divisions) || []).forEach(function (d) {
      divisions.set(d.id, d);
    });
    return { sessions: sessions, divisions: divisions, names: divisionNamesOf(tree), rootKey: (tree && tree.rootKey) || null };
  }

  /** A session's lane: its division when the tree has it, else the one its entry names, else the management chat's. */
  function laneOf(index, sessionKey, fallbackDivision) {
    var session = index.sessions.get(sessionKey);
    var id = (session && session.divisionId) || fallbackDivision || null;
    return id && index.divisions.has(id) ? id : TOP;
  }

  /**
   * A chat's division as a row's line names it beside the chat's own name (`name`): the division's name, or nothing
   * for the lane of chats in no division, whose "Management chat" labels a lane and is no one's name (Arc lead, 25 Nov
   * 2026: real names on every row), and nothing when the name already says it (a lead read as "Ops lead", in Ops).
   */
  /**
   * The name of the lane of chats in no division: the arc's own chat's, by its title as every row names it (Arc lead,
   * 25 Nov 2026: no stand-in lane name), and "Management chat" only for a read that holds no top chat.
   */
  function topName(index) {
    var top = index.rootKey ? index.sessions.get(index.rootKey) : null;
    return (top && nameOf(top, null, index.names)) || TOP_NAME;
  }

  function divisionName(index, laneId, name) {
    var d = index.divisions.get(laneId);
    if (!d) return "";
    return saysDivision(name, d.name) ? "" : d.name;
  }

  /** Whether a chat's name is its division's, or its division's lead's ("Ops lead" in Ops). */
  function saysDivision(name, division) {
    var said = String(name || "").trim().toLowerCase();
    var div = String(division || "").trim().toLowerCase();
    return !!div && (said === div || said === div + " lead");
  }

  /**
   * A division sits under another when its lead sits in that one, or its lead's own manager does. Each answer names a
   * different division, so a loop in what the rows say draws flat (`lanesOf` walks each division once).
   */
  function parentDivision(division, index) {
    var lead = division.leadKey ? index.sessions.get(division.leadKey) : null;
    if (!lead) return null;
    if (lead.divisionId && lead.divisionId !== division.id && index.divisions.has(lead.divisionId)) return lead.divisionId;
    var above = lead.parentKey ? index.sessions.get(lead.parentKey) : null;
    var theirs = above && above.divisionId;
    return theirs && theirs !== division.id && index.divisions.has(theirs) ? theirs : null;
  }

  /** The lanes: management chat first, then each division with the ones under it, in the order the tree meets them. */
  function lanesOf(tree, waitingItems) {
    var index = indexTree(tree);
    var children = new Map();
    var roots = [];
    index.divisions.forEach(function (d) {
      var parent = parentDivision(d, index);
      if (!parent) return roots.push(d);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(d);
    });
    var lanes = [{ id: TOP, name: topName(index), depth: 0, gap: false }];
    var seen = new Set();
    function walk(d, depth) {
      if (seen.has(d.id)) return;
      seen.add(d.id);
      var kids = children.get(d.id) || [];
      lanes.push({ id: d.id, name: d.name, depth: depth, gap: depth === 0 && (kids.length > 0 || lanes.length === 1) });
      kids.forEach(function (kid) {
        walk(kid, Math.min(depth + 1, 2));
      });
    }
    roots.forEach(function (d) {
      walk(d, 0);
    });
    // A division a loop kept from every root still gets its lane.
    index.divisions.forEach(function (d) {
      walk(d, 0);
    });
    var waits = new Map();
    (waitingItems || []).forEach(function (item) {
      var lane = laneOf(index, item.sessionKey, item.divisionId);
      waits.set(lane, (waits.get(lane) || 0) + 1);
    });
    return lanes.map(function (lane) {
      var running = [];
      // Who is working, for their own faces on the lane (`agentId`, the face's picture, and the name it is drawn for).
      var faces = [];
      index.sessions.forEach(function (s) {
        if (laneOf(index, s.key) !== lane.id || !isRunning(s)) return;
        var name = nameOf(s, null, index.names);
        running.push(name);
        faces.push({ agentId: s.agentId || agentOfKey(s.key), name: name });
      });
      return Object.assign(lane, { running: running, faces: faces, waits: waits.get(lane.id) || 0 });
    });
  }

  function isRunning(session) {
    return session.state === "running" && !session.halted;
  }

  /**
   * Each chat's newest start of work, from the runtime's own rows in a journal read (newest first): a teammate's or a
   * harness's run starting. Only those chats write them.
   */
  function runStartsOf(entries) {
    var started = new Map();
    (entries || []).forEach(function (e) {
      if (e && e.runtime && e.status === "active" && e.sessionKey && typeof e.at === "number" && !started.has(e.sessionKey)) started.set(e.sessionKey, e.at);
    });
    return started;
  }

  /**
   * Whether a chat is at work: its run is in progress, and its latest entry has not ended its work since its newest
   * start row (`starts`, `runStartsOf`). A coding harness's run stays "running" for its whole life, so its finished
   * work would otherwise read as running (the Arc lead, 25 Nov 2026 17:18 and 18:23). With no `starts` given (a list
   * built without the journal), the run's state alone says it, as the org pop-up's model does.
   */
  function isAtWork(session, starts) {
    if (!isRunning(session)) return false;
    if (!starts) return true;
    var latest = session.latestEntry;
    if (!latest || !Object.prototype.hasOwnProperty.call(ENDS_WORK, String(latest.status))) return true;
    return (starts.get(session.key) || 0) > (latest.at || 0);
  }

  /** When a chat last spoke, or wrote its latest journal entry, whichever is later (the org pop-up's `activeAt`). */
  function activeAt(session) {
    return Math.max(Date.parse(session.lastActiveAt || "") || 0, (session.latestEntry && session.latestEntry.at) || 0);
  }

  /**
   * How chats are ordered wherever the app lists them (Frank, 25 Nov 2026: "the running should always be first,
   * followed by waiting, and then idle"), the ended ones after: the org pop-up's `STANDINGS` (the parity test).
   */
  var STANDINGS = ["running", "waiting", "idle", "finished", "stopped", "failed"];
  /** A run that ended badly (`error` is a harness's own word for it). */
  var BAD_RUNS = { failed: true, error: true, timeout: true };
  /** A latest entry that ends the chat's work, and the standing it gives. */
  var ENDED = { completed: "finished", stopped: "stopped", failed: "failed" };

  /** The chats something waits on: a question to the operator (`arc.needs`) or a task that waits (`arc.waiting`). */
  function waitingKeysOf(read) {
    var keys = new Set();
    [read && read.needs && read.needs.items, read && read.waiting && read.waiting.items].forEach(function (items) {
      (items || []).forEach(function (item) {
        if (item && item.sessionKey) keys.add(item.sessionKey);
      });
    });
    return keys;
  }

  /** A chat waits when its latest entry waits or is blocked, or something waits on it (`waitingKeysOf`). */
  function isWaiting(session, waitingKeys) {
    var status = session.latestEntry ? session.latestEntry.status : "";
    return status === "waiting" || status === "blocked" || !!(waitingKeys && waitingKeys.has(session.key));
  }

  /**
   * How a chat stands, one of `STANDINGS`: running (at work, `isAtWork`, when `starts` is given); else stopped by a
   * manager's halt or a kill; else failed when its run ended badly; else waiting; else finished, stopped or failed by
   * its latest entry (unless a run is queued); else idle.
   */
  function standingOf(session, waitingKeys, starts) {
    if (isAtWork(session, starts)) return "running";
    if (session.halted || session.state === "killed") return "stopped";
    if (own(BAD_RUNS, session.state)) return "failed";
    if (session.state === "paused") return "waiting";
    if (isWaiting(session, waitingKeys)) return "waiting";
    var status = session.latestEntry ? session.latestEntry.status : "";
    return own(ENDED, status) && session.state !== "queued" && session.state !== "paused" ? ENDED[status] : "idle";
  }

  /** Whether a word is one of a table's own keys, so a status such as "constructor" never reads as one. */
  function own(table, key) {
    return typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key);
  }

  /**
   * Chats in the order every list takes: `leadKey`'s first when given, then by standing, each the latest active first
   * (`activeAt`), and the order given between equals. `starts` (`runStartsOf`) lets a finished harness chat stand as
   * finished rather than running. A new array; the one given is left as it was.
   */
  function orderChats(sessions, waitingKeys, leadKey, starts) {
    return (sessions || [])
      .map(function (s, i) {
        return { s: s, i: i, lead: leadKey && s.key === leadKey ? 0 : 1, rank: STANDINGS.indexOf(standingOf(s, waitingKeys, starts)), at: activeAt(s) };
      })
      .sort(function (a, b) {
        return a.lead - b.lead || a.rank - b.rank || b.at - a.at || a.i - b.i;
      })
      .map(function (x) {
        return x.s;
      });
  }

  /**
   * The questions agents asked the operator, oldest first, one card each. `arc.needs` owns what counts as a question
   * (the operator inbox, never a journal wait), so nothing here decides that: it names who asked and in which division.
   * A card carries the asker's recommended answer (`recommendation`, null when it gave none), drawn first among the
   * choices, and when the operator last pressed "Explain more" (`explainRequestedAt`, ms, null when not since the asker
   * last changed the question), as the org pop-up's `needOf` does.
   */
  function needsOf(tree, needItems, now) {
    var index = indexTree(tree);
    return (needItems || [])
      // A question past its deadline waits no longer, whatever its status still says: the runtime marks it timed out
      // only when its sweep runs, so the page does not wait for that (Frank, 25 Nov 2026 15:13).
      .filter(function (item) {
        return !(typeof now === "number" && typeof item.deadline === "number" && item.deadline <= now);
      })
      .map(function (item) {
        var lane = laneOf(index, item.sessionKey, item.divisionId);
        var who = nameOf(index.sessions.get(item.sessionKey), { who: item.label }, index.names);
        return {
          id: item.id,
          sessionKey: item.sessionKey,
          note: item.question,
          context: item.context || "",
          options: (Array.isArray(item.options) ? item.options : []).filter(function (option) {
            return typeof option === "string" && option !== "";
          }),
          who: who,
          division: divisionName(index, lane, who),
          recommendation: typeof item.recommendation === "string" && item.recommendation.trim() !== "" ? item.recommendation : null,
          explainRequestedAt: typeof item.explainRequestedAt === "number" && isFinite(item.explainRequestedAt) ? item.explainRequestedAt : null,
          since: item.since,
          deadline: typeof item.deadline === "number" ? item.deadline : null,
          urgent: item.urgency === "urgent" || item.urgency === "critical",
          reason: typeof item.reason === "string" && item.reason.trim() !== "" ? item.reason.trim() : null,
        };
      })
      .sort(function (a, b) {
        return a.since - b.since;
      });
  }

  /** The chats running now, the one that wrote last first, each with its latest line and when its run started. */
  /** A latest entry that ends a chat's work. */
  var ENDS_WORK = { completed: true, stopped: true, failed: true };

  /**
   * The chats running now, the one that spoke last first. A run in progress is not enough: a coding harness's run
   * stays "running" for its whole life, so a chat whose latest entry finished, stopped or failed its work, with no
   * start row since, is done and shows in Recently done instead (the Arc lead, 25 Nov 2026 17:18: finished cards in
   * Running now). Its next start row, or a new entry of work, brings it back.
   *
   * Its line says what it is doing now: its own status line when that is plain words, else a plain headline from this
   * run (written since its start row, within the journal this page read), else nothing and the card says how the run
   * stands. A headline from an earlier run, such as yesterday's, never shows (17:18: stale titles under current work).
   * The status line carries no time, so it cannot be told older than a headline; it is the chat's own "now".
   */
  function runningOf(tree, entries) {
    var index = indexTree(tree);
    var started = new Map();
    // Each chat's newest plain headline in the journal read, with when it was written.
    var headlines = new Map();
    (entries || []).forEach(function (e) {
      if (e.runtime && e.status === "active" && !started.has(e.sessionKey)) started.set(e.sessionKey, e.at);
      var said = !e.runtime ? plainHeadline(e.headline) : "";
      if (said && !headlines.has(e.sessionKey)) headlines.set(e.sessionKey, { said: said, at: e.at || 0 });
    });
    var list = [];
    index.sessions.forEach(function (s) {
      if (!isAtWork(s, started)) return;
      var latest = s.latestEntry || null;
      var start = started.get(s.key) || 0;
      var restarted = start > ((latest && latest.at) || 0);
      var name = nameOf(s, null, index.names);
      var headline = headlines.get(s.key);
      list.push({
        key: s.key,
        name: name,
        role: s.role,
        division: divisionName(index, laneOf(index, s.key), name),
        line: plainHeadline(s.statusLine) || (headline && headline.at >= start ? headline.said : ""),
        status: latest && !restarted ? latest.status : "active",
        since: start || null,
        active: Date.parse(s.lastActiveAt || "") || 0,
      });
    });
    return list.sort(function (a, b) {
      return b.active - a.active;
    });
  }

  /** A word that is a commit or a generated id (seven or more hex digits, letters and digits both), or a PR's address. */
  var ID_WORD = /(^|[^0-9a-z])(?=[0-9]*[a-f])(?=[a-f]*[0-9])[0-9a-f]{7,}(?![0-9a-z])|[\w.-]+\/[\w.-]+#\d+/i;

  /** A headline as words a person reads, or nothing when it is empty or carries an id (`ID_WORD`, `shownName`). */
  function plainHeadline(text) {
    var said = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
    return said && !ID_WORD.test(said) && shownName(said) ? said : "";
  }

  /**
   * A row's title in words a person reads (Frank, 25 Nov 2026: no raw ids): the entry's plain headline, else its
   * note's first sentence (`titleOf`) when that carries no id, else nothing, and the row goes by its chat's name.
   */
  function plainTitleOf(entry) {
    var headline = plainHeadline(entry && entry.headline);
    if (headline) return headline;
    var first = titleOf({ note: entry && entry.note });
    return first && !ID_WORD.test(first) && shownName(first) ? first : "";
  }

  /** An entry's short title: its `headline`, else the first sentence of its note, cut at 60 characters. */
  function titleOf(entry) {
    var headline = entry && typeof entry.headline === "string" ? entry.headline.trim() : "";
    if (headline) return headline;
    var note = String((entry && entry.note) || "").replace(/\s+/g, " ").trim();
    var first = (/^(.+?[.!?])(\s|$)/.exec(note) || [null, note])[1];
    if (first.length <= 60) return first;
    // Cut at the last word that fits, unless that leaves too little; a word is never cut in half where it can be helped.
    var cut = first.slice(0, 59);
    var space = cut.lastIndexOf(" ");
    return (space >= 40 ? cut.slice(0, space) : cut).replace(/[\s,;:–-]+$/, "") + "\u2026";
  }

  /**
   * What is held up in the arc, from `arc.waiting` (the tasks whose latest entry waits or is blocked): the blocked
   * first, then what is on hold (waiting on someone), each the newest first (Frank's list rule: by latest activity).
   */
  function holdsOf(tree, waitingItems) {
    var index = indexTree(tree);
    var rows = (waitingItems || []).map(function (item) {
      var session = index.sessions.get(item.sessionKey);
      var who = nameOf(session, { who: item.label }, index.names);
      return {
        key: (item.taskId || "") + "|" + item.sessionKey + "|" + item.id,
        sessionKey: item.sessionKey,
        taskId: item.taskId || null,
        blocked: item.status === "blocked",
        title: plainTitleOf(item) || who,
        note: String(item.note || ""),
        who: who,
        division: divisionName(index, laneOf(index, item.sessionKey, item.divisionId), who),
        since: item.since || 0,
      };
    });
    return {
      blocked: rows.filter(function (r) { return r.blocked; }).sort(function (a, b) { return b.since - a.since; }),
      onHold: rows.filter(function (r) { return !r.blocked; }).sort(function (a, b) { return b.since - a.since; }),
    };
  }

  /** What finished lately: the arc's completed tasks, newest first, once each (its latest entry), at most `limit`. */
  function doneOf(tree, entries, limit) {
    var index = indexTree(tree);
    var seen = new Set();
    var list = [];
    (entries || []).forEach(function (e) {
      if (list.length >= limit || e.runtime || e.status !== "completed" || e.scale === "step") return;
      var key = e.taskId || "entry:" + e.id;
      if (seen.has(key)) return;
      seen.add(key);
      var who = nameOf(index.sessions.get(e.sessionKey), e, index.names);
      list.push({
        key: key,
        sessionKey: e.sessionKey,
        taskId: e.taskId || null,
        title: plainTitleOf(e) || who,
        note: String(e.note || ""),
        who: who,
        division: divisionName(index, laneOf(index, e.sessionKey, (e.divisions || [])[0]), who),
        at: e.at,
      });
    });
    return list;
  }

  /** The journal, newest first: who wrote each entry and in which division. */
  function feedOf(tree, entries, limit) {
    var index = indexTree(tree);
    return (entries || []).slice(0, limit).map(function (e) {
      var who = nameOf(index.sessions.get(e.sessionKey), e, index.names);
      return {
        id: e.id,
        at: e.at,
        // The chat that wrote it: its note opens that chat, and its face is that chat's agent's.
        sessionKey: e.sessionKey,
        who: who,
        division: divisionName(index, laneOf(index, e.sessionKey, (e.divisions || [])[0]), who),
        status: e.status,
        urgency: e.urgency,
        runtime: e.runtime === true,
        note: e.note,
      };
    });
  }

  /** The chats that spoke last, newest first. */
  function latestChatsOf(tree, limit) {
    var index = indexTree(tree);
    var list = [];
    index.sessions.forEach(function (s) {
      var at = activeAt(s);
      if (!at) return;
      var name = nameOf(s, null, index.names);
      list.push({ key: s.key, name: name, division: divisionName(index, laneOf(index, s.key), name), role: s.role, at: at });
    });
    return list
      .sort(function (a, b) {
        return b.at - a.at;
      })
      .slice(0, limit);
  }

  window.ArcLiveModel = Object.freeze({
    divisionName: divisionName,
    TOP: TOP,
    TOP_NAME: TOP_NAME,
    topName: topName,
    nameOf: nameOf,
    shownName: shownName,
    divisionNamesOf: divisionNamesOf,
    indexTree: indexTree,
    laneOf: laneOf,
    lanesOf: lanesOf,
    needsOf: needsOf,
    runningOf: runningOf,
    feedOf: feedOf,
    plainTitleOf: plainTitleOf,
    plainHeadline: plainHeadline,
    titleOf: titleOf,
    holdsOf: holdsOf,
    doneOf: doneOf,
    latestChatsOf: latestChatsOf,
    activeAt: activeAt,
    STANDINGS: STANDINGS,
    waitingKeysOf: waitingKeysOf,
    isWaiting: isWaiting,
    standingOf: standingOf,
    runStartsOf: runStartsOf,
    isAtWork: isAtWork,
    orderChats: orderChats,
  });
})();
