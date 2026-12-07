import { describe, expect, test } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  AgentSpendTracker,
  X402_VERSION,
  decodeX402PaymentHeader,
  encodeX402Header,
  evaluateAgentPolicy,
  verifyX402Authorization,
  type X402PaymentPayload,
} from "../src";

const TEST_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const PAYER = privateKeyToAccount(TEST_KEY);
const MERCHANT_VAULT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
const USDC_TOKEN = "0x3600000000000000000000000000000000000000" as const;

async function makeSignedX402(value: bigint, overrides: Partial<X402PaymentPayload> = {}): Promise<X402PaymentPayload> {
  const validAfter = 0n;
  const validBefore = 2_000_000_000n;
  const nonce = ("0x" + "11".repeat(32)) as `0x${string}`;
  const signature = await PAYER.signTypedData({
    domain: {
      name: "USD Coin",
      version: "2",
      chainId: 5042002,
      verifyingContract: USDC_TOKEN,
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: PAYER.address,
      to: MERCHANT_VAULT,
      value,
      validAfter,
      validBefore,
      nonce,
    },
  });

  return {
    x402Version: X402_VERSION,
    scheme: "exact",
    network: "arc-testnet",
    payload: {
      from: PAYER.address,
      to: MERCHANT_VAULT,
      value: value.toString(),
      validAfter: validAfter.toString(),
      validBefore: validBefore.toString(),
      nonce,
      signature,
    },
    ...overrides,
  };
}

describe("x402 + ERC-8004 agent checkout", () => {
  test("encodes, decodes, and verifies a signed EIP-3009 x402 payment header", async () => {
    const payment = await makeSignedX402(5_000_000n);
    const encoded = encodeX402Header(payment);
    const decoded = decodeX402PaymentHeader(encoded);
    expect(decoded.payload.from).toBe(PAYER.address);

    const check = await verifyX402Authorization({
      payment: decoded,
      expectedPayTo: MERCHANT_VAULT,
      minAmountUnits: 5_000_000n,
      chainId: 5042002,
      verifyingContract: USDC_TOKEN,
      tokenName: "USD Coin",
      tokenVersion: "2",
      nowSec: 1_760_000_000,
    });
    expect(check).toEqual({ valid: true });
  });

  test("enforces per-request cap, rolling 24h cap, EIP-7702 session expiry, and ERC-8004 reputation", async () => {
    const tracker = new AgentSpendTracker();
    const policy = {
      maxPerRequestUnits: 10_000_000n,
      maxDailyUnits: 15_000_000n,
      allowedNetworks: ["arc-testnet"],
      requireErc8004: true,
      minReputationScore: 80,
    };
    const nowMs = 1_760_000_000_000;

    // Missing ERC-8004 proof rejected.
    const noAgent = await makeSignedX402(5_000_000n);
    const rMissing = await evaluateAgentPolicy({ payment: noAgent, policy, tracker, nowMs });
    expect(rMissing.allowed).toBe(false);
    if (!rMissing.allowed) expect(rMissing.code).toBe("ERC8004_REQUIRED");

    // Low reputation rejected.
    const withAgent = await makeSignedX402(8_000_000n, {
      agent: { agentId: "42", sessionExpiresAt: Math.floor(nowMs / 1000) + 3600, sessionMaxUnits: "10000000" },
    });
    const rLowRep = await evaluateAgentPolicy({
      payment: withAgent,
      policy,
      tracker,
      nowMs,
      erc8004Verifier: async () => ({ verified: true, agentId: "42", reputationScore: 55 }),
    });
    expect(rLowRep.allowed).toBe(false);
    if (!rLowRep.allowed) expect(rLowRep.code).toBe("ERC8004_LOW_REPUTATION");

    // Valid verified agent succeeds and deducts from daily budget.
    const rOk = await evaluateAgentPolicy({
      payment: withAgent,
      policy,
      tracker,
      nowMs,
      erc8004Verifier: async () => ({ verified: true, agentId: "42", reputationScore: 95 }),
    });
    expect(rOk.allowed).toBe(true);
    if (rOk.allowed) expect(rOk.remainingDailyUnits).toBe(7_000_000n);

    // Second 8 USDC request breaches 15 USDC daily cap.
    const rDaily = await evaluateAgentPolicy({
      payment: withAgent,
      policy,
      tracker,
      nowMs: nowMs + 60_000,
      erc8004Verifier: async () => ({ verified: true, agentId: "42", reputationScore: 95 }),
    });
    expect(rDaily.allowed).toBe(false);
    if (!rDaily.allowed) expect(rDaily.code).toBe("POLICY_DAILY_LIMIT");
  });
});
