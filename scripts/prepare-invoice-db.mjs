/**
 * Repair an existing SQLite database before `prisma db push` adds unique indexes.
 * Fresh databases (no InvoiceRecord table yet) are left for db push.
 * Postgres installs should apply prisma/migrations SQL after switching the provider.
 * Never prints merchant keys or invoice payloads.
 */
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const schemaDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../prisma",
);

function sqlitePath(databaseUrl) {
  if (!databaseUrl || !databaseUrl.startsWith("file:")) {
    return null;
  }
  let spec = databaseUrl.slice("file:".length).split("?")[0];
  if (spec.startsWith("//")) {
    spec = spec.slice(1);
  }
  if (!path.isAbsolute(spec)) {
    spec = path.resolve(schemaDir, spec);
  }
  return spec;
}

const file = sqlitePath(process.env.DATABASE_URL ?? "");
if (!file) {
  console.log(
    "prepare-invoice-db: DATABASE_URL is not a sqlite file, skipping local repair",
  );
  process.exit(0);
}

let db;
try {
  db = new DatabaseSync(file);
} catch {
  console.log("prepare-invoice-db: database file is not ready, skipping");
  process.exit(0);
}

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'InvoiceRecord'")
  .all();
if (tables.length === 0) {
  db.close();
  console.log("prepare-invoice-db: no invoice table yet");
  process.exit(0);
}

db.exec(`
  UPDATE "InvoiceRecord" SET "invoiceNumber" = NULL WHERE "invoiceNumber" = '';
  UPDATE "InvoiceRecord" SET "invoiceTransNo" = NULL WHERE "invoiceTransNo" = '';
`);

function keepNewest(column) {
  const dupes = db
    .prepare(
      `SELECT "${column}" AS value FROM "InvoiceRecord"
       WHERE "${column}" IS NOT NULL
       GROUP BY "${column}" HAVING COUNT(*) > 1`,
    )
    .all();
  let cleared = 0;
  for (const row of dupes) {
    const holders = db
      .prepare(
        `SELECT "id" FROM "InvoiceRecord" WHERE "${column}" = ? ORDER BY "updatedAt" DESC, "createdAt" DESC`,
      )
      .all(row.value);
    for (const extra of holders.slice(1)) {
      db.prepare(
        `UPDATE "InvoiceRecord"
         SET "${column}" = NULL,
             "lastErrorCode" = COALESCE("lastErrorCode", ?),
             "lastErrorMessage" = COALESCE("lastErrorMessage", ?)
         WHERE "id" = ?`,
      ).run(
        "LEGACY_DUPLICATE_NUMBER",
        "同一編號在舊資料裡出現一次以上。較新的一筆保留編號，這一筆請到 ezPay 後台核對。",
        extra.id,
      );
      cleared += 1;
    }
  }
  return cleared;
}

const clearedNumbers = keepNewest("invoiceNumber");
const clearedTrans = keepNewest("invoiceTransNo");
db.close();
console.log(
  `prepare-invoice-db: cleared ${clearedNumbers} duplicate invoice numbers and ${clearedTrans} duplicate transaction numbers`,
);
