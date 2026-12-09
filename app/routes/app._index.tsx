import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import {
  Badge,
  Banner,
  BlockStack,
  Box,
  Button,
  Card,
  FormLayout,
  IndexTable,
  InlineGrid,
  InlineStack,
  Layout,
  Modal,
  Page,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";
import prisma from "~/db.server";
import {
  listFailedAllowances,
  listNeedsManual,
  listPrintPending,
  markInvoicePrinted,
} from "~/services/invoice-queues.server";
import { retryPausedAndFailedInvoices } from "~/services/invoice-issue.server";
import {
  automationWarning,
  reissueBlockReason,
} from "~/services/invoice-policy";
import { isConfirmationOverdue } from "~/services/invoice-outcome";
import { companyBuyerOverride } from "~/services/settings-rules";
import {
  createAllowanceRecord,
  InvoiceIssueBusyError,
  issueInvoiceForOrder,
  resendInvoiceNotification,
  syncInvoiceStatus,
  touchIssueInvoiceRecord,
  voidInvoiceRecord,
} from "~/services/invoice-workflow.server";
import { writeOrderInvoiceAttributes } from "~/services/shopify-order.server";
import { getShopSettingsView } from "~/services/settings.server";
import { fetchShopifyOrderById } from "~/services/shopify-order.server";
import { authenticate } from "~/shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const url = new URL(request.url);
  const statusFilter = url.searchParams.get("status") ?? "ALL";
  const queryText = (url.searchParams.get("q") ?? "").trim();

  const [settings, allInvoices, needsManual, printPending, failedAllowances] =
    await Promise.all([
    getShopSettingsView(session.shop),
    prisma.invoiceRecord.findMany({
      where: {
        shop: session.shop,
        ...(statusFilter !== "ALL" &&
        statusFilter !== "PRINT_PENDING" &&
        statusFilter !== "NEEDS_MANUAL"
          ? { status: statusFilter }
          : {}),
        ...(queryText
          ? {
              OR: [
                { shopifyOrderName: { contains: queryText } },
                { shopifyOrderId: { contains: queryText } },
                { invoiceNumber: { contains: queryText } },
                { buyerUbn: { contains: queryText } },
                { merchantOrderNo: { contains: queryText } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
    listNeedsManual(session.shop),
    listPrintPending(session.shop),
    listFailedAllowances(session.shop),
  ]);
  const visibleInvoices =
    statusFilter === "PRINT_PENDING"
      ? allInvoices.filter((row) => printPending.some((item) => item.id === row.id))
      : statusFilter === "NEEDS_MANUAL"
        ? allInvoices.filter((row) => needsManual.some((item) => item.id === row.id))
        : allInvoices;

  const alertSince = new Date(Date.now() - 60 * 60 * 1000);
  const [counts, confirmationAlertCount] = await Promise.all([
    prisma.invoiceRecord.groupBy({
      by: ["status"],
      where: { shop: session.shop },
      _count: { status: true },
    }),
    prisma.invoiceRecord.count({
      where: {
        shop: session.shop,
        status: { in: ["PENDING_CONFIRMATION", "PENDING"] },
        updatedAt: { lt: alertSince },
      },
    }),
  ]);

  const statMap = Object.fromEntries(
    counts.map((c) => [c.status, c._count.status]),
  );

  return {
    configured: settings.configured,
    environment: settings.ezpayEnvironment,
    statusFilter,
    queryText,
    stats: {
      issued: statMap.ISSUED ?? 0,
      waiting: (statMap.WAITING_TRIGGER ?? 0) + (statMap.SCHEDULED ?? 0),
      voided: statMap.VOIDED ?? 0,
      allowance:
        (statMap.ALLOWANCE_PARTIAL ?? 0) + (statMap.ALLOWANCE_FULL ?? 0),
      failed: statMap.FAILED ?? 0,
      pendingConfirm:
        (statMap.PENDING_CONFIRMATION ?? 0) + (statMap.PENDING ?? 0),
    },
    confirmationAlertCount,
    automationWarning: automationWarning(settings),
    issuePausedReason: settings.issuePausedReason,
    needsManual: needsManual.map((row) => ({
      id: row.id,
      shopifyOrderName: row.shopifyOrderName,
      invoiceNumber: row.invoiceNumber,
      lastErrorCode: row.lastErrorCode,
      lastErrorMessage: row.lastErrorMessage,
      remainAmt: row.remainAmt,
    })),
    printPendingCount: printPending.length,
    failedAllowances: failedAllowances.map((row) => ({
      id: row.id,
      invoiceRecordId: row.invoiceRecordId,
      allowanceAmt: row.allowanceAmt,
      lastErrorCode: row.lastErrorCode,
      lastErrorMessage: row.lastErrorMessage,
    })),
    reconcileFindings: parseReconcile(settings.lastReconcileJson),
    staleWaitingCount: await prisma.invoiceRecord.count({
      where: {
        shop: session.shop,
        status: "WAITING_TRIGGER",
        createdAt: { lte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
      },
    }),
    autoResendStoppedCount: await prisma.invoiceRecord.count({
      where: {
        shop: session.shop,
        status: { in: ["PENDING_CONFIRMATION", "PENDING"] },
        createdAt: { lte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    }),
    invoices: visibleInvoices.map((inv) => ({
      ...inv,
      issuedAt: inv.issuedAt?.toISOString() ?? null,
      voidedAt: inv.voidedAt?.toISOString() ?? null,
      createdAt: inv.createdAt.toISOString(),
      updatedAt: inv.updatedAt.toISOString(),
      confirmationOverdue:
        (inv.status === "PENDING_CONFIRMATION" || inv.status === "PENDING") &&
        isConfirmationOverdue(inv.updatedAt),
      environmentLabel: inv.environment === "production" ? "" : "測試",
      printedAt: inv.printedAt?.toISOString() ?? null,
    })),
  };
}

function parseReconcile(raw: string | null): Array<{ orderName: string; detail: string }> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Array<{ orderName?: string; detail?: string }>;
    return Array.isArray(parsed)
      ? parsed.map((row) => ({
          orderName: String(row.orderName ?? ""),
          detail: String(row.detail ?? ""),
        }))
      : [];
  } catch {
    return [];
  }
}

function issueResultMessage(
  record: {
    status: string;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    invoiceNumber: string | null;
    merchantOrderNo: string;
  },
  orderName: string,
) {
  if (record.status === "PENDING_CONFIRMATION" || record.status === "PENDING") {
    return {
      ok: false as const,
      level: "warning" as const,
      message: `訂單 ${orderName} 的開立結果還不能確定（${record.lastErrorCode ?? "待確認"}）。系統會用同一個商店訂單編號 ${record.merchantOrderNo} 向 ezPay 查詢，不會另開一張。`,
    };
  }
  if (record.status === "SKIPPED" || record.status === "QUEUED" || record.status === "NEEDS_MANUAL") {
    return {
      ok: false as const,
      message: record.lastErrorMessage || `訂單 ${orderName} 未開立（${record.status}）`,
    };
  }
  if (record.status === "FAILED") {
    return {
      ok: false as const,
      message: `開立失敗 (${record.lastErrorCode}): ${record.lastErrorMessage}`,
    };
  }
  return {
    ok: true as const,
    message: `訂單 ${orderName} 已處理（狀態：${record.status}，發票號碼：${record.invoiceNumber ?? "待觸發/預約"}，商店訂單編號：${record.merchantOrderNo}）`,
  };
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  try {
    if (intent === "manual_issue") {
      const orderId = String(formData.get("orderId") ?? "").trim();
      if (!orderId) {
        return { ok: false, message: "請輸入 Shopify 訂單編號 (Order ID)" };
      }
      const order = await fetchShopifyOrderById(admin, orderId);
      if (!order) {
        return { ok: false, message: `找不到訂單 ID: ${orderId}` };
      }

      try {
        const record = await issueInvoiceForOrder({
          shop: session.shop,
          admin,
          order,
          mode: "auto",
        });
        return issueResultMessage(record, order.orderName);
      } catch (err) {
        if (err instanceof InvoiceIssueBusyError) {
          return { ok: false, level: "warning" as const, message: err.message };
        }
        throw err;
      }
    }

    if (intent === "touch_issue") {
      const id = String(formData.get("invoiceRecordId") ?? "");
      const rec = await touchIssueInvoiceRecord({
        shop: session.shop,
        admin,
        invoiceRecordId: id,
      });
      return rec.lastErrorCode
        ? { ok: false, message: `觸發失敗 (${rec.lastErrorCode}): ${rec.lastErrorMessage}` }
        : { ok: true, message: `已觸發開立發票：${rec.invoiceNumber}` };
    }

    if (intent === "sync_status") {
      const id = String(formData.get("invoiceRecordId") ?? "");
      const rec = await syncInvoiceStatus({
        shop: session.shop,
        admin,
        invoiceRecordId: id,
      });
      return rec.lastErrorCode
        ? { ok: false, message: `查詢失敗 (${rec.lastErrorCode}): ${rec.lastErrorMessage}` }
        : { ok: true, message: `已同步最新發票狀態（${rec.status}，上傳狀態：${rec.uploadStatus ?? "-"}）` };
    }

    if (intent === "void_invoice") {
      const id = String(formData.get("invoiceRecordId") ?? "");
      const reason = String(formData.get("reason") ?? "訂單作廢").trim();
      const rec = await voidInvoiceRecord({
        shop: session.shop,
        admin,
        invoiceRecordId: id,
        reason,
      });
      return rec.status === "VOIDED"
        ? { ok: true, message: `發票 ${rec.invoiceNumber} 已作廢` }
        : { ok: false, message: `作廢失敗 (${rec.lastErrorCode}): ${rec.lastErrorMessage}` };
    }

    if (intent === "create_allowance") {
      const id = String(formData.get("invoiceRecordId") ?? "");
      const amount = Number(formData.get("amount") ?? 0);
      const itemName = String(formData.get("itemName") ?? "訂單折讓").trim();
      const confirmImmediately = formData.get("confirmMode") !== "wait";
      const rec = await createAllowanceRecord({
        shop: session.shop,
        admin,
        invoiceRecordId: id,
        amount,
        itemName,
        confirmImmediately,
      });
      return rec.status === "FAILED"
        ? { ok: false, message: `折讓開立失敗 (${rec.lastErrorCode}): ${rec.lastErrorMessage}` }
        : { ok: true, message: `折讓單 ${rec.allowanceNo} 已建立（金額 $${rec.allowanceAmt}）` };
    }

    if (intent === "resend_notify") {
      const id = String(formData.get("invoiceRecordId") ?? "");
      const email = String(formData.get("email") ?? "").trim();
      const res = await resendInvoiceNotification({
        shop: session.shop,
        invoiceRecordId: id,
        email,
      });
      return res.status === "SUCCESS"
        ? { ok: true, message: `已送出通知補發請求至 ${email}` }
        : { ok: false, message: `通知補發失敗 (${res.status}): ${res.errorDescription ?? res.message}` };
    }

    if (intent === "confirm_issue" || intent === "retry_issue") {
      const id = String(formData.get("invoiceRecordId") ?? "");
      const existing = await prisma.invoiceRecord.findFirstOrThrow({
        where: { id, shop: session.shop },
      });
      if (!["FAILED", "PENDING_CONFIRMATION", "PENDING"].includes(existing.status)) {
        return {
          ok: false,
          message: `此紀錄目前狀態為 ${existing.status}。失敗或待確認請用原編號再查；已作廢才可以換新編號重開。`,
        };
      }
      const order = await fetchShopifyOrderById(admin, existing.shopifyOrderId);
      if (!order) {
        return { ok: false, message: "找不到對應的 Shopify 訂單" };
      }
      try {
        const rec = await issueInvoiceForOrder({
          shop: session.shop,
          admin,
          order,
          mode: "retry-same",
        });
        return issueResultMessage(rec, order.orderName);
      } catch (err) {
        if (err instanceof InvoiceIssueBusyError) {
          return { ok: false, level: "warning" as const, message: err.message };
        }
        throw err;
      }
    }

    if (intent === "mark_printed") {
      const id = String(formData.get("invoiceRecordId") ?? "");
      await markInvoicePrinted(session.shop, id);
      return { ok: true, message: "已標記為列印完成" };
    }

    if (intent === "retry_all_failed") {
      const rows = await retryPausedAndFailedInvoices({
        shop: session.shop,
        admin,
        loadOrder: (orderId) => fetchShopifyOrderById(admin, orderId),
      });
      return {
        ok: true,
        message: `已重試 ${rows.length} 筆。請看列表上的最新狀態。`,
      };
    }

    if (intent === "supplement_ubn") {
      const orderId = String(formData.get("orderId") ?? "").trim();
      const buyer = companyBuyerOverride(
        String(formData.get("buyerUbn") ?? ""),
        String(formData.get("buyerName") ?? ""),
      );
      const order = await fetchShopifyOrderById(admin, orderId);
      if (!order) return { ok: false, message: `找不到訂單 ID: ${orderId}` };
      await writeOrderInvoiceAttributes(admin, order.shopifyOrderId, {
        ezpay_invoice_type: "company",
        ezpay_buyer_ubn: buyer.buyerUbn,
        ezpay_buyer_name: buyer.buyerName,
      }, order.attributes);
      const existing = await prisma.invoiceRecord.findFirst({
        where: {
          shop: session.shop,
          shopifyOrderId: order.shopifyOrderId,
          status: { in: ["VOIDED", "CANCELLED"] },
        },
        orderBy: { createdAt: "desc" },
      });
      if (!existing) {
        return {
          ok: true,
          message: "已把統編寫進訂單。這張訂單還沒有已作廢的發票，請先作廢再重開。",
        };
      }
      const allowances = await prisma.allowanceRecord.findMany({
        where: { invoiceRecordId: existing.id },
      });
      const blocked = reissueBlockReason(existing, allowances);
      if (blocked) return { ok: false, message: blocked };
      const record = await issueInvoiceForOrder({
        shop: session.shop,
        admin,
        order,
        mode: "reissue-voided",
        overrideAttrs: {
          invoiceType: "company",
          buyerUbn: buyer.buyerUbn,
          buyerName: buyer.buyerName,
        },
      });
      return issueResultMessage(record, order.orderName);
    }

    if (intent === "reissue_voided") {
      const id = String(formData.get("invoiceRecordId") ?? "");
      const existing = await prisma.invoiceRecord.findFirstOrThrow({
        where: { id, shop: session.shop },
        include: { allowances: true },
      });
      const blocked = reissueBlockReason(existing, existing.allowances);
      if (blocked) return { ok: false, message: blocked };
      if (formData.get("confirmReissue") !== "yes") {
        return {
          ok: false,
          message: `原發票 ${existing.invoiceNumber ?? "（無號碼）"} 狀態 ${existing.status}，金額 $${existing.totalAmt}。作廢後重開會用新的商店訂單編號，金額沿用原發票。請再按一次並確認。`,
        };
      }
      const order = await fetchShopifyOrderById(admin, existing.shopifyOrderId);
      if (!order) {
        return { ok: false, message: "找不到對應的 Shopify 訂單" };
      }
      try {
        const rec = await issueInvoiceForOrder({
          shop: session.shop,
          admin,
          order,
          mode: "reissue-voided",
        });
        return issueResultMessage(rec, order.orderName);
      } catch (err) {
        if (err instanceof InvoiceIssueBusyError) {
          return { ok: false, level: "warning" as const, message: err.message };
        }
        throw err;
      }
    }

    return { ok: false, message: "未知的操作" };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

function statusBadge(status: string) {
  switch (status) {
    case "ISSUED":
      return <Badge tone="success">已開立</Badge>;
    case "WAITING_TRIGGER":
      return <Badge tone="attention">待觸發</Badge>;
    case "SCHEDULED":
      return <Badge tone="info">預約開立</Badge>;
    case "VOIDED":
      return <Badge tone="critical">已作廢</Badge>;
    case "CANCELLED":
      return <Badge>已取消待開立</Badge>;
    case "CANCEL_PENDING_MANUAL":
      return <Badge tone="critical">待手動取消預約</Badge>;
    case "ALLOWANCE_PARTIAL":
      return <Badge tone="warning">部分折讓</Badge>;
    case "ALLOWANCE_FULL":
      return <Badge tone="warning">全額折讓</Badge>;
    case "FAILED":
      return <Badge tone="critical">開立失敗</Badge>;
    case "PENDING":
      return <Badge tone="attention">開立中</Badge>;
    case "PENDING_CONFIRMATION":
      return <Badge tone="warning">待向 ezPay 確認</Badge>;
    case "NEEDS_MANUAL":
      return <Badge tone="critical">待人工處理</Badge>;
    case "SKIPPED":
      return <Badge>已略過</Badge>;
    case "QUEUED":
      return <Badge tone="attention">排隊待開</Badge>;
    default:
      return <Badge>{status}</Badge>;
  }
}

export default function InvoicesDashboard() {
  const data = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const [manualOrderId, setManualOrderId] = useState("");
  const [ubnOrderId, setUbnOrderId] = useState("");
  const [ubnValue, setUbnValue] = useState("");
  const [ubnName, setUbnName] = useState("");
  const [statusFilter, setStatusFilter] = useState(data.statusFilter);
  const [searchQuery, setSearchQuery] = useState(data.queryText);

  const [voidTarget, setVoidTarget] = useState<{
    id: string;
    invoiceNumber: string;
  } | null>(null);
  const [voidReason, setVoidReason] = useState("訂單取消");

  const [allowanceTarget, setAllowanceTarget] = useState<{
    id: string;
    invoiceNumber: string;
    remainAmt: number;
  } | null>(null);
  const [allowanceAmt, setAllowanceAmt] = useState("");
  const [allowanceItem, setAllowanceItem] = useState("商品退貨折讓");
  const [allowanceConfirmMode, setAllowanceConfirmMode] = useState("immediate");

  const [notifyTarget, setNotifyTarget] = useState<{
    id: string;
    invoiceNumber: string;
    email: string;
  } | null>(null);
  const [notifyEmail, setNotifyEmail] = useState("");

  return (
    <Page
      title="ezPay 電子發票管理"
      subtitle={`目前環境：${data.environment === "production" ? "正式環境 (inv.ezpay.com.tw)" : "測試環境 (cinv.ezpay.com.tw)"}`}
    >
      <BlockStack gap="500">
        {!data.configured && (
          <Banner
            title="尚未完成 ezPay API 金鑰設定"
            tone="warning"
            action={{ content: "前往設定", url: "/app/settings" }}
          >
            <p>
              請先至「ezPay 設定」填寫商店代號（MerchantID）、HashKey 與 HashIV，才能自動開立或作廢電子發票。
            </p>
          </Banner>
        )}

        {actionData && (
          <Banner
            tone={
              "level" in actionData && actionData.level === "warning"
                ? "warning"
                : actionData.ok
                  ? "success"
                  : "critical"
            }
            title={
              "level" in actionData && actionData.level === "warning"
                ? "請稍後再確認"
                : actionData.ok
                  ? "操作完成"
                  : "操作失敗"
            }
          >
            <p>{actionData.message}</p>
          </Banner>
        )}

        {data.automationWarning && (
          <Banner tone="critical" title="取消或退款不會自動處理發票">
            <p>{data.automationWarning}</p>
          </Banner>
        )}
        {data.issuePausedReason && (
          <Banner tone="critical" title={`開立已暫停（${data.issuePausedReason}）`}>
            <p>這是全站型錯誤，新的訂單只會排隊，不會呼叫 ezPay。修好金鑰或合約後再重試。</p>
            <Form method="post">
              <input type="hidden" name="intent" value="retry_all_failed" />
              <Button submit tone="critical">重試全部失敗與排隊中的訂單</Button>
            </Form>
          </Banner>
        )}
        {data.autoResendStoppedCount > 0 && (
          <Banner tone="critical" title="有發票待確認超過 24 小時，已停止自動重送">
            <p>
              {data.autoResendStoppedCount} 筆超過 24 小時仍待確認。系統不再自動重送，請人工向 ezPay 確認。
            </p>
          </Banner>
        )}
        {data.staleWaitingCount > 0 && (
          <Banner tone="warning" title="有待觸發發票超過 7 天">
            <p>{data.staleWaitingCount} 筆待觸發已超過 7 天。請盡快觸發或取消，開立日期不能回溯。</p>
          </Banner>
        )}
        {data.needsManual.length > 0 && (
          <Banner tone="critical" title="待人工處理">
            <ul>
              {data.needsManual.slice(0, 8).map((row) => (
                <li key={row.id}>
                  {row.shopifyOrderName} {row.invoiceNumber ?? ""} {row.lastErrorCode}: {row.lastErrorMessage}
                </li>
              ))}
            </ul>
          </Banner>
        )}
        {data.failedAllowances.length > 0 && (
          <Banner tone="critical" title="折讓失敗，待處理">
            <ul>
              {data.failedAllowances.slice(0, 8).map((row) => (
                <li key={row.id}>
                  金額 ${row.allowanceAmt} {row.lastErrorCode}: {row.lastErrorMessage}
                </li>
              ))}
            </ul>
          </Banner>
        )}
        {data.reconcileFindings.length > 0 && (
          <Banner tone="warning" title="每日對帳待處理（不會自動開立）">
            <ul>
              {data.reconcileFindings.slice(0, 8).map((row) => (
                <li key={`${row.orderName}-${row.detail}`}>
                  {row.orderName}：{row.detail}
                </li>
              ))}
            </ul>
          </Banner>
        )}
        {data.printPendingCount > 0 && (
          <Banner tone="info" title="有紙本發票待列印">
            <p>
              {data.printPendingCount} 筆已開立且需要紙本，尚未標記列印。可篩選「待列印」。
            </p>
          </Banner>
        )}

        {data.confirmationAlertCount > 0 && (
          <Banner
            title="有發票超過 1 小時仍待向 ezPay 確認"
            tone="warning"
            action={{
              content: "查看待確認",
              url: "/app?status=PENDING_CONFIRMATION",
            }}
          >
            <p>
              {data.confirmationAlertCount}{" "}
              筆訂單先前開立時連線異常，還不能確定 ezPay 有沒有開出發票。請不要改單號重開。可按該列的「向
              ezPay 確認後重試」，或等系統每 5 分鐘用原來的商店訂單編號自動查詢。同一筆未滿 5 分鐘不會再送。
            </p>
          </Banner>
        )}

        <InlineGrid columns={{ xs: 2, sm: 3, lg: 6 }} gap="300">
          <Card>
            <BlockStack gap="100">
              <Text as="span" variant="bodySm" tone="subdued">
                已開立
              </Text>
              <Text as="p" variant="headingLg">
                {data.stats.issued}
              </Text>
            </BlockStack>
          </Card>
          <Card>
            <BlockStack gap="100">
              <Text as="span" variant="bodySm" tone="subdued">
                待觸發 / 預約
              </Text>
              <Text as="p" variant="headingLg">
                {data.stats.waiting}
              </Text>
            </BlockStack>
          </Card>
          <Card>
            <BlockStack gap="100">
              <Text as="span" variant="bodySm" tone="subdued">
                已折讓
              </Text>
              <Text as="p" variant="headingLg">
                {data.stats.allowance}
              </Text>
            </BlockStack>
          </Card>
          <Card>
            <BlockStack gap="100">
              <Text as="span" variant="bodySm" tone="subdued">
                已作廢
              </Text>
              <Text as="p" variant="headingLg">
                {data.stats.voided}
              </Text>
            </BlockStack>
          </Card>
          <Card>
            <BlockStack gap="100">
              <Text as="span" variant="bodySm" tone="subdued">
                待確認
              </Text>
              <Text
                as="p"
                variant="headingLg"
                tone={data.stats.pendingConfirm > 0 ? "caution" : undefined}
              >
                {data.stats.pendingConfirm}
              </Text>
            </BlockStack>
          </Card>
          <Card>
            <BlockStack gap="100">
              <Text as="span" variant="bodySm" tone="subdued">
                開立失敗
              </Text>
              <Text as="p" variant="headingLg" tone="critical">
                {data.stats.failed}
              </Text>
            </BlockStack>
          </Card>
        </InlineGrid>

        <Layout>
          <Layout.Section>
            <Card>
              <BlockStack gap="400">
                <Text as="h2" variant="headingMd">
                  手動補開立訂單發票
                </Text>
                <Form method="post">
                  <input type="hidden" name="intent" value="manual_issue" />
                  <InlineStack gap="300" blockAlign="end">
                    <Box minWidth="320px">
                      <TextField
                        label="Shopify Order ID 或 GID"
                        name="orderId"
                        value={manualOrderId}
                        onChange={setManualOrderId}
                        placeholder="例如：5912345678901"
                        autoComplete="off"
                      />
                    </Box>
                    <Button submit variant="primary" loading={isSubmitting}>
                      從 Shopify 讀取並開立
                    </Button>
                  </InlineStack>
                </Form>
              </BlockStack>
            </Card>
          </Layout.Section>
          <Layout.Section>
            <Card>
              <BlockStack gap="300">
                <Text as="h2" variant="headingMd">
                  補上統一編號後重開
                </Text>
                <Text as="p" variant="bodySm" tone="subdued">
                  會把統編與公司抬頭寫進訂單，並在已作廢的發票上換新編號重開。金額沿用原發票。有折讓或已捐贈的發票不會重開。
                </Text>
                <Form method="post">
                  <input type="hidden" name="intent" value="supplement_ubn" />
                  <FormLayout>
                    <TextField label="Shopify Order ID" name="orderId" value={ubnOrderId} onChange={setUbnOrderId} autoComplete="off" />
                    <TextField label="統一編號" name="buyerUbn" value={ubnValue} onChange={setUbnValue} autoComplete="off" />
                    <TextField label="公司抬頭" name="buyerName" value={ubnName} onChange={setUbnName} autoComplete="off" />
                    <Button submit>寫入統編並重開</Button>
                  </FormLayout>
                </Form>
              </BlockStack>
            </Card>
          </Layout.Section>

          <Layout.Section>
            <Card padding="0">
              <Box padding="400">
                <Form method="get">
                  <InlineStack gap="300" blockAlign="end">
                    <Box minWidth="240px">
                      <TextField
                        label="搜尋訂單 / 發票號碼 / 統編"
                        name="q"
                        value={searchQuery}
                        onChange={setSearchQuery}
                        placeholder="#1001 / AB12345678"
                        autoComplete="off"
                      />
                    </Box>
                    <Box minWidth="180px">
                      <Select
                        label="狀態篩選"
                        name="status"
                        value={statusFilter}
                        onChange={setStatusFilter}
                        options={[
                          { label: "全部狀態", value: "ALL" },
                          { label: "已開立", value: "ISSUED" },
                          { label: "待觸發", value: "WAITING_TRIGGER" },
                          { label: "預約開立", value: "SCHEDULED" },
                          { label: "部分折讓", value: "ALLOWANCE_PARTIAL" },
                          { label: "全額折讓", value: "ALLOWANCE_FULL" },
                          { label: "已作廢", value: "VOIDED" },
                          { label: "已取消待開立", value: "CANCELLED" },
                          {
                            label: "待手動取消預約",
                            value: "CANCEL_PENDING_MANUAL",
                          },
                          { label: "待向 ezPay 確認", value: "PENDING_CONFIRMATION" },
                          { label: "開立中", value: "PENDING" },
                          { label: "開立失敗", value: "FAILED" },
                          { label: "待人工處理", value: "NEEDS_MANUAL" },
                          { label: "待列印", value: "PRINT_PENDING" },
                          { label: "已略過", value: "SKIPPED" },
                          { label: "排隊待開", value: "QUEUED" },
                        ]}
                      />
                    </Box>
                    <Button submit>查詢</Button>
                  </InlineStack>
                </Form>
              </Box>

              <IndexTable
                resourceName={{ singular: "發票", plural: "發票" }}
                itemCount={data.invoices.length}
                selectable={false}
                headings={[
                  { title: "Shopify 訂單" },
                  { title: "發票號碼 / 隨機碼" },
                  { title: "類型 / 載具或統編" },
                  { title: "金額 (剩餘)" },
                  { title: "狀態" },
                  { title: "操作" },
                ]}
              >
                {data.invoices.map((inv, index) => (
                  <IndexTable.Row id={inv.id} key={inv.id} position={index}>
                    <IndexTable.Cell>
                      <BlockStack gap="050">
                        <Text as="span" fontWeight="semibold">
                          {inv.shopifyOrderName}
                        </Text>
                        <Text as="span" variant="bodySm" tone="subdued">
                          {inv.merchantOrderNo}
                        </Text>
                      </BlockStack>
                    </IndexTable.Cell>
                    <IndexTable.Cell>
                      <BlockStack gap="050">
                        <Text as="span" fontWeight="semibold">
                          {inv.environmentLabel ? `${inv.environmentLabel} ` : ""}
                          {inv.invoiceNumber || "-"}
                        </Text>
                        <Text as="span" variant="bodySm" tone="subdued">
                          隨機碼：{inv.randomNum || "-"}
                        </Text>
                      </BlockStack>
                    </IndexTable.Cell>
                    <IndexTable.Cell>
                      <BlockStack gap="050">
                        <Text as="span">
                          {inv.category}
                          {inv.buyerUbn ? ` (${inv.buyerUbn})` : ""}
                        </Text>
                        <Text as="span" variant="bodySm" tone="subdued">
                          {inv.loveCode
                            ? `愛心碼 ${inv.loveCode}`
                            : inv.carrierType
                              ? `載具[${inv.carrierType}] ${inv.carrierNum}`
                              : inv.printFlag === "Y"
                                ? "索取紙本"
                                : "無載具"}
                        </Text>
                      </BlockStack>
                    </IndexTable.Cell>
                    <IndexTable.Cell>
                      <Text as="span">
                        ${inv.totalAmt} (餘 ${inv.remainAmt})
                      </Text>
                    </IndexTable.Cell>
                    <IndexTable.Cell>
                      <BlockStack gap="050">
                        {statusBadge(inv.status)}
                        {inv.confirmationOverdue && (
                          <Text as="span" variant="bodySm" tone="critical">
                            已超過 1 小時尚未確認
                          </Text>
                        )}
                        {inv.lastErrorMessage && (
                          <Text as="span" variant="bodySm" tone="critical">
                            {inv.lastErrorCode}: {inv.lastErrorMessage}
                          </Text>
                        )}
                      </BlockStack>
                    </IndexTable.Cell>
                    <IndexTable.Cell>
                      <InlineStack gap="200">
                        {(inv.status === "WAITING_TRIGGER" ||
                          inv.status === "SCHEDULED") && (
                          <Form method="post">
                            <input
                              type="hidden"
                              name="intent"
                              value="touch_issue"
                            />
                            <input
                              type="hidden"
                              name="invoiceRecordId"
                              value={inv.id}
                            />
                            <Button submit size="slim" variant="primary">
                              觸發開立
                            </Button>
                          </Form>
                        )}

                        <Form method="post">
                          <input
                            type="hidden"
                            name="intent"
                            value="sync_status"
                          />
                          <input
                            type="hidden"
                            name="invoiceRecordId"
                            value={inv.id}
                          />
                          <Button submit size="slim">
                            同步查詢
                          </Button>
                        </Form>

                        {inv.status === "ISSUED" && inv.invoiceNumber && (
                          <Button
                            size="slim"
                            tone="critical"
                            onClick={() => {
                              setVoidReason("訂單取消");
                              setVoidTarget({
                                id: inv.id,
                                invoiceNumber: inv.invoiceNumber!,
                              });
                            }}
                          >
                            作廢
                          </Button>
                        )}

                        {(inv.status === "ISSUED" ||
                          inv.status === "ALLOWANCE_PARTIAL") &&
                          inv.invoiceNumber &&
                          inv.remainAmt > 0 && (
                            <Button
                              size="slim"
                              onClick={() => {
                                setAllowanceAmt(String(inv.remainAmt));
                                setAllowanceTarget({
                                  id: inv.id,
                                  invoiceNumber: inv.invoiceNumber!,
                                  remainAmt: inv.remainAmt,
                                });
                              }}
                            >
                              折讓
                            </Button>
                          )}

                        {inv.invoiceNumber && inv.invoiceTransNo && (
                          <Button
                            size="slim"
                            onClick={() => {
                              setNotifyEmail(inv.buyerEmail);
                              setNotifyTarget({
                                id: inv.id,
                                invoiceNumber: inv.invoiceNumber!,
                                email: inv.buyerEmail,
                              });
                            }}
                          >
                            補發通知
                          </Button>
                        )}

                        {(inv.status === "FAILED" ||
                          inv.status === "PENDING_CONFIRMATION" ||
                          inv.status === "PENDING") && (
                          <Form method="post">
                            <input
                              type="hidden"
                              name="intent"
                              value="confirm_issue"
                            />
                            <input
                              type="hidden"
                              name="invoiceRecordId"
                              value={inv.id}
                            />
                            <Button submit size="slim">
                              向 ezPay 確認後重試
                            </Button>
                          </Form>
                        )}

                        {(inv.status === "VOIDED" || inv.status === "CANCELLED") && (
                          <Form method="post">
                            <input
                              type="hidden"
                              name="intent"
                              value="reissue_voided"
                            />
                            <input type="hidden" name="confirmReissue" value="yes" />
                            <input
                              type="hidden"
                              name="invoiceRecordId"
                              value={inv.id}
                            />
                            <Button submit size="slim">
                              {`確認重開（沿用 $${inv.totalAmt}）`}
                            </Button>
                          </Form>
                        )}
                        {inv.printFlag === "Y" && inv.invoiceNumber && !inv.printedAt && (
                          <Form method="post">
                            <input type="hidden" name="intent" value="mark_printed" />
                            <input type="hidden" name="invoiceRecordId" value={inv.id} />
                            <Button submit size="slim">
                              標記已列印
                            </Button>
                          </Form>
                        )}
                      </InlineStack>
                    </IndexTable.Cell>
                  </IndexTable.Row>
                ))}
              </IndexTable>
            </Card>
          </Layout.Section>
        </Layout>

        <Modal
          open={Boolean(voidTarget)}
          onClose={() => setVoidTarget(null)}
          title={`作廢發票 ${voidTarget?.invoiceNumber ?? ""}`}
        >
          <Modal.Section>
            <Form method="post" onSubmit={() => setVoidTarget(null)}>
              <input type="hidden" name="intent" value="void_invoice" />
              <input
                type="hidden"
                name="invoiceRecordId"
                value={voidTarget?.id ?? ""}
              />
              <FormLayout>
                <TextField
                  label="作廢原因（限中文 6 字或英文 20 字內）"
                  name="reason"
                  value={voidReason}
                  onChange={setVoidReason}
                  autoComplete="off"
                />
                <Text as="p" variant="bodySm" tone="subdued">
                  注意：發票須已上傳至財政部且未開立折讓才可作廢（若當日開立尚未上傳，可於隔日再作廢）。
                </Text>
                <InlineStack align="end" gap="200">
                  <Button onClick={() => setVoidTarget(null)}>取消</Button>
                  <Button submit variant="primary" tone="critical">
                    確認作廢
                  </Button>
                </InlineStack>
              </FormLayout>
            </Form>
          </Modal.Section>
        </Modal>

        <Modal
          open={Boolean(allowanceTarget)}
          onClose={() => setAllowanceTarget(null)}
          title={`開立折讓單 — 發票 ${allowanceTarget?.invoiceNumber ?? ""}`}
        >
          <Modal.Section>
            <Form method="post" onSubmit={() => setAllowanceTarget(null)}>
              <input type="hidden" name="intent" value="create_allowance" />
              <input
                type="hidden"
                name="invoiceRecordId"
                value={allowanceTarget?.id ?? ""}
              />
              <FormLayout>
                <TextField
                  label={`折讓金額（可折讓上限：$${allowanceTarget?.remainAmt ?? 0}）`}
                  name="amount"
                  type="number"
                  value={allowanceAmt}
                  onChange={setAllowanceAmt}
                  autoComplete="off"
                />
                <TextField
                  label="折讓品項名稱"
                  name="itemName"
                  value={allowanceItem}
                  onChange={setAllowanceItem}
                  autoComplete="off"
                />
                <Select
                  label="確認方式"
                  name="confirmMode"
                  value={allowanceConfirmMode}
                  onChange={setAllowanceConfirmMode}
                  options={[
                    { label: "立即確認折讓 (Status=1)", value: "immediate" },
                    { label: "待觸發確認 (Status=0)", value: "wait" },
                  ]}
                />
                <InlineStack align="end" gap="200">
                  <Button onClick={() => setAllowanceTarget(null)}>取消</Button>
                  <Button submit variant="primary">
                    送出折讓
                  </Button>
                </InlineStack>
              </FormLayout>
            </Form>
          </Modal.Section>
        </Modal>

        <Modal
          open={Boolean(notifyTarget)}
          onClose={() => setNotifyTarget(null)}
          title={`補發通知信 — 發票 ${notifyTarget?.invoiceNumber ?? ""}`}
        >
          <Modal.Section>
            <Form method="post" onSubmit={() => setNotifyTarget(null)}>
              <input type="hidden" name="intent" value="resend_notify" />
              <input
                type="hidden"
                name="invoiceRecordId"
                value={notifyTarget?.id ?? ""}
              />
              <FormLayout>
                <TextField
                  label="收件人 Email"
                  name="email"
                  type="email"
                  value={notifyEmail}
                  onChange={setNotifyEmail}
                  autoComplete="email"
                />
                <InlineStack align="end" gap="200">
                  <Button onClick={() => setNotifyTarget(null)}>取消</Button>
                  <Button submit variant="primary">
                    送出通知
                  </Button>
                </InlineStack>
              </FormLayout>
            </Form>
          </Modal.Section>
        </Modal>
      </BlockStack>
    </Page>
  );
}
