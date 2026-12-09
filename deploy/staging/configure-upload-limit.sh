#!/usr/bin/env bash
set -Eeuo pipefail

config=/etc/nginx/sites-available/mujez-staging
backup=$(mktemp /etc/nginx/sites-available/mujez-staging.XXXXXX)
trap 'rm -f "$backup"' EXIT
cp -p "$config" "$backup"

python3 - "$config" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
source = path.read_text()
# Profile photos go up to 20 MB, so the API accepts request bodies up to 25 MB.
prefix = 'server_name api-stg.mujez.net;\n    client_max_body_size '
updated = prefix + '25m;'
for old in ('6m;', '15m;'):
    if prefix + old in source:
        source = source.replace(prefix + old, updated, 1)
        path.write_text(source)
        break
if updated not in source:
    raise SystemExit('Unexpected staging API Nginx configuration; no change applied')
PY

if ! nginx -t; then
  cp -p "$backup" "$config"
  exit 1
fi
if ! systemctl reload nginx; then
  cp -p "$backup" "$config"
  nginx -t
  systemctl reload nginx
  exit 1
fi
