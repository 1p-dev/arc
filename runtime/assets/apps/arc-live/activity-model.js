/*
 * What the live arc's Activity tab shows, decided from what it read (`activity.js` reads and draws it): the journal's
 * own filters for a read, the one filter the journal cannot apply (the management chat's lane), the rows with a line
 * before each day, the Division and Person choices, and the line that says what the list is when it says nothing
 * itself. Pure: no DOM and no clock of its own (`now` is an argument), so the tests run it as it is. Names, divisions
 * and titles come from `ArcLiveModel`, as every page of the app gives them: never an id.
 *
 * The filed decisions stand in the list as lines of their own (A-1125-47): a line for each decision file the arc's
 * record holds, in the day the file is dated, from the same rows the Decisions page draws (`ArcLiveRecordsModel`), so
 * nobody writes a decision twice, once in a file and once in the journal.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;

  /** Entries per read of the list, and of a task's history (the journal's most is 100). */
  var PAGE = 50;
  var TASK_LIMIT = 100;
  /** Pages one read may go on to while a filter the journal cannot apply has kept nothing yet (the management chat's). */
  var FILL_PAGES = 3;
  /** The journal's most for a search (`journal.query`'s `text`). */
  var TEXT_MAX = 200;
  /** The Division choice for the management chat's lane, which is no division: not a division id's shape. */
  var MANAGEMENT = ":management";

  /** `lists.js`'s dots and words, which it keeps to itself, so the two pages say a status alike. */
  var DOT = { active: "running", waiting: "warn", blocked: "bad", failed: "bad", completed: "done", stopped: "off" };
  var STATUS_WORDS = { active: "working", waiting: "waiting", blocked: "blocked", failed: "failed", completed: "finished", stopped: "stopped" };

  /** The status choices, each the journal's own `status`; All names none. */
  var STATUSES = [
    { status: null, name: "All" },
    { status: "active", name: "Working" },
    { status: "waiting", name: "Waiting" },
    { status: "blocked", name: "Blocked" },
    { status: "completed", name: "Done" },
    { status: "failed", name: "Failed" },
  ];
  /** The kinds the journal keeps (`journal.query`'s `kind`): where someone's work stands, and something that happened. */
  var KINDS = [
    { value: "", name: "All kinds" },
    { value: "status", name: "Updates" },
    { value: "event", name: "Events" },
  ];

  function dotOf(status) {
    return DOT[status] || "running";
  }

  function wordOf(status) {
    return STATUS_WORDS[status] || status || "";
  }

  /** An entry's short title (`ArcLiveModel.titleOf`), else its status word, so a row is never blank. */
  function titleOf(e) {
    return model.titleOf(e) || wordOf(e && e.status);
  }

  /** The filters a page starts with: everything. */
  function noFilters() {
    return { status: null, kind: "", division: "", who: "", notable: false, text: "" };
  }

  function filtered(f) {
    return f.status !== null || f.kind !== "" || f.division !== "" || f.who !== "" || f.notable || f.text !== "";
  }

  /** The search box's words as the journal takes them: no control characters, and trimmed (the box holds its most). */
  function searchText(raw) {
    return String(raw || "")
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
      .trim()
      .slice(0, TEXT_MAX)
      .trim();
  }

  /** The journal's own filters for a read of the list, from the filters chosen. */
  function paramsOf(filters, chat, cursor) {
    var params = { sessionKey: chat, scope: "tree", history: true, runtime: true, limit: PAGE };
    if (filters.status) params.status = filters.status;
    if (filters.kind) params.kind = filters.kind;
    if (filters.division && filters.division !== MANAGEMENT) params.division = filters.division;
    if (filters.who) params.who = filters.who;
    if (filters.notable) params.minUrgency = "notable";
    if (filters.text) params.text = filters.text;
    if (cursor) params.cursor = cursor;
    return params;
  }

  /** A task's every entry: the read behind a row's task history. */
  function taskParams(chat, taskId) {
    return { sessionKey: chat, scope: "tree", taskId: taskId, history: true, runtime: true, limit: TASK_LIMIT };
  }

  /** What the journal cannot filter, kept here: the management chat's lane is in no division, so it has no id. */
  function keeperOf(tree, filters) {
    if (filters.division !== MANAGEMENT) {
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

  /** Two reads of the journal as one list, newest first; the later read's copy of an entry wins (its task moved on). */
  function union(had, got) {
    var byId = new Map();
    had.concat(got).forEach(function (e) {
      byId.set(e.id, e);
    });
    return sorted(Array.from(byId.values()));
  }

  /** A day in the viewer's own time, as a key. */
  function dayKey(ms) {
    var d = new Date(ms);
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  }

  /** A day's line: "Today", "Yesterday", "Mon 23 Nov", or "23 Nov 2025" in another year (`ArcLiveDom.day`). */
  function dayName(ms, now) {
    var name = dom.day(ms, now);
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  /** A division as a person reads it: its name, never its id. */
  function divisionLabel(name) {
    return model.shownName(name) || "Unnamed division";
  }

  /** How far back the list's decisions go at least, once the journal has been read to its first entry. */
  var DECISION_DAYS = 7;
  var DAY_MS = 86400000;

  /** The first moment of the viewer's day that `ms` falls in. */
  function startOfDay(ms) {
    var d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  /** A record's day (`YYYY-MM-DD`) as the last moment of that day in the viewer's time; NaN for a record with no such day. */
  function endOfRecordDay(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime() : NaN;
  }

  /**
   * The filters the journal applies by itself and a filed decision has no counterpart of (a status, a kind, a chat, an
   * urgency, the management chat's lane): any of them hides the decisions. The division and the words apply to them.
   */
  function hidesDecisions(filters) {
    return filters.status !== null || filters.kind !== "" || filters.who !== "" || filters.notable || filters.division === MANAGEMENT;
  }

  /**
   * The first day the list's decisions come from: the day of the oldest entry the list holds, so "Show older" brings the
   * decisions of the days it reaches; and once the journal is read to its first entry, at least the last week, so an arc
   * that writes little still shows what it decided lately. With no entry, the last week.
   */
  function decisionsFrom(entries, more, now) {
    var week = startOfDay(now - DECISION_DAYS * DAY_MS);
    if (!entries.length) return week;
    var oldest = startOfDay(entries[entries.length - 1].at);
    return more ? oldest : Math.min(oldest, week);
  }

  /**
   * The lines for the filed decisions: `pairs` is each decision's row (`ArcLiveRecordsModel.decisionRows`, the
   * Decisions page's own) with the record it was made from. A decision with no day has no line: its day is the file's
   * own, never a guess. A line sorts as the last moment of its day, so on a day the decisions lead the journal's
   * entries, as they do on the Decisions page.
   */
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

  /** Newest first: lines among themselves by the time their "Decided by" line gives, then title; a line before an entry. */
  function listOrder(a, b) {
    if (a.line && b.line) {
      return b.at - a.at || b.minute - a.minute || a.row.title.localeCompare(b.row.title);
    }
    return b.at - a.at || (a.line ? -1 : b.line ? 1 : b.id - a.id);
  }

  /** The journal's entries and the filed decisions as one list, newest first. */
  function merged(entries, lines) {
    return lines.length ? entries.concat(lines).sort(listOrder) : entries;
  }

  /**
   * The rows of the list: a line before each day's first, then each entry with its title, who wrote it and in which
   * division (`ArcLiveModel.feedOf`, as the Now tab's journal names them).
   */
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

  /** Who wrote each of `list`, by name, in its order. */
  function namesOf(tree, list) {
    return model.feedOf(tree, list, list.length).map(function (row) {
      return row.who;
    });
  }

  /** The Division choices: the management chat's lane and every division, in the order the Now tab's lanes take. */
  function divisionChoices(tree) {
    var choices = [{ value: "", name: "All divisions" }];
    model.lanesOf(tree, []).forEach(function (lane) {
      choices.push(lane.id === model.TOP ? { value: MANAGEMENT, name: lane.name } : { value: lane.id, name: divisionLabel(lane.name) });
    });
    return choices;
  }

  /**
   * The Person choices: each chat of the tree by its name, its value the chat's key (the journal's `who` takes one).
   * Two chats of one name are told apart by their division, and by a number when they share that too.
   */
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

  /** A message to end a sentence with: without its own full stop, so the line has one. */
  function said(message) {
    return String(message || "No answer.").replace(/[.\s]+$/, "") + ".";
  }

  /**
   * The one line that says what the list is when the list says nothing itself, else "". `at` is the page's state:
   * `phase` ("waiting" for an arc or a connection, "reading" its first page, "ready"), `failure`, `count` (rows the
   * list has), `more` (older entries the journal still has) and `filtered`.
   */
  function stateWords(at) {
    if (at.failure) return "The journal could not be read: " + said(at.failure);
    if (at.phase === "waiting") return "Waiting for the arc.";
    if (at.count) return "";
    if (at.phase === "reading") return "Reading the journal…";
    if (at.phase !== "ready") return "";
    if (!at.filtered) return at.more ? "Nothing written in the newest entries." : "Nothing written yet.";
    return at.more ? "Nothing matches these filters in the newest entries." : "Nothing matches these filters.";
  }

  window.ArcLiveActivityModel = Object.freeze({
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
    paramsOf: paramsOf,
    taskParams: taskParams,
    keeperOf: keeperOf,
    sorted: sorted,
    union: union,
    dayKey: dayKey,
    dayName: dayName,
    DECISION_DAYS: DECISION_DAYS,
    hidesDecisions: hidesDecisions,
    decisionsFrom: decisionsFrom,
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
