import type { AllowanceRecord, InvoiceRecord } from "@prisma/client";
import prisma from "~/db.server";
import { EzPayClient } from "./ezpay/client";
import type {
  EzPayApiResponse,
  EzPayConfig,
  VerifyBarcodeResult,
  VerifyLoveCodeResult,
} from "./ezpay/types";
import {
  OrderInvoiceValidationError,
  buildAllowanceInput,
  buildMerchantOrderNo,
  mapShopifyOrderToEzPayIssue,
  type NormalizedShopifyOrder,
  type ParsedInvoiceAttributes,
} from "./order-mapper";
import {
  getDecryptedEzPayConfig,
  getOrCreateShopSettings,
} from "./settings.server";
import {
  type AdminGraphqlClient,
  syncInvoiceToShopifyOrder,
} from "./shopify-order.server";

const ACTIVE_INVOICE_STATUSES = [
  "ISSUED",
  "WAITING_TRIGGER",
  "SCHEDULED",
  "ALLOWANCE_PARTIAL",
  "ALLOWANCE_FULL",
];

const LOCAL_PREFLIGHT_ERROR_CODES = new Set([
  "CONFIG_ERROR",
  "INVALID_BUYER_UBN",
  "MISSING_COMPANY_NAME",
  "INVALID_LOVE_CODE",
  "INVALID_MOBILE_BARCODE",
  "INVALID_CITIZEN_CERT",
  "MISSING_BUYER_EMAIL",
]);

/**
 * Safely parse `RemainAmt` returned by ezPay allowance APIs.
 * Note: `Number("") === 0` in JS, so empty strings / null / undefined must fall back to `fallback`.
 */
export function parseRemainAmt(raw: unknown, fallback: number): number {
  const safeFallback = Math.max(0, Math.round(fallback));
  if (raw === null || raw === undefined) {
    return safeFallback;
  }
  const str = String(raw).trim();
  if (str === "") {
    return safeFallback;
  }
  const parsed = Number(str);
  return Number.isFinite(parsed)
    ? Math.max(0, Math.round(parsed))
    : safeFallback;
}

async function requireEzPayClient(shop: string): Promise<{
  client: EzPayClient;
  config: EzPayConfig;
}> {
  const config = await getDecryptedEzPayConfig(shop);
  if (!config) {
    throw new Error(
      "尚未設定 ezPay 商店代號、HashKey 或 HashIV，請先至「設定」頁面完成配置。",
    );
  }
  return { client: new EzPayClient(config), config };
}

/**
 * Before generating a new MerchantOrderNo after an ambiguous failure (e.g. network timeout),
 * query ezPay with `SearchType=1` (`MerchantOrderNo + TotalAmt`) to check if ezPay actually issued it.
 */
async function tryRecoverAmbiguousRecords(params: {
  client: EzPayClient;
  admin?: AdminGraphqlClient;
  shopifyOrderId: string;
  existingRecords: InvoiceRecord[];
}): Promise<InvoiceRecord | null> {
  const { client, admin, shopifyOrderId, existingRecords } = params;

  const ambiguous = existingRecords.filter(
    (r) =>
      r.totalAmt > 0 &&
      (r.status === "PENDING" ||
        (r.status === "FAILED" &&
          !r.rawResponseJson &&
          !LOCAL_PREFLIGHT_ERROR_CODES.has(r.lastErrorCode ?? "")) ||
        (r.status === "FAILED" &&
          ["NETWORK_AMBIGUOUS_ERROR", "KEY10014", "NOR10001"].includes(
            r.lastErrorCode ?? "",
          ))),
  );

  for (const candidate of ambiguous) {
    const searchRes = await client.searchInvoice({
      searchType: "1",
      merchantOrderNo: candidate.merchantOrderNo,
      totalAmt: candidate.totalAmt,
    });

    if (searchRes.status === "SUCCESS" && searchRes.result) {
      const recoveredStatus =
        searchRes.result.InvoiceStatus === "2" ? "VOIDED" : "ISSUED";
      const recovered = await prisma.invoiceRecord.update({
        where: { id: candidate.id },
        data: {
          status: recoveredStatus,
          invoiceNumber:
            searchRes.result.InvoiceNumber || candidate.invoiceNumber,
          invoiceTransNo:
            searchRes.result.InvoiceTransNo || candidate.invoiceTransNo,
          randomNum: searchRes.result.RandomNum || candidate.randomNum,
          uploadStatus:
            searchRes.result.UploadStatus ?? candidate.uploadStatus,
          barCode: searchRes.result.BarCode ?? candidate.barCode,
          qrcodeL: searchRes.result.QRcodeL ?? candidate.qrcodeL,
          qrcodeR: searchRes.result.QRcodeR ?? candidate.qrcodeR,
          issuedAt:
            recoveredStatus === "ISSUED"
              ? candidate.issuedAt ?? new Date()
              : candidate.issuedAt,
          remainAmt:
            recoveredStatus === "VOIDED" ? 0 : candidate.totalAmt,
          lastErrorCode: null,
          lastErrorMessage: null,
          rawResponseJson: searchRes.rawText,
        },
      });
      await syncInvoiceToShopifyOrder(admin, shopifyOrderId, recovered);
      if (recoveredStatus === "ISSUED") {
        return recovered;
      }
    }
  }

  return null;
}

export async function issueInvoiceForOrder(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  order: NormalizedShopifyOrder;
  forceRetry?: boolean;
  overrideAttrs?: Partial<ParsedInvoiceAttributes>;
}): Promise<InvoiceRecord> {
  const { shop, admin, order, forceRetry = false, overrideAttrs } = params;
  const settings = await getOrCreateShopSettings(shop);

  const existingRecords = await prisma.invoiceRecord.findMany({
    where: { shop, shopifyOrderId: order.shopifyOrderId },
    orderBy: { createdAt: "desc" },
  });

  // Never issue a duplicate invoice when an active invoice already exists
  const active = existingRecords.find((r) =>
    ACTIVE_INVOICE_STATUSES.includes(r.status),
  );
  if (active) {
    return active;
  }

  // If previous attempt failed or was voided/cancelled and forceRetry is false, don't auto-reissue on duplicate webhooks unless previous attempt was an ambiguous network failure we can check
  const { client } = await requireEzPayClient(shop);

  // Check if any previous network-ambiguous record actually succeeded on ezPay
  const recovered = await tryRecoverAmbiguousRecords({
    client,
    admin,
    shopifyOrderId: order.shopifyOrderId,
    existingRecords,
  });
  if (recovered) {
    return recovered;
  }

  if (existingRecords.length > 0 && !forceRetry) {
    const latest = existingRecords[0];
    if (latest.status === "VOIDED" || latest.status === "CANCELLED") {
      return latest;
    }
  }

  // Filter out pure local preflight failures that never contacted ezPay when counting attempts
  const sentAttemptsCount = existingRecords.filter(
    (r) => !LOCAL_PREFLIGHT_ERROR_CODES.has(r.lastErrorCode ?? ""),
  ).length;
  const attempt = sentAttemptsCount + 1;
  const merchantOrderNo = buildMerchantOrderNo(order.shopifyOrderId, attempt);

  let issueInput;
  try {
    issueInput = mapShopifyOrderToEzPayIssue(
      order,
      settings,
      merchantOrderNo,
      overrideAttrs,
    );
  } catch (err) {
    if (err instanceof OrderInvoiceValidationError) {
      const existingPreflight = existingRecords.find(
        (r) =>
          r.status === "FAILED" &&
          LOCAL_PREFLIGHT_ERROR_CODES.has(r.lastErrorCode ?? ""),
      );
      const failedRecord = existingPreflight
        ? await prisma.invoiceRecord.update({
            where: { id: existingPreflight.id },
            data: {
              lastErrorCode: err.code,
              lastErrorMessage: err.message,
              totalAmt: Math.max(0, Math.round(order.totalPrice)),
              remainAmt: Math.max(0, Math.round(order.totalPrice)),
            },
          })
        : await prisma.invoiceRecord.create({
            data: {
              shop,
              shopifyOrderId: order.shopifyOrderId,
              shopifyOrderName: order.orderName,
              merchantOrderNo: buildMerchantOrderNo(
                order.shopifyOrderId,
                existingRecords.length + 1,
              ),
              status: "FAILED",
              buyerName: order.customerName,
              buyerEmail: order.email,
              buyerAddress: order.billingAddress,
              totalAmt: Math.max(0, Math.round(order.totalPrice)),
              remainAmt: Math.max(0, Math.round(order.totalPrice)),
              lastErrorCode: err.code,
              lastErrorMessage: err.message,
            },
          });

      await syncInvoiceToShopifyOrder(admin, order.shopifyOrderId, failedRecord);
      return failedRecord;
    }
    throw err;
  }

  let record = await prisma.invoiceRecord.create({
    data: {
      shop,
      shopifyOrderId: order.shopifyOrderId,
      shopifyOrderName: order.orderName,
      merchantOrderNo,
      status: "PENDING",
      category: issueInput.category,
      buyerName: issueInput.buyerName,
      buyerUbn: issueInput.buyerUbn ?? "",
      buyerEmail: issueInput.buyerEmail ?? "",
      buyerAddress: issueInput.buyerAddress ?? "",
      carrierType: issueInput.carrierType ?? "",
      carrierNum: issueInput.carrierNum ?? "",
      loveCode: issueInput.loveCode ?? "",
      printFlag: issueInput.printFlag,
      taxType: issueInput.taxType,
      taxRate: Number(issueInput.taxRate),
      amt: issueInput.amt,
      taxAmt: issueInput.taxAmt,
      totalAmt: issueInput.totalAmt,
      remainAmt: issueInput.totalAmt,
      createStatusTime: issueInput.createStatusTime || null,
      rawRequestJson: JSON.stringify(issueInput),
    },
  });

  try {
    const res = await client.issueInvoice(issueInput);
    if (res.status === "SUCCESS" && res.result) {
      const nextStatus =
        issueInput.status === "0"
          ? "WAITING_TRIGGER"
          : issueInput.status === "3"
            ? "SCHEDULED"
            : "ISSUED";

      record = await prisma.invoiceRecord.update({
        where: { id: record.id },
        data: {
          status: nextStatus,
          invoiceNumber: res.result.InvoiceNumber || null,
          invoiceTransNo: res.result.InvoiceTransNo || null,
          randomNum: res.result.RandomNum || null,
          barCode: res.result.BarCode || null,
          qrcodeL: res.result.QRcodeL || null,
          qrcodeR: res.result.QRcodeR || null,
          issuedAt: nextStatus === "ISSUED" ? new Date() : null,
          lastErrorCode: null,
          lastErrorMessage: null,
          rawResponseJson: res.rawText,
        },
      });
    } else {
      record = await prisma.invoiceRecord.update({
        where: { id: record.id },
        data: {
          status: "FAILED",
          lastErrorCode: res.status,
          lastErrorMessage: res.errorDescription ?? res.message,
          rawResponseJson: res.rawText,
        },
      });
    }
  } catch (err) {
    record = await prisma.invoiceRecord.update({
      where: { id: record.id },
      data: {
        status: "FAILED",
        lastErrorCode: "NETWORK_AMBIGUOUS_ERROR",
        lastErrorMessage: err instanceof Error ? err.message : String(err),
      },
    });
  }

  await syncInvoiceToShopifyOrder(admin, order.shopifyOrderId, record);
  return record;
}

export async function touchIssueInvoiceRecord(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  invoiceRecordId: string;
}): Promise<InvoiceRecord> {
  const existing = await prisma.invoiceRecord.findFirstOrThrow({
    where: { id: params.invoiceRecordId, shop: params.shop },
  });

  if (!["WAITING_TRIGGER", "SCHEDULED"].includes(existing.status)) {
    throw new Error(`目前狀態 (${existing.status}) 不可執行觸發開立`);
  }
  if (!existing.invoiceTransNo) {
    throw new Error("缺少 ezPay InvoiceTransNo，無法觸發開立");
  }

  const { client } = await requireEzPayClient(params.shop);
  const res = await client.touchIssueInvoice({
    invoiceTransNo: existing.invoiceTransNo,
    merchantOrderNo: existing.merchantOrderNo,
    totalAmt: existing.totalAmt,
  });

  if (res.status !== "SUCCESS" || !res.result) {
    return prisma.invoiceRecord.update({
      where: { id: existing.id },
      data: {
        lastErrorCode: res.status,
        lastErrorMessage: res.errorDescription ?? res.message,
        rawResponseJson: res.rawText,
      },
    });
  }

  const updated = await prisma.invoiceRecord.update({
    where: { id: existing.id },
    data: {
      status: "ISSUED",
      invoiceNumber: res.result.InvoiceNumber || existing.invoiceNumber,
      invoiceTransNo: res.result.InvoiceTransNo || existing.invoiceTransNo,
      randomNum: res.result.RandomNum || existing.randomNum,
      barCode: res.result.BarCode || existing.barCode,
      qrcodeL: res.result.QRcodeL || existing.qrcodeL,
      qrcodeR: res.result.QRcodeR || existing.qrcodeR,
      issuedAt: new Date(),
      lastErrorCode: null,
      lastErrorMessage: null,
      rawResponseJson: res.rawText,
    },
  });

  await syncInvoiceToShopifyOrder(params.admin, updated.shopifyOrderId, updated);
  return updated;
}

export async function voidInvoiceRecord(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  invoiceRecordId: string;
  reason: string;
}): Promise<InvoiceRecord> {
  const existing = await prisma.invoiceRecord.findFirstOrThrow({
    where: { id: params.invoiceRecordId, shop: params.shop },
  });

  if (!existing.invoiceNumber) {
    throw new Error("發票尚未產生發票號碼，無法作廢");
  }
  if (existing.status === "VOIDED") {
    return existing;
  }

  const { client } = await requireEzPayClient(params.shop);
  const res = await client.invalidInvoice({
    invoiceNumber: existing.invoiceNumber,
    invalidReason: params.reason || "訂單取消",
  });

  if (res.status !== "SUCCESS") {
    return prisma.invoiceRecord.update({
      where: { id: existing.id },
      data: {
        lastErrorCode: res.status,
        lastErrorMessage: res.errorDescription ?? res.message,
        rawResponseJson: res.rawText,
      },
    });
  }

  const updated = await prisma.invoiceRecord.update({
    where: { id: existing.id },
    data: {
      status: "VOIDED",
      voidedAt: new Date(),
      voidReason: params.reason || "訂單取消",
      remainAmt: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
      rawResponseJson: res.rawText,
    },
  });

  await syncInvoiceToShopifyOrder(params.admin, updated.shopifyOrderId, updated);
  return updated;
}

/**
 * Handle `orders/cancelled` across all invoice states (`ISSUED`, `WAITING_TRIGGER`, `SCHEDULED`, `ALLOWANCE_PARTIAL`).
 */
export async function handleOrderCancelledInvoice(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  shopifyOrderId: string;
  reason?: string;
}): Promise<InvoiceRecord | null> {
  const reason = params.reason || "訂單取消";
  let target = await prisma.invoiceRecord.findFirst({
    where: {
      shop: params.shop,
      shopifyOrderId: params.shopifyOrderId,
      status: {
        in: ["ISSUED", "WAITING_TRIGGER", "SCHEDULED", "ALLOWANCE_PARTIAL"],
      },
    },
    orderBy: { createdAt: "desc" },
  });

  if (!target) {
    return null;
  }

  // WAITING_TRIGGER (Status=0) is never auto-issued by ezPay; mark CANCELLED locally so it cannot be triggered
  if (target.status === "WAITING_TRIGGER") {
    const cancelled = await prisma.invoiceRecord.update({
      where: { id: target.id },
      data: {
        status: "CANCELLED",
        voidedAt: new Date(),
        voidReason: reason,
        remainAmt: 0,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });
    await syncInvoiceToShopifyOrder(
      params.admin,
      cancelled.shopifyOrderId,
      cancelled,
    );
    return cancelled;
  }

  // SCHEDULED (Status=3): check with ezPay first in case CreateStatusTime already arrived and ezPay auto-issued it
  if (target.status === "SCHEDULED") {
    target = await syncInvoiceStatus({
      shop: params.shop,
      admin: params.admin,
      invoiceRecordId: target.id,
    });

    if (target.status === "VOIDED") {
      return target;
    }
    if (target.status !== "ISSUED" || !target.invoiceNumber) {
      const manualRequired = await prisma.invoiceRecord.update({
        where: { id: target.id },
        data: {
          status: "CANCEL_PENDING_MANUAL",
          voidReason: reason,
          lastErrorCode: "SCHEDULED_MANUAL_CANCEL_REQUIRED",
          lastErrorMessage:
            "訂單已取消，但此發票為 ezPay 預約自動開立且尚未到期開號，請登入 ezPay 後台取消預約，或於開號後執行作廢",
        },
      });
      await syncInvoiceToShopifyOrder(
        params.admin,
        manualRequired.shopifyOrderId,
        manualRequired,
      );
      return manualRequired;
    }
  }

  if (target.status === "ALLOWANCE_PARTIAL") {
    const cannotVoid = await prisma.invoiceRecord.update({
      where: { id: target.id },
      data: {
        lastErrorCode: "LIB10007",
        lastErrorMessage:
          "訂單已取消，但此發票已執行過部分折讓無法作廢，請對剩餘金額開立折讓單",
      },
    });
    await syncInvoiceToShopifyOrder(
      params.admin,
      cannotVoid.shopifyOrderId,
      cannotVoid,
    );
    return cannotVoid;
  }

  if (target.status === "ISSUED" && target.invoiceNumber) {
    return voidInvoiceRecord({
      shop: params.shop,
      admin: params.admin,
      invoiceRecordId: target.id,
      reason,
    });
  }

  return target;
}

/**
 * Handle `refunds/create` across `ISSUED`, `ALLOWANCE_PARTIAL`, `SCHEDULED`, and `WAITING_TRIGGER` invoices.
 */
export async function handleOrderRefundAllowance(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  shopifyOrderId: string;
  shopifyRefundId?: string;
  refundAmount: number;
}): Promise<AllowanceRecord | null> {
  if (params.shopifyRefundId) {
    const duplicate = await prisma.allowanceRecord.findFirst({
      where: {
        shop: params.shop,
        shopifyRefundId: params.shopifyRefundId,
        status: { in: ["CONFIRMED", "WAITING_CONFIRM"] },
      },
    });
    if (duplicate) {
      return duplicate;
    }
  }

  let invoice = await prisma.invoiceRecord.findFirst({
    where: {
      shop: params.shop,
      shopifyOrderId: params.shopifyOrderId,
      status: {
        in: ["ISSUED", "ALLOWANCE_PARTIAL", "SCHEDULED", "WAITING_TRIGGER"],
      },
    },
    orderBy: { createdAt: "desc" },
  });

  if (!invoice) {
    return null;
  }

  // If SCHEDULED, sync first in case ezPay already auto-issued the invoice
  if (invoice.status === "SCHEDULED") {
    invoice = await syncInvoiceStatus({
      shop: params.shop,
      admin: params.admin,
      invoiceRecordId: invoice.id,
    });
  }

  if (
    ["SCHEDULED", "WAITING_TRIGGER"].includes(invoice.status) ||
    !invoice.invoiceNumber
  ) {
    const warned = await prisma.invoiceRecord.update({
      where: { id: invoice.id },
      data: {
        lastErrorCode: "REFUND_BEFORE_ISSUE",
        lastErrorMessage: `訂單發生退款 ($${Math.round(params.refundAmount)})，但發票尚未正式開號（目前狀態：${invoice.status}），請確認是否取消預約／待觸發並以折讓後金額重開，或待開號後補開折讓`,
      },
    });
    await syncInvoiceToShopifyOrder(
      params.admin,
      warned.shopifyOrderId,
      warned,
    );
    return null;
  }

  if (
    ["ISSUED", "ALLOWANCE_PARTIAL"].includes(invoice.status) &&
    invoice.remainAmt > 0
  ) {
    const pendingAgg = await prisma.allowanceRecord.aggregate({
      where: {
        shop: params.shop,
        invoiceRecordId: invoice.id,
        status: "WAITING_CONFIRM",
      },
      _sum: { allowanceAmt: true },
    });
    const availableAmt = Math.max(
      0,
      invoice.remainAmt - (pendingAgg._sum.allowanceAmt ?? 0),
    );
    if (availableAmt <= 0) {
      return null;
    }

    const cappedAmount = Math.min(Math.round(params.refundAmount), availableAmt);
    return createAllowanceRecord({
      shop: params.shop,
      admin: params.admin,
      invoiceRecordId: invoice.id,
      amount: cappedAmount,
      itemName: "訂單退款折讓",
      confirmImmediately: true,
      shopifyRefundId: params.shopifyRefundId,
    });
  }

  return null;
}

export async function syncInvoiceStatus(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  invoiceRecordId: string;
}): Promise<InvoiceRecord> {
  const existing = await prisma.invoiceRecord.findFirstOrThrow({
    where: { id: params.invoiceRecordId, shop: params.shop },
    include: { allowances: true },
  });

  const { client } = await requireEzPayClient(params.shop);
  const res = await client.searchInvoice(
    existing.invoiceNumber && existing.randomNum
      ? {
          searchType: "0",
          invoiceNumber: existing.invoiceNumber,
          randomNum: existing.randomNum,
        }
      : {
          searchType: "1",
          merchantOrderNo: existing.merchantOrderNo,
          totalAmt: existing.totalAmt,
        },
  );

  if (res.status !== "SUCCESS" || !res.result) {
    return prisma.invoiceRecord.update({
      where: { id: existing.id },
      data: {
        lastErrorCode: res.status,
        lastErrorMessage: res.errorDescription ?? res.message,
      },
    });
  }

  let nextStatus = existing.status;
  if (res.result.InvoiceStatus === "2") {
    nextStatus = "VOIDED";
  } else if (
    res.result.InvoiceStatus === "1" &&
    ["WAITING_TRIGGER", "SCHEDULED", "PENDING", "CANCEL_PENDING_MANUAL"].includes(
      existing.status,
    )
  ) {
    nextStatus = "ISSUED";
  }

  const updated = await prisma.invoiceRecord.update({
    where: { id: existing.id },
    data: {
      status: nextStatus,
      invoiceNumber: res.result.InvoiceNumber || existing.invoiceNumber,
      invoiceTransNo: res.result.InvoiceTransNo || existing.invoiceTransNo,
      randomNum: res.result.RandomNum || existing.randomNum,
      uploadStatus: res.result.UploadStatus ?? existing.uploadStatus,
      barCode: res.result.BarCode ?? existing.barCode,
      qrcodeL: res.result.QRcodeL ?? existing.qrcodeL,
      qrcodeR: res.result.QRcodeR ?? existing.qrcodeR,
      issuedAt:
        nextStatus === "ISSUED"
          ? existing.issuedAt ?? new Date()
          : existing.issuedAt,
      remainAmt: nextStatus === "VOIDED" ? 0 : existing.remainAmt,
      lastErrorCode: null,
      lastErrorMessage: null,
      rawResponseJson: res.rawText,
    },
  });

  await syncInvoiceToShopifyOrder(
    params.admin,
    updated.shopifyOrderId,
    updated,
    existing.allowances,
  );
  return updated;
}

export async function createAllowanceRecord(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  invoiceRecordId: string;
  amount: number;
  itemName?: string;
  confirmImmediately?: boolean;
  shopifyRefundId?: string;
}): Promise<AllowanceRecord> {
  const invoice = await prisma.invoiceRecord.findFirstOrThrow({
    where: { id: params.invoiceRecordId, shop: params.shop },
  });

  if (!invoice.invoiceNumber) {
    throw new Error("原發票尚未開立發票號碼，無法開立折讓");
  }
  if (!["ISSUED", "ALLOWANCE_PARTIAL"].includes(invoice.status)) {
    throw new Error(`發票狀態 (${invoice.status}) 不可開立折讓`);
  }

  const pendingAgg = await prisma.allowanceRecord.aggregate({
    where: {
      shop: params.shop,
      invoiceRecordId: invoice.id,
      status: "WAITING_CONFIRM",
    },
    _sum: { allowanceAmt: true },
  });
  const pendingSum = pendingAgg._sum.allowanceAmt ?? 0;
  const availableAmt = Math.max(0, invoice.remainAmt - pendingSum);

  const allowanceAmt = Math.round(params.amount);
  if (allowanceAmt <= 0 || allowanceAmt > availableAmt) {
    const pendingNote =
      pendingSum > 0 ? `（含待確認折讓已佔用 $${pendingSum}）` : "";
    throw new Error(
      `折讓金額 ($${allowanceAmt}) 必須介於 $1 至目前可用餘額 ($${availableAmt})${pendingNote} 之間`,
    );
  }

  const confirmImmediately = params.confirmImmediately !== false;
  const { client } = await requireEzPayClient(params.shop);
  const input = buildAllowanceInput({
    invoiceNumber: invoice.invoiceNumber,
    merchantOrderNo: invoice.merchantOrderNo,
    category: invoice.category === "B2B" ? "B2B" : "B2C",
    taxType: invoice.taxType,
    taxRate: invoice.taxRate,
    refundAmount: allowanceAmt,
    itemName: params.itemName,
    buyerEmail: invoice.buyerEmail,
    confirmImmediately,
  });

  const res = await client.issueAllowance(input);
  if (res.status !== "SUCCESS" || !res.result) {
    return prisma.allowanceRecord.create({
      data: {
        shop: params.shop,
        invoiceRecordId: invoice.id,
        shopifyRefundId: params.shopifyRefundId ?? null,
        merchantOrderNo: invoice.merchantOrderNo,
        allowanceAmt,
        status: "FAILED",
        lastErrorCode: res.status,
        lastErrorMessage: res.errorDescription ?? res.message,
        rawResponseJson: res.rawText,
      },
    });
  }

  const remainAmt = parseRemainAmt(
    res.result.RemainAmt,
    invoice.remainAmt - allowanceAmt,
  );
  const allowance = await prisma.allowanceRecord.create({
    data: {
      shop: params.shop,
      invoiceRecordId: invoice.id,
      shopifyRefundId: params.shopifyRefundId ?? null,
      allowanceNo: res.result.AllowanceNo,
      merchantOrderNo: invoice.merchantOrderNo,
      allowanceAmt,
      remainAmt,
      status: confirmImmediately ? "CONFIRMED" : "WAITING_CONFIRM",
      rawResponseJson: res.rawText,
    },
  });

  if (confirmImmediately) {
    const nextRemain = Math.max(0, remainAmt);
    const updatedInvoice = await prisma.invoiceRecord.update({
      where: { id: invoice.id },
      data: {
        remainAmt: nextRemain,
        status: nextRemain === 0 ? "ALLOWANCE_FULL" : "ALLOWANCE_PARTIAL",
      },
      include: { allowances: true },
    });
    await syncInvoiceToShopifyOrder(
      params.admin,
      updatedInvoice.shopifyOrderId,
      updatedInvoice,
      updatedInvoice.allowances,
    );
  }

  return allowance;
}

export async function touchAllowanceRecord(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  allowanceRecordId: string;
  action: "C" | "D";
}): Promise<AllowanceRecord> {
  const allowance = await prisma.allowanceRecord.findFirstOrThrow({
    where: { id: params.allowanceRecordId, shop: params.shop },
    include: { invoiceRecord: true },
  });

  if (!allowance.allowanceNo) {
    throw new Error("缺少折讓單號 AllowanceNo");
  }
  if (allowance.status !== "WAITING_CONFIRM") {
    throw new Error(`折讓狀態 (${allowance.status}) 不可執行確認或取消`);
  }

  const { client } = await requireEzPayClient(params.shop);
  const res = await client.touchAllowance({
    allowanceStatus: params.action,
    allowanceNo: allowance.allowanceNo,
    merchantOrderNo: allowance.merchantOrderNo,
    totalAmt: allowance.allowanceAmt,
  });

  if (res.status !== "SUCCESS" || !res.result) {
    return prisma.allowanceRecord.update({
      where: { id: allowance.id },
      data: {
        lastErrorCode: res.status,
        lastErrorMessage: res.errorDescription ?? res.message,
        rawResponseJson: res.rawText,
      },
    });
  }

  const fallbackRemain =
    params.action === "C"
      ? Math.max(0, allowance.invoiceRecord.remainAmt - allowance.allowanceAmt)
      : allowance.invoiceRecord.remainAmt;
  const nextRemain = parseRemainAmt(res.result.RemainAmt, fallbackRemain);

  const updatedAllowance = await prisma.allowanceRecord.update({
    where: { id: allowance.id },
    data: {
      status: params.action === "C" ? "CONFIRMED" : "CANCELLED",
      remainAmt: nextRemain,
      lastErrorCode: null,
      lastErrorMessage: null,
      rawResponseJson: res.rawText,
    },
  });

  if (params.action === "C") {
    const updatedInvoice = await prisma.invoiceRecord.update({
      where: { id: allowance.invoiceRecordId },
      data: {
        remainAmt: nextRemain,
        status: nextRemain === 0 ? "ALLOWANCE_FULL" : "ALLOWANCE_PARTIAL",
      },
      include: { allowances: true },
    });
    await syncInvoiceToShopifyOrder(
      params.admin,
      updatedInvoice.shopifyOrderId,
      updatedInvoice,
      updatedInvoice.allowances,
    );
  }

  return updatedAllowance;
}

export async function voidAllowanceRecord(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  allowanceRecordId: string;
  reason: string;
}): Promise<AllowanceRecord> {
  const allowance = await prisma.allowanceRecord.findFirstOrThrow({
    where: { id: params.allowanceRecordId, shop: params.shop },
    include: { invoiceRecord: true },
  });

  if (!allowance.allowanceNo) {
    throw new Error("缺少折讓單號 AllowanceNo");
  }
  if (allowance.status !== "CONFIRMED") {
    throw new Error("僅已確認的折讓單可執行作廢");
  }

  const { client } = await requireEzPayClient(params.shop);
  const res = await client.invalidAllowance({
    allowanceNo: allowance.allowanceNo,
    invalidReason: params.reason || "折讓作廢",
  });

  if (res.status !== "SUCCESS") {
    return prisma.allowanceRecord.update({
      where: { id: allowance.id },
      data: {
        lastErrorCode: res.status,
        lastErrorMessage: res.errorDescription ?? res.message,
        rawResponseJson: res.rawText,
      },
    });
  }

  const updatedAllowance = await prisma.allowanceRecord.update({
    where: { id: allowance.id },
    data: {
      status: "VOIDED",
      voidReason: params.reason || "折讓作廢",
      lastErrorCode: null,
      lastErrorMessage: null,
      rawResponseJson: res.rawText,
    },
  });

  const restoredRemain = Math.min(
    allowance.invoiceRecord.totalAmt,
    allowance.invoiceRecord.remainAmt + allowance.allowanceAmt,
  );
  const updatedInvoice = await prisma.invoiceRecord.update({
    where: { id: allowance.invoiceRecordId },
    data: {
      remainAmt: restoredRemain,
      status:
        restoredRemain === allowance.invoiceRecord.totalAmt
          ? "ISSUED"
          : "ALLOWANCE_PARTIAL",
    },
    include: { allowances: true },
  });

  await syncInvoiceToShopifyOrder(
    params.admin,
    updatedInvoice.shopifyOrderId,
    updatedInvoice,
    updatedInvoice.allowances,
  );

  return updatedAllowance;
}

export async function resendInvoiceNotification(params: {
  shop: string;
  invoiceRecordId: string;
  email: string;
  contentType?: "1" | "2";
}) {
  const invoice = await prisma.invoiceRecord.findFirstOrThrow({
    where: { id: params.invoiceRecordId, shop: params.shop },
  });
  if (!invoice.invoiceNumber || !invoice.invoiceTransNo) {
    throw new Error("發票尚未開立完成，無法補發通知信");
  }

  const { client } = await requireEzPayClient(params.shop);
  return client.sendInvoiceNotify({
    merchantOrderNo: invoice.merchantOrderNo,
    invoiceTransNo: invoice.invoiceTransNo,
    invoiceNumber: invoice.invoiceNumber,
    notifyEmail: params.email || invoice.buyerEmail,
    invoiceStatus: invoice.status === "VOIDED" ? "2" : "1",
    contentType: params.contentType ?? "1",
  });
}

export async function resendAllowanceNotification(params: {
  shop: string;
  allowanceRecordId: string;
  email: string;
  contentType?: "1" | "2";
}) {
  const allowance = await prisma.allowanceRecord.findFirstOrThrow({
    where: { id: params.allowanceRecordId, shop: params.shop },
    include: { invoiceRecord: true },
  });
  if (
    !allowance.allowanceNo ||
    !allowance.invoiceRecord.invoiceNumber ||
    !allowance.invoiceRecord.invoiceTransNo
  ) {
    throw new Error("缺少折讓單號或原發票序號，無法補發折讓通知");
  }

  const { client } = await requireEzPayClient(params.shop);
  return client.sendAllowanceNotify({
    merchantOrderNo: allowance.merchantOrderNo,
    invoiceTransNo: allowance.invoiceRecord.invoiceTransNo,
    invoiceNumber: allowance.invoiceRecord.invoiceNumber,
    allowanceNo: allowance.allowanceNo,
    notifyEmail: params.email || allowance.invoiceRecord.buyerEmail,
    contentType: params.contentType ?? "1",
  });
}

export async function verifyCarrierForShop(params: {
  shop: string;
  type: "barcode";
  value: string;
}): Promise<EzPayApiResponse<VerifyBarcodeResult>>;
export async function verifyCarrierForShop(params: {
  shop: string;
  type: "lovecode";
  value: string;
}): Promise<EzPayApiResponse<VerifyLoveCodeResult>>;
export async function verifyCarrierForShop(params: {
  shop: string;
  type: "barcode" | "lovecode";
  value: string;
}): Promise<
  EzPayApiResponse<VerifyBarcodeResult> | EzPayApiResponse<VerifyLoveCodeResult>
> {
  const { client } = await requireEzPayClient(params.shop);
  if (params.type === "barcode") {
    return client.checkBarCode(params.value);
  }
  return client.checkLoveCode(params.value);
}
