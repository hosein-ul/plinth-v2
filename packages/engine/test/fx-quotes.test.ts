import { describe, expect, test } from "vitest";
import { computeRequiredInputUnits, httpAggregatorQuoteProvider, referenceFxQuoteProvider } from "../src";

describe("fx-quotes (EURC -> USDC pre-payment swap quotes)", () => {
  test("computes ceiling-rounded EURC input with slippage buffer so merchant always receives exact USDC", () => {
    // 100.00 USDC at 1.085 USDC/EURC = 92.165898... EURC -> ceil = 92.165899 EURC
    // With 50 bps (0.50%) slippage buffer -> ceil(92_165_899 * 10050 / 10000) = 92_626_729 (92.626729 EURC)
    const eurcIn = computeRequiredInputUnits(100_000_000n, 1.085, 50);
    expect(eurcIn).toBe(92_626_729n);

    // Same-currency direct quote with 0 slippage returns exact input.
    expect(computeRequiredInputUnits(100_000_000n, 1, 0)).toBe(100_000_000n);
  });

  test("rejects invalid rates or excessive slippage", () => {
    expect(() => computeRequiredInputUnits(0n, 1.085, 50)).toThrow();
    expect(() => computeRequiredInputUnits(1_000_000n, 0, 50)).toThrow();
    expect(() => computeRequiredInputUnits(1_000_000n, 1.085, 600)).toThrow();
  });

  test("referenceFxQuoteProvider returns configured EURC/USDC rate and inverse", async () => {
    const p = referenceFxQuoteProvider({ EURC_USDC_REFERENCE_RATE: "1.10" });
    expect(await p.getRate("EURC", "USDC", "arc-testnet")).toBeCloseTo(1.1, 6);
    expect(await p.getRate("USDC", "EURC", "arc-testnet")).toBeCloseTo(1 / 1.1, 6);
    expect(await p.getRate("USDC", "USDC", "arc-testnet")).toBe(1);
  });

  test("httpAggregatorQuoteProvider fetches live swap rate from Arc aggregator endpoint", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      expect(url).toContain("sellToken=EURC");
      expect(url).toContain("buyToken=USDC");
      return new Response(JSON.stringify({ price: "1.0925" }), { status: 200 });
    };
    const p = httpAggregatorQuoteProvider("https://aggregator.arc.example", mockFetch);
    expect(await p.getRate("EURC", "USDC", "arc-mainnet")).toBeCloseTo(1.0925, 6);
  });
});
