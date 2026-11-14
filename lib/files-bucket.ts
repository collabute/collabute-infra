import { Duration, RemovalPolicy } from "aws-cdk-lib"
import * as iam from "aws-cdk-lib/aws-iam"
import * as s3 from "aws-cdk-lib/aws-s3"
import { Construct } from "constructs"
import { FILES_BUCKET, REPLICA_REGION, replicaBucketName, type EnvName } from "./config.ts"

/** Encryption, versioning and lifecycle shared by each files bucket and its replica. */
export const FILES_STORAGE: s3.BucketProps = {
  blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
  encryption: s3.BucketEncryption.S3_MANAGED,
  enforceSSL: true,
  objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
  versioned: true, // required by replication
  lifecycleRules: [
    { noncurrentVersionExpiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(7) },
    // meeting-service keeps a temporary copy of meeting-room audio here and
    // deletes it once the transcript is saved; this catches what it misses.
    { id: "ExpireRoomAudio", prefix: "room-audio/", expiration: Duration.days(3), noncurrentVersionExpiration: Duration.days(1) },
  ],
  removalPolicy: RemovalPolicy.RETAIN,
}

/**
 * Private files bucket (documents, feedback attachments, chat artifacts, and
 * temporary meeting-room audio under room-audio/, expired after 3 days).
 * Services reach it with their IAM role; clients only ever get presigned GET
 * URLs (artifacts, 15 min), hence the GET-only CORS rule. Writes and deletes
 * replicate to the env's bucket in REPLICA_REGION.
 */
export class FilesBucket extends Construct {
  readonly bucket: s3.Bucket

  constructor(scope: Construct, id: string, env: EnvName, readers: iam.IGrantable[], accessLogs: s3.IBucket) {
    super(scope, id)
    this.bucket = new s3.Bucket(this, "Bucket", {
      ...FILES_STORAGE,
      bucketName: FILES_BUCKET[env],
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: `s3-access/${FILES_BUCKET[env]}/`,
      replicationRules: [
        {
          id: "ToReplica",
          destination: s3.Bucket.fromBucketAttributes(this, "Replica", { bucketName: replicaBucketName(env), region: REPLICA_REGION }),
          deleteMarkerReplication: true,
          priority: 1, // required by S3 once the rule has a filter (CDK always renders one)
        },
      ],
      cors: [{ allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD], allowedOrigins: ["*"], maxAge: 3600 }],
    })
    for (const r of readers) this.bucket.grantReadWrite(r)
  }
}
