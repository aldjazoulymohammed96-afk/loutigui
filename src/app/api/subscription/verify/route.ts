import { NextRequest, NextResponse } from "next/server";
import { dataStore } from "@/lib/data-store";
import {
  getSaspayCheckoutStatus,
  isValidProviderId,
  SUBSCRIPTION_PLANS,
} from "@/lib/saspay";
import { getCheckoutSession } from "@/lib/checkout-sessions";
import {
  getPaymentLinkByToken,
  listPendingPaymentLinks,
  markPaymentLinkPaid,
} from "@/lib/payment-links";
import { findSuccessfulPaymentForLink } from "@/lib/payment-link-reconcile";
import { claimPaymentReference, releasePaymentReference } from "@/lib/processed-payments";
import { errorResponse, requireAuth } from "@/lib/auth";
import { logWarn } from "@/lib/logger";
import { SubscriptionPlanType } from "@/types";

export const dynamic = "force-dynamic";

const FAILED_MESSAGES: Record<string, string> = {
  EXPIRED:
    "La page de paiement a expiré avant validation. Aucun débit n'a eu lieu : relancez le paiement et validez sur votre téléphone dans le délai imparti.",
  FAILED:
    "Le paiement a été refusé par l'opérateur. Vérifiez que le numéro saisi est bien celui du compte Mobile Money qui paie et que son solde couvre le montant plus les frais, puis réessayez.",
  CANCELLED:
    "Paiement annulé. Aucun abonnement n'a été activé ; vous pouvez relancer le règlement quand vous le souhaitez.",
};

function failureMessage(status?: string): string {
  return (
    FAILED_MESSAGES[status || ""] ||
    `Paiement non complété (Statut : ${status || "inconnu"}).`
  );
}

async function activate(
  organizationId: string,
  plan: SubscriptionPlanType,
  paymentRef: string
): Promise<{ activated: boolean; duplicate: boolean }> {
  // Atomic claim shared with the webhook: a replay cannot extend twice.
  const claimed = await claimPaymentReference({
    reference: paymentRef,
    scope: "subscription",
    organizationId,
    plan,
  });
  if (!claimed) return { activated: false, duplicate: true };

  try {
    await dataStore.activateSubscription(organizationId, plan, paymentRef, 30);
    return { activated: true, duplicate: false };
  } catch (error) {
    await releasePaymentReference(paymentRef, "subscription");
    throw error;
  }
}

export async function GET(request: NextRequest) {
  try {
    const { organization } = await requireAuth();
    const wantsPendingCheck = request.nextUrl.searchParams.get("pending") === "1";

    // Fallback when the payer closed the SasPay tab before the redirect, or
    // when the webhook could not attribute the transaction immediately.
    if (wantsPendingCheck) {
      const pending = await listPendingPaymentLinks({
        organizationId: organization.id,
        maxAgeMs: 24 * 60 * 60 * 1000,
        limit: 10,
      });
      let stillPending = false;

      for (const record of pending) {
        const outcome = await findSuccessfulPaymentForLink(record);
        if (outcome.transaction) {
          const result = await activate(organization.id, record.plan, outcome.transaction.id);
          await markPaymentLinkPaid(record.token, outcome.transaction.id);
          return NextResponse.json({
            success: true,
            ...result,
            status: "SUCCESS",
            transactionId: outcome.transaction.id,
            subscription: await dataStore.getSubscriptionInfo(organization.id),
          });
        }
        // An untouched link is not a pending payment.
        if (outcome.attempts === 0) continue;
        if (outcome.pending) {
          stillPending = true;
        }
      }

      if (stillPending) {
        return NextResponse.json({
          success: false,
          pending: true,
          status: "PENDING",
          message: "Paiement en cours de traitement par l'opérateur.",
        });
      }
      return NextResponse.json({
        success: false,
        failed: true,
        message:
          "Aucun paiement confirmé pour le moment. Si vous venez de payer, patientez une minute puis réessayez.",
      });
    }

    const sessionId = request.nextUrl.searchParams.get("session_id") || "";

    if (!isValidProviderId(sessionId)) {
      return NextResponse.json(
        { success: false, error: "Identifiant de session de paiement invalide." },
        { status: 400 }
      );
    }

    // Payment-link flow: the token is ours, not SasPay's.
    const linkRecord = await getPaymentLinkByToken(sessionId);
    if (linkRecord) {
      if (linkRecord.organizationId !== organization.id) {
        return NextResponse.json(
          {
            success: false,
            error: "Cette session de paiement n'appartient pas à votre organisation.",
          },
          { status: 403 }
        );
      }

      if (linkRecord.status === "PAID") {
        return NextResponse.json({
          success: true,
          activated: false,
          duplicate: true,
          status: "SUCCESS",
          transactionId: linkRecord.transactionId,
          subscription: await dataStore.getSubscriptionInfo(organization.id),
        });
      }

      const outcome = await findSuccessfulPaymentForLink(linkRecord);
      if (outcome.error) {
        return NextResponse.json(
          { success: false, code: "SASPAY_STATUS_CHECK_FAILED", error: outcome.error },
          { status: 502 }
        );
      }
      if (outcome.transaction) {
        const result = await activate(
          organization.id,
          linkRecord.plan,
          outcome.transaction.id
        );
        await markPaymentLinkPaid(linkRecord.token, outcome.transaction.id);
        return NextResponse.json({
          success: true,
          ...result,
          status: "SUCCESS",
          transactionId: outcome.transaction.id,
          subscription: await dataStore.getSubscriptionInfo(organization.id),
        });
      }
      if (outcome.pending) {
        return NextResponse.json({
          success: false,
          pending: true,
          status: "PENDING",
          message: "Paiement en cours de traitement par l'opérateur.",
        });
      }

      // Keep the record pending: the payer may retry on the same link before
      // it expires, and a later success must still be attributable.
      return NextResponse.json({
        success: false,
        failed: true,
        status: outcome.failedStatus,
        message: failureMessage(outcome.failedStatus),
      });
    }

    // Legacy checkout-session flow (sessions created before payment links).
    // Our own pre-payment record is the source of truth: the callback URL can
    // be copied into another account, but this mapping cannot.
    const localSession = await getCheckoutSession(sessionId);
    if (!localSession || localSession.organizationId !== organization.id) {
      return NextResponse.json(
        {
          success: false,
          error: "Cette session de paiement n'appartient pas à votre organisation.",
        },
        { status: 403 }
      );
    }

    const checkRes = await getSaspayCheckoutStatus(sessionId);
    if (!checkRes.success) {
      return NextResponse.json(
        {
          success: false,
          code: checkRes.code || "SASPAY_STATUS_CHECK_FAILED",
          error: checkRes.error || "Impossible de vérifier le statut sur SasPay.",
        },
        { status: 502 }
      );
    }

    const status = (checkRes.status || "").toUpperCase();

    if (["SUCCESS", "COMPLETED", "APPROVED", "PAID"].includes(status)) {
      const echoedOrg = String(checkRes.raw?.metadata?.organizationId || "");
      const echoedPlan = String(checkRes.raw?.metadata?.plan || "").toUpperCase();
      if (echoedOrg && echoedOrg !== organization.id) {
        return NextResponse.json(
          {
            success: false,
            error: "Cette session de paiement appartient à une autre organisation.",
          },
          { status: 403 }
        );
      }
      if (echoedPlan && echoedPlan !== localSession.plan) {
        return NextResponse.json(
          { success: false, error: "Forfait du paiement incohérent avec la session." },
          { status: 400 }
        );
      }

      const plan = localSession.plan;
      if (!SUBSCRIPTION_PLANS[plan]) {
        return NextResponse.json({ success: false, error: "Forfait inconnu." }, { status: 400 });
      }

      const currency = String(checkRes.raw?.currency || "").toUpperCase();
      if (currency && currency !== localSession.currency.toUpperCase()) {
        return NextResponse.json(
          { success: false, error: "Devise du paiement incohérente." },
          { status: 400 }
        );
      }
      if (checkRes.raw?.net_amount !== undefined) {
        const paid = Number(checkRes.raw.net_amount);
        const expected = Number(localSession.amount);
        if (!Number.isFinite(paid) || paid <= 0 || paid > expected + 0.01) {
          return NextResponse.json(
            { success: false, error: "Montant du paiement incohérent avec le forfait." },
            { status: 400 }
          );
        }
      }

      const paymentRef = checkRes.transactionId || sessionId;
      const result = await activate(organization.id, plan, paymentRef);

      return NextResponse.json({
        success: true,
        ...result,
        status,
        transactionId: checkRes.transactionId,
        subscription: await dataStore.getSubscriptionInfo(organization.id),
      });
    }

    if (status === "PENDING" || status === "PROCESSING") {
      return NextResponse.json({
        success: false,
        pending: true,
        status,
        message: "Paiement en cours de traitement par l'opérateur.",
      });
    }

    // Status-only diagnostics: the provider exposes no decline reason on the
    // checkout session, but the status tells the payer what to do next.
    logWarn("SasPay: paiement non complété", {
      status,
      sessionId,
      transactionId: checkRes.transactionId,
    });

    return NextResponse.json({
      success: false,
      failed: true,
      status,
      message: failureMessage(status),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
