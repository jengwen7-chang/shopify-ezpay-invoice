import type { ActionFunctionArgs } from "react-router";
import prisma from "~/db.server";
import { authenticate } from "~/shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);

  if (topic === "CUSTOMERS_REDACT") {
    const email = (payload as { customer?: { email?: string } }).customer?.email;
    if (email) {
      await prisma.invoiceRecord.updateMany({
        where: { shop, buyerEmail: email },
        data: {
          buyerName: "[REDACTED]",
          buyerEmail: "",
          buyerAddress: "",
        },
      });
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
