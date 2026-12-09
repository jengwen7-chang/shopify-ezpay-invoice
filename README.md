# Shopify × ezPay 電子發票

這是一個給開發者自行架設的 Shopify App，用來把商店訂單接到台灣 ezPay 電子發票。每個安裝這個 App 的商店，都要在後台填自己的 ezPay 商店代號、HashKey 與 HashIV。金鑰以 AES-256-GCM 加密後存在這個 App 的資料庫，不會寫進程式碼。

這個儲存庫不是一套已經上線、給所有人共用的正式服務。你要自己建立 Shopify App、自己找地方跑這個程式，並使用自己的 ezPay 帳號。

給幫忙安裝的 AI 程式代理看的說明在 [AGENTS.md](AGENTS.md)。

## 用 AI 助手安裝與設定（不懂程式也可以）

你可以把這個儲存庫交給 Cursor、Claude Code、Codex 或 Grok Build 這類寫程式的 AI 助手。它能幫你下指令、改設定檔、看錯誤訊息。帳號、合約和金鑰必須你自己完成，不要把秘密貼進聊天。

### AI 可以做的事

- 複製這個專案、安裝套件、跑測試。
- 執行 `shopify app dev`、`shopify app deploy`，以及 Docker、Fly.io、Render 的部署指令。
- 說明錯誤、改主題以外的程式，並告訴你下一步該按哪裡。
- 在你已經把金鑰放進 `.env` 或主機的秘密管理之後，幫你確認變數「有沒有填」，但不要把值印出來。

### 只有你本人能做的事

1. 註冊 [Shopify Partner](https://partners.shopify.com/) / Dev Dashboard，建立或選一間開發商店。
2. 在終端機出現裝置登入網址時，用瀏覽器核准。AI 不能替你登入。
3. 在 Dev Dashboard 打開 Protected customer data（受保護的顧客資料），至少核准你的開發商店。沒有這一步，訂單 webhook 訂不下去。
4. 和 ezPay 簽約，並在後台「基本資料 → API 串接設定」取得 MerchantID、HashKey、HashIV。測試先用 `https://cinv.ezpay.com.tw`。
5. 在 App 的「ezPay 設定」頁面自己貼上這三個值。不要貼到 AI 聊天。
6. 若要正式給客人用，自己付主機費用（Fly.io、Render 或你自己的伺服器）。

### 建議順序

1. 你完成 Partner 帳號和開發商店。
2. 把下面「本機開發」提示詞貼給 AI。它會安裝並啟動 `shopify app dev`。
3. 你核准 CLI 登入，並在 Dev Dashboard 打開受保護顧客資料。
4. 你向 ezPay 拿到測試金鑰，在 App 設定頁填入。先下一筆測試訂單。
5. 確認測試站開得出發票後，再用「部署」提示詞把程式放到 Fly.io、Render 或 Docker。
6. 你再執行一次 `shopify app deploy`（或請 AI 執行），把公開網址告訴 Shopify。

### 安全規則

- 不要把 HashKey、HashIV、Shopify API secret、存取權杖、`CREDENTIALS_ENCRYPTION_KEY`、商店前台密碼貼進 AI 聊天、issue 或 pull request。
- 秘密只放在本機 `.env`，或主機的 secret manager（Fly secrets、Render environment）。`.env` 不要提交。
- 先用 ezPay 測試站 `https://cinv.ezpay.com.tw`。正式站 `https://inv.ezpay.com.tw` 只在設定頁切換，而且要等你準備上線。
- AI 改完檔案後，看一下它改了什麼再接受。`shopify.app.toml` 裡若出現你的 client id，不要提交。
- 請 AI 不要把金鑰寫進測試、文件或紀錄。

### 可複製的提示詞

本機開發：

```text
請依照這個儲存庫的 README 和 AGENTS.md，幫我在本機跑起來。
做這些事：npm install、複製 .env.example 成 .env、產生 CREDENTIALS_ENCRYPTION_KEY 寫進 .env（不要把值貼到聊天）、npm run setup、shopify app config link、shopify app dev。
不要讀取或印出 HashKey、HashIV、Shopify secret。不要提交 shopify.app.toml。
若 CLI 要我登入或開啟受保護顧客資料，停下來，用一般話告訴我要點哪裡。
ezPay 請維持測試站 https://cinv.ezpay.com.tw。
```

部署到 Fly.io、Render 或 Docker：

```text
請依照 README 的部署章節，幫我把這個 App 放到公開 HTTPS。
我選擇：Fly.io 或 Render 或只建 Docker image（我會補上我選哪一個）。
用主機的 secret manager 設定 SHOPIFY_API_KEY、SHOPIFY_API_SECRET、SHOPIFY_APP_URL、SCOPES、CREDENTIALS_ENCRYPTION_KEY、DATABASE_URL。
不要把秘密印出來，也不要寫進 git。
資料庫先用 SQLite 掛在持久磁碟。完成後告訴我還要自己到 Shopify 執行或確認的步驟，包含 shopify app deploy。
先不要切到 ezPay 正式站。
```

SQLite 改成 Postgres：

```text
請把這個專案從 SQLite 改成 Postgres。
修改 prisma/schema.prisma 的 provider 為 postgresql，不要只改 DATABASE_URL。
告訴我 DATABASE_URL 該設成什麼形式，但不要寫入真實密碼。
然後說明我要在主機上執行的 npx prisma db push。
不要提交含密碼的檔案。
```

常見 ezPay 與 webhook 問題：

```text
請只根據 README 和程式說明這幾個問題，不要連到正式站 inv.ezpay.com.tw：
1. INV90005，平台訊息像是沒有 Kiosk 合約。預設不要送 KioskPrintFlag。
2. CheckCode 失敗時，程式應該拒絕那次開立，不要當成成功。
3. shopify app dev 的網址換了之後，webhook 沒有進來。請告訴我如何重跑 dev，以及為什麼舊的 tunnel 會失效。
不要向我索取 HashKey 或 HashIV。
```

## 這個 App 做什麼

- 訂單付款（`orders/paid`）時開立發票。可選即時開立、等待觸發，或預約開立。
- 訂單取消（`orders/cancelled`）時作廢已開立的發票。
- 退款（`refunds/create`）時開立折讓（折讓單），並把剩餘金額記下來。
- 訂單出貨（`orders/fulfilled`）時，若設定為等出貨才觸發，就向 ezPay 送出開立。
- 後台可以手動重開、作廢、折讓，以及補發通知信。
- 結果寫回 Shopify 訂單的 metafield（`ezpay_invoice`）和標籤（`ezpay-issued`、`ezpay-voided`、`ezpay-allowance` 等）。
- 購物車主題區塊讓買家選個人、公司戶或捐贈。結帳頁區塊只給有結帳擴充能力的商店（通常是 Shopify Plus）。

## 先準備這些

1. Shopify Partner 帳號，以及一間開發商店。
2. Node.js 20.19 以上（建議 22）。
3. [Shopify CLI](https://shopify.dev/docs/apps/tools/cli)。本專案在 CLI 3.88 上開發；結帳擴充的 `api_version` 必須是 CLI 接受的版本（目前是 `2026-01`）。
4. ezPay 電子發票加值中心的商店帳號。測試請只用 `https://cinv.ezpay.com.tw`。正式主機是 `https://inv.ezpay.com.tw`，在 App 設定頁選擇，不要改程式裡的網址。
5. 在 ezPay 後台「基本資料 → API 串接設定」取得這間商店的 MerchantID、HashKey（32 bytes）、HashIV（16 bytes）。測試環境要先建立並啟用字軌，否則開立會失敗。

## 建立你自己的 App

```bash
git clone https://github.com/jengwen7-chang/shopify-ezpay-invoice.git
cd shopify-ezpay-invoice
npm install
cp .env.example .env
npm run setup
shopify auth login
shopify app config link
```

`shopify app config link` 會把**你的** client id 寫進 `shopify.app.toml`，並可選擇開發商店。那個 client id 和商店網址不要提交。若需要乾淨範本，用 `shopify.app.toml.example` 覆蓋回來。

```bash
# 產生 64 個十六進位字元（32 bytes），貼進 .env 的 CREDENTIALS_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

shopify app dev
```

`shopify.web.toml` 要留在儲存庫裡。沒有它時，CLI 預設執行 `npm run dev`，而這個專案的 `dev` 腳本就是 `shopify app dev`，會一直重複啟動自己，React Router 不會起來。這個檔案讓 CLI 改跑 `npx prisma generate` 和 `npx react-router dev`。

## 受保護的顧客資料

訂單 webhook 的內容含姓名、email、電話和地址。在 Dev Dashboard 為這個 App 申請 Protected customer data，至少要核准開發商店，否則 `shopify app dev` 會拒絕訂閱 `orders/*` 與 `refunds/create`。公開上架還需要 Shopify 的額外審核；自架、只裝在自己的店則通常核可開發商店即可。

## Scopes、webhook、App Proxy

`shopify.app.toml` 已經列出：

- Scopes：`read_orders`、`write_orders`、`write_app_proxy`。App Proxy 需要最後這項，購物車區塊才打得到條碼與愛心碼檢查。
- Webhook（API `2025-10`）：`app/uninstalled`、`orders/paid`、`orders/fulfilled`、`orders/cancelled`、`refunds/create`，以及個資法遵循的 `customers/data_request`、`customers/redact`、`shop/redact`。
- App Proxy：前綴 `apps`，子路徑 `ezpay-invoice`，轉到這個 App 的 `/api/proxy`。

## 每間商店自己的金鑰

預設**不會**用環境變數裡的 ezPay 金鑰去開立發票。安裝後打開嵌入式 App，到「ezPay 設定」填 MerchantID、HashKey、HashIV。留白的金鑰欄位代表保留資料庫裡已加密的值，不是清空。

只有當這台程式確定只服務一間店時，才在 `.env` 設：

```bash
EZPAY_SINGLE_STORE_MODE=true
EZPAY_ENVIRONMENT=sandbox
EZPAY_MERCHANT_ID=
EZPAY_HASH_KEY=
EZPAY_HASH_IV=
```

`EZPAY_SINGLE_STORE_MODE` 必須正好是 `true`。沒設、或設成別的值，環境變數金鑰會被忽略。首頁「尚未完成金鑰設定」的橫幅和實際開立用的是同一套判斷：資料庫有完整金鑰就用資料庫；否則只有單店模式且環境變數三項都有，才用環境變數。

## 資料庫

本機預設 SQLite（`DATABASE_URL="file:./dev.sqlite"`）。`npm run setup` 會產生 Prisma Client 並建表。

正式環境若要 Postgres：把 `prisma/schema.prisma` 的 `provider` 改成 `postgresql`，把 `DATABASE_URL` 設成 Postgres 連線字串，再執行 `npx prisma db push`。只改網址不會換成 Postgres，因為 Prisma 的資料庫種類寫在 schema 裡。

`CREDENTIALS_ENCRYPTION_KEY` 在 `NODE_ENV=production` 時必填。換一把新鑰匙之後，舊的 HashKey／HashIV 解不開，必須在設定頁重填。

## 部署

發票確認、作廢隔日重試，以及每日對帳，都在同一個 Node 行程裡用計時器執行。主機必須一直開著，例如 Docker、Fly.io 或 Render 的 Web Service。只在有請求時才啟動的 serverless 函式不會跑這些計時器，待確認的發票就不會被自動查詢。若主機不能常駐，請設定 `CRON_SECRET`，用外部排程呼叫 `GET` 或 `POST /internal/confirm-pending-invoices`，標頭帶 `Authorization: Bearer <CRON_SECRET>`。

1. 用下面其中一種方式把這個 Node 程式跑在公開的 HTTPS 網址上。
2. 設定 `.env.example` 裡的變數。正式環境一定要有 `CREDENTIALS_ENCRYPTION_KEY` 和 `SHOPIFY_API_SECRET`。
3. 把 `shopify.app.toml` 的 `application_url`、redirect URL 和 App Proxy URL 改成那個 HTTPS 網址（或在 Dev Dashboard 改）。
4. 執行 `shopify app deploy`，把設定和擴充推上 Shopify。
5. 用你的安裝連結把 App 裝到商店，然後在設定頁填 ezPay 金鑰。

### Docker

```bash
docker build -t shopify-ezpay-invoice .
docker run --rm -p 3000:3000 \
  -e SHOPIFY_API_KEY \
  -e SHOPIFY_API_SECRET \
  -e SHOPIFY_APP_URL=https://your-app.example.com \
  -e SCOPES=read_orders,write_orders,write_app_proxy \
  -e CREDENTIALS_ENCRYPTION_KEY \
  -e DATABASE_URL=file:/data/prod.sqlite \
  -v ezpay-data:/data \
  shopify-ezpay-invoice
```

容器啟動時會執行 `prisma db push` 再 `npm start`。

### Fly.io

```bash
fly launch --no-deploy
fly volumes create ezpay_data --size 1
```

在 `fly.toml` 把 volume 掛到 `/data`，並設定：

```toml
[mounts]
  source = "ezpay_data"
  destination = "/data"
```

```bash
fly secrets set \
  SHOPIFY_API_KEY=... \
  SHOPIFY_API_SECRET=... \
  SHOPIFY_APP_URL=https://your-app.fly.dev \
  SCOPES=read_orders,write_orders,write_app_proxy \
  CREDENTIALS_ENCRYPTION_KEY=... \
  DATABASE_URL=file:/data/prod.sqlite
fly deploy
```

接著把 Shopify 的 App URL 指到 `https://your-app.fly.dev`，再 `shopify app deploy`。

### Render

建立 Web Service，環境選 Docker，使用這個 `Dockerfile`。加上一個 Disk，掛載路徑 `/data`，`DATABASE_URL=file:/data/prod.sqlite`。若改用 Render 的 Postgres，先依上面的方式把 Prisma provider 改成 `postgresql`。環境變數同上。部署完成後同樣執行 `shopify app deploy`，讓 Shopify 知道這個網址。

## 購物車區塊與結帳區塊

購物車區塊「ezPay 電子發票載具欄位」要加在**已發佈主題**上：

1. 線上商店 → 佈景主題 → 目前的主題 → 自訂。
2. 上方範本選「購物車」。
3. 小計區段 → 新增區塊 → Apps → ezPay 電子發票載具欄位，放在結帳按鈕後面。
4. 儲存。

`shopify app dev` 會把區塊注入一個未發佈的開發主題。用那個主題的預覽網址看得到，不代表正式的 `/cart` 看得到。區塊只出現在購物車範本，購物車抽屜若不是購物車範本，主題編輯器不會列出它。開發中的擴充要在正式主題生效，需要 `shopify app deploy`。

結帳區塊「ezPay 結帳發票載具欄位」是另一個編輯器：設定 → 結帳 → 自訂。商店需要 Shopify Plus 或已開放結帳擴充。在區塊設定裡把 App 後端網址填成你的公開網址，手機條碼和愛心碼才會打到 App Proxy。

## 怎麼把 App 給別的店

- **自訂安裝連結**：在 Dev Dashboard 產生安裝連結，裝到你指定的店。不經過 App Store 審核。自架時用這個。
- **公開上架**：要送審，受保護顧客資料也要另案說明。這個儲存庫沒有幫你準備上架用的共用服務。

## ezPay 實測時學到的事

- 沒有超商列印合約時，不要送 `KioskPrintFlag=1`。ezPay 會回 `INV90005`，平台原文是「期間內無Kiosk可用合約」。對照表上的通用說明是「未簽定合約或合約已到期」；程式會把平台原文接在後面。預設不送這個旗標。會員載具（CarrierType=2）不需要它。
- CarrierType=2 用訂單 email 當載具，所以訂單必須有 email。沒有 email 時改開紙本（`PrintFlag=Y`）。
- 買家沒選載具時，預設是 ezPay 會員載具（有 email）或紙本（沒有 email）。可在設定改成一律紙本。
- 公司戶（B2B）必須有正確統一編號和公司抬頭，`PrintFlag=Y`，不能有載具或愛心碼。品項金額是未稅，加總等於銷售額；稅額另計。例如含稅 251、稅率 5% 時，未稅 239、稅額 12。測試站接受另一種稅額四捨五入，只要銷售額加稅額等於總額。開立仍用原本的拆法；要不要換成另一種是會計決定。
- 手機條碼 `/ABC+123` 用目前的編碼送出後，查詢回來仍是 `/ABC+123`。
- 個人捐贈要帶 ezPay 上存在的愛心碼（測試環境曾用 `168001`）。捐贈不使用載具。
- 取消訂單會作廢「已開立」的發票。退款會開折讓，不會作廢。若取消和全額退款幾乎同時發生，而退款 webhook 先被處理，會先開出全額折讓；作廢只處理已開立、部分折讓、待觸發和預約，不會再去作廢那張已全額折讓的發票。
- 通知信補發要另外向 ezPay 申請開通通知 API。

## ezPay 沒有明確回成功時，怎麼避免開成兩張

一張 Shopify 訂單對應一個固定的商店訂單編號（例如 `SH` 加上訂單數字編號）。連線逾時、網路中斷、ezPay 回 5xx、回應不是 JSON、簽章對不上，或平台回 `KEY10014`（逾時）、`NOR10001`（網路異常）、`INV10021`（異常終止）時，**不會**把編號改成 `SH…_2`、`SH…_3` 再送一次。那些後綴是舊版重試留下的；已經寫進資料庫的不會被改掉，之後重試仍用原來的編號。

處理順序：

1. 把這筆標成「待向 ezPay 確認」。
2. 立刻用**同一個**商店訂單編號加上當時的金額，呼叫查詢發票。
3. 查到了：記下 ezPay 自己的發票號碼與交易序號，狀態改成已開立或已作廢，停止。
4. 平台明確回查無資料（`INV20006`）：用**同一個**編號再送一次開立。
5. 查詢也失敗：這次什麼都不重送，紀錄維持待確認。
6. 若 ezPay 回商店訂單編號重複（`LIB10003`），同樣先查詢。查到就採用那張發票；查不到也不換新編號。

背景檢查跟網站是同一個 Node 行程。`npm start`、Docker、Fly.io、Render 會每 5 分鐘看一次還沒確認的紀錄（含開立中斷、以及舊資料裡「失敗但沒有回應內容」的那些）。同一筆商店訂單編號，距離上次寫入未滿 5 分鐘時，這次不會再向 ezPay 查詢或重送。間隔可用 `INVOICE_CONFIRM_INTERVAL_MS` 調長（5 分鐘到 1 小時；比 5 分鐘短的值會被忽略）。多開幾個行程也只會有一個取得該訂單的鎖。若主機不會一直開著，可另外設定 `CRON_SECRET`，用排程對 `GET` 或 `POST /internal/confirm-pending-invoices` 帶 `Authorization: Bearer <CRON_SECRET>`。沒設密鑰時這個網址回 404。外部排程即使打得比較勤，同一筆仍要滿 5 分鐘才會再查。

待確認超過 1 小時，嵌入式後台首頁會出現提醒，列表上也有「待向 ezPay 確認」與「已超過 1 小時尚未確認」。這裡不寄信。

商家按鈕分兩種。「向 ezPay 確認後重試」用原編號，先查再決定要不要重送，給開立失敗或待確認用。「作廢後重開」只給**已經作廢或已取消**的發票，才會換新編號（`R2`、`R3`，不是 `_2`）。

ezPay 文件（EZP_INVI 1.2.2）寫完全相同的 PostData 重送會回原本的結果。這個程式每次都會換新的 TimeStamp，所以不能假設平台還是把它當成同一包資料。正確性靠「固定編號 + 先查詢」，不靠重送得到同一張發票。上線前請在 ezPay 測試區（`cinv.ezpay.com.tw`）用同一商店訂單編號、不同 TimeStamp 各送一次，確認第二次是回原發票還是 `LIB10003`。

向 ezPay 的 HTTP 請求預設 20 秒逾時（`EZPAY_REQUEST_TIMEOUT_MS`）。逾時之後走上面的查詢，而不是一直掛著。

## 疑難排解

- **開發時改了 tunnel，webhook 沒有進來。** `shopify app dev` 的快速 tunnel 沒有固定網址。舊網址會回 530，Shopify 仍把 webhook 送到舊位址，直到 CLI 用新網址重建 dev session。重新執行 `shopify app dev`，確認畫面上的 App URL 就是現在打得通的那個。這些訂閱掛在 dev session，不會出現在商店 Admin API 的 `webhookSubscriptions` 清單。
- **嵌入式設定頁按儲存得到 400。** React Router 會擋 Origin 和網址不同的表單。這個 App 允許 `admin.shopify.com`、`*.myshopify.com`、`*.trycloudflare.com`，以及 `SHOPIFY_APP_URL` 的 host。你的正式網域要寫進 `SHOPIFY_APP_URL`。
- **首頁仍說還沒設定金鑰，但 `.env` 有填。** 這是預設行為。到設定頁儲存金鑰，或只在單店時打開 `EZPAY_SINGLE_STORE_MODE=true`。
- **購物車區塊在主題編輯器有、正式 /cart 沒有。** 你加在 CLI 的開發主題上。請改到已發佈的主題，並在需要時 `shopify app deploy`。
- **結帳頁沒有欄位。** 主題區塊不會出現在結帳。請用結帳編輯器，並確認商店有結帳擴充。

## 開發指令

```bash
npm test
npm run typecheck
npm run build
```

測試裡的 HashKey／HashIV 是 ezPay 文件上的公開範例，不是任何一間真實商店的金鑰。

## English

Self-hosted Shopify app that issues Taiwan ezPay e-invoices. Each installed shop saves its own merchant id and keys in the embedded settings page. Those keys are encrypted at rest. Environment keys are not used unless `EZPAY_SINGLE_STORE_MODE=true`.

One Shopify order keeps one ezPay merchant order number. If ezPay’s reply is missing or untrustworthy, the app marks the invoice “pending confirmation”, looks it up with that same number, and only sends the issue call again when ezPay says the invoice is not there (`INV20006`). A new number is reserved for a merchant clicking reissue after a confirmed void or cancel. The check runs in the same Node process as the website every five minutes, and the same merchant order number is not queried or issued again by that job until five minutes after it was last updated. It can also be triggered with `CRON_SECRET`. The Traditional Chinese section 「ezPay 沒有明確回成功時，怎麼避免開成兩張」 is the full description. Whether ezPay treats a repeated post with a new timestamp as the original post still has to be checked on the ezPay test site; the app does not depend on that.

You create your own Shopify app (`shopify app config link`), host this process, and use the ezPay test host `cinv.ezpay.com.tw` until you choose production in settings. See the Traditional Chinese sections for protected customer data, scopes, the cart block versus the checkout extension, Docker / Fly.io / Render, and the invoice rules learned in testing. Do not commit secrets. Report vulnerabilities privately (`SECURITY.md`). Agent instructions are in [AGENTS.md](AGENTS.md).

### Install with an AI coding agent

An agent such as Cursor, Claude Code, Codex, or Grok Build can install dependencies, run `shopify app dev`, deploy Docker / Fly.io / Render, and explain errors. It cannot create your Shopify Partner account, approve the CLI device login, turn on protected customer data, sign an ezPay contract, or pay for hosting.

You must copy MerchantID, HashKey, and HashIV from the ezPay console into the app’s settings page yourself. Do not paste HashKey, HashIV, the Shopify API secret, access tokens, `CREDENTIALS_ENCRYPTION_KEY`, or a storefront password into the chat. Keep secrets in `.env` or the host’s secret manager. Start on `https://cinv.ezpay.com.tw`. Read the agent’s diff before you accept it, and do not commit a `shopify.app.toml` that contains your real client id.

Copy-paste prompts, in Traditional Chinese, are in the section 「用 AI 助手安裝與設定」 above. They cover local dev, Fly.io / Render / Docker, SQLite to Postgres, and the common failures: `INV90005` when a kiosk flag is sent without a contract, a bad CheckCode, and webhooks that stop after the dev tunnel URL changes.

MIT License. Copyright 2026 jengwen7-chang.
