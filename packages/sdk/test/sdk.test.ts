import { describe, expect, test } from "vitest";
import { PlinthApiError, PlinthClient } from "../src";

describe("@plinth/sdk PlinthClient", () => {
  test("requests pre-payment EURC -> USDC quote and x402 402 requirements cleanly", async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/public/checkout/pi_123/quote")) {
        return new Response(
          JSON.stringify({
            quote_id: "qt_123_1",
            route_kind: "ARC_SWAP",
            network: "arc-testnet",
            source_network: "arc-testnet",
            pay_currency: "EURC",
            settle_currency: "USDC",
            pay_amount_units: "92626729",
            pay_amount: "92.626729",
            settle_amount_units: "100000000",
            settle_amount: "100.00",
            rate: "1.085000",
            slippage_bps: 50,
            min_settle_amount_units: "100000000",
            provider: "plinth-reference-fx",
            expires_at: "2026-12-07T16:00:00.000Z",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/public/x402/checkout/pi_123")) {
        return new Response(JSON.stringify({ x402Version: 1, accepts: [{ network: "arc-testnet" }] }), { status: 402 });
      }
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } }), { status: 404 });
    };

    const client = new PlinthClient({ baseUrl: "https://api.plinth.example", fetchImpl: mockFetch });
    const quote = await client.getPrePaymentQuote("pi_123", { network: "arc-testnet", pay_currency: "EURC" });
    expect(quote.route_kind).toBe("ARC_SWAP");
    expect(quote.pay_amount).toBe("92.626729");

    const x402 = await client.getX402Requirements("pi_123");
    expect(x402.x402Version).toBe(1);

    await expect(client.getPublicCheckout("pi_missing")).rejects.toBeInstanceOf(PlinthApiError);
    expect(calls).toHaveLength(3);
  });
});
