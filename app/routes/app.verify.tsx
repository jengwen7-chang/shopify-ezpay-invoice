import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useNavigation } from "react-router";
import {
  Banner,
  BlockStack,
  Button,
  Card,
  FormLayout,
  Layout,
  Page,
  TextField,
} from "@shopify/polaris";
import { validateTaiwanUbn } from "~/services/ezpay/validators";
import { verifyCarrierForShop } from "~/services/invoice-workflow.server";
import { authenticate } from "~/shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return null;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  try {
    if (intent === "verify_barcode") {
      const barcode = String(formData.get("barcode") ?? "").trim();
      const res = await verifyCarrierForShop({
        shop: session.shop,
        type: "barcode",
        value: barcode,
      });
      if (res.status !== "SUCCESS" || !res.result) {
        return {
          ok: false,
          title: "手機條碼驗證失敗",
          message: `${res.status}: ${res.errorDescription ?? res.message}`,
        };
      }
      return {
        ok: res.result.IsExist === "Y",
        title: "手機條碼驗證結果",
        message:
          res.result.IsExist === "Y"
            ? `條碼 ${res.result.CellphoneBarcode} 存在於財政部大平台（有效）`
            : `條碼 ${res.result.CellphoneBarcode} 不存在於財政部大平台`,
      };
    }

    if (intent === "verify_lovecode") {
      const loveCode = String(formData.get("loveCode") ?? "").trim();
      const res = await verifyCarrierForShop({
        shop: session.shop,
        type: "lovecode",
        value: loveCode,
      });
      if (res.status !== "SUCCESS" || !res.result) {
        return {
          ok: false,
          title: "捐贈碼驗證失敗",
          message: `${res.status}: ${res.errorDescription ?? res.message}`,
        };
      }
      return {
        ok: res.result.IsExist === "Y",
        title: "捐贈碼驗證結果",
        message:
          res.result.IsExist === "Y"
            ? `捐贈碼 ${res.result.LoveCode} 存在於財政部（有效）`
            : `捐贈碼 ${res.result.LoveCode} 不存在於財政部`,
      };
    }

    if (intent === "verify_ubn") {
      const ubn = String(formData.get("ubn") ?? "");
      const check = validateTaiwanUbn(ubn);
      return {
        ok: check.valid,
        title: "統一編號檢核結果",
        message: check.valid
          ? `統編 ${check.normalized} 符合財政部邏輯檢查碼`
          : check.error ?? "統一編號格式錯誤",
      };
    }

    return { ok: false, title: "錯誤", message: "未知的驗證動作" };
  } catch (err) {
    return {
      ok: false,
      title: "系統錯誤",
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

export default function VerifyPage() {
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const [barcode, setBarcode] = useState("");
  const [loveCode, setLoveCode] = useState("");
  const [ubn, setUbn] = useState("");

  return (
    <Page
      title="條碼 / 捐贈碼 / 統編即時驗證"
      subtitle="直接呼叫 ezPay BDV API 測試與財政部連線及金鑰設定是否正常"
    >
      <BlockStack gap="400">
        {actionData && (
          <Banner
            tone={actionData.ok ? "success" : "critical"}
            title={actionData.title}
          >
            <p>{actionData.message}</p>
          </Banner>
        )}

        <Layout>
          <Layout.Section variant="oneThird">
            <Card>
              <Form method="post">
                <input type="hidden" name="intent" value="verify_barcode" />
                <FormLayout>
                  <TextField
                    label="手機條碼驗證 (/Api_inv_application/checkBarCode)"
                    name="barcode"
                    value={barcode}
                    onChange={setBarcode}
                    placeholder="/ABC.123"
                    helpText="第 1 碼為 / 加上 7 碼英數字或 + - ."
                    autoComplete="off"
                  />
                  <Button submit variant="primary" loading={isSubmitting}>
                    驗證手機條碼
                  </Button>
                </FormLayout>
              </Form>
            </Card>
          </Layout.Section>

          <Layout.Section variant="oneThird">
            <Card>
              <Form method="post">
                <input type="hidden" name="intent" value="verify_lovecode" />
                <FormLayout>
                  <TextField
                    label="捐贈碼驗證 (/Api_inv_application/checkLoveCode)"
                    name="loveCode"
                    value={loveCode}
                    onChange={setLoveCode}
                    placeholder="例如：168001"
                    helpText="限 3~7 碼純數字"
                    autoComplete="off"
                  />
                  <Button submit variant="primary" loading={isSubmitting}>
                    驗證捐贈碼
                  </Button>
                </FormLayout>
              </Form>
            </Card>
          </Layout.Section>

          <Layout.Section variant="oneThird">
            <Card>
              <Form method="post">
                <input type="hidden" name="intent" value="verify_ubn" />
                <FormLayout>
                  <TextField
                    label="統一編號檢查碼驗證"
                    name="ubn"
                    value={ubn}
                    onChange={setUbn}
                    placeholder="8 碼統一編號"
                    autoComplete="off"
                  />
                  <Button submit loading={isSubmitting}>
                    檢核統編
                  </Button>
                </FormLayout>
              </Form>
            </Card>
          </Layout.Section>
        </Layout>
      </BlockStack>
    </Page>
  );
}
