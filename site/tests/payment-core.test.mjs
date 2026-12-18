import test from "node:test";
import assert from "node:assert/strict";
import {
  FOUNDING_CTA_LABEL,
  FOUNDING_DODO_PRODUCT_DISPLAY,
  FOUNDING_REGIONAL_PRICE_NOTE,
  buildCheckoutRequest,
  canonicalCheckoutReturnUrl,
  hasPaidAccess,
  isAllowedCheckoutUrl,
  isCheckoutDesignSuccess,
  normalizePaymentWebhook,
  validatePurchaseId,
  validatePaymentConfig,
} from "../lib/payment-core.mjs";

const purchaseId = "11111111-1111-4111-8111-111111111111";

test("accepts only a UUID purchase id for status and reuse", () => {
  assert.deepEqual(validatePurchaseId(purchaseId), { ok: true, purchaseId });
  assert.deepEqual(validatePurchaseId("../someone-else"), {
    ok: false,
    error: "Purchase not found.",
  });
});

test("requires an explicit Dodo environment and HTTPS public site URL", () => {
  assert.equal(validatePaymentConfig({}).ok, false);
  assert.equal(validatePaymentConfig({
    apiKey: "key", productId: "pdt_123", webhookKey: "whsec_123",
    environment: "test_mode", publicSiteUrl: "https://example.com",
  }).ok, true);
  assert.equal(validatePaymentConfig({
    apiKey: "key", productId: "pdt_123", webhookKey: "whsec_123",
    environment: "live_mode", publicSiteUrl: "http://example.com",
  }).ok, false);
});

test("documents hosted founding product display copy for Dodo ops", () => {
  assert.match(FOUNDING_DODO_PRODUCT_DISPLAY.name, /Founding Hosted Access/i);
  assert.match(FOUNDING_DODO_PRODUCT_DISPLAY.description, /founding reservation/i);
  // #421: same promise as the homepage, terms and return page.
  assert.match(FOUNDING_DODO_PRODUCT_DISPLAY.description, /credited as 3 months of Pro when Cloud launches/);
  assert.match(FOUNDING_DODO_PRODUCT_DISPLAY.description, /Listed at \$49 USD/i);
  assert.match(FOUNDING_DODO_PRODUCT_DISPLAY.description, /India founding price plus GST/i);
  assert.doesNotMatch(FOUNDING_DODO_PRODUCT_DISPLAY.name, /cloud/i);
  assert.doesNotMatch(FOUNDING_DODO_PRODUCT_DISPLAY.description, /90 days|starts when we activate/i);
  assert.doesNotMatch(FOUNDING_DODO_PRODUCT_DISPLAY.description, /\bcloud access\b.*\bopen\b/i);
  assert.doesNotMatch(FOUNDING_DODO_PRODUCT_DISPLAY.description, /41\.73/);
});

test("exports a single Reserve founding CTA label for site + Dodo pay button", () => {
  assert.equal(FOUNDING_CTA_LABEL, "Reserve for $49");
  assert.doesNotMatch(FOUNDING_CTA_LABEL, /Activate|Unlock/i);
});

test("exports a calm regional founding price note without a second marketing price", () => {
  assert.match(FOUNDING_REGIONAL_PRICE_NOTE, /India\/regional founding price \+ GST/i);
  assert.doesNotMatch(FOUNDING_REGIONAL_PRICE_NOTE, /41\.73|\$\d+/);
  assert.doesNotMatch(FOUNDING_REGIONAL_PRICE_NOTE, /refund/i);
});

test("builds a hosted checkout that collects customer details at Dodo", () => {
  assert.deepEqual(buildCheckoutRequest({
    productId: "pdt_founding", purchaseId,
    publicSiteUrl: "https://agent.example",
  }), {
    product_cart: [{ product_id: "pdt_founding", quantity: 1 }],
    return_url: `https://agent.example/checkout/return?purchase_id=${purchaseId}`,
    cancel_url: "https://agent.example/#founding",
    metadata: {
      purchase_id: purchaseId,
      offer: "founding_90_days",
      product_surface: "hosted",
      product_display_name: FOUNDING_DODO_PRODUCT_DISPLAY.name,
    },
    customization: {
      force_language: "en",
      theme: "light",
      theme_config: {
        font_primary_url: "https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700&display=swap",
        font_secondary_url: "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&display=swap",
        font_size: "md",
        font_weight: "medium",
        pay_button_text: FOUNDING_CTA_LABEL,
        radius: "0.6rem",
        light: {
          bg_primary: "#f7f9fc",
          bg_secondary: "#ffffff",
          border_primary: "#dfe5ee",
          border_secondary: "#dfe5ee",
          button_primary: "#2457d6",
          button_primary_hover: "#194bc6",
          button_secondary: "#ffffff",
          button_secondary_hover: "#eaf0ff",
          button_text_primary: "#ffffff",
          button_text_secondary: "#12213b",
          input_focus_border: "#2457d6",
          text_error: "#c84a31",
          text_placeholder: "#748198",
          text_primary: "#12213b",
          text_secondary: "#46556d",
          text_success: "#087a55",
        },
      },
    },
  });
  assert.doesNotMatch(JSON.stringify(buildCheckoutRequest({
    productId: "pdt_founding", purchaseId,
    publicSiteUrl: "https://agent.example",
  })), /Founding Cloud|founding cloud/i);
});

test("removes Dodo buyer details from the checkout return URL", () => {
  assert.equal(canonicalCheckoutReturnUrl({
    purchase_id: purchaseId,
    payment_id: "pay_123",
    status: "succeeded",
    email: "founder@example.com",
  }), `/checkout/return?purchase_id=${purchaseId}`);
  assert.equal(canonicalCheckoutReturnUrl({ purchase_id: purchaseId }), null);
  assert.equal(canonicalCheckoutReturnUrl({ email: "founder@example.com" }), "/checkout/return");
});

test("preserves a design-only success fixture without faking paid status", () => {
  assert.equal(isCheckoutDesignSuccess({ design: "success" }), true);
  assert.equal(isCheckoutDesignSuccess({ design: "success", purchase_id: purchaseId }), false);
  assert.equal(isCheckoutDesignSuccess({ design: "success", utm: "x" }), true);
  assert.equal(canonicalCheckoutReturnUrl({ design: "success" }), null);
  assert.equal(canonicalCheckoutReturnUrl({ design: "success", junk: "1" }), "/checkout/return?design=success");
  assert.equal(
    canonicalCheckoutReturnUrl({ design: "success", purchase_id: purchaseId }),
    `/checkout/return?purchase_id=${purchaseId}`,
  );
});

test("normalizes a verified payment webhook for the configured product", () => {
  const result = normalizePaymentWebhook({
    type: "payment.succeeded",
    data: {
      payment_id: "pay_123",
      status: "succeeded",
      total_amount: 4900,
      currency: "USD",
      customer: { customer_id: "cus_123", email: "Founder@Example.com" },
      metadata: { purchase_id: purchaseId },
      product_cart: [{ product_id: "pdt_founding", quantity: 1 }],
    },
  }, "pdt_founding");
  assert.deepEqual(result, {
    ok: true,
    payment: {
      eventType: "payment.succeeded", purchaseId, paymentId: "pay_123",
      customerId: "cus_123", customerEmail: "founder@example.com",
      status: "succeeded", amount: 4900, currency: "USD", productId: "pdt_founding",
    },
  });
});

test("ignores unrelated events and rejects mismatched products", () => {
  assert.deepEqual(normalizePaymentWebhook({ type: "customer.created", data: {} }, "pdt_founding"), { ok: true, ignored: true });
  const mismatch = normalizePaymentWebhook({
    type: "payment.succeeded",
    data: { payment_id: "pay_123", metadata: { purchase_id: purchaseId }, product_cart: [{ product_id: "pdt_other", quantity: 1 }] },
  }, "pdt_founding");
  assert.deepEqual(mismatch, { ok: false, error: "Webhook product does not match the founding offer." });
});

test("normalizes refund and dispute webhooks through the stored payment reference", () => {
  assert.deepEqual(normalizePaymentWebhook({
    type: "refund.succeeded",
    data: {
      refund_id: "ref_123",
      payment_id: "pay_123",
      status: "succeeded",
      metadata: { purchase_id: purchaseId },
      customer: { customer_id: "cus_123", email: "founder@example.com" },
      amount: 4900,
      currency: "USD",
    },
  }, "pdt_founding"), {
    ok: true,
    payment: {
      eventType: "refund.succeeded", purchaseId, paymentId: "pay_123",
      customerId: "cus_123", customerEmail: "founder@example.com",
      status: "refunded", amount: null, currency: null, productId: "pdt_founding",
      refundId: "ref_123", refundStatus: "succeeded",
    },
  });

  assert.deepEqual(normalizePaymentWebhook({
    type: "dispute.opened",
    data: { payment_id: "pay_123", dispute_id: "dp_123", dispute_status: "dispute_opened" },
  }, "pdt_founding"), {
    ok: true,
    payment: {
      eventType: "dispute.opened", purchaseId: null, paymentId: "pay_123",
      customerId: null, customerEmail: null,
      status: "dispute_opened", amount: null, currency: null, productId: "pdt_founding",
      refundId: null, refundStatus: null,
    },
  });
});

test("grants access only after a succeeded webhook and revokes it after refund or dispute", () => {
  assert.equal(hasPaidAccess("succeeded"), true);
  assert.equal(hasPaidAccess("processing"), false);
  assert.equal(hasPaidAccess("refunded"), false);
  assert.equal(hasPaidAccess("dispute_opened"), false);
});

test("redirects only to an HTTPS Dodo Payments checkout host", () => {
  assert.equal(isAllowedCheckoutUrl("https://checkout.dodopayments.com/session"), true);
  assert.equal(isAllowedCheckoutUrl("https://test.checkout.dodopayments.com/session"), true);
  assert.equal(isAllowedCheckoutUrl("https://dodopayments.com.evil.example/session"), false);
  assert.equal(isAllowedCheckoutUrl("javascript:alert(1)"), false);
});
