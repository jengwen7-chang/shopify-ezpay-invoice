import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { validateMobileBarcodeFormat } from "~/services/ezpay/validators";
import { verifyCarrierForShop } from "~/services/invoice-workflow.server";
import { checkRateLimit, getClientIp } from "~/services/rate-limit.server";
import { getOrCreateShopSettings } from "~/services/settings.server";
import { authenticate } from "~/shopify.server";

async function handleVerify(request: Request, barcode: string) {
  const { session } = await authenticate.public.appProxy(request);
  const shop =
    session?.shop ?? new URL(request.url).searchParams.get("shop") ?? "";

  const rl = checkRateLimit(`proxy:barcode:${shop}:${getClientIp(request)}`);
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

  const formatCheck = validateMobileBarcodeFormat(barcode);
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
      message: "手機條碼格式正確",
      barcode: formatCheck.normalized,
    });
  }

  try {
    const res = await verifyCarrierForShop({
      shop,
      type: "barcode",
      value: formatCheck.normalized,
    });
    if (res.status !== "SUCCESS" || !res.result) {
      return Response.json({
        ok: false,
        validFormat: true,
        isExist: "N",
        message: res.errorDescription ?? res.message ?? "條碼驗證失敗",
      });
    }
    return Response.json({
      ok: res.result.IsExist === "Y",
      validFormat: true,
      isExist: res.result.IsExist,
      barcode: res.result.CellphoneBarcode,
      message:
        res.result.IsExist === "Y"
          ? "手機條碼驗證成功（財政部有效載具）"
          : "查無此手機條碼，請確認輸入是否正確",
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
  const barcode = new URL(request.url).searchParams.get("barcode") ?? "";
  return handleVerify(request, barcode);
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const cloned = request.clone();
  let barcode = "";
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const json = (await cloned.json()) as { barcode?: string };
    barcode = json.barcode ?? "";
  } else {
    const formData = await cloned.formData();
    barcode = String(formData.get("barcode") ?? "");
  }
  return handleVerify(request, barcode);
};
