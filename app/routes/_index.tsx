import type { LoaderFunctionArgs } from "react-router";
import { Form, redirect, useLoaderData } from "react-router";
import { login } from "~/shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  if (url.searchParams.get("shop")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }
  return { showForm: Boolean(login) };
};

export default function Index() {
  const { showForm } = useLoaderData<typeof loader>();

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 480, margin: "4rem auto", padding: "1.5rem" }}>
      <h1 style={{ fontSize: "1.5rem", marginBottom: "0.5rem" }}>
        ezPay 電子發票 — Shopify 串接應用
      </h1>
      <p style={{ color: "#555", marginBottom: "1.5rem" }}>
        支援一般方案購物車載具與 Shopify Plus 結帳擴充，自動開立、作廢、折讓電子發票。
      </p>
      {showForm && (
        <Form method="post" action="/auth/login" style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
          <label htmlFor="shop" style={{ fontWeight: 600 }}>
            商店網域 (Shop Domain)
          </label>
          <input
            id="shop"
            name="shop"
            type="text"
            placeholder="example.myshopify.com"
            style={{ padding: "0.5rem 0.75rem", border: "1px solid #ccc", borderRadius: 6 }}
          />
          <button
            type="submit"
            style={{
              padding: "0.6rem 1rem",
              background: "#008060",
              color: "#fff",
              border: "none",
              borderRadius: 6,
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            登入 / 安裝 App
          </button>
        </Form>
      )}
    </div>
  );
}
