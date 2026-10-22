import { GetParametersByPathCommand, SSMClient, type Parameter } from "@aws-sdk/client-ssm"
import { REGION, infraOwnedKeys, ssmPrefix, type EnvName } from "./config.ts"

// Must match scripts/seed-ssm-from-railway.ts.
export const EMPTY_SENTINEL = "__EMPTY__"

export type ProcessEnv = {
  /** KEY -> SSM parameter name, injected by ECS at task start (values never enter the template). */
  fromSsm: Record<string, string>
  /** Keys that are intentionally empty strings. */
  empty: string[]
}

/**
 * Lists /collabute/<env>/<process>/ at synth time. Only names and the empty
 * sentinel are read; secret values stay in SSM and ECS fetches them itself.
 * Adding or removing a key needs a `cdk deploy`; changing a value only needs
 * a new task (force-new-deployment).
 */
export async function loadProcessEnv(env: EnvName, processId: string): Promise<ProcessEnv> {
  const ssm = new SSMClient({ region: REGION, maxAttempts: 10 })
  const prefix = ssmPrefix(env, processId)
  const params: Parameter[] = []
  let NextToken: string | undefined
  do {
    const page = await ssm.send(
      new GetParametersByPathCommand({ Path: prefix, Recursive: false, WithDecryption: false, NextToken }),
    )
    params.push(...(page.Parameters ?? []))
    NextToken = page.NextToken
  } while (NextToken)

  const owned = infraOwnedKeys(env)
  const result: ProcessEnv = { fromSsm: {}, empty: [] }
  for (const p of params) {
    const key = p.Name!.slice(prefix.length)
    if (owned.has(key)) continue
    // SecureString values come back encrypted here, so only plain Strings can be the sentinel.
    if (p.Type === "String" && p.Value === EMPTY_SENTINEL) result.empty.push(key)
    else result.fromSsm[key] = p.Name!
  }
  return result
}
