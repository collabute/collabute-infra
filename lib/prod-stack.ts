import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib"
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch"
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as ecr from "aws-cdk-lib/aws-ecr"
import * as ecs from "aws-cdk-lib/aws-ecs"
import * as elasticache from "aws-cdk-lib/aws-elasticache"
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2"
import * as iam from "aws-cdk-lib/aws-iam"
import * as lambda from "aws-cdk-lib/aws-lambda"
import * as logs from "aws-cdk-lib/aws-logs"
import * as scheduler from "aws-cdk-lib/aws-scheduler"
import * as servicediscovery from "aws-cdk-lib/aws-servicediscovery"
import type { Construct } from "constructs"
import {
  ACCOUNT,
  DEFAULT_VPC_ID,
  IMAGES,
  INNGEST,
  INNGEST_SERVE_PATHS,
  internalUrl,
  PROCESSES,
  PROD_NAMESPACE,
  REGION,
  imageEnv,
  infraEnv,
  prodTaskFamily,
  publicHostname,
  type ImageId,
  type ProcessDef,
} from "./config.ts"
import { PROD_CLUSTER } from "./shared-stack.ts"
import { FilesBucket } from "./files-bucket.ts"
import { SecurityBaseline } from "./security-baseline.ts"
import { emailAssetsUploadStatement, sesAccountReadStatement, sesSendStatement } from "./ses.ts"
import { SesEvents } from "./ses-events.ts"
import type { ProcessEnv } from "./ssm-env.ts"

export type ProdStackProps = StackProps & {
  processEnv: Record<string, ProcessEnv>
  /** SSM-backed env of the self-hosted Inngest server (/collabute/prod/inngest/). */
  inngestEnv: ProcessEnv
  /** Digest of each image's `prod` tag; task definitions pin it. */
  imageDigests: Record<ImageId, string>
  /** ACM certificate covering every public PROD hostname. */
  certificateArn: string
  /** false: create everything with 0 tasks and disabled schedules (secrets not in SSM yet). */
  servicesEnabled: boolean
}

export class ProdStack extends Stack {
  constructor(scope: Construct, id: string, props: ProdStackProps) {
    super(scope, id, props)

    // Network: one NAT gateway with our own Elastic IP, so every task leaves
    // through a single fixed address (Neon can allowlist it).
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
      // S3 traffic (ECR image layers, the files bucket) goes through this free
      // endpoint instead of the NAT. Without it the scheduled cron tasks, which
      // pull a ~190 MB image on every run, put ~75 GB/day through the NAT.
      gatewayEndpoints: {
        S3: {
          service: ec2.GatewayVpcEndpointAwsService.S3,
          subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
        },
      },
    })

    const baseline = new SecurityBaseline(this, "Security")
    vpc.addFlowLog("FlowLogs", {
      destination: ec2.FlowLogDestination.toS3(baseline.logBucket, "vpc-flow-logs/"),
      trafficType: ec2.FlowLogTrafficType.ALL,
    })
    // The account's default VPC isn't used, but every VPC needs flow logs (SOC 2).
    // The log bucket policy already lets log delivery write under vpc-flow-logs/.
    const defaultVpcFlowLog = new ec2.CfnFlowLog(this, "DefaultVpcFlowLogs", {
      resourceType: "VPC",
      resourceId: DEFAULT_VPC_ID,
      trafficType: "ALL",
      logDestinationType: "s3",
      logDestination: `${baseline.logBucket.bucketArn}/vpc-flow-logs/`,
      tags: [{ key: "Name", value: "collabute-default-vpc" }],
    })
    if (baseline.logBucket.policy) defaultVpcFlowLog.node.addDependency(baseline.logBucket.policy)
    const alarm = (id: string, metric: cloudwatch.IMetric, props: Omit<cloudwatch.CreateAlarmOptions, "metric">) => {
      const a = new cloudwatch.Alarm(this, `Alarm-${id}`, {
        alarmName: `collabute-prod-${id}`,
        metric,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        ...props,
      })
      a.addAlarmAction(new cloudwatchActions.SnsAction(baseline.alerts))
      a.addOkAction(new cloudwatchActions.SnsAction(baseline.alerts))
    }
    const cpuAlarm = (service: ecs.FargateService, id: string) =>
      alarm(`${id}-cpu`, service.metricCpuUtilization({ period: Duration.minutes(5) }), {
        alarmDescription: `${id}: average CPU above 80% for 15 minutes`,
        threshold: 80,
        evaluationPeriods: 3,
      })

    const albSg = new ec2.SecurityGroup(this, "AlbSg", { vpc, description: "collabute prod ALB" })
    const tasksSg = new ec2.SecurityGroup(this, "TasksSg", { vpc, description: "collabute prod ECS tasks" })
    tasksSg.addIngressRule(albSg, ec2.Port.allTcp(), "ALB to services")
    tasksSg.addIngressRule(tasksSg, ec2.Port.allTcp(), "service to service")
    const redisSg = new ec2.SecurityGroup(this, "RedisSg", { vpc, description: "collabute prod Valkey" })
    redisSg.addIngressRule(tasksSg, ec2.Port.tcp(6379), "ECS tasks")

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
    taskRole.addToPolicy(sesAccountReadStatement())
    taskRole.addToPolicy(emailAssetsUploadStatement())
    new SesEvents(this, "SesEvents", "prod")

    const files = new FilesBucket(this, "Files", "prod", [taskRole], baseline.logBucket)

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
    cpuAlarm(
      this.inngestService(cluster, tasksSg, executionRole, taskRole, props, `rediss://${inngestRedis.attrPrimaryEndPointAddress}:${inngestRedis.attrPrimaryEndPointPort}`),
      INNGEST.id,
    )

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
      // X25519MLKEM768 first. Classical x25519, P-256, and P-384 stay offered.
      // FIPS policies include the hybrid but not classical x25519.
      sslPolicy: elbv2.SslPolicy.TLS13_12_RES_PQ,
      defaultAction: elbv2.ListenerAction.fixedResponse(404, { contentType: "text/plain", messageBody: "not found" }),
    })
    alarm("alb-5xx", alb.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, { period: Duration.minutes(5) }), {
      alarmDescription: "ALB returned 10+ 5xx responses of its own in 5 minutes",
      threshold: 10,
      evaluationPeriods: 1,
    })
    alarm("alb-target-5xx", alb.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: Duration.minutes(5) }), {
      alarmDescription: "Services returned 25+ 5xx responses through the ALB in 5 minutes",
      threshold: 25,
      evaluationPeriods: 1,
    })
    // TargetResponseTime is time to first byte, so long-lived SSE streams don't inflate it.
    alarm("alb-latency", alb.metrics.targetResponseTime({ period: Duration.minutes(5), statistic: "p95" }), {
      alarmDescription: "ALB p95 target response time above 3s for 15 minutes",
      threshold: 3,
      evaluationPeriods: 3,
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
      const taskDef = this.taskDefinition(proc, props.processEnv[proc.id], env, props.imageDigests[proc.image], executionRole, taskRole)

      if (proc.schedule) {
        // No revision: each run uses the latest one, including revisions the deploy workflow registers.
        const familyArn = `arn:aws:ecs:${REGION}:${ACCOUNT}:task-definition/${taskDef.family}`
        schedulerRole.addToPolicy(
          new iam.PolicyStatement({
            actions: ["ecs:RunTask"],
            resources: [familyArn, `${familyArn}:*`],
          }),
        )
        const schedule = new scheduler.CfnSchedule(this, `Schedule-${proc.id}`, {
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
              taskDefinitionArn: familyArn,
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
        schedule.node.addDependency(taskDef)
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
      cpuAlarm(service, proc.id)

      if (proc.port && proc.publicHost) {
        const targetGroup = https.addTargets(`Target-${proc.id}`, {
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
        alarm(`${proc.id}-unhealthy-hosts`, targetGroup.metrics.unhealthyHostCount({ period: Duration.minutes(1), statistic: "Maximum" }), {
          alarmDescription: `${proc.id}: unhealthy ALB targets for 5 minutes`,
          threshold: 1,
          evaluationPeriods: 5,
        })
      }
    }

    // Every Lambda in the stack (today only the AwsCustomResource singleton behind
    // the password policy) alarms on any error.
    for (const fn of this.node.findAll().filter((c): c is lambda.CfnFunction => c instanceof lambda.CfnFunction)) {
      const id = fn.node.scope?.node.id ?? fn.node.id
      alarm(
        `lambda-${id}-errors`,
        new cloudwatch.Metric({
          namespace: "AWS/Lambda",
          metricName: "Errors",
          dimensionsMap: { FunctionName: fn.ref },
          statistic: "Sum",
          period: Duration.minutes(5),
        }),
        {
          alarmDescription: `Lambda ${id}: one or more errors in 5 minutes`,
          threshold: 1,
          evaluationPeriods: 1,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        },
      )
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
  ): ecs.FargateService {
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
      retention: logs.RetentionDays.ONE_YEAR,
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

    return new ecs.FargateService(this, "Service-inngest", {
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
    imageDigest: string,
    executionRole: iam.IRole,
    taskRole: iam.IRole,
  ): ecs.FargateTaskDefinition {
    const taskDef = new ecs.FargateTaskDefinition(this, `Task-${proc.id}`, {
      family: prodTaskFamily(proc.id),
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
      retention: logs.RetentionDays.ONE_YEAR,
      removalPolicy: RemovalPolicy.RETAIN,
    })
    const repo = ecr.Repository.fromRepositoryName(this, `Image-${proc.id}`, IMAGES[proc.image].ecr)

    const environment: Record<string, string> = { ...infra, ...imageEnv("prod", proc.image) }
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
      image: ecs.ContainerImage.fromEcrRepository(repo, imageDigest),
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
