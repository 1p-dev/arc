/*
 * The rows of the live arc's Activity tab (`activity.js` keeps the list): a line for each day, and an entry with its
 * writer's face, its short title, who wrote it, in which division and when, and its status as a dot and a word. The
 * title is the way into the chat that wrote it (Frank, 25 Nov 2026: titles are the click, never a separate button); a
 * press anywhere else on the row, or its chevron, opens it in place to the whole note, where its task stands now, its
 * task's name and files, and its task's every entry. Nothing on a row is an id: a task's name shows only when it is a
 * name (`ArcLiveModel.shownName`). Every name and note here was written by an agent: text only, never markup.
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

  /** "14:05" today, else "Yesterday 14:05" or "Mon 23 Nov 14:05", in the viewer's own time: a task can span days. */
  function whenOf(ms, now) {
    return act.dayKey(ms) === act.dayKey(now) ? dom.clock(ms) : act.dayName(ms, now) + " " + dom.clock(ms);
  }

  /** Whether the person is selecting text in `node`: a press that ends a selection does not open the row. */
  function selecting(node) {
    var selection = window.getSelection ? window.getSelection() : null;
    return !!selection && !selection.isCollapsed && node.contains(selection.anchorNode);
  }

  /**
   * The rows' maker, for a keyed list. `ctx` is the app's page context (`app.js`: the connection, the arc's chat, the
   * way into a chat); `page.tree()` and `page.now()` are the arc and the time of its last read.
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

    /** A task's every entry, newest first, inside its row: read each time it opens. */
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
                  h("span", { class: "act-hb" }, h("span", { class: "act-ht" }, act.titleOf(t)), h("span", { class: "act-hm" }, names[i] + " · " + act.wordOf(t.status) + " · " + whenOf(t.at, page.now()))),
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
            // The title opens the chat; it never opens or closes the row it sits on.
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
        h("div", { class: "act-m" }, h("b", { class: "act-who" }, v.who), sep(), h("span", { class: "act-dv" }), h("span", { class: "act-dvs" }, sep()), h("span", { class: "act-at tnum" }, dom.clock(e.at)), h("span", { class: "act-s" }, dot(e.status), h("span", { class: "act-w" }, act.wordOf(e.status)))),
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

    /** What may change on a row already drawn: who wrote it and where (the tree renames), and where its task stands. */
    function fillRow(row, v) {
      var e = v.e;
      row.dataset.u = e.runtime === true ? "runtime" : e.urgency || "routine";
      if (row._who !== v.who) {
        row._who = v.who;
        row.querySelector(".act-h > .av").replaceWith(dom.face(dom.agentOfKey(e.sessionKey), v.who, FACE_PX));
        row.querySelector(".act-who").textContent = v.who;
      }
      // A chat in no division, or one whose name says its division, has no division word, nor a dot for it.
      row.querySelector(".act-dv").textContent = v.division;
      row.querySelector(".act-dv").hidden = !v.division;
      row.querySelector(".act-dvs").hidden = !v.division;
      var moved = row.querySelector(".act-now");
      moved.hidden = !e.currentStatus || e.currentStatus === e.status;
      moved.textContent = moved.hidden ? "" : "Its task is " + act.wordOf(e.currentStatus) + " now.";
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

  window.ArcLiveActivityRows = Object.freeze({ maker: maker });
})();
