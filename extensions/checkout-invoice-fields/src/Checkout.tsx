import { useEffect, useMemo, useState } from "react";
import {
  Banner,
  BlockStack,
  Button,
  Choice,
  ChoiceList,
  Heading,
  InlineStack,
  Select,
  Text,
  TextField,
  reactExtension,
  useApplyAttributeChange,
  useAttributes,
  useBuyerJourneyIntercept,
  useSessionToken,
  useSettings,
} from "@shopify/ui-extensions-react/checkout";

function isValidMobileBarcode(val: string): boolean {
  return /^\/[0-9A-Z+\-.]{7}$/.test(val.trim().toUpperCase());
}

function isValidCitizenCert(val: string): boolean {
  return /^[A-Z]{2}\d{14}$/.test(val.trim().toUpperCase());
}

function isValidLoveCode(val: string): boolean {
  return /^\d{3,7}$/.test(val.trim());
}

function isValidTaiwanUbn(raw: string): boolean {
  const ubn = raw.trim();
  if (!/^\d{8}$/.test(ubn)) return false;
  const weights = [1, 2, 1, 2, 1, 2, 4, 1];
  let sum = 0;
  for (let i = 0; i < 8; i += 1) {
    const p = Number(ubn[i]) * weights[i];
    sum += Math.floor(p / 10) + (p % 10);
  }
  return sum % 5 === 0 || (ubn[6] === "7" && (sum + 1) % 5 === 0);
}

export default reactExtension("purchase.checkout.block.render", () => (
  <EzPayCheckoutInvoice />
));

function EzPayCheckoutInvoice() {
  const applyAttributeChange = useApplyAttributeChange();
  const attributes = useAttributes();
  const sessionToken = useSessionToken();
  const settings = useSettings<{
    app_url?: string;
    enable_live_verification?: boolean;
  }>();

  const initialAttrs = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of attributes ?? []) {
      map.set(a.key, a.value ?? "");
    }
    return map;
  }, [attributes]);

  const [invoiceType, setInvoiceType] = useState<string>(
    initialAttrs.get("ezpay_invoice_type") || "personal",
  );
  const [carrierType, setCarrierType] = useState<string>(
    initialAttrs.get("ezpay_carrier_type") || "2",
  );
  const [carrierNum, setCarrierNum] = useState<string>(
    initialAttrs.get("ezpay_carrier_num") || "",
  );
  const [loveCode, setLoveCode] = useState<string>(
    initialAttrs.get("ezpay_love_code") || "",
  );
  const [buyerUbn, setBuyerUbn] = useState<string>(
    initialAttrs.get("ezpay_buyer_ubn") || "",
  );
  const [buyerName, setBuyerName] = useState<string>(
    initialAttrs.get("ezpay_buyer_name") || "",
  );

  const [verifying, setVerifying] = useState(false);
  const [verifyFeedback, setVerifyFeedback] = useState<{
    status: "success" | "critical";
    message: string;
  } | null>(null);

  const appUrl = (settings.app_url ?? "").replace(/\/+$/, "");
  const enableLiveVerify = settings.enable_live_verification !== false;

  useEffect(() => {
    const sync = async () => {
      const updates: Array<{ key: string; value: string }> = [
        { key: "ezpay_invoice_type", value: invoiceType },
        {
          key: "ezpay_carrier_type",
          value: invoiceType === "personal" ? carrierType : "",
        },
        {
          key: "ezpay_carrier_num",
          value:
            invoiceType === "personal" && carrierType !== "2"
              ? carrierNum.trim().toUpperCase()
              : "",
        },
        {
          key: "ezpay_love_code",
          value: invoiceType === "donate" ? loveCode.trim() : "",
        },
        {
          key: "ezpay_buyer_ubn",
          value: invoiceType === "company" ? buyerUbn.trim() : "",
        },
        {
          key: "ezpay_buyer_name",
          value: invoiceType === "company" ? buyerName.trim() : "",
        },
        {
          key: "ezpay_print_flag",
          value: invoiceType === "company" ? "Y" : "N",
        },
      ];

      for (const item of updates) {
        await applyAttributeChange({
          type: "updateAttribute",
          key: item.key,
          value: item.value,
        });
      }
    };
    void sync();
  }, [
    applyAttributeChange,
    invoiceType,
    carrierType,
    carrierNum,
    loveCode,
    buyerUbn,
    buyerName,
  ]);

  useBuyerJourneyIntercept(({ canBlockProgress }) => {
    if (!canBlockProgress) {
      return { behavior: "allow" };
    }

    if (invoiceType === "personal") {
      if (carrierType === "0" && !isValidMobileBarcode(carrierNum)) {
        return {
          behavior: "block",
          reason: "Invalid mobile barcode",
          errors: [
            {
              message: "請輸入有效的手機條碼（/ 開頭共 8 碼）",
            },
          ],
        };
      }
      if (carrierType === "1" && !isValidCitizenCert(carrierNum)) {
        return {
          behavior: "block",
          reason: "Invalid citizen certificate",
          errors: [
            {
              message: "請輸入有效的自然人憑證條碼（2 碼英文 + 14 碼數字）",
            },
          ],
        };
      }
    }

    if (invoiceType === "company") {
      if (!isValidTaiwanUbn(buyerUbn) || !buyerName.trim()) {
        return {
          behavior: "block",
          reason: "Invalid company invoice info",
          errors: [
            {
              message: "請填寫有效的 8 碼統一編號與公司抬頭",
            },
          ],
        };
      }
    }

    if (invoiceType === "donate" && !isValidLoveCode(loveCode)) {
      return {
        behavior: "block",
        reason: "Invalid love code",
        errors: [
          {
            message: "請輸入有效的愛心碼（3~7 碼純數字）",
          },
        ],
      };
    }

    return { behavior: "allow" };
  });

  async function handleVerify(kind: "barcode" | "lovecode") {
    if (!appUrl) {
      setVerifyFeedback({
        status: "critical",
        message: "尚未設定 App 後端網址，無法執行即時驗證",
      });
      return;
    }

    setVerifying(true);
    setVerifyFeedback(null);
    try {
      const token = await sessionToken.get();
      const endpoint =
        kind === "barcode"
          ? `${appUrl}/api/checkout/verify-barcode`
          : `${appUrl}/api/checkout/verify-lovecode`;
      const payload =
        kind === "barcode"
          ? { barcode: carrierNum.trim().toUpperCase() }
          : { loveCode: loveCode.trim() };

      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as { ok?: boolean; message?: string };
      setVerifyFeedback({
        status: json.ok ? "success" : "critical",
        message: json.message ?? (json.ok ? "驗證成功" : "驗證失敗"),
      });
    } catch {
      setVerifyFeedback({
        status: "critical",
        message: "驗證請求連線失敗，請稍後再試",
      });
    } finally {
      setVerifying(false);
    }
  }

  return (
    <BlockStack spacing="base" border="base" padding="base" cornerRadius="base">
      <Heading level={2}>電子發票開立資訊（ezPay）</Heading>

      <ChoiceList
        name="ezpay-invoice-type"
        value={invoiceType}
        onChange={(val) => {
          const next = Array.isArray(val) ? val[0] : val;
          if (next) {
            setInvoiceType(next);
            setVerifyFeedback(null);
          }
        }}
      >
        <InlineStack spacing="base">
          <Choice id="personal">個人電子發票</Choice>
          <Choice id="company">公司戶（三聯式）</Choice>
          <Choice id="donate">捐贈發票</Choice>
        </InlineStack>
      </ChoiceList>

      {invoiceType === "personal" && (
        <BlockStack spacing="tight">
          <Select
            label="載具類型"
            value={carrierType}
            onChange={(val) => {
              setCarrierType(val);
              setVerifyFeedback(null);
            }}
            options={[
              { value: "2", label: "ezPay 會員載具（自動對獎）" },
              { value: "0", label: "手機條碼載具" },
              { value: "1", label: "自然人憑證條碼" },
            ]}
          />

          {carrierType === "0" && (
            <InlineStack spacing="tight" blockAlignment="end">
              <TextField
                label="手機條碼（例如 /ABC.123）"
                value={carrierNum}
                onChange={setCarrierNum}
              />
              {enableLiveVerify && (
                <Button
                  loading={verifying}
                  onPress={() => void handleVerify("barcode")}
                >
                  驗證條碼
                </Button>
              )}
            </InlineStack>
          )}

          {carrierType === "1" && (
            <TextField
              label="自然人憑證條碼（2 碼英文 + 14 碼數字）"
              value={carrierNum}
              onChange={setCarrierNum}
            />
          )}
        </BlockStack>
      )}

      {invoiceType === "company" && (
        <BlockStack spacing="tight">
          <TextField
            label="統一編號（8 碼）"
            value={buyerUbn}
            onChange={setBuyerUbn}
          />
          <TextField
            label="公司抬頭"
            value={buyerName}
            onChange={setBuyerName}
          />
        </BlockStack>
      )}

      {invoiceType === "donate" && (
        <BlockStack spacing="tight">
          <InlineStack spacing="tight" blockAlignment="end">
            <TextField
              label="愛心碼 / 捐贈碼（3~7 碼數字）"
              value={loveCode}
              onChange={setLoveCode}
            />
            {enableLiveVerify && (
              <Button
                loading={verifying}
                onPress={() => void handleVerify("lovecode")}
              >
                驗證愛心碼
              </Button>
            )}
          </InlineStack>
          <Text appearance="subdued" size="small">
            常見愛心碼：168001（伊甸）、9527（創世）、5299（喜憨兒）
          </Text>
        </BlockStack>
      )}

      {verifyFeedback && (
        <Banner status={verifyFeedback.status}>{verifyFeedback.message}</Banner>
      )}
    </BlockStack>
  );
}
