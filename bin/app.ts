import { App } from "aws-cdk-lib"
import { ACCOUNT, PROCESSES, REGION } from "../lib/config.ts"
import { DevStack } from "../lib/dev-stack.ts"
import { ProdStack } from "../lib/prod-stack.ts"
import { SharedStack } from "../lib/shared-stack.ts"
import { loadProcessEnv } from "../lib/ssm-env.ts"

const app = new App()
const env = { account: ACCOUNT, region: REGION }

new SharedStack(app, "CollabuteShared", { env })

const certificateArn = app.node.tryGetContext("prodCertificateArn")
if (!certificateArn) throw new Error("set context prodCertificateArn in cdk.json")

const processEnv = Object.fromEntries(
  await Promise.all(PROCESSES.map(async (p) => [p.id, await loadProcessEnv("prod", p.id)] as const)),
)
new ProdStack(app, "CollabuteProd", {
  env,
  processEnv,
  inngestEnv: await loadProcessEnv("prod", "inngest"),
  certificateArn,
  // Flip to true (cdk.json or -c servicesEnabled=true) once PROD secrets are in SSM.
  servicesEnabled: String(app.node.tryGetContext("servicesEnabled")) === "true",
})

new DevStack(app, "CollabuteDev", { env })

app.synth()
