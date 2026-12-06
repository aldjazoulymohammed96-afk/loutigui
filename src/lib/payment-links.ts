import { getLibsqlClient, usesTurso } from "@/lib/libsql-runtime";

export type PaymentLinkStatus = "PENDING" | "PAID" | "FAILED";

export interface PaymentLinkRecord {
  /** Opaque token embedded in the return URL; never the SasPay link id. */
  token: string;
  linkId: string;
  organizationId: string;
  plan: "STARTER" | "PRO" | "AGENCE";
  amount: string;
  currency: string;
  status: PaymentLinkStatus;
  transactionId?: string;
  createdAt: number;
  expiresAt: number;
  paidAt?: number;
}

/**
 * A SasPay payment link is reusable and carries no organization on its own.
 * We therefore create one link per checkout attempt and keep the mapping
 * server-side: the return URL only exposes a random token, and the webhook
 * reconciles a successful transaction against the pending links.
 */
const memoryLinks = new Map<string, PaymentLinkRecord>();
let tableReady: Promise<void> | null = null;

async function ensureTable(): Promise<void> {
  if (!tableReady) {
    tableReady = (async () => {
      const client = await getLibsqlClient();
      await client.execute(`
        CREATE TABLE IF NOT EXISTS loutigui_payment_links (
          token TEXT PRIMARY KEY,
          link_id TEXT NOT NULL,
          organization_id TEXT NOT NULL,
          plan TEXT NOT NULL,
          amount TEXT NOT NULL,
          currency TEXT NOT NULL,
          status TEXT NOT NULL,
          transaction_id TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          paid_at INTEGER
        )
      `);
      await client.execute(`
        CREATE INDEX IF NOT EXISTS idx_loutigui_payment_links_pending
        ON loutigui_payment_links (status, created_at)
      `);
    })().catch((error) => {
      tableReady = null;
      throw error;
    });
  }
  return tableReady;
}

function guard(): void {
  if (process.env.NODE_ENV === "production" && !usesTurso()) {
    throw new Error(
      "TURSO_DATABASE_URL est obligatoire en production pour le suivi des liens de paiement."
    );
  }
}

function toRecord(row: Record<string, unknown>): PaymentLinkRecord {
  return {
    token: String(row.token),
    linkId: String(row.link_id),
    organizationId: String(row.organization_id),
    plan: String(row.plan) as PaymentLinkRecord["plan"],
    amount: String(row.amount),
    currency: String(row.currency),
    status: String(row.status) as PaymentLinkStatus,
    transactionId: row.transaction_id ? String(row.transaction_id) : undefined,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    paidAt: row.paid_at ? Number(row.paid_at) : undefined,
  };
}

export async function savePaymentLink(
  record: Omit<PaymentLinkRecord, "status" | "createdAt" | "paidAt">
): Promise<PaymentLinkRecord> {
  guard();
  const full: PaymentLinkRecord = {
    ...record,
    status: "PENDING",
    createdAt: Date.now(),
  };

  if (!usesTurso()) {
    memoryLinks.set(full.token, full);
    return full;
  }

  await ensureTable();
  const client = await getLibsqlClient();
  await client.execute({
    sql: `INSERT OR REPLACE INTO loutigui_payment_links
          (token, link_id, organization_id, plan, amount, currency, status,
           transaction_id, created_at, expires_at, paid_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      full.token,
      full.linkId,
      full.organizationId,
      full.plan,
      full.amount,
      full.currency,
      full.status,
      full.transactionId ?? null,
      full.createdAt,
      full.expiresAt,
      null,
    ],
  });
  return full;
}

export async function getPaymentLinkByToken(token: string): Promise<PaymentLinkRecord | undefined> {
  guard();
  if (!usesTurso()) return memoryLinks.get(token);

  await ensureTable();
  const client = await getLibsqlClient();
  const result = await client.execute({
    sql: `SELECT token, link_id, organization_id, plan, amount, currency, status,
                 transaction_id, created_at, expires_at, paid_at
          FROM loutigui_payment_links WHERE token = ?`,
    args: [token],
  });
  const row = result.rows[0];
  return row ? toRecord(row as Record<string, unknown>) : undefined;
}

/** Only the first successful claim may flip the record to PAID. */
export async function markPaymentLinkPaid(token: string, transactionId: string): Promise<void> {
  guard();
  if (!usesTurso()) {
    const record = memoryLinks.get(token);
    if (record && record.status !== "PAID") {
      memoryLinks.set(token, {
        ...record,
        status: "PAID",
        transactionId,
        paidAt: Date.now(),
      });
    }
    return;
  }

  await ensureTable();
  const client = await getLibsqlClient();
  await client.execute({
    sql: `UPDATE loutigui_payment_links
          SET status = 'PAID', transaction_id = ?, paid_at = ?
          WHERE token = ? AND status <> 'PAID'`,
    args: [transactionId, Date.now(), token],
  });
}

/**
 * Recent pending links, newest first. Used by the webhook to find which
 * organization a link transaction belongs to, and by the manual retry.
 */
export async function listPendingPaymentLinks(options?: {
  organizationId?: string;
  maxAgeMs?: number;
  limit?: number;
}): Promise<PaymentLinkRecord[]> {
  guard();
  const maxAgeMs = options?.maxAgeMs ?? 24 * 60 * 60 * 1000;
  const limit = Math.min(options?.limit ?? 20, 50);
  const since = Date.now() - maxAgeMs;

  if (!usesTurso()) {
    return [...memoryLinks.values()]
      .filter(
        (record) =>
          record.status === "PENDING" &&
          record.createdAt >= since &&
          (!options?.organizationId || record.organizationId === options.organizationId)
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  await ensureTable();
  const client = await getLibsqlClient();
  const result = await client.execute({
    sql: `SELECT token, link_id, organization_id, plan, amount, currency, status,
                 transaction_id, created_at, expires_at, paid_at
          FROM loutigui_payment_links
          WHERE status = 'PENDING' AND created_at >= ?
            ${options?.organizationId ? "AND organization_id = ?" : ""}
          ORDER BY created_at DESC LIMIT ?`,
    args: options?.organizationId
      ? [since, options.organizationId, limit]
      : [since, limit],
  });
  return result.rows.map((row) => toRecord(row as Record<string, unknown>));
}
