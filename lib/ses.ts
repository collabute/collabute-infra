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
