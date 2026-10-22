#!/bin/bash
# Runs on the DEV host (via /usr/local/bin/collabute-deploy, after the latest
# bundle is unpacked into /opt/collabute).
#
#   deploy.sh all            refresh env, pull every image, restart everything
#   deploy.sh <image-id>     same, limited to processes built from that image
#                            (gateway | meeting | task | communication)
set -euo pipefail
cd /opt/collabute

target="${1:-all}"
region=$(python3 -c 'import json;print(json.load(open("infra.json"))["region"])')
registry=$(python3 -c 'import json;print(json.load(open("infra.json"))["registry"])')

python3 render-env.py

# Cron timers for scheduled processes.
install -m 0644 systemd/* /etc/systemd/system/
systemctl daemon-reload
for t in systemd/*.timer; do systemctl enable --now "$(basename "$t")" >/dev/null; done

aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry" >/dev/null

# "<id> <image-ref> <scheduled 0|1>" for each process built from the target image.
mapfile -t rows < <(python3 - "$target" <<'PY'
import json, sys
t = sys.argv[1]
for p in json.load(open("infra.json"))["processes"]:
    if t == "all" or p["image"] == t:
        print(p["id"], p["imageRef"], int(p["scheduled"]))
PY
)
[ ${#rows[@]} -gt 0 ] || { echo "no processes for image '$target'" >&2; exit 1; }

compose="docker compose -f compose.yml -f compose.env.yml"
$compose up -d redis caddy inngest

missing=0
for row in "${rows[@]}"; do
  read -r id ref scheduled <<<"$row"
  # An image that hasn't been built yet shouldn't block the others.
  docker pull -q "$ref" >/dev/null 2>&1 || true
  if ! docker image inspect "$ref" >/dev/null 2>&1; then
    echo "WARN: $ref not in ECR yet, skipping $id"
    missing=$((missing + 1))
    continue
  fi
  # Scheduled processes only need the image; their systemd timer runs them.
  [ "$scheduled" = 1 ] || $compose up -d --no-deps "$id"
done

# Picks up a changed Caddyfile without dropping connections.
$compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
docker image prune -f >/dev/null
$compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}'
[ "$missing" -eq 0 ] || echo "$missing process(es) skipped: image not built yet"
