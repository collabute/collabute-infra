import { GetParametersByPathCommand, SSMClient, type Parameter } from "@aws-sdk/client-ssm"
import { REGION, infraOwnedKeys, ssmPrefix, type EnvName } from "./config.ts"

export const EMPTY_SENTINEL = "__EMPTY__"

/** Name words that mean the value is a credential. Matched against `_`-separated words of the key. */
const SECRET_WORDS = new Set(["SECRET", "SECRETS", "PASSWORD", "PASSWD", "PASS", "PRIVATE", "CREDENTIAL", "CREDENTIALS", "TOKEN", "DSN", "KEY", "APIKEY"])
/** Words that make a key a non-secret despite a secret word (identifiers, URLs, issuers, public keys). */
const NON_SECRET_WORDS = new Set(["ID", "URL", "URI", "ISSUER", "VERSION", "EXPIRES", "PUBLIC"])
/** Secret-looking names whose values are public by design (client-side keys). */
const PUBLIC_KEYS = new Set(["POSTHOG_PROJECT_API_KEY"])

/** A URL carrying `user:password@` (e.g. a database URL), whatever the key is called. */
const URL_WITH_PASSWORD = /:\/\/[^/\s@]+:[^/\s@]+@/

/** True if an env var name looks like it holds a credential. */
export function isSecretLikeKey(key: string): boolean {
  if (PUBLIC_KEYS.has(key)) return false
  const words = key.toUpperCase().split("_")
  if (words.some((w) => NON_SECRET_WORDS.has(w))) return false
  return words.some((w) => SECRET_WORDS.has(w))
}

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
  // A plain String value is readable by anyone who can list the path (the PR diff role included),
  // so credentials must be SecureString. `__EMPTY__` placeholders are fine.
  const plainSecrets = params
    .filter(
      (p) =>
        p.Type === "String" &&
        p.Value !== EMPTY_SENTINEL &&
        (isSecretLikeKey(p.Name!.slice(prefix.length)) || URL_WITH_PASSWORD.test(p.Value ?? "")),
    )
    .map((p) => p.Name!)
  if (plainSecrets.length) {
    throw new Error(
      `SSM parameters that look like secrets are plain String; make them SecureString (scripts/ssm-secret.sh): ${plainSecrets.join(", ")}`,
    )
  }

  for (const p of params) {
    const key = p.Name!.slice(prefix.length)
    if (owned.has(key)) continue
    // SecureString values come back encrypted here, so only plain Strings can be the sentinel.
    if (p.Type === "String" && p.Value === EMPTY_SENTINEL) result.empty.push(key)
    else result.fromSsm[key] = p.Name!
  }
  return result
}
