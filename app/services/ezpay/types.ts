export type EzPayEnvironment = "sandbox" | "production";

export interface EzPayConfig {
  environment: EzPayEnvironment;
  merchantId: string;
  hashKey: string;
  hashIv: string;
}

export interface EzPayApiResponse<TResult = Record<string, unknown>> {
  status: string;
  message: string;
  rawStatus: string;
  rawText: string;
  result: TResult | null;
  /** HTTP status of the ezPay response, when this result came from HTTP. */
  httpStatus?: number;
  checkCodeValid?: boolean;
  errorDescription?: string;
}

export interface IssueInvoiceInput {
  merchantOrderNo: string;
  status: "0" | "1" | "3"; // 0=待觸發, 1=即時開立, 3=預約自動開立
  createStatusTime?: string; // YYYY-MM-DD when status === "3"
  category: "B2B" | "B2C";
  buyerName: string;
  buyerUbn?: string;
  buyerAddress?: string;
  buyerEmail?: string;
  carrierType?: "" | "0" | "1" | "2";
  carrierNum?: string;
  loveCode?: string;
  printFlag: "Y" | "N";
  kioskPrintFlag?: "" | "1";
  taxType: "1" | "2" | "3" | "9";
  taxRate: number | string;
  customsClearance?: "" | "1" | "2";
  amt: number;
  amtSales?: number;
  amtZero?: number;
  amtFree?: number;
  taxAmt: number;
  totalAmt: number;
  itemName: string;
  itemCount: string;
  itemUnit: string;
  itemPrice: string;
  itemAmt: string;
  itemTaxType?: string;
  comment?: string;
  transNum?: string;
}

export interface IssueInvoiceResult {
  CheckCode?: string;
  MerchantID: string;
  MerchantOrderNo: string;
  InvoiceNumber?: string;
  InvoiceTransNo: string;
  TotalAmt: string;
  RandomNum?: string;
  CreateTime?: string;
  BarCode?: string;
  QRcodeL?: string;
  QRcodeR?: string;
}

export interface TouchIssueInvoiceInput {
  invoiceTransNo: string;
  merchantOrderNo: string;
  totalAmt: number;
  transNum?: string;
}

export interface InvalidInvoiceInput {
  invoiceNumber: string;
  invalidReason: string;
}

export interface InvalidInvoiceResult {
  CheckCode?: string;
  MerchantID: string;
  InvoiceNumber: string;
  CreateTime?: string;
}

export interface IssueAllowanceInput {
  invoiceNo: string;
  merchantOrderNo: string;
  itemName: string;
  itemCount: string;
  itemUnit: string;
  itemPrice: string;
  itemAmt: string;
  taxTypeForMixed?: "1" | "2" | "3";
  itemTaxAmt: string;
  totalAmt: number;
  buyerEmail?: string;
  status: "0" | "1"; // 0=待觸發確認, 1=立即確認
}

export interface AllowanceResult {
  CheckCode?: string;
  MerchantID: string;
  AllowanceNo: string;
  InvoiceNumber?: string;
  MerchantOrderNo: string;
  AllowanceAmt: string | number;
  RemainAmt: string | number;
}

export interface TouchAllowanceInput {
  allowanceStatus: "C" | "D"; // C=確認, D=取消
  allowanceNo: string;
  merchantOrderNo: string;
  totalAmt: number;
}

export interface InvalidAllowanceInput {
  allowanceNo: string;
  invalidReason: string;
}

export interface InvalidAllowanceResult {
  CheckCode?: string;
  MerchantID: string;
  AllowanceNo: string;
  CreateTime?: string;
}

export interface SearchInvoiceInput {
  searchType: "0" | "1"; // 0=InvoiceNumber+RandomNum, 1=MerchantOrderNo+TotalAmt
  invoiceNumber?: string;
  randomNum?: string;
  merchantOrderNo?: string;
  totalAmt?: number;
}

export interface SearchInvoiceResult {
  MerchantID: string;
  InvoiceTransNo: string;
  MerchantOrderNo: string;
  InvoiceNumber: string;
  RandomNum: string;
  BuyerName?: string;
  BuyerUBN?: string;
  BuyerAddress?: string;
  BuyerEmail?: string;
  Category?: string;
  TaxType?: string;
  Amt?: string | number;
  TaxAmt?: string | number;
  TotalAmt: string | number;
  CarrierType?: string;
  CarrierNum?: string;
  LoveCode?: string;
  PrintFlag?: string;
  CreateTime?: string;
  InvoiceStatus?: string; // 1=已開立, 2=已作廢
  UploadStatus?: string; // 0=未上傳, 1=已上傳, 2=上傳中, 3=失敗, 4=逾時
  CreateStatusTime?: string;
  CheckCode?: string;
  BarCode?: string;
  QRcodeL?: string;
  QRcodeR?: string;
}

export interface VerifyBarcodeResult {
  CellphoneBarcode: string;
  IsExist: "Y" | "N";
}

export interface VerifyLoveCodeResult {
  LoveCode: string;
  IsExist: "Y" | "N";
}

export interface SendInvoiceNotifyInput {
  merchantOrderNo: string;
  invoiceTransNo: string;
  invoiceNumber: string;
  notifyEmail: string;
  invoiceStatus: "1" | "2"; // 1=已開立, 2=已作廢
  contentType: "1" | "2"; // 1=補發(含補發字樣), 2=一般
}

export interface SendAllowanceNotifyInput {
  merchantOrderNo: string;
  invoiceTransNo: string;
  invoiceNumber: string;
  allowanceNo: string;
  allowanceTransNo?: string;
  notifyEmail: string;
  contentType: "1" | "2";
}

export const EZPAY_ERROR_MESSAGES: Record<string, string> = {
  KEY10002: "資料解密錯誤（請確認 HashKey / HashIV 與測試/正式環境是否一致）",
  KEY10004: "資料不齊全",
  KEY10006: "商店未申請啟用電子發票",
  KEY10007: "頁面停留超過 30 分鐘",
  KEY10010: "商店代號空白",
  KEY10011: "PostData_ 欄位空白",
  KEY10012: "資料傳遞錯誤（加密字串非合法 hex）",
  KEY10013: "資料空白",
  KEY10014: "TimeOut（連線逾時）",
  KEY10015: "發票金額格式錯誤",
  INV10003: "商品資訊格式錯誤或缺少資料",
  INV10004: "商品小計計算錯誤（數量 × 單價 ≠ 小計）",
  INV10006: "稅率格式錯誤",
  INV10012: "發票金額、課稅別驗證錯誤",
  INV10013: "發票欄位資料不齊全或格式錯誤",
  INV10014: "自訂編號格式錯誤（限英數與底線）",
  INV10015: "無未稅金額（Amt）",
  INV10016: "無稅金（TaxAmt）",
  INV10017: "輸入的版本不支援混合稅率功能",
  INV10019: "資料含有控制碼",
  INV10020: "暫停使用",
  INV10021: "異常終止",
  INV20006: "查無發票資料",
  IMG20004: "必要資料不齊全",
  INV70001: "欄位資料格式錯誤",
  INV70002: "上傳失敗之發票不得作廢",
  INV90005: "未簽定合約或合約已到期",
  INV90006: "可開立張數已用罄",
  LIB10003: "商店自訂編號重覆（MerchantOrderNo 不可重覆）",
  LIB10005: "該發票已作廢過，請勿重覆作廢",
  LIB10007: "無法作廢（該發票已執行過折讓）",
  LIB10008: "超過可作廢期限",
  LIB10009: "發票已開立但尚未上傳至財政部，無法作廢（請於隔日上傳後再作廢）",
  LIB10010: "取消預約開立發票失敗",
  LIB10014: "該發票號碼 24 小時內請勿重複作廢",
  IAI10001: "折讓缺少參數",
  IAI10002: "折讓查詢失敗",
  IAI10003: "折讓更新失敗",
  IAI10004: "折讓參數錯誤",
  IAI10005: "折讓新增失敗",
  IAI10006: "折讓異常終止",
  NOR10001: "網路連線異常",
  API10001: "驗證 API 缺少參數",
  API10002: "驗證 API 查詢失敗",
  API10004: "驗證 API 參數錯誤",
  CLC10001: "驗證欄位資料空白",
  CLC10002: "驗證欄位資料格式錯誤",
  CLC10003: "財政部大平台驗證異常終止",
  CLC10004: "財政部大平台網路連線異常",
};

export function getEzPayErrorDescription(status: string, fallbackMessage?: string): string {
  const mapped = EZPAY_ERROR_MESSAGES[status];
  const detail = fallbackMessage?.trim();
  if (mapped && detail && detail !== mapped) {
    return `${mapped}（平台訊息：${detail}）`;
  }
  return mapped ?? detail ?? status;
}
