# Shopify × ezPay 電子發票官方架構 App

本專案是一個正式的嵌入式 **Shopify App**（基於 React Router v7 + Polaris + Prisma），同時支援 **Shopify 一般方案**（Theme App Extension 購物車載具欄位 + App Proxy）與 **Shopify Plus**（Checkout UI Extension 結帳載具欄位），完整串接 **ezPay 電子發票加值服務平台**。

## 支援功能

- **發票開立與觸發**：支援即時開立（`Status=1`）、等待觸發（`Status=0` + `/Api/invoice_touch_issue`）與預約自動開立（`Status=3`）。
- **發票作廢與查詢**：後台單筆作廢、訂單取消自動作廢（`orders/cancelled` → `/Api/invoice_invalid`）、財政部上傳狀態同步查詢（`/Api/invoice_search`）。
- **折讓全生命週期**：手動開立折讓或退款自動開立折讓（`refunds/create` → `/Api/allowance_issue`）、觸發確認/取消折讓（`/Api/allowance_touch_issue`）、作廢折讓（`/Api/allowanceInvalid`）。
- **通知信補發**：支援補發發票通知信（`/Api_notify/sendInvoiceIssue`）與補發折讓通知信（`/Api_notify/sendAllowanceIssue`）。
- **雙環境前台載具與即時驗證**：
  - **一般方案**：Theme App Extension（`extensions/cart-invoice-fields/`）掛載於購物車頁，透過 App Proxy 呼叫 ezPay `/Api_inv_application/checkBarCode` 與 `checkLoveCode`。
  - **Shopify Plus**：Checkout UI Extension（`extensions/checkout-invoice-fields/`）掛載於結帳頁，支援阻擋無效統編/載具結帳與即時財政部驗證。
- **Shopify 訂單同步**：開立/作廢/折讓結果自動寫回訂單 Metafields（`ezpay_invoice.*`）與標籤（`ezpay-issued`、`ezpay-voided` 等）。

## 串接前置確認（部署前請務必完成）

1. **取得真實商店金鑰**：登入 ezPay 電子發票後台「基本資料 → API 串接設定」，取得 `MerchantID`、`HashKey`（32 bytes）與 `HashIV`（16 bytes）。切勿使用 PDF 附件中的示範值。
2. **確認串接環境**：測試環境為 `cinv.ezpay.com.tw`；正式環境為 `inv.ezpay.com.tw`。
3. **字軌設定**：首次使用測試或正式環境前，需先至 ezPay 後台新增並啟用字軌。
4. **通知信補發權限**：若要使用通知信補發 API，須先向 ezPay 客服／商務申請開通「ezPay 電子發票通知 API」。
5. **設定環境變數**：複製 `.env.example` 為 `.env`，設定 `SHOPIFY_API_KEY`、`SHOPIFY_API_SECRET`、`SHOPIFY_APP_URL`、`CREDENTIALS_ENCRYPTION_KEY`（32-byte hex）。

## 本機開發與測試

```bash
# 1. 安裝相依套件
npm install

# 2. 產生 Prisma Client 與初始化資料庫
npm run setup

# 3. 執行單元測試（含 ezPay PDF 附件一、二與 BDV 測試向量驗證）
npm test

# 4. TypeScript 型別檢查與專案建置
npm run typecheck
npm run build

# 5. 使用 Shopify CLI 啟動開發伺服器（需先登入 Shopify Partner）
shopify app dev
```

## 擴充套件安裝方式

- **一般方案商店**：在 Shopify 主題編輯器（Theme Editor）的「購物車頁面（Cart）」新增 App Block「ezPay 電子發票載具欄位」。
- **Shopify Plus 商店**：在「結帳編輯器（Checkout Editor）」新增 App Block「ezPay 結帳發票載具欄位」，並填入您的 App 後端網址（`app_url`）。
