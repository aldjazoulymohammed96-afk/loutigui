import {
  getSaspayPaymentLinkTransactions,
  pickSuccessfulPaymentLinkTransaction,
  PaymentLinkTransaction,
} from "@/lib/saspay";
import { listPendingPaymentLinks, PaymentLinkRecord } from "@/lib/payment-links";

/**
 * Which pending link generated this transaction? Payment links carry no
 * metadata, so the webhook looks for the transaction inside recent pending
 * links. The candidate set is intentionally small (links expire after 2h).
 */
export async function findPaymentLinkForTransaction(
  transactionId: string
): Promise<PaymentLinkRecord | undefined> {
  const pending = await listPendingPaymentLinks({
    maxAgeMs: 24 * 60 * 60 * 1000,
    limit: 25,
  });

  for (const record of pending) {
    const result = await getSaspayPaymentLinkTransactions(record.linkId);
    if (!result.success) continue;
    if (result.transactions.some((tx) => tx.id === transactionId)) {
      return record;
    }
  }
  return undefined;
}

export async function findSuccessfulPaymentForLink(record: PaymentLinkRecord): Promise<{
  transaction?: PaymentLinkTransaction;
  pending: boolean;
  attempts: number;
  failedStatus?: string;
  error?: string;
}> {
  const result = await getSaspayPaymentLinkTransactions(record.linkId);
  if (!result.success) {
    return { pending: false, attempts: 0, error: result.error };
  }

  const attempts = result.transactions.length;
  const success = pickSuccessfulPaymentLinkTransaction(
    result.transactions,
    record.amount,
    record.currency
  );
  if (success) return { transaction: success, pending: false, attempts };

  const statuses = result.transactions.map((tx) => String(tx.status || "").toUpperCase());
  if (statuses.includes("PENDING") || statuses.includes("PROCESSING")) {
    return { pending: true, attempts };
  }
  if (attempts === 0) {
    // The payer may have just been redirected; the transaction can appear
    // a moment later. Callers decide whether that counts as pending.
    return { pending: true, attempts };
  }
  const latest = result.transactions[0];
  return {
    pending: false,
    attempts,
    failedStatus: String(latest?.status || "").toUpperCase() || undefined,
  };
}
