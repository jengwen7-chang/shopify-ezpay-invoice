import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "../app/services/crypto-store.server";
import { aesDecryptEzPay, computeInvoiceCheckCode } from "../app/services/ezpay/crypto";
import type { NormalizedShopifyOrder } from "../app/services/order-mapper";

const SHOP = "fix-list.myshopify.com";
const HASH_KEY = "abcdefghijklmnopqrstuvwxyzabcdef";
const HASH_IV = "1234567891234567";
const MERCHANT_ID = "3622183";

vi.mock("~/db.server", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({
      datasources: { db: { url: "file:/tmp/ezpay-invoice-fix-list.sqlite" } },
  });
  return { default: prisma };
});

import prisma from "~/db.server";
import { EzPayClient } from "../app/services/ezpay/client";
import {
  confirmPendingInvoices,
  issueInvoiceForOrder,
  retryPausedAndFailedInvoices,
} from "../app/services/invoice-issue.server";
import {
  listFailedAllowances,
  listNeedsManual,
  listPrintPending,
  markInvoicePrinted,
} from "../app/services/invoice-queues.server";
import {
  createAllowanceRecord,
  handleOrderCancelledInvoice,
  handleOrderRefundAllowance,
  retryDueInvoiceVoids,
  syncInvoiceStatus,
  touchAllowanceRecord,
  voidInvoiceRecord,
} from "../app/services/invoice-workflow.server";

function order(id: string, patch: Partial<NormalizedShopifyOrder> = {}): NormalizedShopifyOrder {
  return {
    shopifyOrderId: id,
    orderName: `#${id.slice(-4)}`,
    email: "buyer@example.com",
    customerName: "王大品",
    billingAddress: "台北市",
    totalPrice: 300,
    totalShippingPrice: 0,
    totalDiscounts: 0,
    currency: "TWD",
    financialStatus: "paid",
    lineItems: [{ title: "商品", quantity: 1, unitPrice: 300, totalDiscount: 0 }],
    attributes: [],
    ...patch,
  };
}

function signedResult(merchantOrderNo: string, totalAmt: string, invoiceNumber: string) {
  const fields = {
    MerchantID: MERCHANT_ID,
    InvoiceTransNo: `T${invoiceNumber}`,
    MerchantOrderNo: merchantOrderNo,
    InvoiceNumber: invoiceNumber,
    RandomNum: "0142",
    TotalAmt: totalAmt,
    InvoiceStatus: "1",
  };
  return { ...fields, CheckCode: computeInvoiceCheckCode(fields, HASH_KEY, HASH_IV) };
}

function jsonResponse(status: string, message: string, result?: unknown): Response {
  return new Response(
    JSON.stringify({
      Status: status,
      Message: message,
      ...(result === undefined ? {} : { Result: JSON.stringify(result) }),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function clientFor(fetchImpl: typeof fetch): EzPayClient {
  return new EzPayClient(
    {
      environment: "sandbox",
      merchantId: MERCHANT_ID,
      hashKey: HASH_KEY,
      hashIv: HASH_IV,
    },
    fetchImpl,
  );
}

function successFetch(invoiceNumber: string): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    if (!url.includes("invoice_issue")) throw new Error(`unexpected ${url}`);
    const body = String(init?.body ?? "");
    const encrypted = new URLSearchParams(body).get("PostData_") ?? "";
    const decrypted = aesDecryptEzPay(encrypted, HASH_KEY, HASH_IV);
    const merchantOrderNo = decodeURIComponent(
      decrypted.match(/(?:^|&)MerchantOrderNo=([^&]*)/)?.[1] ?? "",
    );
    const total = decodeURIComponent(decrypted.match(/(?:^|&)TotalAmt=([^&]*)/)?.[1] ?? "300");
    return jsonResponse("SUCCESS", "開立成功", signedResult(merchantOrderNo, total, invoiceNumber));
  };
}

async function saveKeys(environment: "sandbox" | "production" = "sandbox") {
  await prisma.shopSettings.upsert({
    where: { shop: SHOP },
    create: {
      shop: SHOP,
      ezpayEnvironment: environment,
      ezpayMerchantId: MERCHANT_ID,
      ezpayHashKeyEnc: encryptSecret(HASH_KEY),
      ezpayHashIvEnc: encryptSecret(HASH_IV),
    },
    update: {
      ezpayEnvironment: environment,
      ezpayMerchantId: MERCHANT_ID,
      ezpayHashKeyEnc: encryptSecret(HASH_KEY),
      ezpayHashIvEnc: encryptSecret(HASH_IV),
      issuePausedReason: null,
    },
  });
}

describe("fix list flows", () => {
  beforeAll(() => {
    rmSync("/tmp/ezpay-invoice-fix-list.sqlite", { force: true });
    execSync("npx prisma db push --skip-generate --accept-data-loss", {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: "file:/tmp/ezpay-invoice-fix-list.sqlite" },
      stdio: "pipe",
    });
  }, 60_000);

  beforeEach(async () => {
    await prisma.invoiceIssueLock.deleteMany();
    await prisma.allowanceRecord.deleteMany();
    await prisma.invoiceRecord.deleteMany();
    await prisma.shopSettings.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("F3 skips cancelled and refunded orders and issues a paid order", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      calls += 1;
      return successFetch("AB20000001")(input, init);
    };
    const client = clientFor(fetchImpl);
    const cancelled = await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678801", { cancelledAt: "2026-12-01T00:00:00Z" }),
      ezPayClient: client,
    });
    expect(cancelled.status).toBe("SKIPPED");
    expect(cancelled.lastErrorCode).toBe("ORDER_CANCELLED");
    const refunded = await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678802", { financialStatus: "refunded" }),
      ezPayClient: client,
    });
    expect(refunded.status).toBe("SKIPPED");
    expect(calls).toBe(0);
    const paid = await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678803", { financialStatus: "paid" }),
      ezPayClient: client,
    });
    expect(paid.status).toBe("ISSUED");
    expect(calls).toBe(1);
  });

  it("F5 issues again after switching to production and voids with the sandbox host", async () => {
    await saveKeys("sandbox");
    await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678810"),
      ezPayClient: clientFor(successFetch("AB20000010")),
    });
    await prisma.shopSettings.update({
      where: { shop: SHOP },
      data: { ezpayEnvironment: "production" },
    });
    let secondCalls = 0;
    const again = await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678810"),
      ezPayClient: clientFor(async (input, init) => {
        secondCalls += 1;
        return successFetch("AB20000011")(input, init);
      }),
    });
    expect(secondCalls).toBe(1);
    expect(again.environment).toBe("production");
    expect(await prisma.invoiceRecord.count()).toBe(2);

    const sandbox = await prisma.invoiceRecord.findFirstOrThrow({
      where: { environment: "sandbox" },
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).host).toBe("cinv.ezpay.com.tw");
      return jsonResponse("SUCCESS", "作廢成功", {
        MerchantID: MERCHANT_ID,
        InvoiceNumber: sandbox.invoiceNumber,
      });
    });
    vi.stubGlobal("fetch", fetchImpl);
    const voided = await voidInvoiceRecord({
      shop: SHOP,
      invoiceRecordId: sandbox.id,
      reason: "訂單取消",
    });
    expect(voided.status).toBe("VOIDED");
    expect(fetchImpl).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("F4 marks LIB10008 for a person, schedules LIB10009, and does not void a shipped order", async () => {
    await saveKeys("sandbox");
    const issued = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678820",
        shopifyOrderName: "#8820",
        merchantOrderNo: "SH5912345678820",
        status: "ISSUED",
        invoiceNumber: "AB20000020",
        invoiceTransNo: "TAB20000020",
        totalAmt: 1000,
        remainAmt: 1000,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse("LIB10008", "超過可作廢期限")),
    );
    const manual = await voidInvoiceRecord({
      shop: SHOP,
      invoiceRecordId: issued.id,
      reason: "訂單取消",
    });
    expect(manual.status).toBe("NEEDS_MANUAL");
    expect((await listNeedsManual(SHOP)).some((row) => row.id === manual.id)).toBe(true);
    vi.unstubAllGlobals();

    const fresh = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678821",
        shopifyOrderName: "#8821",
        merchantOrderNo: "SH5912345678821",
        status: "ISSUED",
        invoiceNumber: "AB20000021",
        invoiceTransNo: "TAB20000021",
        totalAmt: 300,
        remainAmt: 300,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse("LIB10009", "尚未上傳")),
    );
    const retry = await voidInvoiceRecord({
      shop: SHOP,
      invoiceRecordId: fresh.id,
      reason: "訂單取消",
    });
    expect(retry.status).toBe("ISSUED");
    expect(retry.voidRetryCount).toBe(1);
    expect(retry.voidRetryAfter).not.toBeNull();
    await prisma.invoiceRecord.update({
      where: { id: fresh.id },
      data: { voidRetryAfter: new Date(Date.now() - 60_000) },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse("SUCCESS", "作廢成功", {
          MerchantID: MERCHANT_ID,
          InvoiceNumber: fresh.invoiceNumber,
        }),
      ),
    );
    expect(await retryDueInvoiceVoids()).toBe(1);
    expect(
      (await prisma.invoiceRecord.findUniqueOrThrow({ where: { id: fresh.id } })).status,
    ).toBe("VOIDED");
    vi.unstubAllGlobals();

    const shipped = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678822",
        shopifyOrderName: "#8822",
        merchantOrderNo: "SH5912345678822",
        status: "ISSUED",
        invoiceNumber: "AB20000022",
        totalAmt: 300,
        remainAmt: 300,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
      },
    });
    const fetchImpl = vi.fn(async () => {
      throw new Error("should not void a shipped order");
    });
    vi.stubGlobal("fetch", fetchImpl);
    const held = await handleOrderCancelledInvoice({
      shop: SHOP,
      shopifyOrderId: shipped.shopifyOrderId,
      fulfillmentStatus: "fulfilled",
    });
    expect(held?.status).toBe("NEEDS_MANUAL");
    expect(fetchImpl).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("F2 keeps the local remain amount when ezPay returns RemainAmt 0", async () => {
    await saveKeys("sandbox");
    const invoice = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678830",
        shopifyOrderName: "#8830",
        merchantOrderNo: "SH5912345678830",
        status: "ISSUED",
        invoiceNumber: "AB20000030",
        totalAmt: 1000,
        remainAmt: 1000,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
        category: "B2C",
      },
    });
    const allowance = await prisma.allowanceRecord.create({
      data: {
        shop: SHOP,
        invoiceRecordId: invoice.id,
        allowanceNo: "AL20000030",
        merchantOrderNo: invoice.merchantOrderNo,
        allowanceAmt: 300,
        status: "WAITING_CONFIRM",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse("SUCCESS", "確認", {
          MerchantID: MERCHANT_ID,
          AllowanceNo: "AL20000030",
          MerchantOrderNo: invoice.merchantOrderNo,
          AllowanceAmt: "0",
          RemainAmt: "0",
        }),
      ),
    );
    await touchAllowanceRecord({
      shop: SHOP,
      allowanceRecordId: allowance.id,
      action: "C",
    });
    const updated = await prisma.invoiceRecord.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(updated.remainAmt).toBe(700);
    expect(updated.status).toBe("ALLOWANCE_PARTIAL");
    vi.unstubAllGlobals();
  });

  it("F7 wait mode issues an allowance with status 0", async () => {
    await saveKeys("sandbox");
    await prisma.shopSettings.update({
      where: { shop: SHOP },
      data: { b2cAllowanceConfirmMode: "wait" },
    });
    const invoice = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678840",
        shopifyOrderName: "#8840",
        merchantOrderNo: "SH5912345678840",
        status: "ISSUED",
        invoiceNumber: "AB20000040",
        totalAmt: 500,
        remainAmt: 500,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
        category: "B2C",
        buyerEmail: "buyer@example.com",
      },
    });
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const encrypted = new URLSearchParams(String(init?.body ?? "")).get("PostData_") ?? "";
      const decrypted = aesDecryptEzPay(encrypted, HASH_KEY, HASH_IV);
      expect(decrypted).toContain("Status=0");
      expect(new URL(String(input)).host).toBe("cinv.ezpay.com.tw");
      return jsonResponse("SUCCESS", "折讓", {
        MerchantID: MERCHANT_ID,
        AllowanceNo: "AL20000040",
        MerchantOrderNo: invoice.merchantOrderNo,
        AllowanceAmt: "100",
        RemainAmt: "400",
      });
    });
    vi.stubGlobal("fetch", fetchImpl);
    const created = await createAllowanceRecord({
      shop: SHOP,
      invoiceRecordId: invoice.id,
      amount: 100,
    });
    expect(created.status).toBe("WAITING_CONFIRM");
    vi.unstubAllGlobals();
  });

  it("F9 lists a B2B invoice until it is marked printed", async () => {
    await saveKeys("sandbox");
    const record = await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678850", {
        totalPrice: 1050,
        lineItems: [{ title: "企業軟體", quantity: 1, unitPrice: 1050, totalDiscount: 0 }],
        attributes: [
          { name: "ezpay_invoice_type", value: "company" },
          { name: "ezpay_buyer_ubn", value: "54352706" },
          { name: "ezpay_buyer_name", value: "測試科技有限公司" },
        ],
      }),
      ezPayClient: clientFor(successFetch("AB20000050")),
    });
    expect(record.printFlag).toBe("Y");
    expect((await listPrintPending(SHOP)).map((row) => row.id)).toContain(record.id);
    await markInvoicePrinted(SHOP, record.id);
    expect(await listPrintPending(SHOP)).toEqual([]);
  });

  it("F10 pauses on INV90006 and resumes the queue", async () => {
    await saveKeys("sandbox");
    let blockedCalls = 0;
    await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678860"),
      ezPayClient: clientFor(async () => {
        blockedCalls += 1;
        return jsonResponse("INV90006", "可開立張數已用罄");
      }),
    });
    const paused = await prisma.shopSettings.findUniqueOrThrow({ where: { shop: SHOP } });
    expect(paused.issuePausedReason).toBe("INV90006");
    const queued = await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678861"),
      ezPayClient: clientFor(async () => {
        blockedCalls += 1;
        throw new Error("paused shop must not call ezPay");
      }),
    });
    expect(queued.status).toBe("QUEUED");
    expect(blockedCalls).toBe(1);
    await retryPausedAndFailedInvoices({
      shop: SHOP,
      ezPayClient: clientFor(async (input, init) => {
        const url = String(input);
        if (url.includes("invoice_search")) return jsonResponse("INV20006", "查無發票資料");
        return successFetch("AB20000060")(input, init);
      }),
      loadOrder: async (id) => order(id),
    });
    const after = await prisma.shopSettings.findUniqueOrThrow({ where: { shop: SHOP } });
    expect(after.issuePausedReason).toBeNull();
    const rows = await prisma.invoiceRecord.findMany();
    expect(rows.some((row) => row.status === "ISSUED")).toBe(true);
  });

  it("F12 does not auto-resend a confirmation older than 24 hours", async () => {
    const created = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678870",
        shopifyOrderName: "#8870",
        merchantOrderNo: "SH5912345678870",
        status: "PENDING_CONFIRMATION",
        totalAmt: 300,
        remainAmt: 300,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
        lastErrorCode: "KEY10014",
      },
    });
    const createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const updatedAt = new Date(Date.now() - 6 * 60 * 1000);
    await prisma.$executeRaw`UPDATE "InvoiceRecord" SET "createdAt" = ${createdAt}, "updatedAt" = ${updatedAt} WHERE "id" = ${created.id}`;
    let calls = 0;
    const summary = await confirmPendingInvoices({
      resolveClient: async () =>
        clientFor(async () => {
          calls += 1;
          throw new Error("too old to resend");
        }),
    });
    expect(calls).toBe(0);
    expect(summary.checked).toBe(0);
  });

  it("F14 caps a refund at the remain amount and lists a failed allowance", async () => {
    await saveKeys("sandbox");
    const invoice = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678880",
        shopifyOrderName: "#8880",
        merchantOrderNo: "SH5912345678880",
        status: "ISSUED",
        invoiceNumber: "AB20000080",
        totalAmt: 1000,
        remainAmt: 800,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
        category: "B2C",
        buyerEmail: "buyer@example.com",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse("SUCCESS", "折讓", {
          MerchantID: MERCHANT_ID,
          AllowanceNo: "AL20000080",
          MerchantOrderNo: invoice.merchantOrderNo,
          AllowanceAmt: "800",
          RemainAmt: "0",
        }),
      ),
    );
    const allowance = await handleOrderRefundAllowance({
      shop: SHOP,
      shopifyOrderId: invoice.shopifyOrderId,
      refundAmount: 1000,
      itemName: "藍色上衣",
    });
    expect(allowance?.allowanceAmt).toBe(800);
    const warned = await prisma.invoiceRecord.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(warned.warningCode).toBe("REFUND_EXCEEDS_REMAIN");
    vi.unstubAllGlobals();

    await prisma.allowanceRecord.create({
      data: {
        shop: SHOP,
        invoiceRecordId: invoice.id,
        merchantOrderNo: invoice.merchantOrderNo,
        allowanceAmt: 10,
        status: "FAILED",
        lastErrorCode: "IAI10005",
        lastErrorMessage: "折讓新增失敗",
      },
    });
    expect((await listFailedAllowances(SHOP)).length).toBeGreaterThan(0);
  });

  it("LIB10005 marks the invoice voided, and LIB10014 keeps the original retry", async () => {
    await saveKeys("sandbox");
    const already = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678901",
        shopifyOrderName: "#8901",
        merchantOrderNo: "SH5912345678901",
        status: "ISSUED",
        invoiceNumber: "AB20000001",
        totalAmt: 300,
        remainAmt: 300,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse("LIB10005", "該發票已作廢過，請勿重覆作廢")),
    );
    const voided = await voidInvoiceRecord({
      shop: SHOP,
      invoiceRecordId: already.id,
      reason: "訂單取消",
    });
    expect(voided.status).toBe("VOIDED");
    expect(voided.lastErrorCode).toBeNull();
    vi.unstubAllGlobals();

    const waiting = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678902",
        shopifyOrderName: "#8902",
        merchantOrderNo: "SH5912345678902",
        status: "ISSUED",
        invoiceNumber: "AB20000002",
        totalAmt: 300,
        remainAmt: 300,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
        lastErrorCode: "LIB10009",
        voidRetryCount: 1,
        voidReason: "訂單取消",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse("LIB10014", "該發票號碼24小時內請勿重複發送")),
    );
    const cooled = await voidInvoiceRecord({
      shop: SHOP,
      invoiceRecordId: waiting.id,
      reason: "訂單取消",
    });
    expect(cooled.status).toBe("ISSUED");
    expect(cooled.lastErrorCode).toBe("LIB10009");
    expect(cooled.warningCode).toBe("LIB10014");
    expect(cooled.voidRetryCount).toBe(1);
    expect(cooled.lastErrorMessage).toContain("24 小時內不能再送作廢");
    expect(cooled.voidRetryAfter!.getTime()).toBeGreaterThan(Date.now() + 24 * 60 * 60 * 1000);
    await prisma.invoiceRecord.update({
      where: { id: waiting.id },
      data: { voidRetryAfter: new Date(Date.now() - 1000) },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse("SUCCESS", "作廢成功", {
          MerchantID: MERCHANT_ID,
          InvoiceNumber: waiting.invoiceNumber,
        }),
      ),
    );
    expect(await retryDueInvoiceVoids()).toBeGreaterThanOrEqual(1);
    expect(
      (await prisma.invoiceRecord.findUniqueOrThrow({ where: { id: waiting.id } })).status,
    ).toBe("VOIDED");
    vi.unstubAllGlobals();

    const manual = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678903",
        shopifyOrderName: "#8903",
        merchantOrderNo: "SH5912345678903",
        status: "ISSUED",
        invoiceNumber: "AB20000003",
        totalAmt: 300,
        remainAmt: 300,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse("LIB10014", "該發票號碼24小時內請勿重複發送")),
    );
    const enqueued = await voidInvoiceRecord({
      shop: SHOP,
      invoiceRecordId: manual.id,
      reason: "訂單取消",
    });
    expect(enqueued.lastErrorCode).toBe("LIB10014");
    expect(enqueued.voidRetryCount).toBe(0);
    expect(enqueued.lastErrorMessage).toContain("之後自動重試");
    vi.unstubAllGlobals();
  });

  it("IMG20004 before the scheduled date stays scheduled and is not an error", async () => {
    await saveKeys("sandbox");
    const future = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678904",
        shopifyOrderName: "#8904",
        merchantOrderNo: "SH5912345678904",
        status: "SCHEDULED",
        totalAmt: 300,
        remainAmt: 300,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
        createStatusTime: "2099-01-01",
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse("IMG20004", "必要資料不齊全")),
    );
    const skipped = await syncInvoiceStatus({
      shop: SHOP,
      invoiceRecordId: future.id,
    });
    expect(skipped.status).toBe("SCHEDULED");
    expect(skipped.lastErrorCode).toBeNull();

    await prisma.invoiceRecord.update({
      where: { id: future.id },
      data: { createStatusTime: "2000-01-01" },
    });
    const overdue = await syncInvoiceStatus({
      shop: SHOP,
      invoiceRecordId: future.id,
    });
    expect(overdue.status).toBe("SCHEDULED");
    expect(overdue.lastErrorCode).toBe("IMG20004");
    vi.unstubAllGlobals();
  });

  it("F16 and F17 do not call ezPay for USD, and block reissue after an allowance", async () => {
    let calls = 0;
    const skipped = await issueInvoiceForOrder({
      shop: SHOP,
      order: order("5912345678890", { currency: "USD" }),
      ezPayClient: clientFor(async () => {
        calls += 1;
        throw new Error("currency");
      }),
    });
    expect(skipped.status).toBe("SKIPPED");
    expect(skipped.lastErrorCode).toBe("CURRENCY_NOT_TWD");
    expect(calls).toBe(0);

    const voided = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: "5912345678891",
        shopifyOrderName: "#8891",
        merchantOrderNo: "SH5912345678891",
        status: "VOIDED",
        invoiceNumber: "AB20000091",
        totalAmt: 300,
        remainAmt: 0,
        environment: "sandbox",
        merchantId: MERCHANT_ID,
      },
    });
    await prisma.allowanceRecord.create({
      data: {
        shop: SHOP,
        invoiceRecordId: voided.id,
        merchantOrderNo: voided.merchantOrderNo,
        allowanceAmt: 50,
        status: "CONFIRMED",
      },
    });
    await expect(
      issueInvoiceForOrder({
        shop: SHOP,
        order: order(voided.shopifyOrderId, { totalPrice: 999 }),
        mode: "reissue-voided",
        ezPayClient: clientFor(async () => {
          calls += 1;
          throw new Error("reissue");
        }),
      }),
    ).rejects.toThrow(/折讓/);
    expect(calls).toBe(0);
  });
});
