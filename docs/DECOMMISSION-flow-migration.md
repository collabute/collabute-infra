# Decommission after the Flow migration reaches PROD

Status: **blocked. Do not remove anything yet.** This was decided on 2026-10-28.

Collabute is becoming an individual, voice-first product. Flow, the voice agent, now pulls from and acts on third-party tools itself. It uses each vendor's remote MCP server, and each user authorizes it on the gateway. Nothing comes in anymore: no webhooks, no ticket sync and no Slack channel monitors.

Because of that, the services below are being retired. **They stay running in DEV and PROD until every Flow change is live in PROD.** An agent preparing or merging the release PRs (`develop` → the PROD branch) for this work uses this file to remove them safely, after it confirms each precondition.

## What gets removed

| Resource | Where it lives |
| --- | --- |
| `task-management` ECS service (`tasks-api.collabute.ai`) | `lib/config.ts` processes, `lib/prod-stack.ts` |
| `communication` ECS service (`comms-api.collabute.ai`) | same |
| ECR repos `collabute/task-management-service`, `collabute/communication-service`, and the deploy roles `collabute-deploy-task`, `collabute-deploy-communication` | `lib/shared-stack.ts`, `lib/config.ts` `IMAGES` |
| SSM prefixes `/collabute/{dev,prod}/task-management/*` and `/collabute/{dev,prod}/communication/*` | `lib/ssm-env.ts`, `scripts/ssm-secret.sh` |
| `TASK_SERVICE_URL` and `COMMUNICATION_SERVICE_URL` (and the plural forms) | `infraEnv()` in `lib/config.ts` |
| DNS records and ACM SANs for `tasks-api` and `comms-api`, both PROD and `-dev` | `prodCertificateArn` and the DNS setup |
| The DEV compose services for task and communication | `lib/dev-bundle.ts` |

**Memgraph is handled separately (2026-11-12).** The gateway moved the context graph to Postgres (collabute-gateway#257), and the `MemgraphFromNat` / `MemgraphFromDev` ingress rules are gone from the stacks. The Memgraph hosts are deleted by hand once the PROD copy is verified; this runbook no longer covers them.

**Not removed:** the `imessage-worker` process (iMessage stays in the product). It runs from the `communication` image today. It has to move to the gateway image, or get its own image, *before* the communication image and ECR repo go away.

## Preconditions (all must be true in PROD)

1. **Gateway is released with:**
   - per-user MCP connectors (Linear; Slack once our Slack app qualifies);
   - the per-user memory store;
   - notifications, including the agent "notify user" path.
2. *(Done separately: Memgraph, see above.)*
3. **meeting-service is released with no calls left to the task and comms services.**
   - Check: `rg -n "TASK_SERVICE_URL|COMMUNICATION_SERVICE_URL|TaskServiceClient|CommunicationServiceClient"` returns nothing.
4. **Gateway `src/edge/routing/config/routes.json` has no routes left with `"service": "task"` or `"service": "communication"`.**
   - The gateway also stops reading `TASK_SERVICE_URL` and `COMMUNICATION_SERVICE_URL`.
5. **The desktop release that drops the old Tasks, Teams, Jira and Slack-sync UI is the minimum supported version.** Older apps call the removed routes, so either:
   - force-update them; or
   - accept the 404s for anyone who hasn't updated.
6. **`imessage-worker` no longer runs from the `communication` image.**
7. **CloudWatch:** look at the last 7 days of the `task-management` and `communication` PROD target groups. Requests should be at or near zero, apart from health checks.

## Order of removal

1. Scale `task-management` and `communication` to `count: 0` in PROD. Deploy and watch errors for 24 hours.
2. Delete the processes, URLs, DNS, cert SANs, SSM prefixes, ECR repos and deploy roles in one infra PR. Then run `cdk diff`, and attach its output to the PR.
3. Archive the `collabute-task-management-service` and `collabute-communication-service` GitHub repos. Don't delete them.

If any precondition fails, stop and tell the user. Don't remove part of the set.
