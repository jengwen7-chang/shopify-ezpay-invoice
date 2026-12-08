/**
 * Hosts allowed to submit React Router actions.
 * Embedded Shopify admin posts from admin.shopify.com (or a *.myshopify.com admin)
 * while the dev server often sees the request as localhost behind the tunnel.
 */
export function getAllowedActionOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const origins = [
    "admin.shopify.com",
    "*.myshopify.com",
    "*.trycloudflare.com",
    "localhost",
    "127.0.0.1",
  ];

  const raw = env.SHOPIFY_APP_URL || env.APP_URL;
  if (raw) {
    try {
      const host = new URL(raw).host;
      if (host && !origins.includes(host)) {
        origins.push(host);
      }
    } catch {
      // Ignore a malformed app URL; the fixed Shopify hosts still apply.
    }
  }

  return origins;
}
