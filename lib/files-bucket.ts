import { Duration, RemovalPolicy } from "aws-cdk-lib"
import * as iam from "aws-cdk-lib/aws-iam"
import * as s3 from "aws-cdk-lib/aws-s3"
import { Construct } from "constructs"
import { FILES_BUCKET, type EnvName } from "./config.ts"

/**
 * Private files bucket (documents, feedback attachments, chat artifacts, and
 * temporary meeting-room audio under room-audio/, expired after 3 days).
 * Services reach it with their IAM role; clients only ever get presigned GET
 * URLs (artifacts, 15 min), hence the GET-only CORS rule.
 */
export class FilesBucket extends Construct {
  readonly bucket: s3.Bucket

  constructor(scope: Construct, id: string, env: EnvName, readers: iam.IGrantable[], accessLogs?: s3.IBucket) {
    super(scope, id)
    this.bucket = new s3.Bucket(this, "Bucket", {
      bucketName: FILES_BUCKET[env],
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: env === "prod",
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: accessLogs ? `s3-access/${FILES_BUCKET[env]}/` : undefined,
      lifecycleRules: [
        ...(env === "prod"
          ? [{ noncurrentVersionExpiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(7) }]
          : [{ abortIncompleteMultipartUploadAfter: Duration.days(7) }]),
        // meeting-service keeps a temporary copy of meeting-room audio here and
        // deletes it once the transcript is saved; this catches what it misses.
        { id: "ExpireRoomAudio", prefix: "room-audio/", expiration: Duration.days(3), noncurrentVersionExpiration: Duration.days(1) },
      ],
      cors: [{ allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD], allowedOrigins: ["*"], maxAge: 3600 }],
      removalPolicy: RemovalPolicy.RETAIN,
    })
    for (const r of readers) this.bucket.grantReadWrite(r)
  }
}
