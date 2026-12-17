#!/usr/bin/env bash
# Remove every strip PNG from the repository's ENTIRE git history.
#
# THIS CANNOT BE UNDONE. It rewrites every commit and force-pushes over
# GitHub. Run it only after:
#   1. scripts/migrate_images_to_r2.py --apply has succeeded,
#   2. the Worker is deployed with IMAGE_BASE + the STRIPS binding,
#   3. the site has been regenerated without the PNGs and you have checked a
#      few month pages load their images from R2,
#   4. you have a private offline backup of archive/*/strips if you want one.
#
# What it does: makes a fresh mirror clone in a temp folder (your working copy
# is never touched), strips archive/*/strips/*.png from all history with
# git-filter-repo, shows you the size before/after, and force-pushes only
# after you type the repo name.
#
# Afterwards, things this script cannot do for you:
#   - Every existing clone and fork keeps the old history. Delete your own
#     other clones and re-clone.
#   - GitHub keeps old commits reachable via cached views and pull-request
#     refs until GitHub Support purges them: open a support request asking to
#     remove cached views / dereferenced objects for this repository.
#   - GitHub Pages serves the new tree on the next deploy.
#
# Requires: git, git-filter-repo (pip install git-filter-repo).
set -euo pipefail

REPO="HasJamOn/Burpified-Garfield-Library"
URL="https://github.com/${REPO}.git"

command -v git-filter-repo >/dev/null 2>&1 || { echo "install git-filter-repo first: pip install git-filter-repo"; exit 1; }

WORK="$(mktemp -d)"
echo "mirror clone into ${WORK} ..."
git clone --mirror "${URL}" "${WORK}/repo.git"
cd "${WORK}/repo.git"

before="$(git count-objects -vH | awk '/size-pack/ {print $2, $3}')"
pngs="$(git log --all --name-only --pretty=format: | grep -cE '^archive/[0-9]{4}/strips/.*\.png$' || true)"
echo "pack size before: ${before}; strip PNG paths in history: ${pngs}"

git filter-repo --force --invert-paths --path-glob 'archive/*/strips/*.png'

git reflog expire --expire=now --all
git gc --prune=now --aggressive
after="$(git count-objects -vH | awk '/size-pack/ {print $2, $3}')"
left="$(git log --all --name-only --pretty=format: | grep -cE '^archive/[0-9]{4}/strips/.*\.png$' || true)"
echo "pack size after:  ${after}; strip PNG paths left: ${left}"
[ "${left}" = "0" ] || { echo "PNG paths still present - not pushing"; exit 1; }

echo
echo "About to FORCE-PUSH rewritten history to ${REPO}. This cannot be undone."
read -r -p "Type the repo name (${REPO}) to continue: " answer
[ "${answer}" = "${REPO}" ] || { echo "aborted - nothing pushed"; exit 1; }

git remote set-url origin "${URL}"
git push --force --mirror origin
echo "pushed. Now re-clone everywhere, and ask GitHub Support to purge cached views."
