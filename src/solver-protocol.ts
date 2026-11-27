import { encodeAbiParameters, getAddress, keccak256, parseAbi } from "viem";
import type { Hex } from "viem";
import { z } from "zod";

export const invoiceCapability = "invoice.reconcile";
const address = z.string().regex(/^0x[0-9a-f]{40}$/i).transform((value) => getAddress(value.toLowerCase()));
const transaction = z.string().regex(/^0x[0-9a-f]{64}$/i).transform((value) => value.toLowerCase() as Hex);
const signature = z.string().regex(/^0x[0-9a-f]{130}$/i).transform((value) => value as Hex);
const unixSeconds = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const leaseSchema = z.object({
  solver: address, name: z.string().trim().min(1).max(60), capability: z.literal(invoiceCapability),
  validUntil: unixSeconds, signature,
}).strict();
export const offerSchema = z.object({
  solver: address, fee: z.string().regex(/^[1-9][0-9]{0,8}$/).transform(BigInt),
  etaSeconds: z.number().int().min(1).max(7200), validUntil: unixSeconds, signature,
}).strict();
export const resultSchema = z.object({
  transaction, logIndex: z.number().int().min(0).max(10000), submission: transaction,
}).strict();
export type SolverLease = z.infer<typeof leaseSchema>;
export type SolverOffer = z.infer<typeof offerSchema>;
export type SolverResult = z.infer<typeof resultSchema>;

export const leaseTypes = {
  SolverLease: [
    { name: "solver", type: "address" }, { name: "name", type: "string" },
    { name: "capability", type: "string" }, { name: "validUntil", type: "uint64" },
  ],
} as const;
export const bidTypes = {
  Bid: [
    { name: "intentId", type: "bytes32" }, { name: "solver", type: "address" },
    { name: "fee", type: "uint256" }, { name: "etaSeconds", type: "uint32" },
    { name: "validUntil", type: "uint64" },
  ],
} as const;
export const transferEvent = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"])[0];
export const submitAbi = parseAbi(["function submit(bytes32 id, bytes32 paymentId)"]);
export const submittedEvent = parseAbi(["event ResultSubmitted(bytes32 indexed id, bytes32 indexed paymentId)"])[0];
export const seconds = () => Math.floor(Date.now() / 1000);

export function identifyPayment(transactionHash: Hex, logIndex: number) {
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }], [transactionHash, BigInt(logIndex)],
  ));
}
