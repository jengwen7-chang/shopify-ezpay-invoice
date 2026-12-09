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
  query EzPayGetOrder($id: ID!) {
    order(id: $id) {
      id
      name
      email
      createdAt
      currentTotalPriceSet {
        shopMoney {
          amount
        }
      }
      totalShippingPriceSet {
        shopMoney {
          amount
        }
      }
      totalDiscountsSet {
        shopMoney {
          amount
        }
      }
      customer {
        firstName
        lastName
        email
      }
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
      customAttributes {
        key
        value
      }
      lineItems(first: 100) {
        nodes {
          title
          currentQuantity
          quantity
          originalUnitPriceSet {
            shopMoney {
              amount
            }
          }
          totalDiscountSet {
            shopMoney {
              amount
            }
          }
        }
      }
    }
  }
`;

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

export async function fetchShopifyOrderById(
  admin: AdminGraphqlClient,
  orderIdOrGid: string,
): Promise<NormalizedShopifyOrder | null> {
  const gid = toOrderGid(orderIdOrGid);
  const res = await admin.graphql(GET_ORDER_QUERY, {
    variables: { id: gid },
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

  const order = json.data?.order;
  if (!order) {
    return null;
  }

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

  const lineNodes = Array.isArray(order.lineItems?.nodes)
    ? (order.lineItems.nodes as Array<Record<string, any>>)
    : [];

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
    lineItems: lineNodes.flatMap((node) => {
      const quantity = lineItemQuantity(node.currentQuantity, node.quantity);
      if (quantity < 1) {
        return [];
      }
      return [
        {
          title: String(node.title ?? "商品"),
          quantity,
          unitPrice: Number(node.originalUnitPriceSet?.shopMoney?.amount ?? 0),
          totalDiscount: Number(node.totalDiscountSet?.shopMoney?.amount ?? 0),
        },
      ];
    }),
    attributes: Array.isArray(order.customAttributes)
      ? order.customAttributes
      : [],
    createdAt: order.createdAt,
  };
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
    await admin.graphql(METAFIELDS_SET_MUTATION, {
      variables: { metafields },
    });

    const targetTag = tagForStatus(invoice.status);
    const removeTags = ALL_EZPAY_TAGS.filter((t) => t !== targetTag);
    await admin.graphql(TAGS_REMOVE_MUTATION, {
      variables: { id: ownerId, tags: removeTags },
    });
    await admin.graphql(TAGS_ADD_MUTATION, {
      variables: { id: ownerId, tags: [targetTag] },
    });
  } catch (err) {
    console.error("[ezpay] Failed to sync Shopify order metafields/tags:", err);
  }
}
