import { describe, expect, it } from "vitest";
import { EzPayClient } from "../app/services/ezpay/client";
import {
  aesDecryptEzPay,
  aesEncryptEzPay,
  computeBdvResponseCheckCode,
  computeInvoiceCheckCode,
} from "../app/services/ezpay/crypto";

const TEST_CONFIG = {
  environment: "sandbox" as const,
  merchantId: "3622183",
  hashKey: "abcdefghijklmnopqrstuvwxyzabcdef",
  hashIv: "1234567891234567",
};

describe("EzPayClient", () => {
  it("encrypts issueInvoice payload (including rawUrlEncoded CarrierNum) and verifies CheckCode", async () => {
    let capturedUrl = "";
    let capturedBody = "";

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? "");

      const resultObj = {
        MerchantID: TEST_CONFIG.merchantId,
        InvoiceTransNo: "14061313541640927",
        MerchantOrderNo: "SH1001",
        InvoiceNumber: "AB10000001",
        RandomNum: "0142",
        TotalAmt: "500",
        CheckCode: computeInvoiceCheckCode(
          {
            InvoiceTransNo: "14061313541640927",
            MerchantID: TEST_CONFIG.merchantId,
            MerchantOrderNo: "SH1001",
            RandomNum: "0142",
            TotalAmt: "500",
          },
          TEST_CONFIG.hashKey,
          TEST_CONFIG.hashIv,
        ),
      };

      return new Response(
        JSON.stringify({
          Status: "SUCCESS",
          Message: "電子發票開立成功",
          Result: JSON.stringify(resultObj),
        }),
        { status: 200 },
      );
    };

    const client = new EzPayClient(TEST_CONFIG, mockFetch);
    const res = await client.issueInvoice({
      merchantOrderNo: "SH1001",
      status: "1",
      category: "B2C",
      buyerName: "王大品",
      buyerEmail: "buyer@example.com",
      carrierType: "0",
      carrierNum: "/ABC.123",
      printFlag: "N",
      taxType: "1",
      taxRate: 5,
      amt: 476,
      taxAmt: 24,
      totalAmt: 500,
      itemName: "測試商品",
      itemCount: "1",
      itemUnit: "件",
      itemPrice: "500",
      itemAmt: "500",
    });

    expect(capturedUrl).toBe("https://cinv.ezpay.com.tw/Api/invoice_issue");
    const formParams = new URLSearchParams(capturedBody);
    expect(formParams.get("MerchantID_")).toBe(TEST_CONFIG.merchantId);

    const decryptedPostData = aesDecryptEzPay(
      formParams.get("PostData_") ?? "",
      TEST_CONFIG.hashKey,
      TEST_CONFIG.hashIv,
    );
    // CarrierNum must be rawUrlEncoded once before http_build_query (resulting in %252FABC.123)
    expect(decryptedPostData).toContain("CarrierNum=%252FABC.123");
    expect(decryptedPostData).toContain("Version=1.5");

    expect(res.status).toBe("SUCCESS");
    expect(res.checkCodeValid).toBe(true);
    expect(res.result?.InvoiceNumber).toBe("AB10000001");
  });

  it("calls BDV checkBarCode with CheckValue and decrypts Result", async () => {
    let capturedUrl = "";
    let capturedBody = "";

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body ?? "");

      const encryptedResult = aesEncryptEzPay(
        "CellphoneBarcode=%2FABC.123&IsExist=Y",
        TEST_CONFIG.hashKey,
        TEST_CONFIG.hashIv,
      );
      const checkCode = computeBdvResponseCheckCode(
        encryptedResult,
        TEST_CONFIG.hashKey,
        TEST_CONFIG.hashIv,
      );

      return new Response(
        JSON.stringify({
          Status: "SUCCESS",
          Message: "查詢成功",
          APIID: "barCodeCheck",
          Version: "1.0",
          MerchantID: TEST_CONFIG.merchantId,
          Result: encryptedResult,
          CheckCode: checkCode,
        }),
        { status: 200 },
      );
    };

    const client = new EzPayClient(TEST_CONFIG, mockFetch);
    const res = await client.checkBarCode("/abc.123");

    expect(capturedUrl).toBe(
      "https://cinv.ezpay.com.tw/Api_inv_application/checkBarCode",
    );
    const formParams = new URLSearchParams(capturedBody);
    expect(formParams.get("CheckValue")).toMatch(/^[0-9A-F]{64}$/);
    const decryptedInner = aesDecryptEzPay(
      formParams.get("PostData_") ?? "",
      TEST_CONFIG.hashKey,
      TEST_CONFIG.hashIv,
    );
    // BDV checkBarCode must NOT double-encode CellphoneBarcode
    expect(decryptedInner).toContain("CellphoneBarcode=%2FABC.123");

    expect(res.status).toBe("SUCCESS");
    expect(res.checkCodeValid).toBe(true);
    expect(res.result).toEqual({
      CellphoneBarcode: "/ABC.123",
      IsExist: "Y",
    });
  });

  it("calls allowanceInvalid and sendAllowanceNotify endpoints correctly", async () => {
    const calledUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({
          Status: "SUCCESS",
          Message: "成功",
          Result: "{}",
        }),
        { status: 200 },
      );
    };

    const client = new EzPayClient(TEST_CONFIG, mockFetch);
    await client.invalidAllowance({
      allowanceNo: "A180528100859222",
      invalidReason: "折讓作廢",
    });
    await client.sendAllowanceNotify({
      merchantOrderNo: "SH1001",
      invoiceTransNo: "14061313541640927",
      invoiceNumber: "AB10000001",
      allowanceNo: "A180528100859222",
      notifyEmail: "buyer@example.com",
      contentType: "1",
    });

    expect(calledUrls).toEqual([
      "https://cinv.ezpay.com.tw/Api/allowanceInvalid",
      "https://cinv.ezpay.com.tw/Api_notify/sendAllowanceIssue",
    ]);
  });

  it("rejects responses with tampered CheckCode in issueInvoice and checkBarCode", async () => {
    const mockTamperedInvoiceFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          Status: "SUCCESS",
          Message: "電子發票開立成功",
          Result: JSON.stringify({
            MerchantID: TEST_CONFIG.merchantId,
            InvoiceTransNo: "14061313541640927",
            MerchantOrderNo: "SH1001",
            InvoiceNumber: "AB10000001",
            RandomNum: "0142",
            TotalAmt: "500",
            CheckCode: "0".repeat(64),
          }),
        }),
        { status: 200 },
      );

    const client1 = new EzPayClient(TEST_CONFIG, mockTamperedInvoiceFetch);
    const invRes = await client1.issueInvoice({
      merchantOrderNo: "SH1001",
      status: "1",
      category: "B2C",
      buyerName: "王大品",
      printFlag: "Y",
      taxType: "1",
      taxRate: 5,
      amt: 476,
      taxAmt: 24,
      totalAmt: 500,
      itemName: "商品",
      itemCount: "1",
      itemUnit: "件",
      itemPrice: "500",
      itemAmt: "500",
    });
    expect(invRes.checkCodeValid).toBe(false);
    expect(invRes.status).toBe("CHECKCODE_MISMATCH");
    expect(invRes.result).toBeNull();

    const encryptedResult = aesEncryptEzPay(
      "CellphoneBarcode=%2FABC.123&IsExist=Y",
      TEST_CONFIG.hashKey,
      TEST_CONFIG.hashIv,
    );
    const mockTamperedBdvFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          Status: "SUCCESS",
          Message: "查詢成功",
          Result: encryptedResult,
          CheckCode: "F".repeat(64),
        }),
        { status: 200 },
      );

    const client2 = new EzPayClient(TEST_CONFIG, mockTamperedBdvFetch);
    const bdvRes = await client2.checkBarCode("/ABC.123");
    expect(bdvRes.checkCodeValid).toBe(false);
    expect(bdvRes.status).toBe("CHECKCODE_MISMATCH");
    expect(bdvRes.result).toBeNull();
  });

  it("rejects SUCCESS responses that omit CheckCode instead of trusting them", async () => {
    const invoiceFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          Status: "SUCCESS",
          Message: "電子發票開立成功",
          Result: JSON.stringify({
            MerchantID: TEST_CONFIG.merchantId,
            InvoiceTransNo: "14061313541640927",
            MerchantOrderNo: "SH1001",
            InvoiceNumber: "AB10000001",
            RandomNum: "0142",
            TotalAmt: "500",
          }),
        }),
        { status: 200 },
      );

    const client = new EzPayClient(TEST_CONFIG, invoiceFetch);
    const invRes = await client.issueInvoice({
      merchantOrderNo: "SH1001",
      status: "1",
      category: "B2C",
      buyerName: "王大品",
      printFlag: "Y",
      taxType: "1",
      taxRate: 5,
      amt: 476,
      taxAmt: 24,
      totalAmt: 500,
      itemName: "商品",
      itemCount: "1",
      itemUnit: "件",
      itemPrice: "500",
      itemAmt: "500",
    });
    expect(invRes.status).toBe("CHECKCODE_MISMATCH");
    expect(invRes.result).toBeNull();

    const encryptedResult = aesEncryptEzPay(
      "CellphoneBarcode=%2FABC.123&IsExist=Y",
      TEST_CONFIG.hashKey,
      TEST_CONFIG.hashIv,
    );
    const bdvFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          Status: "SUCCESS",
          Message: "查詢成功",
          Result: encryptedResult,
        }),
        { status: 200 },
      );

    const bdvClient = new EzPayClient(TEST_CONFIG, bdvFetch);
    const bdvRes = await bdvClient.checkBarCode("/ABC.123");
    expect(bdvRes.status).toBe("CHECKCODE_MISMATCH");
    expect(bdvRes.result).toBeNull();
  });

  it("aborts an ezPay request that exceeds the timeout and records HTTP status", async () => {
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const abort = () => {
          const error = new Error("The operation was aborted");
          error.name = "AbortError";
          reject(error);
        };
        if (init?.signal?.aborted) {
          abort();
          return;
        }
        init?.signal?.addEventListener("abort", abort, { once: true });
      });

    const client = new EzPayClient(TEST_CONFIG, hangingFetch, { timeoutMs: 40 });
    await expect(
      client.searchInvoice({
        searchType: "1",
        merchantOrderNo: "SH1001",
        totalAmt: 500,
      }),
    ).rejects.toThrow(/timeout after 40ms/);

    const httpFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ Status: "KEY10014", Message: "TimeOut" }),
        { status: 500 },
      );
    const httpClient = new EzPayClient(TEST_CONFIG, httpFetch, { timeoutMs: 1000 });
    const res = await httpClient.searchInvoice({
      searchType: "1",
      merchantOrderNo: "SH1001",
      totalAmt: 500,
    });
    expect(res.httpStatus).toBe(500);
    expect(res.status).toBe("KEY10014");
  });
});
