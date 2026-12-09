import type { ActionFunctionArgs } from "react-router";
import prisma from "~/db.server";
import { redactInvoiceFields } from "~/services/invoice-policy";
import { getOrCreateShopSettings } from "~/services/settings.server";
import { authenticate } from "~/shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);

  if (topic === "CUSTOMERS_REDACT") {
    const email = (payload as { customer?: { email?: string } }).customer?.email;
    if (email) {
      const settings = await getOrCreateShopSettings(shop);
      const rows = await prisma.invoiceRecord.findMany({ where: { shop } });
      for (const row of rows) {
        const next = redactInvoiceFields(row, email, settings.redactMode);
        if (!next) continue;
        await prisma.invoiceRecord.update({ where: { id: row.id }, data: next });
      }
    }
  } else if (topic === "SHOP_REDACT") {
    const settings = await prisma.shopSettings.findUnique({ where: { shop } });
    if (settings?.redactMode === "anonymize_keep_invoice") {
      await prisma.invoiceRecord.updateMany({
        where: { shop },
        data: {
          buyerName: "",
          buyerEmail: "",
          buyerAddress: "",
          carrierNum: "",
          rawRequestJson: null,
          rawResponseJson: null,
        },
      });
      await prisma.allowanceRecord.updateMany({
        where: { shop },
        data: { rawResponseJson: null },
      });
      await prisma.shopSettings.deleteMany({ where: { shop } });
      await prisma.webhookEvent.deleteMany({ where: { shop } });
      await prisma.session.deleteMany({ where: { shop } });
    } else {
      await prisma.$transaction([
        prisma.allowanceRecord.deleteMany({ where: { shop } }),
        prisma.invoiceRecord.deleteMany({ where: { shop } }),
        prisma.shopSettings.deleteMany({ where: { shop } }),
        prisma.webhookEvent.deleteMany({ where: { shop } }),
        prisma.session.deleteMany({ where: { shop } }),
      ]);
    }
  }

  return new Response("OK", { status: 200 });
};
