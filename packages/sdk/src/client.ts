export type PlinthCurrency = "USDC" | "EURC";

export interface PlinthClientConfig {
  baseUrl: string;
  apiKey?: string;
  environment?: "test" | "live";
  fetchImpl?: typeof fetch;
}

export interface CreatePaymentInput {
  amount: string;
  currency?: PlinthCurrency;
  order_reference?: string;
  description?: string;
  networks?: string[];
  checkout_methods?: ("WALLET" | "ADDRESS")[];
  expires_in_seconds?: number;
  customer_email?: string;
  success_url?: string;
  cancel_url?: string;
  metadata?: Record<string, string>;
}

export interface CheckoutNetworkOption {
  network: string;
  address?: string | null;
  vault_address?: string | null;
}

export interface PublicCheckoutData {
  id: string;
  status: string;
  amount: string;
  amount_units: string;
  currency: PlinthCurrency;
  description?: string | null;
  expires_at: string;
  networks: CheckoutNetworkOption[];
}

export interface PrePaymentQuoteInput {
  network: string;
  pay_currency: PlinthCurrency;
  source_network?: string;
  slippage_bps?: number;
}

export interface PrePaymentQuote {
  quote_id: string;
  route_kind: "DIRECT" | "ARC_SWAP" | "CCTP_V2_BRIDGE";
  network: string;
  source_network: string;
  pay_currency: PlinthCurrency;
  settle_currency: PlinthCurrency;
  pay_amount_units: string;
  pay_amount: string;
  settle_amount_units: string;
  settle_amount: string;
  rate: string;
  slippage_bps: number;
  min_settle_amount_units: string;
  provider: string;
  expires_at: string;
  calldata?: { to: string; data: string };
}

export class PlinthApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(status: number, code: string, message: string, requestId?: string) {
    super(message);
    this.name = "PlinthApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

/**
 * Lightweight, zero-dependency TypeScript SDK for Plinth merchants and checkout integrations.
 */
export class PlinthClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly environment: "test" | "live";
  private readonly fetchImpl: typeof fetch;

  constructor(cfg: PlinthClientConfig) {
    if (!cfg.baseUrl) throw new Error("PlinthClient requires baseUrl");
    this.baseUrl = cfg.baseUrl.replace(/\/$/, "");
    this.apiKey = cfg.apiKey;
    this.environment = cfg.environment ?? "test";
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    opts: { body?: unknown; auth?: boolean; idempotencyKey?: string; acceptStatuses?: number[] } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.auth) {
      if (!this.apiKey) throw new Error("PlinthClient apiKey is required for authenticated endpoints");
      headers.authorization = `Bearer ${this.apiKey}`;
      headers["x-plinth-environment"] = this.environment;
    }
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const okStatuses = opts.acceptStatuses ?? [];
    if (!res.ok && !okStatuses.includes(res.status)) {
      const errObj = (data.error ?? {}) as { code?: string; message?: string; request_id?: string };
      throw new PlinthApiError(
        res.status,
        errObj.code ?? "API_ERROR",
        errObj.message ?? `Plinth API error (HTTP ${res.status})`,
        errObj.request_id,
      );
    }
    return data as T;
  }

  createPaymentIntent(input: CreatePaymentInput, idempotencyKey?: string): Promise<PublicCheckoutData> {
    return this.request<PublicCheckoutData>("POST", "/v1/payments", {
      body: input,
      auth: true,
      idempotencyKey,
    });
  }

  getPublicCheckout(paymentIntentId: string): Promise<PublicCheckoutData> {
    return this.request<PublicCheckoutData>("GET", `/public/checkout/${encodeURIComponent(paymentIntentId)}`);
  }

  getPrePaymentQuote(paymentIntentId: string, input: PrePaymentQuoteInput): Promise<PrePaymentQuote> {
    return this.request<PrePaymentQuote>(
      "POST",
      `/public/checkout/${encodeURIComponent(paymentIntentId)}/quote`,
      { body: input },
    );
  }

  getX402Requirements(paymentIntentId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      "GET",
      `/public/x402/checkout/${encodeURIComponent(paymentIntentId)}`,
      { acceptStatuses: [402] },
    );
  }
}
