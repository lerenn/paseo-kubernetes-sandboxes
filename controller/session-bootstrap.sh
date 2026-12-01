#!/bin/sh
# Prepares the session claim's data/ directory and moves a drained v0.7.0/v0.8.0 root
# layout into it. Runs from the chart's bootstrap Job as UID 10001 with no capabilities,
# with the claim root at /claim. It never deletes anything. Usage: session-bootstrap.sh <gid>
set -eu
gid=${1:?Pass the session GID.}
case "$gid" in *[!0-9]*|'') echo "The session GID must be numeric." >&2; exit 1 ;; esac
cd /claim
for d in slots bindings; do
  [ -d "$d" ] || continue
  if ! entries=$(ls -A "$d"); then
    echo "Cannot read the claim root's $d/. Fix its permissions, then retry." >&2; exit 1
  fi
  if [ -n "$entries" ]; then
    echo "The claim root still has a v0.7.0/v0.8.0 $d/ in use. Drain the backend first: pause launches, set warmPoolCount to 0, stop every workspace and wait until no sandbox pod remains." >&2; exit 1
  fi
done
if [ ! -e data ] && [ ! -w . ]; then
  echo "The session claim root is $(stat -c '%U:%G mode %a' .) and UID 10001 cannot create data/ in it. Prepare it once: create data/ as UID 10001, GID $gid, mode 2700 (for example, before the first install, from a one-off root pod or on the storage server), or give UID 10001 write access to the claim root. See docs/setup-advanced.md#workspace-session-persistence." >&2; exit 1
fi
if [ ! -e data ]; then mkdir data; fi
if [ "$(stat -c '%u' data)" != 10001 ]; then
  echo "data/ exists but is not owned by UID 10001. Fix its owner, then retry." >&2; exit 1
fi
chgrp "$gid" data
chmod 2700 data
if [ "$(stat -c '%u %g %a' data)" != "10001 $gid 2700" ]; then
  echo "data/ must be UID 10001, GID $gid, mode 2700." >&2; exit 1
fi
for d in workspaces slots bindings; do
  [ -e "$d" ] || continue
  if [ -e "data/$d" ]; then echo "Both $d/ and data/$d/ exist. Merge them by hand." >&2; exit 1; fi
  mv -T "$d" "data/$d"
done
echo "Session storage data/ is ready."
