import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dataStore } from "@/lib/data-store";
import { createSaspayPaymentLink, SUBSCRIPTION_PLANS } from "@/lib/saspay";
import { savePaymentLink } from "@/lib/payment-links";
import { SubscriptionPlanType } from "@/types";
import { errorResponse, getClientIp, requireAuth } from "@/lib/auth";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  plan: z.enum(["STARTER", "PRO", "AGENCE"]),
});

export async function POST(request: NextRequest) {
  try {
    const { user, organization } = await requireAuth();
    const body = await request.json().catch(() => null);
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: "Forfait d'abonnement invalide." }, { status: 400 });
    }

    const validPlan = parsed.data.plan as SubscriptionPlanType;
    if (!SUBSCRIPTION_PLANS[validPlan]) {
      return NextResponse.json({ success: false, error: "Forfait d'abonnement invalide." }, { status: 400 });
    }

    const appUrl = process.env.APP_URL || new URL(request.url).origin;
    const token = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const finalReturnUrl = `${appUrl.replace(/\/$/, "")}/abonnement/callback?session_id=${encodeURIComponent(token)}&plan=${validPlan}`;

    const linkRes = await createSaspayPaymentLink({
      planId: validPlan,
      returnUrl: finalReturnUrl,
      expiresAt,
    });

    if (!linkRes.success || !linkRes.url || !linkRes.linkId) {
      return NextResponse.json(
        {
          success: false,
          code: linkRes.code || "SASPAY_CHECKOUT_FAILED",
          error: linkRes.error || "Impossible d'initier le paiement SasPay.",
        },
        { status: 502 }
      );
    }

    // Persist our own token -> (org, plan, amount) mapping before the customer
    // leaves the site. Links are reusable and carry no metadata of ours, so
    // this record is the only trustworthy attribution.
    await savePaymentLink({
      token,
      linkId: linkRes.linkId,
      organizationId: organization.id,
      plan: validPlan,
      amount: SUBSCRIPTION_PLANS[validPlan].amount,
      currency: "XOF",
      expiresAt: expiresAt.getTime(),
    });

    await dataStore.audit({
      organizationId: organization.id,
      userId: user.id,
      userEmail: user.email,
      action: "SUBSCRIPTION_CHECKOUT_CREATED",
      entity: "Subscription",
      metadata: { plan: validPlan, linkId: linkRes.linkId },
      ip: getClientIp(request),
    });

    return NextResponse.json({
      success: true,
      sessionId: token,
      checkoutUrl: linkRes.url,
      plan: validPlan,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
