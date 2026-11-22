import { CfnOutput, Duration, Stack, Tags, type StackProps } from "aws-cdk-lib"
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch"
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions"
import * as ec2 from "aws-cdk-lib/aws-ec2"
import * as iam from "aws-cdk-lib/aws-iam"
import * as s3 from "aws-cdk-lib/aws-s3"
import * as s3assets from "aws-cdk-lib/aws-s3-assets"
import * as sns from "aws-cdk-lib/aws-sns"
import * as ssm from "aws-cdk-lib/aws-ssm"
import type { Construct } from "constructs"
import { ACCOUNT, ALERTS_TOPIC, IMAGES, LOG_BUCKET, REGION } from "./config.ts"
import { buildDevBundle } from "./dev-bundle.ts"
import { FilesBucket } from "./files-bucket.ts"
import { emailAssetsUploadStatement, sesAccountReadStatement, sesSendStatement } from "./ses.ts"
import { SesEvents } from "./ses-events.ts"
import { DEV_INSTANCE_PARAM } from "./shared-stack.ts"

const BUNDLE_PARAM = "/collabute/dev/_host/bundle"

/**
 * DEV: every process on one Graviton host with Docker Compose. Caddy
 * terminates TLS (Let's Encrypt) for the *-dev.collabute.ai hostnames; Valkey
 * runs as a container. No SSH: access is SSM Session Manager.
 */
export class DevStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props)

    const vpc = ec2.Vpc.fromLookup(this, "DefaultVpc", { isDefault: true })
    // Log bucket and alerts topic are created by CollabuteProd.
    const logBucket = s3.Bucket.fromBucketName(this, "LogBucket", LOG_BUCKET)
    const alerts = sns.Topic.fromTopicArn(this, "Alerts", `arn:aws:sns:${REGION}:${ACCOUNT}:${ALERTS_TOPIC}`)
    vpc.addFlowLog("FlowLogs", {
      destination: ec2.FlowLogDestination.toS3(logBucket, "vpc-flow-logs/"),
      trafficType: ec2.FlowLogTrafficType.ALL,
    })
    const sg = new ec2.SecurityGroup(this, "HostSg", { vpc, description: "collabute dev host", allowAllIpv6Outbound: true })
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), "HTTP (ACME + redirect)")
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "HTTPS")
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.udp(443), "HTTP/3")

    const bundle = new s3assets.Asset(this, "Bundle", { path: buildDevBundle() })
    new ssm.StringParameter(this, "BundleParam", { parameterName: BUNDLE_PARAM, stringValue: bundle.s3ObjectUrl })

    const role = new iam.Role(this, "HostRole", {
      roleName: "collabute-dev-host",
      assumedBy: new iam.ServicePrincipal("ec2.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonSSMManagedInstanceCore"),
        iam.ManagedPolicy.fromAwsManagedPolicyName("AmazonEC2ContainerRegistryReadOnly"),
      ],
    })
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParametersByPath", "ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/collabute/dev`,
          `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/collabute/dev/*`,
        ],
      }),
    )
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: ["*"],
        conditions: { StringEquals: { "kms:ViaService": `ssm.${REGION}.amazonaws.com` } },
      }),
    )
    role.addToPolicy(sesSendStatement())
    role.addToPolicy(sesAccountReadStatement())
    role.addToPolicy(emailAssetsUploadStatement())
    new SesEvents(this, "SesEvents", "dev")
    bundle.grantRead(role)
    const files = new FilesBucket(this, "Files", "dev", [role], logBucket)

    const userData = ec2.UserData.forLinux()
    userData.addCommands(
      "set -euxo pipefail",
      "dnf install -y docker unzip python3",
      "systemctl enable --now docker",
      "mkdir -p /usr/local/lib/docker/cli-plugins /opt/collabute",
      "curl -fsSL https://github.com/docker/compose/releases/latest/download/docker-compose-linux-aarch64 -o /usr/local/lib/docker/cli-plugins/docker-compose",
      "chmod +x /usr/local/lib/docker/cli-plugins/docker-compose",
      // Entry point for CI and humans: fetch the current bundle, then deploy.
      "cat > /usr/local/bin/collabute-deploy <<'EOF'",
      "#!/bin/bash",
      "set -euo pipefail",
      `url=$(aws ssm get-parameter --region ${REGION} --name ${BUNDLE_PARAM} --query Parameter.Value --output text)`,
      `aws s3 cp --region ${REGION} --quiet "$url" /tmp/collabute-bundle.zip`,
      "unzip -o -q /tmp/collabute-bundle.zip -d /opt/collabute",
      'exec bash /opt/collabute/deploy.sh "${1:-all}"',
      "EOF",
      "chmod +x /usr/local/bin/collabute-deploy",
      "collabute-deploy all || echo 'first deploy incomplete (images or secrets missing); rerun collabute-deploy'",
    )

    const host = new ec2.Instance(this, "Host", {
      instanceName: "collabute-dev",
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MEDIUM),
      // Pinned: "latest AL2023" resolves at every synth, so a new AMI release would
      // replace the DEV host on any unrelated deploy. Bump this on purpose.
      machineImage: ec2.MachineImage.genericLinux({ [REGION]: "ami-0373a05f3fe4e2663" }),
      securityGroup: sg,
      role,
      userData,
      requireImdsv2: true,
      associatePublicIpAddress: true,
      blockDevices: [
        { deviceName: "/dev/xvda", volume: ec2.BlockDeviceVolume.ebs(40, { volumeType: ec2.EbsDeviceVolumeType.GP3, encrypted: true }) },
      ],
    })
    Tags.of(host).add("collabute-role", "dev-host") // deploy roles may only Run Command on this tag
    const cpu = new cloudwatch.Alarm(this, "HostCpuAlarm", {
      alarmName: "collabute-dev-host-cpu",
      alarmDescription: "DEV host: average CPU above 80% for 15 minutes",
      metric: new cloudwatch.Metric({
        namespace: "AWS/EC2",
        metricName: "CPUUtilization",
        dimensionsMap: { InstanceId: host.instanceId },
        period: Duration.minutes(5),
      }),
      threshold: 80,
      evaluationPeriods: 3,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    cpu.addAlarmAction(new cloudwatchActions.SnsAction(alerts))
    cpu.addOkAction(new cloudwatchActions.SnsAction(alerts))

    const eip = new ec2.CfnEIP(this, "Eip", { instanceId: host.instanceId, tags: [{ key: "Name", value: "collabute-dev" }] })
    new ssm.StringParameter(this, "InstanceIdParam", { parameterName: DEV_INSTANCE_PARAM, stringValue: host.instanceId })

    new CfnOutput(this, "PublicIp", { value: eip.attrPublicIp })
    new CfnOutput(this, "InstanceId", { value: host.instanceId })
    new CfnOutput(this, "FilesBucket", { value: files.bucket.bucketName })
    new CfnOutput(this, "Images", { value: Object.values(IMAGES).map((i) => i.ecr).join(",") })
  }
}
