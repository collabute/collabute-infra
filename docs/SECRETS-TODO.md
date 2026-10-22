# Secrets to set in SSM

Secrets per environment and the processes that read each one. Every value below must be
a **newly rotated** value. Set each one with `scripts/ssm-secret.sh` (reads the value from stdin or the
clipboard, writes a SecureString to every listed process).

Notes per key:
- **separate values**: different processes use different values. Set each group on its own.
- **same as PROD**: DEV used the identical value. Give DEV its own value this time.

Not needed on AWS: `S3_ACCESS_KEY`/`S3_SECRET_KEY` (gateway) and `S3_ARTIFACTS_ACCESS_KEY`/`S3_ARTIFACTS_SECRET_KEY`
(meeting-service). Storage is S3 in this account, reached with the ECS task role / DEV host role.

## Already rotated and stored

| Key | Where | Rotated on |
|---|---|---|
| `GRAPH_DB_PASSWORD` | prod + dev: gateway, cron | 2026-10-22 (new Memgraph user `gateway_20261022`) |
| `GITHUB_APP_WEBHOOK_SECRET` | prod + dev: gateway | 2026-10-22 |
| `GITHUB_APP_PRIVATE_KEY` | prod + dev: gateway | 2026-10-22 (delete the old key in GitHub) |
| `GOOGLE_CLIENT_SECRET` | prod: gateway, cron (client `23692612431-g3ks...`); dev: gateway, cron (client `...vvo5...`) | 2026-10-22, old secrets disabled |
| `GOOGLE_WEB_CLIENT_SECRET` | prod + dev: gateway (client `...6tj7...`, also WorkOS Google sign-in) | 2026-10-22, WorkOS updated, old secret disabled |
| `GOOGLE_CALENDAR_WEB_CLIENT_SECRET` | dev: gateway | 2026-10-22, old secret disabled |
| `GOOGLE_GMAIL_WEB_CLIENT_SECRET` | dev: gateway | 2026-10-22, old secret disabled |
| `DATABASE_URL`, `DATABASE_AUDIT_URL`, `MIGRATION_DATABASE_URL` | prod: per-service Neon roles (`collabute_*_runtime`, `collabute_migration_audit`) reset 2026-10-22, owner for migrations; dev: owner | 2026-10-22 |
| `STRIPE_SECRET_KEY`, `WORKOS_API_KEY`, `WORKOS_ACTIONS_SECRET`, `GITHUB_APP_CLIENT_SECRET` | prod | 2026-10-22 |
| `OPENAI_API_KEY` (+ gateway `OPENAI_KEY`), `OPENROUTER_API_KEY`, `DEEPGRAM_API_KEY`, `SONIOX_API_KEY`, `TAVILY_API_KEY`, `AI_GATEWAY_API_KEY` (+ `VERCEL_AI_GATEWAY_KEY`) | prod | 2026-10-22 |
| `RECALL_API_KEY`, `RECALL_WEBHOOK_SECRET`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`, `RESEND_API_KEY`, `NOTION_CLIENT_SECRET` | prod | 2026-10-22 |
| `LINEAR_CLIENT_SECRET` (main app) | prod: gateway, cron, task-management | 2026-10-22 |
| `POSTHOG_LIFECYCLE_WEBHOOK_SECRET` | prod: gateway (set the same value on the PostHog destination header) | 2026-10-22 |
| `INTERNAL_SERVICE_KEY`, `WORKOS_COOKIE_PASSWORD`, `EMAIL_PREFERENCE_TOKEN_SECRET` | prod + dev, generated (separate values per env) | 2026-10-22 |

| `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY` | prod: generated for the self-hosted server (+ `inngest/INNGEST_POSTGRES_URI`); DEV still needs keys from Inngest Cloud | 2026-10-22 |

| `LINEAR_WEBHOOK_SECRET`, `JIRA_CLIENT_SECRET` | prod: gateway, cron, task-management | 2026-10-22 |
| `CALENDLY_CLIENT_SECRET`, `CALENDLY_WEBHOOK_SIGNING_KEY` (+ new `CALENDLY_CLIENT_ID`) | prod: gateway; new Calendly app, old app deleted (its one connection must reconnect) | 2026-10-22 |
| `CALCOM_CLIENT_SECRET` | prod: gateway | 2026-10-22 |

| `ENCRYPTION_KEY` | prod: all 6 processes. 70 stored values re-encrypted in one transaction (63 columns, 6 `organization_integration_settings.config` paths) and verified | 2026-10-22 |
| `TOKEN_ENCRYPTION_KEY` | prod: communication, imessage-worker. `slack_workspaces.access_token` re-encrypted | 2026-10-22 |
| `MEETING_CAPTURE_PARTICIPANT_EMAIL_KEY_BASE64`, `_HMAC_SECRET` (`_KEY_VERSION` now `2`) | prod: meeting-service, meeting-cron. No rows held participant emails, nothing to migrate | 2026-10-22 |
| `CAPTURE_BOT_AUTHORITY_KEYS_JSON` (active key id `prod_20261022`) | prod: meeting-service, meeting-cron. All 41 old leases had expired | 2026-10-22 |
| `MCP_OAUTH_JWT_SECRET` | prod: gateway. New; MCP token hashes no longer fall back to `WORKOS_ACTIONS_SECRET` | 2026-10-22 |

Side effects to expect: the one iMessage connection must re-verify (its phone hash used the old `INTERNAL_SERVICE_KEY`), connected MCP clients must re-authorize, and the Slack bot token kept working through the re-encryption, so revoke it and reinstall the app.

Not needed: `GOOGLE_TOKEN_ENCRYPTION_KEY`, `JWT_SECRET` and `POSTGRES_PASSWORD` are not read by any service.

`communication/GOOGLE_CLIENT_SECRET` is a placeholder (`not-required-for-this-service`), stored as plain config.

## PROD

| Key | Processes | Note |
|---|---|---|
| `AI_GATEWAY_API_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication |  |
| `CALCOM_CLIENT_SECRET` | gateway |  |
| `CALENDLY_CLIENT_SECRET` | gateway |  |
| `CALENDLY_WEBHOOK_SIGNING_KEY` | gateway |  |
| `CAPTURE_BOT_AUTHORITY_KEYS_JSON` | meeting-service, meeting-cron |  |
| `DATABASE_AUDIT_URL` | gateway, cron |  |
| `DATABASE_URL` | gateway, cron **/** meeting-service, meeting-cron **/** task-management **/** communication, imessage-worker | separate values |
| `DEEPGRAM_API_KEY` | meeting-service, meeting-cron, task-management, communication |  |
| `EMAIL_PREFERENCE_TOKEN_SECRET` | gateway |  |
| `ENCRYPTION_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication |  |
| `GITHUB_APP_CLIENT_SECRET` | gateway |  |
| `GITHUB_APP_PRIVATE_KEY` | gateway |  |
| `GITHUB_APP_WEBHOOK_SECRET` | gateway |  |
| `GOOGLE_CLIENT_SECRET` | gateway, cron **/** communication | separate values |
| `GOOGLE_TOKEN_ENCRYPTION_KEY` | meeting-service, meeting-cron, task-management, communication |  |
| `GOOGLE_WEB_CLIENT_SECRET` | gateway |  |
| `GRAPH_DB_PASSWORD` | gateway, cron |  |
| `INNGEST_EVENT_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication |  |
| `INNGEST_SIGNING_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication |  |
| `INTERNAL_SERVICE_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication, imessage-worker |  |
| `JIRA_CLIENT_SECRET` | gateway, cron, task-management |  |
| `JWT_SECRET` | meeting-service, meeting-cron, task-management, communication |  |
| `LANGFUSE_SECRET_KEY` | gateway, cron |  |
| `LINEAR_CLIENT_SECRET` | gateway, cron, task-management **/** meeting-service, meeting-cron, communication | separate values |
| `LINEAR_WEBHOOK_SECRET` | gateway, cron, task-management |  |
| `MEETING_CAPTURE_PARTICIPANT_EMAIL_HMAC_SECRET` | meeting-service, meeting-cron |  |
| `MEETING_CAPTURE_PARTICIPANT_EMAIL_KEY_BASE64` | meeting-service, meeting-cron |  |
| `MICROSOFT_CLIENT_SECRET` | gateway |  |
| `MIGRATION_DATABASE_URL` | gateway |  |
| `NOTION_CLIENT_SECRET` | gateway |  |
| `OPENAI_API_KEY` | meeting-service, meeting-cron, task-management, communication |  |
| `OPENAI_KEY` | gateway |  |
| `OPENROUTER_API_KEY` | gateway, meeting-service, task-management, communication |  |
| `PHOTON_PROJECT_SECRET` | communication, imessage-worker |  |
| `POSTGRES_PASSWORD` | gateway, meeting-service, meeting-cron |  |
| `POSTHOG_LIFECYCLE_WEBHOOK_SECRET` | gateway |  |
| `RECALL_API_KEY` | meeting-service, meeting-cron |  |
| `RECALL_WEBHOOK_SECRET` | meeting-service, meeting-cron |  |
| `RESEND_API_KEY` | gateway, cron |  |
| `SLACK_CLIENT_SECRET` | gateway, cron, communication |  |
| `SLACK_SIGNING_SECRET` | gateway, cron, communication |  |
| `SONIOX_API_KEY` | meeting-service |  |
| `STRIPE_SECRET_KEY` | gateway, cron |  |
| `STRIPE_WEBHOOK_SECRET` | gateway **/** cron | separate values |
| `TAVILY_API_KEY` | meeting-service, meeting-cron |  |
| `TEAMS_APP_PASSWORD` | communication |  |
| `TEAMS_APP_SECRET` | communication |  |
| `TOKEN_ENCRYPTION_KEY` | communication **/** imessage-worker | separate values |
| `TYPESAFE_API_KEY` | gateway |  |
| `VERCEL_AI_GATEWAY_KEY` | meeting-service, meeting-cron |  |
| `VERCEL_CLIENT_SECRET` | gateway, cron |  |
| `WORKOS_ACTIONS_SECRET` | gateway, cron |  |
| `WORKOS_API_KEY` | gateway, cron, meeting-service **/** meeting-cron, task-management, communication | separate values |
| `WORKOS_COOKIE_PASSWORD` | gateway, cron, meeting-service, meeting-cron, task-management, communication |  |
| `WORKOS_WEBHOOK_SECRET` | gateway, cron |  |

Kept as empty strings, nothing to set unless you start using them:

- `GOOGLE_AI_API_KEY`: meeting-service, meeting-cron, task-management, communication
- `GOOGLE_CLIENT_SECRET`: meeting-service, meeting-cron, task-management
- `GROQ_API_KEY`: meeting-service, meeting-cron, task-management, communication
- `NEO4J_PASSWORD`: cron
- `S3_ACCESS_KEY`: meeting-service, meeting-cron, task-management, communication
- `S3_SECRET_KEY`: meeting-service, meeting-cron, task-management, communication
- `SLACK_CLIENT_SECRET`: meeting-service, meeting-cron, task-management
- `SLACK_SIGNING_SECRET`: meeting-service, meeting-cron, task-management

## DEV

| Key | Processes | Note |
|---|---|---|
| `AI_GATEWAY_API_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication | same as PROD |
| `CAPTURE_BOT_AUTHORITY_KEYS_JSON` | meeting-service, meeting-cron | same as PROD |
| `DATABASE_URL` | gateway, cron, meeting-service, meeting-cron, task-management, communication, imessage-worker |  |
| `DEEPGRAM_API_KEY` | meeting-service, meeting-cron, task-management, communication | same as PROD |
| `EMAIL_PREFERENCE_TOKEN_SECRET` | gateway | same as PROD |
| `ENCRYPTION_KEY` | gateway, cron, task-management | same as PROD |
| `GITHUB_APP_CLIENT_SECRET` | gateway | same as PROD |
| `GITHUB_APP_PRIVATE_KEY` | gateway | same as PROD |
| `GITHUB_APP_WEBHOOK_SECRET` | gateway | same as PROD |
| `GOOGLE_CALENDAR_WEB_CLIENT_SECRET` | gateway |  |
| `GOOGLE_CLIENT_SECRET` | gateway, cron **/** communication | separate values; same as PROD |
| `GOOGLE_GMAIL_WEB_CLIENT_SECRET` | gateway |  |
| `GOOGLE_TOKEN_ENCRYPTION_KEY` | meeting-service, meeting-cron, task-management, communication | same as PROD |
| `GOOGLE_WEB_CLIENT_SECRET` | gateway | same as PROD |
| `GRAPH_DB_PASSWORD` | gateway, cron |  |
| `INNGEST_EVENT_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication |  |
| `INNGEST_SIGNING_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication |  |
| `INTERNAL_SERVICE_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication, imessage-worker |  |
| `JWT_SECRET` | meeting-service, meeting-cron, task-management, communication | same as PROD |
| `LANGFUSE_SECRET_KEY` | gateway | same as PROD |
| `LINEAR_CLIENT_SECRET` | gateway, task-management **/** meeting-service, meeting-cron, communication | separate values; same as PROD |
| `LINEAR_WEBHOOK_SECRET` | gateway, task-management | same as PROD |
| `MEETING_CAPTURE_PARTICIPANT_EMAIL_HMAC_SECRET` | meeting-service, meeting-cron | same as PROD |
| `MEETING_CAPTURE_PARTICIPANT_EMAIL_KEY_BASE64` | meeting-service, meeting-cron | same as PROD |
| `MICROSOFT_CLIENT_SECRET` | gateway | same as PROD |
| `MIGRATION_DATABASE_URL` | gateway |  |
| `NOTION_CLIENT_SECRET` | gateway | same as PROD |
| `OPENAI_API_KEY` | meeting-service, meeting-cron, task-management, communication | same as PROD |
| `OPENROUTER_API_KEY` | gateway, meeting-service, task-management, communication | same as PROD |
| `PHOTON_PROJECT_SECRET` | communication, imessage-worker | same as PROD |
| `POSTGRES_PASSWORD` | gateway |  |
| `RECALL_API_KEY` | gateway, meeting-service, meeting-cron | same as PROD |
| `RECALL_WEBHOOK_SECRET` | gateway, meeting-service, meeting-cron | same as PROD |
| `RESEND_API_KEY` | gateway | same as PROD |
| `SLACK_CLIENT_SECRET` | gateway, communication | same as PROD |
| `SLACK_SIGNING_SECRET` | gateway, communication | same as PROD |
| `SONIOX_API_KEY` | meeting-service | same as PROD |
| `STRIPE_SECRET_KEY` | gateway, cron |  |
| `STRIPE_WEBHOOK_SECRET` | gateway, cron |  |
| `TAVILY_API_KEY` | meeting-service | same as PROD |
| `TEAMS_APP_PASSWORD` | communication | same as PROD |
| `TEAMS_APP_SECRET` | communication | same as PROD |
| `TOKEN_ENCRYPTION_KEY` | imessage-worker | same as PROD |
| `TYPESAFE_API_KEY` | gateway | same as PROD |
| `VERCEL_AI_GATEWAY_KEY` | meeting-service, meeting-cron | same as PROD |
| `WORKOS_ACTIONS_SECRET` | gateway, cron |  |
| `WORKOS_API_KEY` | gateway, cron, meeting-service, meeting-cron, task-management, communication | same as PROD |
| `WORKOS_COOKIE_PASSWORD` | gateway, cron, meeting-service, meeting-cron, task-management, communication | same as PROD |
| `WORKOS_WEBHOOK_SECRET` | gateway, cron | same as PROD |
| `XAI_API_KEY` | meeting-service, meeting-cron |  |

Kept as empty strings, nothing to set unless you start using them:

- `GOOGLE_AI_API_KEY`: cron, meeting-service, meeting-cron, task-management, communication
- `GOOGLE_CLIENT_SECRET`: meeting-service, meeting-cron, task-management
- `GROQ_API_KEY`: meeting-service, meeting-cron, task-management, communication
- `S3_ACCESS_KEY`: meeting-service, meeting-cron, task-management, communication
- `S3_SECRET_KEY`: meeting-service, meeting-cron, task-management, communication
- `SLACK_CLIENT_SECRET`: meeting-service, meeting-cron, task-management
- `SLACK_SIGNING_SECRET`: meeting-service, meeting-cron, task-management
