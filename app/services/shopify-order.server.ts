import type { AllowanceRecord, InvoiceRecord } from "@prisma/client";
import {
  extractNumericShopifyId,
  lineItemQuantity,
  type NormalizedShopifyOrder,
} from "./order-mapper";

export interface AdminGraphqlClient {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
}

const GET_ORDER_QUERY = `#graphql
  query EzPayGetOrder($id: ID!, $cursor: String) {
    order(id: $id) {
      id
      name
      email
      createdAt
      cancelledAt
      currencyCode
      displayFinancialStatus
      displayFulfillmentStatus
      taxesIncluded
      currentTotalPriceSet { shopMoney { amount } }
      totalShippingPriceSet { shopMoney { amount } }
      totalDiscountsSet { shopMoney { amount } }
      totalTipReceivedSet { shopMoney { amount } }
      customer { firstName lastName email }
      billingAddress {
        name
        firstName
        lastName
        zip
        province
        city
        address1
        address2
      }
      customAttributes { key value }
      lineItems(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          title
          variantTitle
          currentQuantity
          quantity
          originalUnitPriceSet { shopMoney { amount } }
          totalDiscountSet { shopMoney { amount } }
          customAttributes { key value }
          product { isGiftCard tags }
        }
      }
    }
  }
`;

const DEFINE_METAFIELD = `#graphql
  mutation EzPayDefineMetafield($definition: MetafieldDefinitionInput!) {
    metafieldDefinitionCreate(definition: $definition) {
      createdDefinition { id }
      userErrors { message }
    }
  }
`;

const ORDER_UPDATE = `#graphql
  mutation EzPayOrderAttributes($input: OrderInput!) {
    orderUpdate(input: $input) {
      userErrors { field message }
    }
  }
`;

export const INVOICE_METAFIELD_DEFINITIONS = [
  { name: "ezPay 發票狀態", namespace: "ezpay_invoice", key: "status", type: "single_line_text_field" },
  { name: "ezPay 發票號碼", namespace: "ezpay_invoice", key: "invoice_number", type: "single_line_text_field" },
  { name: "ezPay 隨機碼", namespace: "ezpay_invoice", key: "random_num", type: "single_line_text_field" },
  { name: "ezPay 發票明細", namespace: "ezpay_invoice", key: "details", type: "json" },
] as const;

let metafieldDefinitionsReady = false;

const METAFIELDS_SET_MUTATION = `#graphql
  mutation EzPaySetOrderMetafields($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
        namespace
        key
        value
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const TAGS_ADD_MUTATION = `#graphql
  mutation EzPayTagsAdd($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) {
      userErrors {
        field
        message
      }
    }
  }
`;

const TAGS_REMOVE_MUTATION = `#graphql
  mutation EzPayTagsRemove($id: ID!, $tags: [String!]!) {
    tagsRemove(id: $id, tags: $tags) {
      userErrors {
        field
        message
      }
    }
  }
`;

export function toOrderGid(orderIdOrGid: string): string {
  const numeric = extractNumericShopifyId(orderIdOrGid);
  return `gid://shopify/Order/${numeric}`;
}

function itemTaxTypeFromLine(node: Record<string, any>): "1" | "2" | "3" | undefined {
  const attrs = Array.isArray(node.customAttributes) ? node.customAttributes : [];
  const raw = String(
    attrs.find((attr: { key?: string }) => attr.key === "ezpay_item_tax_type")?.value ?? "",
  ).trim();
  if (raw === "1" || raw === "2" || raw === "3") return raw;
  const tags = Array.isArray(node.product?.tags)
    ? (node.product.tags as string[]).map((tag) => tag.toLowerCase())
    : [];
  if (tags.includes("ezpay-tax-zero")) return "2";
  if (tags.includes("ezpay-tax-exempt") || tags.includes("ezpay-tax-free")) return "3";
  return undefined;
}

export async function fetchShopifyOrderById(
  admin: AdminGraphqlClient,
  orderIdOrGid: string,
): Promise<NormalizedShopifyOrder | null> {
  const gid = toOrderGid(orderIdOrGid);
  let cursor: string | null = null;
  let order: Record<string, any> | null = null;
  const lineNodes: Array<Record<string, any>> = [];
  do {
    const res = await admin.graphql(GET_ORDER_QUERY, {
      variables: { id: gid, cursor },
    });
    const json = (await res.json()) as {
      data?: { order?: Record<string, any> | null };
      errors?: Array<{ message: string }>;
    };
    if (json.errors?.length) {
      throw new Error(
        `Shopify GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`,
      );
    }
    order = json.data?.order ?? null;
    if (!order) return null;
    const page = order.lineItems ?? {};
    if (Array.isArray(page.nodes)) lineNodes.push(...page.nodes);
    cursor = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor ?? null : null;
  } while (cursor);
  if (!order) return null;

  const billing = order.billingAddress ?? {};
  const customer = order.customer ?? {};
  const customerName =
    [billing.lastName ?? customer.lastName, billing.firstName ?? customer.firstName]
      .filter(Boolean)
      .join(" ")
      .trim() ||
    billing.name ||
    "消費者";

  const billingAddress = [
    billing.zip,
    billing.province,
    billing.city,
    billing.address1,
    billing.address2,
  ]
    .filter(Boolean)
    .join("");

  return {
    shopifyOrderId: extractNumericShopifyId(order.id),
    orderName: String(order.name ?? `#${extractNumericShopifyId(order.id)}`),
    email: String(order.email ?? customer.email ?? "").trim(),
    customerName,
    billingAddress,
    totalPrice: Math.round(Number(order.currentTotalPriceSet?.shopMoney?.amount ?? 0)),
    totalShippingPrice: Math.round(
      Number(order.totalShippingPriceSet?.shopMoney?.amount ?? 0),
    ),
    totalDiscounts: Math.round(
      Number(order.totalDiscountsSet?.shopMoney?.amount ?? 0),
    ),
    totalTip: Math.round(Number(order.totalTipReceivedSet?.shopMoney?.amount ?? 0)),
    currency: String(order.currencyCode ?? "TWD"),
    cancelledAt: typeof order.cancelledAt === "string" ? order.cancelledAt : null,
    financialStatus: String(order.displayFinancialStatus ?? "").toLowerCase() || null,
    fulfillmentStatus: String(order.displayFulfillmentStatus ?? "").toLowerCase() || null,
    taxesIncluded: order.taxesIncluded !== false,
    lineItems: lineNodes.flatMap((node) => {
      const quantity = lineItemQuantity(node.currentQuantity, node.quantity);
      if (quantity < 1) {
        return [];
      }
      return [
        {
          title: String(node.title ?? "商品"),
          variantTitle: String(node.variantTitle ?? ""),
          quantity,
          unitPrice: Number(node.originalUnitPriceSet?.shopMoney?.amount ?? 0),
          totalDiscount: Number(node.totalDiscountSet?.shopMoney?.amount ?? 0),
          giftCard: node.product?.isGiftCard === true,
          itemTaxType: itemTaxTypeFromLine(node),
        },
      ];
    }),
    attributes: Array.isArray(order.customAttributes)
      ? order.customAttributes
      : [],
    createdAt: order.createdAt,
  };
}

export async function writeOrderInvoiceAttributes(
  admin: AdminGraphqlClient,
  orderIdOrGid: string,
  attrs: Record<string, string>,
  existing: Array<{ key?: string; name?: string; value?: string | null }> = [],
): Promise<void> {
  const map = new Map<string, string>();
  for (const attr of existing) {
    const key = (attr.key ?? attr.name ?? "").trim();
    if (key) map.set(key, attr.value ?? "");
  }
  for (const [key, value] of Object.entries(attrs)) map.set(key, value);
  await admin.graphql(ORDER_UPDATE, {
    variables: {
      input: {
        id: toOrderGid(orderIdOrGid),
        customAttributes: [...map].map(([key, value]) => ({ key, value })),
      },
    },
  });
}

export async function ensureInvoiceMetafieldDefinitions(
  admin: AdminGraphqlClient,
): Promise<void> {
  if (metafieldDefinitionsReady) return;
  for (const definition of INVOICE_METAFIELD_DEFINITIONS) {
    await admin.graphql(DEFINE_METAFIELD, {
      variables: {
        definition: {
          ...definition,
          ownerType: "ORDER",
          access: { storefront: "PUBLIC_READ" },
        },
      },
    });
  }
  metafieldDefinitionsReady = true;
}

const ALL_EZPAY_TAGS = [
  "ezpay-issued",
  "ezpay-waiting",
  "ezpay-scheduled",
  "ezpay-voided",
  "ezpay-cancelled",
  "ezpay-allowance",
  "ezpay-failed",
  "ezpay-confirming",
  "ezpay-manual",
  "ezpay-print-pending",
  "ezpay-test",
];

function tagForStatus(status: string): string {
  switch (status) {
    case "ISSUED":
      return "ezpay-issued";
    case "WAITING_TRIGGER":
      return "ezpay-waiting";
    case "SCHEDULED":
      return "ezpay-scheduled";
    case "VOIDED":
      return "ezpay-voided";
    case "CANCELLED":
      return "ezpay-cancelled";
    case "ALLOWANCE_PARTIAL":
    case "ALLOWANCE_FULL":
      return "ezpay-allowance";
    case "FAILED":
    case "CANCEL_PENDING_MANUAL":
      return "ezpay-failed";
    case "PENDING":
    case "PENDING_CONFIRMATION":
      return "ezpay-confirming";
    case "NEEDS_MANUAL":
      return "ezpay-manual";
    case "SKIPPED":
    case "QUEUED":
      return "ezpay-failed";
    default:
      return "ezpay-issued";
  }
}

/**
 * Write invoice status & details to Shopify Order Metafields (`namespace: "ezpay_invoice"`)
 * and keep order tags synchronized for easy filtering in Shopify Admin.
 */
export async function syncInvoiceToShopifyOrder(
  admin: AdminGraphqlClient | undefined,
  shopifyOrderId: string,
  invoice: InvoiceRecord,
  allowances: AllowanceRecord[] = [],
): Promise<void> {
  if (!admin) {
    return;
  }
  const ownerId = toOrderGid(shopifyOrderId);

  const summary = {
    status: invoice.status,
    invoiceNumber: invoice.invoiceNumber ?? "",
    randomNum: invoice.randomNum ?? "",
    invoiceTransNo: invoice.invoiceTransNo ?? "",
    merchantOrderNo: invoice.merchantOrderNo,
    category: invoice.category,
    buyerUbn: invoice.buyerUbn,
    carrierType: invoice.carrierType,
    carrierNum: invoice.carrierNum,
    loveCode: invoice.loveCode,
    totalAmt: invoice.totalAmt,
    remainAmt: invoice.remainAmt,
    issuedAt: invoice.issuedAt?.toISOString() ?? null,
    voidedAt: invoice.voidedAt?.toISOString() ?? null,
    allowances: allowances.map((a) => ({
      allowanceNo: a.allowanceNo,
      amount: a.allowanceAmt,
      status: a.status,
    })),
  };

  const metafields = [
    {
      ownerId,
      namespace: "ezpay_invoice",
      key: "status",
      type: "single_line_text_field",
      value: invoice.status,
    },
    {
      ownerId,
      namespace: "ezpay_invoice",
      key: "invoice_number",
      type: "single_line_text_field",
      value: invoice.invoiceNumber || "-",
    },
    {
      ownerId,
      namespace: "ezpay_invoice",
      key: "random_num",
      type: "single_line_text_field",
      value: invoice.randomNum || "-",
    },
    {
      ownerId,
      namespace: "ezpay_invoice",
      key: "details",
      type: "json",
      value: JSON.stringify(summary),
    },
  ];

  try {
    await ensureInvoiceMetafieldDefinitions(admin);
    await admin.graphql(METAFIELDS_SET_MUTATION, {
      variables: { metafields },
    });

    const targetTag = tagForStatus(invoice.status);
    const extraTags = [
      invoice.environment === "production" ? "" : "ezpay-test",
      invoice.printFlag === "Y" && !invoice.printedAt && invoice.invoiceNumber
        ? "ezpay-print-pending"
        : "",
    ].filter(Boolean);
    const keep = new Set([targetTag, ...extraTags]);
    const removeTags = ALL_EZPAY_TAGS.filter((tag) => !keep.has(tag));
    await admin.graphql(TAGS_REMOVE_MUTATION, {
      variables: { id: ownerId, tags: removeTags },
    });
    await admin.graphql(TAGS_ADD_MUTATION, {
      variables: { id: ownerId, tags: [...keep] },
    });
  } catch (err) {
    console.error("[ezpay] Failed to sync Shopify order metafields/tags:", err);
  }
}
