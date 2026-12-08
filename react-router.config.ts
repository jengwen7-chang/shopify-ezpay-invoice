import type { Config } from "@react-router/dev/config";
import { getAllowedActionOrigins } from "./app/allowed-action-origins";

export default {
  ssr: true,
  // Shopify admin submits embedded-app actions cross-origin. Without this,
  // React Router rejects the POST with 400 before the route action runs.
  allowedActionOrigins: getAllowedActionOrigins(),
} satisfies Config;
