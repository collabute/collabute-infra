#!/usr/bin/env bash
# Store one rotated secret as a SecureString for every process that uses it.
#
#   pbpaste | scripts/ssm-secret.sh prod STRIPE_SECRET_KEY            # processes from docs/SECRETS-TODO.md
#   pbpaste | scripts/ssm-secret.sh prod DATABASE_URL meeting-service,meeting-cron # one group of a "separate values" key
#   scripts/ssm-secret.sh prod INTERNAL_SERVICE_KEY --generate        # random 32-byte hex value
#   scripts/ssm-secret.sh prod GITHUB_APP_PRIVATE_KEY --file key.pem
#
# The value is read from stdin (or --file / --generate) and never printed.
# Prints a short fingerprint per process so you can check every copy matches.
set -euo pipefail

REGION=us-east-1
env="${1:?env: prod}"
key="${2:?KEY}"
shift 2

source_mode=stdin
file=""
procs=""
while [ $# -gt 0 ]; do
  case "$1" in
    --generate) source_mode=generate ;;
    --file) source_mode=file; file="${2:?--file needs a path}"; shift ;;
    *) procs="$1" ;;
  esac
  shift
done

case "$env" in prod) ;; *) echo "env must be prod (DEV was removed)" >&2; exit 1 ;; esac

todo="$(dirname "$0")/../docs/SECRETS-TODO.md"
if [ -z "$procs" ]; then
  section=$(echo "$env" | tr '[:lower:]' '[:upper:]')
  row=$(awk -v s="## $section" '$0==s{f=1;next} /^## /{f=0} f' "$todo" | grep -F "| \`$key\` |" || true)
  [ -n "$row" ] || { echo "$key is not listed for $env in docs/SECRETS-TODO.md; pass the processes explicitly" >&2; exit 1; }
  if echo "$row" | grep -q "separate values"; then
    echo "$key has separate values per group in $env; pass one group's processes explicitly:" >&2
    echo "$row" | cut -d'|' -f3 >&2
    exit 1
  fi
  procs=$(echo "$row" | cut -d'|' -f3 | tr -d ' ')
fi

case "$source_mode" in
  generate) value=$(openssl rand -hex 32) ;;
  file) value=$(cat "$file") ;;
  stdin) value=$(cat) ;;
esac
[ -n "$value" ] || { echo "empty value, nothing written" >&2; exit 1; }

fp=$(printf '%s' "$value" | shasum -a 256 | cut -c1-8)
for p in ${procs//,/ }; do
  aws ssm put-parameter --region "$REGION" --name "/collabute/$env/$p/$key" \
    --type SecureString --overwrite --value "$value" >/dev/null
  stored=$(aws ssm get-parameter --region "$REGION" --name "/collabute/$env/$p/$key" --with-decryption \
    --query Parameter.Value --output json | python3 -I -c 'import json,sys,hashlib;print(hashlib.sha256(json.load(sys.stdin).encode()).hexdigest()[:8])')
  echo "$env/$p/$key  #$stored $([ "$stored" = "$fp" ] && echo ok || echo MISMATCH)"
done
unset value
