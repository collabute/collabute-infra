import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib"
import * as ecr from "aws-cdk-lib/aws-ecr"
import * as iam from "aws-cdk-lib/aws-iam"
import type { Construct } from "constructs"
import { ACCOUNT, IMAGES, REGION, type ImageId } from "./config.ts"

export const PROD_CLUSTER = "collabute-prod"
/** SSM parameter holding the DEV host's instance id (written by DevStack). */
export const DEV_INSTANCE_PARAM = "/collabute/dev/_host/instance-id"

/**
 * Account-wide pieces both environments use: one ECR repository per service
 * image, and a GitHub Actions role per service repo that may push its image
 * and roll PROD (ECS) or DEV (the compose host via SSM Run Command).
 */
export class SharedStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props)

    const github = new iam.CfnOIDCProvider(this, "GithubOidc", {
      url: "https://token.actions.githubusercontent.com",
      clientIdList: ["sts.amazonaws.com"],
    })

    for (const [imageId, image] of Object.entries(IMAGES) as [ImageId, (typeof IMAGES)[ImageId]][]) {
      const repo = new ecr.Repository(this, `Repo-${imageId}`, {
        repositoryName: image.ecr,
        imageScanOnPush: true,
        imageTagMutability: ecr.TagMutability.MUTABLE, // `prod` / `dev` tags move; `sha-*` tags pin builds
        removalPolicy: RemovalPolicy.RETAIN,
        lifecycleRules: [
          { description: "Drop untagged layers", tagStatus: ecr.TagStatus.UNTAGGED, maxImageAge: Duration.days(7) },
          { description: "Keep the last 40 builds", tagStatus: ecr.TagStatus.ANY, maxImageCount: 40 },
        ],
      })

      const role = new iam.Role(this, `Deploy-${imageId}`, {
        roleName: `collabute-deploy-${imageId}`,
        description: `GitHub Actions deploys for ${image.repo}`,
        maxSessionDuration: Duration.hours(1),
        assumedBy: new iam.WebIdentityPrincipal(github.attrArn, {
          StringEquals: { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
          StringLike: {
            "token.actions.githubusercontent.com:sub": [
              `repo:${image.repo}:ref:refs/heads/${image.prodBranch}`,
              `repo:${image.repo}:ref:refs/heads/develop`,
            ],
          },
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
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ["ssm:GetParameter"],
          resources: [`arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${DEV_INSTANCE_PARAM}`],
        }),
      )
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ["ssm:SendCommand"],
          resources: [`arn:aws:ssm:${REGION}::document/AWS-RunShellScript`],
        }),
      )
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ["ssm:SendCommand"],
          resources: [`arn:aws:ec2:${REGION}:${ACCOUNT}:instance/*`],
          conditions: { StringEquals: { "ssm:resourceTag/collabute-role": "dev-host" } },
        }),
      )
      role.addToPolicy(
        new iam.PolicyStatement({ actions: ["ssm:GetCommandInvocation"], resources: ["*"] }),
      )

      new CfnOutput(this, `DeployRole-${imageId}`, { value: role.roleArn })
      new CfnOutput(this, `Repository-${imageId}`, { value: repo.repositoryUri })
    }
  }
}
