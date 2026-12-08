import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData, useNavigation } from "react-router";
import {
  Banner,
  BlockStack,
  Button,
  Card,
  Checkbox,
  FormLayout,
  Layout,
  Page,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";
import { settingsCredentialError } from "~/services/settings-form";
import {
  getShopSettingsView,
  saveShopSettings,
} from "~/services/settings.server";
import { authenticate } from "~/shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const settings = await getShopSettingsView(session.shop);
  return { settings };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  try {
    const { session } = await authenticate.admin(request);
    const formData = await request.formData();

    const ezpayEnvironment =
      formData.get("ezpayEnvironment") === "production"
        ? "production"
        : "sandbox";
    const ezpayMerchantId = String(formData.get("ezpayMerchantId") ?? "").trim();
    const ezpayHashKey = String(formData.get("ezpayHashKey") ?? "").trim();
    const ezpayHashIv = String(formData.get("ezpayHashIv") ?? "").trim();

    const credentialError = settingsCredentialError(ezpayHashKey, ezpayHashIv);
    if (credentialError) {
      return { ok: false as const, message: credentialError };
    }

    await saveShopSettings(session.shop, {
      ezpayEnvironment,
      ezpayMerchantId,
      ezpayHashKey: ezpayHashKey || undefined,
      ezpayHashIv: ezpayHashIv || undefined,
      autoIssueTrigger: String(formData.get("autoIssueTrigger") ?? "orders_paid"),
      issueMode: String(formData.get("issueMode") ?? "immediate"),
      scheduleDays: Number(formData.get("scheduleDays") ?? 7),
      autoVoidOnCancel: formData.get("autoVoidOnCancel") === "true",
      autoAllowanceOnRefund: formData.get("autoAllowanceOnRefund") === "true",
      defaultTaxType: String(formData.get("defaultTaxType") ?? "1"),
      defaultTaxRate: Number(formData.get("defaultTaxRate") ?? 5),
      defaultB2cCarrierMode: String(
        formData.get("defaultB2cCarrierMode") ?? "ezpay_member",
      ),
      enableBarcodeVerify: formData.get("enableBarcodeVerify") === "true",
    });

    const keptExistingKeys = ezpayHashKey.length === 0 && ezpayHashIv.length === 0;
    return {
      ok: true as const,
      message: keptExistingKeys
        ? "設定已儲存。HashKey / HashIV 留空，沿用目前已保存的金鑰。"
        : "設定已儲存並加密保存 HashKey / HashIV",
    };
  } catch (error) {
    // Shopify auth throws a Response (redirect / re-auth). Let that through.
    if (error instanceof Response) {
      throw error;
    }
    return {
      ok: false as const,
      message: error instanceof Error ? error.message : "設定儲存失敗",
    };
  }
};

export default function SettingsPage() {
  const { settings } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const [env, setEnv] = useState(settings.ezpayEnvironment);
  const [merchantId, setMerchantId] = useState(settings.ezpayMerchantId);
  const [hashKey, setHashKey] = useState("");
  const [hashIv, setHashIv] = useState("");
  const [autoIssueTrigger, setAutoIssueTrigger] = useState(
    settings.autoIssueTrigger,
  );
  const [issueMode, setIssueMode] = useState(settings.issueMode);
  const [scheduleDays, setScheduleDays] = useState(String(settings.scheduleDays));
  const [autoVoidOnCancel, setAutoVoidOnCancel] = useState(
    settings.autoVoidOnCancel,
  );
  const [autoAllowanceOnRefund, setAutoAllowanceOnRefund] = useState(
    settings.autoAllowanceOnRefund,
  );
  const [defaultTaxType, setDefaultTaxType] = useState(settings.defaultTaxType);
  const [defaultTaxRate, setDefaultTaxRate] = useState(
    String(settings.defaultTaxRate),
  );
  const [defaultB2cCarrierMode, setDefaultB2cCarrierMode] = useState(
    settings.defaultB2cCarrierMode,
  );
  const [enableBarcodeVerify, setEnableBarcodeVerify] = useState(
    settings.enableBarcodeVerify,
  );

  return (
    <Page title="ezPay 電子發票串接設定">
      <BlockStack gap="400">
        {actionData && (
          <Banner
            tone={actionData.ok ? "success" : "critical"}
            title={actionData.ok ? "儲存成功" : "儲存失敗"}
          >
            <p>{actionData.message}</p>
          </Banner>
        )}

        <Form method="post">
          <input
            type="hidden"
            name="autoVoidOnCancel"
            value={String(autoVoidOnCancel)}
          />
          <input
            type="hidden"
            name="autoAllowanceOnRefund"
            value={String(autoAllowanceOnRefund)}
          />
          <input
            type="hidden"
            name="enableBarcodeVerify"
            value={String(enableBarcodeVerify)}
          />

          <Layout>
            <Layout.AnnotatedSection
              title="ezPay 商店金鑰設定"
              description="請登入 ezPay 電子發票後台「基本資料 → API 串接設定」取得商店代號、HashKey（32 bytes）與 HashIV（16 bytes）。"
            >
              <Card>
                <FormLayout>
                  <Select
                    label="串接環境"
                    name="ezpayEnvironment"
                    value={env}
                    onChange={(v) =>
                      setEnv(v === "production" ? "production" : "sandbox")
                    }
                    options={[
                      {
                        label: "測試環境 (cinv.ezpay.com.tw)",
                        value: "sandbox",
                      },
                      {
                        label: "正式環境 (inv.ezpay.com.tw)",
                        value: "production",
                      },
                    ]}
                  />
                  <TextField
                    label="商店代號 (MerchantID)"
                    name="ezpayMerchantId"
                    value={merchantId}
                    onChange={setMerchantId}
                    autoComplete="off"
                  />
                  <TextField
                    label="HashKey（32 字元）"
                    name="ezpayHashKey"
                    type="password"
                    value={hashKey}
                    onChange={setHashKey}
                    placeholder={
                      settings.hasHashKey
                        ? "已加密儲存（留空代表維持原設定）"
                        : "請輸入 32 字元 HashKey"
                    }
                    autoComplete="off"
                  />
                  <TextField
                    label="HashIV（16 字元）"
                    name="ezpayHashIv"
                    type="password"
                    value={hashIv}
                    onChange={setHashIv}
                    placeholder={
                      settings.hasHashIv
                        ? "已加密儲存（留空代表維持原設定）"
                        : "請輸入 16 字元 HashIV"
                    }
                    autoComplete="off"
                  />
                </FormLayout>
              </Card>
            </Layout.AnnotatedSection>

            <Layout.AnnotatedSection
              title="開立、作廢與折讓自動化規則"
              description="設定訂單何時自動開立發票，以及取消訂單或退款時是否自動作廢或折讓。"
            >
              <Card>
                <FormLayout>
                  <Select
                    label="自動開立觸發時機"
                    name="autoIssueTrigger"
                    value={autoIssueTrigger}
                    onChange={setAutoIssueTrigger}
                    options={[
                      { label: "訂單已付款時 (orders/paid)", value: "orders_paid" },
                      {
                        label: "訂單已出貨時 (orders/fulfilled)",
                        value: "orders_fulfilled",
                      },
                      { label: "僅手動開立", value: "manual" },
                    ]}
                  />
                  <Select
                    label="ezPay 開立方式 (Status)"
                    name="issueMode"
                    value={issueMode}
                    onChange={setIssueMode}
                    options={[
                      { label: "即時開立 (Status=1)", value: "immediate" },
                      {
                        label: "建立等待觸發 (Status=0)",
                        value: "wait_trigger",
                      },
                      {
                        label: "預約自動開立 (Status=3)",
                        value: "scheduled",
                      },
                    ]}
                  />
                  {issueMode === "scheduled" ? (
                    <TextField
                      label="預約開立延後天數"
                      name="scheduleDays"
                      type="number"
                      value={scheduleDays}
                      onChange={setScheduleDays}
                      helpText="例如 7 天後自動開立（對應鑑賞期）"
                      autoComplete="off"
                    />
                  ) : (
                    <input
                      type="hidden"
                      name="scheduleDays"
                      value={scheduleDays}
                    />
                  )}
                  <Checkbox
                    label="訂單取消時自動作廢已開立發票 (orders/cancelled)"
                    checked={autoVoidOnCancel}
                    onChange={setAutoVoidOnCancel}
                  />
                  <Checkbox
                    label="建立退款時自動開立折讓單 (refunds/create)"
                    checked={autoAllowanceOnRefund}
                    onChange={setAutoAllowanceOnRefund}
                  />
                </FormLayout>
              </Card>
            </Layout.AnnotatedSection>

            <Layout.AnnotatedSection
              title="稅別與前端載具驗證"
              description="設定預設課稅別及購物車／結帳頁是否啟用即時條碼驗證。"
            >
              <Card>
                <FormLayout>
                  <Select
                    label="預設課稅別 (TaxType)"
                    name="defaultTaxType"
                    value={defaultTaxType}
                    onChange={setDefaultTaxType}
                    options={[
                      { label: "1 - 應稅（一般 5%）", value: "1" },
                      { label: "2 - 零稅率", value: "2" },
                      { label: "3 - 免稅", value: "3" },
                    ]}
                  />
                  <TextField
                    label="稅率 (%)"
                    name="defaultTaxRate"
                    type="number"
                    value={defaultTaxRate}
                    onChange={setDefaultTaxRate}
                    autoComplete="off"
                  />
                  <Select
                    label="買受人未填載具時之預設處理"
                    name="defaultB2cCarrierMode"
                    value={defaultB2cCarrierMode}
                    onChange={setDefaultB2cCarrierMode}
                    options={[
                      {
                        label: "使用 ezPay 會員載具 (CarrierType=2)",
                        value: "ezpay_member",
                      },
                      { label: "索取紙本發票 (PrintFlag=Y)", value: "print" },
                    ]}
                  />
                  <Checkbox
                    label="啟用前台手機條碼／捐贈碼即時財政部驗證 (EZP_BDV)"
                    checked={enableBarcodeVerify}
                    onChange={setEnableBarcodeVerify}
                  />
                  <Text as="p" variant="bodySm" tone="subdued">
                    提醒：使用字軌管理前需先至 ezPay 後台新增字軌；使用通知信補發 API 需先向 ezPay 客服申請開通。
                  </Text>
                  <Button submit variant="primary" loading={isSubmitting}>
                    儲存設定
                  </Button>
                </FormLayout>
              </Card>
            </Layout.AnnotatedSection>
          </Layout>
        </Form>
      </BlockStack>
    </Page>
  );
}
