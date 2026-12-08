#!/bin/bash
cd /c/Users/Admin/Downloads/burpified_garfield_archive
git reflog expire --expire=now --all
echo REFLOG_EXPIRED
git gc --prune=now --aggressive
echo GC_DONE $(date)
