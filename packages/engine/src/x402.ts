import { getAddress, parseAbi, verifyTypedData, type Address, type Hex, type PublicClient } from "viem";
import { z } from "zod";
import type { Engine } from "./context";
import { EngineError } from "./context";
import { publicCheckout } from "./checkout";

export const X402_VERSION = 1 as const;

export const ERC8004_IDENTITY_ABI = parseAbi([
  "function ownerOf(uint256 agentId) view returns (address)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
]);

export const ERC8004_REPUTATION_ABI = parseAbi([
  "function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)",
]);

const hexAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Invalid EVM address");
const hexBytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Invalid 32-byte hex");
const hexSig = z.string().regex(/^0x[0-9a-fA-F]{130}$/, "Invalid 65-byte hex signature");

export const x402AgentProofSchema = z.object({
  agentId: z.string().regex(/^\d+$/, "ERC-8004 agentId must be a non-negative integer string"),
  identityRegistry: hexAddress.optional(),
  reputationRegistry: hexAddress.optional(),
  /** Optional EIP-7702 delegated session key metadata bound to this request. */
  sessionKey: hexAddress.optional(),
  sessionExpiresAt: z.number().int().positive().optional(),
  sessionMaxUnits: z.string().regex(/^\d+$/).optional(),
});
export type X402AgentProof = z.infer<typeof x402AgentProofSchema>;

export const x402PaymentPayloadSchema = z.object({
  x402Version: z.literal(X402_VERSION),
  scheme: z.literal("exact"),
  network: z.string().min(2).max(64),
  payload: z.object({
    from: hexAddress,
    to: hexAddress,
    value: z.string().regex(/^\d+$/, "value must be integer base units"),
    validAfter: z.string().regex(/^\d+$/),
    validBefore: z.string().regex(/^\d+$/),
    nonce: hexBytes32,
    signature: hexSig,
  }),
  agent: x402AgentProofSchema.optional(),
});
export type X402PaymentPayload = z.infer<typeof x402PaymentPayloadSchema>;

export interface X402PaymentRequirements {
  x402Version: typeof X402_VERSION;
  scheme: "exact";
  network: string;
  caip2: string;
  maxAmountRequired: string;
  resource: string;
  description: string;
  mimeType: string;
  payTo: Address;
  maxTimeoutSeconds: number;
  asset: Address;
  extra: {
    name: string;
    version: string;
    paymentIntentId: string;
    currency: string;
    erc8004Required: boolean;
  };
}

export interface AgentSpendPolicy {
  maxPerRequestUnits: bigint;
  maxDailyUnits: bigint;
  allowedNetworks?: string[];
  requireErc8004?: boolean;
  minReputationScore?: number;
  identityRegistry?: Address;
  reputationRegistry?: Address;
}

export interface Erc8004VerificationResult {
  verified: boolean;
  agentId: string;
  owner?: Address;
  boundWallet?: Address;
  reputationCount?: number;
  reputationScore?: number;
  reason?: string;
}

export type PolicyEvaluationResult =
  | {
      allowed: true;
      remainingDailyUnits: bigint;
      erc8004?: Erc8004VerificationResult;
    }
  | {
      allowed: false;
      code:
        | "POLICY_NETWORK_DENIED"
        | "POLICY_PER_REQUEST_LIMIT"
        | "POLICY_DAILY_LIMIT"
        | "POLICY_SESSION_EXPIRED"
        | "POLICY_SESSION_CAP_EXCEEDED"
        | "ERC8004_REQUIRED"
        | "ERC8004_UNVERIFIED"
        | "ERC8004_LOW_REPUTATION";
      reason: string;
      erc8004?: Erc8004VerificationResult;
    };

/** Encodes an x402 payment payload or requirement object as base64 JSON for HTTP headers. */
export function encodeX402Header(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

/** Decodes and validates a base64 JSON `X-PAYMENT` header. */
export function decodeX402PaymentHeader(header: string): X402PaymentPayload {
  let raw: unknown;
  try {
    const decoded = Buffer.from(header.trim(), "base64").toString("utf8");
    raw = JSON.parse(decoded);
  } catch {
    throw new EngineError("INVALID_X402_HEADER", "X-PAYMENT header must be valid base64-encoded JSON", 400);
  }
  const parsed = x402PaymentPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    throw new EngineError("INVALID_X402_PAYLOAD", "X-PAYMENT payload failed validation", 400, {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  return parsed.data;
}

/**
 * Rolling 24-hour spend tracker keyed by agent identity (ERC-8004 agentId or payer address).
 * Enforces hard spend ceilings even if an AI agent is prompt-injected or loops.
 */
export class AgentSpendTracker {
  private readonly entries = new Map<string, { atMs: number; amount: bigint }[]>();
  private readonly windowMs: number;

  constructor(windowMs = 24 * 60 * 60 * 1000) {
    this.windowMs = windowMs;
  }

  spentInWindow(subjectKey: string, nowMs: number): bigint {
    const list = this.entries.get(subjectKey);
    if (!list) return 0n;
    const cutoff = nowMs - this.windowMs;
    const active = list.filter((x) => x.atMs >= cutoff);
    if (active.length !== list.length) {
      if (active.length === 0) this.entries.delete(subjectKey);
      else this.entries.set(subjectKey, active);
    }
    return active.reduce((sum, x) => sum + x.amount, 0n);
  }

  record(subjectKey: string, amount: bigint, nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    const active = (this.entries.get(subjectKey) ?? []).filter((x) => x.atMs >= cutoff);
    active.push({ atMs: nowMs, amount });
    this.entries.set(subjectKey, active);
  }
}

export async function verifyErc8004Agent(
  client: Pick<PublicClient, "readContract">,
  proof: X402AgentProof,
  payer: Address,
  policy: Pick<AgentSpendPolicy, "identityRegistry" | "reputationRegistry" | "minReputationScore">,
): Promise<Erc8004VerificationResult> {
  const identityRegistry = (proof.identityRegistry ?? policy.identityRegistry) as Address | undefined;
  if (!identityRegistry) {
    return { verified: false, agentId: proof.agentId, reason: "ERC-8004 identity registry address is not configured" };
  }
  const agentIdBig = BigInt(proof.agentId);
  try {
    const owner = getAddress(
      await client.readContract({
        address: getAddress(identityRegistry),
        abi: ERC8004_IDENTITY_ABI,
        functionName: "ownerOf",
        args: [agentIdBig],
      }),
    );
    let boundWallet = owner;
    try {
      const w = await client.readContract({
        address: getAddress(identityRegistry),
        abi: ERC8004_IDENTITY_ABI,
        functionName: "getAgentWallet",
        args: [agentIdBig],
      });
      if (w && w !== "0x0000000000000000000000000000000000000000") boundWallet = getAddress(w);
    } catch {
      // Fall back to ownerOf when the registry does not implement getAgentWallet.
    }

    const normalizedPayer = getAddress(payer);
    const delegatedSession = proof.sessionKey ? getAddress(proof.sessionKey) : undefined;
    const walletMatches =
      normalizedPayer === boundWallet ||
      normalizedPayer === owner ||
      (delegatedSession !== undefined && normalizedPayer === delegatedSession);

    if (!walletMatches) {
      return {
        verified: false,
        agentId: proof.agentId,
        owner,
        boundWallet,
        reason: "Payer address does not match ERC-8004 agent owner, bound wallet, or delegated session key",
      };
    }

    let reputationCount: number | undefined;
    let reputationScore: number | undefined;
    const reputationRegistry = (proof.reputationRegistry ?? policy.reputationRegistry) as Address | undefined;
    if (reputationRegistry && policy.minReputationScore !== undefined) {
      const [count, summaryValue, decimals] = await client.readContract({
        address: getAddress(reputationRegistry),
        abi: ERC8004_REPUTATION_ABI,
        functionName: "getSummary",
        args: [agentIdBig, [], "", ""],
      });
      reputationCount = Number(count);
      reputationScore = Number(summaryValue) / 10 ** Number(decimals);
    }

    return {
      verified: true,
      agentId: proof.agentId,
      owner,
      boundWallet,
      reputationCount,
      reputationScore,
    };
  } catch (err) {
    return {
      verified: false,
      agentId: proof.agentId,
      reason: err instanceof Error ? err.message : "Failed to query ERC-8004 registry",
    };
  }
}

export async function evaluateAgentPolicy(params: {
  payment: X402PaymentPayload;
  policy: AgentSpendPolicy;
  tracker: AgentSpendTracker;
  nowMs?: number;
  erc8004Verifier?: (proof: X402AgentProof, payer: Address) => Promise<Erc8004VerificationResult>;
}): Promise<PolicyEvaluationResult> {
  const nowMs = params.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const { payment, policy, tracker } = params;
  const amount = BigInt(payment.payload.value);

  if (policy.allowedNetworks?.length && !policy.allowedNetworks.includes(payment.network)) {
    return {
      allowed: false,
      code: "POLICY_NETWORK_DENIED",
      reason: `Network ${payment.network} is not permitted by agent spend policy`,
    };
  }

  if (amount > policy.maxPerRequestUnits) {
    return {
      allowed: false,
      code: "POLICY_PER_REQUEST_LIMIT",
      reason: `Amount ${amount.toString()} exceeds per-request cap ${policy.maxPerRequestUnits.toString()}`,
    };
  }

  if (payment.agent?.sessionExpiresAt !== undefined && nowSec > payment.agent.sessionExpiresAt) {
    return {
      allowed: false,
      code: "POLICY_SESSION_EXPIRED",
      reason: "Delegated EIP-7702 session key has expired",
    };
  }

  if (payment.agent?.sessionMaxUnits !== undefined && amount > BigInt(payment.agent.sessionMaxUnits)) {
    return {
      allowed: false,
      code: "POLICY_SESSION_CAP_EXCEEDED",
      reason: "Amount exceeds delegated EIP-7702 session key cap",
    };
  }

  let erc8004Result: Erc8004VerificationResult | undefined;
  if (policy.requireErc8004 || payment.agent) {
    if (!payment.agent) {
      return {
        allowed: false,
        code: "ERC8004_REQUIRED",
        reason: "ERC-8004 agent identity proof is required for this checkout",
      };
    }
    if (!params.erc8004Verifier) {
      return {
        allowed: false,
        code: "ERC8004_UNVERIFIED",
        reason: "No ERC-8004 verifier configured for this network",
      };
    }
    erc8004Result = await params.erc8004Verifier(payment.agent, getAddress(payment.payload.from));
    if (!erc8004Result.verified) {
      return {
        allowed: false,
        code: "ERC8004_UNVERIFIED",
        reason: erc8004Result.reason ?? "ERC-8004 agent verification failed",
        erc8004: erc8004Result,
      };
    }
    if (
      policy.minReputationScore !== undefined &&
      (erc8004Result.reputationScore === undefined || erc8004Result.reputationScore < policy.minReputationScore)
    ) {
      return {
        allowed: false,
        code: "ERC8004_LOW_REPUTATION",
        reason: `Agent reputation ${erc8004Result.reputationScore ?? "none"} is below minimum ${policy.minReputationScore}`,
        erc8004: erc8004Result,
      };
    }
  }

  const subjectKey = payment.agent ? `erc8004:${payment.agent.agentId}` : `addr:${payment.payload.from.toLowerCase()}`;
  const spent = tracker.spentInWindow(subjectKey, nowMs);
  if (spent + amount > policy.maxDailyUnits) {
    return {
      allowed: false,
      code: "POLICY_DAILY_LIMIT",
      reason: `Rolling 24h spend ${(spent + amount).toString()} exceeds daily cap ${policy.maxDailyUnits.toString()}`,
      erc8004: erc8004Result,
    };
  }

  tracker.record(subjectKey, amount, nowMs);
  return {
    allowed: true,
    remainingDailyUnits: policy.maxDailyUnits - (spent + amount),
    erc8004: erc8004Result,
  };
}

/** Verifies an EIP-3009 TransferWithAuthorization signature inside an x402 payment header. */
export async function verifyX402Authorization(params: {
  payment: X402PaymentPayload;
  expectedPayTo: Address;
  minAmountUnits: bigint;
  chainId: number;
  verifyingContract: Address;
  tokenName: string;
  tokenVersion: string;
  nowSec?: number;
}): Promise<{ valid: boolean; reason?: string }> {
  const { payment, expectedPayTo, minAmountUnits, chainId, verifyingContract, tokenName, tokenVersion } = params;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);

  if (getAddress(payment.payload.to) !== getAddress(expectedPayTo)) {
    return { valid: false, reason: "Payment recipient does not match payTo" };
  }
  const value = BigInt(payment.payload.value);
  if (value < minAmountUnits) {
    return { valid: false, reason: `Payment amount ${value.toString()} is below required ${minAmountUnits.toString()}` };
  }
  const validAfter = BigInt(payment.payload.validAfter);
  const validBefore = BigInt(payment.payload.validBefore);
  if (BigInt(nowSec) < validAfter || BigInt(nowSec) > validBefore) {
    return { valid: false, reason: "Authorization timestamp window is not currently valid" };
  }

  const ok = await verifyTypedData({
    address: getAddress(payment.payload.from),
    domain: {
      name: tokenName,
      version: tokenVersion,
      chainId,
      verifyingContract: getAddress(verifyingContract),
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
      from: getAddress(payment.payload.from),
      to: getAddress(payment.payload.to),
      value,
      validAfter,
      validBefore,
      nonce: payment.payload.nonce as Hex,
    },
    signature: payment.payload.signature as Hex,
  });

  return ok ? { valid: true } : { valid: false, reason: "Invalid EIP-3009 signature" };
}

/** Builds x402 `402 Payment Required` descriptors for a Plinth payment intent. */
export async function buildX402Requirements(
  e: Engine,
  paymentIntentId: string,
  resourceUrl: string,
): Promise<{ x402Version: typeof X402_VERSION; accepts: X402PaymentRequirements[] }> {
  const checkout = await publicCheckout(e, paymentIntentId);
  const erc8004Required = process.env.X402_REQUIRE_ERC8004 === "true";
  const accepts: X402PaymentRequirements[] = [];

  for (const net of checkout.networks) {
    const chain = e.chains.get(net.network);
    if (!chain || !chain.operational) continue;
    const token = chain.tokens.get(checkout.currency as "USDC" | "EURC") ?? chain.tokens.get("USDC");
    if (!token) continue;
    const payTo = (net.address ?? net.vault_address) as Address | null;
    if (!payTo) continue;

    accepts.push({
      x402Version: X402_VERSION,
      scheme: "exact",
      network: chain.network.id,
      caip2: `eip155:${chain.network.chainId}`,
      maxAmountRequired: checkout.amount_units,
      resource: resourceUrl,
      description: checkout.description ?? `Plinth payment ${checkout.id}`,
      mimeType: "application/json",
      payTo: getAddress(payTo),
      maxTimeoutSeconds: Math.max(60, Math.floor((new Date(checkout.expires_at).getTime() - e.now().getTime()) / 1000)),
      asset: getAddress(token.config.address),
      extra: {
        name: token.config.eip712Name ?? "USD Coin",
        version: token.config.eip712Version ?? "2",
        paymentIntentId: checkout.id,
        currency: checkout.currency,
        erc8004Required,
      },
    });
  }

  if (accepts.length === 0) {
    throw new EngineError("NO_OPERATIONAL_X402_NETWORK", "No operational network is available for x402 checkout", 503);
  }
  return { x402Version: X402_VERSION, accepts };
}
