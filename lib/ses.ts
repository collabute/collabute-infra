import * as iam from "aws-cdk-lib/aws-iam"
import { ACCOUNT, REGION } from "./config.ts"

/** Lets the gateway send email through SES (SESv2 SendEmail). */
export function sesSendStatement(): iam.PolicyStatement {
  return new iam.PolicyStatement({
    actions: ["ses:SendEmail", "ses:SendRawEmail"],
    resources: [
      // identity/*, not just our domain: in the SES sandbox the recipient identity is checked too.
      `arn:aws:ses:${REGION}:${ACCOUNT}:identity/*`,
      `arn:aws:ses:${REGION}:${ACCOUNT}:configuration-set/*`,
    ],
  })
}

/**
 * Lets the admin email composer read the account send rate (to pace bulk
 * sends) and the account suppression list (to leave those addresses out).
 * Both are account-level reads with no resource ARN.
 */
export function sesAccountReadStatement(): iam.PolicyStatement {
  return new iam.PolicyStatement({
    actions: ["ses:GetAccount", "ses:ListSuppressedDestinations"],
    resources: ["*"],
  })
}

/** Public bucket for images in composed emails. Created outside CDK; only email/* is publicly readable. */
export const EMAIL_ASSETS_BUCKET = "collabute-email-assets"

/** Lets the gateway presign image uploads under email/ in the email assets bucket. */
export function emailAssetsUploadStatement(): iam.PolicyStatement {
  return new iam.PolicyStatement({
    actions: ["s3:PutObject"],
    resources: [`arn:aws:s3:::${EMAIL_ASSETS_BUCKET}/email/*`],
  })
}
