import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createWalletClient, getAddress, http, zeroHash } from "viem";
import { startChain } from "./fixtures/chain.ts";
import { verifyXLayerDeployment } from "../web/lib/deployment.ts";
import { prepareEscrowDeployment } from "../scripts/lib/prepare-escrow.ts";
import { prepareTestnetContracts } from "../scripts/lib/prepare-testnet.ts";
import { tokenAbi } from "../web/lib/contracts.ts";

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
    assert.equal(report.escrow, getAddress(ledger.escrow));
    assert.equal(report.policyHash, ledger.policyHash);
    assert.equal(report.policy.hash, ledger.policy.hash);
    assert.equal(report.policy.gates, 224);
    assert.equal(report.blockNumber, await ledger.publicClient.getBlockNumber());
    assert.equal(report.blockHash, (await ledger.publicClient.getBlock({ blockNumber: report.blockNumber })).hash);
    await assert.rejects(verifyXLayerDeployment(client, deployment, { ...roles, verifier: ledger.payer.address }), /verifier address/i);
    await assert.rejects(verifyXLayerDeployment(client, { ...deployment, XLAYER_SETTLEMENT_TOKEN: ledger.payer.address }, roles), /settlement token address/i);
    await assert.rejects(verifyXLayerDeployment(client, { ...deployment, TAPEOUT_CIRCUIT_ID: 2n }, roles), /circuit ID/i);
    await assert.rejects(verifyXLayerDeployment(client, { ...deployment, XLAYER_ESCROW: "0x0000000000000000000000000000000000000000" }, roles), /valid X Layer escrow address/i);

    const block = await client.getBlock({ blockNumber: report.blockNumber });
    let blockReads = 0;
    mock.method(client, "getBlock", async () => blockReads++ === 0 ? block : { ...block, hash: zeroHash });
    await assert.rejects(verifyXLayerDeployment(client, deployment, roles), /verification block changed/i);
  } finally {
    ledger.stop();
  }
});

test("the unsigned escrow transaction deploys the verified token, roles and circuit on Anvil", async () => {
  const ledger = await startChain();
  try {
    const infrastructure = {
      XLAYER_SETTLEMENT_TOKEN: ledger.token,
      TAPEOUT_PROCESSOR: ledger.processor,
      TAPEOUT_CIRCUIT_ID: ledger.circuitId,
    };
    const roles = { awarder: ledger.coordinator.address, verifier: ledger.verifier.address };
    await assert.rejects(prepareEscrowDeployment(ledger.publicClient, infrastructure, roles), /expected X Layer mainnet/i);
    const client = { ...ledger.publicClient, getChainId: async () => 196 };
    await assert.rejects(prepareEscrowDeployment(client, infrastructure, { ...roles, verifier: roles.awarder }), /separate.*addresses/i);
    await assert.rejects(prepareEscrowDeployment(client, { ...infrastructure, TAPEOUT_CIRCUIT_ID: 2n }, roles), /published TapeOut circuit/i);
    await assert.rejects(prepareEscrowDeployment(client, { ...infrastructure, XLAYER_SETTLEMENT_TOKEN: ledger.payer.address }, roles), /settlement token ERC-20 interface/i);

    const plan = await prepareEscrowDeployment(client, infrastructure, roles);
    assert.equal(plan.chainId, 196);
    assert.equal(plan.transaction.to, null);
    assert.equal(plan.transaction.value, "0x0");
    assert.equal(plan.netlistHash, ledger.policy.hash);
    assert.equal(plan.policyHash, ledger.policyHash);
    assert.equal((await ledger.publicClient.getBlock({ blockTag: "latest" })).hash, plan.blockHash);

    assert.equal(await ledger.publicClient.getChainId(), 31337);
    const wallet = createWalletClient({ chain: ledger.publicClient.chain, account: ledger.buyer, transport: http(ledger.rpcUrl) });
    const transaction = await wallet.sendTransaction({ data: plan.transaction.data, value: BigInt(plan.transaction.value) });
    const receipt = await ledger.publicClient.waitForTransactionReceipt({ hash: transaction });
    assert.equal(receipt.status, "success");
    assert.ok(receipt.contractAddress);
    const verified = await verifyXLayerDeployment(client, { ...infrastructure, XLAYER_ESCROW: receipt.contractAddress }, roles);
    assert.equal(verified.policyHash, plan.policyHash);
    assert.equal(verified.token, plan.token);
    assert.equal(verified.awarder, roles.awarder);
    assert.equal(verified.verifier, roles.verifier);

    const testnet = { ...ledger.publicClient, getChainId: async () => 1952 };
    await assert.rejects(prepareEscrowDeployment(testnet, infrastructure, roles), /expected X Layer mainnet.*1952/i);
    const testnetConfig = { ...infrastructure, XLAYER_NETWORK: "testnet" as const };
    await assert.rejects(prepareEscrowDeployment(client, testnetConfig, roles), /expected X Layer testnet.*196/i);
    const testnetPlan = await prepareEscrowDeployment(testnet, testnetConfig, roles);
    assert.equal(testnetPlan.chainId, 1952);
    assert.equal(testnetPlan.transaction.data, plan.transaction.data);
    const testnetDeployment = await verifyXLayerDeployment(testnet, { ...testnetConfig, XLAYER_ESCROW: receipt.contractAddress }, roles);
    assert.equal(testnetDeployment.chainId, 1952);
  } finally {
    ledger.stop();
  }
});

test("testnet preparation deploys a test token and evaluator matching the escrow policy", async () => {
  const ledger = await startChain();
  try {
    const mainnet = { ...ledger.publicClient, getChainId: async () => 196 };
    await assert.rejects(prepareTestnetContracts(mainnet, ledger.buyer.address, ledger.payer.address), /expected X Layer testnet.*196/i);
    const testnet = { ...ledger.publicClient, getChainId: async () => 1952 };
    const plan = await prepareTestnetContracts(testnet, ledger.buyer.address, ledger.payer.address);
    assert.equal(plan.chainId, 1952);
    assert.equal(plan.netlistHash, ledger.policy.hash);
    const wallet = createWalletClient({ chain: ledger.publicClient.chain, account: ledger.buyer, transport: http(ledger.rpcUrl) });
    async function deploy(transaction: typeof plan.transactions.settlementToken) {
      assert.equal(transaction.to, null);
      const hash = await wallet.sendTransaction({ data: transaction.data, value: BigInt(transaction.value) });
      const receipt = await ledger.publicClient.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      assert.ok(receipt.contractAddress);
      return receipt.contractAddress;
    }
    const token = await deploy(plan.transactions.settlementToken);
    const processor = await deploy(plan.transactions.circuitEvaluator);
    for (const [address, expected] of [[plan.buyer, 10_000_000_000n], [plan.payer, 20_000_000_000n]] as const) {
      assert.equal(await ledger.publicClient.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [address] }), expected);
    }
    const config = { XLAYER_NETWORK: "testnet", XLAYER_SETTLEMENT_TOKEN: token, TAPEOUT_PROCESSOR: processor,
      TAPEOUT_CIRCUIT_ID: BigInt(plan.circuitId) } as const;
    const roles = { awarder: ledger.coordinator.address, verifier: ledger.verifier.address };
    const escrowPlan = await prepareEscrowDeployment(testnet, config, roles);
    const escrow = await deploy(escrowPlan.transaction);
    const verified = await verifyXLayerDeployment(testnet, { ...config, XLAYER_ESCROW: escrow }, roles);
    assert.equal(verified.chainId, 1952);
    assert.equal(verified.tokenSymbol, "dUSD");
    assert.equal(verified.policyHash, escrowPlan.policyHash);
  } finally {
    ledger.stop();
  }
});

test("the deployment commands report missing public configuration without asking for private keys", () => {
  for (const command of ["verify-deployment", "prepare-escrow"]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/" + command + ".ts", import.meta.url))], {
      env: {}, encoding: "utf8", windowsHide: true,
    });
    assert.equal(result.status, 1, command);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /XLAYER_RPC_URL.*XLAYER_SETTLEMENT_TOKEN.*XLAYER_AWARDER.*XLAYER_VERIFIER/);
    assert.doesNotMatch(result.stderr, /PRIVATE_KEY|ACCESS_TOKEN/);
    if (command === "verify-deployment") assert.match(result.stderr, /\bXLAYER_ESCROW\b/);
    else assert.doesNotMatch(result.stderr, /\bXLAYER_ESCROW\b/);
  }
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
