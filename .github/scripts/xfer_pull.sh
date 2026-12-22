#!/usr/bin/env bash
# Собирает cache/ из веток xfer-* (релиз → git-ветки → codeload).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p cache /tmp/xferpull
BRANCHES=$(git ls-remote origin 'refs/heads/xfer-*' | awk '{print $2}' | sed 's|refs/heads/||')
for br in $BRANCHES; do
  name=${br#xfer-}
  echo "=== $name ==="
  rm -rf /tmp/xferpull
  mkdir -p /tmp/xferpull
  curl -sfL "https://codeload.github.com/Doxaiz/Doxaiz-3D-Models/tar.gz/refs/heads/$br" \
    | tar -xz -C /tmp/xferpull --strip-components=1
  cat /tmp/xferpull/part-* > /tmp/xferpull/full.zip
  rm -f /tmp/xferpull/part-*
  unzip -oq /tmp/xferpull/full.zip -d cache/
  rm -rf /tmp/xferpull
  echo "OK $name"
done
echo PULLDONE
