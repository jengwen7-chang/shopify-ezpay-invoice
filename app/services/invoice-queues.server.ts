import prisma from "~/db.server";
import { isManualQueueRow, isPrintPending } from "./invoice-policy";

export async function listNeedsManual(shop: string) {
  const rows = await prisma.invoiceRecord.findMany({
    where: { shop },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });
  return rows.filter((row) => isManualQueueRow(row));
}

export async function listPrintPending(shop: string) {
  const rows = await prisma.invoiceRecord.findMany({
    where: {
      shop,
      printFlag: "Y",
      printedAt: null,
      invoiceNumber: { not: null },
    },
    orderBy: { issuedAt: "desc" },
    take: 100,
  });
  return rows.filter((row) => isPrintPending(row));
}

export async function listFailedAllowances(shop: string) {
  return prisma.allowanceRecord.findMany({
    where: { shop, status: "FAILED" },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
}

export async function markInvoicePrinted(shop: string, invoiceRecordId: string) {
  const existing = await prisma.invoiceRecord.findFirst({
    where: { id: invoiceRecordId, shop },
  });
  if (!existing) throw new Error("找不到發票紀錄");
  return prisma.invoiceRecord.update({
    where: { id: existing.id },
    data: { printedAt: new Date() },
  });
}
