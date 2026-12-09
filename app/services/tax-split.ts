/**
 * Invoice tax split.
 *
 * Strategy A (current, used for real payloads): untaxed = round(total / (1 + rate)),
 * tax = total − untaxed. Issued invoices keep strategy A.
 * The ezPay test site accepts either strategy when Amt + TaxAmt = TotalAmt.
 * Choosing A or B is an accounting decision, not a platform check.
 *
 * Strategy B: tax = round(preliminaryUntaxed × rate), untaxed = total − tax,
 * so Amt + TaxAmt still equals TotalAmt. On amounts whose total/1.05 lands on
 * x.5, B differs from A by 1 dollar.
 */
export type TaxSplitStrategy = "A" | "B";

export interface TaxSplit {
  amt: number;
  tax: number;
}

export function splitTax(
  total: number,
  ratePercent: number,
  strategy: TaxSplitStrategy = "A",
): TaxSplit {
  const totalAmt = Math.max(0, Math.round(total));
  if (!(ratePercent > 0) || totalAmt === 0) {
    return { amt: totalAmt, tax: 0 };
  }
  const preliminary = Math.round(totalAmt / (1 + ratePercent / 100));
  if (strategy === "B") {
    const tax = Math.round(preliminary * (ratePercent / 100));
    return { amt: totalAmt - tax, tax };
  }
  return { amt: preliminary, tax: totalAmt - preliminary };
}
