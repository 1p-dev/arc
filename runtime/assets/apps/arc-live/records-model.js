/*
 * What the live arc's Tasks and Decisions show, decided from what was read: the arc's filed records (one answer of
 * `arc.records.list` for each kind, `records-read.js`) and its journal (`read.entries`, newest first). Pure: no DOM and
 * no clock of its own, so the UI's tests run it as it is. The pages are `tasks.js` and `decisions.js`.
 *
 * Nothing it hands a page to show is an id (Frank's standing rule): a record goes by its title, a division by its name,
 * a chat by `ArcLiveModel.nameOf`, and a record named in someone's words by its title in quotes.
 */
(function () {
  "use strict";

  var model = window.ArcLiveModel;

  // A record's id as the method answers it (`arc-live/records/parse.ts`): a task's `T-<hex>` or date-prefixed whole
  // name (`T-1201-<slug>`), a decision's `D-<hex>`, or a decision named in prose (`D-1125-arc-skills-plan-approved.md`,
  // A-1125-60). Anchored, each part one bounded class: linear on any line.
  var RECORD_ID = /^(?:[TD]-[0-9a-f]{6,64}|D-[0-9A-Za-z][0-9A-Za-z._-]{0,249}|T-(?:\d{4}-[0-9A-Za-z][0-9A-Za-z._-]{0,244}|\d{6}-[0-9A-Za-z][0-9A-Za-z._-]{0,242}|\d{8}-[0-9A-Za-z][0-9A-Za-z._-]{0,240}))$/;
  // Ids the runtime's `arc.records.list` `ids` parameter accepts (`RECORD_ID_PARAM` in `records/handler.ts`, no dots):
  // client lookups drop any id outside this shape so one dotted task id cannot fail the whole batch.
  var RECORD_ID_QUERY = /^[TD]-[0-9A-Za-z][0-9A-Za-z_-]{0,250}$/;
  function isQueryableRecordId(id) {
    return typeof id === "string" && RECORD_ID.test(id) && RECORD_ID_QUERY.test(id);
  }
  /** A hex id, from the start of a token, ending where the token does or at a `-` or `_` before its slug. */
  var HEX_ID = /^[TD]-[0-9a-f]{6,64}(?![0-9A-Za-z])/;
  /** An id as someone writes it in words: one bounded run of name characters after the letter, each start tried once. */
  var RECORD_IDS = /\b([TD])-[0-9A-Za-z][0-9A-Za-z_-]{0,250}/g;
  /** A division's id in someone's words: a readable start and twelve hex digits (`ops-abcdef012345`). */
  var DIVISION_IDS = /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)*?-[0-9a-f]{12}\b/g;
  /** The most ids a record's `replaces` or `replacedBy` holds: the method's own cap. */
  var LINKED_MAX = 10;
  var LETTER = { task: "T", decision: "D" };
  var NOUN = { task: "tasks", decision: "decisions" };
  var UNTITLED = { task: "Untitled task", decision: "Untitled decision" };

  function str(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  /** A record's day (`YYYY-MM-DD`) when it is one on the calendar, else "". */
  function dayOf(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(value));
    if (!m) return "";
    var d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? m[0] : "";
  }

  /** The record ids a list holds, each once, at most ten. Anything that is not a list of ids is no ids. */
  function idsOf(value) {
    var out = [];
    (Array.isArray(value) ? value : []).forEach(function (id) {
      if (typeof id === "string" && RECORD_ID.test(id) && out.indexOf(id) < 0 && out.length < LINKED_MAX) out.push(id);
    });
    return out;
  }

  /** One filed record as the pages use it, every field text, or null when it is not a record of `kind`. */
  /**
   * Where a record is filed, as the method says it once it reads several record repos (Frank, 26 Nov 2026 01:33: the
   * company's decisions beside the arc's, in tabs): `{ repo: "example-org/company-records", name: "Company" }`, the name from the
   * arc's own list of record repos, else the repo's own name. Null from a gateway that reads one repo and says nothing.
   */
  function sourceOf(source) {
    var repo = source && typeof source === "object" ? str(source.repo) : "";
    if (!repo) return null;
    var name = model.shownName(str(source.name)) || repo.split("/").pop();
    return { repo: repo, name: name };
  }

  function recordOf(item, kind) {
    var id = item && str(item.id);
    if (!id || !RECORD_ID.test(id) || id.charAt(0) !== LETTER[kind]) return null;
    if (item.kind && item.kind !== kind) return null;
    var title = str(item.title);
    var partOf = str(item.partOf);
    return {
      id: id,
      kind: kind,
      // A record with no title line is titled by its id by the method: it has no title, then.
      title: title === id ? "" : title,
      // A short phrase ("in progress", "Done"): compared case-folded.
      status: str(item.status).toLowerCase(),
      owner: str(item.owner),
      division: str(item.division),
      date: dayOf(item.date),
      summary: str(item.summary),
      partOf: RECORD_ID.test(partOf) ? partOf : "",
      waitsOn: str(item.waitsOn),
      blockedBy: str(item.blockedBy),
      replaces: idsOf(item.replaces),
      replacedBy: idsOf(item.replacedBy),
      source: sourceOf(item.source),
      // A decision still to be decided, as the feed says: the rule lives in the runtime (`records/open-decisions.ts`).
      open: kind === "decision" && item.open === true,
      // Where a task's filed status puts it, as the feed says (`records/task-sections.ts`, A-1126-23); open without one.
      section: kind === "task" ? (FILED_SECTIONS.indexOf(item.section) >= 0 ? item.section : "open") : "",
    };
  }

  /**
   * What one answer to `arc.records.list` says: `{ phase: "ok", items, truncated }`, a refusal by its code (`refused`:
   * no_record_repo, protected_path, unknown_session, search_incomplete), or an error answer (`unavailable`, with the
   * error's code: a gateway that does not know the method yet answers one).
   */
  function answerOf(res, kind) {
    if (!res || res.ok !== true) return { phase: "unavailable", code: res && res.error && typeof res.error.code === "string" ? res.error.code : "" };
    var payload = res.payload || {};
    if (payload.ok === false) return { phase: "refused", code: typeof payload.code === "string" ? payload.code : "" };
    if (!Array.isArray(payload.items)) return { phase: "unavailable", code: "" };
    var seen = new Set();
    var items = [];
    payload.items.forEach(function (item) {
      var record = recordOf(item, kind);
      // Once each answer: an id repeats only across record repos (a whole-name id such as D-1126-x in both), so a record
      // is its repo and its id.
      var once = (record && record.source ? record.source.repo : "") + "\u0000" + (record ? record.id : "");
      if (!record || seen.has(once)) return;
      seen.add(once);
      items.push(record);
    });
    // The method says `truncated` for more than it answers, and for a record file it left out (its size, a second name).
    var truncated = payload.truncated === true;
    // `total` is how many matched, all pages together (#327). An answer that holds them all and is still truncated had
    // files left out by the walk; one that holds fewer has more pages, which the page's "more" reads, so that is no
    // gap. A gateway that answers no total says only `truncated`, read as before.
    var answered = payload.items.length;
    var total = typeof payload.total === "number" && payload.total >= 0 ? payload.total : null;
    var leftOut = truncated && (total === null || answered >= total);
    // How many each record repo holds, and the repos that could not be read (`not_found`, `protected_path`,
    // `search_incomplete`), when the method reads several.
    var totals = {};
    if (payload.totals && typeof payload.totals === "object") {
      Object.keys(payload.totals).forEach(function (repo) {
        if (typeof payload.totals[repo] === "number" && payload.totals[repo] >= 0) totals[repo] = payload.totals[repo];
      });
    }
    var missing = (Array.isArray(payload.missing) ? payload.missing : [])
      .map(function (m) {
        var source = sourceOf(m);
        return source ? { repo: source.repo, name: source.name, code: str(m && m.code) } : null;
      })
      .filter(Boolean);
    // How many tasks each section holds and how many records each division holds, by the feed's own count (A-1126-23).
    var sections = null;
    if (payload.sections && typeof payload.sections === "object") {
      sections = {};
      FILED_SECTIONS.forEach(function (id) {
        sections[id] = typeof payload.sections[id] === "number" && payload.sections[id] >= 0 ? payload.sections[id] : 0;
      });
    }
    var divisions = {};
    if (payload.divisions && typeof payload.divisions === "object") {
      Object.keys(payload.divisions).forEach(function (id) {
        if (typeof payload.divisions[id] === "number" && payload.divisions[id] >= 0) divisions[id] = payload.divisions[id];
      });
    }
    return { phase: "ok", items: items, truncated: truncated, leftOut: leftOut, total: total, totals: totals, missing: missing, sections: sections, divisions: divisions };
  }

  /** Why the filed records are not shown, by the method's refusal code; `{n}` is "tasks" or "decisions". */
  var REFUSED = {
    no_record_repo: "This project has no record repo connected, so its filed {n} are not shown.",
    search_incomplete: "Arc could not find the record repo in this project's workspaces, so its filed {n} are not shown.",
    protected_path: "The record repo is in a protected folder, so its filed {n} are not shown.",
    unknown_session: "This chat is not known here, so its arc's filed {n} are not shown.",
  };

  /** The line over a page whose filed records the gateway cannot give yet (#191 not live): the journal's, for now. */
  var FEED_LATER = "From the journal for now: full records once the records feed is live.";

  /** Error codes that mean the gateway/host does not expose the records feed (not a transient failure to retry). */
  var NO_FEED = { INVALID_REQUEST: 1, invalid_request: 1, not_allowed: 1 };

  /** Whether a read failure can be retried by the person (a timeout, disconnect or gateway error, not an older gateway lacking the method). */
  function canRetry(state) {
    return !!state && state.phase === "unavailable" && !NO_FEED[state.code];
  }

  /** The one calm line over a page's records: reading, why they are not shown, or that some are not. "" for none. */
  function noteOf(state, kind) {
    var words = "";
    if (state.phase === "reading") words = state.slow ? "Still reading the {n}. This can take a minute or two." : "Reading the filed {n}…";
    // Only for files the walk left out (its caps, a file it could not read): a page that holds the first of many says
    // how many more in its own "more", and this line above Settled read as an error (the Arc lead, 25 Nov 2026).
    else if (state.phase === "ok") words = state.leftOut ? "Some filed {n} are not shown here." : "";
    else if (state.phase === "refused") words = REFUSED[state.code] || "The filed {n} could not be read.";
    // Only unknown-method / not-allowed codes mean the gateway lacks the feed; timeouts and disconnects are retryable.
    else if (state.phase === "unavailable") words = NO_FEED[state.code] ? FEED_LATER : "The {n} couldn't be read just now.";
    return words.replace("{n}", NOUN[kind]);
  }

  /** A division's name: the tree's for an id it knows, else its id's readable start ("Arc ui" for `arc-ui-0f86…`). */
  function divisionName(names, id) {
    var key = str(id);
    if (!key) return "";
    var known = model.shownName(names ? names.get(key) : "");
    if (known) return known;
    var m = /^([a-z][a-z0-9-]*?)-[0-9a-f]{8,}$/i.exec(key);
    var start = (m ? m[1] : model.shownName(key)).replace(/-/g, " ");
    return start ? start.charAt(0).toUpperCase() + start.slice(1) : "";
  }

  /**
   * Someone's words with the ids in them made readable: a record by its title in quotes ("another task" when this page
   * does not list it), a division by its name. `titles` is the listed records' titles by id.
   */
  function readable(text, titles, names) {
    return String(text || "")
      .replace(RECORD_IDS, function (token, letter) {
        // A trailing `-` or `_` is the sentence's. A listed record by its whole id (a prose-named decision), else by
        // the hex id it starts with; an unlisted hex id is "another task"; any other word starting `D-` is a word.
        var id = token.replace(/[-_]+$/, "");
        var rest = token.slice(id.length);
        var whole = titles ? titles.get(id) : "";
        if (whole) return "“" + whole + "”" + rest;
        var hex = HEX_ID.exec(id);
        if (!hex) return token;
        var title = titles ? titles.get(hex[0]) : "";
        return (title ? "“" + title + "”" : letter === "T" ? "another task" : "another decision") + token.slice(hex[0].length);
      })
      .replace(DIVISION_IDS, function (id) {
        return divisionName(names, id) || id;
      });
  }

  /**
   * A filed record's identity: its repo and its id. An id repeats only across record repos (a whole-name id such as
   * D-1126-x filed in two), so a row keyed or titled by its id alone took the other repo's.
   */
  function recordKey(record) {
    return (record.source ? record.source.repo + ":" : "") + record.id;
  }

  /**
   * Each record's title, by `recordKey`: its own made readable, else its summary's first sentence, else "Untitled
   * task". A title that still carries an id after that is no title (`model.shownName`). Records named in a title go by
   * their own.
   */
  function recordTitlesOf(records, names, kind) {
    var plain = new Map();
    records.forEach(function (r) {
      plain.set(r.id, model.shownName(r.title));
    });
    var titles = new Map();
    records.forEach(function (r) {
      var own = model.shownName(readable(r.title, plain, names));
      var said = r.summary ? model.shownName(model.titleOf({ note: readable(r.summary, plain, names) })) : "";
      titles.set(recordKey(r), own || said || UNTITLED[kind]);
    });
    return titles;
  }

  /**
   * Each record's title by its id alone, for an id a text names (which says no repo): of two records with one id, the
   * later read stands for it. `own` is `recordTitlesOf`'s, when the caller has it.
   */
  function titlesOf(records, names, kind, own) {
    var byRecord = own || recordTitlesOf(records, names, kind);
    var titles = new Map();
    records.forEach(function (r) {
      titles.set(r.id, byRecord.get(recordKey(r)));
    });
    return titles;
  }

  /** A record's owner, readable, and the chat of that name when the tree has one (for its face and its chat). */
  function ownerOf(text, index, titles) {
    var name = model.shownName(readable(text, titles, index.names));
    if (!name) return null;
    var wanted = name.toLowerCase();
    var chat = null;
    index.sessions.forEach(function (s) {
      if (chat) return;
      var names = [s.agentId, s.label, model.nameOf(s, null, index.names)];
      if (names.some(function (n) {
        return typeof n === "string" && n.trim().toLowerCase() === wanted;
      })) chat = s;
    });
    return { name: name, sessionKey: chat ? chat.key : null, agentId: chat ? str(chat.agentId) : "" };
  }

  /**
   * The division a chat's journal entry sits in, by name: its own, else the one the entry names. Nothing for a chat in
   * no division, nor when `name`, the chat's own, already says it (`ArcLiveModel.divisionName`, as Now's rows name it).
   */
  function laneName(index, entry, name) {
    return model.divisionName(index, model.laneOf(index, entry.sessionKey, (entry.divisions || [])[0]), name);
  }

  /**
   * Where a row is filed for the Division filter: its division's name, or the lanes' name for the management chat's
   * lane, which the filter offers as the other pages' filters do. A row's own line leaves that one out (`laneName`).
   */
  function placeOf(index, entry) {
    var lane = model.laneOf(index, entry.sessionKey, (entry.divisions || [])[0]);
    var d = index.divisions.get(lane);
    return d ? d.name : model.topName(index);
  }

  /** Whether a journal task id names this record: the id itself, or the id with a part after it (`T-1a2b3c-review`). */
  function namesRecord(taskId, id) {
    return taskId === id || (taskId.indexOf(id) === 0 && /^[^0-9a-f]/i.test(taskId.charAt(id.length)));
  }

  /** Whether these words name the record, as a whole id. A whole-name id ends at a character no name holds. */
  function mentions(text, id) {
    var words = String(text || "");
    var after = HEX_ID.test(id) && HEX_ID.exec(id)[0] === id ? /[0-9a-f]/i : /[0-9A-Za-z_-]/;
    for (var at = words.indexOf(id); at >= 0; at = words.indexOf(id, at + 1)) {
      if (!/[0-9a-z]/i.test(words.charAt(at - 1) || " ") && !after.test(words.charAt(at + id.length) || " ")) return true;
    }
    return false;
  }

  /** Each task the journal names, by task id: its latest entry. The runtime's own rows are no task's word. */
  function journalTasks(entries) {
    var tasks = new Map();
    (entries || []).forEach(function (e) {
      if (!e || e.runtime || typeof e.taskId !== "string" || !e.taskId) return;
      var had = tasks.get(e.taskId);
      if (!had || e.at > had.at) tasks.set(e.taskId, e);
    });
    return tasks;
  }

  /* Tasks */

  var SECTIONS = ["running", "waiting", "blocked", "open", "done"];
  /** Where a journal status puts a task: a failure wants a hand, as a block does; a stop is an end, as a finish is. */
  var LIVE_SECTION = { active: "running", waiting: "waiting", blocked: "blocked", failed: "blocked", completed: "done", stopped: "done" };
  /** A task left at work by a chat that has ended, in words. */
  var ENDED_WORDS = "its chat ended";
  /** A journal status in words, as Now's lists say it. */
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };
  /** The sections a filed status can put a task in, as the feed stamps them: it never says running. */
  var FILED_SECTIONS = ["open", "waiting", "blocked", "done"];
  /**
   * A section's tone, as the dots on Now wear them. Open, a task filed and nobody at work on it, is amber, filled; a
   * task that waits keeps amber as a hollow ring, as the timeline marks still waiting (Frank, 26 Nov 2026 11:24: "Active
   * = open but idle", amber, and the clash with Waiting settled by the ring). Blue is at work, green done.
   */
  var TONE = { running: "running", waiting: "wait", blocked: "bad", open: "warn", done: "done" };

  /** A status phrase's first word ("merged" of "merged, day 2"). */
  function firstWord(status) {
    return (/^[a-z]+/.exec(status) || [""])[0];
  }

  /**
   * The record ids the journal's task ids could name (`namesRecord`), for the feed's `ids`: each id itself when it is a
   * record's, and its hex id when more follows it. At most `max`, the newest first as given.
   */
  function recordIdsNamedBy(taskIds, max) {
    var out = [];
    var seen = new Set();
    (taskIds || []).forEach(function (taskId) {
      if (typeof taskId !== "string") return;
      var hex = /^[TD]-[0-9a-f]{6,64}/.exec(taskId);
      [taskId, hex && hex[0].length < taskId.length && /^[^0-9a-f]/i.test(taskId.charAt(hex[0].length)) ? hex[0] : ""].forEach(function (id) {
        if (!id || seen.has(id) || out.length >= max || !isQueryableRecordId(id)) return;
        seen.add(id);
        out.push(id);
      });
    });
    return out;
  }

  /**
   * Whether the chat that wrote a task's latest entry has ended: halted, killed, or gone from the tree. A chat between
   * turns ("done") has not: a worker waiting on a long check is still at work. A tree read cut short (`partial`) may
   * leave a live chat out, so a missing chat counts as ended only in a whole one.
   */
  function holderEnded(index, latest, partial) {
    var session = index.sessions.get(latest.sessionKey);
    if (!session) return !partial;
    return !!session.halted || session.state === "killed";
  }

  function taskRow(index, titles, record, latest, taskIds, partial) {
    var liveStatus = latest ? str(latest.currentStatus) || str(latest.status) : "";
    var section = LIVE_SECTION[liveStatus] || (record ? record.section || "open" : "open");
    // A task is running only while the chat at work on it is alive: one whose chat ended is open, nobody at it.
    var ended = section === "running" && holderEnded(index, latest, partial);
    if (ended) section = "open";
    var holder = latest ? { name: model.nameOf(index.sessions.get(latest.sessionKey), latest, index.names), sessionKey: latest.sessionKey, agentId: "" } : null;
    var owner = record && record.owner ? ownerOf(record.owner, index, titles) : null;
    var title = record
      ? titles.get(record.id)
      : model.shownName(readable(model.titleOf(latest), titles, index.names)) || model.shownName(taskIds[0]) || UNTITLED.task;
    return {
      key: record ? "rec:" + record.id : "jnl:" + taskIds[0],
      id: record ? record.id : "",
      // Every task id its history is read by: its record's, and each the journal gave it.
      taskIds: (record ? [record.id] : []).concat(
        taskIds.filter(function (id) {
          return !record || id !== record.id;
        }),
      ),
      title: title,
      section: section,
      status: ended ? ENDED_WORDS : liveStatus ? STATUS_WORDS[liveStatus] || liveStatus : (record && record.status) || "open",
      filed: record ? record.status : "",
      tone: TONE[section],
      chat: (holder && holder.sessionKey) || (owner && owner.sessionKey) || null,
      holder: holder,
      owner: owner,
      division: record ? divisionName(index.names, record.division) : laneName(index, latest, (holder || owner || {}).name),
      place: record ? divisionName(index.names, record.division) : placeOf(index, latest),
      // The division by its id, for a count by division (the Organization page's): its record's, else its chat's lane.
      divisionId: record ? record.division : model.laneOf(index, latest.sessionKey, (latest.divisions || [])[0]),
      movedAt: latest ? latest.at : null,
      date: record ? record.date : "",
      summary: record ? readable(record.summary, titles, index.names) : "",
      said: latest ? readable(latest.note, titles, index.names) : "",
      partOf: record ? record.partOf : "",
      waitsOn: record ? readable(record.waitsOn, titles, index.names) : "",
      blockedBy: record ? readable(record.blockedBy, titles, index.names) : "",
      // A journal task's own name, when it is a name and not a machine key.
      taskName: record ? "" : model.shownName(taskIds[0]),
      fromJournal: !record,
    };
  }

  /**
   * Every task: each filed one with the latest journal entry that names it (its live state and who holds it now), then
   * each task the journal names that no record claims, "from the journal".
   */
  function taskRows(tree, entries, records) {
    var index = model.indexTree(tree);
    var partial = !!(tree && tree.truncated);
    var filed = records || [];
    var titles = titlesOf(filed, index.names, "task");
    var live = journalTasks(entries);
    var claimed = new Set();
    var rows = filed.map(function (record) {
      var ids = [];
      var latest = null;
      live.forEach(function (e, taskId) {
        if (!namesRecord(taskId, record.id)) return;
        ids.push(taskId);
        claimed.add(taskId);
        if (!latest || e.at > latest.at) latest = e;
      });
      return taskRow(index, titles, record, latest, ids, partial);
    });
    live.forEach(function (e, taskId) {
      if (!claimed.has(taskId)) rows.push(taskRow(index, titles, null, e, [taskId], partial));
    });
    return rows;
  }

  /** In a section: the one that moved last first, then the one raised last, then by title. */
  function byMoved(a, b) {
    var moved = (b.movedAt || 0) - (a.movedAt || 0);
    if (moved) return moved;
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return a.title.localeCompare(b.title);
  }

  /* Decisions */

  /** A decision's status that says another took its place. */
  var REPLACED_DECISION = { superseded: true, replaced: true, withdrawn: true, revoked: true, retired: true, reversed: true, overturned: true };

  /** The chat that holds a record, from the journal: the latest entry whose task is the record, or that names it. */
  function chatNaming(entries, id) {
    var found = (entries || []).find(function (e) {
      return e && !e.runtime && ((typeof e.taskId === "string" && namesRecord(e.taskId, id)) || mentions(e.note, id) || mentions(e.headline, id));
    });
    return found ? found.sessionKey : null;
  }

  /**
   * A journal note that records a decision, until the records feed is live (the journal has no field for one): it
   * begins "Decided", "Decision", "Ruling" or "Ruled", or it quotes Frank by the time ("Frank 14:21:", "Frank 14:21
   * (direct):") and says decided, decision, ruling, ruled, approved or agreed. Any kind of entry: a lead's status line
   * carries rulings too.
   */
  var DECISION_NOTE = /^\s*(decision|decided|ruling|ruled)\b/i;
  var FRANK_QUOTE = /^\s*frank\s+\d{1,2}:\d{2}\b[^:]{0,40}:/i;
  var DECISION_WORDS = /\b(decid(e|ed|es|ing)|decision|rul(e|ed|es|ing)|approv(e|ed|es)|agreed)\b/i;

  /** A decision's title without its leading "Decided:", "Decision:", "Ruling:" or "Ruled:": the row's chip says so. */
  function plainTitle(title) {
    var rest = str(title).replace(/^\s*(decided|decision|ruling|ruled)\s*:\s*/i, "");
    return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : str(title);
  }

  function isDecisionNote(note) {
    var text = str(note);
    return DECISION_NOTE.test(text) || (FRANK_QUOTE.test(text) && DECISION_WORDS.test(text));
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  /** The calendar day of a moment, `YYYY-MM-DD`, in the viewer's own time, as a record's day is written. */
  function dayOfMoment(ms) {
    var d = new Date(ms);
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  /**
   * The decisions the journal records, settled, "from the journal": each event whose note says it is one, unless it
   * names a filed decision, which is that decision already here. Read only while the records feed is not live.
   */
  function journalDecisions(index, entries, filed, titles) {
    var rows = [];
    // One decision says one thing: the same words written twice (a status line, then an event, or the same ruling
    // relayed by several chats) are one row, and so is a title a filed decision already has.
    var seen = new Set();
    // Words as said: case, spacing and a closing full stop do not make two decisions ("The wordmark is the logo.").
    var said = function (text) {
      return str(text).replace(/\s+/g, " ").trim().replace(/[.!?\u2026]+$/, "").toLowerCase();
    };
    filed.forEach(function (record) {
      seen.add(said(plainTitle(titles.get(record.id) || "")));
    });
    (entries || []).forEach(function (e) {
      if (!e || e.runtime || !isDecisionNote(e.note)) return;
      var title = plainTitle(readable(model.titleOf(e), titles, index.names));
      var note = said(e.note);
      if (seen.has(note) || seen.has(said(title))) return;
      seen.add(note);
      seen.add(said(title));
      var known = filed.some(function (record) {
        return mentions(e.note, record.id) || mentions(e.headline, record.id) || (typeof e.taskId === "string" && namesRecord(e.taskId, record.id));
      });
      if (known) return;
      var session = index.sessions.get(e.sessionKey);
      var agent = /^agent:([^:]+):/.exec(str(e.sessionKey));
      rows.push({
        key: "jd:" + e.id,
        id: "jd:" + e.id,
        title: title,
        status: "decided",
        group: "settled",
        tone: "done",
        replaced: false,
        chat: e.sessionKey || null,
        owner: { name: model.nameOf(session, e, index.names), sessionKey: e.sessionKey || null, agentId: str(session && session.agentId) || (agent ? agent[1] : "") },
        division: laneName(index, e, model.nameOf(session, e, index.names)),
        date: dayOfMoment(e.at),
        // The moment it was written: the page says it as it says every moment, with the exact stamp on hover.
        at: typeof e.at === "number" && e.at > 0 ? e.at : 0,
        summary: readable(str(e.note), titles, index.names),
        replaces: [],
        replacedBy: [],
        fromJournal: true,
      });
    });
    return rows;
  }

  /**
   * Each filed decision: settled or not decided yet, replaced or not, who decided, and the chat that holds it; then
   * the decisions the journal records that no filed one is (`journalDecisions`).
   */
  function decisionRows(tree, entries, records, feedLive) {
    var index = model.indexTree(tree);
    var filed = records || [];
    var own = recordTitlesOf(filed, index.names, "decision");
    var titles = titlesOf(filed, index.names, "decision", own);
    return filed.map(function (record) {
      var status = record.status || "decided";
      var first = firstWord(status);
      // Open or settled as the feed stamps it: the page keeps no copy of that rule (A-1126-12).
      var open = record.open === true;
      var replaced = !open && (!!(REPLACED_DECISION[status] || REPLACED_DECISION[first]) || record.replacedBy.length > 0);
      var owner = record.owner ? ownerOf(record.owner, index, titles) : null;
      return {
        key: "rec:" + recordKey(record),
        id: record.id,
        title: own.get(recordKey(record)),
        status: status,
        group: open ? "open" : "settled",
        tone: open ? "warn" : replaced ? "off" : "done",
        replaced: replaced,
        chat: chatNaming(entries, record.id) || (owner && owner.sessionKey) || null,
        owner: owner,
        division: divisionName(index.names, record.division),
        date: record.date,
        // The time of day its "Decided by" line gives, in minutes, for the order within its day; -1 with none.
        minute: minuteOf(record.owner),
        summary: readable(record.summary, titles, index.names),
        replaces: record.replaces,
        replacedBy: record.replacedBy,
        // Where it is filed, for the page's tabs when it reads several record repos.
        source: record.source,
      };
    // With the records feed live, the files are the arc's decisions and the journal is its log (Frank, 25 Nov 2026
    // 15:31): a journal decision showed beside its filed one under other words ("Agents ask before using Frank's
    // browser" and "Agents ask Frank before using his own Brave browser"). The journal's stand in only while the feed is
    // refused or not there (A-1125-64).
    }).concat(feedLive ? [] : journalDecisions(index, entries, filed, titles));
  }

  /**
   * The first time of day a "Decided by" line gives ("Frank (15:16 and 15:31, through Mai)" is 15:16), in minutes
   * after midnight; -1 with none. A file has a date only, and most of the arc's own decisions say when in that line.
   * Read from the line's first 300 characters, by one anchored-by-digit pattern of fixed width: linear.
   */
  var TIME_OF_DAY = /(?:^|[^0-9:])([01]?[0-9]|2[0-3]):([0-5][0-9])(?![0-9])/;
  function minuteOf(owner) {
    var m = TIME_OF_DAY.exec(str(owner).slice(0, 300));
    return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
  }

  /**
   * Newest first; one with no date after every dated one. On one day a filed decision leads the journal's (the Arc
   * lead, 25 Nov 2026), the filed ones by the time their "Decided by" line gives, newest first, those with none after
   * them. Then by title.
   */
  function newestFirst(a, b) {
    if (a.date !== b.date) return !a.date ? 1 : !b.date ? -1 : a.date < b.date ? 1 : -1;
    if (!a.fromJournal !== !b.fromJournal) return a.fromJournal ? 1 : -1;
    if (!a.fromJournal) {
      var am = typeof a.minute === "number" ? a.minute : -1;
      var bm = typeof b.minute === "number" ? b.minute : -1;
      if (am !== bm) return bm - am;
    }
    return a.title.localeCompare(b.title);
  }

  /** The record ids a record's own lines name (part of, waits on, blocked by, replaces), so a page can read their titles. */
  function idsRecordsName(items) {
    var out = [];
    (items || []).forEach(function (r) {
      [r.partOf, r.waitsOn, r.blockedBy].concat(r.replaces || [], r.replacedBy || []).forEach(function (text) {
        String(text || "").replace(RECORD_IDS, function (token) {
          var id = token.replace(/[-_]+$/, "");
          var hex = HEX_ID.exec(id);
          var named = hex ? hex[0] : id;
          if (isQueryableRecordId(named) && out.indexOf(named) < 0) out.push(named);
          return token;
        });
      });
    });
    return out;
  }

  /** The task ids the journal names, its newest first. */
  function journalTaskIds(entries) {
    return Array.from(journalTasks(entries).values())
      .sort(function (a, b) {
        return b.at - a.at;
      })
      .map(function (e) {
        return e.taskId;
      });
  }

  window.ArcLiveRecordsModel = Object.freeze({
    isQueryableRecordId: isQueryableRecordId,
    recordIdsNamedBy: recordIdsNamedBy,
    idsRecordsName: idsRecordsName,
    journalTaskIds: journalTaskIds,
    SECTIONS: SECTIONS,
    STATUS_WORDS: STATUS_WORDS,
    recordOf: recordOf,
    answerOf: answerOf,
    canRetry: canRetry,
    noteOf: noteOf,
    FEED_LATER: FEED_LATER,
    isDecisionNote: isDecisionNote,
    divisionName: divisionName,
    readable: readable,
    taskRows: taskRows,
    byMoved: byMoved,
    decisionRows: decisionRows,
    newestFirst: newestFirst,
  });
})();
