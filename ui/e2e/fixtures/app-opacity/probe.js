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
