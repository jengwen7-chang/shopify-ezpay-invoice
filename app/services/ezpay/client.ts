import {
  aesDecryptEzPay,
  aesEncryptEzPay,
  computeBdvCheckValue,
  computeBdvResponseCheckCode,
  computeInvoiceCheckCode,
  httpBuildQuery,
  rawUrlEncode,
  verifyHashEqual,
} from "./crypto";
import {
  type AllowanceResult,
  type EzPayApiResponse,
  type EzPayConfig,
  type InvalidAllowanceInput,
  type InvalidAllowanceResult,
  type InvalidInvoiceInput,
  type InvalidInvoiceResult,
  type IssueAllowanceInput,
  type IssueInvoiceInput,
  type IssueInvoiceResult,
  type SearchInvoiceInput,
  type SearchInvoiceResult,
  type SendAllowanceNotifyInput,
  type SendInvoiceNotifyInput,
  type TouchAllowanceInput,
  type TouchIssueInvoiceInput,
  type VerifyBarcodeResult,
  type VerifyLoveCodeResult,
  getEzPayErrorDescription,
} from "./types";
import {
  sanitizeMerchantOrderNo,
  truncateInvalidReason,
  validateLoveCodeFormat,
  validateMobileBarcodeFormat,
} from "./validators";
import { DEFAULT_EZPAY_TIMEOUT_MS } from "../invoice-outcome";

export type FetchLike = typeof fetch;

export interface EzPayClientOptions {
  /** Positive milliseconds. Tests may use a short value. The env default is at least 1s. */
  timeoutMs?: number;
}

const EZPAY_HOSTS = {
  sandbox: "https://cinv.ezpay.com.tw",
  production: "https://inv.ezpay.com.tw",
} as const;

function parseJsonResult<T>(rawResult: unknown): T | null {
  if (rawResult === null || rawResult === undefined || rawResult === "") {
    return null;
  }
  if (typeof rawResult === "string") {
    const trimmed = rawResult.trim();
    if (!trimmed) {
      return null;
    }
    return JSON.parse(trimmed) as T;
  }
  if (typeof rawResult === "object") {
    return rawResult as T;
  }
  return null;
}

function parseQueryStringToRecord(queryStr: string): Record<string, string> {
  const out: Record<string, string> = {};
  const params = new URLSearchParams(queryStr);
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function enforceCheckCodeValidity<T>(
  res: EzPayApiResponse<T>,
): EzPayApiResponse<T> {
  if (res.checkCodeValid === false) {
    return {
      ...res,
      status: "CHECKCODE_MISMATCH",
      result: null,
      errorDescription:
        "ezPay 回應簽章 (CheckCode) 驗證失敗，資料可能遭竄改或 HashKey / HashIV 設定不一致",
    };
  }
  return res;
}

/**
 * Invoice issue / touch / search responses always include CheckCode (PDF 附件二).
 * A SUCCESS body that omits it cannot be authenticated, so it is rejected.
 */
function applyInvoiceCheckCode<
  T extends {
    CheckCode?: string;
    InvoiceTransNo?: string;
    MerchantID?: string;
    MerchantOrderNo?: string;
    RandomNum?: string;
    TotalAmt?: string | number;
  },
>(
  res: EzPayApiResponse<T>,
  hashKey: string,
  hashIv: string,
  merchantId: string,
): EzPayApiResponse<T> {
  if (res.status !== "SUCCESS" || !res.result) {
    return res;
  }

  const result = res.result;
  const totalAmt = result.TotalAmt;
  const canVerify = Boolean(
    result.CheckCode &&
      result.InvoiceTransNo &&
      result.MerchantOrderNo &&
      result.RandomNum &&
      totalAmt !== undefined &&
      totalAmt !== null &&
      String(totalAmt) !== "",
  );

  if (!canVerify || !result.CheckCode) {
    return enforceCheckCodeValidity({ ...res, checkCodeValid: false });
  }

  const expected = computeInvoiceCheckCode(
    {
      InvoiceTransNo: String(result.InvoiceTransNo),
      MerchantID: result.MerchantID || merchantId,
      MerchantOrderNo: String(result.MerchantOrderNo),
      RandomNum: String(result.RandomNum),
      TotalAmt: totalAmt as string | number,
    },
    hashKey,
    hashIv,
  );

  return enforceCheckCodeValidity({
    ...res,
    checkCodeValid: verifyHashEqual(expected, result.CheckCode),
  });
}

/**
 * Official-spec HTTP client for ezPay E-Invoice API (`EZP_INVI_1.2.2` + `EZP_BDV_1.0.0` + `EZP_Mail_1.0.1`).
 */
export class EzPayClient {
  private readonly config: EzPayConfig;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    config: EzPayConfig,
    fetchImpl: FetchLike = fetch,
    options: EzPayClientOptions = {},
  ) {
    if (!config.merchantId?.trim()) {
      throw new Error("ezPay MerchantID is required");
    }
    if (!config.hashKey || !config.hashIv) {
      throw new Error("ezPay HashKey and HashIV are required");
    }
    this.config = {
      ...config,
      merchantId: config.merchantId.trim(),
    };
    this.fetchImpl = fetchImpl;
    this.baseUrl = EZPAY_HOSTS[config.environment];
    this.timeoutMs = resolveTimeoutMs(options.timeoutMs);
  }

  /** Host and merchant id only. Hash keys stay private. */
  describeChannel(): {
    environment: EzPayConfig["environment"];
    merchantId: string;
    host: string;
  } {
    return {
      environment: this.config.environment,
      merchantId: this.config.merchantId,
      host: new URL(this.baseUrl).host,
    };
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const parent = init.signal;
    const onParentAbort = () => controller.abort();
    if (parent) {
      if (parent.aborted) {
        controller.abort();
      } else {
        parent.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (isAbortError(err)) {
        throw new Error(`ezPay API timeout after ${this.timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    }
  }

  private nowTimestamp(): string {
    return String(Math.floor(Date.now() / 1000));
  }

  private async postStandardApi<TResult>(
    path: string,
    postDataFields: Record<string, string | number | undefined | null>,
  ): Promise<EzPayApiResponse<TResult>> {
    const queryStr = httpBuildQuery(postDataFields);
    const encrypted = aesEncryptEzPay(
      queryStr,
      this.config.hashKey,
      this.config.hashIv,
    );

    const body = httpBuildQuery({
      MerchantID_: this.config.merchantId,
      PostData_: encrypted,
    });

    const response = await this.fetchWithTimeout(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body,
    });

    const rawText = await response.text();
    let parsed: { Status?: string; Message?: string; Result?: unknown };
    try {
      parsed = JSON.parse(rawText) as {
        Status?: string;
        Message?: string;
        Result?: unknown;
      };
    } catch {
      throw new Error(
        `ezPay API (${path}) returned non-JSON response (HTTP ${response.status}): ${rawText.slice(0, 200)}`,
      );
    }

    const status = parsed.Status ?? "UNKNOWN";
    const message = parsed.Message ?? "";
    const result =
      status === "SUCCESS" ? parseJsonResult<TResult>(parsed.Result) : null;

    return {
      status,
      message,
      rawStatus: status,
      rawText,
      httpStatus: response.status,
      result,
      errorDescription:
        status === "SUCCESS"
          ? undefined
          : getEzPayErrorDescription(status, message),
    };
  }

  /**
   * 4-(1)(2) 開立發票 API (`/Api/invoice_issue`, Version 1.5)
   */
  async issueInvoice(
    input: IssueInvoiceInput,
  ): Promise<EzPayApiResponse<IssueInvoiceResult>> {
    // Encode CarrierNum once. Do not encode it again before this call.
    // Whether `/` and `+` (for example `/ABC+123`) survive the platform parser
    // is still pending a C-area check. Leave this single encoding as it is until then.
    const encodedCarrierNum =
      input.carrierNum && input.carrierNum.trim().length > 0
        ? rawUrlEncode(input.carrierNum.trim())
        : "";

    const payload: Record<string, string | number | undefined | null> = {
      RespondType: "JSON",
      Version: "1.5",
      TimeStamp: this.nowTimestamp(),
      TransNum: input.transNum ?? "",
      MerchantOrderNo: sanitizeMerchantOrderNo(input.merchantOrderNo),
      Status: input.status,
      CreateStatusTime: input.status === "3" ? input.createStatusTime ?? "" : "",
      Category: input.category,
      BuyerName: input.buyerName,
      BuyerUBN: input.buyerUbn ?? "",
      BuyerAddress: input.buyerAddress ?? "",
      BuyerEmail: input.buyerEmail ?? "",
      CarrierType: input.carrierType ?? "",
      CarrierNum: encodedCarrierNum,
      LoveCode: input.loveCode ?? "",
      PrintFlag: input.printFlag,
      KioskPrintFlag: input.kioskPrintFlag ?? "",
      TaxType: input.taxType,
      TaxRate: input.taxRate,
      CustomsClearance: input.customsClearance ?? "",
      Amt: input.amt,
      ...(input.taxType === "9"
        ? {
            AmtSales: input.amtSales ?? 0,
            AmtZero: input.amtZero ?? 0,
            AmtFree: input.amtFree ?? 0,
            ItemTaxType: input.itemTaxType ?? "",
          }
        : {}),
      TaxAmt: input.taxAmt,
      TotalAmt: input.totalAmt,
      ItemName: input.itemName,
      ItemCount: input.itemCount,
      ItemUnit: input.itemUnit,
      ItemPrice: input.itemPrice,
      ItemAmt: input.itemAmt,
      Comment: input.comment ?? "",
    };

    const res = await this.postStandardApi<IssueInvoiceResult>(
      "/Api/invoice_issue",
      payload,
    );

    return applyInvoiceCheckCode(
      res,
      this.config.hashKey,
      this.config.hashIv,
      this.config.merchantId,
    );
  }

  /**
   * 4-(3)(4) 觸發開立發票 API (`/Api/invoice_touch_issue`, Version 1.0)
   */
  async touchIssueInvoice(
    input: TouchIssueInvoiceInput,
  ): Promise<EzPayApiResponse<IssueInvoiceResult>> {
    const res = await this.postStandardApi<IssueInvoiceResult>(
      "/Api/invoice_touch_issue",
      {
        RespondType: "JSON",
        Version: "1.0",
        TimeStamp: this.nowTimestamp(),
        TransNum: input.transNum ?? "",
        InvoiceTransNo: input.invoiceTransNo,
        MerchantOrderNo: sanitizeMerchantOrderNo(input.merchantOrderNo),
        TotalAmt: input.totalAmt,
      },
    );

    return applyInvoiceCheckCode(
      res,
      this.config.hashKey,
      this.config.hashIv,
      this.config.merchantId,
    );
  }

  /**
   * 5 作廢發票 API (`/Api/invoice_invalid`, Version 1.0)
   */
  async invalidInvoice(
    input: InvalidInvoiceInput,
  ): Promise<EzPayApiResponse<InvalidInvoiceResult>> {
    return this.postStandardApi<InvalidInvoiceResult>("/Api/invoice_invalid", {
      RespondType: "JSON",
      Version: "1.0",
      TimeStamp: this.nowTimestamp(),
      InvoiceNumber: input.invoiceNumber.trim().toUpperCase(),
      InvalidReason: truncateInvalidReason(input.invalidReason),
    });
  }

  /**
   * 6-(1)(2) 開立折讓 API (`/Api/allowance_issue`, Version 1.3)
   */
  async issueAllowance(
    input: IssueAllowanceInput,
  ): Promise<EzPayApiResponse<AllowanceResult>> {
    return this.postStandardApi<AllowanceResult>("/Api/allowance_issue", {
      RespondType: "JSON",
      Version: "1.3",
      TimeStamp: this.nowTimestamp(),
      InvoiceNo: input.invoiceNo.trim().toUpperCase(),
      MerchantOrderNo: sanitizeMerchantOrderNo(input.merchantOrderNo),
      ItemName: input.itemName,
      ItemCount: input.itemCount,
      ItemUnit: input.itemUnit,
      ItemPrice: input.itemPrice,
      ItemAmt: input.itemAmt,
      ...(input.taxTypeForMixed
        ? { TaxTypeForMixed: input.taxTypeForMixed }
        : {}),
      ItemTaxAmt: input.itemTaxAmt,
      TotalAmt: input.totalAmt,
      BuyerEmail: input.buyerEmail ?? "",
      Status: input.status,
    });
  }

  /**
   * 6-(3)(4) 觸發確認折讓或取消折讓 API (`/Api/allowance_touch_issue`, Version 1.0)
   */
  async touchAllowance(
    input: TouchAllowanceInput,
  ): Promise<EzPayApiResponse<AllowanceResult>> {
    return this.postStandardApi<AllowanceResult>("/Api/allowance_touch_issue", {
      RespondType: "JSON",
      Version: "1.0",
      TimeStamp: this.nowTimestamp(),
      AllowanceStatus: input.allowanceStatus,
      AllowanceNo: input.allowanceNo.trim(),
      MerchantOrderNo: sanitizeMerchantOrderNo(input.merchantOrderNo),
      TotalAmt: input.totalAmt,
    });
  }

  /**
   * 7 作廢折讓 API (`/Api/allowanceInvalid`, Version 1.0)
   */
  async invalidAllowance(
    input: InvalidAllowanceInput,
  ): Promise<EzPayApiResponse<InvalidAllowanceResult>> {
    return this.postStandardApi<InvalidAllowanceResult>("/Api/allowanceInvalid", {
      RespondType: "JSON",
      Version: "1.0",
      TimeStamp: this.nowTimestamp(),
      AllowanceNo: input.allowanceNo.trim(),
      InvalidReason: truncateInvalidReason(input.invalidReason),
    });
  }

  /**
   * 8 查詢發票 API (`/Api/invoice_search`, Version 1.3)
   */
  async searchInvoice(
    input: SearchInvoiceInput,
  ): Promise<EzPayApiResponse<SearchInvoiceResult>> {
    const res = await this.postStandardApi<SearchInvoiceResult>(
      "/Api/invoice_search",
      {
        RespondType: "JSON",
        Version: "1.3",
        TimeStamp: this.nowTimestamp(),
        SearchType: input.searchType,
        MerchantOrderNo: input.merchantOrderNo ?? "",
        TotalAmt: input.totalAmt ?? "",
        InvoiceNumber: input.invoiceNumber ?? "",
        RandomNum: input.randomNum ?? "",
      },
    );

    return applyInvoiceCheckCode(
      res,
      this.config.hashKey,
      this.config.hashIv,
      this.config.merchantId,
    );
  }

  /**
   * EZP_BDV_1.0.0 手機條碼驗證 (`/Api_inv_application/checkBarCode`)
   */
  async checkBarCode(
    cellphoneBarcode: string,
  ): Promise<EzPayApiResponse<VerifyBarcodeResult>> {
    const check = validateMobileBarcodeFormat(cellphoneBarcode);
    if (!check.valid) {
      return {
        status: "CLIENT_VALIDATION_ERROR",
        message: check.error ?? "手機條碼格式錯誤",
        rawStatus: "CLIENT_VALIDATION_ERROR",
        rawText: "",
        result: null,
        errorDescription: check.error,
      };
    }

    return this.postBdvApi<VerifyBarcodeResult>(
      "/Api_inv_application/checkBarCode",
      {
        TimeStamp: this.nowTimestamp(),
        CellphoneBarcode: check.normalized,
      },
      (record) => ({
        CellphoneBarcode: record.CellphoneBarcode ?? check.normalized,
        IsExist: record.IsExist === "Y" ? "Y" : "N",
      }),
    );
  }

  /**
   * EZP_BDV_1.0.0 捐贈碼驗證 (`/Api_inv_application/checkLoveCode`)
   */
  async checkLoveCode(
    loveCode: string,
  ): Promise<EzPayApiResponse<VerifyLoveCodeResult>> {
    const check = validateLoveCodeFormat(loveCode);
    if (!check.valid) {
      return {
        status: "CLIENT_VALIDATION_ERROR",
        message: check.error ?? "捐贈碼格式錯誤",
        rawStatus: "CLIENT_VALIDATION_ERROR",
        rawText: "",
        result: null,
        errorDescription: check.error,
      };
    }

    return this.postBdvApi<VerifyLoveCodeResult>(
      "/Api_inv_application/checkLoveCode",
      {
        TimeStamp: this.nowTimestamp(),
        LoveCode: check.normalized,
      },
      (record) => ({
        LoveCode: record.LoveCode ?? check.normalized,
        IsExist: record.IsExist === "Y" ? "Y" : "N",
      }),
    );
  }

  private async postBdvApi<TResult>(
    path: string,
    innerPayload: Record<string, string | number>,
    mapRecord: (record: Record<string, string>) => TResult,
  ): Promise<EzPayApiResponse<TResult>> {
    const queryStr = httpBuildQuery(innerPayload);
    const postDataHex = aesEncryptEzPay(
      queryStr,
      this.config.hashKey,
      this.config.hashIv,
    );
    const checkValue = computeBdvCheckValue(
      postDataHex,
      this.config.hashKey,
      this.config.hashIv,
    );

    const body = httpBuildQuery({
      MerchantID_: this.config.merchantId,
      Version: "1.0",
      RespondType: "JSON",
      PostData_: postDataHex,
      CheckValue: checkValue,
    });

    const response = await this.fetchWithTimeout(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body,
    });

    const rawText = await response.text();
    let parsed: {
      Status?: string;
      Message?: string;
      Result?: string;
      CheckCode?: string;
    };
    try {
      parsed = JSON.parse(rawText) as {
        Status?: string;
        Message?: string;
        Result?: string;
        CheckCode?: string;
      };
    } catch {
      throw new Error(
        `ezPay BDV API (${path}) returned non-JSON response (HTTP ${response.status}): ${rawText.slice(0, 200)}`,
      );
    }

    const status = parsed.Status ?? "UNKNOWN";
    const message = parsed.Message ?? "";

    if (status !== "SUCCESS" || !parsed.Result) {
      return {
        status,
        message,
        rawStatus: status,
        rawText,
        httpStatus: response.status,
        result: null,
        errorDescription: getEzPayErrorDescription(status, message),
      };
    }

    if (!parsed.CheckCode) {
      return {
        status: "CHECKCODE_MISMATCH",
        message,
        rawStatus: status,
        rawText,
        httpStatus: response.status,
        result: null,
        checkCodeValid: false,
        errorDescription:
          "ezPay BDV 回應缺少簽章 (CheckCode)，拒絕解密回應資料",
      };
    }

    const expected = computeBdvResponseCheckCode(
      parsed.Result,
      this.config.hashKey,
      this.config.hashIv,
    );
    const checkCodeValid = verifyHashEqual(expected, parsed.CheckCode);
    if (!checkCodeValid) {
      return {
        status: "CHECKCODE_MISMATCH",
        message,
        rawStatus: status,
        rawText,
        httpStatus: response.status,
        result: null,
        checkCodeValid: false,
        errorDescription:
          "ezPay BDV 回應簽章 (CheckCode) 驗證失敗，拒絕解密回應資料",
      };
    }

    const decryptedQuery = aesDecryptEzPay(
      parsed.Result,
      this.config.hashKey,
      this.config.hashIv,
    );
    const record = parseQueryStringToRecord(decryptedQuery);

    return {
      status,
      message,
      rawStatus: status,
      rawText,
      httpStatus: response.status,
      result: mapRecord(record),
      checkCodeValid,
    };
  }

  /**
   * EZP_Mail_1.0.1 補發發票通知 (`/Api_notify/sendInvoiceIssue`, Version 2.1)
   */
  async sendInvoiceNotify(
    input: SendInvoiceNotifyInput,
  ): Promise<EzPayApiResponse<Record<string, unknown>>> {
    return this.postStandardApi<Record<string, unknown>>(
      "/Api_notify/sendInvoiceIssue",
      {
        RespondType: "JSON",
        Version: "2.1",
        TimeStamp: this.nowTimestamp(),
        MerchantOrderNo: sanitizeMerchantOrderNo(input.merchantOrderNo),
        InvoiceTransNo: input.invoiceTransNo,
        InvoiceNumber: input.invoiceNumber.trim().toUpperCase(),
        NotifyType: "1",
        NotifyEmail: input.notifyEmail.trim(),
        InvoiceStatus: input.invoiceStatus,
        ContentType: input.contentType,
      },
    );
  }

  /**
   * EZP_Mail_1.0.1 補發折讓通知 (`/Api_notify/sendAllowanceIssue`, Version 2.1)
   */
  async sendAllowanceNotify(
    input: SendAllowanceNotifyInput,
  ): Promise<EzPayApiResponse<Record<string, unknown>>> {
    return this.postStandardApi<Record<string, unknown>>(
      "/Api_notify/sendAllowanceIssue",
      {
        RespondType: "JSON",
        Version: "2.1",
        TimeStamp: this.nowTimestamp(),
        MerchantOrderNo: sanitizeMerchantOrderNo(input.merchantOrderNo),
        InvoiceTransNo: input.invoiceTransNo,
        InvoiceNumber: input.invoiceNumber.trim().toUpperCase(),
        AllowanceNo: input.allowanceNo.trim(),
        ...(input.allowanceTransNo
          ? { AllowanceTransNo: input.allowanceTransNo }
          : {}),
        NotifyType: "1",
        NotifyEmail: input.notifyEmail.trim(),
        ContentType: input.contentType,
      },
    );
  }
}

function resolveTimeoutMs(explicit: number | undefined): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const fromEnv = Number(process.env.EZPAY_REQUEST_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 1000 && fromEnv <= 120_000) {
    return fromEnv;
  }
  return DEFAULT_EZPAY_TIMEOUT_MS;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = "name" in err ? String((err as { name: unknown }).name) : "";
  return name === "AbortError" || name === "TimeoutError";
}
