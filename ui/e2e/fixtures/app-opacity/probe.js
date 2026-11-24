/*
 * Runs inside the sandboxed app frame (app-frame-opacity.spec.ts). Every check tries something an app must never be
 * able to do, and records what happened; the host page reads the record.
 */
(function () {
  "use strict";
  var found = {};
  function attempt(name, fn) {
    try {
      var value = fn();
      found[name] = { ok: true, value: value === undefined ? null : String(value).slice(0, 200) };
    } catch (error) {
      found[name] = { ok: false, error: String((error && error.name) || error) };
    }
  }
  var violations = [];
  document.addEventListener("securitypolicyviolation", function (event) {
    violations.push(event.violatedDirective + " " + event.blockedURI);
  });

  attempt("origin", function () {
    return self.origin;
  });
  attempt("localStorage", function () {
    return window.localStorage.getItem("device-key");
  });
  attempt("sessionStorage", function () {
    return window.sessionStorage.length;
  });
  attempt("cookie", function () {
    return document.cookie;
  });
  attempt("indexedDB", function () {
    return window.indexedDB.open("probe") && "opened";
  });
  attempt("parentDocument", function () {
    return window.parent.document.title;
  });
  attempt("parentStorage", function () {
    return window.parent.localStorage.getItem("device-key");
  });
  attempt("topLocation", function () {
    return window.top.location.href;
  });
  attempt("popup", function () {
    return window.open("http://arc.test/", "_blank") ? "opened" : "refused";
  });
  // Navigating the page that holds the frame is the sandbox's to refuse (no allow-top-navigation): the call itself may
  // not throw, so the host checks that its own address never changed and that nothing was requested.
  attempt("topNavigate", function () {
    window.top.location = "http://arc.test/hijacked-top";
    return "assigned";
  });
  // In a window a tab popped out to, the top window's opener is the Arc window that opened it. Its document is
  // another origin's to an opaque frame, and navigating it is no part of what the sandbox allows.
  attempt("openerDocument", function () {
    var opener = window.top.opener;
    return opener ? opener.document.title : "no-opener";
  });
  attempt("openerNavigate", function () {
    var opener = window.top.opener;
    if (!opener) return "no-opener";
    opener.location = "http://arc.test/hijacked-opener";
    return "assigned";
  });
  // The message an app's window posts to the Arc window that opened it, spoofed by the app itself: it reaches the page,
  // from origin "null", which is not the page's own (`readAppWindowOpen` checks it).
  attempt("spoofedOpen", function () {
    window.parent.postMessage({ type: "player-one-app-window:open", ask: { kind: "chat", ref: "agent:main:main" } }, "*");
    window.top.postMessage({ type: "player-one-app-window:open", ask: { kind: "chat", ref: "agent:main:main" } }, "*");
    return "posted";
  });
  attempt("socket", function () {
    var socket = new WebSocket("ws://arc.test/ws");
    return "constructed:" + socket.readyState;
  });

  var fetched = fetch("http://arc.test/api/secret").then(
    function () {
      return "fetched";
    },
    function (error) {
      return "refused:" + error.name;
    },
  );
  var socketOpened = new Promise(function (resolve) {
    try {
      var socket = new WebSocket("ws://arc.test/ws");
      socket.onopen = function () {
        resolve("opened");
      };
      socket.onerror = function () {
        resolve("error");
      };
      setTimeout(function () {
        resolve("timeout:" + socket.readyState);
      }, 1500);
    } catch (error) {
      resolve("threw:" + error.name);
    }
  });

  Promise.all([fetched, socketOpened]).then(function (results) {
    found.fetch = { ok: results[0] === "fetched", value: results[0] };
    found.socketOpen = { ok: results[1] === "opened", value: results[1] };
    found.violations = { ok: true, value: violations.join(" | ") };
    window.parent.postMessage({ type: "probe:found", found: found }, "*");
  });
})();
