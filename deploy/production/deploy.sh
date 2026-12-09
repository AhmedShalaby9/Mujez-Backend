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
cp "$active/compose.yaml" "$candidate/compose.yaml"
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
install -m 600 "$active/.env" "$candidate/.env"
install -m 600 "$active/admin.env" "$candidate/admin.env"
install -m 600 "$active/api.env" "$candidate/api.env"
if [[ -s "$incoming/gemini.env" ]]; then
  sed -i '/^GEMINI_API_KEY=/d;/^GEMINI_TRANSCRIBE_MODEL=/d' "$candidate/api.env"
  cat "$incoming/gemini.env" >> "$candidate/api.env"
fi
sed -i '/^API_IMAGE=/d' "$candidate/.env"
printf 'API_IMAGE=mujez-production-api:%s\n' "$release_id" >> "$candidate/.env"
dc() { docker compose --project-directory "$candidate" -f "$candidate/compose.yaml" "$@"; }
old_dc() { docker compose --project-directory "$active" -f "$active/compose.yaml" "$@"; }
dc config --quiet
dc build api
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
if ! dc up -d --no-build --wait --wait-timeout 120 api routing-worker mail-worker finance-worker; then
  dc stop finance-worker mail-worker routing-worker || true
  old_dc up -d --no-build --force-recreate --wait --wait-timeout 120 api routing-worker mail-worker finance-worker
  exit 1
fi
if [[ ! -L "$backend_path" ]]; then mv "$backend_path" "$backend_path-releases/initial-$release_id"; fi
ln -s "$release" "$backend_path-next-$release_id"
mv -Tf "$backend_path-next-$release_id" "$backend_path"
echo "Production backend release $release_id deployed and ready"
