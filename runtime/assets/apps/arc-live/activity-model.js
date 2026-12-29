/*
 * What the live arc's Activity tab shows (`activity.js` reads and draws it, `activity-rows.js` makes each row):
 *
 * - Default feed mode (T-1215): one plain line per task in the selected project, updated in place, grouped by day,
 *   using a fixed verb set (started, is waiting on, is blocked on, finished, stopped, failed, reached milestone,
 *   decided, answered, dismissed). Never filters on `arc` or `sessionKey`: `journal.query` runs with `scope: "all"`
 *   and the runtime's project fence pins it to the current project. Filed task titles lead where a record exists,
 *   with the journal headline as expandable grey detail. Missing `role` is read as worker; milestones and goals count
 *   from leads only; workers' status changes show while same-status re-writes update detail quietly without moving
 *   the line. Pending asks from `arc.needs` show as "is waiting on" (with "Waiting on you" detail), filed settled
 *   decisions decided by the operator show as "You decided", and a pure seam accepts settled inbox rows ("You
 *   answered" / "You dismissed") once the runtime's project-scoped inbox history lands.
 * - Full log mode ("Show everything" switch): every journal entry in the project (`history: true, runtime: true`),
 *   with filters for status, division, person, kind, notable and search text, plus filed decisions, for debugging.
 *
 * Pure: no DOM and no clock of its own (`now` is an argument), so the tests run it as it is.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;

  /** Entries per read in feed mode and full-log mode, and for a task's full history (the journal's most is 100). */
  var FEED_PAGE = 100;
  var PAGE = 50;
  var TASK_LIMIT = 100;
  /** Pages one read may go on to while a client-side filter has kept nothing yet. */
  var FILL_PAGES = 3;
  /** The journal's most for a search (`journal.query`'s `text`). */
  var TEXT_MAX = 200;
  /** The Division choice for the management chat's lane, which is no division: not a division id's shape. */
  var MANAGEMENT = ":management";
  /** How far back decisions go at least once the journal is read to its start. */
  var DECISION_DAYS = 7;
  var DAY_MS = 86400000;
  var MINUTE_MS = 60000;
  var QUESTION_TITLE_MAX = 90;

  var DOT = { active: "running", waiting: "warn", blocked: "bad", failed: "bad", completed: "done", stopped: "off" };
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };
  var FEED_VERBS = {
    active: "started",
    waiting: "is waiting on",
    blocked: "is blocked on",
    completed: "finished",
    stopped: "stopped",
    failed: "failed",
  };
  var WORKER_STATUSES = { active: true, completed: true, blocked: true, failed: true, stopped: true };
  var TERMINAL_STATUSES = { completed: true, stopped: true, failed: true };
  var CHANNEL_LABELS = {
    telegram: "Telegram",
    slack: "Slack",
    whatsapp: "WhatsApp",
    email: "email",
    sms: "SMS",
    push: "phone",
    "in-app": "Arc",
    "arc-app": "Live arc",
    web: "Arc",
    voice: "voice",
  };

  var STATUSES = [
    { status: null, name: "All" },
    { status: "active", name: "Working" },
    { status: "waiting", name: "Waiting" },
    { status: "blocked", name: "Blocked" },
    { status: "completed", name: "Done" },
    { status: "failed", name: "Failed" },
  ];
  var KINDS = [
    { value: "", name: "All kinds" },
    { value: "status", name: "Updates" },
    { value: "event", name: "Events" },
  ];

  function str(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function cleanLine(raw) {
    return String(raw || "")
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function dotOf(status) {
    return DOT[status] || "running";
  }

  function wordOf(status) {
    return STATUS_WORDS[status] || status || "";
  }

  function titleOf(e) {
    return model.titleOf(e) || wordOf(e && e.status);
  }

  function noFilters() {
    return { status: null, kind: "", division: "", who: "", notable: false, text: "" };
  }

  function filtered(f) {
    return f.status !== null || f.kind !== "" || f.division !== "" || f.who !== "" || f.notable || f.text !== "";
  }

  function searchText(raw) {
    return String(raw || "")
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
      .trim()
      .slice(0, TEXT_MAX)
      .trim();
  }

  /** Project-scoped feed read (`journal.query`, `scope: "all"`): never filters on `arc` or `sessionKey`. */
  function feedParams(cursor) {
    var params = { scope: "all", history: true, runtime: false, limit: FEED_PAGE };
    if (cursor) params.cursor = cursor;
    return params;
  }

  /** Project-scoped full log read ("Show everything" switch): every entry, runtime rows and history included. */
  function logParams(filters, cursor) {
    var f = filters || noFilters();
    var params = { scope: "all", history: true, runtime: true, limit: PAGE };
    if (f.status) params.status = f.status;
    if (f.kind) params.kind = f.kind;
    if (f.division && f.division !== MANAGEMENT) params.division = f.division;
    if (f.who) params.who = f.who;
    if (f.notable) params.minUrgency = "notable";
    if (f.text) params.text = f.text;
    if (cursor) params.cursor = cursor;
    return params;
  }

  /** Legacy alias kept for full-log reads. */
  function paramsOf(filters, _chat, cursor) {
    return logParams(filters, cursor);
  }

  /** A task's every entry in this project, for full-log row history. */
  function taskParams(_chat, taskId) {
    return { scope: "all", taskId: taskId, history: true, runtime: true, limit: TASK_LIMIT };
  }

  /** Client-side filter for the management chat's lane (no division id). */
  function keeperOf(tree, filters) {
    if (!filters || filters.division !== MANAGEMENT) {
      return function () {
        return true;
      };
    }
    var index = model.indexTree(tree);
    return function (e) {
      return model.laneOf(index, e.sessionKey, (e.divisions || [])[0]) === model.TOP;
    };
  }

  function sorted(list) {
    return list.slice().sort(function (a, b) {
      return b.at - a.at || b.id - a.id;
    });
  }

  function union(had, got) {
    var byId = new Map();
    had.concat(got).forEach(function (e) {
      byId.set(e.id, e);
    });
    return sorted(Array.from(byId.values()));
  }

  function dayKey(ms) {
    var d = new Date(ms);
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  }

  function dayName(ms, now) {
    var name = dom.day(ms, now);
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  function divisionLabel(name) {
    return model.shownName(name) || "Unnamed division";
  }

  function startOfDay(ms) {
    var d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  function recordDayTime(iso, minute) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) return NaN;
    if (typeof minute === "number" && minute >= 0 && minute < 1440) {
      return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Math.floor(minute / 60), minute % 60, 0, 0).getTime();
    }
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime();
  }

  function endOfRecordDay(iso) {
    return recordDayTime(iso, -1);
  }

  function hidesDecisions(filters) {
    return filters.status !== null || filters.kind !== "" || filters.who !== "" || filters.notable || filters.division === MANAGEMENT;
  }

  function decisionsFrom(entries, more, now) {
    var week = startOfDay(now - DECISION_DAYS * DAY_MS);
    if (!entries.length) return week;
    var oldest = startOfDay(entries[entries.length - 1].at);
    return more ? oldest : Math.min(oldest, week);
  }

  /** Human run duration ("48 min", "1 h 12", "2 d"), or "" under a minute. */
  function durationWords(ms) {
    if (typeof ms !== "number" || !isFinite(ms) || ms < MINUTE_MS) return "";
    var mins = Math.floor(ms / MINUTE_MS);
    if (mins < 60) return mins + " min";
    if (mins < 24 * 60) {
      var hours = Math.floor(mins / 60);
      var rem = mins % 60;
      return rem ? hours + " h " + rem : hours + " h";
    }
    return Math.floor(mins / 1440) + " d";
  }

  /** Plain human words for a journal entry's `waitsOn` object; never exposes a session key or raw id. */
  function waitsOnWords(waitsOn, index, taskTitles, now) {
    if (!waitsOn || typeof waitsOn !== "object") return "";
    var kind = str(waitsOn.kind);
    var ref = str(waitsOn.ref);
    if (kind === "question") return "Waiting on you";
    if (kind === "run") return "Waiting on a test run";
    if (kind === "lock") return "Waiting on a lock";
    if (kind === "report") return "Waiting on a report";
    if (kind === "session" || kind === "review") {
      var session = index && index.sessions ? index.sessions.get(ref) : null;
      var who = session
        ? model.nameOf(session, null, index.names)
        : model.nameOf(null, { who: ref, sessionKey: ref }, index ? index.names : null);
      if (kind === "review") {
        return who && who !== "Unnamed chat" ? "Waiting on review by " + who : "Waiting on a review";
      }
      return who && who !== "Unnamed chat" ? "Waiting on " + who : "Waiting on another chat";
    }
    if (kind === "task") {
      var titled = taskTitles && ref ? taskTitles.get(ref) : "";
      var plain = titled || model.shownName(ref);
      return plain ? "Waiting on " + plain : "Waiting on another task";
    }
    if (kind === "time") {
      var at = Date.parse(ref);
      if (isFinite(at)) {
        var day = dom.day(at, now);
        return day === "today" ? "Waiting until " + dom.clock(at) : "Waiting until " + day + " " + dom.clock(at);
      }
      return "Waiting on a timer";
    }
    return "";
  }

  /** Strip simple inline markdown and cut to one clean title line for an operator inbox question. */
  function questionTitle(raw) {
    var first = String(raw || "")
      .split(/\r?\n/)[0]
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~#]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!first) return "Question";
    var chars = Array.from(first);
    if (chars.length <= QUESTION_TITLE_MAX) return first;
    return chars.slice(0, QUESTION_TITLE_MAX - 1).join("").replace(/\s+\S*$/, "") + "…";
  }

  /** Plain name of whoever wrote a journal entry, resolved through the tree when known, else the entry's `who`. */
  function whoNameOf(index, entry) {
    var session = index && entry && entry.sessionKey ? index.sessions.get(entry.sessionKey) : null;
    return model.nameOf(session, entry, index ? index.names : null);
  }

  /** Record key matching `ArcLiveRecordsModel.recordKey`: `<repo>:<id>` or `<id>`. */
  function recordKeyOf(record) {
    return (record.source ? record.source.repo + ":" : "") + record.id;
  }

  /** Whether a journal `taskId` names a filed task record `id` (exact match or prefix before a separator). */
  function namesRecord(taskId, id) {
    return taskId === id || (taskId.indexOf(id) === 0 && /^[^0-9a-f]/i.test(taskId.charAt(id.length)));
  }

  /** Build a lookup from filed task records (parsed via `ArcLiveRecordsModel`). */
  function indexFiledTasks(records, index) {
    var list = Array.isArray(records) ? records : [];
    var recMod = window.ArcLiveRecordsModel;
    var byId = new Map();
    var titles = new Map();
    list.forEach(function (r) {
      if (!r || !r.id) return;
      byId.set(r.id, r);
      var rawTitle = recMod && recMod.readable ? recMod.readable(r.title, null, index ? index.names : null) : r.title;
      var shown = model.shownName(rawTitle) || (r.summary ? model.shownName(model.titleOf({ note: r.summary })) : "");
      if (shown) titles.set(r.id, shown);
    });
    function find(taskId) {
      var id = str(taskId);
      if (!id || !list.length) return null;
      var exact = byId.get(id);
      if (exact) return { record: exact, title: titles.get(exact.id) || "", key: "rec:" + recordKeyOf(exact) };
      for (var i = 0; i < list.length; i += 1) {
        if (namesRecord(id, list[i].id)) {
          return { record: list[i], title: titles.get(list[i].id) || "", key: "rec:" + recordKeyOf(list[i]) };
        }
      }
      return null;
    }
    return { find: find, titles: titles };
  }

  /** Whether a decision's "Decided by" text names the operator ("You decided"), never hardcoding any person's name. */
  function isOperatorOwner(ownerText, operatorName) {
    var raw = cleanLine(ownerText);
    if (!raw) return false;
    var head = raw
      .replace(/\([^)]*\)/g, " ")
      .split(/[,;—–|]/)[0]
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (!head) return false;
    if (head === "you" || head === "operator" || head === "the operator") return true;
    var op = cleanLine(operatorName).toLowerCase();
    if (!op) return false;
    if (head === op) return true;
    var opFirst = op.split(/\s+/)[0];
    var headFirst = head.split(/\s+/)[0];
    return opFirst.length >= 2 && headFirst === opFirst;
  }

  /** Plain display name for a non-operator decision author, stripped of inline timestamps and parentheticals. */
  function decisionAuthorName(row, rawOwner) {
    var fromOwner = cleanLine(String(rawOwner || (row.owner && row.owner.name) || "").replace(/\([^)]*\)/g, " "))
      .replace(/\b(?:[01]?[0-9]|2[0-3]):[0-5][0-9]\b/g, "")
      .replace(/[,;:\s-]+$/g, "")
      .trim();
    var shown = model.shownName(fromOwner);
    if (shown) return shown;
    return model.shownName(row.division) || "Team";
  }

  /** Format an inbox answer channel into human words ("from Telegram", "in Arc"). */
  function viaWords(via) {
    var key = str(via).toLowerCase();
    if (!key) return "";
    var label = CHANNEL_LABELS[key] || model.shownName(via);
    if (!label) return "";
    return label === "Arc" || label === "Live arc" ? "in " + label : "from " + label;
  }

  /**
   * Build the calm activity feed items (T-1215), newest first with day headers inserted:
   * - `tree`: optional arc tree for richer names/divisions (may be null in no-arc projects)
   * - `entries`: project journal entries (`scope: "all", history: true, runtime: false`)
   * - `filedTasks`: parsed filed task records from `arc.records.list` (optional)
   * - `filedDecisions`: parsed filed decision records from `arc.records.list` (optional)
   * - `needs`: pending operator inbox questions from `arc.needs` (optional)
   * - `settledInbox`: settled operator inbox rows (model seam for unified-inbox runtime step 2, optional)
   * - `operatorName`: operator display name from `PlayerOne.context().person.name` (optional)
   * - `more`: whether older journal pages remain
   * - `now`: current timestamp in ms
   */
  function feedItemsOf(input) {
    var opts = input || {};
    var now = typeof opts.now === "number" ? opts.now : Date.now();
    var tree = opts.tree || null;
    var index = model.indexTree(tree);
    var entries = Array.isArray(opts.entries) ? opts.entries : [];
    var tasks = indexFiledTasks(opts.filedTasks, index);
    var needs = Array.isArray(opts.needs) ? opts.needs : [];
    var settledInbox = Array.isArray(opts.settledInbox) ? opts.settledInbox : [];
    var operatorName = str(opts.operatorName);
    var more = !!opts.more;

    var rows = [];
    var settledRequestIds = new Set();
    var pendingNeedById = new Map();
    var coveredNeedIds = new Set();

    // 1. Settled inbox rows ("You answered" / "You dismissed") — pure seam ready for runtime step 2.
    settledInbox.forEach(function (req) {
      if (!req || !req.id) return;
      var status = str(req.status).toLowerCase();
      var reason = str(req.cancelReason).toLowerCase();
      var isAnswered = status === "answered";
      var isDismissed = status === "dismissed" || (status === "cancelled" && reason !== "notify_only" && reason !== "test_send" && reason !== "action_opened");
      if (!isAnswered && !isDismissed) return;
      settledRequestIds.add(req.id);
      var at = Date.parse(isAnswered ? req.answeredAt || req.createdAt : req.dismissedAt || req.cancelledAt || req.createdAt);
      if (!isFinite(at)) return;
      var title = questionTitle(req.question);
      var askingKey = (req.source && req.source.sessionKey) || (req.sender && req.sender.sessionKey) || null;
      var askerSession = askingKey ? index.sessions.get(askingKey) : null;
      var askerName = askerSession ? model.nameOf(askerSession, null, index.names) : model.shownName((req.sender && req.sender.label) || "");
      var detailParts = [];
      if (isAnswered) {
        var answerText = cleanLine(req.answer);
        var via = viaWords(req.answeredVia);
        if (answerText) detailParts.push(answerText);
        if (via) detailParts.push(via);
        if (!detailParts.length) detailParts.push("Settled in conversation");
      } else {
        detailParts.push(askerName ? askerName + " was told" : "Dismissed");
      }
      rows.push({
        day: false,
        feed: true,
        key: "y:" + req.id,
        at: at,
        hasClock: true,
        who: "You",
        verb: isAnswered ? "answered" : "dismissed",
        title: title,
        detail: detailParts.join(" · "),
        kind: "you",
        open: askingKey ? { kind: "chat", sessionKey: askingKey } : null,
      });
    });

    needs.forEach(function (item) {
      if (item && item.id && !settledRequestIds.has(item.id)) pendingNeedById.set(item.id, item);
    });

    // 2. Journal tasks and lead milestones: group by taskId (one line per task, updated in place).
    var groups = new Map();
    var nonRuntime = [];
    entries.forEach(function (e) {
      if (!e || e.runtime === true) return;
      if (e.scale === "step") return;
      nonRuntime.push(e);
      var taskId = str(e.taskId);
      var isManager = e.role === "manager";
      var isLeadMilestone = isManager && (e.scale === "milestone" || e.scale === "goal");
      var key = taskId || (isLeadMilestone && cleanLine(e.headline) ? "m:" + e.id : "");
      if (!key) return;
      var list = groups.get(key);
      if (!list) {
        list = [];
        groups.set(key, list);
      }
      list.push(e);
    });

    groups.forEach(function (group, groupKey) {
      group.sort(function (a, b) {
        return a.at - b.at || a.id - b.id;
      });
      var taskId = str(group[0].taskId);
      var filed = taskId ? tasks.find(taskId) : null;
      var startedAt = group[0].at;
      var transition = null;
      var latest = null;
      var prevStatus = null;
      var movedAt = 0;
      var milestoneHit = false;

      group.forEach(function (e) {
        var headline = cleanLine(e.headline);
        if (!headline && !filed) return;
        var isManager = e.role === "manager";
        var isLeadMilestone = isManager && (e.scale === "milestone" || e.scale === "goal");
        var isUrgent = e.urgency === "major" || e.urgency === "emergency";
        var workerMoves = !!WORKER_STATUSES[e.status] || (e.status === "waiting" && (isUrgent || (e.waitsOn && e.waitsOn.kind === "question")));
        var qualifies = isManager || isLeadMilestone || isUrgent || workerMoves;
        latest = e;
        if (!transition) {
          if (!qualifies) return;
          transition = e;
          prevStatus = e.status;
          movedAt = e.at;
          milestoneHit = isLeadMilestone;
          return;
        }
        if (isLeadMilestone) {
          transition = e;
          prevStatus = e.status;
          movedAt = e.at;
          milestoneHit = true;
          return;
        }
        if (e.status !== prevStatus && qualifies) {
          transition = e;
          prevStatus = e.status;
          movedAt = e.at;
          milestoneHit = false;
        }
      });

      if (!transition) return;

      // If this task's waiting line names a question the operator already settled, skip the stale wait.
      var activeWait = (latest && latest.status === transition.status && latest.waitsOn) || transition.waitsOn || null;
      if (transition.status === "waiting" && activeWait && activeWait.kind === "question" && settledRequestIds.has(activeWait.ref)) {
        return;
      }

      var linkedNeed = null;
      if (transition.status === "waiting" && activeWait && activeWait.kind === "question" && pendingNeedById.has(activeWait.ref)) {
        linkedNeed = pendingNeedById.get(activeWait.ref);
        coveredNeedIds.add(linkedNeed.id);
      }

      var transitionHeadline = cleanLine(transition.headline);
      var latestHeadline = cleanLine(latest && latest.headline);
      var title = filed && filed.title ? filed.title : transitionHeadline || latestHeadline;
      if (!title) return;

      var status = str(transition.status) || "active";
      var verb = milestoneHit && status === "completed" ? "reached milestone" : FEED_VERBS[status] || "started";
      var kind = status === "blocked" ? "blocked" : status === "failed" ? "failed" : milestoneHit ? "milestone" : "normal";

      var detailParts = [];
      if (filed && filed.title) {
        var detailHeadline = latestHeadline || transitionHeadline;
        if (detailHeadline && detailHeadline.toLowerCase() !== title.toLowerCase()) detailParts.push(detailHeadline);
      } else if (latestHeadline && latestHeadline.toLowerCase() !== title.toLowerCase()) {
        detailParts.push(latestHeadline);
      }
      if (TERMINAL_STATUSES[status]) {
        var ran = durationWords(movedAt - startedAt);
        if (ran) detailParts.push("Ran " + ran);
      }
      if (status === "waiting" || status === "blocked") {
        var waitText = linkedNeed ? "Waiting on you" : waitsOnWords(activeWait, index, tasks.titles, now);
        if (waitText) detailParts.push(waitText);
      }

      var openSessionKey = str(transition.sessionKey) || str(latest && latest.sessionKey);

      rows.push({
        day: false,
        feed: true,
        key: taskId ? "t:" + taskId : groupKey,
        at: movedAt,
        hasClock: true,
        who: whoNameOf(index, transition),
        verb: verb,
        title: title,
        detail: detailParts.join(" · "),
        kind: kind,
        open: linkedNeed
          ? { kind: "needs", id: linkedNeed.id }
          : filed
            ? { kind: "task", key: filed.key }
            : openSessionKey
              ? { kind: "chat", sessionKey: openSessionKey }
              : null,
      });
    });

    // 3. Pending operator inbox asks from `arc.needs` not already covered by a task's waiting line.
    pendingNeedById.forEach(function (item) {
      if (coveredNeedIds.has(item.id)) return;
      var session = item.sessionKey ? index.sessions.get(item.sessionKey) : null;
      var who = model.nameOf(session, { who: item.label || item.divisionName || "", sessionKey: item.sessionKey }, index.names);
      rows.push({
        day: false,
        feed: true,
        key: "n:" + item.id,
        at: typeof item.since === "number" ? item.since : now,
        hasClock: typeof item.since === "number",
        who: who,
        verb: "is waiting on",
        title: questionTitle(item.question),
        detail: "Waiting on you",
        kind: "normal",
        open: { kind: "needs", id: item.id },
      });
    });

    // 4. Filed settled decisions ("You decided" when decided by the operator, else "<Author> decided").
    var recMod = window.ArcLiveRecordsModel;
    var filedDecisions = Array.isArray(opts.filedDecisions) ? opts.filedDecisions : [];
    if (filedDecisions.length && recMod) {
      var from = decisionsFrom(nonRuntime, more, now);
      var decisionRows = recMod.decisionRows(tree, [], filedDecisions, true);
      decisionRows.forEach(function (row, i) {
        var record = filedDecisions[i];
        if (!row || !record || row.group === "open" || record.open === true) return;
        var at = recordDayTime(row.date, row.minute);
        if (!isFinite(at) || at < from) return;
        var byOperator = isOperatorOwner(record.owner, operatorName);
        rows.push({
          day: false,
          feed: true,
          key: "f:" + row.key,
          at: at,
          hasClock: typeof row.minute === "number" && row.minute >= 0,
          who: byOperator ? "You" : decisionAuthorName(row, record.owner),
          verb: "decided",
          title: row.title,
          detail: cleanLine(row.summary) || model.shownName(row.division) || "",
          kind: byOperator ? "you" : "normal",
          open: { kind: "decision", key: row.key },
        });
      });
    }

    rows.sort(function (a, b) {
      return b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    });

    // Group by calendar day in the viewer's own time.
    var out = [];
    var currentDay = null;
    rows.forEach(function (row) {
      var dk = dayKey(row.at);
      if (dk !== currentDay) {
        out.push({ day: true, feed: true, key: "d:" + dk, at: row.at });
        currentDay = dk;
      }
      out.push(row);
    });
    return out;
  }

  /* ---- Full-log ("Show everything") model helpers ---- */

  function decisionLines(pairs, filters, from) {
    if (hidesDecisions(filters)) return [];
    var words = String(filters.text || "").toLowerCase();
    var out = [];
    pairs.forEach(function (pair) {
      var row = pair.row;
      var at = endOfRecordDay(row.date);
      if (!isFinite(at) || at < from) return;
      if (filters.division && pair.record.division !== filters.division) return;
      if (words && (row.title + " " + row.summary).toLowerCase().indexOf(words) < 0) return;
      out.push({ id: "f:" + row.key, line: true, at: at, minute: typeof row.minute === "number" ? row.minute : -1, row: row });
    });
    return out;
  }

  function listOrder(a, b) {
    if (a.line && b.line) {
      return b.at - a.at || b.minute - a.minute || a.row.title.localeCompare(b.row.title);
    }
    return b.at - a.at || (a.line ? -1 : b.line ? 1 : b.id - a.id);
  }

  function merged(entries, lines) {
    return lines.length ? entries.concat(lines).sort(listOrder) : entries;
  }

  function itemsOf(tree, list) {
    var written = list.filter(function (e) {
      return !e.line;
    });
    var feed = model.feedOf(tree, written, written.length);
    var items = [];
    var day = null;
    var at = 0;
    list.forEach(function (e) {
      var key = dayKey(e.at);
      if (key !== day) items.push({ day: true, key: "d:" + key, at: e.at });
      day = key;
      if (e.line) {
        items.push({ day: false, line: true, key: e.id, e: e, row: e.row, who: "", division: e.row.division, title: e.row.title });
        return;
      }
      items.push({ day: false, key: "e:" + e.id, e: e, who: feed[at].who, division: feed[at].division ? divisionLabel(feed[at].division) : "", title: titleOf(e) });
      at += 1;
    });
    return items;
  }

  function namesOf(tree, list) {
    return model.feedOf(tree, list, list.length).map(function (row) {
      return row.who;
    });
  }

  function divisionChoices(tree) {
    var choices = [{ value: "", name: "All divisions" }];
    model.lanesOf(tree, []).forEach(function (lane) {
      choices.push(lane.id === model.TOP ? { value: MANAGEMENT, name: lane.name } : { value: lane.id, name: divisionLabel(lane.name) });
    });
    return choices;
  }

  function personChoices(tree) {
    var index = model.indexTree(tree);
    var lanes = new Map();
    model.lanesOf(tree, []).forEach(function (lane) {
      lanes.set(lane.id, divisionLabel(lane.name));
    });
    var people = ((tree && tree.sessions) || []).map(function (s) {
      return { key: s.key, name: model.nameOf(s, null, index.names), division: lanes.get(model.laneOf(index, s.key)) };
    });
    var count = new Map();
    people.forEach(function (p) {
      count.set(p.name, (count.get(p.name) || 0) + 1);
    });
    var seen = new Map();
    return [{ value: "", name: "Everyone" }].concat(
      people.map(function (p) {
        var name = count.get(p.name) > 1 ? p.name + " · " + p.division : p.name;
        var times = (seen.get(name) || 0) + 1;
        seen.set(name, times);
        return { value: p.key, name: times > 1 ? name + " (" + times + ")" : name };
      }),
    );
  }

  function said(message) {
    return String(message || "No answer.").replace(/[.\s]+$/, "") + ".";
  }

  function stateWords(at) {
    if (at.failure) return "Activity could not be read: " + said(at.failure);
    if (at.phase === "waiting") return "Connecting…";
    if (at.count) return "";
    if (at.phase === "reading") return at.everything ? "Reading the journal…" : "Reading activity…";
    if (at.phase !== "ready") return "";
    if (at.everything) {
      if (!at.filtered) return at.more ? "Nothing written in the newest entries." : "Nothing written yet.";
      return at.more ? "Nothing matches these filters in the newest entries." : "Nothing matches these filters.";
    }
    return at.more ? "No main activity in the newest entries." : "No activity yet.";
  }

  window.ArcLiveActivityModel = Object.freeze({
    FEED_PAGE: FEED_PAGE,
    PAGE: PAGE,
    FILL_PAGES: FILL_PAGES,
    TEXT_MAX: TEXT_MAX,
    MANAGEMENT: MANAGEMENT,
    STATUSES: STATUSES,
    KINDS: KINDS,
    dotOf: dotOf,
    wordOf: wordOf,
    titleOf: titleOf,
    noFilters: noFilters,
    filtered: filtered,
    searchText: searchText,
    feedParams: feedParams,
    logParams: logParams,
    paramsOf: paramsOf,
    taskParams: taskParams,
    keeperOf: keeperOf,
    sorted: sorted,
    union: union,
    dayKey: dayKey,
    dayName: dayName,
    durationWords: durationWords,
    waitsOnWords: waitsOnWords,
    isOperatorOwner: isOperatorOwner,
    DECISION_DAYS: DECISION_DAYS,
    hidesDecisions: hidesDecisions,
    decisionsFrom: decisionsFrom,
    feedItemsOf: feedItemsOf,
    decisionLines: decisionLines,
    merged: merged,
    itemsOf: itemsOf,
    namesOf: namesOf,
    divisionChoices: divisionChoices,
    personChoices: personChoices,
    said: said,
    stateWords: stateWords,
  });
})();
