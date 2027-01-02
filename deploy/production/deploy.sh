#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
backend_path=${1:?Backend path required}
release_id=${2:?Release ID required}
[[ "$backend_path" =~ ^/opt/[a-zA-Z0-9_/-]+$ && "$backend_path" != */ && "$backend_path" != /opt ]] || exit 2
[[ "$release_id" =~ ^[a-zA-Z0-9-]+$ ]] || exit 2
incoming="/tmp/mujez-backend-$release_id"
release="$backend_path-releases/$release_id"
active="$backend_path/deploy/staging"
candidate="$release/deploy/staging"
exec 9>/var/lock/mujez-production-backend.lock
flock -w 1200 9
test -s "$active/.env" && test -s "$active/admin.env" && test -s "$active/api.env"
test -s /opt/mujez-production/shared/welcome-mail.env
test ! -e "$release"
install -d -m 700 "$release"
tar -xzf "$incoming/source.tar.gz" -C "$release"
python3 - "$active/compose.yaml" "$candidate/compose.yaml" <<'PYCOMPOSE'
from pathlib import Path
import sys

active, candidate = map(Path, sys.argv[1:])
staging = candidate.read_text()
production = active.read_text()
start = staging.index("  cold-import-worker:\n")
end = staging.index("  maintenance:\n", start)
if "\n  cold-import-worker:\n" not in production:
    anchor = "\n  maintenance:\n"
    if anchor not in production:
        raise SystemExit("Missing production maintenance service")
    production = production.replace(anchor, "\n" + staging[start:end] + "  maintenance:\n", 1)
candidate.write_text(production)
PYCOMPOSE
# Production keeps its own compose project, ports and shared env paths. The API
# also needs the SMTP secret for self-service OTP delivery.
python3 - "$candidate/compose.yaml" <<'PY'
from pathlib import Path
p = Path(__import__('sys').argv[1])
s = p.read_text()
needle = "    environment:\n      TRUST_PROXY_CIDRS: ${TRUST_PROXY_CIDRS:-}\n"
replacement = needle + "    volumes:\n      - /opt/mujez-mail/secrets/smtp:/run/mujez-mail-smtp:ro\n"
mount = "/opt/mujez-mail/secrets/smtp:/run/mujez-mail-smtp:ro"
if mount in s:
    pass
elif needle not in s:
    raise SystemExit('production compose API block not found')
else:
    p.write_text(s.replace(needle, replacement, 1))
PY
# Push notifications: the worker reads the Firebase service account mounted
# from /opt/mujez-push/secrets. Added once to the carried-over compose file.
python3 - "$candidate/compose.yaml" <<'PY'
from pathlib import Path
p = Path(__import__('sys').argv[1])
s = p.read_text()
if '\n  push-worker:\n' not in s:
    block = """  push-worker:
    image: ${API_IMAGE:-mujez-staging-api:current}
    command: [node, dist/modules/identity/notifications/push.worker.js]
    restart: unless-stopped
    volumes:
      - /opt/mujez-push/secrets:/run/mujez-push:ro
    environment:
      FIREBASE_SERVICE_ACCOUNT_FILE: /run/mujez-push/firebase.json
    env_file:
      - path: ./api.env
        format: raw
    depends_on:
      postgres:
        condition: service_healthy
    healthcheck:
      test:
        [
          CMD,
          node,
          -e,
          "try{process.exit(Date.now()-require('fs').statSync('/tmp/mujez-push-heartbeat').mtimeMs<120000?0:1)}catch{process.exit(1)}",
        ]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s
    logging: *logging
"""
    anchor = '\n  maintenance:\n'
    if anchor not in s:
        raise SystemExit('production compose maintenance block not found')
    p.write_text(s.replace(anchor, '\n' + block + '  maintenance:\n', 1))
PY
# Meta Lead Ads: the worker sweeps webhook events into CRM leads. Added once
# to the carried-over compose file, like push-worker above.
python3 - "$candidate/compose.yaml" <<'PY'
from pathlib import Path
p = Path(__import__('sys').argv[1])
s = p.read_text()
if '\n  meta-worker:\n' not in s:
    block = """  meta-worker:
    image: ${API_IMAGE:-mujez-staging-api:current}
    command: [node, dist/modules/platform/integrations/meta.worker.js]
    restart: unless-stopped
    env_file:
      - path: ./api.env
        format: raw
    depends_on:
      postgres:
        condition: service_healthy
    healthcheck:
      test:
        [
          CMD,
          node,
          -e,
          "try{process.exit(Date.now()-require('fs').statSync('/tmp/mujez-meta-heartbeat').mtimeMs<120000?0:1)}catch{process.exit(1)}",
        ]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 20s
    logging: *logging
"""
    anchor = '\n  maintenance:\n'
    if anchor not in s:
        raise SystemExit('production compose maintenance block not found')
    p.write_text(s.replace(anchor, '\n' + block + '  maintenance:\n', 1))
PY
# Connection pooling (PgBouncer): added once, like push-worker/meta-worker
# above. api and the six workers then wait for it before starting; their
# DATABASE_URL/PLATFORM_DATABASE_URL are flipped to it as a separate,
# manual, coordinated step directly on the server (see deploy/staging's
# validate-env.py for why that can't go through a normal deploy).
python3 - "$candidate/compose.yaml" <<'PY'
import re
from pathlib import Path

p = Path(__import__('sys').argv[1])
s = p.read_text()

if '\n  pgbouncer:\n' not in s:
    block = """  pgbouncer:
    build:
      context: ./pgbouncer
    restart: unless-stopped
    env_file:
      - path: ./api.env
        format: raw
    depends_on:
      postgres:
        condition: service_healthy
    healthcheck:
      test: [CMD-SHELL, "nc -z 127.0.0.1 6432"]
      interval: 10s
      timeout: 5s
      retries: 10
      start_period: 10s
    logging: *logging
"""
    anchor = '\n  api:\n'
    if anchor not in s:
        raise SystemExit('production compose api block not found')
    s = s.replace(anchor, '\n' + block + '  api:\n', 1)

api_old = "    depends_on:\n      postgres:\n        condition: service_healthy\n      redis:\n        condition: service_healthy\n    healthcheck:"
api_new = "    depends_on:\n      postgres:\n        condition: service_healthy\n      redis:\n        condition: service_healthy\n      pgbouncer:\n        condition: service_healthy\n    healthcheck:"
if api_old in s:
    s = s.replace(api_old, api_new, 1)

worker_pattern = re.compile(
    r"(    depends_on:\n      postgres:\n        condition: service_healthy\n)(    healthcheck:\n      test:\n        \[\n          CMD,\n          node,)"
)
s = worker_pattern.sub(r"\1      pgbouncer:\n        condition: service_healthy\n\2", s)

p.write_text(s)
PY
install -m 600 "$active/.env" "$candidate/.env"
install -m 600 "$active/admin.env" "$candidate/admin.env"
install -m 600 "$active/api.env" "$candidate/api.env"
if [[ -s "$incoming/gemini.env" ]]; then
  sed -i '/^GEMINI_API_KEY=/d;/^GEMINI_TRANSCRIBE_MODEL=/d;/^SENTRY_DSN=/d' "$candidate/api.env"
  cat "$incoming/gemini.env" >> "$candidate/api.env"
fi
sed -i '/^API_IMAGE=/d' "$candidate/.env"
printf 'API_IMAGE=mujez-production-api:%s\n' "$release_id" >> "$candidate/.env"
dc() { docker compose --project-directory "$candidate" -f "$candidate/compose.yaml" "$@"; }
old_dc() { docker compose --project-directory "$active" -f "$active/compose.yaml" "$@"; }
dc config --quiet
dc build api pgbouncer
docker run --rm \
  --env-file "$candidate/api.env" \
  --env-file "$candidate/admin.env" \
  --env-file /opt/mujez-production/shared/welcome-mail.env \
  -v /opt/mujez-mail/secrets/smtp:/run/mujez-mail-smtp:ro \
  "mujez-production-api:$release_id" \
  node --input-type=module -e "import {parseEnvironment} from './dist/config/env.js'; import {OwnerWelcomeService} from './dist/modules/identity/welcome/welcome.service.js'; new OwnerWelcomeService(parseEnvironment(process.env)).ready(); console.log('Application environment validated')"
backup_dir="$(dirname "$backend_path")/backups"
install -d -m 700 "$backup_dir"
old_dc exec -T postgres pg_dump -U mujez_owner -d mujez -Fc > "$backup_dir/$release_id.dump"
test -s "$backup_dir/$release_id.dump"
dc run --rm -T --interactive=false maintenance node scripts/migrate.mjs
dc run --rm -T --interactive=false maintenance node scripts/migrate-r2-files.mjs
if ! dc up -d --no-build --wait --wait-timeout 120 pgbouncer api routing-worker mail-worker finance-worker push-worker meta-worker cold-import-worker; then
  dc stop cold-import-worker meta-worker push-worker finance-worker mail-worker routing-worker || true
  if old_dc config --services | grep -qx 'cold-import-worker'; then
    old_dc up -d --no-build --force-recreate --wait --wait-timeout 120 api routing-worker mail-worker finance-worker push-worker meta-worker cold-import-worker
  elif old_dc config --services | grep -qx 'meta-worker'; then
    old_dc up -d --no-build --force-recreate --wait --wait-timeout 120 api routing-worker mail-worker finance-worker push-worker meta-worker
  elif old_dc config --services | grep -qx 'push-worker'; then
    old_dc up -d --no-build --force-recreate --wait --wait-timeout 120 api routing-worker mail-worker finance-worker push-worker
  else
    old_dc up -d --no-build --force-recreate --wait --wait-timeout 120 api routing-worker mail-worker finance-worker
  fi
  exit 1
fi
if [[ ! -L "$backend_path" ]]; then mv "$backend_path" "$backend_path-releases/initial-$release_id"; fi
ln -s "$release" "$backend_path-next-$release_id"
mv -Tf "$backend_path-next-$release_id" "$backend_path"
echo "Production backend release $release_id deployed and ready"
