import type { InvoiceRecord } from "@prisma/client";
import prisma from "~/db.server";
import { EzPayClient } from "./ezpay/client";
import type {
  EzPayApiResponse,
  IssueInvoiceInput,
  IssueInvoiceResult,
  SearchInvoiceResult,
} from "./ezpay/types";
import {
  InvoiceIssueBusyError,
  renewOrderIssueLock,
  withOrderIssueLock,
} from "./invoice-lock.server";
import {
  LIVE_INVOICE_STATUSES,
  PENDING_CONFIRMATION_STATUS,
  activeSlotFor,
  isAmbiguousEzPayOutcome,
  isDefinitiveInvoiceNotFound,
  isDuplicateMerchantOrderOutcome,
  CONFIRM_RECHECK_INTERVAL_MS,
  isAmbiguousFailureRecord,
  isFreshPendingRecord,
  isLocalPreflightError,
  outcomeNeedsQuery,
  invoiceIssueNeedsWebhookRetry,
  AMBIGUOUS_EZPAY_STATUSES,
  DUPLICATE_MERCHANT_ORDER_STATUS,
  LOCAL_PREFLIGHT_ERROR_CODES,
  AUTO_RESEND_STOP_AFTER_MS,
  isSystemicIssueError,
} from "./invoice-outcome";
import {
  countsAsLiveInvoice,
  invoiceMatchesChannel,
  issueBlockForOrder,
  planVoidFailure,
  reissueBlockReason,
  scheduledSearchOutcome,
  shopChannel,
  type IssueBlock,
  type ShopChannel,
} from "./invoice-policy";
import {
  OrderInvoiceValidationError,
  buildMerchantOrderNo,
  buildReissueMerchantOrderNo,
  mapShopifyOrderToEzPayIssue,
  orderPricedAs,
  type NormalizedShopifyOrder,
  type ParsedInvoiceAttributes,
  type ShopInvoiceMappingSettings,
} from "./order-mapper";
import {
  getDecryptedEzPayConfig,
  getOrCreateShopSettings,
} from "./settings.server";
import {
  type AdminGraphqlClient,
  syncInvoiceToShopifyOrder,
} from "./shopify-order.server";

export { InvoiceIssueBusyError, invoiceIssueNeedsWebhookRetry };

export type IssueInvoiceMode = "auto" | "retry-same" | "reissue-voided";

export interface IssueInvoiceForOrderParams {
  shop: string;
  admin?: AdminGraphqlClient;
  order: NormalizedShopifyOrder;
  /**
   * Kept for older callers. `true` retries a failed or ambiguous invoice with the
   * same MerchantOrderNo. It does not allocate a new number; voided reissue uses `mode`.
   */
  forceRetry?: boolean;
  mode?: IssueInvoiceMode;
  overrideAttrs?: Partial<ParsedInvoiceAttributes>;
  /** Tests inject a client. Production loads the shop's saved ezPay keys. */
  ezPayClient?: EzPayClient;
}

const LIVE = new Set<string>(LIVE_INVOICE_STATUSES);

class RestartDecision extends Error {
  constructor() {
    super("invoice decision restarted");
    this.name = "RestartDecision";
  }
}

class MissingStoredPayload extends Error {
  constructor() {
    super("missing stored ezPay request");
    this.name = "MissingStoredPayload";
  }
}

interface IssueContext {
  shop: string;
  admin?: AdminGraphqlClient;
  order: NormalizedShopifyOrder;
  settings: ShopInvoiceMappingSettings;
  client: EzPayClient;
  overrideAttrs?: Partial<ParsedInvoiceAttributes>;
  /** Background job re-sends the payload we already stored. Webhooks remap the order. */
  preferStored: boolean;
  channel: ShopChannel;
}

interface IssuePlan {
  issueCalls: number;
  reissuesLeft: number;
  onNotFound: "reissue" | "leave" | "cancel";
  cancelReason?: string;
  /** When a lookup itself fails, which status to keep. */
  restoreOnQueryFailure: "FAILED" | "PENDING_CONFIRMATION";
}

function clip(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 500);
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  );
}

async function requireClient(shop: string): Promise<EzPayClient> {
  const config = await getDecryptedEzPayConfig(shop);
  if (!config) {
    throw new Error(
      "尚未設定 ezPay 商店代號、HashKey 或 HashIV，請先至「設定」頁面完成配置。",
    );
  }
  return new EzPayClient(config);
}

async function remember(
  admin: AdminGraphqlClient | undefined,
  record: InvoiceRecord,
): Promise<InvoiceRecord> {
  await syncInvoiceToShopifyOrder(admin, record.shopifyOrderId, record);
  return record;
}

function readStoredIssueInput(record: InvoiceRecord): IssueInvoiceInput | null {
  if (!record.rawRequestJson) {
    return null;
  }
  try {
    const parsed = JSON.parse(record.rawRequestJson) as IssueInvoiceInput;
    if (!parsed || typeof parsed !== "object" || !parsed.itemName) {
      return null;
    }
    return { ...parsed, merchantOrderNo: record.merchantOrderNo };
  } catch {
    return null;
  }
}

function requestedIssueStatus(
  record: InvoiceRecord,
): "0" | "1" | "3" | undefined {
  const stored = readStoredIssueInput(record);
  if (stored?.status === "0" || stored?.status === "1" || stored?.status === "3") {
    return stored.status;
  }
  return undefined;
}

function buildIssueInput(
  ctx: IssueContext,
  record: InvoiceRecord,
  merchantOrderNo: string,
): IssueInvoiceInput {
  if (ctx.preferStored) {
    const stored = readStoredIssueInput(record);
    if (!stored) {
      throw new MissingStoredPayload();
    }
    return { ...stored, merchantOrderNo };
  }
  return mapShopifyOrderToEzPayIssue(
    ctx.order,
    ctx.settings,
    merchantOrderNo,
    ctx.overrideAttrs,
  );
}

function fieldsFromInput(input: IssueInvoiceInput) {
  return {
    merchantOrderNo: input.merchantOrderNo,
    category: input.category,
    buyerName: input.buyerName,
    buyerUbn: input.buyerUbn ?? "",
    buyerEmail: input.buyerEmail ?? "",
    buyerAddress: input.buyerAddress ?? "",
    carrierType: input.carrierType ?? "",
    carrierNum: input.carrierNum ?? "",
    loveCode: input.loveCode ?? "",
    printFlag: input.printFlag,
    taxType: input.taxType,
    taxRate: Number(input.taxRate) || 0,
    amt: input.amt,
    taxAmt: input.taxAmt,
    totalAmt: input.totalAmt,
    remainAmt: input.totalAmt,
    createStatusTime: input.createStatusTime || null,
    rawRequestJson: JSON.stringify(input),
  };
}

function statusAfterSuccessfulIssue(input: IssueInvoiceInput): string {
  if (input.status === "0") return "WAITING_TRIGGER";
  if (input.status === "3") return "SCHEDULED";
  return "ISSUED";
}

function statusFromSearch(
  result: SearchInvoiceResult,
  record: InvoiceRecord,
): string {
  if (result.InvoiceStatus === "2") {
    return "VOIDED";
  }
  const requested = requestedIssueStatus(record);
  if (requested === "0" && !result.InvoiceNumber) {
    return "WAITING_TRIGGER";
  }
  if (requested === "3" && !result.InvoiceNumber) {
    return "SCHEDULED";
  }
  return "ISSUED";
}

function nextReissueMerchantOrderNo(
  orderId: string,
  existing: Array<{ merchantOrderNo: string }>,
): string {
  const used = new Set(existing.map((row) => row.merchantOrderNo));
  for (let generation = 2; generation < 50; generation += 1) {
    const candidate = buildReissueMerchantOrderNo(orderId, generation);
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  throw new Error("無法產生作廢後重開的商店訂單編號");
}

function numberForPreflight(
  orderId: string,
  records: InvoiceRecord[],
  row: InvoiceRecord,
): string {
  const canonical = buildMerchantOrderNo(orderId);
  const usedByOthers = records.some(
    (record) => record.id !== row.id && record.merchantOrderNo === canonical,
  );
  if (!usedByOthers) {
    return canonical;
  }
  return row.merchantOrderNo;
}

async function activeSlotUnlessLiveOther(
  shop: string,
  shopifyOrderId: string,
  recordId: string,
): Promise<string | null> {
  const liveOther = await prisma.invoiceRecord.findFirst({
    where: {
      shop,
      shopifyOrderId,
      NOT: { id: recordId },
      status: { in: [...LIVE_INVOICE_STATUSES] },
    },
    select: { id: true },
  });
  if (liveOther) {
    return null;
  }
  await releaseOtherActiveSlots(shop, shopifyOrderId, recordId);
  return activeSlotFor(shop, shopifyOrderId);
}

/** Lets this row hold the order's single active slot without dropping a live invoice's slot. */
async function releaseOtherActiveSlots(
  shop: string,
  shopifyOrderId: string,
  recordId: string,
) {
  await prisma.invoiceRecord.updateMany({
    where: {
      shop,
      shopifyOrderId,
      NOT: { id: recordId },
      status: { notIn: [...LIVE_INVOICE_STATUSES] },
    },
    data: { activeSlot: null },
  });
}

async function saveRecord(
  id: string,
  data: Parameters<typeof prisma.invoiceRecord.update>[0]["data"],
): Promise<InvoiceRecord> {
  try {
    return await prisma.invoiceRecord.update({ where: { id }, data });
  } catch (err) {
    if (!isUniqueConstraintError(err)) {
      throw err;
    }
    return prisma.invoiceRecord.update({
      where: { id },
      data: {
        status: PENDING_CONFIRMATION_STATUS,
        lastErrorCode: "DUPLICATE_INVOICE_NUMBER",
        lastErrorMessage:
          "ezPay 回傳的發票號碼或交易序號已經在另一筆紀錄裡。請人工核對，系統不會改單號再開一張。",
      },
    });
  }
}

async function markPendingConfirmation(
  ctx: IssueContext,
  record: InvoiceRecord,
  code: string,
  message: string,
  rawResponseJson?: string | null,
): Promise<InvoiceRecord> {
  const slot = await activeSlotUnlessLiveOther(
    ctx.shop,
    record.shopifyOrderId,
    record.id,
  );
  const updated = await prisma.invoiceRecord.update({
    where: { id: record.id },
    data: {
      status: PENDING_CONFIRMATION_STATUS,
      activeSlot: slot,
      lastErrorCode: code,
      lastErrorMessage: clip(message),
      ...(rawResponseJson !== undefined
        ? { rawResponseJson }
        : {}),
    },
  });
  return remember(ctx.admin, updated);
}

async function markDefinitiveFailure(
  ctx: IssueContext,
  record: InvoiceRecord,
  code: string,
  message: string,
  rawResponseJson?: string | null,
): Promise<InvoiceRecord> {
  const slot = await activeSlotUnlessLiveOther(
    ctx.shop,
    record.shopifyOrderId,
    record.id,
  );
  const updated = await prisma.invoiceRecord.update({
    where: { id: record.id },
    data: {
      status: "FAILED",
      activeSlot: slot,
      lastErrorCode: code,
      lastErrorMessage: clip(message),
      ...(rawResponseJson !== undefined ? { rawResponseJson } : {}),
    },
  });
  if (isSystemicIssueError(code)) {
    await prisma.shopSettings.update({
      where: { shop: ctx.shop },
      data: { issuePausedReason: code },
    });
  }
  return remember(ctx.admin, updated);
}

async function markCancelled(
  ctx: IssueContext,
  record: InvoiceRecord,
  reason: string,
): Promise<InvoiceRecord> {
  const updated = await prisma.invoiceRecord.update({
    where: { id: record.id },
    data: {
      status: "CANCELLED",
      activeSlot: null,
      voidedAt: record.voidedAt ?? new Date(),
      voidReason: reason,
      remainAmt: 0,
      lastErrorCode: null,
      lastErrorMessage: null,
    },
  });
  return remember(ctx.admin, updated);
}

async function attemptVoidIssued(
  ctx: IssueContext,
  record: InvoiceRecord,
  reason: string,
): Promise<InvoiceRecord> {
  if (!record.invoiceNumber) {
    return record;
  }
  await renewOrderIssueLock(ctx.shop, record.shopifyOrderId);
  try {
    const res = await ctx.client.invalidInvoice({
      invoiceNumber: record.invoiceNumber,
      invalidReason: reason,
    });
    if (
      (res.status === "SUCCESS" && (res.httpStatus ?? 200) < 500) ||
      res.status === "LIB10005"
    ) {
      if (res.status === "LIB10005") {
        console.info(
          "[ezpay] invoice already voided at ezPay",
          record.invoiceNumber,
          "LIB10005",
        );
      }
      const voided = await prisma.invoiceRecord.update({
        where: { id: record.id },
        data: {
          status: "VOIDED",
          activeSlot: null,
          voidedAt: new Date(),
          voidReason: reason,
          remainAmt: 0,
          lastErrorCode: null,
          lastErrorMessage:
            res.status === "LIB10005"
              ? "ezPay 回覆此發票已經作廢（LIB10005），紀錄已標成作廢。"
              : null,
          warningCode: null,
          voidRetryAfter: null,
          rawResponseJson: res.rawText,
        },
      });
      return remember(ctx.admin, voided);
    }
    const plan = planVoidFailure({
      code: res.status,
      detail: res.errorDescription ?? res.message,
      remainAmt: record.remainAmt,
      voidRetryCount: record.voidRetryCount,
      lastErrorCode: record.lastErrorCode,
    });
    const kept = await prisma.invoiceRecord.update({
      where: { id: record.id },
      data: {
        ...(plan.status ? { status: plan.status } : {}),
        voidReason: reason,
        lastErrorCode: plan.lastErrorCode,
        lastErrorMessage: clip(plan.lastErrorMessage ?? res.status),
        ...(plan.warningCode !== undefined ? { warningCode: plan.warningCode } : {}),
        voidRetryCount: plan.voidRetryCount,
        voidRetryAfter: plan.voidRetryAfter,
        rawResponseJson: res.rawText,
      },
    });
    return remember(ctx.admin, kept);
  } catch (err) {
    const kept = await prisma.invoiceRecord.update({
      where: { id: record.id },
      data: {
        voidReason: reason,
        lastErrorCode: "NETWORK_AMBIGUOUS_ERROR",
        lastErrorMessage: clip(
          err instanceof Error ? err.message : "作廢時連線失敗",
        ),
      },
    });
    return remember(ctx.admin, kept);
  }
}

async function adoptSearchResult(
  ctx: IssueContext,
  record: InvoiceRecord,
  res: EzPayApiResponse<SearchInvoiceResult>,
): Promise<InvoiceRecord> {
  const result = res.result;
  if (!result) {
    return record;
  }
  const nextStatus = statusFromSearch(result, record);
  const released = nextStatus === "VOIDED";
  const updated = await saveRecord(record.id, {
    status: nextStatus,
    activeSlot: released ? null : activeSlotFor(ctx.shop, record.shopifyOrderId),
    invoiceNumber: result.InvoiceNumber || record.invoiceNumber || null,
    invoiceTransNo: result.InvoiceTransNo || record.invoiceTransNo || null,
    randomNum: result.RandomNum || record.randomNum,
    uploadStatus: result.UploadStatus ?? record.uploadStatus,
    barCode: result.BarCode ?? record.barCode,
    qrcodeL: result.QRcodeL ?? record.qrcodeL,
    qrcodeR: result.QRcodeR ?? record.qrcodeR,
    issuedAt:
      nextStatus === "ISSUED"
        ? record.issuedAt ?? new Date()
        : record.issuedAt,
    voidedAt:
      nextStatus === "VOIDED" ? record.voidedAt ?? new Date() : record.voidedAt,
    remainAmt: nextStatus === "VOIDED" ? 0 : record.totalAmt,
    lastErrorCode: null,
    lastErrorMessage: null,
    rawResponseJson: res.rawText,
    voidReason: record.voidReason,
  });
  if (
    updated.status === "ISSUED" &&
    updated.voidReason &&
    updated.invoiceNumber
  ) {
    return attemptVoidIssued(ctx, updated, updated.voidReason);
  }
  return remember(ctx.admin, updated);
}

async function markIssuedFromResponse(
  ctx: IssueContext,
  record: InvoiceRecord,
  input: IssueInvoiceInput,
  res: EzPayApiResponse<IssueInvoiceResult>,
): Promise<InvoiceRecord> {
  const result = res.result;
  const nextStatus = statusAfterSuccessfulIssue(input);
  const updated = await saveRecord(record.id, {
    ...fieldsFromInput(input),
    status: nextStatus,
    activeSlot: activeSlotFor(ctx.shop, record.shopifyOrderId),
    invoiceNumber: result?.InvoiceNumber || null,
    invoiceTransNo: result?.InvoiceTransNo || null,
    randomNum: result?.RandomNum || null,
    barCode: result?.BarCode || null,
    qrcodeL: result?.QRcodeL || null,
    qrcodeR: result?.QRcodeR || null,
    issuedAt: nextStatus === "ISSUED" ? new Date() : null,
    lastErrorCode: null,
    lastErrorMessage: null,
    rawResponseJson: res.rawText,
  });
  return remember(ctx.admin, updated);
}

async function dispatchQuery(
  ctx: IssueContext,
  record: InvoiceRecord,
  plan: IssuePlan,
): Promise<InvoiceRecord> {
  if (record.totalAmt <= 0) {
    return markPendingConfirmation(
      ctx,
      record,
      record.lastErrorCode || "MISSING_TOTAL",
      "沒有金額可向 ezPay 查詢，先保留原商店訂單編號。",
    );
  }

  let search: EzPayApiResponse<SearchInvoiceResult>;
  try {
    await renewOrderIssueLock(ctx.shop, record.shopifyOrderId);
    search = await ctx.client.searchInvoice({
      searchType: "1",
      merchantOrderNo: record.merchantOrderNo,
      totalAmt: record.totalAmt,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "查詢發票時連線失敗";
    const code =
      record.lastErrorCode === "LIB10003"
        ? "LIB10003"
        : "NETWORK_AMBIGUOUS_ERROR";
    if (plan.cancelReason) {
      const parked = await prisma.invoiceRecord.update({
        where: { id: record.id },
        data: {
          status: PENDING_CONFIRMATION_STATUS,
          voidReason: plan.cancelReason,
          activeSlot: activeSlotFor(ctx.shop, record.shopifyOrderId),
          lastErrorCode: code,
          lastErrorMessage: clip(
            `訂單已取消，但還不能確定 ezPay 是否已開立：${message}`,
          ),
        },
      });
      return remember(ctx.admin, parked);
    }
    if (plan.restoreOnQueryFailure === "FAILED") {
      return markDefinitiveFailure(
        ctx,
        record,
        "NETWORK_AMBIGUOUS_ERROR",
        `向 ezPay 查詢失敗，尚未重送開立：${message}`,
      );
    }
    return markPendingConfirmation(
      ctx,
      record,
      code,
      `開立結果還不能確定，向 ezPay 查詢也失敗：${message}`,
    );
  }

  const scheduledSearch = scheduledSearchOutcome({
    status:
      record.status === "SCHEDULED" || requestedIssueStatus(record) === "3"
        ? "SCHEDULED"
        : record.status,
    createStatusTime: record.createStatusTime,
    searchStatus: search.status,
  });
  if (scheduledSearch === "still_scheduled") {
    const waiting = await prisma.invoiceRecord.update({
      where: { id: record.id },
      data: {
        status: "SCHEDULED",
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });
    return remember(ctx.admin, waiting);
  }
  if (scheduledSearch === "overdue") {
    return markDefinitiveFailure(
      ctx,
      record,
      "IMG20004",
      "預約開立日已過，向 ezPay 查詢仍回 IMG20004（必要資料不齊全）。",
      search.rawText,
    );
  }

  if (
    search.status === "SUCCESS" &&
    search.result &&
    (search.httpStatus ?? 200) < 500 &&
    !isAmbiguousEzPayOutcome(search)
  ) {
    return adoptSearchResult(ctx, record, search);
  }

  if (isDefinitiveInvoiceNotFound(search)) {
    if (plan.onNotFound === "cancel") {
      return markCancelled(
        ctx,
        record,
        plan.cancelReason || record.voidReason || "訂單取消",
      );
    }
    const blocked =
      plan.onNotFound !== "reissue" ||
      plan.reissuesLeft <= 0 ||
      record.lastErrorCode === "LIB10003" ||
      Boolean(record.voidReason);
    if (blocked) {
      return markPendingConfirmation(
        ctx,
        record,
        record.lastErrorCode === "LIB10003" ? "LIB10003" : search.status,
        record.lastErrorCode === "LIB10003"
          ? "ezPay 表示這個商店訂單編號已經用過，但查詢還沒有對到發票。先不重送、也不換號。"
          : (search.errorDescription ?? search.message ?? "查無發票資料"),
        search.rawText,
      );
    }
    plan.reissuesLeft -= 1;
    return dispatchIssue(ctx, record, plan);
  }

  const queryCode =
    record.lastErrorCode === "LIB10003" ? "LIB10003" : search.status || "NETWORK_AMBIGUOUS_ERROR";
  const queryMessage = `開立結果還不能確定（查詢：${search.status}）${search.errorDescription ?? search.message ?? ""}`;
  if (plan.restoreOnQueryFailure === "FAILED" && !outcomeNeedsQuery(search)) {
    return markDefinitiveFailure(ctx, record, search.status, queryMessage, search.rawText);
  }
  if (plan.cancelReason) {
    const parked = await prisma.invoiceRecord.update({
      where: { id: record.id },
      data: {
        status: PENDING_CONFIRMATION_STATUS,
        voidReason: plan.cancelReason,
        activeSlot: activeSlotFor(ctx.shop, record.shopifyOrderId),
        lastErrorCode: queryCode,
        lastErrorMessage: clip(queryMessage),
        rawResponseJson: search.rawText,
      },
    });
    return remember(ctx.admin, parked);
  }
  return markPendingConfirmation(
    ctx,
    record,
    queryCode,
    queryMessage,
    search.rawText,
  );
}

async function dispatchIssue(
  ctx: IssueContext,
  record: InvoiceRecord,
  plan: IssuePlan,
): Promise<InvoiceRecord> {
  if (plan.issueCalls >= 2) {
    return record;
  }
  if (record.voidReason && plan.onNotFound !== "reissue") {
    return record;
  }

  let input: IssueInvoiceInput;
  try {
    input = buildIssueInput(ctx, record, record.merchantOrderNo);
  } catch (err) {
    if (err instanceof MissingStoredPayload) {
      return markPendingConfirmation(
        ctx,
        record,
        record.lastErrorCode || "MISSING_STORED_REQUEST",
        "還不能確定 ezPay 是否已開立，而且沒有留存當初的開立內容，背景作業不會重送。請在後台按「向 ezPay 確認後重試」。",
      );
    }
    if (err instanceof OrderInvoiceValidationError) {
      return markDefinitiveFailure(ctx, record, err.code, err.message);
    }
    throw err;
  }

  plan.issueCalls += 1;
  await renewOrderIssueLock(ctx.shop, record.shopifyOrderId);
  const slot = await activeSlotUnlessLiveOther(
    ctx.shop,
    record.shopifyOrderId,
    record.id,
  );
  if (!slot) {
    const liveOther = await prisma.invoiceRecord.findFirst({
      where: {
        shop: ctx.shop,
        shopifyOrderId: record.shopifyOrderId,
        NOT: { id: record.id },
        status: { in: [...LIVE_INVOICE_STATUSES] },
      },
    });
    if (liveOther && invoiceMatchesChannel(liveOther, ctx.channel)) {
      return liveOther;
    }
  }
  if (
    ctx.settings.verifyBarcodeBeforeIssue &&
    input.carrierType === "0" &&
    input.carrierNum
  ) {
    const checked = await ctx.client.checkBarCode(input.carrierNum);
    if (!(checked.status === "SUCCESS" && checked.result?.IsExist === "Y")) {
      input = input.buyerEmail
        ? {
            ...input,
            carrierType: "2",
            carrierNum: input.buyerEmail,
            printFlag: "N",
          }
        : { ...input, carrierType: "", carrierNum: "", printFlag: "Y" };
    }
  }
  const prepared = await prisma.invoiceRecord.update({
    where: { id: record.id },
    data: {
      ...fieldsFromInput(input),
      status: "PENDING",
      activeSlot: slot ?? activeSlotFor(ctx.shop, record.shopifyOrderId),
      environment: ctx.channel.environment,
      merchantId: ctx.channel.merchantId,
      lastErrorCode: null,
      lastErrorMessage: null,
    },
  });

  try {
    const res = await ctx.client.issueInvoice(input);
    if (
      res.status === "SUCCESS" &&
      res.result &&
      (res.httpStatus ?? 200) < 500 &&
      !isAmbiguousEzPayOutcome(res)
    ) {
      return markIssuedFromResponse(ctx, prepared, input, res);
    }
    if (outcomeNeedsQuery(res)) {
      const pending = await markPendingConfirmation(
        ctx,
        prepared,
        res.status,
        res.errorDescription ?? res.message ?? res.status,
        res.rawText,
      );
      if (isDuplicateMerchantOrderOutcome(res)) {
        plan.reissuesLeft = 0;
      }
      return dispatchQuery(ctx, pending, plan);
    }
    return markDefinitiveFailure(
      ctx,
      prepared,
      res.status,
      res.errorDescription ?? res.message ?? res.status,
      res.rawText,
    );
  } catch (err) {
    const pending = await markPendingConfirmation(
      ctx,
      prepared,
      "NETWORK_AMBIGUOUS_ERROR",
      err instanceof Error ? err.message : "ezPay 連線失敗",
    );
    return dispatchQuery(ctx, pending, plan);
  }
}

async function runQueryThenMaybeIssue(
  ctx: IssueContext,
  record: InvoiceRecord,
  plan: IssuePlan,
): Promise<InvoiceRecord> {
  if (isFreshPendingRecord(record)) {
    if (plan.cancelReason) {
      const parked = await prisma.invoiceRecord.update({
        where: { id: record.id },
        data: { voidReason: plan.cancelReason },
      });
      return remember(ctx.admin, parked);
    }
    return record;
  }
  const current =
    record.status === "FAILED"
      ? await markPendingConfirmation(
          ctx,
          record,
          record.lastErrorCode || "FAILED",
          record.lastErrorMessage || "改以原商店訂單編號向 ezPay 查詢",
          record.rawResponseJson,
        )
      : record.status === "PENDING"
        ? await markPendingConfirmation(
            ctx,
            record,
            record.lastErrorCode || "NETWORK_AMBIGUOUS_ERROR",
            record.lastErrorMessage || "開立中斷，改向 ezPay 查詢是否已開立",
          )
        : record;
  return dispatchQuery(ctx, current, plan);
}

async function startNewIssue(
  ctx: IssueContext,
  merchantOrderNo: string,
  existing: InvoiceRecord | null,
  plan: IssuePlan,
): Promise<InvoiceRecord> {
  const slot = activeSlotFor(ctx.shop, ctx.order.shopifyOrderId);
  let record = existing;
  if (record && record.merchantOrderNo !== merchantOrderNo) {
    record = await prisma.invoiceRecord.update({
      where: { id: record.id },
      data: { merchantOrderNo },
    });
  }
  if (!record) {
    try {
      record = await prisma.invoiceRecord.create({
        data: {
          shop: ctx.shop,
          shopifyOrderId: ctx.order.shopifyOrderId,
          shopifyOrderName: ctx.order.orderName,
          merchantOrderNo,
          status: "PENDING",
          activeSlot: slot,
          buyerName: ctx.order.customerName,
          buyerEmail: ctx.order.email,
          totalAmt: Math.max(0, Math.round(ctx.order.totalPrice)),
          remainAmt: Math.max(0, Math.round(ctx.order.totalPrice)),
          environment: ctx.channel.environment,
          merchantId: ctx.channel.merchantId,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new RestartDecision();
      }
      throw err;
    }
  }
  return dispatchIssue(ctx, record, plan);
}

async function clearSlotsForOrder(shop: string, shopifyOrderId: string) {
  await prisma.invoiceRecord.updateMany({
    where: { shop, shopifyOrderId },
    data: { activeSlot: null },
  });
}

async function saveBlockedIssue(
  shop: string,
  order: NormalizedShopifyOrder,
  channel: ShopChannel,
  block: IssueBlock,
): Promise<InvoiceRecord> {
  const merchantOrderNo = buildMerchantOrderNo(order.shopifyOrderId);
  const existing = await prisma.invoiceRecord.findFirst({
    where: { environment: channel.environment, merchantId: channel.merchantId, merchantOrderNo },
  });
  const data = {
    status: block.status,
    activeSlot: null as string | null,
    lastErrorCode: block.code,
    lastErrorMessage: block.message,
    environment: channel.environment,
    merchantId: channel.merchantId,
    shopifyOrderName: order.orderName,
    buyerName: order.customerName,
    buyerEmail: order.email,
    totalAmt: Math.max(0, Math.round(order.totalPrice)),
    remainAmt: Math.max(0, Math.round(order.totalPrice)),
  };
  if (existing) {
    if (countsAsLiveInvoice(existing)) return existing;
    return prisma.invoiceRecord.update({ where: { id: existing.id }, data });
  }
  return prisma.invoiceRecord.create({
    data: {
      shop,
      shopifyOrderId: order.shopifyOrderId,
      merchantOrderNo,
      ...data,
    },
  });
}

async function queueWhilePaused(
  shop: string,
  order: NormalizedShopifyOrder,
  channel: ShopChannel,
  reason: string,
): Promise<InvoiceRecord> {
  const merchantOrderNo = buildMerchantOrderNo(order.shopifyOrderId);
  const existing = await prisma.invoiceRecord.findFirst({
    where: { environment: channel.environment, merchantId: channel.merchantId, merchantOrderNo },
  });
  if (existing) return existing;
  return prisma.invoiceRecord.create({
    data: {
      shop,
      shopifyOrderId: order.shopifyOrderId,
      shopifyOrderName: order.orderName,
      merchantOrderNo,
      status: "QUEUED",
      activeSlot: activeSlotFor(shop, order.shopifyOrderId),
      environment: channel.environment,
      merchantId: channel.merchantId,
      buyerName: order.customerName,
      buyerEmail: order.email,
      totalAmt: Math.max(0, Math.round(order.totalPrice)),
      remainAmt: Math.max(0, Math.round(order.totalPrice)),
      lastErrorCode: "ISSUE_PAUSED",
      lastErrorMessage: reason,
    },
  });
}

async function decideAndIssue(
  params: IssueInvoiceForOrderParams,
): Promise<InvoiceRecord> {
  const mode: IssueInvoiceMode =
    params.mode ?? (params.forceRetry ? "retry-same" : "auto");
  let settings = await getOrCreateShopSettings(params.shop);
  let channel = shopChannel(settings);
  if (!settings.invoiceChannelBackfilled) {
    await prisma.invoiceRecord.updateMany({
      where: { shop: params.shop, merchantId: "" },
      data: { environment: channel.environment, merchantId: channel.merchantId },
    });
    settings = await prisma.shopSettings.update({
      where: { shop: params.shop },
      data: { invoiceChannelBackfilled: true },
    });
    channel = shopChannel(settings);
  }
  const records = await prisma.invoiceRecord.findMany({
    where: { shop: params.shop, shopifyOrderId: params.order.shopifyOrderId },
    orderBy: { createdAt: "asc" },
  });
  const otherChannelIds = records
    .filter((row) => row.activeSlot && !invoiceMatchesChannel(row, channel))
    .map((row) => row.id);
  if (otherChannelIds.length > 0) {
    await prisma.invoiceRecord.updateMany({
      where: { id: { in: otherChannelIds } },
      data: { activeSlot: null },
    });
  }
  const visible = records.filter((row) => invoiceMatchesChannel(row, channel));

  const live = [...visible].reverse().find((row) => countsAsLiveInvoice(row));
  if (live && mode !== "reissue-voided") {
    return live;
  }

  let issueOrder = params.order;
  if (mode !== "reissue-voided") {
    const block = issueBlockForOrder(issueOrder, settings);
    if (block) {
      const skipped = await saveBlockedIssue(params.shop, issueOrder, channel, block);
      return remember(params.admin, skipped);
    }
  }
  if (settings.issuePausedReason && mode === "auto" && visible.length === 0) {
    const queued = await queueWhilePaused(
      params.shop,
      issueOrder,
      channel,
      `開立已暫停（${settings.issuePausedReason}）。修好設定後可一次重試失敗與排隊中的訂單。`,
    );
    return remember(params.admin, queued);
  }

  const outstanding = visible
    .filter(
      (row) =>
        row.status === "PENDING" ||
        row.status === "QUEUED" ||
        row.status === PENDING_CONFIRMATION_STATUS ||
        isAmbiguousFailureRecord(row),
    )
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const definitiveFailed = [...visible]
    .reverse()
    .find(
      (row) =>
        row.status === "FAILED" &&
        !isLocalPreflightError(row.lastErrorCode) &&
        !isAmbiguousFailureRecord(row),
    );
  const closed = [...visible]
    .reverse()
    .find((row) => row.status === "VOIDED" || row.status === "CANCELLED");

  if (mode === "reissue-voided") {
    if (!closed) {
      throw new Error("只有已作廢或已取消的發票可以換新編號重開。");
    }
    const allowances = await prisma.allowanceRecord.findMany({
      where: { invoiceRecordId: closed.id },
    });
    const blocked = reissueBlockReason(closed, allowances);
    if (blocked) throw new Error(blocked);
    issueOrder = orderPricedAs(params.order, closed.totalAmt);
  }

  if (outstanding.length === 0 && mode === "auto") {
    if (definitiveFailed) {
      return definitiveFailed;
    }
    if (closed) {
      return closed;
    }
  }
  if (outstanding.length === 0 && mode === "reissue-voided" && !closed) {
    throw new Error("只有已作廢或已取消的發票可以換新編號重開。");
  }

  const client = params.ezPayClient ?? (await requireClient(params.shop));
  const ctx: IssueContext = {
    shop: params.shop,
    admin: params.admin,
    order: issueOrder,
    settings,
    client,
    overrideAttrs: params.overrideAttrs,
    preferStored: false,
    channel,
  };

  const oldestUnknownId = outstanding[0]?.id;
  for (const row of outstanding) {
    const plan = planForRecord(row);
    if (row.id !== oldestUnknownId) {
      plan.reissuesLeft = 0;
      plan.onNotFound = row.voidReason ? "cancel" : "leave";
    }
    if (row.status === "QUEUED") {
      return dispatchIssue(ctx, row, plan);
    }
    const updated = await runQueryThenMaybeIssue(ctx, row, plan);
    if (
      LIVE.has(updated.status) ||
      updated.status === "PENDING" ||
      updated.status === PENDING_CONFIRMATION_STATUS
    ) {
      return updated;
    }
  }

  const after = await prisma.invoiceRecord.findMany({
    where: { shop: params.shop, shopifyOrderId: params.order.shopifyOrderId },
    orderBy: { createdAt: "asc" },
  });
  const afterVisible = after.filter((row) => invoiceMatchesChannel(row, channel));
  const liveAfter = [...afterVisible].reverse().find((row) => countsAsLiveInvoice(row));
  if (liveAfter && mode !== "reissue-voided") {
    return liveAfter;
  }
  const stillUnknown = afterVisible.find(
    (row) =>
      row.status === "PENDING" ||
      row.status === PENDING_CONFIRMATION_STATUS ||
      isAmbiguousFailureRecord(row),
  );
  if (stillUnknown) {
    return stillUnknown;
  }

  if (mode === "reissue-voided") {
    await clearSlotsForOrder(params.shop, params.order.shopifyOrderId);
    const merchantOrderNo = nextReissueMerchantOrderNo(
      params.order.shopifyOrderId,
      afterVisible,
    );
    return startNewIssue(ctx, merchantOrderNo, null, {
      issueCalls: 0,
      reissuesLeft: 1,
      onNotFound: "reissue",
      restoreOnQueryFailure: "PENDING_CONFIRMATION",
    });
  }

  const failedAfter = [...afterVisible]
    .reverse()
    .find(
      (row) =>
        row.status === "FAILED" && !isLocalPreflightError(row.lastErrorCode),
    );
  if (failedAfter && mode === "retry-same") {
    return runQueryThenMaybeIssue(ctx, failedAfter, {
      issueCalls: 0,
      reissuesLeft: 1,
      onNotFound: "reissue",
      restoreOnQueryFailure: "FAILED",
    });
  }
  if (failedAfter && mode === "auto") {
    return failedAfter;
  }
  const closedAfter = [...afterVisible]
    .reverse()
    .find((row) => row.status === "VOIDED" || row.status === "CANCELLED");
  if (closedAfter) {
    return closedAfter;
  }

  const preflight =
    [...afterVisible]
      .reverse()
      .find(
        (row) =>
          row.status === "SKIPPED" ||
          (row.status === "FAILED" && isLocalPreflightError(row.lastErrorCode)),
      ) ?? null;
  const merchantOrderNo = preflight
    ? numberForPreflight(params.order.shopifyOrderId, after, preflight)
    : buildMerchantOrderNo(params.order.shopifyOrderId);

  return startNewIssue(ctx, merchantOrderNo, preflight, {
    issueCalls: 0,
    reissuesLeft: 1,
    onNotFound: "reissue",
    restoreOnQueryFailure: "PENDING_CONFIRMATION",
  });
}

function planForRecord(record: InvoiceRecord): IssuePlan {
  if (record.voidReason) {
    return {
      issueCalls: 0,
      reissuesLeft: 0,
      onNotFound: "cancel",
      cancelReason: record.voidReason,
      restoreOnQueryFailure: "PENDING_CONFIRMATION",
    };
  }
  if (record.lastErrorCode === "LIB10003") {
    return {
      issueCalls: 0,
      reissuesLeft: 0,
      onNotFound: "leave",
      restoreOnQueryFailure: "PENDING_CONFIRMATION",
    };
  }
  return {
    issueCalls: 0,
    reissuesLeft: 1,
    onNotFound: "reissue",
    restoreOnQueryFailure: "PENDING_CONFIRMATION",
  };
}

function placeholderOrder(record: InvoiceRecord): NormalizedShopifyOrder {
  return {
    shopifyOrderId: record.shopifyOrderId,
    orderName: record.shopifyOrderName,
    email: record.buyerEmail,
    customerName: record.buyerName || "消費者",
    billingAddress: record.buyerAddress,
    totalPrice: record.totalAmt,
    totalShippingPrice: 0,
    totalDiscounts: 0,
    lineItems: [
      {
        title: "訂單商品",
        quantity: 1,
        unitPrice: record.totalAmt,
        totalDiscount: 0,
      },
    ],
    attributes: [],
  };
}

export async function issueInvoiceForOrder(
  params: IssueInvoiceForOrderParams,
): Promise<InvoiceRecord> {
  return withOrderIssueLock(
    params.shop,
    params.order.shopifyOrderId,
    async () => {
      try {
        return await decideAndIssue(params);
      } catch (err) {
        if (err instanceof RestartDecision) {
          return decideAndIssue(params);
        }
        throw err;
      }
    },
  );
}

/**
 * Shopify order webhook entry. A duplicate delivery of an order that already
 * has an invoice does not call ezPay again. Unknown results ask Shopify to retry.
 */
export async function retryPausedAndFailedInvoices(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  loadOrder?: (shopifyOrderId: string) => Promise<NormalizedShopifyOrder | null>;
  ezPayClient?: EzPayClient;
}): Promise<InvoiceRecord[]> {
  await prisma.shopSettings.update({
    where: { shop: params.shop },
    data: { issuePausedReason: null },
  });
  const rows = await prisma.invoiceRecord.findMany({
    where: {
      shop: params.shop,
      OR: [
        { status: "QUEUED" },
        {
          status: "FAILED",
          NOT: { lastErrorCode: { in: [...LOCAL_PREFLIGHT_ERROR_CODES] } },
        },
      ],
    },
    orderBy: { createdAt: "asc" },
  });
  const results: InvoiceRecord[] = [];
  for (const row of rows) {
    const loaded = params.loadOrder
      ? await params.loadOrder(row.shopifyOrderId)
      : placeholderOrder(row);
    if (!loaded) continue;
    results.push(
      await issueInvoiceForOrder({
        shop: params.shop,
        admin: params.admin,
        order: loaded,
        mode: "retry-same",
        ezPayClient: params.ezPayClient,
      }),
    );
  }
  return results;
}

export async function issueFromShopifyWebhook(
  params: IssueInvoiceForOrderParams,
): Promise<{ retryable: true } | void> {
  try {
    const record = await issueInvoiceForOrder({ ...params, mode: "auto" });
    if (invoiceIssueNeedsWebhookRetry(record)) {
      return { retryable: true };
    }
  } catch (err) {
    if (err instanceof InvoiceIssueBusyError) {
      return { retryable: true };
    }
    throw err;
  }
}

export async function confirmInvoiceRecord(params: {
  shop: string;
  admin?: AdminGraphqlClient;
  recordId: string;
  onNotFound?: "reissue" | "leave" | "cancel";
  cancelReason?: string;
  ezPayClient?: EzPayClient;
  order?: NormalizedShopifyOrder;
}): Promise<InvoiceRecord> {
  const existing = await prisma.invoiceRecord.findFirst({
    where: { id: params.recordId, shop: params.shop },
  });
  if (!existing) {
    throw new Error("找不到發票紀錄");
  }

  return withOrderIssueLock(params.shop, existing.shopifyOrderId, async () => {
    const fresh = await prisma.invoiceRecord.findFirstOrThrow({
      where: { id: params.recordId, shop: params.shop },
    });
    if (LIVE.has(fresh.status)) {
      return fresh;
    }
    const settings = await getOrCreateShopSettings(params.shop);
    const client = params.ezPayClient ?? (await requireClient(params.shop));
    const ctx: IssueContext = {
      shop: params.shop,
      admin: params.admin,
      order: params.order ?? placeholderOrder(fresh),
      settings,
      client,
      preferStored: !params.order,
      channel: shopChannel(settings),
    };
    const plan = planForRecord(fresh);
    if (params.onNotFound) {
      plan.onNotFound = params.onNotFound;
      if (params.onNotFound !== "reissue") {
        plan.reissuesLeft = 0;
      }
    }
    if (params.cancelReason) {
      plan.cancelReason = params.cancelReason;
      plan.onNotFound = "cancel";
      plan.reissuesLeft = 0;
    }
    return runQueryThenMaybeIssue(ctx, fresh, plan);
  });
}

export interface ConfirmPendingSummary {
  checked: number;
  resolved: number;
  stillPending: number;
}

/**
 * Re-check invoices whose issue call did not finish in a way we can trust.
 * Uses the same MerchantOrderNo. Does not allocate `_2` / `_3`.
 */
export async function confirmPendingInvoices(options?: {
  now?: Date;
  limit?: number;
  resolveClient?: (shop: string) => Promise<EzPayClient | null>;
}): Promise<ConfirmPendingSummary> {
  await repairLegacyInvoiceSlots();
  const now = options?.now ?? new Date();
  const recheckBefore = new Date(now.getTime() - CONFIRM_RECHECK_INTERVAL_MS);
  const records = await prisma.invoiceRecord.findMany({
    where: {
      updatedAt: { lt: recheckBefore },
      createdAt: { gt: new Date(now.getTime() - AUTO_RESEND_STOP_AFTER_MS) },
      OR: [
        { status: PENDING_CONFIRMATION_STATUS },
        { status: "PENDING" },
        {
          status: "FAILED",
          lastErrorCode: {
            in: [...AMBIGUOUS_EZPAY_STATUSES, DUPLICATE_MERCHANT_ORDER_STATUS],
          },
        },
        {
          status: "FAILED",
          AND: [
            { OR: [{ rawResponseJson: null }, { rawResponseJson: "" }] },
            {
              OR: [
                { lastErrorCode: null },
                { lastErrorCode: { notIn: [...LOCAL_PREFLIGHT_ERROR_CODES] } },
              ],
            },
          ],
        },
      ],
    },
    orderBy: { updatedAt: "asc" },
    take: options?.limit ?? 40,
  });

  let resolved = 0;
  let stillPending = 0;
  const resolveClient =
    options?.resolveClient ??
    (async (shop: string) => {
      const config = await getDecryptedEzPayConfig(shop);
      return config ? new EzPayClient(config) : null;
    });

  for (const record of records) {
    try {
      const outcome = await withOrderIssueLock(
        record.shop,
        record.shopifyOrderId,
        async () => {
          const fresh = await prisma.invoiceRecord.findUnique({
            where: { id: record.id },
          });
          if (
            !fresh ||
            (fresh.status !== PENDING_CONFIRMATION_STATUS &&
              fresh.status !== "PENDING" &&
              !isAmbiguousFailureRecord(fresh))
          ) {
            return "resolved" as const;
          }
          if (fresh.updatedAt >= recheckBefore) {
            return "pending" as const;
          }
          const client = await resolveClient(fresh.shop);
          if (!client) {
            return "pending" as const;
          }
          const settings = await getOrCreateShopSettings(fresh.shop);
          const siblings = await prisma.invoiceRecord.findMany({
            where: {
              shop: fresh.shop,
              shopifyOrderId: fresh.shopifyOrderId,
            },
            orderBy: { createdAt: "asc" },
          });
          const liveSibling = siblings.some(
            (row) => row.id !== fresh.id && LIVE.has(row.status),
          );
          const unknown = siblings.filter(
            (row) =>
              row.status === "PENDING" ||
              row.status === PENDING_CONFIRMATION_STATUS ||
              isAmbiguousFailureRecord(row),
          );
          const oldestUnknown = unknown[0];
          const hasStored = Boolean(readStoredIssueInput(fresh));
          const plan = planForRecord(fresh);
          const mayReissue =
            !liveSibling &&
            oldestUnknown?.id === fresh.id &&
            hasStored &&
            fresh.lastErrorCode !== "LIB10003" &&
            !fresh.voidReason;
          if (!mayReissue && plan.onNotFound === "reissue") {
            plan.reissuesLeft = 0;
            plan.onNotFound = fresh.voidReason ? "cancel" : "leave";
          }
          const ctx: IssueContext = {
            shop: fresh.shop,
            order: placeholderOrder(fresh),
            settings,
            client,
            preferStored: true,
            channel: shopChannel(settings),
          };
          let updated = await runQueryThenMaybeIssue(ctx, fresh, plan);
          if (
            liveSibling &&
            updated.status === PENDING_CONFIRMATION_STATUS &&
            updated.lastErrorCode === "INV20006"
          ) {
            updated = await prisma.invoiceRecord.update({
              where: { id: updated.id },
              data: {
                status: "FAILED",
                activeSlot: null,
                lastErrorCode: "NOT_ISSUED_SIBLING_ACTIVE",
                lastErrorMessage:
                  "查無這組商店訂單編號的發票，且同一張 Shopify 訂單已有另一張有效發票，所以不再重送。",
              },
            });
            await remember(ctx.admin, updated);
          }
          return updated.status === PENDING_CONFIRMATION_STATUS ||
            updated.status === "PENDING" ||
            (updated.status === "FAILED" && isAmbiguousFailureRecord(updated))
            ? ("pending" as const)
            : ("resolved" as const);
        },
      );
      if (outcome === "pending") {
        stillPending += 1;
      } else {
        resolved += 1;
      }
    } catch (err) {
      if (err instanceof InvoiceIssueBusyError) {
        stillPending += 1;
        continue;
      }
      stillPending += 1;
      console.error(
        "[ezpay] confirm pending invoice failed",
        record.id,
        err instanceof Error ? err.name : "error",
      );
    }
  }

  return { checked: records.length, resolved, stillPending };
}

/**
 * Gives the newest active row the single active slot and leaves older
 * suffixed duplicates in place for a person to compare with ezPay.
 * Two passes so the previous holder releases the slot before the winner takes it.
 */
export async function repairLegacyInvoiceSlots(): Promise<void> {
  const rows = await prisma.invoiceRecord.findMany({
    where: {
      status: {
        in: [
          ...LIVE_INVOICE_STATUSES,
          "PENDING",
          PENDING_CONFIRMATION_STATUS,
          "FAILED",
        ],
      },
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
  });
  const winners = new Map<string, string>();
  for (const row of rows) {
    const key = activeSlotFor(row.shop, row.shopifyOrderId);
    if (!winners.has(key)) {
      winners.set(key, row.id);
    }
  }
  for (const row of rows) {
    const key = activeSlotFor(row.shop, row.shopifyOrderId);
    if (winners.get(key) === row.id) {
      continue;
    }
    if (row.activeSlot === null && !LIVE.has(row.status)) {
      continue;
    }
    const flagDuplicate =
      LIVE.has(row.status) &&
      (row.lastErrorCode == null ||
        row.lastErrorCode === "LEGACY_DUPLICATE_ACTIVE");
    if (flagDuplicate) {
      await prisma.$executeRaw`
        UPDATE "InvoiceRecord"
        SET "activeSlot" = NULL,
            "lastErrorCode" = 'LEGACY_DUPLICATE_ACTIVE',
            "lastErrorMessage" = ${"同一張訂單有一筆以上有效發票（舊版重試產生的 _2／_3）。系統保留較新的一筆，這一筆請到 ezPay 後台核對，不會自動再開發票。"}
        WHERE "id" = ${row.id}
      `;
    } else {
      await prisma.$executeRaw`
        UPDATE "InvoiceRecord" SET "activeSlot" = NULL WHERE "id" = ${row.id}
      `;
    }
  }
  for (const row of rows) {
    const key = activeSlotFor(row.shop, row.shopifyOrderId);
    if (winners.get(key) !== row.id || row.activeSlot === key) {
      continue;
    }
    try {
      await prisma.$executeRaw`
        UPDATE "InvoiceRecord" SET "activeSlot" = ${key} WHERE "id" = ${row.id}
      `;
    } catch (err) {
      if (!isUniqueConstraintError(err)) {
        throw err;
      }
    }
  }
}
