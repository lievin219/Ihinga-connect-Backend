// Mobile money providers. PAYMENT_PROVIDER selects one:
// - "mock" (development): collections stay pending until confirmed through the simulate
//   endpoint, or succeed immediately when PAYMENT_MOCK_AUTO_CONFIRM=true. Payouts succeed at once.
// - "mtn_momo": MTN Mobile Money Collection and Disbursement APIs. This adapter follows the
//   MTN MoMo developer API but has not been run against a live account: verify it in the
//   MTN sandbox before launch.

export function providerName() {
  const name = process.env.PAYMENT_PROVIDER ?? "mock";
  if (name === "mock" && process.env.NODE_ENV === "production") {
    throw new Error("PAYMENT_PROVIDER=mock is not allowed in production.");
  }
  if (!["mock", "mtn_momo"].includes(name)) {
    throw new Error(`Unsupported PAYMENT_PROVIDER: ${name}`);
  }

  return name;
}

const mockProvider = {
  async requestCollection(payment) {
    return {
      providerReference: `mock-${payment.id}`,
      status: process.env.PAYMENT_MOCK_AUTO_CONFIRM === "true" ? "succeeded" : "pending",
    };
  },
  async getCollectionStatus() {
    return { status: "pending" };
  },
  async sendPayout(payout) {
    return { providerReference: `mock-${payout.id}`, status: "succeeded" };
  },
};

const tokenCache = new Map();

function momoConfig(product) {
  const prefix = `MOMO_${product.toUpperCase()}`;
  const config = {
    baseUrl: process.env.MOMO_BASE_URL ?? "https://sandbox.momodeveloper.mtn.com",
    environment: process.env.MOMO_TARGET_ENVIRONMENT ?? "sandbox",
    currency: process.env.MOMO_CURRENCY ?? "RWF",
    callbackUrl: process.env.MOMO_CALLBACK_URL,
    subscriptionKey: process.env[`${prefix}_SUBSCRIPTION_KEY`],
    userId: process.env[`${prefix}_USER_ID`],
    apiKey: process.env[`${prefix}_API_KEY`],
  };
  if (!config.subscriptionKey || !config.userId || !config.apiKey) {
    throw new Error(`${prefix}_SUBSCRIPTION_KEY, ${prefix}_USER_ID and ${prefix}_API_KEY are required.`);
  }

  return config;
}

async function momoToken(product, config) {
  const cached = tokenCache.get(product);
  if (cached && cached.expiresAt > Date.now() + 30_000) {
    return cached.token;
  }

  const response = await fetch(`${config.baseUrl}/${product}/token/`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${config.userId}:${config.apiKey}`).toString("base64")}`,
      "Ocp-Apim-Subscription-Key": config.subscriptionKey,
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`MTN MoMo ${product} token request failed with HTTP ${response.status}.`);
  }

  const body = await response.json();
  tokenCache.set(product, { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 });
  return body.access_token;
}

async function momoRequest(product, method, path, { referenceId, body } = {}) {
  const config = momoConfig(product);
  const token = await momoToken(product, config);
  const headers = {
    authorization: `Bearer ${token}`,
    "Ocp-Apim-Subscription-Key": config.subscriptionKey,
    "X-Target-Environment": config.environment,
  };
  if (referenceId) {
    headers["X-Reference-Id"] = referenceId;
  }
  if (body) {
    headers["content-type"] = "application/json";
    if (config.callbackUrl) {
      headers["X-Callback-Url"] = config.callbackUrl;
    }
  }

  const response = await fetch(`${config.baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify({ ...body, currency: config.currency }) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  return response;
}

function momoStatus(value) {
  if (value === "SUCCESSFUL") {
    return "succeeded";
  }
  if (value === "FAILED" || value === "REJECTED" || value === "TIMEOUT") {
    return "failed";
  }

  return "pending";
}

function msisdn(phone) {
  return phone.replace(/^\+/, "");
}

const mtnMomoProvider = {
  async requestCollection(payment) {
    // The payment id doubles as MTN's X-Reference-Id, which makes retries idempotent.
    const response = await momoRequest("collection", "POST", "/collection/v1_0/requesttopay", {
      referenceId: payment.id,
      body: {
        amount: String(Math.round(Number(payment.amount_rwf))),
        externalId: payment.id,
        payer: { partyIdType: "MSISDN", partyId: msisdn(payment.phone) },
        payerMessage: "Ihinga order payment",
        payeeNote: `Ihinga ${payment.purpose}`,
      },
    });
    if (response.status !== 202) {
      throw new Error(`MTN MoMo request to pay failed with HTTP ${response.status}.`);
    }

    return { providerReference: payment.id, status: "pending" };
  },
  async getCollectionStatus(payment) {
    const response = await momoRequest("collection", "GET", `/collection/v1_0/requesttopay/${payment.provider_reference}`);
    if (!response.ok) {
      throw new Error(`MTN MoMo status check failed with HTTP ${response.status}.`);
    }

    const body = await response.json();
    return { status: momoStatus(body.status), reason: body.reason?.message ?? body.reason ?? null };
  },
  async sendPayout(payout) {
    const response = await momoRequest("disbursement", "POST", "/disbursement/v1_0/transfer", {
      referenceId: payout.id,
      body: {
        amount: String(Math.round(Number(payout.amount_rwf))),
        externalId: payout.id,
        payee: { partyIdType: "MSISDN", partyId: msisdn(payout.phone) },
        payerMessage: "Ihinga payout",
        payeeNote: `Ihinga ${payout.kind}`,
      },
    });
    if (response.status !== 202) {
      throw new Error(`MTN MoMo transfer failed with HTTP ${response.status}.`);
    }

    return { providerReference: payout.id, status: "pending" };
  },
  async getPayoutStatus(payout) {
    const response = await momoRequest("disbursement", "GET", `/disbursement/v1_0/transfer/${payout.provider_reference}`);
    if (!response.ok) {
      throw new Error(`MTN MoMo transfer status check failed with HTTP ${response.status}.`);
    }

    const body = await response.json();
    return { status: momoStatus(body.status), reason: body.reason?.message ?? body.reason ?? null };
  },
};

export function getProvider(name = providerName()) {
  return name === "mtn_momo" ? mtnMomoProvider : mockProvider;
}
