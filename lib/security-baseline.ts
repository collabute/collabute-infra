import { Duration, RemovalPolicy } from "aws-cdk-lib"
import * as cloudtrail from "aws-cdk-lib/aws-cloudtrail"
import * as events from "aws-cdk-lib/aws-events"
import * as targets from "aws-cdk-lib/aws-events-targets"
import * as guardduty from "aws-cdk-lib/aws-guardduty"
import * as iam from "aws-cdk-lib/aws-iam"
import * as kms from "aws-cdk-lib/aws-kms"
import * as s3 from "aws-cdk-lib/aws-s3"
import * as sns from "aws-cdk-lib/aws-sns"
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions"
import * as cr from "aws-cdk-lib/custom-resources"
import { Construct } from "constructs"
import { ACCOUNT, ALERT_EMAIL, ALERTS_TOPIC, LOG_BUCKET } from "./config.ts"

/** Audit logs (S3 access logs, VPC flow logs, CloudTrail) are kept a little over a year. */
const AUDIT_LOG_DAYS = 400

/**
 * Account-wide SOC 2 controls for the PROD account: the alerts topic,
 * GuardDuty and its notifications, a multi-region KMS-encrypted CloudTrail,
 * the central log bucket, and the IAM password policy.
 */
export class SecurityBaseline extends Construct {
  /** Alarms and GuardDuty findings, emailed to ALERT_EMAIL (confirm the subscription once). */
  readonly alerts: sns.Topic
  /** Target for S3 server access logs and VPC flow logs, of both envs. */
  readonly logBucket: s3.Bucket

  constructor(scope: Construct, id: string) {
    super(scope, id)

    this.alerts = new sns.Topic(this, "Alerts", { topicName: ALERTS_TOPIC, displayName: "Collabute alerts" })
    this.alerts.addSubscription(new subscriptions.EmailSubscription(ALERT_EMAIL))

    this.logBucket = new s3.Bucket(this, "LogBucket", {
      bucketName: LOG_BUCKET,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED, // S3 server access logging can't write to SSE-KMS buckets
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: Duration.days(AUDIT_LOG_DAYS), abortIncompleteMultipartUploadAfter: Duration.days(7) }],
      removalPolicy: RemovalPolicy.RETAIN,
    })
    // CDK grants log delivery to buckets and VPCs in this stack itself; these also cover
    // buckets and VPCs elsewhere in the account (DEV used them until it was removed).
    this.logBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal("logging.s3.amazonaws.com")],
        actions: ["s3:PutObject"],
        resources: [this.logBucket.arnForObjects("s3-access/*")],
        conditions: { StringEquals: { "aws:SourceAccount": ACCOUNT } },
      }),
    )
    // VPC flow log delivery would add these itself, but the next stack update would overwrite them.
    const logDelivery = new iam.ServicePrincipal("delivery.logs.amazonaws.com")
    this.logBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [logDelivery],
        actions: ["s3:PutObject"],
        resources: [this.logBucket.arnForObjects(`vpc-flow-logs/AWSLogs/${ACCOUNT}/*`)],
        conditions: { StringEquals: { "aws:SourceAccount": ACCOUNT, "s3:x-amz-acl": "bucket-owner-full-control" } },
      }),
    )
    this.logBucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [logDelivery],
        actions: ["s3:GetBucketAcl", "s3:ListBucket"],
        resources: [this.logBucket.bucketArn],
        conditions: { StringEquals: { "aws:SourceAccount": ACCOUNT } },
      }),
    )

    new guardduty.CfnDetector(this, "GuardDuty", { enable: true, findingPublishingFrequency: "FIFTEEN_MINUTES" })
    new events.Rule(this, "GuardDutyFindings", {
      ruleName: "collabute-guardduty-findings",
      description: "GuardDuty findings of medium severity or higher to the alerts topic",
      eventPattern: {
        source: ["aws.guardduty"],
        detailType: ["GuardDuty Finding"],
        detail: { severity: events.Match.greaterThanOrEqual(4) },
      },
      targets: [
        new targets.SnsTopic(this.alerts, {
          message: events.RuleTargetInput.fromText(
            [
              `GuardDuty finding (severity ${events.EventField.fromPath("$.detail.severity")}) in ${events.EventField.fromPath("$.region")}`,
              `Type: ${events.EventField.fromPath("$.detail.type")}`,
              `${events.EventField.fromPath("$.detail.title")}`,
              `${events.EventField.fromPath("$.detail.description")}`,
              `Finding id: ${events.EventField.fromPath("$.detail.id")}`,
            ].join("\n"),
          ),
        }),
      ],
    })

    const trailKey = new kms.Key(this, "TrailKey", {
      alias: "collabute/cloudtrail",
      description: "Encrypts CloudTrail log files",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    })
    const trailArn = `arn:aws:cloudtrail:*:${ACCOUNT}:trail/*`
    trailKey.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal("cloudtrail.amazonaws.com")],
        actions: ["kms:GenerateDataKey*"],
        resources: ["*"],
        conditions: { StringLike: { "kms:EncryptionContext:aws:cloudtrail:arn": trailArn } },
      }),
    )
    trailKey.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal("cloudtrail.amazonaws.com")],
        actions: ["kms:DescribeKey"],
        resources: ["*"],
      }),
    )
    const trailBucket = new s3.Bucket(this, "TrailBucket", {
      bucketName: `collabute-prod-cloudtrail-${ACCOUNT}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED, // log files themselves are SSE-KMS with trailKey
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      serverAccessLogsBucket: this.logBucket,
      serverAccessLogsPrefix: "s3-access/cloudtrail/",
      // Delete protection: versioning plus Object Lock. GOVERNANCE retention equals the
      // lifecycle expiration, so locks have lapsed by the time old versions are removed
      // (delete marker at AUDIT_LOG_DAYS, the old version a day later).
      versioned: true,
      objectLockEnabled: true,
      objectLockDefaultRetention: s3.ObjectLockRetention.governance(Duration.days(AUDIT_LOG_DAYS)),
      lifecycleRules: [
        { expiration: Duration.days(AUDIT_LOG_DAYS), noncurrentVersionExpiration: Duration.days(1) },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    })
    new cloudtrail.Trail(this, "Trail", {
      trailName: "collabute",
      bucket: trailBucket,
      encryptionKey: trailKey,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableFileValidation: true,
      managementEvents: cloudtrail.ReadWriteType.ALL,
    })

    // IAM has no CloudFormation resource for the account password policy.
    new cr.AwsCustomResource(this, "PasswordPolicy", {
      onUpdate: {
        service: "IAM",
        action: "UpdateAccountPasswordPolicy",
        parameters: {
          MinimumPasswordLength: 14,
          RequireSymbols: true,
          RequireNumbers: true,
          RequireUppercaseCharacters: true,
          RequireLowercaseCharacters: true,
          AllowUsersToChangePassword: true,
          MaxPasswordAge: 90,
          PasswordReusePrevention: 24,
          HardExpiry: false,
        },
        physicalResourceId: cr.PhysicalResourceId.of("account-password-policy"),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ["iam:UpdateAccountPasswordPolicy"], resources: ["*"] }),
      ]),
      installLatestAwsSdk: false,
    })
  }
}
