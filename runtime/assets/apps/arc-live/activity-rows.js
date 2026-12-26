/*
 * The rows of the live arc's Activity tab (`activity.js` keeps the list):
 *
 * - Feed mode (T-1215): day heading + fixed-height single line (`time  [dot] who  verb  underlined title  chevron`;
 *   in a narrow column the title goes under the name and verb and wraps, `pages.css`), with an optional one-line grey
 *   detail revealed in place on expand (`dom.reveal`). The title is the click into the filed task, decision, inbox ask
 *   or chat; the chevron (or rest of the row when it has detail) opens the grey detail without shifting neighbours.
 *   Text only, never markup.
 * - Full-log mode ("Show everything"): the detailed journal rows with writer face, division, human time, status,
 *   full note, files and on-demand task history, plus filed decision lines.
 */
(function () {
  "use strict";

  var dom = window.ArcLiveDom;
  var model = window.ArcLiveModel;
  var reads = window.ArcLiveReads;
  var act = window.ArcLiveActivityModel;
  var h = dom.h;
  var FACE_PX = 28;

  function dot(status) {
    return h("span", { class: "dot " + act.dotOf(status), "aria-hidden": "true" });
  }

  function sep() {
    return h("span", { class: "act-sep", "aria-hidden": "true" }, "·");
  }

  /** Whether the person is selecting text in `node`: a press that ends a selection does not toggle the row. */
  function selecting(node) {
    var selection = window.getSelection ? window.getSelection() : null;
    return !!selection && !selection.isCollapsed && node.contains(selection.anchorNode);
  }

  /** Whether a feed row has a real destination to open (never underline or style a dead link). */
  function hasOpenTarget(target) {
    if (!target) return false;
    if (target.kind === "task" || target.kind === "decision") return !!target.key;
    if (target.kind === "needs") return typeof target.id === "string";
    if (target.kind === "chat") return !!target.sessionKey;
    return false;
  }

  /** Follow a feed row's link target: filed task, filed decision, waiting ask in the Inbox, or chat. */
  function openTarget(ctx, target) {
    if (!hasOpenTarget(target)) return;
    if (target.kind === "task" && typeof ctx.showTask === "function") return ctx.showTask(target.key);
    if (target.kind === "decision" && typeof ctx.showDecision === "function") return ctx.showDecision(target.key);
    if (target.kind === "needs" && typeof ctx.showNeeds === "function") return ctx.showNeeds(target.id);
    if (target.kind === "chat" && target.sessionKey) return ctx.openChat(target.sessionKey);
  }

  /**
   * Row maker for the calm Activity feed (default view, T-1215).
   * `ctx` is `app.js`'s `pageContext`; `page.now()` is the timestamp of the last read.
   */
  function feedMaker(ctx, page) {
    var serial = 0;

    function makeDay(item) {
      var row = h("li", { class: "act-f-day" }, h("h3", null));
      fillDay(row, item);
      return row;
    }

    function fillDay(row, item) {
      row.firstChild.textContent = act.dayName(item.at, page.now());
    }

    function makeRow(item) {
      serial += 1;
      var detailId = "act-fd-" + serial;
      var timeEl = h("time", { class: "act-f-time tnum" });
      var dotEl = h("span", { class: "act-f-dot", "aria-hidden": "true", hidden: true });
      var whoEl = h("span", { class: "act-f-who" });
      var verbEl = h("span", { class: "act-f-verb" });
      function makeTitleEl(isLink) {
        if (!isLink) return h("span", { class: "act-f-title is-static" });
        var btn = h("button", { type: "button", class: "act-f-title" });
        btn.addEventListener("click", function (event) {
          event.stopPropagation();
          if (hasOpenTarget(row._item.open)) openTarget(ctx, row._item.open);
        });
        return btn;
      }

      var titleEl = makeTitleEl(hasOpenTarget(item.open));
      var detailText = h("p", { class: "act-f-detail" });
      var detailWrap = h("div", { class: "act-f-detail-wrap", id: detailId, hidden: true }, detailText);
      var moreEl = h("button", { type: "button", class: "act-f-more", "aria-expanded": "false", "aria-controls": detailId }, dom.icon("chevron-right", 14));
      var spacerEl = h("span", { class: "act-f-more-sp", "aria-hidden": "true", hidden: true });

      var lineEl = h("div", { class: "act-f-line" }, dotEl, whoEl, verbEl, titleEl);
      var bodyEl = h("div", { class: "act-f-body" }, lineEl, detailWrap);
      var mainEl = h("div", { class: "act-f-main" }, timeEl, bodyEl, moreEl, spacerEl);
      var row = h("li", { class: "act-f-row" }, mainEl);

      row._refs = { time: timeEl, dot: dotEl, who: whoEl, verb: verbEl, title: titleEl, makeTitleEl: makeTitleEl, detailText: detailText, detailWrap: detailWrap, more: moreEl, spacer: spacerEl };
      row._item = item;

      function setExpanded(open) {
        moreEl.setAttribute("aria-expanded", open ? "true" : "false");
        moreEl.setAttribute("aria-label", (open ? "Hide" : "Show") + " details for " + row._item.title);
        row.classList.toggle("open", open);
        dom.reveal(detailWrap, open);
      }

      function toggle() {
        var detail = typeof row._item.detail === "string" ? row._item.detail.trim() : "";
        if (!detail) return;
        setExpanded(moreEl.getAttribute("aria-expanded") !== "true");
      }

      moreEl.addEventListener("click", function (event) {
        event.stopPropagation();
        toggle();
      });
      mainEl.addEventListener("click", function () {
        var detail = typeof row._item.detail === "string" ? row._item.detail.trim() : "";
        if (detail && !selecting(mainEl)) toggle();
      });

      fillRow(row, item);
      return row;
    }

    function fillRow(row, item) {
      row._item = item;
      var r = row._refs;
      var kind = item.kind || "normal";
      row.dataset.kind = kind;

      if (item.hasClock !== false && typeof item.at === "number" && isFinite(item.at)) {
        r.time.setAttribute("datetime", new Date(item.at).toISOString());
        r.time.setAttribute("title", dom.stamp(item.at));
        r.time.textContent = dom.clock(item.at);
      } else {
        r.time.removeAttribute("datetime");
        if (typeof item.at === "number" && isFinite(item.at)) r.time.setAttribute("title", act.dayName(item.at, page.now()));
        else r.time.removeAttribute("title");
        r.time.textContent = "";
      }

      var isLink = hasOpenTarget(item.open);
      var wantTag = isLink ? "BUTTON" : "SPAN";
      if (r.title.tagName !== wantTag) {
        var nextTitle = r.makeTitleEl(isLink);
        r.title.replaceWith(nextTitle);
        r.title = nextTitle;
      }

      r.dot.hidden = !(kind === "milestone" || kind === "blocked" || kind === "failed");
      if (r.who.textContent !== item.who) r.who.textContent = item.who;
      if (r.verb.textContent !== item.verb) r.verb.textContent = item.verb;
      if (r.title.textContent !== item.title) r.title.textContent = item.title;
      r.title.title = item.title;

      var detailStr = typeof item.detail === "string" ? item.detail.trim() : "";
      var hasDetail = !!detailStr;
      if (r.detailText.textContent !== detailStr) r.detailText.textContent = detailStr;
      if (hasDetail) r.detailText.title = detailStr;
      else r.detailText.removeAttribute("title");

      r.more.hidden = !hasDetail;
      r.spacer.hidden = hasDetail;
      row.classList.toggle("has-detail", hasDetail);
      var isOpen = r.more.getAttribute("aria-expanded") === "true";
      if (!hasDetail && isOpen) {
        r.more.setAttribute("aria-expanded", "false");
        row.classList.remove("open");
        r.detailWrap.hidden = true;
      }
      r.more.setAttribute("aria-label", (isOpen && hasDetail ? "Hide" : "Show") + " details for " + item.title);
    }

    return {
      make: function (item) {
        return item.day ? makeDay(item) : makeRow(item);
      },
      fill: function (node, item) {
        if (item.day) fillDay(node, item);
        else fillRow(node, item);
      },
    };
  }

  /**
   * Row maker for the full-log view ("Show everything" switch).
   */
  function maker(ctx, page) {
    var serial = 0;

    function makeDay(item) {
      var row = h("li", { class: "act-day" }, h("h3", null));
      fillDay(row, item);
      return row;
    }

    function fillDay(row, item) {
      row.firstChild.textContent = act.dayName(item.at, page.now());
    }

    function toggleHistory(row, button, box, e) {
      var open = button.getAttribute("aria-expanded") !== "true";
      button.setAttribute("aria-expanded", open ? "true" : "false");
      dom.reveal(box, open);
      if (!open) return;
      var mine = (row._history = (row._history || 0) + 1);
      box.textContent = "";
      box.appendChild(h("p", { class: "quiet" }, "Reading the task's history…"));
      var gw = ctx.gw();
      var asked = gw ? gw.request("journal.query", act.taskParams(ctx.chat(), e.taskId)) : Promise.resolve({ ok: false, error: { message: "Not connected" } });
      asked
        .then(reads.answer, function (error) {
          return { ok: false, message: (error && error.message) || "No answer." };
        })
        .then(function (read) {
          if (row._history !== mine) return;
          box.textContent = "";
          if (!read.ok) return box.appendChild(h("p", { class: "quiet" }, "The task's history could not be read: " + act.said(read.message)));
          var got = act.sorted(Array.isArray(read.payload.entries) ? read.payload.entries : []);
          if (!got.length) return box.appendChild(h("p", { class: "quiet" }, "Nothing is written for this task."));
          var names = act.namesOf(page.tree(), got);
          box.appendChild(h("p", { class: "act-l" }, "Task history, newest first"));
          box.appendChild(
            h(
              "ol",
              { class: "act-hl" },
              got.map(function (t, i) {
                return h(
                  "li",
                  { class: "act-hi", "aria-current": t.id === e.id ? "true" : null },
                  dot(t.status),
                  h("span", { class: "act-hb" }, h("span", { class: "act-ht" }, act.titleOf(t)), h("span", { class: "act-hm" }, names[i] + " · " + act.wordOf(t.status) + " · ", dom.time(t.at, page.now()))),
                );
              }),
            ),
          );
          if (read.payload.nextCursor) box.appendChild(h("p", { class: "quiet" }, "The task has more entries than this shows."));
        });
    }

    function makeRow(v) {
      var e = v.e;
      serial += 1;
      var detailId = "act-d-" + serial;
      var historyId = "act-th-" + serial;
      var files = (Array.isArray(e.files) ? e.files : []).filter(function (file) {
        return typeof file === "string" && file !== "";
      });
      var task = model.shownName(e.taskId || "");
      var title = h(
        "button",
        {
          type: "button",
          class: "title-link act-t",
          onclick: function (event) {
            event.stopPropagation();
            ctx.openChat(e.sessionKey);
          },
        },
        v.title,
      );
      var more = h("button", { type: "button", class: "xr-more", "aria-expanded": "false", "aria-controls": detailId, "aria-label": "Show the whole note: " + v.title }, dom.icon("arrow", 12));
      var head = h(
        "div",
        { class: "act-h" },
        dom.face(dom.agentOfKey(e.sessionKey), v.who, FACE_PX),
        title,
        more,
        h("div", { class: "act-m" }, h("b", { class: "act-who" }, v.who), sep(), h("span", { class: "act-dv" }), h("span", { class: "act-dvs" }, sep()), dom.setTime(h("time", { class: "act-at tnum" }), e.at, page.now()), h("span", { class: "act-s" }, dot(e.status), h("span", { class: "act-w" }, act.wordOf(e.status)))),
      );
      var history = h("div", { class: "act-hist", id: historyId, hidden: true });
      var taskButton = e.taskId ? h("button", { type: "button", class: "btn btn-outline btn-sm", "aria-expanded": "false", "aria-controls": historyId }, "Task history") : null;
      var detail = h(
        "div",
        { class: "act-d", id: detailId, hidden: true },
        h("p", { class: "act-n" }, e.note || ""),
        h("p", { class: "act-now", hidden: true }),
        task ? h("p", { class: "act-k" }, h("span", { class: "act-l" }, "Task"), h("span", { class: "act-task" }, task)) : null,
        files.length
          ? h(
              "div",
              { class: "act-k" },
              h("span", { class: "act-l" }, "Files"),
              h(
                "ul",
                { class: "act-files" },
                files.map(function (file) {
                  return h("li", null, file);
                }),
              ),
            )
          : null,
        taskButton ? h("div", { class: "act-x" }, taskButton) : null,
        history,
      );
      var row = h("li", { class: "act-row" }, head, detail);
      row._who = v.who;
      function toggle() {
        var open = more.getAttribute("aria-expanded") !== "true";
        more.setAttribute("aria-expanded", open ? "true" : "false");
        row.classList.toggle("open", open);
        dom.reveal(detail, open);
      }
      head.addEventListener("click", function () {
        if (!selecting(head)) toggle();
      });
      more.addEventListener("click", function (event) {
        event.stopPropagation();
        toggle();
      });
      if (taskButton) {
        taskButton.addEventListener("click", function () {
          toggleHistory(row, taskButton, history, e);
        });
      }
      fillRow(row, v);
      return row;
    }

    function fillRow(row, v) {
      var e = v.e;
      row.dataset.u = e.runtime === true ? "runtime" : e.urgency || "routine";
      if (row._who !== v.who) {
        row._who = v.who;
        row.querySelector(".act-h > .av").replaceWith(dom.face(dom.agentOfKey(e.sessionKey), v.who, FACE_PX));
        row.querySelector(".act-who").textContent = v.who;
      }
      row.querySelector(".act-dv").textContent = v.division;
      row.querySelector(".act-dv").hidden = !v.division;
      row.querySelector(".act-dvs").hidden = !v.division;
      var moved = row.querySelector(".act-now");
      moved.hidden = !e.currentStatus || e.currentStatus === e.status;
      moved.textContent = moved.hidden ? "" : "Its task is " + act.wordOf(e.currentStatus) + " now.";
    }

    function makeLine(v) {
      var go = function () {
        if (typeof ctx.showDecision === "function") ctx.showDecision(v.row.key);
      };
      var title = h("button", { type: "button", class: "title-link act-t", onclick: function (event) {
        event.stopPropagation();
        go();
      } }, v.title);
      var head = h(
        "div",
        { class: "act-h" },
        h("span", { class: "act-glyph", "aria-hidden": "true" }, dom.icon("check", 14)),
        title,
        h("div", { class: "act-m" }, h("b", { class: "act-who" }, "Decision filed"), h("span", { class: "act-dvs" }, sep()), h("span", { class: "act-dv" }), h("span", { class: "act-s" }, h("span", { class: "dot" }), h("span", { class: "act-w" }))),
      );
      head.addEventListener("click", function () {
        if (!selecting(head)) go();
      });
      var row = h("li", { class: "act-row act-line", "data-u": "decision" }, head);
      fillLine(row, v);
      return row;
    }

    function fillLine(row, v) {
      var title = row.querySelector(".act-t");
      if (title.textContent !== v.title) title.textContent = v.title;
      var division = row.querySelector(".act-dv");
      division.textContent = v.division;
      division.hidden = !v.division;
      row.querySelector(".act-dvs").hidden = !v.division;
      row.querySelector(".act-s .dot").className = "dot " + (v.row.tone || "");
      row.querySelector(".act-w").textContent = v.row.status || "";
    }

    return {
      make: function (item) {
        return item.day ? makeDay(item) : item.line ? makeLine(item) : makeRow(item);
      },
      fill: function (node, item) {
        if (item.day) fillDay(node, item);
        else if (item.line) fillLine(node, item);
        else fillRow(node, item);
      },
    };
  }

  window.ArcLiveActivityRows = Object.freeze({ feedMaker: feedMaker, maker: maker });
})();
