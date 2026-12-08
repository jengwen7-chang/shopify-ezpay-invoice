import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { validateMobileBarcodeFormat } from "~/services/ezpay/validators";
import { verifyCarrierForShop } from "~/services/invoice-workflow.server";
import { checkRateLimit, getClientIp } from "~/services/rate-limit.server";
import { getOrCreateShopSettings } from "~/services/settings.server";
import { authenticate } from "~/shopify.server";

function extractShopDomain(dest: string): string {
  try {
    return new URL(dest).hostname;
  } catch {
    return dest.replace(/^https?:\/\//, "").split("/")[0] ?? "";
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { cors } = await authenticate.public.checkout(request);
  return cors(Response.json({ ok: true }));
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { sessionToken, cors } = await authenticate.public.checkout(request);
  const shop = extractShopDomain(sessionToken.dest);

  const rl = checkRateLimit(`checkout:barcode:${shop}:${getClientIp(request)}`);
  if (!rl.allowed) {
    return cors(
      Response.json(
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
      ),
    );
  }

  const body = (await request.json().catch(() => ({}))) as {
    barcode?: string;
  };
  const formatCheck = validateMobileBarcodeFormat(body.barcode ?? "");
  if (!formatCheck.valid) {
    return cors(
      Response.json(
        { ok: false, validFormat: false, isExist: "N", message: formatCheck.error },
        { status: 400 },
      ),
    );
  }

  const settings = await getOrCreateShopSettings(shop);
  if (!settings.enableBarcodeVerify) {
    return cors(
      Response.json({
        ok: true,
        validFormat: true,
        isExist: "Y",
        barcode: formatCheck.normalized,
        message: "手機條碼格式正確",
      }),
    );
  }

  try {
    const res = await verifyCarrierForShop({
      shop,
      type: "barcode",
      value: formatCheck.normalized,
    });
    if (res.status !== "SUCCESS" || !res.result) {
      return cors(
        Response.json({
          ok: false,
          validFormat: true,
          isExist: "N",
          message: res.errorDescription ?? res.message ?? "條碼驗證失敗",
        }),
      );
    }
    return cors(
      Response.json({
        ok: res.result.IsExist === "Y",
        validFormat: true,
        isExist: res.result.IsExist,
        barcode: res.result.CellphoneBarcode,
        message:
          res.result.IsExist === "Y"
            ? "手機條碼驗證成功"
            : "查無此手機條碼",
      }),
    );
  } catch (err) {
    return cors(
      Response.json(
        {
          ok: false,
          validFormat: true,
          isExist: "N",
          message: err instanceof Error ? err.message : "驗證服務暫時無法使用",
        },
        { status: 502 },
      ),
    );
  }
};
