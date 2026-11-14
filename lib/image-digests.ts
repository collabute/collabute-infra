import { DescribeImagesCommand, ECRClient } from "@aws-sdk/client-ecr"
import { IMAGES, PROD_IMAGE_TAG, REGION, type ImageId } from "./config.ts"

/**
 * Resolves each image's `prod` tag to its digest at synth time. PROD task
 * definitions pin the digest, so the image a task runs can't change under it;
 * the deploy workflows register new revisions with the digest they just built
 * and move `prod` along, so the next synth resolves the same image.
 */
export async function loadProdDigests(): Promise<Record<ImageId, string>> {
  const ecr = new ECRClient({ region: REGION, maxAttempts: 10 })
  const entries = await Promise.all(
    (Object.entries(IMAGES) as [ImageId, (typeof IMAGES)[ImageId]][]).map(async ([id, image]) => {
      const page = await ecr.send(
        new DescribeImagesCommand({ repositoryName: image.ecr, imageIds: [{ imageTag: PROD_IMAGE_TAG }] }),
      )
      const digest = page.imageDetails?.[0]?.imageDigest
      if (!digest) throw new Error(`${image.ecr}:${PROD_IMAGE_TAG} has no digest; push a PROD image first`)
      return [id, digest] as const
    }),
  )
  return Object.fromEntries(entries) as Record<ImageId, string>
}
