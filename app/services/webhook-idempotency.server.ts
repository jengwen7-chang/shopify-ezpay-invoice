import prisma from "~/db.server";

/**
 * Record webhookId in DB; returns `false` if this webhook event was already processed.
 */
export async function claimWebhookEvent(
  webhookId: string | undefined,
  shop: string,
  topic: string,
): Promise<boolean> {
  if (!webhookId) {
    return true;
  }
  const existing = await prisma.webhookEvent.findUnique({
    where: { webhookId },
  });
  if (existing) {
    return false;
  }
  await prisma.webhookEvent.create({
    data: {
      webhookId,
      shop,
      topic,
    },
  });
  return true;
}
