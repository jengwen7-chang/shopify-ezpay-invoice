import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { aesDecryptEzPay, computeInvoiceCheckCode } from "../app/services/ezpay/crypto";
import type { IssueInvoiceInput } from "../app/services/ezpay/types";
import type { NormalizedShopifyOrder } from "../app/services/order-mapper";
import { mapShopifyOrderToEzPayIssue } from "../app/services/order-mapper";

const DB_URL = "file:/tmp/ezpay-invoice-safety-test.sqlite";
const SHOP = "safety.myshopify.com";
const HASH_KEY = "abcdefghijklmnopqrstuvwxyzabcdef";
const HASH_IV = "1234567891234567";
const MERCHANT_ID = "3622183";

vi.mock("~/db.server", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({
    datasources: {
      db: { url: "file:/tmp/ezpay-invoice-safety-test.sqlite" },
    },
  });
  return { default: prisma };
});

import prisma from "~/db.server";
import { EzPayClient } from "../app/services/ezpay/client";
import {
  confirmInvoiceRecord,
  confirmPendingInvoices,
  issueFromShopifyWebhook,
  issueInvoiceForOrder,
  repairLegacyInvoiceSlots,
} from "../app/services/invoice-issue.server";

const baseSettings = {
  issueMode: "immediate",
  scheduleDays: 7,
  defaultTaxType: "1",
  defaultTaxRate: 5,
  defaultB2cCarrierMode: "ezpay_member",
};

function order(id: string, total = 300): NormalizedShopifyOrder {
  return {
    shopifyOrderId: id,
    orderName: `#${id.slice(-4)}`,
    email: "buyer@example.com",
    customerName: "王大品",
    billingAddress: "台北市",
    totalPrice: total,
    totalShippingPrice: 0,
    totalDiscounts: 0,
    lineItems: [
      { title: "商品", quantity: 1, unitPrice: total, totalDiscount: 0 },
    ],
    attributes: [],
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
  return {
    ...fields,
    CheckCode: computeInvoiceCheckCode(fields, HASH_KEY, HASH_IV),
  };
}

function jsonResponse(
  status: string,
  message: string,
  result: unknown,
  httpStatus = 200,
): Response {
  return new Response(
    JSON.stringify({
      Status: status,
      Message: message,
      ...(result === undefined ? {} : { Result: JSON.stringify(result) }),
    }),
    { status: httpStatus, headers: { "Content-Type": "application/json" } },
  );
}

function clientFor(fetchImpl: typeof fetch, timeoutMs = 1000): EzPayClient {
  return new EzPayClient(
    {
      environment: "sandbox",
      merchantId: MERCHANT_ID,
      hashKey: HASH_KEY,
      hashIv: HASH_IV,
    },
    fetchImpl,
    { timeoutMs },
  );
}

async function setUpdatedMinutesAgo(id: string, minutes: number) {
  const at = new Date(Date.now() - minutes * 60 * 1000);
  await prisma.$executeRaw`UPDATE "InvoiceRecord" SET "updatedAt" = ${at} WHERE "id" = ${id}`;
}

function merchantOrderFromBody(body: string): string {
  const encrypted = new URLSearchParams(body).get("PostData_") ?? "";
  const decrypted = aesDecryptEzPay(encrypted, HASH_KEY, HASH_IV);
  const match = decrypted.match(/(?:^|&)MerchantOrderNo=([^&]*)/);
  return decodeURIComponent(match?.[1] ?? "");
}

describe("invoice issue safety", () => {
  beforeAll(() => {
    rmSync("/tmp/ezpay-invoice-safety-test.sqlite", { force: true });
    execSync("npx prisma db push --skip-generate --accept-data-loss", {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: DB_URL },
      stdio: "pipe",
    });
  }, 60_000);

  beforeEach(async () => {
    await prisma.invoiceIssueLock.deleteMany();
    await prisma.allowanceRecord.deleteMany();
    await prisma.invoiceRecord.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("does not reissue when a timeout is followed by a search that finds the invoice", async () => {
    const id = "5912345678904";
    let issueCalls = 0;
    const numbers: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("invoice_issue")) {
        issueCalls += 1;
        numbers.push(merchantOrderFromBody(String(init?.body ?? "")));
        return await new Promise((_resolve, reject) => {
          const abort = () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          };
          if (init?.signal?.aborted) {
            abort();
            return;
          }
          init?.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      if (url.includes("invoice_search")) {
        return jsonResponse(
          "SUCCESS",
          "查詢成功",
          signedResult("SH5912345678904", "300", "AB10000011"),
        );
      }
      throw new Error(`unexpected ${url}`);
    };

    const record = await issueInvoiceForOrder({
      shop: SHOP,
      order: order(id),
      ezPayClient: clientFor(fetchImpl, 40),
    });

    expect(issueCalls).toBe(1);
    expect(numbers).toEqual(["SH5912345678904"]);
    expect(record.status).toBe("ISSUED");
    expect(record.invoiceNumber).toBe("AB10000011");
    expect(record.invoiceTransNo).toBe("TAB10000011");
    expect(await prisma.invoiceRecord.count()).toBe(1);
  });

  it("reissues the same MerchantOrderNo when search says the invoice does not exist", async () => {
    const id = "5912345678905";
    let issueCalls = 0;
    const numbers: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = String(init?.body ?? "");
      if (url.includes("invoice_issue")) {
        issueCalls += 1;
        numbers.push(merchantOrderFromBody(body));
        if (issueCalls === 1) {
          throw new Error("socket hang up");
        }
        return jsonResponse(
          "SUCCESS",
          "開立成功",
          signedResult("SH5912345678905", "300", "AB10000012"),
        );
      }
      if (url.includes("invoice_search")) {
        return jsonResponse("INV20006", "查無發票資料", undefined);
      }
      throw new Error(`unexpected ${url}`);
    };

    const record = await issueInvoiceForOrder({
      shop: SHOP,
      order: order(id),
      ezPayClient: clientFor(fetchImpl),
    });

    expect(issueCalls).toBe(2);
    expect(numbers).toEqual(["SH5912345678905", "SH5912345678905"]);
    expect(record.status).toBe("ISSUED");
    expect(record.merchantOrderNo).toBe("SH5912345678905");
    expect(await prisma.invoiceRecord.count()).toBe(1);
  });

  it("does not reissue when the follow-up search also fails", async () => {
    const id = "5912345678906";
    let issueCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("invoice_issue")) {
        issueCalls += 1;
        throw new Error("network down");
      }
      if (url.includes("invoice_search")) {
        throw new Error("search failed");
      }
      throw new Error(`unexpected ${url}`);
    };

    const outcome = await issueFromShopifyWebhook({
      shop: SHOP,
      order: order(id),
      ezPayClient: clientFor(fetchImpl),
    });

    expect(outcome).toEqual({ retryable: true });
    expect(issueCalls).toBe(1);
    const rows = await prisma.invoiceRecord.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("PENDING_CONFIRMATION");
    expect(rows[0]?.merchantOrderNo).toBe("SH5912345678906");
    expect(rows[0]?.lastErrorCode).toBe("NETWORK_AMBIGUOUS_ERROR");
  });

  it("treats a second trigger and an overlapping trigger as one issue", async () => {
    const id = "5912345678907";
    let issueCalls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("invoice_issue")) {
        issueCalls += 1;
        await gate;
        return jsonResponse(
          "SUCCESS",
          "開立成功",
          signedResult(
            merchantOrderFromBody(String(init?.body ?? "")),
            "300",
            "AB10000013",
          ),
        );
      }
      throw new Error(`unexpected ${url}`);
    };
    const ezPayClient = clientFor(fetchImpl);
    const params = { shop: SHOP, order: order(id), ezPayClient };

    const first = issueFromShopifyWebhook(params);
    const second = issueFromShopifyWebhook(params);
    const quick = await Promise.race([
      second.then((value) => ({ kind: "second" as const, value })),
      first.then((value) => ({ kind: "first" as const, value })),
    ]);
    // The loser returns as soon as the order lock is taken, which can be
    // before the winner has reached the ezPay HTTP call.
    expect(quick.value).toEqual({ retryable: true });
    release();
    const settled = await Promise.all([first, second]);
    expect(issueCalls).toBe(1);
    expect(settled.filter((item) => item?.retryable)).toHaveLength(1);
    expect(issueCalls).toBe(1);

    const again = await issueFromShopifyWebhook(params);
    expect(again).toBeUndefined();
    expect(issueCalls).toBe(1);
    const rows = await prisma.invoiceRecord.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("ISSUED");
    expect(rows[0]?.merchantOrderNo).not.toMatch(/_\d+$/);
  });

  it("handles LIB10003 by querying, and does not send another issue when search misses", async () => {
    const foundId = "5912345678908";
    let issueCalls = 0;
    const fetchFound: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("invoice_issue")) {
        issueCalls += 1;
        return jsonResponse("LIB10003", "商店自訂編號重覆", undefined);
      }
      if (url.includes("invoice_search")) {
        const merchantOrderNo = "SH5912345678908";
        return jsonResponse(
          "SUCCESS",
          "查詢成功",
          signedResult(merchantOrderNo, "300", "AB10000014"),
        );
      }
      throw new Error(`unexpected ${url} ${init?.method}`);
    };

    const found = await issueInvoiceForOrder({
      shop: SHOP,
      order: order(foundId),
      ezPayClient: clientFor(fetchFound),
    });
    expect(issueCalls).toBe(1);
    expect(found.status).toBe("ISSUED");
    expect(found.invoiceNumber).toBe("AB10000014");

    const missingId = "5912345678909";
    let missingIssues = 0;
    const fetchMissing: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("invoice_issue")) {
        missingIssues += 1;
        return jsonResponse("LIB10003", "商店自訂編號重覆", undefined);
      }
      if (url.includes("invoice_search")) {
        return jsonResponse("INV20006", "查無發票資料", undefined);
      }
      throw new Error(`unexpected ${url}`);
    };
    const missing = await issueInvoiceForOrder({
      shop: SHOP,
      order: order(missingId),
      ezPayClient: clientFor(fetchMissing),
    });
    expect(missingIssues).toBe(1);
    expect(missing.status).toBe("PENDING_CONFIRMATION");
    expect(missing.lastErrorCode).toBe("LIB10003");
    expect(missing.merchantOrderNo).toBe("SH5912345678909");
  });

  it.each([
    ["KEY10014", 200, "KEY10014", "81001"],
    ["NOR10001", 200, "NOR10001", "81002"],
    ["INV10021", 200, "INV10021", "81003"],
    ["HTTP 500", 500, "INV10021", "81004"],
  ] as const)(
    "queries instead of issuing again after %s",
    async (_label, httpStatus, ezStatus, id) => {
      let issueCalls = 0;
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("invoice_issue")) {
          issueCalls += 1;
          return jsonResponse(ezStatus, ezStatus, undefined, httpStatus);
        }
        if (url.includes("invoice_search")) {
          return jsonResponse(
            "SUCCESS",
            "查詢成功",
            signedResult(`SH${id}`, "300", `AB${id.slice(-8)}`),
          );
        }
        throw new Error(`unexpected ${url}`);
      };
      const record = await issueInvoiceForOrder({
        shop: SHOP,
        order: order(id),
        ezPayClient: clientFor(fetchImpl),
      });
      expect(issueCalls).toBe(1);
      expect(record.status).toBe("ISSUED");
      expect(record.merchantOrderNo).toBe(`SH${id}`);
    },
  );

  it("adopts the invoice from search when the issue response fails CheckCode", async () => {
    const id = "5912345678910";
    let issueCalls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("invoice_issue")) {
        issueCalls += 1;
        return jsonResponse("SUCCESS", "開立成功", {
          MerchantID: MERCHANT_ID,
          InvoiceTransNo: "T-bad",
          MerchantOrderNo: `SH${id}`,
          InvoiceNumber: "AB10000020",
          RandomNum: "0142",
          TotalAmt: "300",
          CheckCode: "not-the-real-code",
        });
      }
      if (url.includes("invoice_search")) {
        return jsonResponse(
          "SUCCESS",
          "查詢成功",
          signedResult(`SH${id}`, "300", "AB10000021"),
        );
      }
      throw new Error(`unexpected ${url}`);
    };
    const record = await issueInvoiceForOrder({
      shop: SHOP,
      order: order(id),
      ezPayClient: clientFor(fetchImpl),
    });
    expect(issueCalls).toBe(1);
    expect(record.status).toBe("ISSUED");
    expect(record.invoiceNumber).toBe("AB10000021");
  });

  it("leaves a definitive ezPay rejection on the same number until a person retries", async () => {
    const id = "5912345678911";
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      calls += 1;
      const url = String(input);
      if (url.includes("invoice_issue")) {
        return jsonResponse("INV90005", "期間內無Kiosk可用合約", undefined);
      }
      throw new Error(`unexpected ${url}`);
    };
    const client = clientFor(fetchImpl);
    const first = await issueInvoiceForOrder({
      shop: SHOP,
      order: order(id),
      ezPayClient: client,
    });
    expect(first.status).toBe("FAILED");
    expect(first.lastErrorCode).toBe("INV90005");

    const second = await issueFromShopifyWebhook({
      shop: SHOP,
      order: order(id),
      ezPayClient: client,
    });
    expect(second).toBeUndefined();
    expect(calls).toBe(1);
    expect(await prisma.invoiceRecord.count()).toBe(1);
  });

  it("reuses a legacy suffixed number when retrying a failed row", async () => {
    const id = "5912345678912";
    await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8912",
        merchantOrderNo: "SH5912345678912_2",
        status: "FAILED",
        totalAmt: 300,
        remainAmt: 300,
        activeSlot: `${SHOP}:${id}`,
        lastErrorCode: "INV90005",
        lastErrorMessage: "no contract",
        rawResponseJson: "{\"Status\":\"INV90005\"}",
      },
    });
    let numbers: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("invoice_search")) {
        return jsonResponse("INV20006", "查無發票資料", undefined);
      }
      if (url.includes("invoice_issue")) {
        numbers.push(merchantOrderFromBody(String(init?.body ?? "")));
        return jsonResponse(
          "SUCCESS",
          "開立成功",
          signedResult("SH5912345678912_2", "300", "AB10000030"),
        );
      }
      throw new Error(`unexpected ${url}`);
    };
    const auto = await issueFromShopifyWebhook({
      shop: SHOP,
      order: order(id),
      ezPayClient: clientFor(fetchImpl),
    });
    expect(auto).toBeUndefined();
    expect(numbers).toEqual([]);

    const retried = await issueInvoiceForOrder({
      shop: SHOP,
      order: order(id),
      mode: "retry-same",
      ezPayClient: clientFor(fetchImpl),
    });
    expect(numbers).toEqual(["SH5912345678912_2"]);
    expect(retried.merchantOrderNo).toBe("SH5912345678912_2");
    expect(retried.status).toBe("ISSUED");
    expect(await prisma.invoiceRecord.count()).toBe(1);
  });

  it("allocates an R-generation number only for a confirmed void reissue", async () => {
    const id = "5912345678913";
    await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8913",
        merchantOrderNo: `SH${id}`,
        status: "VOIDED",
        invoiceNumber: "AB10000040",
        invoiceTransNo: "T40",
        totalAmt: 300,
        remainAmt: 0,
        activeSlot: null,
        voidedAt: new Date(),
      },
    });
    const auto = await issueFromShopifyWebhook({
      shop: SHOP,
      order: order(id),
      ezPayClient: clientFor(async () => {
        throw new Error("auto path must not call ezPay");
      }),
    });
    expect(auto).toBeUndefined();

    let issuedNumber = "";
    const record = await issueInvoiceForOrder({
      shop: SHOP,
      order: order(id),
      mode: "reissue-voided",
      ezPayClient: clientFor(async (input, init) => {
        const url = String(input);
        if (!url.includes("invoice_issue")) {
          throw new Error(`unexpected ${url}`);
        }
        issuedNumber = merchantOrderFromBody(String(init?.body ?? ""));
        return jsonResponse(
          "SUCCESS",
          "開立成功",
          signedResult(issuedNumber, "300", "AB10000041"),
        );
      }),
    });
    expect(issuedNumber).toBe(`SH${id}R2`);
    expect(record.merchantOrderNo).toBe(`SH${id}R2`);
    expect(record.status).toBe("ISSUED");
    const rows = await prisma.invoiceRecord.findMany({ orderBy: { createdAt: "asc" } });
    expect(rows.map((row) => row.status)).toEqual(["VOIDED", "ISSUED"]);
    expect(rows[0]?.merchantOrderNo).toBe(`SH${id}`);
  });

  it("confirms a pending row from the background job without a new number", async () => {
    const id = "5912345678914";
    const mapped: IssueInvoiceInput = mapShopifyOrderToEzPayIssue(
      order(id),
      baseSettings,
      `SH${id}`,
    );
    const created = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8914",
        merchantOrderNo: `SH${id}`,
        status: "PENDING_CONFIRMATION",
        totalAmt: mapped.totalAmt,
        remainAmt: mapped.totalAmt,
        activeSlot: `${SHOP}:${id}`,
        lastErrorCode: "NETWORK_AMBIGUOUS_ERROR",
        rawRequestJson: JSON.stringify(mapped),
      },
    });
    await setUpdatedMinutesAgo(created.id, 6);

    let issueCalls = 0;
    const summary = await confirmPendingInvoices({
      resolveClient: async () =>
        clientFor(async (input, init) => {
          const url = String(input);
          if (url.includes("invoice_issue")) {
            issueCalls += 1;
            return jsonResponse("INV10021", "異常終止", undefined);
          }
          if (url.includes("invoice_search")) {
            return jsonResponse(
              "SUCCESS",
              "查詢成功",
              signedResult(`SH${id}`, String(mapped.totalAmt), "AB10000050"),
            );
          }
          throw new Error(`unexpected ${url} ${init?.method}`);
        }),
    });

    expect(issueCalls).toBe(0);
    expect(summary.resolved).toBe(1);
    const row = await prisma.invoiceRecord.findFirstOrThrow();
    expect(row.status).toBe("ISSUED");
    expect(row.merchantOrderNo).toBe(`SH${id}`);
  });

  it("background reissue after INV20006 keeps the stored MerchantOrderNo", async () => {
    const id = "5912345678915";
    const mapped = mapShopifyOrderToEzPayIssue(order(id), baseSettings, `SH${id}`);
    const created = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8915",
        merchantOrderNo: `SH${id}`,
        status: "PENDING_CONFIRMATION",
        totalAmt: mapped.totalAmt,
        remainAmt: mapped.totalAmt,
        activeSlot: `${SHOP}:${id}`,
        lastErrorCode: "KEY10014",
        rawRequestJson: JSON.stringify(mapped),
      },
    });
    await setUpdatedMinutesAgo(created.id, 6);
    const numbers: string[] = [];
    await confirmPendingInvoices({
      resolveClient: async () =>
        clientFor(async (input, init) => {
          const url = String(input);
          if (url.includes("invoice_search")) {
            return jsonResponse("INV20006", "查無發票資料", undefined);
          }
          if (url.includes("invoice_issue")) {
            numbers.push(merchantOrderFromBody(String(init?.body ?? "")));
            return jsonResponse(
              "SUCCESS",
              "開立成功",
              signedResult(`SH${id}`, String(mapped.totalAmt), "AB10000051"),
            );
          }
          throw new Error(`unexpected ${url}`);
        }),
    });
    expect(numbers).toEqual([`SH${id}`]);
    const row = await prisma.invoiceRecord.findFirstOrThrow();
    expect(row.status).toBe("ISSUED");
    expect(row.merchantOrderNo).toBe(`SH${id}`);
  });

  it("does not query the same merchant order number again within five minutes", async () => {
    const id = "5912345678919";
    const mapped = mapShopifyOrderToEzPayIssue(order(id), baseSettings, `SH${id}`);
    const created = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8919",
        merchantOrderNo: `SH${id}`,
        status: "PENDING_CONFIRMATION",
        totalAmt: mapped.totalAmt,
        remainAmt: mapped.totalAmt,
        activeSlot: `${SHOP}:${id}`,
        lastErrorCode: "KEY10014",
        rawRequestJson: JSON.stringify(mapped),
      },
    });
    await setUpdatedMinutesAgo(created.id, 4);
    let calls = 0;
    const summary = await confirmPendingInvoices({
      resolveClient: async () =>
        clientFor(async () => {
          calls += 1;
          throw new Error("scheduler should wait");
        }),
    });
    expect(calls).toBe(0);
    expect(summary.checked).toBe(0);
    const row = await prisma.invoiceRecord.findFirstOrThrow();
    expect(row.status).toBe("PENDING_CONFIRMATION");
    expect(row.merchantOrderNo).toBe(`SH${id}`);
  });

  it("reissues only the oldest unknown merchant number when several are unconfirmed", async () => {
    const id = "5912345678918";
    const olderNo = `SH${id}_2`;
    const newerNo = `SH${id}_3`;
    const olderMapped = mapShopifyOrderToEzPayIssue(order(id), baseSettings, olderNo);
    const newerMapped = mapShopifyOrderToEzPayIssue(order(id), baseSettings, newerNo);
    const older = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8918",
        merchantOrderNo: olderNo,
        status: "PENDING_CONFIRMATION",
        totalAmt: olderMapped.totalAmt,
        remainAmt: olderMapped.totalAmt,
        activeSlot: `${SHOP}:${id}`,
        lastErrorCode: "KEY10014",
        rawRequestJson: JSON.stringify(olderMapped),
      },
    });
    const newer = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8918",
        merchantOrderNo: newerNo,
        status: "PENDING_CONFIRMATION",
        totalAmt: newerMapped.totalAmt,
        remainAmt: newerMapped.totalAmt,
        lastErrorCode: "NOR10001",
        rawRequestJson: JSON.stringify(newerMapped),
      },
    });
    await setUpdatedMinutesAgo(older.id, 6);
    await setUpdatedMinutesAgo(newer.id, 6);
    const numbers: string[] = [];
    await confirmPendingInvoices({
      resolveClient: async () =>
        clientFor(async (input, init) => {
          const url = String(input);
          if (url.includes("invoice_search")) {
            return jsonResponse("INV20006", "查無發票資料", undefined);
          }
          if (url.includes("invoice_issue")) {
            const merchantOrderNo = merchantOrderFromBody(String(init?.body ?? ""));
            numbers.push(merchantOrderNo);
            return jsonResponse(
              "SUCCESS",
              "開立成功",
              signedResult(merchantOrderNo, String(olderMapped.totalAmt), "AB10000070"),
            );
          }
          throw new Error(`unexpected ${url}`);
        }),
    });
    expect(numbers).toEqual([olderNo]);
    const rows = await prisma.invoiceRecord.findMany({
      orderBy: { createdAt: "asc" },
    });
    expect(rows.find((row) => row.merchantOrderNo === olderNo)?.status).toBe(
      "ISSUED",
    );
    expect(rows.find((row) => row.merchantOrderNo === newerNo)?.status).not.toBe(
      "ISSUED",
    );
  });

  it("remembers a cancel while the ezPay lookup is still failing", async () => {
    const id = "5912345678917";
    const created = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8917",
        merchantOrderNo: `SH${id}`,
        status: "PENDING_CONFIRMATION",
        totalAmt: 300,
        remainAmt: 300,
        activeSlot: `${SHOP}:${id}`,
        lastErrorCode: "NETWORK_AMBIGUOUS_ERROR",
      },
    });
    let issueCalls = 0;
    const updated = await confirmInvoiceRecord({
      shop: SHOP,
      recordId: created.id,
      onNotFound: "cancel",
      cancelReason: "訂單取消",
      ezPayClient: clientFor(async (input) => {
        const url = String(input);
        if (url.includes("invoice_issue")) {
          issueCalls += 1;
        }
        throw new Error("search down");
      }),
    });
    expect(issueCalls).toBe(0);
    expect(updated.status).toBe("PENDING_CONFIRMATION");
    expect(updated.voidReason).toBe("訂單取消");
    expect(updated.merchantOrderNo).toBe(`SH${id}`);
  });

  it("keeps one active slot when older suffixed invoices already exist", async () => {
    const id = "5912345678916";
    const older = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8916",
        merchantOrderNo: `SH${id}_2`,
        status: "ISSUED",
        invoiceNumber: "AB10000060",
        invoiceTransNo: "T60",
        totalAmt: 300,
        remainAmt: 300,
        updatedAt: new Date(Date.now() - 86_400_000),
      },
    });
    const newer = await prisma.invoiceRecord.create({
      data: {
        shop: SHOP,
        shopifyOrderId: id,
        shopifyOrderName: "#8916",
        merchantOrderNo: `SH${id}_3`,
        status: "ISSUED",
        invoiceNumber: "AB10000061",
        invoiceTransNo: "T61",
        totalAmt: 300,
        remainAmt: 300,
      },
    });
    await repairLegacyInvoiceSlots();
    const rows = await prisma.invoiceRecord.findMany();
    const kept = rows.find((row) => row.id === newer.id);
    const extra = rows.find((row) => row.id === older.id);
    expect(kept?.activeSlot).toBe(`${SHOP}:${id}`);
    expect(extra?.activeSlot).toBeNull();
    expect(extra?.lastErrorCode).toBe("LEGACY_DUPLICATE_ACTIVE");
    expect(extra?.merchantOrderNo).toBe(`SH${id}_2`);
    expect(kept?.merchantOrderNo).toBe(`SH${id}_3`);
  });
});
