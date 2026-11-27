import { parseAbi } from "viem";

export const tokenAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const escrowAbi = parseAbi([
  "struct Intent { address principal; bytes32 specHash; uint32 expectedValue; uint256 maxFee; uint64 deadline; uint8 selectionMode; bool buyerReview; uint256 nonce; bytes32 policyHash; }",
  "struct Bid { bytes32 intentId; address solver; uint256 fee; uint32 etaSeconds; uint64 validUntil; }",
  "function open(Intent intent, bytes signature) returns (bytes32)",
  "function usedNonces(address principal, uint256 nonce) view returns (bool)",
  "function award(Bid bid, bytes signature)",
  "function submit(bytes32 id, bytes32 resultId)",
  "function settle(bytes32 id, uint32 actualValue, bytes signature)",
  "function refund(bytes32 id)",
  "function policyHash() view returns (bytes32)",
  "event IntentOpened(bytes32 indexed id, address indexed principal, uint256 maxFee, uint8 selectionMode, bytes32 specHash, bool buyerReview)",
  "event SolverAwarded(bytes32 indexed id, address indexed solver, uint256 fee)",
  "event ResultSubmitted(bytes32 indexed id, bytes32 indexed resultId)",
  "event JobClosed(bytes32 indexed id, uint256 paid, uint256 refunded)",
  "event PolicyEvaluated(bytes32 indexed id, uint256 indexed circuitId, uint32 actualValue, bool accepted)",
]);

export const intentTypes = {
  Intent: [
    { name: "principal", type: "address" },
    { name: "specHash", type: "bytes32" }, { name: "expectedValue", type: "uint32" },
    { name: "maxFee", type: "uint256" }, { name: "deadline", type: "uint64" },
    { name: "selectionMode", type: "uint8" }, { name: "buyerReview", type: "bool" },
    { name: "nonce", type: "uint256" }, { name: "policyHash", type: "bytes32" },
  ],
} as const;
export const evidenceTypes = {
  Evidence: [
    { name: "intentId", type: "bytes32" }, { name: "resultId", type: "bytes32" },
    { name: "actualValue", type: "uint32" },
  ],
} as const;
export class RevertedTransaction extends Error {}
