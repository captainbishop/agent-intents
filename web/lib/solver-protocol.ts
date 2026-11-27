import { encodeAbiParameters, getAddress, isAddressEqual, keccak256, parseAbi, parseEventLogs } from "viem";
import type { Address, Hex, TransactionReceipt } from "viem";
import { z } from "zod";
import { artifactSchema, capabilitySchema } from "./work.ts";

const address = z.string().regex(/^0x[0-9a-f]{40}$/i).transform((value) => getAddress(value.toLowerCase()));
const transaction = z.string().regex(/^0x[0-9a-f]{64}$/i).transform((value) => value.toLowerCase() as Hex);
const signature = z.string().regex(/^0x[0-9a-f]{130}$/i).transform((value) => value as Hex);
const unixSeconds = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const leaseSchema = z.object({
  solver: address, name: z.string().trim().min(1).max(60), capability: capabilitySchema,
  validUntil: unixSeconds, signature,
}).strict();
export const feedProofSchema = z.object({ validUntil: unixSeconds, signature });
export const offerSchema = z.object({
  solver: address, fee: z.string().regex(/^[1-9][0-9]{0,8}$/).transform(BigInt),
  etaSeconds: z.number().int().min(1).max(7200), validUntil: unixSeconds, signature,
}).strict();
export const resultSchema = z.union([
  z.object({ transaction, logIndex: z.number().int().min(0).max(10000), submission: transaction }).strict(),
  z.object({ artifact: artifactSchema, submission: transaction }).strict(),
]);
export const resultProofSchema = signature;
export type SolverLease = z.infer<typeof leaseSchema>;
export type SolverOffer = z.infer<typeof offerSchema>;
export type SolverResult = z.infer<typeof resultSchema>;

export const leaseTypes = {
  SolverLease: [
    { name: "solver", type: "address" }, { name: "name", type: "string" },
    { name: "capability", type: "string" }, { name: "validUntil", type: "uint64" },
  ],
} as const;
export const feedTypes = {
  SolverFeed: [{ name: "solver", type: "address" }, { name: "validUntil", type: "uint64" }],
} as const;
export const bidTypes = {
  Bid: [
    { name: "intentId", type: "bytes32" }, { name: "solver", type: "address" },
    { name: "fee", type: "uint256" }, { name: "etaSeconds", type: "uint32" },
    { name: "validUntil", type: "uint64" },
  ],
} as const;
export const resultProofTypes = {
  SolverResult: [
    { name: "intentId", type: "bytes32" }, { name: "submission", type: "bytes32" }, { name: "resultId", type: "bytes32" },
  ],
} as const;
export const paymentRequiredTypes = {
  PaymentRequired: [{ name: "intentId", type: "bytes32" }, { name: "validUntil", type: "uint64" }],
} as const;
export const transferEvent = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)"])[0];
export const submitAbi = parseAbi(["function submit(bytes32 id, bytes32 resultId)"]);
export const submittedEvent = parseAbi(["event ResultSubmitted(bytes32 indexed id, bytes32 indexed resultId)"])[0];
const openedEvent = parseAbi(["event IntentOpened(bytes32 indexed id, address indexed principal, uint256 maxFee, uint8 selectionMode, bytes32 specHash, bool buyerReview)"])[0];
export const seconds = () => Math.floor(Date.now() / 1000);

export function matchesOpenedReceipt(receipt: TransactionReceipt | undefined, escrow: Address, id: Hex, specHash: Hex, buyerReview: boolean) {
  return receipt?.status === "success" && parseEventLogs({
    abi: [openedEvent], eventName: "IntentOpened", logs: receipt.logs,
  }).some((log) => isAddressEqual(log.address, escrow) && log.args.id === id
    && log.args.specHash === specHash && log.args.buyerReview === buyerReview);
}

export function identifyPayment(transactionHash: Hex, logIndex: number) {
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "uint256" }], [transactionHash, BigInt(logIndex)],
  ));
}
