/*
 * The live arc's Activity tab: everything the arc's agents write as it happens, newest first under a line for each
 * day, with filters for status, division, person, kind, urgency and words in the note (Frank's org view plan, 23 Nov
 * 2026, part 7). It reads the journal itself (`journal.query` over the arc's whole tree, superseded entries and the
 * runtime's own start and finish rows included), fifty entries a page, when its tab is first shown and on each change
 * of filter; "Show older" reads the page after. When the arc changes it reads the first page again with the same
 * filters and adds what is new, held while the person is on the list (`dom.held`). What it decides is
 * `activity-model.js`; a row, and how it opens in place, is `activity-rows.js`.
 *
 * The arc's filed decisions stand in the list as lines of their own (A-1125-47), read through the records feed as the
 * Decisions page reads them, so a decision filed in the record shows here without anyone writing it in the journal as
 * well. A tab with no records feed (refused, or not there) is the journal alone, as before.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var reads = window.ArcLiveReads;
  var act = window.ArcLiveActivityModel;
  var h = dom.h;
  /** The pause in typing after which a search reads; Enter reads at once. */
  var SEARCH_DELAY_MS = 300;

  /**
   * A select whose options come from the tree. While it has focus they are not replaced (an open list never changes
   * under the person): they wait for it to lose focus. A chosen option the tree no longer has stays, by its last name,
   * so the select never claims a filter that is not the one read.
   */
  function picker(label, onPick) {
    var select = h("select", { class: "act-sel", "aria-label": label });
    var names = {};
    var drawn = "";
    var options = [];
    var waiting = false;
    function set(next, value) {
      options = next;
      next.forEach(function (o) {
        names[o.value] = o.name;
      });
      var known = next.some(function (o) {
        return o.value === value;
      });
      var list = known ? next : next.concat([{ value: value, name: names[value] || "" }]);
      var want = JSON.stringify([list, value]);
      if (want === drawn) return;
      if (document.activeElement === select) {
        waiting = true;
        return;
      }
      waiting = false;
      drawn = want;
      select.textContent = "";
      list.forEach(function (o) {
        select.appendChild(h("option", { value: o.value }, o.name));
      });
      select.value = value;
    }
    select.addEventListener("change", function () {
      onPick(select.value);
    });
    select.addEventListener("blur", function () {
      if (waiting) set(options, select.value);
    });
    return {
      el: select,
      set: set,
      value: function (value) {
        set(options, value);
      },
    };
  }

  /** `ctx` is the app's (`app.js`, `pageContext`): the connection, the arc's chat, and the ways out of the app. */
  function mount(ctx) {
    var filters = act.noFilters();
    var tree = null;
    var arc = null;
    var now = Date.now();
    /** What the list has for these filters, newest first, and the cursor past the oldest of it. */
    var entries = [];
    var next = null;
    /** The newest entry id any read for these filters returned, kept or not: how a later first page knows it joins on. */
    var topId = 0;
    /** "idle" (not read), "waiting" (no arc or connection yet), "reading" (the first page for these filters), "ready". */
    var phase = "idle";
    var failure = "";
    var olderFailure = "";
    /** Bumped on each change of what the list is of, so an answer for what it was before is not drawn. */
    var generation = 0;
    var wanted = false;
    var loaded = false;
    var stale = false;
    var refreshing = false;
    var again = false;
    /** Whether "Show older" is reading. */
    var readingOlder = false;
    /** The arc's filed decisions, read as Decisions reads them (all of them, newest first); nothing where the page has no reader. */
    var filed = window.ArcLiveRecordsRead
      ? window.ArcLiveRecordsRead.reader(
          ctx,
          "decision",
          function () {
            return !el.hidden;
          },
          function () {
            if (wanted) {
              show(listNow(), false);
              render();
            }
          },
          {
            params: function () {
              return { order: "newest" };
            },
          },
        )
      : null;

    /** The list as drawn: the journal's entries and, from the filed decisions the feed answered, a line for each. */
    function listNow() {
      var read = filed ? filed.state() : null;
      var records = window.ArcLiveRecordsModel;
      if (!read || read.phase !== "ok" || !records || !tree) return entries;
      var rows = records.decisionRows(tree, [], read.items, true);
      var pairs = rows.map(function (row, i) {
        return { row: row, record: read.items[i] };
      });
      return act.merged(entries, act.decisionLines(pairs, filters, act.decisionsFrom(entries, !!next, now)));
    }

    // The status choices: one tab stop, the arrows move and choose (a radio group).
    var chips = act.STATUSES.map(function (choice) {
      return h(
        "button",
        {
          type: "button",
          role: "radio",
          class: "act-chip",
          onclick: function () {
            setFilter("status", choice.status);
          },
        },
        choice.name,
      );
    });
    var statusGroup = h("div", { class: "act-kinds", role: "radiogroup", "aria-label": "Status" }, chips);
    statusGroup.addEventListener("keydown", function (event) {
      var at = chips.indexOf(document.activeElement);
      if (at < 0) return;
      var last = chips.length - 1;
      var to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: last }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      to = to > last ? 0 : to < 0 ? last : to;
      chips[to].focus();
      setFilter("status", act.STATUSES[to].status);
    });
    var urgent = h(
      "button",
      {
        type: "button",
        class: "act-chip act-urg",
        "aria-pressed": "false",
        onclick: function () {
          setFilter("notable", !filters.notable);
        },
      },
      "Notable and above",
    );
    var division = picker("Division", function (value) {
      setFilter("division", value);
    });
    var person = picker("Person", function (value) {
      setFilter("who", value);
    });
    var kind = picker("Kind", function (value) {
      setFilter("kind", value);
    });
    kind.set(act.KINDS, "");

    var search = h("input", { type: "search", class: "act-search", "aria-label": "Search the notes", placeholder: "Search the notes", maxlength: String(act.TEXT_MAX), autocomplete: "off", spellcheck: "false" });
    var searchTimer = null;
    function searchNow() {
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = null;
      setFilter("text", act.searchText(search.value));
    }
    search.addEventListener("input", function () {
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(searchNow, SEARCH_DELAY_MS);
    });
    search.addEventListener("keydown", function (event) {
      if (event.key !== "Enter") return;
      event.preventDefault();
      searchNow();
    });

    var state = h("p", { class: "quiet act-state", role: "status" });
    var list = h("ol", { class: "act-list", "aria-label": "Journal, newest first" });
    var olderButton = h("button", { type: "button", class: "btn btn-outline act-older", hidden: true, onclick: readOlder }, "Show older");
    var olderNote = h("p", { class: "quiet act-older-note", hidden: true });

    var rows = window.ArcLiveActivityRows.maker(ctx, {
      tree: function () {
        return tree;
      },
      now: function () {
        return now;
      },
    });
    var drawList = dom.keyedList(list, {
      key: function (item) {
        return item.key;
      },
      make: rows.make,
      update: rows.fill,
    });
    /** The entry ids the list holds as drawn, and how many times it has been drawn: what `show` checks against. */
    var drawnIds = new Set();
    var draws = 0;
    function draw(items) {
      draws += 1;
      drawnIds = new Set(
        items.map(function (e) {
          return e.id;
        }),
      );
      drawList(act.itemsOf(tree, items));
    }
    var held = dom.held(list, draw, function (e) {
      return e.id;
    });

    /**
     * The list as it is now. What the arc brings waits behind the pill while the person is on the list (`dom.held`).
     * What the person asked for (a filter, a search, older entries) is `own` and is drawn at once, even while they type
     * in the search box, which `dom.held` holds for as it does for any typing on the page; its pill then counts against
     * what is drawn.
     */
    function show(items, own) {
      var before = draws;
      held.update(items);
      if (draws !== before) return;
      if (own) {
        draw(items);
        held.pill.hidden = true;
        return;
      }
      var fresh = items.filter(function (e) {
        return !drawnIds.has(e.id);
      }).length;
      held.pill.hidden = fresh === 0;
      held.pill.textContent = fresh === 1 ? "1 new" : fresh + " new";
    }

    /** The line that says what the list is, and the paging under it. The rows are `show`'s. */
    function render() {
      var line = act.stateWords({ phase: phase, failure: failure, count: listNow().length, more: !!next, filtered: act.filtered(filters) });
      state.textContent = line;
      list.setAttribute("aria-busy", phase === "reading" ? "true" : "false");
      olderButton.hidden = !next || phase !== "ready";
      // Not disabled while it reads: a disabled button drops the focus the person pressed it with.
      olderButton.setAttribute("aria-disabled", readingOlder ? "true" : "false");
      olderNote.hidden = !olderFailure;
      olderNote.textContent = olderFailure ? "Older entries could not be read: " + act.said(olderFailure) : "";
    }

    /**
     * Journal pages from `cursor`: one, or up to `pages` while what was read keeps nothing. Answers `{ ok, kept, next,
     * top, low }` (`top` and `low` the newest and oldest ids read, kept or not) or `{ ok: false, message }`.
     */
    function readPages(cursor, pages) {
      var gw = ctx.gw();
      var chat = ctx.chat();
      // Every page of one read asks with the filters it began with.
      var chosen = Object.assign({}, filters);
      var keeps = act.keeperOf(tree, chosen);
      var kept = [];
      var top = 0;
      var low = Infinity;
      function page(at, left) {
        return gw.request("journal.query", act.paramsOf(chosen, chat, at)).then(function (res) {
          var read = reads.answer(res);
          if (!read.ok) return { ok: false, message: read.message };
          var got = Array.isArray(read.payload.entries) ? read.payload.entries : [];
          got.forEach(function (e) {
            top = Math.max(top, e.id);
            low = Math.min(low, e.id);
          });
          kept = kept.concat(got.filter(keeps));
          var after = read.payload.nextCursor || null;
          if (!kept.length && after && left > 1) return page(after, left - 1);
          return { ok: true, kept: kept, next: after, top: top, low: low };
        });
      }
      return page(cursor, pages).catch(function (error) {
        return { ok: false, message: (error && error.message) || "No answer." };
      });
    }

    /** The first page for the filters as they are now. What the list showed stays until the answer replaces it. */
    function readFresh() {
      generation += 1;
      var mine = generation;
      readingOlder = false;
      olderFailure = "";
      if (!ctx.gw() || !ctx.chat()) {
        loaded = false;
        phase = "waiting";
        return render();
      }
      loaded = true;
      stale = false;
      phase = "reading";
      render();
      readPages(null, act.FILL_PAGES).then(function (got) {
        if (mine !== generation) return;
        phase = "ready";
        failure = got.ok ? "" : got.message;
        entries = got.ok ? act.sorted(got.kept) : [];
        next = got.ok ? got.next : null;
        topId = got.ok ? got.top : 0;
        show(listNow(), true);
        render();
        if (again) {
          again = false;
          refresh();
        }
      });
    }

    /** The arc changed: its first page again, with the same filters, joined to what the list has. */
    function refresh() {
      if (!loaded) return;
      if (phase === "reading" || refreshing) {
        again = true;
        return;
      }
      if (!ctx.gw() || !ctx.chat()) return;
      stale = false;
      refreshing = true;
      var mine = generation;
      readPages(null, 1).then(function (got) {
        refreshing = false;
        if (mine === generation) {
          failure = got.ok ? "" : got.message;
          if (got.ok) join(got);
          show(listNow(), false);
          render();
        }
        if (again) {
          again = false;
          refresh();
        }
      });
    }

    function join(got) {
      // A full page that never reached what the list had: what lies between was not read, so the list starts again.
      if (got.next && got.low > topId) {
        generation += 1;
        readingOlder = false;
        entries = act.sorted(got.kept);
        next = got.next;
        topId = got.top;
        return;
      }
      if (!entries.length && !next) next = got.next;
      entries = act.union(entries, got.kept);
      topId = Math.max(topId, got.top);
    }

    function readOlder() {
      if (!next || readingOlder || !ctx.gw()) return;
      readingOlder = true;
      olderFailure = "";
      var mine = generation;
      render();
      readPages(next, act.FILL_PAGES).then(function (got) {
        if (mine !== generation) return;
        readingOlder = false;
        olderFailure = got.ok ? "" : got.message;
        if (got.ok) {
          entries = act.union(entries, got.kept);
          next = got.next;
          topId = Math.max(topId, got.top);
          show(listNow(), true);
        }
        render();
      });
    }

    function drawFilters() {
      chips.forEach(function (chip, i) {
        var on = act.STATUSES[i].status === filters.status;
        chip.setAttribute("aria-checked", on ? "true" : "false");
        chip.tabIndex = on ? 0 : -1;
      });
      urgent.setAttribute("aria-pressed", filters.notable ? "true" : "false");
      division.value(filters.division);
      person.value(filters.who);
      kind.value(filters.kind);
    }

    /** A filter changed: the list is of something else now, so it reads its first page. The filters live only here. */
    function setFilter(name, value) {
      if (filters[name] === value) return;
      filters[name] = value;
      drawFilters();
      if (wanted) readFresh();
    }

    var el = h(
      "section",
      { class: "act" },
      h("h2", { class: "sr" }, "Activity"),
      h("div", { class: "act-filters" }, search, statusGroup, h("div", { class: "act-picks" }, division.el, person.el, kind.el, urgent)),
      h("div", { class: "act-body" }, state, held.pill, list),
      h("div", { class: "act-foot" }, olderButton),
      olderNote,
    );
    division.set(act.divisionChoices(null), "");
    person.set(act.personChoices(null), "");
    drawFilters();

    /** Every read of the arc. Another arc's divisions and chats are not this one's: its choices of them go. */
    function update(read, at) {
      now = at || Date.now();
      tree = (read && read.tree) || null;
      var root = tree && tree.rootKey;
      if (arc !== null && root && root !== arc) {
        filters.division = "";
        filters.who = "";
        generation += 1;
        entries = [];
        next = null;
        topId = 0;
        failure = "";
        readingOlder = false;
        olderFailure = "";
        loaded = false;
        phase = "idle";
        if (filed) filed.forArc(root);
        show(listNow(), true);
        drawFilters();
      }
      if (root) arc = root;
      if (filed && root) filed.forArc(root);
      division.set(act.divisionChoices(tree), filters.division);
      person.set(act.personChoices(tree), filters.who);
      if (!wanted) return;
      if (!loaded) {
        if (!el.hidden) {
          readFresh();
          if (filed) filed.read(false);
        }
        return;
      }
      // Names and divisions as the tree has them now.
      show(listNow(), false);
      render();
      if (el.hidden) stale = true;
      else {
        refresh();
        if (filed) filed.read(false);
      }
    }

    /** The tab was shown: the first time, the list's first read; after, a read the arc's changes left waiting. */
    function shown() {
      wanted = true;
      if (!loaded) readFresh();
      else if (stale) refresh();
      if (filed) filed.read(false);
    }

    render();
    return { el: el, update: update, shown: shown };
  }

  window.ArcLiveActivity = Object.freeze({ mount: mount });
})();
