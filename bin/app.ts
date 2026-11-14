import { App } from "aws-cdk-lib"
import { ACCOUNT, PROCESSES, REGION, REPLICA_REGION } from "../lib/config.ts"
import { DevStack } from "../lib/dev-stack.ts"
import { loadProdDigests } from "../lib/image-digests.ts"
import { ProdStack } from "../lib/prod-stack.ts"
import { ReplicaStack } from "../lib/replica-stack.ts"
import { SharedStack } from "../lib/shared-stack.ts"
import { loadProcessEnv } from "../lib/ssm-env.ts"

const app = new App()
const env = { account: ACCOUNT, region: REGION }

new SharedStack(app, "CollabuteShared", { env })
// Replication needs the destination buckets first; deploying Prod or Dev deploys this too.
const replica = new ReplicaStack(app, "CollabuteReplica", { env: { account: ACCOUNT, region: REPLICA_REGION } })

const certificateArn = app.node.tryGetContext("prodCertificateArn")
if (!certificateArn) throw new Error("set context prodCertificateArn in cdk.json")

const processEnv = Object.fromEntries(
  await Promise.all(PROCESSES.map(async (p) => [p.id, await loadProcessEnv("prod", p.id)] as const)),
)
const prod = new ProdStack(app, "CollabuteProd", {
  env,
  processEnv,
  inngestEnv: await loadProcessEnv("prod", "inngest"),
  imageDigests: await loadProdDigests(),
  certificateArn,
  // Flip to true (cdk.json or -c servicesEnabled=true) once PROD secrets are in SSM.
  servicesEnabled: String(app.node.tryGetContext("servicesEnabled")) === "true",
})
prod.addStackDependency(replica)

// DEV also uses the log bucket and alerts topic CollabuteProd creates, so deploy Prod first.
new DevStack(app, "CollabuteDev", { env }).addStackDependency(replica)

app.synth()
