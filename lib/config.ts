// One description of every Collabute backend process, shared by the CDK stacks
// (PROD on ECS Fargate, DEV on one EC2 host) and the SSM seeding script.

export const REGION = "us-east-1"
export const ACCOUNT = "529710251156"

export type EnvName = "prod" | "dev"

// Docker images, one per service repo. Several processes share an image.
export const IMAGES = {
  gateway: { ecr: "collabute/gateway", repo: "collabute/collabute-gateway", prodBranch: "main" },
  meeting: { ecr: "collabute/meeting-service", repo: "collabute/collabute-meeting-service", prodBranch: "master" },
  task: { ecr: "collabute/task-management-service", repo: "collabute/collabute-task-management-service", prodBranch: "main" },
  communication: { ecr: "collabute/communication-service", repo: "collabute/collabute-communication-service", prodBranch: "master" },
} as const

export type ImageId = keyof typeof IMAGES

/** Moving ECR tag of the image PROD runs. Task definitions pin its digest (see image-digests.ts). */
export const PROD_IMAGE_TAG = "prod"

/** ECS task definition family of a PROD process. */
export function prodTaskFamily(processId: string): string {
  return `collabute-prod-${processId}`
}

type Sizing = { cpu: number; memoryMiB: number }

export type ProcessDef = {
  /** SSM path segment and container/compose name. */
  id: string
  image: ImageId
  /** Overrides the image CMD. Unset keeps the Dockerfile CMD. */
  command?: string[]
  /** HTTP port; unset for workers and crons. */
  port?: number
  healthPath?: string
  /** Public hostname prefix: `${host}.collabute.ai` (prod) / `${host}-dev.collabute.ai` (dev). */
  publicHost?: string
  /** Cron expression (UTC) for run-to-completion jobs. */
  schedule?: string
  prod: Sizing & { count: number }
  /** Seconds to wait before ALB health checks count (gateway migrates on boot). */
  healthGraceSeconds?: number
  /** SSM keys without which the process can't do anything; PROD runs 0 tasks until they exist. */
  requiresSsm?: string[]
}

export const PROCESSES: ProcessDef[] = [
  {
    id: "gateway",
    image: "gateway",
    command: ["sh", "scripts/start.sh"],
    port: 8080,
    healthPath: "/healthz",
    publicHost: "api",
    prod: { cpu: 512, memoryMiB: 1024, count: 2 },
    healthGraceSeconds: 300,
  },
  {
    id: "cron",
    image: "gateway",
    command: ["node", "dist/jobs/cron-runner.job.js"],
    schedule: "*/15 * * * ? *",
    prod: { cpu: 256, memoryMiB: 1024, count: 0 },
  },
  {
    id: "meeting-service",
    image: "meeting",
    command: ["node", "dist/src/main.js"],
    port: 3001,
    healthPath: "/healthz",
    publicHost: "meeting-api",
    prod: { cpu: 512, memoryMiB: 1024, count: 2 },
  },
  {
    id: "meeting-cron",
    image: "meeting",
    command: ["node", "dist/src/jobs/cron-runner.job.js"],
    schedule: "*/5 * * * ? *",
    prod: { cpu: 256, memoryMiB: 512, count: 0 },
  },
  {
    id: "task-management",
    image: "task",
    command: ["node", "dist/src/main.js"],
    port: 3004,
    healthPath: "/health",
    publicHost: "tasks-api",
    prod: { cpu: 256, memoryMiB: 512, count: 1 },
  },
  {
    id: "communication",
    image: "communication",
    command: ["node", "dist/main.js"],
    port: 3003,
    healthPath: "/health",
    publicHost: "comms-api",
    prod: { cpu: 256, memoryMiB: 512, count: 1 },
  },
  {
    id: "imessage-worker",
    image: "communication",
    command: ["node", "dist/imessage/imessage.worker.js"],
    prod: { cpu: 256, memoryMiB: 512, count: 1 },
    requiresSsm: ["PHOTON_PROJECT_SECRET"], // exits immediately without Photon credentials
  },
]

/**
 * Object storage, one bucket per env. Names match the buckets they
 * replace: the gateway stores `s3://<bucket>/...` on HubDocument nodes and in
 * feedback_items.file_urls and checks the bucket on read, so keeping the name
 * avoids rewriting data.
 */
export const FILES_BUCKET: Record<EnvName, string> = {
  prod: "collabute-files-jz2lqr2rc",
  dev: "documents-2fnk9s72zuezyne",
}

export const DOMAIN = "collabute.ai"

/** Receives CloudWatch alarms and GuardDuty findings. */
export const ALERT_EMAIL = "behrooz@collabute.com"
/** SNS topic that emails ALERT_EMAIL. CollabuteProd creates it; DEV alarms use it too. */
export const ALERTS_TOPIC = "collabute-prod-alerts"
/** Account-wide log bucket for S3 access logs and VPC flow logs of both envs. CollabuteProd creates it. */
export const LOG_BUCKET = `collabute-logs-${ACCOUNT}`

/** Region of the files bucket replicas (CollabuteReplica). */
export const REPLICA_REGION = "us-west-2"

export function replicaBucketName(env: EnvName): string {
  return `${FILES_BUCKET[env]}-usw2`
}

export function publicHostname(env: EnvName, host: string): string {
  return env === "prod" ? `${host}.${DOMAIN}` : `${host}-dev.${DOMAIN}`
}

/** Private DNS namespace for service-to-service calls in PROD (Cloud Map). */
export const PROD_NAMESPACE = "prod.collabute.internal"

/** Internal base URL of an HTTP process, as other processes should call it. */
export function internalUrl(env: EnvName, id: string): string {
  const p = PROCESSES.find((x) => x.id === id)
  if (!p?.port) throw new Error(`${id} has no port`)
  return env === "prod" ? `http://${id}.${PROD_NAMESPACE}:${p.port}` : `http://${id}:${p.port}`
}

/**
 * Env vars owned by the infrastructure, set in code rather than SSM so they
 * can't drift from the actual topology. Every process gets all of them.
 */
export function infraEnv(env: EnvName, redisUrl: string): Record<string, string> {
  return {
    INNGEST_BASE_URL: inngestUrl(env),
    INNGEST_DEV: "0",
    REDIS_URL: redisUrl,
    API_GATEWAY_URL: internalUrl(env, "gateway"),
    MEETING_SERVICE_URL: internalUrl(env, "meeting-service"),
    MEETINGS_SERVICE_URL: internalUrl(env, "meeting-service"),
    TASK_SERVICE_URL: internalUrl(env, "task-management"),
    TASKS_SERVICE_URL: internalUrl(env, "task-management"),
    COMMUNICATION_SERVICE_URL: internalUrl(env, "communication"),
  }
}

/** SES configuration set the gateway sends with (open/click tracking, event publishing). */
export function sesConfigurationSetName(env: EnvName): string {
  return `collabute-${env}`
}

/** SNS topic SES publishes sending events to; it delivers them to the gateway's webhook. */
export function sesEventsTopicName(env: EnvName): string {
  return `collabute-${env}-ses-events`
}

/**
 * Env vars owned by the infrastructure for processes built from one image,
 * set in code like infraEnv(). The gateway image sends email and receives SES events.
 */
export function imageEnv(env: EnvName, image: ImageId): Record<string, string> {
  if (image !== "gateway") return {}
  return {
    SES_CONFIGURATION_SET: sesConfigurationSetName(env),
    SES_EVENTS_TOPIC_ARN: `arn:aws:sns:${REGION}:${ACCOUNT}:${sesEventsTopicName(env)}`,
  }
}

/** Keys never read from SSM: provided by infraEnv()/imageEnv()/PORT, or legacy Redis settings. */
export const INFRA_OWNED_KEYS = new Set([
  "PORT",
  "REDIS_URL",
  "REDIS_PUBLIC_URL",
  "REDIS_PASSWORD",
  "REDISHOST",
  "REDISPASSWORD",
  "REDISPORT",
  "REDISUSER",
  "API_GATEWAY_URL",
  "MEETING_SERVICE_URL",
  "MEETINGS_SERVICE_URL",
  "TASK_SERVICE_URL",
  "TASKS_SERVICE_URL",
  "COMMUNICATION_SERVICE_URL",
  "SES_CONFIGURATION_SET",
  "SES_EVENTS_TOPIC_ARN",
])

/** INFRA_OWNED_KEYS plus the Inngest wiring, which points at our own Inngest server in both envs. */
export function infraOwnedKeys(_env: EnvName): Set<string> {
  return new Set([...INFRA_OWNED_KEYS, "INNGEST_BASE_URL", "INNGEST_DEV", "INNGEST_SERVE_HOST", "INNGEST_SERVE_ORIGIN", "INNGEST_SERVE_PATH"])
}

/**
 * Self-hosted Inngest in both envs. Private: PROD apps reach it through Cloud
 * Map, DEV apps through the compose network, and the dashboard is opened with
 * an SSM port forward. Its env lives under /collabute/<env>/inngest/ (keys;
 * PROD also INNGEST_POSTGRES_URI, DEV keeps state in SQLite and Valkey db 1).
 */
export const INNGEST = {
  id: "inngest",
  image: "inngest/inngest:v1.46.0",
  port: 8288,
  cpu: 512,
  memoryMiB: 1024,
  /** Seconds between re-syncs of every app's functions (picks up redeploys). */
  pollIntervalSeconds: 60,
}
export const INNGEST_INTERNAL_URL = `http://${INNGEST.id}.${PROD_NAMESPACE}:${INNGEST.port}`

export function inngestUrl(env: EnvName): string {
  return env === "prod" ? INNGEST_INTERNAL_URL : `http://${INNGEST.id}:${INNGEST.port}`
}

/** Serve endpoints the Inngest server syncs, by process id. */
export const INNGEST_SERVE_PATHS: Record<string, string> = {
  gateway: "/api/inngest-gateway",
  "meeting-service": "/api/inngest",
  "task-management": "/inngest",
  communication: "/inngest",
}

export function ssmPrefix(env: EnvName, processId: string): string {
  return `/collabute/${env}/${processId}/`
}
