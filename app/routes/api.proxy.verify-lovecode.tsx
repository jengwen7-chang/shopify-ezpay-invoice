import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { validateLoveCodeFormat } from "~/services/ezpay/validators";
import { verifyCarrierForShop } from "~/services/invoice-workflow.server";
import { checkRateLimit, getClientIp } from "~/services/rate-limit.server";
import { getOrCreateShopSettings } from "~/services/settings.server";
import { authenticate } from "~/shopify.server";

async function handleVerify(request: Request, loveCode: string) {
  const { session } = await authenticate.public.appProxy(request);
  const shop =
    session?.shop ?? new URL(request.url).searchParams.get("shop") ?? "";

  const rl = checkRateLimit(`proxy:lovecode:${shop}:${getClientIp(request)}`);
  if (!rl.allowed) {
    return Response.json(
      {
        ok: false,
        validFormat: true,
        isExist: "N",
        message: "驗證請求過於頻繁，請稍後再試",
      },
      {
        status: 429,
        headers: { "Retry-After": String(rl.retryAfterSeconds) },
      },
    );
  }

  const formatCheck = validateLoveCodeFormat(loveCode);
  if (!formatCheck.valid) {
    return Response.json(
      { ok: false, validFormat: false, isExist: "N", message: formatCheck.error },
      { status: 400 },
    );
  }

  if (!shop) {
    return Response.json(
      { ok: false, validFormat: true, isExist: "N", message: "無法識別商店網域" },
      { status: 400 },
    );
  }

  const settings = await getOrCreateShopSettings(shop);
  if (!settings.enableBarcodeVerify) {
    return Response.json({
      ok: true,
      validFormat: true,
      isExist: "Y",
      message: "捐贈碼格式正確",
      loveCode: formatCheck.normalized,
    });
  }

  try {
    const res = await verifyCarrierForShop({
      shop,
      type: "lovecode",
      value: formatCheck.normalized,
    });
    if (res.status !== "SUCCESS" || !res.result) {
      return Response.json({
        ok: false,
        validFormat: true,
        isExist: "N",
        message: res.errorDescription ?? res.message ?? "捐贈碼驗證失敗",
      });
    }
    return Response.json({
      ok: res.result.IsExist === "Y",
      validFormat: true,
      isExist: res.result.IsExist,
      loveCode: res.result.LoveCode,
      message:
        res.result.IsExist === "Y"
          ? "捐贈碼驗證成功（有效愛心碼）"
          : "查無此捐贈碼，請確認輸入是否正確",
    });
  } catch (err) {
    return Response.json(
      {
        ok: false,
        validFormat: true,
        isExist: "N",
        message: err instanceof Error ? err.message : "驗證服務暫時無法使用",
      },
      { status: 502 },
    );
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const loveCode = new URL(request.url).searchParams.get("loveCode") ?? "";
  return handleVerify(request, loveCode);
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const cloned = request.clone();
  let loveCode = "";
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const json = (await cloned.json()) as { loveCode?: string };
    loveCode = json.loveCode ?? "";
  } else {
    const formData = await cloned.formData();
    loveCode = String(formData.get("loveCode") ?? "");
  }
  return handleVerify(request, loveCode);
};
