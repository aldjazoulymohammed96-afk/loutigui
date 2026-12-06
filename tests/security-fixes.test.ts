import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSaspayCheckoutSession,
  createSaspayPaymentLink,
  isValidProviderId,
  normalizeSaspayPhone,
  pickSuccessfulPaymentLinkTransaction,
} from "@/lib/saspay";
import { claimPaymentReference } from "@/lib/processed-payments";
import { buildSessionPayload, signSession, verifySessionToken } from "@/lib/session";
import { readApiJson } from "@/lib/api-client";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("provider identifiers", () => {
  it("accepts opaque tokens used by SasPay", () => {
    expect(isValidProviderId("cs_1234-abcd")).toBe(true);
    expect(isValidProviderId("pay_9F8aB7")).toBe(true);
  });

  it("rejects path traversal and injection attempts", () => {
    for (const value of ["../admin", "a/b", "a b", "", "x".repeat(129)]) {
      expect(isValidProviderId(value)).toBe(false);
    }
  });

  it("normalises phone numbers before handing them to the provider", () => {
    expect(normalizeSaspayPhone("+225 01 04 29 26 29")).toBe("+2250104292629");
    expect(normalizeSaspayPhone("(225) 0104-2926.29")).toBe("2250104292629");
    expect(normalizeSaspayPhone(undefined)).toBe("");
  });
});

describe("payment idempotency ledger", () => {
  it("lets only the first caller claim a reference, per scope", async () => {
    vi.stubEnv("TURSO_DATABASE_URL", "");
    vi.stubEnv("DATABASE_URL", "");

    const claim = {
      reference: "txn-123",
      scope: "subscription" as const,
      organizationId: "org-1",
    };
    expect(await claimPaymentReference(claim)).toBe(true);
    expect(await claimPaymentReference(claim)).toBe(false);
    expect(await claimPaymentReference({ ...claim, scope: "rent" as const })).toBe(true);
  });
});

describe("session token version", () => {
  it("round-trips the version used to revoke cookies after a password change", () => {
    const token = signSession(
      buildSessionPayload({
        userId: "usr-1",
        organizationId: "org-1",
        role: "OWNER",
        tokenVersion: 3,
      })
    );
    expect(verifySessionToken(token)?.tokenVersion).toBe(3);
  });
});

describe("SasPay hosted checkout", () => {
  it("lets the payer enter their own wallet number and preselects the country", async () => {
    vi.stubEnv("SASPAY_API_KEY", "sk_test_placeholder");
    let payload: Record<string, unknown> | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        payload = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: "cs_123", checkout_url: "https://pay.saspay.me/checkout/cs_123" },
          }),
          { status: 201, headers: { "content-type": "application/json" } }
        );
      })
    );

    const result = await createSaspayCheckoutSession({
      planId: "STARTER",
      organizationId: "org-1",
      customerEmail: "client@example.ci",
      customerName: "Client",
      country: "CI",
      returnUrl: "https://loutigui.vercel.app/abonnement/callback",
    });

    expect(result.success).toBe(true);
    expect(payload?.amount).toBe("10000.00");
    expect(payload?.currency).toBe("XOF");
    expect(payload?.country).toBe("CI");
    expect(payload).not.toHaveProperty("customer_phone");
  });

  it("creates a fixed-amount payment link that returns to our callback", async () => {
    vi.stubEnv("SASPAY_API_KEY", "sk_test_placeholder");
    let calledUrl = "";
    let payload: Record<string, unknown> | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calledUrl = String(url);
        payload = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            success: true,
            data: { id: "pl_123", url: "https://link.saspay.me/abc123" },
          }),
          { status: 201, headers: { "content-type": "application/json" } }
        );
      })
    );

    const expiresAt = new Date("2026-12-06T16:00:00.000Z");
    const result = await createSaspayPaymentLink({
      planId: "PRO",
      returnUrl: "https://loutigui.vercel.app/abonnement/callback?session_id=token",
      expiresAt,
    });

    expect(result).toMatchObject({
      success: true,
      linkId: "pl_123",
      url: "https://link.saspay.me/abc123",
    });
    expect(calledUrl).toContain("/payment-links/");
    expect(payload).toMatchObject({
      amount_type: "FIXED",
      amount: "25000.00",
      currency: "XOF",
      show_confirmation_page: false,
      redirect_url: "https://loutigui.vercel.app/abonnement/callback?session_id=token",
      expires_at: expiresAt.toISOString(),
    });
  });

  it("only accepts a successful link transaction with the expected amount and currency", () => {
    const match = pickSuccessfulPaymentLinkTransaction(
      [
        {
          id: "pending",
          status: "PENDING",
          requested_amount: "25000.00",
          currency: "XOF",
        },
        {
          id: "wrong-amount",
          status: "SUCCESS",
          requested_amount: "10000.00",
          currency: "XOF",
        },
        {
          id: "wrong-currency",
          status: "SUCCESS",
          requested_amount: "25000.00",
          currency: "USD",
        },
        {
          id: "ok",
          status: "SUCCESS",
          requested_amount: "25000.00",
          currency: "XOF",
          created_at: "2026-12-06T14:00:00Z",
        },
      ],
      "25000.00",
      "XOF"
    );

    expect(match?.id).toBe("ok");
    expect(
      pickSuccessfulPaymentLinkTransaction(
        [{ id: "failed", status: "FAILED", requested_amount: "25000.00", currency: "XOF" }],
        "25000.00",
        "XOF"
      )
    ).toBeUndefined();
  });
});

describe("client API responses", () => {
  it("never exposes raw HTML parse errors to the UI", async () => {
    const html = new Response("<!DOCTYPE html><html>Indisponible</html>", {
      status: 503,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    await expect(readApiJson(html)).rejects.toThrow(/Service momentanément indisponible \(503\)/);
  });

  it("still reads valid JSON responses", async () => {
    const json = new Response(JSON.stringify({ success: true, checkoutUrl: "https://example.test" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    await expect(readApiJson(json)).resolves.toMatchObject({ success: true });
  });
});
