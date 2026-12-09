import type { AllowanceRecord, InvoiceRecord } from "@prisma/client";
import prisma from "~/db.server";
import { EzPayClient } from "./ezpay/client";
import type {
  EzPayApiResponse,
  EzPayConfig,
  VerifyBarcodeResult,
  VerifyLoveCodeResult,
} from "./ezpay/types";
import { confirmInvoiceRecord } from "./invoice-issue.server";
import {
  allowanceConfirmImmediately,
  needsManualHint,
  orderIsShipped,
  planVoidFailure,
  remainAfterAllowanceTouch,
  scheduledSearchOutcome,
  VOID_RETRY_LIMIT,
} from "./invoice-policy";
import { buildAllowanceInput } from "./order-mapper";
import { getDecryptedEzPayConfig, getOrCreateShopSettings } from "./settings.server";
import {
  type AdminGraphqlClient,
  syncInvoiceToShopifyOrder,
} from "./shopify-order.server";

export {
  confirmPendingInvoices,
  InvoiceIssueBusyError,
  issueFromShopifyWebhook,
  issueInvoiceForOrder,
  repairLegacyInvoiceSlots,
} from "./invoice-issue.server";
export { invoiceIssueNeedsWebhookRetry } from "./invoice-outcome";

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

async function requireEzPayClient(
  shop: string,
  record?: { environment?: string | null; merchantId?: string | null },
  injected?: EzPayClient,
): Promise<{
  client: EzPayClient;
  config: EzPayConfig;
}> {
  if (injected) {
    const channel = injected.describeChannel();
    return {
      client: injected,
      config: {
        environment: channel.environment,
        merchantId: channel.merchantId,
        hashKey: "",
        hashIv: "",
      },
    };
  }
  const config = await getDecryptedEzPayConfig(shop);
  if (!config) {
    throw new Error(
      "尚未設定 ezPay 商店代號、HashKey 或 HashIV，請先至「設定」頁面完成配置。",
    );
  }
  if (record?.environment === "sandbox" || record?.environment === "production") {
    const scoped: EzPayConfig = {
      ...config,
      environment: record.environment,
      merchantId: record.merchantId?.trim() || config.merchantId,
    };
    return { client: new EzPayClient(scoped), config: scoped };
  }
  return { client: new EzPayClient(config), config };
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
  ezPayClient?: EzPayClient;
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

  const { client } = await requireEzPayClient(params.shop, existing, params.ezPayClient);
  const res = await client.invalidInvoice({
    invoiceNumber: existing.invoiceNumber,
    invalidReason: params.reason || "訂單取消",
  });

  if (res.status !== "SUCCESS") {
    const plan = planVoidFailure({
      code: res.status,
      detail: res.errorDescription ?? res.message,
      remainAmt: existing.remainAmt,
      voidRetryCount: existing.voidRetryCount,
      lastErrorCode: existing.lastErrorCode,
    });
    if (plan.kind === "already_voided") {
      console.info(
        "[ezpay] invoice already voided at ezPay",
        existing.invoiceNumber,
        "LIB10005",
      );
      const voided = await prisma.invoiceRecord.update({
        where: { id: existing.id },
        data: {
          status: "VOIDED",
          activeSlot: null,
          voidedAt: existing.voidedAt ?? new Date(),
          voidReason: existing.voidReason || params.reason || "訂單取消",
          remainAmt: 0,
          lastErrorCode: null,
          lastErrorMessage: plan.lastErrorMessage,
          warningCode: null,
          voidRetryAfter: null,
          rawResponseJson: res.rawText,
        },
      });
      await syncInvoiceToShopifyOrder(params.admin, voided.shopifyOrderId, voided);
      return voided;
    }
    const updated = await prisma.invoiceRecord.update({
      where: { id: existing.id },
      data: {
        ...(plan.status ? { status: plan.status } : {}),
        lastErrorCode: plan.lastErrorCode,
        lastErrorMessage: plan.lastErrorMessage,
        ...(plan.warningCode !== undefined ? { warningCode: plan.warningCode } : {}),
        voidRetryCount: plan.voidRetryCount,
        voidRetryAfter: plan.voidRetryAfter,
        rawResponseJson: res.rawText,
      },
    });
    return updated;
  }

  const updated = await prisma.invoiceRecord.update({
    where: { id: existing.id },
    data: {
      status: "VOIDED",
      activeSlot: null,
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
  fulfillmentStatus?: string | null;
}): Promise<InvoiceRecord | null> {
  const reason = params.reason || "訂單取消";

  const pending = await prisma.invoiceRecord.findFirst({
    where: {
      shop: params.shop,
      shopifyOrderId: params.shopifyOrderId,
      status: { in: ["PENDING", "PENDING_CONFIRMATION"] },
    },
    orderBy: { createdAt: "desc" },
  });
  if (pending) {
    const confirmed = await confirmInvoiceRecord({
      shop: params.shop,
      admin: params.admin,
      recordId: pending.id,
      onNotFound: "cancel",
      cancelReason: reason,
    });
    const liveSibling = await prisma.invoiceRecord.findFirst({
      where: {
        shop: params.shop,
        shopifyOrderId: params.shopifyOrderId,
        status: {
          in: [
            "ISSUED",
            "WAITING_TRIGGER",
            "SCHEDULED",
            "ALLOWANCE_PARTIAL",
            "ALLOWANCE_FULL",
          ],
        },
      },
    });
    if (
      !liveSibling &&
      (confirmed.status === "CANCELLED" ||
        confirmed.status === "VOIDED" ||
        confirmed.status === "PENDING" ||
        confirmed.status === "PENDING_CONFIRMATION")
    ) {
      return confirmed;
    }
  }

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
        activeSlot: null,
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

  if (
    orderIsShipped(params.fulfillmentStatus) &&
    (target.status === "ISSUED" || target.status === "ALLOWANCE_PARTIAL")
  ) {
    const manual = await prisma.invoiceRecord.update({
      where: { id: target.id },
      data: {
        status: "NEEDS_MANUAL",
        lastErrorCode: "SHIPPED_CANCEL",
        lastErrorMessage: `訂單已出貨後取消，不自動作廢。待人工：退貨折讓或作廢。${needsManualHint(target.remainAmt)}`,
      },
    });
    await syncInvoiceToShopifyOrder(params.admin, manual.shopifyOrderId, manual);
    return manual;
  }

  if (target.status === "ALLOWANCE_PARTIAL") {
    const cannotVoid = await prisma.invoiceRecord.update({
      where: { id: target.id },
      data: {
        status: "NEEDS_MANUAL",
        lastErrorCode: "LIB10007",
        lastErrorMessage: `訂單已取消，但此發票已有折讓無法作廢。${needsManualHint(target.remainAmt)}`,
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
  itemName?: string;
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

    const requested = Math.round(params.refundAmount);
    const cappedAmount = Math.min(requested, availableAmt);
    if (requested > availableAmt) {
      await prisma.invoiceRecord.update({
        where: { id: invoice.id },
        data: {
          warningCode: "REFUND_EXCEEDS_REMAIN",
          lastErrorMessage: `退款 $${requested} 超過可折讓餘額 $${availableAmt}，已先就餘額開立折讓。`,
        },
      });
    }
    if (cappedAmount <= 0) return null;
    return createAllowanceRecord({
      shop: params.shop,
      admin: params.admin,
      invoiceRecordId: invoice.id,
      amount: cappedAmount,
      itemName: params.itemName || "訂單退款折讓",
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

  const { client } = await requireEzPayClient(params.shop, existing);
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
    const scheduled = scheduledSearchOutcome({
      status: existing.status,
      createStatusTime: existing.createStatusTime,
      searchStatus: res.status,
    });
    if (scheduled === "still_scheduled") {
      return prisma.invoiceRecord.update({
        where: { id: existing.id },
        data: {
          status: "SCHEDULED",
          lastErrorCode: null,
          lastErrorMessage: null,
        },
      });
    }
    if (scheduled === "overdue") {
      return prisma.invoiceRecord.update({
        where: { id: existing.id },
        data: {
          status: "SCHEDULED",
          lastErrorCode: "IMG20004",
          lastErrorMessage:
            "預約開立日已過，向 ezPay 查詢仍回 IMG20004（必要資料不齊全）。",
          rawResponseJson: res.rawText,
        },
      });
    }
    const keepDuplicateCode =
      existing.status === "PENDING_CONFIRMATION" &&
      existing.lastErrorCode === "LIB10003";
    return prisma.invoiceRecord.update({
      where: { id: existing.id },
      data: {
        lastErrorCode: keepDuplicateCode ? "LIB10003" : res.status,
        lastErrorMessage: keepDuplicateCode
          ? (existing.lastErrorMessage ??
            "商店訂單編號已使用，查詢尚未對到發票，不會換號重送。")
          : (res.errorDescription ?? res.message),
      },
    });
  }

  let nextStatus = existing.status;
  if (res.result.InvoiceStatus === "2") {
    nextStatus = "VOIDED";
  } else if (
    res.result.InvoiceStatus === "1" &&
    [
      "WAITING_TRIGGER",
      "SCHEDULED",
      "PENDING",
      "PENDING_CONFIRMATION",
      "CANCEL_PENDING_MANUAL",
    ].includes(existing.status)
  ) {
    nextStatus = "ISSUED";
  }

  const updated = await prisma.invoiceRecord.update({
    where: { id: existing.id },
    data: {
      status: nextStatus,
      activeSlot: nextStatus === "VOIDED" ? null : existing.activeSlot,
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

  const shopSettings = await getOrCreateShopSettings(params.shop);
  const confirmImmediately =
    params.confirmImmediately ??
    allowanceConfirmImmediately(
      invoice.category === "B2B"
        ? shopSettings.b2bAllowanceConfirmMode
        : shopSettings.b2cAllowanceConfirmMode,
    );
  const { client } = await requireEzPayClient(params.shop, invoice);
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

  const { client } = await requireEzPayClient(params.shop, allowance.invoiceRecord);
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

  const nextRemain = remainAfterAllowanceTouch(
    params.action,
    allowance.invoiceRecord.remainAmt,
    allowance.allowanceAmt,
  );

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

  const { client } = await requireEzPayClient(params.shop, allowance.invoiceRecord);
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

  const { client } = await requireEzPayClient(params.shop, invoice);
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

  const { client } = await requireEzPayClient(params.shop, allowance.invoiceRecord);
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

/** LIB10009 and LIB10014 waits. LIB10014 does not replace LIB10009 or consume a retry. */
export async function retryDueInvoiceVoids(now: Date = new Date()): Promise<number> {
  const due = await prisma.invoiceRecord.findMany({
    where: {
      status: "ISSUED",
      voidRetryAfter: { lte: now },
      voidRetryCount: { lt: VOID_RETRY_LIMIT },
      OR: [
        { lastErrorCode: "LIB10009" },
        { lastErrorCode: "LIB10014" },
        { warningCode: "LIB10014" },
      ],
    },
    take: 20,
    orderBy: { voidRetryAfter: "asc" },
  });
  for (const row of due) {
    await voidInvoiceRecord({
      shop: row.shop,
      invoiceRecordId: row.id,
      reason: row.voidReason || "訂單取消",
    });
  }
  return due.length;
}
