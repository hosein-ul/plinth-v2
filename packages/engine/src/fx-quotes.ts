import { encodeCctpBurnCalldata, type EncodedContractCall } from "@plinth/blockchain";
import { formatUsdc, NETWORKS, type TokenSymbol } from "@plinth/shared";
import { getAddress, type Address } from "viem";
import type { Engine } from "./context";
import { EngineError } from "./context";
import { publicCheckout } from "./checkout";

export interface SwapQuoteRequest {
  network: string;
  payCurrency: TokenSymbol;
  settleCurrency: TokenSymbol;
  targetSettleUnits: bigint;
  slippageBps?: number;
  sourceNetwork?: string;
}

export interface SwapQuoteResult {
  quote_id: string;
  route_kind: "DIRECT" | "ARC_SWAP" | "CCTP_V2_BRIDGE";
  network: string;
  source_network: string;
  pay_currency: TokenSymbol;
  settle_currency: TokenSymbol;
  pay_amount_units: string;
  pay_amount: string;
  settle_amount_units: string;
  settle_amount: string;
  /** Exchange rate expressed as settleCurrency per 1 unit of payCurrency (e.g. 1.0850 USDC per EURC). */
  rate: string;
  slippage_bps: number;
  min_settle_amount_units: string;
  provider: string;
  expires_at: string;
  calldata?: EncodedContractCall;
}

export interface FxQuoteProvider {
  name: string;
  /** Returns exchange rate as settleCurrency per 1 unit of payCurrency (e.g. 1.085 for EURC -> USDC). */
  getRate(payCurrency: TokenSymbol, settleCurrency: TokenSymbol, network: string): Promise<number>;
}

/**
 * Computes the exact input base units required (ceiling-rounded with slippage buffer) so the
 * merchant receives at least `targetSettleUnits` after worst-case slippage.
 */
export function computeRequiredInputUnits(
  targetSettleUnits: bigint,
  rateSettlePerPay: number,
  slippageBps: number,
): bigint {
  if (targetSettleUnits <= 0n) throw new Error("targetSettleUnits must be positive");
  if (!Number.isFinite(rateSettlePerPay) || rateSettlePerPay <= 0) {
    throw new Error("rateSettlePerPay must be a positive finite number");
  }
  if (slippageBps < 0 || slippageBps > 500) {
    throw new Error("slippageBps must be between 0 and 500");
  }
  // Scale rate to 1e6 fixed-point integer to keep bigint math exact and deterministic.
  const rateScaled = BigInt(Math.round(rateSettlePerPay * 1_000_000));
  if (rateScaled <= 0n) throw new Error("rateScaled underflow");

  // Raw pay units (ceil): ceil(targetSettleUnits * 1_000_000 / rateScaled)
  const rawPayUnits = (targetSettleUnits * 1_000_000n + rateScaled - 1n) / rateScaled;
  // Apply slippage cushion (ceil): ceil(rawPayUnits * (10_000 + slippageBps) / 10_000)
  const bpsFactor = BigInt(10_000 + slippageBps);
  return (rawPayUnits * bpsFactor + 9_999n) / 10_000n;
}

/** Reference FX provider backed by configurable env rate (for dev/testnet or when no DEX URL is configured). */
export function referenceFxQuoteProvider(env: Record<string, string | undefined> = process.env): FxQuoteProvider {
  const eurcToUsdc = Number(env.EURC_USDC_REFERENCE_RATE ?? "1.085");
  return {
    name: "plinth-reference-fx",
    async getRate(payCurrency, settleCurrency) {
      if (payCurrency === settleCurrency) return 1;
      if (payCurrency === "EURC" && settleCurrency === "USDC") return eurcToUsdc;
      if (payCurrency === "USDC" && settleCurrency === "EURC") return 1 / eurcToUsdc;
      throw new EngineError("UNSUPPORTED_FX_PAIR", `Unsupported FX pair ${payCurrency} -> ${settleCurrency}`, 400);
    },
  };
}

/** HTTP aggregator provider (e.g. Arc DEX aggregator) with fallback to reference FX if disabled. */
export function httpAggregatorQuoteProvider(
  endpointUrl: string,
  fetchFn: typeof fetch = fetch,
): FxQuoteProvider {
  const base = endpointUrl.replace(/\/$/, "");
  return {
    name: "arc-aggregator-http",
    async getRate(payCurrency, settleCurrency, network) {
      if (payCurrency === settleCurrency) return 1;
      const url = `${base}/quote?sellToken=${encodeURIComponent(payCurrency)}&buyToken=${encodeURIComponent(settleCurrency)}&network=${encodeURIComponent(network)}`;
      const res = await fetchFn(url, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new EngineError("FX_QUOTE_UNAVAILABLE", `Aggregator returned HTTP ${res.status}`, 502);
      const body = (await res.json()) as { price?: string | number; rate?: string | number };
      const parsed = Number(body.price ?? body.rate);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new EngineError("FX_QUOTE_INVALID", "Aggregator returned an invalid FX rate", 502);
      }
      return parsed;
    },
  };
}

export async function createPrePaymentQuote(
  e: Engine,
  paymentIntentId: string,
  input: {
    network: string;
    pay_currency: TokenSymbol;
    source_network?: string;
    slippage_bps?: number;
  },
  providerOverride?: FxQuoteProvider,
): Promise<SwapQuoteResult> {
  const checkout = await publicCheckout(e, paymentIntentId);
  const targetNet = checkout.networks.find((n) => n.network === input.network);
  if (!targetNet) {
    throw new EngineError("NETWORK_NOT_ENABLED", `Network ${input.network} is not enabled for this checkout`, 400);
  }
  const destChain = e.chains.get(input.network);
  if (!destChain || !destChain.operational) {
    throw new EngineError("NETWORK_UNAVAILABLE", `Network ${input.network} is not currently operational`, 503);
  }

  const settleCurrency = checkout.currency as TokenSymbol;
  const targetSettleUnits = BigInt(checkout.amount_units);
  const slippageBps = input.slippage_bps ?? 50;
  const sourceNetworkId = input.source_network ?? input.network;
  const isCrossChain = sourceNetworkId !== input.network;

  if (isCrossChain && input.pay_currency !== "USDC") {
    throw new EngineError(
      "UNSUPPORTED_CROSS_CHAIN_TOKEN",
      "Cross-chain CCTP V2 quotes currently support USDC only; pay in EURC directly on the destination network.",
      400,
    );
  }

  const provider =
    providerOverride ??
    (process.env.ARC_SWAP_QUOTE_URL
      ? httpAggregatorQuoteProvider(process.env.ARC_SWAP_QUOTE_URL)
      : referenceFxQuoteProvider(process.env));

  const rate = await provider.getRate(input.pay_currency, settleCurrency, input.network);
  const effectiveSlippage = input.pay_currency === settleCurrency ? 0 : slippageBps;
  const payUnits = computeRequiredInputUnits(targetSettleUnits, rate, effectiveSlippage);

  let routeKind: SwapQuoteResult["route_kind"] = "DIRECT";
  let calldata: EncodedContractCall | undefined;
  if (isCrossChain) {
    routeKind = "CCTP_V2_BRIDGE";
    const sourceNetConfig = NETWORKS[sourceNetworkId];
    if (!sourceNetConfig) {
      throw new EngineError("UNKNOWN_SOURCE_NETWORK", `Unknown source network ${sourceNetworkId}`, 400);
    }
    const recipient = (targetNet.address ?? targetNet.vault_address) as Address | null;
    if (!recipient) {
      throw new EngineError("MISSING_RECIPIENT", "No destination address is provisioned for this checkout", 400);
    }
    calldata = encodeCctpBurnCalldata({
      sourceNetwork: sourceNetConfig,
      destinationNetwork: destChain.network,
      amount: payUnits,
      mintRecipient: getAddress(recipient),
    });
  } else if (input.pay_currency !== settleCurrency) {
    routeKind = "ARC_SWAP";
  }

  const quoteTtlSec = Number(process.env.FX_QUOTE_TTL_SECONDS ?? 60);
  const expiresAt = new Date(e.now().getTime() + quoteTtlSec * 1000).toISOString();

  return {
    quote_id: `qt_${paymentIntentId.replace(/^pi_/, "")}_${e.now().getTime()}`,
    route_kind: routeKind,
    network: input.network,
    source_network: sourceNetworkId,
    pay_currency: input.pay_currency,
    settle_currency: settleCurrency,
    pay_amount_units: payUnits.toString(),
    pay_amount: formatUsdc(payUnits),
    settle_amount_units: targetSettleUnits.toString(),
    settle_amount: formatUsdc(targetSettleUnits),
    rate: rate.toFixed(6),
    slippage_bps: effectiveSlippage,
    min_settle_amount_units: targetSettleUnits.toString(),
    provider: provider.name,
    expires_at: expiresAt,
    ...(calldata ? { calldata } : {}),
  };
}
