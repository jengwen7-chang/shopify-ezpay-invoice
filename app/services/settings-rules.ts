import { OrderInvoiceValidationError } from "./order-mapper";
import { scheduleCrossesFilingPeriod } from "./invoice-policy";
import { validateTaiwanUbn } from "./ezpay/validators";

export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsValidationError";
  }
}

const TAX_TYPES = new Set(["1", "2", "3"]);

export function assertTaxSettings(taxType: string, taxRate: number): void {
  if (!TAX_TYPES.has(taxType)) {
    throw new SettingsValidationError(
      "課稅別只接受 1（應稅）、2（零稅率）或 3（免稅）。不會把其他值當成應稅。",
    );
  }
  if (taxRate !== 5) {
    throw new SettingsValidationError(
      "稅率限定為 5。零稅率與免稅開立時會改帶 0，設定值本身仍是 5。",
    );
  }
}

export function assertCustomsClearance(taxType: string, customsClearance: string): void {
  if (taxType !== "2") return;
  if (customsClearance !== "1" && customsClearance !== "2") {
    throw new SettingsValidationError(
      "零稅率必須選擇報關標記：1 非經海關出口，或 2 經海關出口。",
    );
  }
}

export function assertIssueSchedule(input: {
  issueMode: string;
  scheduleDays: number;
  now?: Date;
}): void {
  if (input.issueMode !== "scheduled") return;
  const now = input.now ?? new Date();
  if (scheduleCrossesFilingPeriod(now, input.scheduleDays)) {
    throw new SettingsValidationError(
      "預約開立日會跨過目前雙月申報期的最後一天。請縮短天數或改為即時開立。開立日期不能回溯。",
    );
  }
}

export function environmentSwitchMessage(): string {
  return "切換測試／正式環境後，另一個環境已開立的發票不會再計入，也不會拿舊號碼到新環境作廢。請確認後再儲存。";
}

export function companyBuyerOverride(
  ubn: string,
  name: string,
): { buyerUbn: string; buyerName: string } {
  const check = validateTaiwanUbn(ubn);
  if (!check.valid) {
    throw new OrderInvoiceValidationError(
      "INVALID_BUYER_UBN",
      check.error ?? "統一編號格式或檢查碼錯誤",
    );
  }
  const buyerName = name.trim();
  if (!buyerName) {
    throw new OrderInvoiceValidationError(
      "MISSING_COMPANY_NAME",
      "補統編時必須填寫公司抬頭",
    );
  }
  return { buyerUbn: check.normalized, buyerName };
}
