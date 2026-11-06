import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as ecr from "aws-cdk-lib/aws-ecr"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as elasticache from "aws-cdk-lib/aws-elasticache"
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2"
import * as iam from "aws-cdk-lib/aws-iam"
import * as logs from "aws-cdk-lib/aws-logs"
import * as scheduler from "aws-cdk-lib/aws-scheduler"
import * as servicediscovery from "aws-cdk-lib/aws-servicediscovery"
import type { Construct } from "constructs"
import {
  ACCOUNT,
  IMAGES,
  INNGEST,
  INNGEST_SERVE_PATHS,
  internalUrl,
  PROCESSES,
  PROD_NAMESPACE,
  REGION,
  infraEnv,
  publicHostname,
  type ProcessDef,
} from "./config.ts"
import { PROD_CLUSTER } from "./shared-stack.ts"
import { FilesBucket } from "./files-bucket.ts"
import { sesSendStatement } from "./ses.ts"
import type { ProcessEnv } from "./ssm-env.ts"

/** Security group of the Memgraph EC2 hosts (collabute-gateway/infra/aws/memgraph). */
const MEMGRAPH_SG = "sg-08a9aded18942cc48"

export type ProdStackProps = StackProps & {
  processEnv: Record<string, ProcessEnv>
  /** SSM-backed env of the self-hosted Inngest server (/collabute/prod/inngest/). */
  inngestEnv: ProcessEnv
  /** ACM certificate covering every public PROD hostname. */
  certificateArn: string
  /** false: create everything with 0 tasks and disabled schedules (secrets not in SSM yet). */
  servicesEnabled: boolean
}

export class ProdStack extends Stack {
  constructor(scope: Construct, id: string, props: ProdStackProps) {
    super(scope, id, props)

    // Network: one NAT gateway with our own Elastic IP, so every task leaves
    // through a single fixed address (Memgraph and Neon can allowlist it).
    const natEip = new ec2.CfnEIP(this, "NatEip", { tags: [{ key: "Name", value: "collabute-prod-nat" }] })
    const vpc = new ec2.Vpc(this, "Vpc", {
      vpcName: "collabute-prod",
      ipAddresses: ec2.IpAddresses.cidr("10.40.0.0/16"),
      maxAzs: 2,
      natGateways: 1,
      natGatewayProvider: ec2.NatProvider.gateway({ eipAllocationIds: [natEip.attrAllocationId] }),
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "private", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
      ],
    })

    const albSg = new ec2.SecurityGroup(this, "AlbSg", { vpc, description: "collabute prod ALB" })
    const tasksSg = new ec2.SecurityGroup(this, "TasksSg", { vpc, description: "collabute prod ECS tasks" })
    tasksSg.addIngressRule(albSg, ec2.Port.allTcp(), "ALB to services")
    tasksSg.addIngressRule(tasksSg, ec2.Port.allTcp(), "service to service")
    const redisSg = new ec2.SecurityGroup(this, "RedisSg", { vpc, description: "collabute prod Valkey" })
    redisSg.addIngressRule(tasksSg, ec2.Port.tcp(6379), "ECS tasks")

    new ec2.CfnSecurityGroupIngress(this, "MemgraphFromNat", {
      groupId: MEMGRAPH_SG,
      ipProtocol: "tcp",
      fromPort: 7687,
      toPort: 7687,
      cidrIp: `${natEip.attrPublicIp}/32`,
      description: "collabute prod ECS (NAT)",
    })

    // Valkey (Redis-compatible), TLS in transit, reachable only from tasks.
    const redisSubnets = new elasticache.CfnSubnetGroup(this, "RedisSubnets", {
      description: "collabute prod valkey",
      cacheSubnetGroupName: "collabute-prod",
      subnetIds: vpc.privateSubnets.map((s) => s.subnetId),
    })
    const redis = new elasticache.CfnReplicationGroup(this, "Redis", {
      replicationGroupId: "collabute-prod",
      replicationGroupDescription: "collabute prod",
      engine: "valkey",
      engineVersion: "8.0",
      cacheNodeType: "cache.t4g.micro",
      numCacheClusters: 1,
      automaticFailoverEnabled: false,
      transitEncryptionEnabled: true,
      atRestEncryptionEnabled: true,
      cacheSubnetGroupName: redisSubnets.ref,
      securityGroupIds: [redisSg.securityGroupId],
    })
    redis.addResourceDependency(redisSubnets)
    const redisUrl = `rediss://${redis.attrPrimaryEndPointAddress}:${redis.attrPrimaryEndPointPort}`

    const cluster = new ecs.Cluster(this, "Cluster", {
      clusterName: PROD_CLUSTER,
      vpc,
      defaultCloudMapNamespace: { name: PROD_NAMESPACE, type: servicediscovery.NamespaceType.DNS_PRIVATE, vpc },
    })

    // ECS pulls every env var from /collabute/prod/* at task start.
    const executionRole = new iam.Role(this, "ExecutionRole", {
      roleName: "collabute-prod-ecs-execution",
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AmazonECSTaskExecutionRolePolicy")],
    })
    executionRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameters"],
        resources: [`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/collabute/prod/*`],
      }),
    )
    executionRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: ["*"],
        conditions: { StringEquals: { "kms:ViaService": `ssm.${REGION}.amazonaws.com` } },
      }),
    )
    const taskRole = new iam.Role(this, "TaskRole", {
      roleName: "collabute-prod-ecs-task",
      assumedBy: new iam.ServicePrincipal("ecs-tasks.amazonaws.com"),
    })
    taskRole.addToPolicy(sesSendStatement())

    const files = new FilesBucket(this, "Files", "prod", [taskRole])

    // Self-hosted Inngest. Its queue gets its own Valkey so a backlog can't
    // evict app cache keys or locks.
    const inngestRedis = new elasticache.CfnReplicationGroup(this, "InngestRedis", {
      replicationGroupId: "collabute-prod-inngest",
      replicationGroupDescription: "collabute prod inngest queue",
      engine: "valkey",
      engineVersion: "8.0",
      cacheNodeType: "cache.t4g.micro",
      numCacheClusters: 1,
      automaticFailoverEnabled: false,
      transitEncryptionEnabled: true,
      atRestEncryptionEnabled: true,
      cacheSubnetGroupName: redisSubnets.ref,
      securityGroupIds: [redisSg.securityGroupId],
    })
    inngestRedis.addResourceDependency(redisSubnets)
    this.inngestService(cluster, tasksSg, executionRole, taskRole, props, `rediss://${inngestRedis.attrPrimaryEndPointAddress}:${inngestRedis.attrPrimaryEndPointPort}`)

    const alb = new elbv2.ApplicationLoadBalancer(this, "Alb", {
      loadBalancerName: "collabute-prod",
      vpc,
      internetFacing: true,
      securityGroup: albSg,
      // Chat SSE streams and MCP sessions stay open up to 15 minutes.
      idleTimeout: Duration.seconds(1000),
    })
    alb.addListener("Http", {
      port: 80,
      defaultAction: elbv2.ListenerAction.redirect({ protocol: "HTTPS", port: "443", permanent: true }),
    })
    const https = alb.addListener("Https", {
      port: 443,
      certificates: [elbv2.ListenerCertificate.fromArn(props.certificateArn)],
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      defaultAction: elbv2.ListenerAction.fixedResponse(404, { contentType: "text/plain", messageBody: "not found" }),
    })

    const schedulerRole = new iam.Role(this, "SchedulerRole", {
      roleName: "collabute-prod-scheduler",
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com"),
    })
    executionRole.grantPassRole(schedulerRole)
    taskRole.grantPassRole(schedulerRole)

    const env = infraEnv("prod", redisUrl)
    let priority = 10

    for (const proc of PROCESSES) {
      const taskDef = this.taskDefinition(proc, props.processEnv[proc.id], env, executionRole, taskRole)

      if (proc.schedule) {
        schedulerRole.addToPolicy(
          new iam.PolicyStatement({
            actions: ["ecs:RunTask"],
            resources: [`arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/${taskDef.family}:*`],
          }),
        )
        new scheduler.CfnSchedule(this, `Schedule-${proc.id}`, {
          name: `collabute-prod-${proc.id}`,
          scheduleExpression: `cron(${proc.schedule})`,
          scheduleExpressionTimezone: "UTC",
          flexibleTimeWindow: { mode: "OFF" },
          state: props.servicesEnabled ? "ENABLED" : "DISABLED",
          target: {
            arn: cluster.clusterArn,
            roleArn: schedulerRole.roleArn,
            // Jobs send emails/briefings; a blind retry could send twice.
            retryPolicy: { maximumRetryAttempts: 0 },
            ecsParameters: {
              taskDefinitionArn: taskDef.taskDefinitionArn,
              launchType: "FARGATE",
              platformVersion: "LATEST",
              taskCount: 1,
              networkConfiguration: {
                awsvpcConfiguration: {
                  subnets: vpc.privateSubnets.map((s) => s.subnetId),
                  securityGroups: [tasksSg.securityGroupId],
                  assignPublicIp: "DISABLED",
                },
              },
            },
          },
        })
        continue
      }

      const service = new ecs.FargateService(this, `Service-${proc.id}`, {
        serviceName: proc.id,
        cluster,
        taskDefinition: taskDef,
        desiredCount:
          props.servicesEnabled && (proc.requiresSsm ?? []).every((k) => k in props.processEnv[proc.id].fromSsm)
            ? proc.prod.count
            : 0,
        securityGroups: [tasksSg],
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
        assignPublicIp: false,
        minHealthyPercent: 100,
        maxHealthyPercent: 200,
        circuitBreaker: { rollback: true },
        enableExecuteCommand: true,
        healthCheckGracePeriod: proc.port ? Duration.seconds(proc.healthGraceSeconds ?? 60) : undefined,
        cloudMapOptions: proc.port
          ? { name: proc.id, dnsRecordType: servicediscovery.DnsRecordType.A, dnsTtl: Duration.seconds(10) }
          : undefined,
      })

      if (proc.port && proc.publicHost) {
        https.addTargets(`Target-${proc.id}`, {
          targetGroupName: `collabute-prod-${proc.id}`.slice(0, 32),
          priority: priority++,
          conditions: [elbv2.ListenerCondition.hostHeaders([publicHostname("prod", proc.publicHost)])],
          port: proc.port,
          protocol: elbv2.ApplicationProtocol.HTTP,
          targets: [service],
          deregistrationDelay: Duration.seconds(30),
          healthCheck: {
            path: proc.healthPath,
            healthyHttpCodes: "200",
            interval: Duration.seconds(15),
            healthyThresholdCount: 2,
            unhealthyThresholdCount: 3,
          },
        })
      }
    }

    new CfnOutput(this, "AlbDnsName", { value: alb.loadBalancerDnsName })
    new CfnOutput(this, "NatPublicIp", { value: natEip.attrPublicIp })
    new CfnOutput(this, "RedisEndpoint", { value: redis.attrPrimaryEndPointAddress })
    new CfnOutput(this, "FilesBucket", { value: files.bucket.bucketName })
  }

  private inngestService(
    cluster: ecs.Cluster,
    tasksSg: ec2.ISecurityGroup,
    executionRole: iam.IRole,
    taskRole: iam.IRole,
    props: ProdStackProps,
    redisUri: string,
  ): void {
    const taskDef = new ecs.FargateTaskDefinition(this, "Task-inngest", {
      family: "collabute-prod-inngest",
      cpu: INNGEST.cpu,
      memoryLimitMiB: INNGEST.memoryMiB,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      executionRole,
      taskRole,
    })
    const logGroup = new logs.LogGroup(this, "Logs-inngest", {
      logGroupName: "/collabute/prod/inngest",
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.RETAIN,
    })
    const sdkUrls = Object.entries(INNGEST_SERVE_PATHS).flatMap(([id, path]) => ["--sdk-url", `${internalUrl("prod", id)}${path}`])
    taskDef.addContainer("app", {
      image: ecs.ContainerImage.fromRegistry(INNGEST.image),
      command: ["inngest", "start", ...sdkUrls],
      environment: {
        INNGEST_HOST: "0.0.0.0",
        INNGEST_PORT: String(INNGEST.port),
        INNGEST_REDIS_URI: redisUri,
        INNGEST_POLL_INTERVAL: String(INNGEST.pollIntervalSeconds),
      },
      portMappings: [{ containerPort: INNGEST.port }],
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: INNGEST.id }),
      stopTimeout: Duration.seconds(30),
    })
    const secrets = Object.entries(props.inngestEnv.fromSsm).map(([name, param]) => ({
      Name: name,
      ValueFrom: `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${param}`,
    }))
    ;(taskDef.node.defaultChild as ecs.CfnTaskDefinition).addPropertyOverride("ContainerDefinitions.0.Secrets", secrets)

    new ecs.FargateService(this, "Service-inngest", {
      serviceName: INNGEST.id,
      cluster,
      taskDefinition: taskDef,
      desiredCount: props.servicesEnabled ? 1 : 0,
      securityGroups: [tasksSg],
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      assignPublicIp: false,
      // One server at a time: stop the old task before starting the new one.
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      circuitBreaker: { rollback: true },
      enableExecuteCommand: true, // dashboard via SSM port forwarding
      cloudMapOptions: { name: INNGEST.id, dnsRecordType: servicediscovery.DnsRecordType.A, dnsTtl: Duration.seconds(10) },
    })
  }

  private taskDefinition(
    proc: ProcessDef,
    procEnv: ProcessEnv,
    infra: Record<string, string>,
    executionRole: iam.IRole,
    taskRole: iam.IRole,
  ): ecs.FargateTaskDefinition {
    const taskDef = new ecs.FargateTaskDefinition(this, `Task-${proc.id}`, {
      family: `collabute-prod-${proc.id}`,
      cpu: proc.prod.cpu,
      memoryLimitMiB: proc.prod.memoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      executionRole,
      taskRole,
    })
    const logGroup = new logs.LogGroup(this, `Logs-${proc.id}`, {
      logGroupName: `/collabute/prod/${proc.id}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.RETAIN,
    })
    const repo = ecr.Repository.fromRepositoryName(this, `Image-${proc.id}`, IMAGES[proc.image].ecr)

    const environment: Record<string, string> = { ...infra }
    for (const key of procEnv.empty) environment[key] = ""
    if (proc.port) environment.PORT = String(proc.port)
    if (INNGEST_SERVE_PATHS[proc.id]) {
      // Apps advertise their internal URL, so the PROD Inngest server calls them inside the VPC.
      environment.INNGEST_SERVE_HOST = internalUrl("prod", proc.id)
      environment.INNGEST_SERVE_ORIGIN = internalUrl("prod", proc.id)
      environment.INNGEST_SERVE_PATH = INNGEST_SERVE_PATHS[proc.id]
    }
    if (proc.id === "gateway") environment.MIGRATION_ENVIRONMENT = "PROD" // check-migrations requires the audit DB URL in PROD

    taskDef.addContainer("app", {
      image: ecs.ContainerImage.fromEcrRepository(repo, "prod"),
      command: proc.command,
      environment,
      portMappings: proc.port ? [{ containerPort: proc.port }] : [],
      logging: ecs.LogDrivers.awsLogs({ logGroup, streamPrefix: proc.id }),
      stopTimeout: Duration.seconds(30), // meeting-service drains WebSockets for up to 25s
    })

    // Wire SSM parameters as ECS secrets by ARN. Done through the L1 property so
    // CDK doesn't add one IAM statement per parameter; the execution role
    // already reads /collabute/prod/*.
    const secrets = Object.entries(procEnv.fromSsm).map(([name, param]) => ({
      Name: name,
      ValueFrom: `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${param}`,
    }))
    ;(taskDef.node.defaultChild as ecs.CfnTaskDefinition).addPropertyOverride("ContainerDefinitions.0.Secrets", secrets)
    return taskDef
  }
}
