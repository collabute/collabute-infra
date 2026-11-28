import { LegacyStackSynthesizer, Stack, type StackProps } from "aws-cdk-lib"
import * as s3 from "aws-cdk-lib/aws-s3"
import type { Construct } from "constructs"
import { replicaBucketName } from "./config.ts"
import { FILES_STORAGE } from "./files-bucket.ts"

/**
 * Cross-region replica of the PROD files bucket (us-west-2). The
 * template is small and has no assets, so it deploys with plain CLI
 * credentials and the region needs no CDK bootstrap.
 */
export class ReplicaStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, { ...props, synthesizer: new LegacyStackSynthesizer() })
    // Logical id kept from when DEV had a replica too, so the bucket isn't replaced.
    new s3.Bucket(this, "Files-prod", { ...FILES_STORAGE, bucketName: replicaBucketName("prod") })
  }
}
