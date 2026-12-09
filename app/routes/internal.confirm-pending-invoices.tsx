import { timingSafeEqual } from "node:crypto";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { confirmPendingInvoices } from "~/services/invoice-issue.server";
import { runDueReconcile } from "~/services/reconcile.server";
import { retryDueInvoiceVoids } from "~/services/invoice-workflow.server";

/**
 * Optional external trigger for the same check the in-process timer runs.
 * Disabled (404) until CRON_SECRET is set. Send `Authorization: Bearer <secret>`.
 */
async function run(request: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return new Response("Not found", { status: 404 });
  }
  const header = request.headers.get("authorization") ?? "";
  if (!bearerMatches(header, secret)) {
    return new Response("Unauthorized", { status: 401 });
  }
  const summary = await confirmPendingInvoices();
  const voidRetries = await retryDueInvoiceVoids();
  await runDueReconcile();
  return Response.json({ ...summary, voidRetries });
}

function bearerMatches(header: string, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header);
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

export const loader = ({ request }: LoaderFunctionArgs) => run(request);

export const action = ({ request }: ActionFunctionArgs) => run(request);
