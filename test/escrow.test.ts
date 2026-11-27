import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestClient, hashTypedData, http, keccak256, stringToHex } from "viem";
import { bidTypes } from "../web/lib/solver-protocol.ts";
import { escrowAbi, evidenceTypes, intentTypes, RevertedTransaction } from "../web/lib/contracts.ts";
import { startChain } from "./fixtures/chain.ts";

test("signed authority, one-time funding, and permissionless recovery from a submitted job", async () => {
  const chain = await startChain();
  try {
    const { buyer, coordinator, payer, solvers: [solver], escrow, token, tokenAbi, domain } = chain;
    const tester = createTestClient({ chain: chain.publicClient.chain, transport: http(), mode: "anvil" });
    const now = (await chain.publicClient.getBlock()).timestamp;
    const budget = 5_000_000n;
    const deadline = now + 120n;
    const message = {
      principal: buyer.address, specHash: keccak256(stringToHex("timeout-fixture")),
      expectedValue: 12500, maxFee: budget, deadline, selectionMode: 0, buyerReview: false, nonce: 1n, policyHash: chain.policyHash,
    };
    const signedIntent = { domain, types: intentTypes, primaryType: "Intent", message } as const;
    const id = hashTypedData(signedIntent);
    const signature = await buyer.signTypedData(signedIntent);
    const balance = (owner: typeof escrow) => chain.publicClient.readContract({
      address: token, abi: tokenAbi, functionName: "balanceOf", args: [owner],
    });
    const originalBalance = await balance(buyer.address);
    await chain.write(buyer, token, tokenAbi, "approve", [escrow, budget * 2n]);
    await assert.rejects(chain.write(coordinator, escrow, escrowAbi, "open", [{ ...message, selectionMode: 2 }, signature]));
    await assert.rejects(chain.write(coordinator, escrow, escrowAbi, "open",
      [{ ...message, specHash: keccak256(stringToHex("changed specification")) }, signature]));
    await chain.write(coordinator, escrow, escrowAbi, "open", [message, signature]);
    await assert.rejects(chain.write(coordinator, escrow, escrowAbi, "open", [message, signature]));
    assert.equal(await balance(escrow), budget);

    const offer = { intentId: id, solver: solver.address, fee: 2_400_000n, etaSeconds: 20, validUntil: deadline };
    const signedBid = await solver.signTypedData({ domain, types: bidTypes, primaryType: "Bid", message: offer });
    await assert.rejects(chain.write(payer, escrow, escrowAbi, "award", [offer, signedBid]), RevertedTransaction);
    await chain.write(coordinator, escrow, escrowAbi, "award", [offer, signedBid]);

    const resultId = keccak256(stringToHex("receipt-fixture"));
    await chain.write(solver, escrow, escrowAbi, "submit", [id, resultId]);
    const signatureFromSolver = await solver.signTypedData({
      domain, types: evidenceTypes, primaryType: "Evidence", message: { intentId: id, resultId, actualValue: 12500 },
    });
    await assert.rejects(chain.write(solver, escrow, escrowAbi, "settle", [id, 12500, signatureFromSolver]));
    await assert.rejects(chain.write(payer, escrow, escrowAbi, "refund", [id]));

    await tester.setNextBlockTimestamp({ timestamp: deadline });
    await tester.mine({ blocks: 1 });
    await chain.write(payer, escrow, escrowAbi, "refund", [id]);
    assert.equal(await balance(buyer.address), originalBalance);
    assert.equal(await balance(escrow), 0n);
    assert.equal(await balance(solver.address), 0n);
    await assert.rejects(chain.write(payer, escrow, escrowAbi, "refund", [id]));
  } finally {
    chain.stop();
  }
});

test("the buyer alone signs the decision for a reviewed result", async () => {
  const chain = await startChain();
  try {
    const { buyer, coordinator, verifier, solvers: [solver], escrow, token, tokenAbi, domain } = chain;
    const deadline = (await chain.publicClient.getBlock()).timestamp + 120n;
    const message = {
      principal: buyer.address, specHash: keccak256(stringToHex("reviewed-deliverable")),
      expectedValue: 1, maxFee: 5_000_000n, deadline, selectionMode: 0, buyerReview: true,
      nonce: 1n, policyHash: chain.policyHash,
    };
    const signedIntent = { domain, types: intentTypes, primaryType: "Intent", message } as const;
    const id = hashTypedData(signedIntent);
    const signature = await buyer.signTypedData(signedIntent);
    await chain.write(buyer, token, tokenAbi, "approve", [escrow, message.maxFee]);
    await assert.rejects(chain.write(coordinator, escrow, escrowAbi, "open", [{ ...message, buyerReview: false }, signature]));
    await chain.write(coordinator, escrow, escrowAbi, "open", [message, signature]);
    const bid = { intentId: id, solver: solver.address, fee: 2_400_000n, etaSeconds: 20, validUntil: deadline };
    const offer = await solver.signTypedData({ domain, types: bidTypes, primaryType: "Bid", message: bid });
    await chain.write(coordinator, escrow, escrowAbi, "award", [bid, offer]);
    const resultId = keccak256(stringToHex("delivered-artifact"));
    await chain.write(solver, escrow, escrowAbi, "submit", [id, resultId]);
    const verdict = { domain, types: evidenceTypes, primaryType: "Evidence",
      message: { intentId: id, resultId, actualValue: 1 } } as const;
    const verifierSignature = await verifier.signTypedData(verdict);
    await assert.rejects(chain.write(verifier, escrow, escrowAbi, "settle", [id, 1, verifierSignature]));
    const buyerSignature = await buyer.signTypedData(verdict);
    await assert.rejects(chain.write(coordinator, escrow, escrowAbi, "settle", [id, 0, buyerSignature]));
    await chain.write(coordinator, escrow, escrowAbi, "settle", [id, 1, buyerSignature]);
    assert.equal(await chain.publicClient.readContract({
      address: token, abi: tokenAbi, functionName: "balanceOf", args: [solver.address],
    }), bid.fee);
  } finally {
    chain.stop();
  }
});
