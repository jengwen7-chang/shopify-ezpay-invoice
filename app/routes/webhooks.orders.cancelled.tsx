import type { ActionFunctionArgs } from "react-router";
import prisma from "~/db.server";
import { voidInvoiceRecord } from "~/services/invoice-workflow.server";
import { extractNumericShopifyId } from "~/services/order-mapper";
import { getOrCreateShopSettings } from "~/services/settings.server";
import { claimWebhookEvent } from "~/services/webhook-idempotency.server";
import { authenticate } from "~/shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId, admin } =
    await authenticate.webhook(request);

  const claimed = await claimWebhookEvent(webhookId, shop, topic);
  if (!claimed) {
    return new Response("Already processed", { status: 200 });
  }

  const settings = await getOrCreateShopSettings(shop);
  if (!settings.autoVoidOnCancel) {
    return new Response("Auto-void disabled", { status: 200 });
  }

  const orderId = extractNumericShopifyId(
    String((payload as Record<string, unknown>).id ?? ""),
  );
  const issued = await prisma.invoiceRecord.findFirst({
    where: { shop, shopifyOrderId: orderId, status: "ISSUED" },
    orderBy: { createdAt: "desc" },
  });

  if (issued) {
    await voidInvoiceRecord({
      shop,
      admin,
      invoiceRecordId: issued.id,
      reason: "訂單取消",
    });
  }

  return new Response("OK", { status: 200 });
};
