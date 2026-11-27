import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { zeroHash } from "viem";
import { startChain } from "./fixtures/chain.ts";
import { verifyXLayerDeployment } from "../web/lib/deployment.ts";

test("deployment verification checks the chain, escrow roles, published policy and block hash", async ({ mock }) => {
  const ledger = await startChain();
  try {
    const deployment = {
      XLAYER_ESCROW: ledger.escrow,
      XLAYER_SETTLEMENT_TOKEN: ledger.token,
      TAPEOUT_PROCESSOR: ledger.processor,
      TAPEOUT_CIRCUIT_ID: ledger.circuitId,
    };
    const roles = { awarder: ledger.coordinator.address, verifier: ledger.verifier.address };
    await assert.rejects(verifyXLayerDeployment(ledger.publicClient, deployment, roles), /expected X Layer mainnet.*31337/i);

    // Exercise the contract reads against Anvil while keeping the production chain check fixed at 196.
    const client = { ...ledger.publicClient, getChainId: async () => 196 };
    const report = await verifyXLayerDeployment(client, deployment, roles);
    assert.equal(report.escrow, ledger.escrow);
    assert.equal(report.policyHash, ledger.policyHash);
    assert.equal(report.policy.hash, ledger.policy.hash);
    assert.equal(report.policy.gates, 224);
    assert.equal(report.blockNumber, await ledger.publicClient.getBlockNumber());
    assert.equal(report.blockHash, (await ledger.publicClient.getBlock({ blockNumber: report.blockNumber })).hash);
    await assert.rejects(verifyXLayerDeployment(client, deployment, { ...roles, verifier: ledger.payer.address }), /verifier address/i);
    await assert.rejects(verifyXLayerDeployment(client, { ...deployment, XLAYER_SETTLEMENT_TOKEN: ledger.payer.address }, roles), /settlement token address/i);
    await assert.rejects(verifyXLayerDeployment(client, { ...deployment, TAPEOUT_CIRCUIT_ID: 2n }, roles), /circuit ID/i);

    const block = await client.getBlock({ blockNumber: report.blockNumber });
    let blockReads = 0;
    mock.method(client, "getBlock", async () => blockReads++ === 0 ? block : { ...block, hash: zeroHash });
    await assert.rejects(verifyXLayerDeployment(client, deployment, roles), /verification block changed/i);
  } finally {
    ledger.stop();
  }
});

test("the deployment command reports missing public configuration without asking for private keys", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/verify-deployment.ts", import.meta.url))], {
    env: {}, encoding: "utf8", windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /XLAYER_RPC_URL.*XLAYER_ESCROW.*XLAYER_AWARDER.*XLAYER_VERIFIER/);
  assert.doesNotMatch(result.stderr, /PRIVATE_KEY|ACCESS_TOKEN/);
});

test("deployment check errors omit private RPC details", () => {
  const marker = "rpc-test-marker";
  const failRead = 'globalThis.fetch = async () => { throw new Error("' + marker + '"); };';
  const address = (digit: string) => "0x" + digit.repeat(40);
  const result = spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(failRead),
    fileURLToPath(new URL("../scripts/verify-deployment.ts", import.meta.url))], {
    env: { XLAYER_RPC_URL: "https://rpc.example/" + marker, XLAYER_ESCROW: address("1"),
      XLAYER_SETTLEMENT_TOKEN: address("2"), TAPEOUT_PROCESSOR: address("3"), TAPEOUT_CIRCUIT_ID: "1",
      XLAYER_AWARDER: address("4"), XLAYER_VERIFIER: address("5") }, encoding: "utf8", windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "Could not read the RPC chain ID.");
});
