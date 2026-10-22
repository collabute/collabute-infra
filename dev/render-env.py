#!/usr/bin/env python3
"""Render compose.env.yml from SSM /collabute/dev/<process>/ on the DEV host.

Each process gets its SSM parameters plus the infra-owned values from
infra.json (service URLs, REDIS_URL, PORT, Inngest wiring). The Inngest server
gets /collabute/dev/inngest/ plus its static settings. The output is JSON, which compose
reads as YAML; `$` is doubled so compose doesn't interpolate secret values.
"""
import json
import os
import subprocess

EMPTY_SENTINEL = "__EMPTY__"
here = os.path.dirname(os.path.abspath(__file__))
infra = json.load(open(os.path.join(here, "infra.json")))
owned = set(infra["infraOwnedKeys"])


def params(path):
    out = subprocess.run(
        ["aws", "ssm", "get-parameters-by-path", "--region", infra["region"], "--path", path,
         "--with-decryption", "--output", "json"],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out).get("Parameters", [])


services = {}
for proc in infra["processes"]:
    prefix = f"/collabute/dev/{proc['id']}/"
    env = {}
    for p in params(prefix):
        key = p["Name"][len(prefix):]
        if key in owned:
            continue
        env[key] = "" if p["Type"] == "String" and p["Value"] == EMPTY_SENTINEL else p["Value"]
    env.update(infra["infraEnv"])
    env.update(proc.get("env", {}))
    if proc["port"]:
        env["PORT"] = str(proc["port"])
    services[proc["id"]] = {"environment": {k: v.replace("$", "$$") for k, v in env.items()}}

# The Inngest server: its keys from SSM plus the static settings in infra.json.
inngest_env = {p["Name"].rsplit("/", 1)[1]: p["Value"] for p in params("/collabute/dev/inngest/")}
inngest_env.update(infra["inngest"]["env"])
services["inngest"] = {"environment": {k: v.replace("$", "$$") for k, v in inngest_env.items()}}

target = os.path.join(here, "compose.env.yml")
fd = os.open(target + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump({"services": services}, f, indent=1)
os.replace(target + ".tmp", target)
print(f"rendered env for {len(services)} processes")
