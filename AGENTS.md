# Agent instructions

This file is for coding agents (Cursor, Claude Code, Codex, Grok Build) working in this repository or helping a non-programmer install it. The human-facing guide is the Traditional Chinese section 「用 AI 助手安裝與設定」 in `README.md`.

## What this project is

A self-hosted Shopify app (React Router 7, Prisma, Polaris) that issues Taiwan ezPay e-invoices. It is not a shared production service. Each installed shop saves its own MerchantID, HashKey, and HashIV. Those secrets are encrypted with `CREDENTIALS_ENCRYPTION_KEY` and stored in the app database.

## Layout

- `app/routes` — embedded admin, webhooks (`orders/paid`, `orders/fulfilled`, `orders/cancelled`, `refunds/create`), app proxy.
- `app/services/ezpay` — AES, CheckCode, HTTP client. Test host is `https://cinv.ezpay.com.tw`. Production host `https://inv.ezpay.com.tw` is selected only by the shop setting or, in single-store mode, `EZPAY_ENVIRONMENT`.
- `app/services/settings.server.ts` and `app/services/settings-form.ts` — per-shop credentials. `selectCredentialSource` decides database vs env.
- `app/services/order-mapper.ts` — Shopify order to ezPay issue payload.
- `extensions/cart-invoice-fields` — theme app block for the cart template.
- `extensions/checkout-invoice-fields` — checkout UI extension, `api_version` `2026-01`.
- `shopify.app.toml` — placeholder `client_id`. Real ids stay local.
- `shopify.web.toml` — required so `shopify app dev` runs `npx react-router dev` instead of recursing into `npm run dev`.

## Commands

```bash
npm install
npm run setup          # prisma generate && prisma db push
npm test               # vitest
npm run typecheck      # react-router typegen && tsc
npm run build
shopify app dev        # local tunnel; needs Shopify CLI login
shopify app deploy     # push config and extensions; does not host the Node process
```

There is no ESLint script. CI runs `npm test` and `npm run typecheck`.

## Environment variables

See `.env.example`. Semantics that are easy to get wrong:

- Default is multi-tenant. `EZPAY_MERCHANT_ID`, `EZPAY_HASH_KEY`, and `EZPAY_HASH_IV` are ignored unless `EZPAY_SINGLE_STORE_MODE` is exactly `true`.
- When the flag is `true` and all three values are set, issuing uses them only if that shop has no complete encrypted record. The home banner uses the same `selectCredentialSource` decision.
- `hasHashKey` / `hasHashIv` mean “encrypted value is in the database”, not “env has a key”.
- `CREDENTIALS_ENCRYPTION_KEY` is 64 hex characters. Production refuses to start without it. Do not print it.
- `SCOPES` must include `read_orders,write_orders,write_app_proxy`.
- Changing `DATABASE_URL` to a Postgres URL does nothing until `prisma/schema.prisma` `provider` is `postgresql`.

## Never commit

- `.env` or any real HashKey, HashIV, Shopify API secret, access token, `CREDENTIALS_ENCRYPTION_KEY`, or storefront password.
- `shopify.app.toml` after `shopify app config link` has written a real client id or a personal dev-store URL. Restore from `shopify.app.toml.example` if a commit would include those.
- Extension `uid` values and generated `extensions/**/shopify.d.ts`.
- Live merchant ids. Tests use the public ezPay document sample merchant id only.

## ezPay rules already encoded

- Call the test host first (`cinv.ezpay.com.tw`). Do not point a shop at production unless the user explicitly chooses the production setting.
- Do not send `KioskPrintFlag=1` by default. Without a kiosk contract, ezPay returns `INV90005` and a message that no kiosk contract is available. The app also shows the generic contract text. Member carrier (`CarrierType=2`) does not need the kiosk flag and needs an order email; otherwise use paper (`PrintFlag=Y`).
- A missing or invalid CheckCode on a success response is a failure. Do not mark the invoice issued.
- Company invoices are B2B: valid tax id, company name, `PrintFlag=Y`, no carrier, no love code. Item amounts are tax-exclusive and sum to `Amt`; tax is separate.
- Cancel voids an issued invoice. A refund creates an allowance. If a full refund is processed before the cancel webhook, the invoice can become fully allowed and will not be voided afterwards.
- Do not invent new ezPay field requirements. If a document is ambiguous, leave the behavior and say so.
- One Shopify order keeps one ezPay `MerchantOrderNo` (`SH` + order id) for automatic retries. Do not append `_2` / `_3`. A new number (`R2`, `R3`, …) is only for a merchant-confirmed void or cancel reissue. Timeouts, HTTP 5xx, non-JSON, `CHECKCODE_MISMATCH`, `KEY10014`, `NOR10001`, `INV10021`, and `LIB10003` stay on that number and are resolved with `invoice_search` (`INV20006` means it was not issued). The in-process timer is `startInvoiceConfirmScheduler`.

## Guiding a non-programmer

Do the file and command work. Stop and ask the human, in plain language, when only they can:

1. Create the Shopify Partner / Dev Dashboard account and the development store.
2. Approve the Shopify CLI device-login page.
3. Enable protected customer data for the app (required for order webhooks).
4. Obtain MerchantID, HashKey, and HashIV from ezPay. Ask them to paste those into the app settings page or into `.env` / the host secret manager themselves. Never ask them to paste HashKey, HashIV, or the Shopify secret into the chat.
5. Pay for hosting.

When `shopify app dev` prints a new tunnel URL, tell them webhooks follow that URL only after the CLI updates the dev session. An old `trycloudflare.com` host returning 530 means the tunnel changed. Do not invent a fixed tunnel.

When a settings save returns HTTP 400 inside the embedded admin, check `allowedActionOrigins`: `admin.shopify.com`, `*.myshopify.com`, `*.trycloudflare.com`, and the host of `SHOPIFY_APP_URL` are allowed.

Cart block: it must be added on the published theme’s cart template. The CLI development theme preview is not the live `/cart`. Checkout UI extensions need Shopify Plus or checkout extensibility and are added in the checkout editor, not the theme editor.
