// The only script on the share server's own pages: the visibility selector and
// the delete button in "Your shares". The custom header is what tells the
// server the request came from this page and not from a form on another site.
(function () {
  "use strict";

  var HEADERS = {
    "X-Requested-With": "trajectory-review",
    "Content-Type": "application/json",
  };

  function status(row, text, kind) {
    var slot = row ? row.querySelector("[data-status]") : null;
    if (!slot) return;
    slot.textContent = text;
    slot.className = "row-status " + (kind || "muted");
  }

  function problem(response) {
    return response
      .json()
      .then(function (body) {
        return body && body.error ? body.error : "Request failed (" + response.status + ").";
      })
      .catch(function () {
        return "Request failed (" + response.status + ").";
      });
  }

  document.addEventListener("change", function (event) {
    var select = event.target;
    if (!(select instanceof HTMLSelectElement) || !select.dataset.shareId) return;
    var row = select.closest("tr");
    var before = select.dataset.current || "";
    select.disabled = true;
    status(row, "Saving…");
    fetch("/api/shares/" + encodeURIComponent(select.dataset.shareId), {
      method: "PATCH",
      headers: HEADERS,
      credentials: "same-origin",
      body: JSON.stringify({ visibility: select.value }),
    })
      .then(function (response) {
        if (response.ok) {
          select.dataset.current = select.value;
          status(row, "Saved", "ok");
          return;
        }
        return problem(response).then(function (text) {
          select.value = before;
          status(row, text, "error");
        });
      })
      .catch(function () {
        select.value = before;
        status(row, "Could not reach the server.", "error");
      })
      .then(function () {
        select.disabled = false;
      });
  });

  document.addEventListener("click", function (event) {
    var button = event.target;
    if (!(button instanceof HTMLButtonElement) || !button.dataset.deleteShare) return;
    var row = button.closest("tr");
    var title = button.dataset.title || "this share";
    if (!window.confirm('Delete "' + title + '"? Its link stops working and its files are removed. This cannot be undone.')) {
      return;
    }
    button.disabled = true;
    status(row, "Deleting…");
    fetch("/api/shares/" + encodeURIComponent(button.dataset.deleteShare), {
      method: "DELETE",
      headers: HEADERS,
      credentials: "same-origin",
    })
      .then(function (response) {
        if (response.ok) {
          window.location.reload();
          return;
        }
        return problem(response).then(function (text) {
          button.disabled = false;
          status(row, text, "error");
        });
      })
      .catch(function () {
        button.disabled = false;
        status(row, "Could not reach the server.", "error");
      });
  });
})();
