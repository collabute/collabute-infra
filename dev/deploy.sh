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

services=$(python3 - "$target" <<'EOF'
import json, sys
t = sys.argv[1]
procs = json.load(open("infra.json"))["processes"]
print(" ".join(p["id"] for p in procs if not p["scheduled"] and (t == "all" or p["image"] == t)))
EOF
)
scheduled=$(python3 - "$target" <<'EOF'
import json, sys
t = sys.argv[1]
procs = json.load(open("infra.json"))["processes"]
print(" ".join(p["id"] for p in procs if p["scheduled"] and (t == "all" or p["image"] == t)))
EOF
)

compose="docker compose -f compose.yml -f compose.env.yml"
# An image that hasn't been built yet shouldn't block the others.
for s in $services $scheduled; do $compose --profile cron pull -q "$s" || echo "WARN: no image for $s yet"; done
$compose up -d redis caddy
for s in $services; do
  if docker image inspect "$($compose config --images "$s" 2>/dev/null | head -1)" >/dev/null 2>&1; then
    $compose up -d --no-deps "$s"
  fi
done
# Picks up a changed Caddyfile without dropping connections.
$compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
docker image prune -f >/dev/null
$compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}'
