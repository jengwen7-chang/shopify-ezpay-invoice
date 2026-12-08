# Security

Report a vulnerability privately to the repository owner. Do not open a public issue for a security bug.

Never paste these into an issue, pull request, log, or commit:

- ezPay HashKey or HashIV (merchant or member)
- Shopify API secret, access tokens, or session tokens
- `CREDENTIALS_ENCRYPTION_KEY`
- a storefront password

A Shopify client id (the public API key) and an ezPay MerchantID are identifiers, not keys. Still prefer not to publish a live MerchantID.

If you believe credentials were committed, rotate them in the Shopify Dev Dashboard and the ezPay console, and generate a new `CREDENTIALS_ENCRYPTION_KEY`. Saved HashKey and HashIV cannot be decrypted with a different encryption key.
