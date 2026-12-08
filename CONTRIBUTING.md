# Contributing

This is a self-hosted Shopify app. Issues and pull requests are welcome.

- Open a pull request against `main` with a short description of the behavior change.
- Run `npm test` before pushing. GitHub Actions also runs the tests and the TypeScript check.
- Do not add a new business rule for ezPay (which fields are required, when to void versus issue an allowance) unless an ezPay document or a failing test shows the current behavior is wrong. Say which document you used.
- Do not commit `.env`, `shopify.app.toml` after `shopify app config link` has written your client id, extension `uid` values, or `extensions/**/shopify.d.ts`.

Secrets do not belong in a pull request, a commit, a test fixture, or an issue. See `SECURITY.md`.
