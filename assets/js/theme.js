/* Shared light/dark theme toggle for the Burpified Garfield Library.
 * Injected into every page by scripts/inject_theme.py. Adds one button at
 * the end of .site-header .nav-links (same spot on every page), toggles the
 * "dark" class on <html>, persists under localStorage "burpTheme", migrates
 * the old burp.html-only "burpDark.v1" key once, follows the OS preference
 * when nothing is stored yet, and keeps the "d" keyboard shortcut working
 * site-wide. */
(function () {
  var KEY = "burpTheme";
  function rootEl() { return document.documentElement; }
  function isDark() { return rootEl().classList.contains("dark"); }
  function stored() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function persist(dark) { try { localStorage.setItem(KEY, dark ? "dark" : "light"); } catch (e) {} }
  function sync() {
    var b = document.getElementById("themeToggle");
    if (!b) return;
    var d = isDark();
    b.textContent = d ? "\u2600\uFE0F" : "\uD83C\uDF19";
    b.title = d ? "Switch to light mode" : "Switch to dark mode";
    b.setAttribute("aria-label", b.title);
    b.setAttribute("aria-pressed", d ? "true" : "false");
  }
  function apply(dark) { rootEl().classList.toggle("dark", dark); persist(dark); sync(); }
  function ensureTheme() {
    if (stored() !== null) return; /* head snippet already decided */
    try {
      if (localStorage.getItem("burpDark.v1") === "1") { rootEl().classList.add("dark"); return; }
    } catch (e) {}
    try {
      if (window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches) rootEl().classList.add("dark");
    } catch (e) {}
  }
  function init() {
    ensureTheme();
    var nav = document.querySelector(".site-header .nav-links");
    if (nav && !document.getElementById("themeToggle")) {
      var b = document.createElement("button");
      b.id = "themeToggle";
      b.type = "button";
      b.addEventListener("click", function () { apply(!isDark()); });
      nav.appendChild(b);
    }
    sync();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
  document.addEventListener("keydown", function (e) {
    if (e.key !== "d" && e.key !== "D") return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var t = e.target, tag = t && t.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || (t && t.isContentEditable)) return;
    apply(!isDark());
  });
})();
