import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib"
import * as ecr from "aws-cdk-lib/aws-ecr"
import * as iam from "aws-cdk-lib/aws-iam"
import type { Construct } from "constructs"
import { ACCOUNT, IMAGES, REGION, REPLICA_REGION, replicaBucketName, type ImageId } from "./config.ts"

export const PROD_CLUSTER = "collabute-prod"

/** This repo. Its GitHub Actions diff every PR and deploy every stack on merge to main. */
export const INFRA_REPO = "collabute/collabute-infra"
/**
 * OIDC `sub` prefix of this repo. Unlike the service repos it uses GitHub's
 * immutable subject (owner and repo ids), so a renamed or recreated repo can't
 * match: `gh api repos/collabute/collabute-infra/actions/oidc/customization/sub`.
 */
const INFRA_REPO_SUB = "repo:collabute@180871523/collabute-infra@1429243475"
export const INFRA_DEPLOY_ROLE = "collabute-infra-deploy"
export const INFRA_DIFF_ROLE = "collabute-infra-diff"
/** GitHub environment of the deploy job. Its branch policy allows only main. */
export const INFRA_DEPLOY_ENVIRONMENT = "production"

/** CDK bootstrap roles (qualifier hnb659fds). Only REGION is bootstrapped; CollabuteReplica uses the legacy synthesizer. */
function bootstrapRoleArn(kind: "deploy" | "file-publishing" | "image-publishing"): string {
  return `arn:aws:iam::${ACCOUNT}:role/cdk-hnb659fds-${kind}-role-${ACCOUNT}-${REGION}`
}

/**
 * Account-wide pieces: one ECR repository per service image, and a GitHub
 * Actions role per service repo that may push its image and roll PROD (ECS)
 * from the repo's PROD branch. Plus the two roles this repo's own workflows
 * use (cdk diff on PRs, cdk deploy on main).
 */
export class SharedStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props)

    const github = new iam.CfnOIDCProvider(this, "GithubOidc", {
      url: "https://token.actions.githubusercontent.com",
      clientIdList: ["sts.amazonaws.com"],
    })

    const repos: ecr.Repository[] = []
    for (const [imageId, image] of Object.entries(IMAGES) as [ImageId, (typeof IMAGES)[ImageId]][]) {
      const repo = new ecr.Repository(this, `Repo-${imageId}`, {
        repositoryName: image.ecr,
        imageScanOnPush: true,
        imageTagMutability: ecr.TagMutability.MUTABLE, // the `prod` tag moves; `sha-*` tags pin builds
        removalPolicy: RemovalPolicy.RETAIN,
        lifecycleRules: [
          { description: "Drop untagged layers", tagStatus: ecr.TagStatus.UNTAGGED, maxImageAge: Duration.days(7) },
          { description: "Keep the last 40 builds", tagStatus: ecr.TagStatus.ANY, maxImageCount: 40 },
        ],
      })
      repos.push(repo)

      const role = new iam.Role(this, `Deploy-${imageId}`, {
        roleName: `collabute-deploy-${imageId}`,
        description: `GitHub Actions deploys for ${image.repo}`,
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.WebIdentityPrincipal(github.attrArn, {
          StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
          // Only the PROD branch deploys; merges to develop deploy nothing.
          StringLike: { "token.actions.githubusercontent.com:sub": `repo:${image.repo}:ref:refs/heads/${image.prodBranch}` },
        }),
      })
      repo.grantPullPush(role)
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ["ecs:UpdateService", "ecs:DescribeServices"],
          resources: [`arn:aws:ecs:${REGION}:${ACCOUNT}:service/${PROD_CLUSTER}/*`],
        }),
      )
      // The PROD deploy registers task definition revisions pinned to the image digest it built.
      role.addToPolicy(
        new iam.PolicyStatement({ actions: ["ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"], resources: ["*"] }),
      )
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ["iam:PassRole"],
          resources: [`arn:aws:iam::${ACCOUNT}:role/collabute-prod-ecs-*`],
          conditions: { StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" } },
        }),
      )

      new CfnOutput(this, `DeployRole-${imageId}`, { value: role.roleArn })
      new CfnOutput(this, `Repository-${imageId}`, { value: repo.repositoryUri })
    }

    const infraRole = (id: string, roleName: string, sub: string, description: string) => {
      const role = new iam.Role(this, id, {
        roleName,
        description,
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.WebIdentityPrincipal(github.attrArn, {
          StringEquals: {
            "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
            "token.actions.githubusercontent.com:sub": sub,
          },
        }),
      })
      // SecureStrings use the aws/ssm key, whose key policy lets anyone in the account
      // decrypt through SSM. Synth only needs names, so never decrypt (like the CDK lookup role).
      role.addToPolicy(
        new iam.PolicyStatement({ sid: "DontReadSecrets", effect: iam.Effect.DENY, actions: ["kms:Decrypt"], resources: ["*"] }),
      )
      return role
    }

    // What `cdk synth` and `cdk diff` read themselves (bin/app.ts): SSM parameters by path
    // (lib/ssm-env.ts, WithDecryption false, so no secret values; no ssm:GetParameters, which
    // could fetch old versions by `name:version`) and the `prod` digests (lib/image-digests.ts).
    // Context lookups come from the committed cdk.context.json (the workflows pass --no-lookups),
    // and deployed templates are read with the role's own credentials: the CLI falls back to
    // them when it can't assume the CDK lookup role. Neither role may assume it.
    const readOnly = [
      new iam.PolicyStatement({
        actions: ["ssm:GetParametersByPath"],
        resources: [`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/collabute/*`],
      }),
      new iam.PolicyStatement({ actions: ["ecr:DescribeImages"], resources: repos.map((r) => r.repositoryArn) }),
      new iam.PolicyStatement({
        actions: ["cloudformation:DescribeStacks", "cloudformation:GetTemplate"],
        resources: [`arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/*`],
      }),
      new iam.PolicyStatement({ actions: ["cloudformation:ListStacks"], resources: ["*"] }),
    ]
    // CollabuteReplica (REPLICA_REGION) uses the legacy synthesizer: the CLI reads and
    // deploys it with the caller's own credentials, not a bootstrap role.
    const replicaStacks = `arn:aws:cloudformation:${REPLICA_REGION}:${ACCOUNT}:stack/*`
    const replicaStackRead = new iam.PolicyStatement({
      actions: [
        "cloudformation:DescribeStacks",
        "cloudformation:DescribeStackEvents",
        "cloudformation:DescribeStackResources",
        "cloudformation:ListStackResources",
        "cloudformation:GetTemplate",
        "cloudformation:GetTemplateSummary",
        "cloudformation:DescribeChangeSet",
      ],
      resources: [replicaStacks],
    })

    // Merges to main: assume the bootstrap roles (CloudFormation runs as the bootstrap
    // exec role), plus what the legacy-synthesized CollabuteReplica needs directly. Only
    // jobs in the `production` environment (branch policy: main only) may assume it.
    const deploy = infraRole(
      "InfraDeploy",
      INFRA_DEPLOY_ROLE,
      `${INFRA_REPO_SUB}:environment:${INFRA_DEPLOY_ENVIRONMENT}`,
      `GitHub Actions cdk deploy for ${INFRA_REPO} (environment ${INFRA_DEPLOY_ENVIRONMENT}, main only)`,
    )
    deploy.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole", "sts:TagSession"],
        resources: (["deploy", "file-publishing", "image-publishing"] as const).map(bootstrapRoleArn),
      }),
    )
    for (const s of readOnly) deploy.addToPolicy(s)
    deploy.addToPolicy(replicaStackRead)
    deploy.addToPolicy(
      new iam.PolicyStatement({
        actions: ["cloudformation:CreateChangeSet", "cloudformation:ExecuteChangeSet", "cloudformation:DeleteChangeSet"],
        resources: [
          `arn:aws:cloudformation:${REPLICA_REGION}:${ACCOUNT}:stack/CollabuteReplica/*`,
          `arn:aws:cloudformation:${REPLICA_REGION}:${ACCOUNT}:changeSet/*`,
        ],
      }),
    )
    // The deploy waits until no PROD service is rolling, so synth pins the digests that are live.
    deploy.addToPolicy(new iam.PolicyStatement({ actions: ["ecs:ListServices"], resources: ["*"] }))
    deploy.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ecs:DescribeServices"],
        resources: [`arn:aws:ecs:${REGION}:${ACCOUNT}:service/${PROD_CLUSTER}/*`],
      }),
    )
    // CloudFormation acts on the replica bucket with the caller's credentials (bucket-level only, no objects).
    deploy.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:CreateBucket", "s3:Get*", "s3:List*", "s3:Put*", "s3:DeleteBucketPolicy"],
        resources: [`arn:aws:s3:::${replicaBucketName("prod")}`],
      }),
    )

    // Pull requests: read-only, and no CDK bootstrap role at all (the lookup role has
    // ReadOnlyAccess to the whole account, files bucket included). `cdk diff --method
    // template` needs only the reads above.
    const diff = infraRole(
      "InfraDiff",
      INFRA_DIFF_ROLE,
      `${INFRA_REPO_SUB}:pull_request`,
      `GitHub Actions cdk diff for ${INFRA_REPO} pull requests (read-only)`,
    )
    for (const s of readOnly) diff.addToPolicy(s)
    diff.addToPolicy(replicaStackRead)

    new CfnOutput(this, "InfraDeployRole", { value: deploy.roleArn })
    new CfnOutput(this, "InfraDiffRole", { value: diff.roleArn })
  }
}
