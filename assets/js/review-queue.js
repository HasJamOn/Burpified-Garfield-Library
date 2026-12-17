/**
 * review-queue.js - the Review Queue page (archive/review.html).
 *
 * Fetches ONE random pending strip from the Worker (GET /queue), lets the
 * visitor vote Haha/No (POST /vote through BurpSync.voteBurp, so dedup,
 * vote changes and the footer bar all behave exactly as on the month pages),
 * then loads the next one. Pending strips are never listed, only served one
 * at a time. Below the queue, the approved-only gallery (GET /strips).
 * Vanilla JS, no dependencies; needs voting-client.js loaded first.
 */
(function () {
  "use strict";

  var recent = []; // last strips shown, sent as ?skip= so repeats are rare
  var current = null;
  var galleryPage = 0;

  function $(id) { return document.getElementById(id); }

  // Strip art: the R2 URL when the Worker has one, otherwise the repo copy
  // (archive/YYYY/strips/YYYY-MM-DD.png, relative to this page).
  function srcOf(strip) {
    return strip.image || (strip.date.slice(0, 4) + "/strips/" + strip.date + ".png");
  }

  function setButtons(on) {
    ["rq-ha", "rq-no", "rq-skip"].forEach(function (id) { var b = $(id); if (b) b.disabled = !on; });
  }

  function status(text, cls) {
    var s = $("rq-status");
    if (!s) return;
    s.className = "rq-status" + (cls ? " " + cls : "");
    s.textContent = text || "";
  }

  function show(strip) {
    current = strip;
    recent.push(strip.date);
    if (recent.length > 20) recent.shift();
    $("rq-date").textContent = strip.date;
    var box = $("rq-img");
    box.innerHTML = "";
    var img = document.createElement("img");
    img.alt = "Strip " + strip.date + " (Burpified)";
    img.src = srcOf(strip);
    box.appendChild(img);
    var mine = window.BurpSync.myChoiceOf(window.BurpSync.votedMap()[strip.date]);
    status(mine ? "You already voted " + (mine === "haha" ? "Haha" : "No") + " on this one." :
      window.BurpSync.tallyText(strip.haha, strip.no, null));
    setButtons(true);
  }

  function next() {
    setButtons(false);
    status("Loading the next strip\u2026");
    window.BurpSync.reviewNext(recent).then(function (d) {
      if (d && d.ok && d.strip) return show(d.strip);
      current = null;
      $("rq-img").innerHTML = "";
      $("rq-date").textContent = d && d.empty ? "Nothing left on trial" : "Queue unavailable";
      status(d && d.message ? d.message : "Couldn't load a strip right now. Try again in a minute.");
      var skip = $("rq-skip"); if (skip) { skip.disabled = false; skip.textContent = "Try again"; }
    }).catch(function () {
      status("Can't reach the voting service right now. Try again in a minute.");
      var skip = $("rq-skip"); if (skip) skip.disabled = false;
    });
  }

  function vote(choice) {
    if (!current) return;
    if ($("rq-website") && $("rq-website").value) return; // honeypot
    setButtons(false);
    var date = current.date;
    window.BurpSync.voteBurp(date, choice).then(function (res) {
      if (res.pruned) {
        status("This strip had already been pruned. Next one\u2026", "pruned");
      } else if (res.status === "pruned") {
        $("rq-img").innerHTML = "";
        status("\ud83d\uddd1\ufe0f Your vote pruned " + date + ". It's gone for good.", "pruned");
      } else if (res.status === "approved") {
        status("\u2705 " + date + " is approved: it joins the gallery. " + window.BurpSync.tallyText(res.haha, res.no, res.choice));
      } else if (res.duplicate) {
        status(res.message || "You already voted on this strip.");
      } else {
        status(window.BurpSync.tallyText(res.haha, res.no, res.choice));
      }
      setTimeout(next, res.status === "pruned" ? 1800 : 1100);
    }).catch(function (res) {
      // Offline / rate-limited / quota: voting-client queued it and showed a banner.
      status(res && res.queued ? "Vote saved in your browser; it will sync automatically." : "Vote not sent. Try again.");
      setTimeout(next, 1500);
    });
  }

  function loadGallery() {
    galleryPage++;
    window.BurpSync.gallery(galleryPage).then(function (d) {
      var g = $("rq-gallery"), more = $("rq-more");
      if (!d || !d.ok) { if (galleryPage === 1) g.textContent = "Gallery unavailable right now."; return; }
      if (galleryPage === 1 && !d.strips.length) {
        g.textContent = "No strip has been approved yet. Ten votes and 60% Haha gets one in.";
      }
      d.strips.forEach(function (s) {
        var fig = document.createElement("figure");
        var img = document.createElement("img");
        img.loading = "lazy";
        img.alt = "Strip " + s.date + " (Burpified)";
        img.src = srcOf(s);
        var cap = document.createElement("figcaption");
        cap.textContent = s.date + " \u00b7 Haha " + s.haha + " \u00b7 No " + s.no;
        fig.appendChild(img); fig.appendChild(cap);
        g.appendChild(fig);
      });
      if (more) more.hidden = !d.more;
    }).catch(function () {});
  }

  function boot() {
    if (!window.BurpSync || !window.BurpSync.reviewNext) {
      status("Voting is unavailable right now.");
      return;
    }
    $("rq-ha").onclick = function () { vote("haha"); };
    $("rq-no").onclick = function () { vote("no"); };
    $("rq-skip").onclick = function () { this.textContent = "Skip"; next(); };
    var more = $("rq-more"); if (more) more.onclick = loadGallery;
    next();
    loadGallery();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else setTimeout(boot, 0);
})();
