#!/bin/bash
set -o pipefail
cd /c/Users/Admin/Downloads/burpified_garfield_archive
years=($(ls -d archive/[0-9][0-9][0-9][0-9] | sort))
batch_size=5
n=${#years[@]}
for ((i=0; i<n; i+=batch_size)); do
  chunk=("${years[@]:i:batch_size}")
  first_yr=$(basename "${chunk[0]}")
  last_yr=$(basename "${chunk[-1]}")
  git add "${chunk[@]}" 2>/dev/null
  git commit -q -m "Add archive strips (${first_yr}-${last_yr})" || { echo "COMMIT FAIL at $first_yr-$last_yr"; exit 1; }
  echo "committed batch $first_yr-$last_yr: $(git ls-files | wc -l) files tracked"
  ok=0
  for attempt in 1 2 3; do
    echo "== pushing $first_yr-$last_yr (attempt $attempt) $(date +%H:%M:%S) =="
    if git push origin main 2>&1 | tail -3; then ok=1; break; fi
    echo "== push failed, retrying in 15s =="
    sleep 15
  done
  if [ $ok -ne 1 ]; then echo "PUSH FAIL at $first_yr-$last_yr -- aborting"; exit 1; fi
done
echo "ALL BATCHES PUSHED OK $(date +%H:%M:%S)"
