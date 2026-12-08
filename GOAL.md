# GOAL — Burpified Garfield Archive (final product spec)

## What this is
A static archive of every Garfield strip (1978–2026, ~17k strips) where the last
panel of each strip is replaced with the burping panel, plus voting pages.

## Final-panel decision (2026-12-05, corrected)
- **Cutting image:** `last_panel.png` = `fandom_p1.png`
  (369×317, from the Fandom GIF panel 1, crop ~36,42,405,359). All alpha cutouts
  come from this file.
- **Universal replacement:** same `last_panel.png` — Garfield yawning with
  `BURP! x8` speech bubble, Jon holding a white mug.
- **NOT used:** `fandom_p3.png` / `last_panel_clock_368x317.png` (368×317, GIF
  panel 3, "I GOTTA GET A NEW CLOCK", no BURP text) — wrong panel, kept as backup
  only. `archive/2016/strips/2016-06-11.png` panel 1 not used (circular, it is our
  own already-burpified downscaled output). Old low-res
  `last_panel_old_290x250.png` (290×250) retired.

## Changes from the original plan
1. **Panel source upgrade:** 290×250 → 369×317 Fandom crop (`fandom_2016-06-11.gif`
   → `fandom_p1.png` → `last_panel.png`), the 8x-BURP panel 1. (2026-12-05
   correction: earlier work used panel 3 CLOCK by mistake; backed up as
   `last_panel_clock_368x317.png`.)
2. **Stretch reverted, AI outpaint chosen:** median no-stretch was broken → back to
   LANCZOS stretch temporarily → one-time local diffusion masters per aspect bucket
   (square 512, wide 768×384, ultrawide 832×256, tall 384×768), per-strip fit uses
   nearest master + tiny downscale, no per-strip AI.
3. **Outpaint correctness fixes:** `strength=1.0` (0.8 default caused black-canvas
   bias, 14–65% near-black), exact center paste-back with 1px feather so the
   original pixels are never resynthesized; prompt folds negative terms inline
   (pipeline has no `negative_prompt` arg); explicit `Flux2KleinInpaintPipeline`.
4. **Alpha cutouts:** `elements/` (bubble, garfield, jon_head, jon_body_mug,
   signature, floorline) via border flood-fill on near-white (sum>700), 0.6px
   feather — for flexible rearrangement in masters.
5. **Local-only image workflow (permanent):** no image uploads (32MB cap) — all
   pixel work in `python -I` scripts on this PC; only text stats leave the machine.
6. **Pages:** "Copyright & Takedown" footer on every page; "Burp vs. Burp"
   random-duel + leaderboard; "Does it *Burp*?" Hahaha/No buttons per strip +
   leaderboard. Since the shared-backend migration (see decision log below,
   2026-12-06) the server (Cloudflare Worker + D1) is the source of truth;
   `localStorage` only holds the anon id, per-strip "you voted" locks, and the
   offline pending-vote queue.
   **Burp page is generator-built (RULE — 2026-12-06 overnight):** edit
   `build_burp_page.py`, never `archive/burp.html` by hand; after changes run
   `python build_burp_page.py` then `node scripts/test_burp_logic.js` (36 tests) and a
   headless-Chrome dump-dom + brightness check (no-black-page rule). v1 backup:
   `qa_archive/burp_page/burp_v1_backup.html`. v2 adds: undo (u), Elo ladder
   (K=32/base 1500, exact-undo-safe), export/import votes, rematch (r), dark
   mode (d), rated-progress bar, skip counter, next-bout preload, keyboard
   guards. DOM-free logic lives between `/*==LOGIC==*/` markers — keep it that
   way or the node tests break. Deterministic matchups for QA/testing:
`burp.html?a=YYYY-MM-DD&b=YYYY-MM-DD`, `?lb=DATE` (lightbox QA). Strip
display: native size when it fits (`width:auto; max-width:100%` — never
upscaled), `max-height:72vh` cap for tall strips, page container
`min(1700px, 96vw)` so 900/1200px strips stay near-native. Clicking a
strip image opens the lightbox (fit ↔ 100% toggle, Esc/click-outside
closes); voting is buttons/keys only (`1`/`2`), never image clicks.
7. **Fetch:** REMOVED 2026-12-06 — the downloader (fetch_site_years /
   fetch_month_strips, pt.jikos.cz scraping) was redacted from the public
   script so the repo ships no code that pulls original strips. Rebuilds use
   `--input-dir` with locally supplied strips. Source attribution remains in
   copyright.html.

## Still to do (panel corrected 2026-12-05 — everything below re-runs from 8-BURP panel)
- Regen: IN PROGRESS — 4 masters from correct 369×317 8-BURP panel
  (`outpaint.py --force`: strength=1.0, exact center paste-back, prompt = white
  wall + table band). QA + tone/seam fixes re-applied after regen as needed.
  Earlier QA numbers (MAE 0.00–0.37 etc.) were for the wrong CLOCK panel and are void.
- MASTERS WIRING: DONE — `load_masters()` + `fit_master_to_box()` (nearest-aspect
  center-crop, downscale-only, stretch fallback) + `--masters-dir` + `--reprocess`
  flags in `recreate_garfield_archive.py`, compiles clean.
- CUTOUTS: DONE 2026-12-05 — `elements/` regenerated from correct 8-BURP panel
  (bubble 31.2%, garfield 37.5%, jon_head 64.5%, jon_body_mug 51.7%,
  signature 4.3%, floorline 35.8%).
- MASTERS RE-EVAL 2026-12-05: DONE — tall master bands were TV-static noise
  (fix_tall sampled wall from BURP-text rows, table from fur rows) and wide/
  ultrawide sliced the bubble border/floorline at the seam. Fixed via
  `fix_masters_eval.py` (per-column edge-row / edge-column extension):
  all 4 masters now seam 0.0, centerMAE 0.00, no black bias. Elements
  re-checked: coverage matches, no bg leak; minor stray skin fragment in
  garfield.png corner (cosmetic, only affects optional re-layout variant).
- REPROCESS: DONE 2026-12-05 — all 17,699 strips rebuilt from archive/_raw
  with correct 8-BURP panel + fixed masters (~15 min run), index rebuilt
  (`--rebuild-index`). Spot-checks across aspect buckets pass. Earlier
  CLOCK-panel outputs fully replaced. (Modern site removed 2026-12-06 per
  user request — folder + build_modern_site.py deleted.)
- REPROCESS r11 2026-12-08 — full re-crop with the merged 2,749-entry
  boundary_overrides.json (r9+r10 QA rounds): all 17,699 strips rebuilt from
  archive/_raw (~6 min), 585 pages regenerated; 2,614 override-dated strips
  changed vs the prior build. QA: round-6 exposure bug verified fixed
  (2015-05-04/09 controls + sweep_visible samples); border sweep over all
  4,867 divergent strips: 0 borders lost/gained vs prior build (qa_archive/
  round11_rebuild/border_diff.json). Found and fixed same day: the
  vote-breakdown.js script tag had been mangled in the month/index/burp
  templates since 5278c207 (pages shipped
  `<script src="...assets/js/defer></script>`); templates repaired, pages
  regenerated, burp.html no-op check green.
- Contact email set 2026-12-06: hasjamon@outlook.com (copyright.html both
  copies + recreate_garfield_archive.py template). Optional: elements/
  variant layout; garfield.png has a stray skin fragment in its corner
  (cosmetic).
- NOTE: background fetch job bastpvd8c was launched WITHOUT --masters-dir/--panel-new
  and must NOT be used for final output; reprocess from archive/_raw instead.
- Optional: crop/shrink/reposition variant using elements/ cutouts.

## Review-page standard (RULE — 2026-12-05)
Every QA/review page must follow the standard established by
`qa_review/qa_review.html`:
- Dark theme (#202124 bg, #2b2c2f cards, Segoe UI), sticky header with
  progress counters, filter-unreviewed toggle, "Copy verdicts" (clipboard)
  and "Download" buttons, Reset, and a Jump-to-date select.
- One card per item: numbered h2 + badges + per-item status, verdict
  buttons with selection highlight, optional note field.
- State persisted in localStorage; reviewed cards outlined; fixed
  bottom status-flash bar; footer spacer.
- Output verdicts in a format the assistant can ingest directly
  (txt or json), plus a copy-to-clipboard fallback.
Interactive pages (e.g. boundary dragging) keep this chrome and add the
interaction inside the card only.
- **Overlay-dim clipping (RULE — 2026-12-06, round 5 bug):** the red-box
  overlay's dim effect (`box-shadow:0 0 0 9999px rgba(0,0,0,.25)`) is only
  safe when EVERY `.imgwrap` CSS rule includes `overflow:hidden` (the
  template has it; the first round-5 build dropped it and 51 stacked
  9999px shadows blacked out the whole page). Builders must assert this at
  build time (see guards in `make_round5_review.py`).
- **Headless render check (RULE — 2026-12-06):** before handing over any
  review page, screenshot it with headless Chrome
  (`chrome --headless=new --window-size=... --screenshot=...`) and check
  segment brightness — never ship a page that was only eyeballed as code.

### Review-round lifecycle (RULE — 2026-12-05, round 2)
- After a round's answers are ingested, clean up the old review folder
  (pages + per-item images) and archive only its durable data
  (answers json, detected boxes, overrides, ground truth) under
  `qa_archive/roundN_<topic>/`. Root-level `boundary_overrides.json` and
  `boundary_ok_groundtruth.json` remain the live pipeline inputs.
- Next round gets a fresh `qa_archive/roundN_<topic>/` folder with its own
  page and localStorage key.
- Never accumulate stale qa_review*/qa_boundary* folders or loose chk_/dbg_
  screenshots in the project root.

### Panel-fit rule (RULE — 2026-12-06, round 5 rewrite)
- Replacement panels must NEVER be stretched to the target box aspect, and
  must NEVER be cropped. `fit_master_to_box` is now a content-aware contain
  fit: pick the master whose CONTENT aspect is nearest the box aspect → trim
  the master's white margins (`_content_bbox`) → uniform scale so the art
  fills one full dimension → pad the rest white (blends into the panel
  background). Slight upscaling (~1.1x) allowed; aspect always preserved.
- History: round 2 used cover-crop + 29%-loss contain fallback; round 4
  verdicts exposed both failure modes — cover crops amputated the BURP
  lettering (1.33–1.40-aspect boxes) and untrimmed contain fits shrank art
  to ~70% fill (>=1.41). The framed `master_wide_768x384` /
  `master_tall_384x768` (art corner-shoved with huge voids) are retired to
  `ai_panel/masters_retired/`; selection is square (content aspect 1.20) vs
  ultrawide (3.33), crossover 2.27.
- QA 2026-12-05 round 2: 25 stretched strips reprocessed, 25/25 OK
  (`qa_archive/round2_stretch/stretch_answers.json`).

## QA round 4 — snap-top detector (CLOSED 2026-12-06)
51 strips reviewed against the snap-top detector; 19 ok, 32 fix. All 32 fix
verdicts turned out to be panel-FIT problems (cropping / under-filling /
wide-master voids), not box-top problems — see round 5. Durable data:
`qa_archive/round4_snap_top/` (round4_answers.txt, round4_tops.json,
review page + imgs). Verdict 32 set the new standard: interactive rounds
must include the draggable boundary-box overlay.

## QA round 5 — panel refit (CLOSED 2026-12-06)
Verdicts: 29 ok / 22 fix, 51/51 reviewed (`round5_answers.json`). All 22
user boxes ingested to boundary_overrides.json (now 102 entries). Full
archive reprocess complete: 17,699 strips rebuilt from _raw with the
content-aware fit (`reprocess_r5_full.log`). (Modern site removed
2026-12-06 per user request.) Spot checks pass across aspect buckets (600x272,
600x399, 900x592, 900x439, 1200x844, 900x1213). Round-4 facebook note
resolved: the FB link is printed in the source scan itself — source
artifact, not our HTML; no action.
New content-aware fit implemented in `recreate_garfield_archive.py`
(`fit_master_to_box` rewrite, see panel-fit rule above). All 51 round-4
strips re-rendered to `qa_archive/round5_refit/proposed/` (full pages) and
verified (14 zoom-checked + full-sheet montage, no crop, no float).
Review page: `qa_archive/round5_refit/round5_refit_review.html` — standard
chrome + CURRENT/PROPOSED panel crops + draggable box overlay on the raw
strip (answers -> `round5_answers.json`, boxes ingest to
boundary_overrides.json). After verdicts: reprocess the 51 strips from
archive/_raw, then a full-archive pass so previously-ok strips share the
new fit. Round-4 open note: 2014-02-16 "consider removing the facebook
link" — no FB link exists in site HTML/generator; check the strip image
itself (source-scan artifact) before acting.


## QA round 6 — bottom-edge guard bug (FIXED 2026-12-06, sweep follow-up open)
User-reported band of original floor artwork under the replacement panel on
2015-05-04 / 2015-05-09: the bottom guard snapped the paste box above dark
floor ARTWORK (gray<120 in-panel test). Guard rewritten to only snap above
near-black (gray<60) FULL-WIDTH border rows (>=90%); both strips reprocessed
and verified. Full-archive sweep (qa_archive/round6_bottom_guard/sweep2.py):
4,867/17,699 strips have the old/new divergence but ~94% expose real black
borders (old guard correct there — do NOT bulk-reprocess); the genuinely
broken colorful-band subset (few hundred) awaits a contact-sheet review.
Data: qa_archive/round6_bottom_guard/ (before/after crops, sweep lists/logs,
README). Root cleanup: one-off QA scripts -> qa_archive/tools/, legacy panel
variants + old QA dirs -> qa_archive/legacy_assets/ and round5_refit/,
scratch deleted.

## QA round 3 — top-edge slivers (CLOSED)
<!-- retained below -->
User-reported 2014-08-31 top sliver led to a scan: 19 strips had the final-panel box top cutting 3-18px into the original panel, exposing art above the replacement. Fixed by extending box tops to the last divider row +1 (boundary_overrides.json, 51 entries), all reprocessed and verified. See qa_archive/round3_top_slivers/.


## Decision log — shared voting backend migration + repo cleanup (2026-12-06)
Migrated "Does it Burp?" and "Burp vs. Burp" from purely-local
`localStorage` voting to a shared backend: Cloudflare Worker (`worker/src/index.js`,
deployed as `burp-votes`) + D1, driven by `assets/js/voting-client.js` which is
wired into all 584 voting pages (month pages + burp arena). Key decisions:
- Server is the source of truth for tallies (v3): pages render server counts;
  duel bouts are server-picked (`/duel-pair`) and HMAC-signed; one vote per
  strip/matchup per anon id, deduped server-side for a year, plus 24h IP dedup.
- Anti-spam: hidden honeypot on every voting page (server silently accepts but
  ignores filled ones), per-IP rate limiting, global daily quota with a
  "resets 00:00 UTC" banner; offline/quota failures keep a capped (500) pending
  queue in localStorage and retry on timer/online events without unhandled
  rejections.
- One-time silent migration of legacy `burpVsBurp.v2` bouts via `/migrate`
  (idempotent, deduped server-side); legacy duels without a signed token are
  dropped client-side on `INVALID_DUEL_TOKEN`.
- Bug fixes shipped with the migration: defer-race boot on all pages (inline
  scripts ran before deferred `voting-client.js`), same-millisecond queue-id
  collisions, flush bricking on unhandled fetch rejections, missing duel-token
  plumbing, IP-rotation dedup gap.
- Repo cleanup: `oauth_url.txt` (OAuth URL artifacts) removed and gitignored
  (`*.secret*`, `.env*`); one-off scripts moved to `scripts/legacy/`; test
  suite at `scripts/test_burp_logic.js` (36 tests, rewritten for v3 — banner
  stub, server-authoritative duel bodies, migration; obsolete local-queue
  watcher tests removed); README rewritten to describe the worker reality.
- Site operator contact email set to hasjamon@outlook.com in copyright pages
  and the generator template (commit 880ec8a7).

## Decision log — worker hardening & CI drift guards (2026-12-06, bc4ebc4 → bd70e88 → final pass)

- **HMAC duel nonces** (`bc4ebc4`): `/duel-pair` issues a short-TTL (10 min)
  signed token (`ids:lo:hi:exp:jti`, HMAC-SHA256 with SALT); `/duel` verifies
  signature + expiry + pair binding and claims the `jti` in the same D1 batch
  as the vote dedup keys, so replays are no-ops and the nonce table stays
  bounded by probabilistic pruning.
- **CAS Elo** (`bc4ebc4`, retry loop added in final pass): duel rating writes
  are compare-and-swap (`UPDATE ... WHERE id = ? AND elo = <read>`), with
  atomic `wins + 1` / `losses + 1` tallies. On a collision the worker re-reads
  the freshest rows and retries up to `CAS_MAX_ATTEMPTS` (4 total), bounded;
  only persistent contention returns 409 `CONFLICT_ELO` (the page re-rolls the
  bout). The dedup claim is spent once, never across retries.
- **Duel image gating** (`bd70e88`): duel `<img>` elements decode before the
  vote buttons enable (`img.decode()` + `onerror` re-roll), so a transient
  network hiccup never leaves a broken icon or allows voting on an unloaded
  strip; month pages ship `loading="lazy"`, descriptive `alt`, and explicit
  width/height to kill cumulative layout shift.
- **`GET /health`** (`bc4ebc4`): returns `{ ok, db: "connected"|"error",
  quotaRemaining }` (no secrets) — 200 when D1 answers `SELECT 1`, 503 when
  not — for quick post-deploy verification.
- **Final pass**: `_headers` root/archive copies made truly byte-identical
  (shared neutral comment); CI now enforces `diff -u _headers archive/_headers`
  and regenerates `archive/burp.html` with `git diff --exit-code` (generated
  pages must be committed fresh); test suite adds functional CAS-retry tests
  against the real exported `applyDuel` (clean hit, collide-then-retry from
  fresh ratings, bounded give-up → 409), a `_headers` parity check, and a
  Cloudflare Pages 20,000-file ceiling guard (warn > 19,500, fail > 20,000;
  counts tracked + untracked non-ignored files). 108 tests, all passing.
  Client/worker contract re-audited (`/vote`, `/duel`, `/duel-pair`, `/month`,
  `/leaderboard`, `/voted`, `/migrate`): payloads, response shapes and error
  codes match — no `voting-client.js` change needed.

## Decision log — Behind the Burps page & attribution removal (2026-12-06, 82a8172)

- **`archive/behind-the-burps.html` added**: a process/craft/transparency page
  covering the local Qwen4 workflow (no cloud AI), human-in-the-loop curation
  (hand-tuned prompts, rejected/regenerated panels), explicit separation from
  the HasJamOn satirical Shorts channel, candid no-hype framing, and a
  native-`<details>` transparency toggle (tweaked / skipped / voted down).
- Linked from the nav **and** footer of every page (index, month pages,
  burp.html, privacy, copyright) via the `site_header`/`site_footer`
  generator templates and the static pages; month pages use `../` prefixes.
- **"Attribution & sources" section removed** from `copyright.html`,
  `archive/copyright.html`, and the generator template (per operator request);
  no stale anchors remain (`git grep -i attribution` hits only this log).
- Post-82a8172 polish: README repo tree lists the new page (and privacy.html);
  test suite gains a Behind-the-Burps link/anchor audit and an explicit
  client↔worker endpoint-parity block. 118+ tests, all passing.

## Decision log — silent-vote bug: D1 daily write quota (2026-12-06)

- **Root cause**: D1's account-wide free-tier daily row-write limit was
  exhausted (confirmed via `wrangler tail`: "Your account has exceeded D1's
  free tier daily row write limit"), so every `/vote` and `/duel` write
  returned 503 `DAILY_QUOTA_REACHED` until the 00:00 UTC reset. Reads
  (strips, leaderboards) kept working, which is why pages looked fine but
  tallies stayed at 0W–0L / "no votes yet". Votes were never lost: the client
  queues them in localStorage and retries after the reset.
- **Real bug found & fixed**: a quota-failed vote still consumed its dedup
  slot (the claim batch commits before the counter update). After the reset,
  the queued retry would be answered `duplicate: true` and silently dropped.
  `claimDedup` now returns the keys it inserted and both `/vote` and `/duel`
  release them best-effort (`releaseDedupKeys`) when a post-claim write dies
  on quota, so retries survive the reset. Regression test added (fake-D1
  quota failure through the real `applyDuel`).
- **Frontend hardening** (was silent on these paths): `voting-client.js`
  shows a banner on unexpected sync statuses and on network-unreachable
  flushes; `burpVote` ("Does it burp?") gained an in-flight guard so a
  double-click can't fire two POSTs; `archive/burp.html` regenerated.
- **Cleanup**: diagnostic test rows reverted, `vote_dedup` cleared — DB back
  to pristine 17,699 strips @ 1500 Elo, 0 dedup rows. 144 tests passing.

## Decision log — Behind the Burps copy rewrite (2026-12-06)

- **`archive/behind-the-burps.html` rewritten** to the human-first "Option 1"
  copy: leads with the daughter/rereading hook ("Why I made this"), owns the
  AI shortcut plainly instead of arguing craft ("How it was built", incl. the
  r/JacksFilms acknowledgement), "What gets kept" (review + Does it Burp? +
  Burp vs. Burp, server-side one-vote-per-matchup), "Separate from the
  channel" (HasJamOn rabbit hole kept brief), and "The fine print"
  (unofficial, unmonetized, takedown door). The plain-English workflow
  bullets and the native-`<details>` transparency toggle are retained; all
  test-suite link/anchor audits still pass (144/144).

## Decision log — Behind the Burps low-friction pass (2026-12-06)

- Tightened the "How it was built" section: replaced "essentially all of
  the site's code were produced with" with "ran a local AI model (Qwen4)
  to help with the panel edits and site code"; collapsed the three workflow
  bullets into two short paragraphs; removed the direct r/JacksFilms
  mention in favour of a generic "low-effort AI content" framing so the
  page doesn't read as answering a specific Reddit thread. All audits pass
  (144/144); HasJamOn link and details cards retained.

## Decision log — Behind the Burps simplification pass (2026-12-06)

- **"How it was built"** now describes the actual technique in the
  operator's words: each strip's final panel is replaced with an existing
  original Garfield first panel used as the burp punchline bit JacksFilms
  joked about (subreddit re-linked per operator's copy), layout/panel flow
  kept intact, automated checks before deploy.
- **Fine print** reworded: "isn't official, isn't affiliated with JacksFilms
  or Paws, Inc., and isn't monetized."
- **All em dashes removed** from the page copy (test now enforces this).
- **"What gets kept"** reduced to the single curation sentence.
- **"Transparency: tweaked, skipped, voted down" section removed** along
  with its `<details>` cards and now-unused CSS; test assertion flipped to
  guard against reintroduction. 145/145 tests pass.


## Decision log — repo-hygiene pass: trap code removed, full-tree CI drift guard (2026-12-08)

Full-project audit (improve-codebase-architecture + code-review skills) produced an
architecture report; its top recommendation (CI drift guard) paired with the
dead-surface cleanup are now implemented.

- **Dead surface deleted** from `recreate_garfield_archive.py` (~150 + ~50 lines):
  - the localStorage-only v1 `build_burp_page()` fallback — a silent spec-violating
    path that could regenerate a pre-migration burp page whenever
    `build_burp_page.py` was missing or `--output-dir` was not the repo's `archive/`;
  - the redacted-fetch stubs (`fetch_site_years` / `fetch_month_strips`), the dead
    `--fetch-year` / `--fetch-month` / `--fetch-all` / `--start-year` / `--end-year` /
    `--skip-done-months` / `--delay` flags, their fetch loop in `main()`, and the
    "No input strips found" message that recommended the dead flags;
  - unused `import time`; module docstring fetch example replaced.
  - The burp page is now a **hard dependency** on `build_burp_page.py` (loud
    ImportError if missing). Rebuilding into any directory other than the repo's
    `archive/` now fails loudly with an explanation: the v2 template bakes in the
    `../assets/...` depth of `archive/burp.html`, so it can only generate there.
- **Full-tree CI drift guard**: CI now runs `python recreate_garfield_archive.py
  --output-dir archive --rebuild-index` + `git diff --exit-code -- archive/`, so
  drift in ANY of the 588 generated pages (index + 583 month + burp + copyright)
  fails the PR, not the live site. The mangled-`vote-breakdown.js`-tag bug class
  (5278c207 → 42127487) is now mechanically caught for the whole tree. Verified
  no-op against the current tree (~17s locally). `--rebuild-index` needs only
  Pillow (imports at module top; the rebuild path never decodes images).
- **e2e leaderboard test wired into CI** (`scripts/test_leaderboard_e2e.js`: real
  worker handler vs real SQLite via node:sqlite, 10/10). Suite totals now:
  197 unit + 10 e2e, all passing. (The "(36 tests)" figure in the burp-page RULE
  above predates the v3 migration and the growth since.)
- **Note**: `scripts/inject_theme.py` is NOT a superseded one-off — it is a live
  dependency of both `build_burp_page.py` (theme injection for the no-op guard)
  and `rebuild_entries_from_output()`; it stays in `scripts/`, not `scripts/legacy/`.
- `.gitignore`: added `AppData/` and `Google/` (stray browser-profile dirs that
  appeared in the project tree; never commit).

## Decision log — post-audit hygiene pass: orphan removal, _headers splat fix, clean-export deploy (2026-12-08)

Follow-up to the 2026-12-08 audit — hygiene items only. The durability item
(encrypted offsite backup of `archive/_raw` + `ai_panel/` masters +
`qa_archive/`) was **explicitly declined by the operator**: no backups of the
raws or any copyrighted material, ever. Those directories remain single local
copies with no offsite replica.

- **Root `copyright.html` deleted** (orphan): nothing linked to it — every
  month page links `../copyright.html`, i.e. `archive/copyright.html` — and
  the stale root copy had diverged from the generator-built one.
  `archive/copyright.html` (built by `build_copyright_page()`) is the only
  copyright page. Earlier log lines mentioning "both copies" predate this.
- **`patch_result.txt` deleted**: one-off QA report of 2026-12-07 whose
  substance is already recorded in this log.
- **Three dead one-off scripts moved to `scripts/legacy/`**:
  `add_vote_breakdown.py`, `build_vote_harness.py`, `patch_month_script.py` —
  zero references from generators, CI or docs (the generators emit the voting
  markup natively now). `inject_theme.py` stays in `scripts/`: live dependency
  of both generators (see note in the previous section).
- **`_headers` splat fix** (both copies byte-identical; CI parity green):
  the old `/archive/*/*.png` rule carried TWO splats; Cloudflare docs allow at
  most ONE per URL, so the strip-image cache rule likely never applied. The
  duplicate `/assets/js/*.js` rule was dropped too — overlapping Cache-Control
  rules comma-join into conflicting directives (docs' RFC 9111 warning). New
  policy is three single-splat rules: `/*.png` (1y immutable), `/*.html` and
  `/*.js` (300s must-revalidate); a splat greedily matches across `/`, so all
  depths are covered. **TODO:** `curl -I` a strip URL + month page at the next
  CF deploy to confirm.
- **`scripts/deploy_pages.py`**: deploys via a clean `git archive HEAD` export
  (`deploy_export/`, gitignored) with guards — refuses a dirty tree, refuses
  if local-only dirs (`_raw`, `ai_panel`, `qa_archive`, caches, secrets) appear
  in the export, enforces the 19,500-warn / 20,000-fail file ceiling;
  `--dry-run` builds and guards without uploading. README's Deployment section
  updated; the old `wrangler pages deploy .` instruction was a deploy-tree
  hazard (this machine's working tree holds ~70k files incl. originals).

## Decision log — follow-up hygiene: key moved out of tree, local automation made visible (2026-12-08)

- **SSH key pair moved out of the project tree**: `.ollama/id_ed25519{,.pub}`
  (stray, generated inside the repo when a tool ran with this dir as cwd; the
  git remote is HTTPS and nothing referenced the key) now lives in the user's
  `~/.ssh/`. The stray `.ollama/cache|models` remnants stay gitignored.
- **`.git/info/exclude` cleaned** (local-only file): it hid `*.sh` and
  `*.log`, diverging from the committed `.gitignore` and making repo
  automation invisible/undocumented. `*.log` is already covered by
  `.gitignore`; the `*.sh` lines are gone.
- **`batch_push.sh` + `gc_run.sh` moved to `scripts/legacy/`** and committed:
  they were one-time historical automation (batch-committing the 17,699 strips
  in push-sized chunks; one-shot reflog-expire + aggressive gc), previously
  invisible because of the exclude file. They are kept for the record, not
  re-run: current pushes are plain `git push`, and gc is a local op.


## Decision log — architecture: chrome seam + generator split (2026-12-08)

Post-audit architecture candidates #1 (chrome partial seam) and #2 (monolith
split) are implemented. Both are verified **byte-identical** against the
committed tree (burp no-op + full-tree drift guard, zero diff), so the
refactor changed no page output — pure structure.

- **`site_chrome.py`** (new): single home for `SITE_HEADER_CSS`, `HALL_CSS`,
  `HALL_SCRIPT`, `BURP_MONTH_SCRIPT`, `site_header()`, `site_footer()` — moved
  verbatim from `recreate_garfield_archive.py` — plus the burp arena's
  dark-mode variants (`BURP_HEADER_CSS`, `BURP_FOOTER_CSS`, `BURP_FOOTER`)
  extracted from `build_burp_page.py`'s TEMPLATE. `site_header` gained
  active-state support on the burp link (`cls("burp", "nav-cta")`), which
  reproduces the arena's `class="nav-cta active"` byte-exactly while leaving
  month-page output unchanged. `build_burp_page.py`'s TEMPLATE now carries
  guarded chrome markers (`/*==HEADER_CSS==*/`, `/*==FOOTER_CSS==*/`,
  `/*==SITE_HEADER==*/`, `/*==BURP_FOOTER==*/`) filled at build time; `main()`
  asserts every marker is present before filling and none survive after.
  Still hand-written: `archive/behind-the-burps.html` and `archive/privacy.html`
  (future work: convert them to generator output so ALL chrome has one home).
- **`recreate_garfield_archive.py` split** (1091 lines → 89-line CLI):
  - `panel_fit.py` — the image pipeline verbatim (`png_dimensions` …
    `replace_last_panel`, `extract_date`, `iter_strip_files`,
    `process_strips`, `MANUAL_LAST_PANEL_BOXES` + the
    `boundary_overrides.json` load; both stay repo-root-relative so the
    overrides resolve exactly as before);
  - `pagegen.py` — `build_copyright_page`, `build_archive_html`,
    `rebuild_entries_from_output` verbatim;
  - `recreate_garfield_archive.py` — argparse CLI plus explicit re-exports so
    `scripts/legacy/*` (`import recreate_garfield_archive as R`) keep working.
    CI's compile step now globs root `*.py`.
- Verification gates run for both steps: `py_compile` (all), `build_burp_page.py`
  no-op, full `--rebuild-index` drift guard (zero diff), legacy import check.

## Decision log — image-pipeline test suite (2026-12-08, audit candidate #3)

`scripts/test_panel_fit.py` (52 checks, plain python, no pytest — same
contract as the node suites: prints "N passed, M failed", exits non-zero on
failure) covers the panel pipeline with **synthetic fixtures only**: every
image is generated in-memory or in a temp dir. Licensing rule recorded here:
never commit real strip art or derived crops as test fixtures.

Coverage:
- `png_dimensions`: IHDR read; non-PNG / truncated / missing → None;
- `find_white_gutters`: x and y spans; all-white → [];
- `_content_bbox`: 2px-padded content box; all-white master → full canvas;
- `_snap_top_to_divider`: snaps to divider+1; the text-awareness guard keeps
  credit lines; no-dark-row and top<=0 passthrough;
- `detect_last_panel_bbox`: synthetic 3-panel daily → exact last-third box
  (600,3,900,297);
- `detect_last_panel_box_borders`: synthetic bordered daily → exact
  border-anchored box (602,0,900,300); borderless strip → None (caller
  falls back to the gutter method);
- `extract_date`: dashed / underscore / missing / out-of-range years;
- `fit_master_to_box`: empty → None; the never-stretch/never-crop rule as
  properties across six target aspects (canvas == box, fill ≈ 1.0);
  nearest-CONTENT-aspect selection pixel-sampled with two masters; upscale
  reporting;
- `load_masters`: file discovery, content bbox + aspect computation, None dir;
- `replace_last_panel` end-to-end on synthetic strips: stretch path (red panel
  lands exactly in the detected box; panel 1, top and bottom margins
  untouched), masters path (fitted master content replaces the panel), and the
  bottom dark-border guard (full-width black band survives; replacement snaps
  above it). Test date keys are chosen to never collide with
  MANUAL_LAST_PANEL_BOXES / boundary_overrides.json.

CI runs it after the Pillow install step, before the full-tree drift guard.
