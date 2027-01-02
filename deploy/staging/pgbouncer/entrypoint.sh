#!/bin/sh
set -eu
# Derives pgbouncer's auth file from the same DATABASE_URL/PLATFORM_DATABASE_URL
# already in api.env, so the real passwords never need to be typed or stored
# a second time anywhere.
python3 - <<'PY'
import os
from urllib.parse import urlparse, unquote

lines = []
for key, role in (("DATABASE_URL", "mujez_tenant"), ("PLATFORM_DATABASE_URL", "mujez_platform")):
    url = urlparse(os.environ[key])
    if unquote(url.username or "") != role or not url.password:
        raise SystemExit(f"Invalid runtime role configuration: {key}")
    lines.append(f'"{role}" "{unquote(url.password)}"')
with open("/etc/pgbouncer/userlist.txt", "w") as f:
    f.write("\n".join(lines) + "\n")
os.chmod("/etc/pgbouncer/userlist.txt", 0o600)
PY
chown pgbouncer:pgbouncer /etc/pgbouncer/userlist.txt
exec su-exec pgbouncer pgbouncer /etc/pgbouncer/pgbouncer.ini
