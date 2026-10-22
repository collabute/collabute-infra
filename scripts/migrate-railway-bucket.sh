#!/usr/bin/env bash
# Copy every object from a Railway Storage Bucket into the AWS bucket of the
# same name, then compare object counts and total bytes.
#
#   scripts/migrate-railway-bucket.sh prod     # Railway "collabute-files" -> s3://collabute-files-jz2lqr2rc
#   scripts/migrate-railway-bucket.sh dev      # Railway "documents"       -> s3://documents-2fnk9s72zuezyne
#
# Needs: railway CLI logged in, run from a directory linked to the Collabute
# Railway project (e.g. ../collabute-gateway); AWS CLI logged in to the target
# account. Safe to rerun: `aws s3 sync` only copies new or changed objects.
# Objects are staged in a private temp dir that is removed afterwards.
set -euo pipefail

env="${1:?env: prod|dev}"
case "$env" in
  prod) railway_env=PROD; railway_bucket=collabute-files; bucket=collabute-files-jz2lqr2rc ;;
  dev) railway_env=DEV; railway_bucket=documents; bucket=documents-2fnk9s72zuezyne ;;
  *) echo "env must be prod or dev" >&2; exit 1 ;;
esac

creds=$(railway bucket credentials -b "$railway_bucket" -e "$railway_env" --json)
src_endpoint=$(printf '%s' "$creds" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["endpoint"])')
src_bucket=$(printf '%s' "$creds" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["bucketName"])')
[ "$src_bucket" = "$bucket" ] || { echo "Railway bucket is $src_bucket, expected $bucket" >&2; exit 1; }

# Source credentials only live in this subshell's environment.
src() {
  eval "$(printf '%s' "$creds" | python3 -I -c '
import json, shlex, sys
d = json.load(sys.stdin)
print("export AWS_ACCESS_KEY_ID=" + shlex.quote(d["accessKeyId"]) + " AWS_SECRET_ACCESS_KEY=" + shlex.quote(d["secretAccessKey"]))')"
  unset AWS_SESSION_TOKEN AWS_PROFILE
  AWS_REGION=auto aws --endpoint-url "$src_endpoint" "$@"
}

summary() { tail -2 | awk '/Total Objects/{o=$3} /Total Size/{s=$3} END{print o+0, s+0}'; }

stage=$(mktemp -d)
chmod 700 "$stage"
trap 'rm -rf "$stage"' EXIT

echo "listing source s3://$bucket on $src_endpoint"
listing=$( (src s3 ls "s3://$bucket" --recursive --summarize) ) || {
  echo "cannot read the Railway bucket (credentials revoked and not reissued yet?)" >&2
  exit 1
}
read -r src_objects src_bytes < <(printf '%s\n' "$listing" | summary)
echo "source: $src_objects objects, $src_bytes bytes"

echo "downloading"
(src s3 sync "s3://$bucket" "$stage" --only-show-errors)
echo "uploading to AWS"
aws s3 sync "$stage" "s3://$bucket" --region us-east-1 --only-show-errors

listing=$(aws s3 ls "s3://$bucket" --recursive --summarize --region us-east-1)
read -r dst_objects dst_bytes < <(printf '%s\n' "$listing" | summary)
echo "target: $dst_objects objects, $dst_bytes bytes"
if [ "$src_objects" = "$dst_objects" ] && [ "$src_bytes" = "$dst_bytes" ]; then
  echo "OK: s3://$bucket matches the Railway bucket"
else
  echo "MISMATCH: compare the listings before switching traffic" >&2
  exit 1
fi
