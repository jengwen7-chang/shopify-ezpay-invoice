import type { ActionFunctionArgs } from "react-router";
import prisma from "~/db.server";
import { authenticate } from "~/shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);

  if (topic === "CUSTOMERS_REDACT") {
    const email = (payload as { customer?: { email?: string } }).customer?.email;
    if (email) {
      // Remove personal contact PII (email/address) across all matching records,
      // while preserving statutory tax invoice fields (invoiceNumber, buyerUbn, B2B company title, amounts)
      // required under Taiwan's Tax Collection Act & Business Entity Accounting Act.
      await prisma.$transaction([
        prisma.invoiceRecord.updateMany({
          where: {
            shop,
            buyerEmail: email,
            category: "B2C",
            status: {
              in: [
                "PENDING",
                "PENDING_CONFIRMATION",
                "WAITING_TRIGGER",
                "FAILED",
                "CANCELLED",
              ],
            },
          },
          data: {
            buyerName: "[REDACTED]",
            buyerEmail: "",
            buyerAddress: "",
          },
        }),
        prisma.invoiceRecord.updateMany({
          where: { shop, buyerEmail: email },
          data: {
            buyerEmail: "",
            buyerAddress: "",
          },
        }),
      ]);
    }
  } else if (topic === "SHOP_REDACT") {
    await prisma.$transaction([
      prisma.allowanceRecord.deleteMany({ where: { shop } }),
      prisma.invoiceRecord.deleteMany({ where: { shop } }),
      prisma.shopSettings.deleteMany({ where: { shop } }),
      prisma.webhookEvent.deleteMany({ where: { shop } }),
      prisma.session.deleteMany({ where: { shop } }),
    ]);
  }

  return new Response("OK", { status: 200 });
};
