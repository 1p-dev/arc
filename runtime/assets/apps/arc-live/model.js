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

  /** Text that can name a chat: trimmed, and empty when it is blank or a machine key (`agent:...`). */
  function shownName(text) {
    var name = typeof text === "string" ? text.trim() : "";
    return /^agent:/.test(name) ? "" : name;
  }

  /**
   * A chat's name, as the org pop-up's `nameOf` gives it (the parity test): its title, else a label that is not a key,
   * else its description, else the first line of its first message, else its agent's chat ("record-keeper chat"). A
   * chat the tree does not hold is named by its entry's `who`, which a session with no label writes as its key: never
   * shown, so that one is "Unnamed chat".
   */
  function nameOf(session, entry) {
    if (session) {
      var fields = [session.title, session.label, session.description, session.firstLine];
      for (var i = 0; i < fields.length; i++) {
        var name = shownName(fields[i]);
        if (name) return name;
      }
      var agent = shownName(session.agentId);
      if (agent) return agent + " chat";
    }
    return shownName(entry && entry.who) || "Unnamed chat";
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
    return { sessions: sessions, divisions: divisions };
  }

  /** A session's lane: its division when the tree has it, else the one its entry names, else the management chat's. */
  function laneOf(index, sessionKey, fallbackDivision) {
    var session = index.sessions.get(sessionKey);
    var id = (session && session.divisionId) || fallbackDivision || null;
    return id && index.divisions.has(id) ? id : TOP;
  }

  function divisionName(index, laneId) {
    var d = index.divisions.get(laneId);
    return d ? d.name : TOP_NAME;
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
    var lanes = [{ id: TOP, name: TOP_NAME, depth: 0, gap: false }];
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
      index.sessions.forEach(function (s) {
        if (laneOf(index, s.key) === lane.id && isRunning(s)) running.push(nameOf(s));
      });
      return Object.assign(lane, { running: running, waits: waits.get(lane.id) || 0 });
    });
  }

  function isRunning(session) {
    return session.state === "running" && !session.halted;
  }

  /**
   * The questions agents asked the operator, oldest first, one card each. `arc.needs` owns what counts as a question
   * (the operator inbox, never a journal wait), so nothing here decides that: it names who asked and in which division.
   */
  function needsOf(tree, needItems) {
    var index = indexTree(tree);
    return (needItems || [])
      .map(function (item) {
        var lane = laneOf(index, item.sessionKey, item.divisionId);
        return {
          id: item.id,
          note: item.question,
          context: item.context || "",
          options: (Array.isArray(item.options) ? item.options : []).filter(function (option) {
            return typeof option === "string" && option !== "";
          }),
          who: nameOf(index.sessions.get(item.sessionKey), { who: item.label }),
          division: divisionName(index, lane),
          since: item.since,
          urgent: item.urgency === "critical",
        };
      })
      .sort(function (a, b) {
        return a.since - b.since;
      });
  }

  /** The chats running now, the one that wrote last first, each with its latest line and when its run started. */
  function runningOf(tree, entries) {
    var index = indexTree(tree);
    var started = new Map();
    (entries || []).forEach(function (e) {
      if (e.runtime && e.status === "active" && !started.has(e.sessionKey)) started.set(e.sessionKey, e.at);
    });
    var list = [];
    index.sessions.forEach(function (s) {
      if (!isRunning(s)) return;
      list.push({
        key: s.key,
        name: nameOf(s),
        role: s.role,
        division: divisionName(index, laneOf(index, s.key)),
        line: s.statusLine || (s.latestEntry && s.latestEntry.note) || "",
        status: s.latestEntry ? s.latestEntry.status : "active",
        since: started.has(s.key) ? started.get(s.key) : null,
        active: Date.parse(s.lastActiveAt || "") || 0,
      });
    });
    return list.sort(function (a, b) {
      return b.active - a.active;
    });
  }

  /** The journal, newest first: who wrote each entry and in which division. */
  function feedOf(tree, entries, limit) {
    var index = indexTree(tree);
    return (entries || []).slice(0, limit).map(function (e) {
      return {
        id: e.id,
        at: e.at,
        who: nameOf(index.sessions.get(e.sessionKey), e),
        division: divisionName(index, laneOf(index, e.sessionKey, (e.divisions || [])[0])),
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
      // As the organisation pop-up's `activeAt`: when it last spoke, or wrote its latest journal entry, whichever is later.
      var at = Math.max(Date.parse(s.lastActiveAt || "") || 0, (s.latestEntry && s.latestEntry.at) || 0);
      if (!at) return;
      list.push({ key: s.key, name: nameOf(s), division: divisionName(index, laneOf(index, s.key)), role: s.role, at: at });
    });
    return list
      .sort(function (a, b) {
        return b.at - a.at;
      })
      .slice(0, limit);
  }

  window.ArcLiveModel = Object.freeze({
    TOP: TOP,
    nameOf: nameOf,
    indexTree: indexTree,
    laneOf: laneOf,
    lanesOf: lanesOf,
    needsOf: needsOf,
    runningOf: runningOf,
    feedOf: feedOf,
    latestChatsOf: latestChatsOf,
  });
})();
