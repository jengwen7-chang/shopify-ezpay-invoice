import "@shopify/ui-extensions/preact";
import type {} from "@shopify/ui-extensions/purchase.checkout.block.render";
import { render } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import {
  useApplyAttributeChange,
  useAttributes,
  useBuyerJourneyIntercept,
  useSessionToken,
  useSettings,
} from "@shopify/ui-extensions/checkout/preact";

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

export default function extension() {
  render(<EzPayCheckoutInvoice />, document.body);
}

function readInputValue(event: Event): string {
  const target = event.currentTarget as { value?: string } | null;
  return target?.value ?? "";
}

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
    tone: "success" | "critical";
    message: string;
  } | null>(null);
  const [validationError, setValidationError] = useState<string>("");

  const appUrl = String(settings.app_url ?? "").replace(/\/+$/, "");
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
        const msg = "請輸入有效的手機條碼（/ 開頭共 8 碼）";
        setValidationError(msg);
        return {
          behavior: "block",
          reason: "Invalid mobile barcode",
          errors: [{ message: msg }],
        };
      }
      if (carrierType === "1" && !isValidCitizenCert(carrierNum)) {
        const msg = "請輸入有效的自然人憑證條碼（2 碼英文 + 14 碼數字）";
        setValidationError(msg);
        return {
          behavior: "block",
          reason: "Invalid citizen certificate",
          errors: [{ message: msg }],
        };
      }
    }

    if (invoiceType === "company") {
      if (!isValidTaiwanUbn(buyerUbn) || !buyerName.trim()) {
        const msg = "請填寫有效的 8 碼統一編號與公司抬頭";
        setValidationError(msg);
        return {
          behavior: "block",
          reason: "Invalid company invoice info",
          errors: [{ message: msg }],
        };
      }
    }

    if (invoiceType === "donate" && !isValidLoveCode(loveCode)) {
      const msg = "請輸入有效的愛心碼（3~7 碼純數字）";
      setValidationError(msg);
      return {
        behavior: "block",
        reason: "Invalid love code",
        errors: [{ message: msg }],
      };
    }

    setValidationError("");
    return { behavior: "allow" };
  });

  async function handleVerify(kind: "barcode" | "lovecode") {
    if (!appUrl) {
      setVerifyFeedback({
        tone: "critical",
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
        tone: json.ok ? "success" : "critical",
        message: json.message ?? (json.ok ? "驗證成功" : "驗證失敗"),
      });
    } catch {
      setVerifyFeedback({
        tone: "critical",
        message: "驗證請求連線失敗，請稍後再試",
      });
    } finally {
      setVerifying(false);
    }
  }

  return (
    <s-box border="base" padding="base" borderRadius="base">
      <s-stack direction="block" gap="base">
        <s-heading>電子發票開立資訊（ezPay）</s-heading>

        <s-choice-list
          name="ezpay-invoice-type"
          label="發票類型"
          values={[invoiceType]}
          onChange={(event) => {
            const target = event.currentTarget as HTMLElementTagNameMap["s-choice-list"];
            const next = target.values?.[0];
            if (next) {
              setInvoiceType(next);
              setVerifyFeedback(null);
              setValidationError("");
            }
          }}
        >
          <s-choice value="personal">個人電子發票</s-choice>
          <s-choice value="company">公司戶（三聯式）</s-choice>
          <s-choice value="donate">捐贈發票</s-choice>
        </s-choice-list>

        {invoiceType === "personal" && (
          <s-stack direction="block" gap="small">
            <s-select
              label="載具類型"
              value={carrierType}
              onChange={(event) => {
                setCarrierType(readInputValue(event) || "2");
                setVerifyFeedback(null);
                setValidationError("");
              }}
            >
              <s-option value="2">ezPay 會員載具（自動對獎）</s-option>
              <s-option value="0">手機條碼載具</s-option>
              <s-option value="1">自然人憑證條碼</s-option>
            </s-select>

            {carrierType === "0" && (
              <s-stack direction="inline" gap="small" alignItems="end">
                <s-text-field
                  label="手機條碼（例如 /ABC.123）"
                  value={carrierNum}
                  maxLength={8}
                  error={
                    carrierNum && !isValidMobileBarcode(carrierNum)
                      ? "須為 / 開頭共 8 碼英數字或 + - ."
                      : undefined
                  }
                  onInput={(event) => {
                    setCarrierNum(readInputValue(event));
                    setValidationError("");
                  }}
                />
                {enableLiveVerify && (
                  <s-button
                    loading={verifying}
                    onClick={() => void handleVerify("barcode")}
                  >
                    驗證條碼
                  </s-button>
                )}
              </s-stack>
            )}

            {carrierType === "1" && (
              <s-text-field
                label="自然人憑證條碼（2 碼英文 + 14 碼數字）"
                value={carrierNum}
                maxLength={16}
                error={
                  carrierNum && !isValidCitizenCert(carrierNum)
                    ? "須為 2 碼大寫英文 + 14 碼數字"
                    : undefined
                }
                onInput={(event) => {
                  setCarrierNum(readInputValue(event));
                  setValidationError("");
                }}
              />
            )}
          </s-stack>
        )}

        {invoiceType === "company" && (
          <s-stack direction="block" gap="small">
            <s-text-field
              label="統一編號（8 碼）"
              value={buyerUbn}
              maxLength={8}
              error={
                buyerUbn && !isValidTaiwanUbn(buyerUbn)
                  ? "統一編號格式或檢查碼不正確"
                  : undefined
              }
              onInput={(event) => {
                setBuyerUbn(readInputValue(event));
                setValidationError("");
              }}
            />
            <s-text-field
              label="公司抬頭"
              value={buyerName}
              maxLength={60}
              onInput={(event) => {
                setBuyerName(readInputValue(event));
                setValidationError("");
              }}
            />
          </s-stack>
        )}

        {invoiceType === "donate" && (
          <s-stack direction="block" gap="small">
            <s-stack direction="inline" gap="small" alignItems="end">
              <s-text-field
                label="愛心碼 / 捐贈碼（3~7 碼數字）"
                value={loveCode}
                maxLength={7}
                error={
                  loveCode && !isValidLoveCode(loveCode)
                    ? "捐贈碼須為 3~7 碼純數字"
                    : undefined
                }
                onInput={(event) => {
                  setLoveCode(readInputValue(event));
                  setValidationError("");
                }}
              />
              {enableLiveVerify && (
                <s-button
                  loading={verifying}
                  onClick={() => void handleVerify("lovecode")}
                >
                  驗證愛心碼
                </s-button>
              )}
            </s-stack>
            <s-text color="subdued" type="small">
              常見愛心碼：168001（伊甸）、9527（創世）、5299（喜憨兒）
            </s-text>
          </s-stack>
        )}

        {validationError && (
          <s-banner tone="critical">{validationError}</s-banner>
        )}

        {verifyFeedback && (
          <s-banner tone={verifyFeedback.tone}>{verifyFeedback.message}</s-banner>
        )}
      </s-stack>
    </s-box>
  );
}
