import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";
import {
  Badge,
  Banner,
  BlockStack,
  Button,
  Card,
  FormLayout,
  IndexTable,
  InlineStack,
  Modal,
  Page,
  Text,
  TextField,
} from "@shopify/polaris";
import prisma from "~/db.server";
import {
  resendAllowanceNotification,
  touchAllowanceRecord,
  voidAllowanceRecord,
} from "~/services/invoice-workflow.server";
import { authenticate } from "~/shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const allowances = await prisma.allowanceRecord.findMany({
    where: { shop: session.shop },
    include: { invoiceRecord: true },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  return {
    allowances: allowances.map((a) => ({
      ...a,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
      invoiceNumber: a.invoiceRecord.invoiceNumber ?? "-",
      shopifyOrderName: a.invoiceRecord.shopifyOrderName,
      buyerEmail: a.invoiceRecord.buyerEmail,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  try {
    if (intent === "confirm_allowance" || intent === "cancel_allowance") {
      const id = String(formData.get("allowanceRecordId") ?? "");
      const rec = await touchAllowanceRecord({
        shop: session.shop,
        admin,
        allowanceRecordId: id,
        action: intent === "confirm_allowance" ? "C" : "D",
      });
      return rec.lastErrorCode
        ? { ok: false, message: `操作失敗 (${rec.lastErrorCode}): ${rec.lastErrorMessage}` }
        : { ok: true, message: `折讓單 ${rec.allowanceNo} 已更新為 ${rec.status}` };
    }

    if (intent === "void_allowance") {
      const id = String(formData.get("allowanceRecordId") ?? "");
      const reason = String(formData.get("reason") ?? "折讓作廢").trim();
      const rec = await voidAllowanceRecord({
        shop: session.shop,
        admin,
        allowanceRecordId: id,
        reason,
      });
      return rec.status === "VOIDED"
        ? { ok: true, message: `折讓單 ${rec.allowanceNo} 已作廢` }
        : { ok: false, message: `作廢折讓失敗 (${rec.lastErrorCode}): ${rec.lastErrorMessage}` };
    }

    if (intent === "resend_allowance_notify") {
      const id = String(formData.get("allowanceRecordId") ?? "");
      const email = String(formData.get("email") ?? "").trim();
      const res = await resendAllowanceNotification({
        shop: session.shop,
        allowanceRecordId: id,
        email,
      });
      return res.status === "SUCCESS"
        ? { ok: true, message: `已送出折讓通知補發至 ${email}` }
        : { ok: false, message: `通知補發失敗 (${res.status}): ${res.errorDescription ?? res.message}` };
    }

    return { ok: false, message: "未知操作" };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

function allowanceBadge(status: string) {
  switch (status) {
    case "CONFIRMED":
      return <Badge tone="success">已確認</Badge>;
    case "WAITING_CONFIRM":
      return <Badge tone="attention">待確認</Badge>;
    case "CANCELLED":
      return <Badge>已取消</Badge>;
    case "VOIDED":
      return <Badge tone="critical">已作廢</Badge>;
    case "FAILED":
      return <Badge tone="critical">失敗</Badge>;
    default:
      return <Badge>{status}</Badge>;
  }
}

export default function AllowancesPage() {
  const { allowances } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();

  const [voidTarget, setVoidTarget] = useState<{
    id: string;
    allowanceNo: string;
  } | null>(null);
  const [voidReason, setVoidReason] = useState("折讓作廢");

  const [notifyTarget, setNotifyTarget] = useState<{
    id: string;
    allowanceNo: string;
    email: string;
  } | null>(null);
  const [notifyEmail, setNotifyEmail] = useState("");

  return (
    <Page title="折讓單管理" subtitle="管理折讓開立、觸發確認、作廢與補發折讓通知信">
      <BlockStack gap="400">
        {actionData && (
          <Banner
            tone={actionData.ok ? "success" : "critical"}
            title={actionData.ok ? "操作完成" : "操作失敗"}
          >
            <p>{actionData.message}</p>
          </Banner>
        )}

        <Card padding="0">
          <IndexTable
            resourceName={{ singular: "折讓單", plural: "折讓單" }}
            itemCount={allowances.length}
            selectable={false}
            headings={[
              { title: "折讓單號" },
              { title: "對應訂單 / 原發票" },
              { title: "折讓金額" },
              { title: "狀態" },
              { title: "操作" },
            ]}
          >
            {allowances.map((item, idx) => (
              <IndexTable.Row id={item.id} key={item.id} position={idx}>
                <IndexTable.Cell>
                  <Text as="span" fontWeight="semibold">
                    {item.allowanceNo || "-"}
                  </Text>
                </IndexTable.Cell>
                <IndexTable.Cell>
                  <BlockStack gap="050">
                    <Text as="span">{item.shopifyOrderName}</Text>
                    <Text as="span" variant="bodySm" tone="subdued">
                      發票：{item.invoiceNumber}
                    </Text>
                  </BlockStack>
                </IndexTable.Cell>
                <IndexTable.Cell>
                  <Text as="span">${item.allowanceAmt}</Text>
                </IndexTable.Cell>
                <IndexTable.Cell>
                  <BlockStack gap="050">
                    {allowanceBadge(item.status)}
                    {item.lastErrorMessage && (
                      <Text as="span" variant="bodySm" tone="critical">
                        {item.lastErrorCode}: {item.lastErrorMessage}
                      </Text>
                    )}
                  </BlockStack>
                </IndexTable.Cell>
                <IndexTable.Cell>
                  <InlineStack gap="200">
                    {item.status === "WAITING_CONFIRM" && (
                      <>
                        <Form method="post">
                          <input
                            type="hidden"
                            name="intent"
                            value="confirm_allowance"
                          />
                          <input
                            type="hidden"
                            name="allowanceRecordId"
                            value={item.id}
                          />
                          <Button submit size="slim" variant="primary">
                            確認折讓
                          </Button>
                        </Form>
                        <Form method="post">
                          <input
                            type="hidden"
                            name="intent"
                            value="cancel_allowance"
                          />
                          <input
                            type="hidden"
                            name="allowanceRecordId"
                            value={item.id}
                          />
                          <Button submit size="slim">
                            取消折讓
                          </Button>
                        </Form>
                      </>
                    )}

                    {item.status === "CONFIRMED" && item.allowanceNo && (
                      <>
                        <Button
                          size="slim"
                          tone="critical"
                          onClick={() => {
                            setVoidReason("折讓作廢");
                            setVoidTarget({
                              id: item.id,
                              allowanceNo: item.allowanceNo!,
                            });
                          }}
                        >
                          作廢折讓
                        </Button>
                        <Button
                          size="slim"
                          onClick={() => {
                            setNotifyEmail(item.buyerEmail);
                            setNotifyTarget({
                              id: item.id,
                              allowanceNo: item.allowanceNo!,
                              email: item.buyerEmail,
                            });
                          }}
                        >
                          補發通知
                        </Button>
                      </>
                    )}
                  </InlineStack>
                </IndexTable.Cell>
              </IndexTable.Row>
            ))}
          </IndexTable>
        </Card>

        <Modal
          open={Boolean(voidTarget)}
          onClose={() => setVoidTarget(null)}
          title={`作廢折讓單 ${voidTarget?.allowanceNo ?? ""}`}
        >
          <Modal.Section>
            <Form method="post" onSubmit={() => setVoidTarget(null)}>
              <input type="hidden" name="intent" value="void_allowance" />
              <input
                type="hidden"
                name="allowanceRecordId"
                value={voidTarget?.id ?? ""}
              />
              <FormLayout>
                <TextField
                  label="作廢原因（限中文 6 字或英文 20 字內）"
                  name="reason"
                  value={voidReason}
                  onChange={setVoidReason}
                  autoComplete="off"
                />
                <InlineStack align="end" gap="200">
                  <Button onClick={() => setVoidTarget(null)}>取消</Button>
                  <Button submit variant="primary" tone="critical">
                    確認作廢
                  </Button>
                </InlineStack>
              </FormLayout>
            </Form>
          </Modal.Section>
        </Modal>

        <Modal
          open={Boolean(notifyTarget)}
          onClose={() => setNotifyTarget(null)}
          title={`補發折讓通知 — ${notifyTarget?.allowanceNo ?? ""}`}
        >
          <Modal.Section>
            <Form method="post" onSubmit={() => setNotifyTarget(null)}>
              <input
                type="hidden"
                name="intent"
                value="resend_allowance_notify"
              />
              <input
                type="hidden"
                name="allowanceRecordId"
                value={notifyTarget?.id ?? ""}
              />
              <FormLayout>
                <TextField
                  label="收件人 Email"
                  name="email"
                  type="email"
                  value={notifyEmail}
                  onChange={setNotifyEmail}
                  autoComplete="email"
                />
                <InlineStack align="end" gap="200">
                  <Button onClick={() => setNotifyTarget(null)}>取消</Button>
                  <Button submit variant="primary">
                    送出通知
                  </Button>
                </InlineStack>
              </FormLayout>
            </Form>
          </Modal.Section>
        </Modal>
      </BlockStack>
    </Page>
  );
}
