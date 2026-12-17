# Burpified Garfield Archive

**[🌐 View the live archive](https://hasjamon.github.io/Burpified-Garfield-Library/)**

A static archive of Garfield strips (1978&ndash;2026, 17,699 strips) in which the
**last panel of every strip is replaced with a panel of Garfield burping eight times.** plus
lightweight voting pages built on plain static HTML.

> **Parody / transformative work.** This project is not affiliated with, endorsed
> by, or authorized by Jim Davis, Paws, Inc., or GoComics. Garfield &copy; Jim Davis.
> See [Copyright &amp; Takedown](archive/copyright.html) for rights and removal
> information.

## What's in the repo

```
index.html            # redirect stub -> archive/index.html
archive/
  index.html          # archive index, 1978-2026
  YYYY/YYYY-MM.html   # month pages, one per month
  YYYY/strips/*.png   # burpified strips
  burp.html           # "Burp vs. Burp" random-duel voting arena
  behind-the-burps.html # process/craft/transparency page ("Behind the Burps")
  copyright.html      # rights & takedown info
  privacy.html        # privacy notice (no analytics, salted IP dedup only)
assets/js/
  voting-client.js    # shared voting sync client (used by every page)
worker/               # Cloudflare Worker source for the voting backend
  src/index.js        # tally API: /vote /duel /duel-pair /month /leaderboard
last_panel.png        # the replacement BURP panel artwork
elements/             # alpha cutouts used to compose the panel
recreate_garfield_archive.py  # CLI/orchestrator (thin since the 2026-12-08 split)
panel_fit.py          # image pipeline: panel detection, master fit, replacement
pagegen.py            # HTML templates: archive index + month + copyright pages
site_chrome.py        # single home for shared chrome (header/footer/CSS/JS)
build_burp_page.py    # generates archive/burp.html (chrome lives in site_chrome.py)
scripts/              # helper scripts (deploy_pages.py, seed_d1.py, tests)
scripts/legacy/       # one-off historical fixes + superseded page-injection
                      #   helpers (the generators emit the voting markup natively)
_headers              # Cloudflare Pages cache policy (copy lives in archive/ too)
.github/workflows/    # CI: node tests + python compile on push/PR
GOAL.md               # full project spec & decision log
```

**No original strips are included or retrievable from this repository.** The
source images are never committed, and the scripts that once fetched them have
been deliberately removed.

## Features

- Every strip's final panel replaced with the BURP panel (aspect-fit via local
  diffusion outpaint masters; no per-strip AI at render time).
- "Does it *Burp*?" vote buttons on every strip page and a random-duel arena
  ("Burp vs. Burp") with leaderboards. Votes are synced to a shared
  Cloudflare Worker + D1 backend (`worker/` via `assets/js/voting-client.js`):
  the server is the source of truth for tallies, duels are HMAC-signed bouts,
  and each browser identity (anonymous id, stored in `localStorage`) gets one
  vote per strip, deduped server-side.
- Anti-spam: a hidden honeypot field on every voting page (filled = silently
  ignored by the server), per-connection rate limiting, and a global daily
  quota with a friendly "resets 00:00 UTC" banner. If the Worker is unreachable
  nothing breaks &mdash; pages fall back to local display and votes simply
  don't sync.
- "Copyright &amp; Takedown" link in the footer of every page.

## Rebuilding

The pipeline is fully local and offline:

```bash
python recreate_garfield_archive.py \
    --panel last_panel.png --output-dir archive \
    --input-dir <dir-with-your-source-strips> [--masters-dir masters/]
```

Source strips must be supplied locally via `--input-dir`; this repository does
not ship (and will not ship) any code that downloads the copyrighted originals.
`build_burp_page.py` regenerates the voting arena (`archive/burp.html` is
generator-built &mdash; never edit it by hand). One-off historical scripts live
in `scripts/legacy/`. See `GOAL.md` for the full spec and decision history.

## Deployment

- **GitHub Pages (current live host):** serves the **repo root**; `index.html`
  is a redirect stub to `archive/index.html`. Push to `main` and Pages updates.
- **Cloudflare Pages (planned/parallel):** deploy with
  `python scripts/deploy_pages.py` — it exports the committed git tree to
  `deploy_export/` (gitignored), refuses to ship if local-only material
  (`archive/_raw`, `ai_panel/`, `qa_archive/`, ...) appears in the export or
  the 20,000-file ceiling is near, then runs
  `npx wrangler pages deploy deploy_export --project-name burpified-archive`.
  Do **not** run `wrangler pages deploy .` from the working tree: this machine's
  repo root holds ~70k files including gitignored copyrighted originals that
  must never ship. Every relative asset path assumes the repo-root deploy
  (`archive/burp.html` → `../assets/js/voting-client.js`, month pages →
  `../../assets/js/...`), and the root `_headers` file carries the cache
  policy (single-splat patterns; a `*` splat greedily matches nested paths —
  at most one splat per URL is allowed). `archive/_headers` is a byte-identical
  mirror kept only in case `archive/` is ever deployed as its own Pages root —
  keep the two in sync (CI enforces parity).
- **File-count ceiling:** the repo tracks ~18,400 files (17,699 strip PNGs +
  583 month pages + assets/scripts), close to Cloudflare Pages' **20,000-file
  per-deployment ceiling**. Do not add generated content (masters, raw panels,
  test fixtures) to the deploy tree — put anything new in a separate bucket or
  repo.
- **Worker:** deployed separately with `wrangler deploy` from `worker/` (see
  `worker/wrangler.toml`); the Pages site never deploys the backend.

## Voting backend & tests

The voting worker is deployed separately (Cloudflare Workers + D1); its URL is
configured in `assets/js/voting-client.js`. To validate client/worker wiring
after changes:

```bash
python build_burp_page.py        # regenerate archive/burp.html
node scripts/test_burp_logic.js  # unit tests: queue, flush, honeypot, duel
                                 # tokens, /health, migration, image guards,
                                 # page + deploy-config wiring
python scripts/test_panel_fit.py # image-pipeline tests: panel detection,
                                 # master-fit rule, border guards (synthetic
                                 # fixtures only - never commit real strip art
                                 # as a test fixture)
node scripts/test_leaderboard_e2e.js  # real Worker + real SQLite: boards,
                                      # duels, pruning rules, queue, gallery
```

### Community pruning ("The Burp Experiment")

Every strip has a `status`: `pending` (on trial), `approved` or `pruned`.
The rules run in the `strips_status` SQLite trigger (`worker/schema.sql`), in
the same transaction as each vote, vote change or imported vote:

| Rule | Result |
| --- | --- |
| `haha - no <= -5` at any point | pruned (fast track) |
| 10+ votes and `haha / total >= 60%` | approved |
| 10+ votes and below 60% | pruned |

There is no time-based expiry. Pruned is final: the Worker refuses further
votes and duels on a pruned strip (`410 PRUNED`), leaves it off every board,
the duel picker and the Review Queue, and month pages swap it for a
"Pruned by the community" note. The footer Vote Breakdown Bar shows pruned
strips as a red segment with a red count (No is orange). Visitors see a
first-visit notice and the rules on `archive/how-it-works.html`; the Review
Queue and approved gallery are on `archive/review.html`.

New Worker routes: `GET /queue` (one random pending strip), `GET /strips`
(approved only), and `POST /admin/prune` / `POST /admin/purge-images`
(Bearer `ADMIN_TOKEN` secret; 404 without it) for takedown requests.

**Deploying to an existing database** (in this order):

```bash
cd worker
npx wrangler d1 execute burp-votes --remote --file migrations/0003_strip_status_pruning.sql
openssl rand -hex 24 | npx wrangler secret put ADMIN_TOKEN   # optional, for /admin/*
npx wrangler deploy
```

### Prune sync (live): deleting pruned art for free

`.github/workflows/prune-sync.yml` runs daily (and on demand from the
Actions tab). It reads the pruned strips from D1, deletes their PNGs from
`archive/*/strips/` (plus any month page left empty), rebuilds the pages, runs
the test suite and commits. GitHub Pages then stops serving those files, so a
pruned strip's direct link returns 404. It uses only GitHub Actions (free on a
public repo) and the `CLOUDFLARE_API_TOKEN` repo secret - no payment method.
Deleted files remain in git history until `scripts/purge_strip_history.sh` is
run (manual, cannot be undone).

### Moving the images to R2 (not used)

R2 requires a payment method on the Cloudflare account, so this site does not
use it; the prune sync above is the card-free alternative. The tooling below
is kept for reference only.

Until this is done, a pruned strip's PNG is still reachable by direct URL and
in git history. After it, the art lives in an R2 bucket under random keys,
pages get image addresses only from the Worker (never for a pruned strip), and
the Worker deletes a strip's image the moment it is pruned.

Free tier fit: R2 includes 10 GB storage and free egress; one upload per strip
is far inside the monthly operation allowance.

1. **Bucket + token.** `npx wrangler r2 bucket create burp-strips`, then an R2
   API token with Object Read & Write on that bucket. Give the bucket public
   access through a custom domain (recommended) or its `r2.dev` URL (rate
   limited - fine for testing only).
2. **Upload** (images checked out, from the repo root):
   ```bash
   pip install boto3 pillow
   export R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=...
   python scripts/migrate_images_to_r2.py --dry-run   # writes archive/strips_manifest.json
   python scripts/migrate_images_to_r2.py --apply     # upload + record keys in D1
   ```
   Already-pruned strips are never uploaded. Resumable: re-run after a failure.
   `worker/.r2_keys.json` (gitignored) maps dates to keys - delete it once
   `--apply` has succeeded.
3. **Worker.** In `worker/wrangler.toml` set `IMAGE_BASE` to the bucket's
   public URL and uncomment the `[[r2_buckets]]` `STRIPS` block, then
   `npx wrangler deploy`.
4. **Pages.** Delete the PNGs and regenerate:
   ```bash
   git rm -r --cached -q archive/*/strips && rm -rf archive/*/strips
   python recreate_garfield_archive.py --output-dir archive --rebuild-index
   git add archive/strips_manifest.json archive && git commit -m "Serve strip art from R2"
   ```
   Month pages now carry `<img data-r2="DATE">` with no address; the browser
   fills it from `/month`. Check a few month pages and Burp vs. Burp before
   going on.
5. **History** (cannot be undone): `scripts/purge_strip_history.sh` rewrites
   all history without the PNGs in a separate mirror clone and force-pushes
   only after you type the repo name. Then re-clone everywhere and ask GitHub
   Support to purge cached views.

Afterwards, `POST /admin/purge-images` (Bearer `ADMIN_TOKEN`) deletes any
pruned strip's object that a failed delete left behind.

## License

The project's original source code, build scripts, site templates, and Cloudflare Worker code are licensed under the **Open Works NAP License** (see [LICENSE](LICENSE)). Garfield and all related characters, names, and underlying comic strip artwork remain &copy; Jim Davis / Paws, Inc. &mdash; see the [Copyright & Takedown page](archive/copyright.html) for rights and removal info.

## Rights &amp; contact

Questions, takedown requests, or rights inquiries:
**[hasjamon@outlook.com](mailto:hasjamon@outlook.com)**
Valid requests are actioned promptly &mdash; typically by removing or further
altering the identified strip(s).
