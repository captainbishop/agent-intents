import assert from "node:assert/strict";
import { isAddress, keccak256, parseAbi } from "viem";
import { buildAcceptancePolicy, evaluateLocalNetlist, policyInput } from "./policy.ts";
import { checkXLayerBlock, connectXLayerRpc, readDeploymentValue, readXLayerBlock } from "../web/lib/deployment.ts";
import { xLayerNetworkSchema, xLayerNetworks } from "../web/lib/xlayer-rpc.ts";

const policy = buildAcceptancePolicy();
if (process.argv.includes("--emit")) {
  console.log(JSON.stringify(policy, null, 2));
} else {
  const reference = process.argv.includes("--reference");
  const processor = reference ? "0x3219771F4934e4B93e06F971fB491B3b472Ef089" : process.env.TAPEOUT_PROCESSOR;
  const circuitId = reference ? "1" : process.env.TAPEOUT_CIRCUIT_ID;
  if (!processor || !isAddress(processor) || !circuitId || !/^[1-9]\d*$/.test(circuitId)) {
    throw new Error("Set TAPEOUT_PROCESSOR and TAPEOUT_CIRCUIT_ID for the published acceptance policy. Use --emit to print the netlist.");
  }
  const network = xLayerNetworkSchema.parse(process.env.XLAYER_NETWORK);
  if (reference && network !== "mainnet") throw new Error("The reference circuit is on X Layer mainnet.");
  const profile = xLayerNetworks[network];
  const { publicClient: client } = connectXLayerRpc(process.env.XLAYER_RPC_URL ?? profile.rpcUrl, network);
  const abi = parseAbi([
    "function circuitInfo(uint256 id) view returns (uint32, uint32, uint32, uint32)",
    "function netlist(uint256 id) view returns (bytes)",
    "function eval(uint256 id, bytes inputs) view returns (bytes)",
  ]);
  const id = BigInt(circuitId);
  const block = await readXLayerBlock(client, network);
  const { blockNumber } = block;
  const call = { address: processor, abi, blockNumber } as const;

  const info = await readDeploymentValue("the circuit metadata", () => client.readContract({ ...call, functionName: "circuitInfo", args: [id] }));
  const netlist = await readDeploymentValue("the circuit netlist", () => client.readContract({ ...call, functionName: "netlist", args: [id] }));
  if (reference) {
    assert.deepEqual(info, [8, 2, 0, 45], "Reference circuit metadata");
    const cases = ["0x00", "0x01", "0x08", "0x12", "0x3f", "0x80", "0xba", "0xff"] as const;
    for (const input of cases) {
      const onchain = await readDeploymentValue("the reference circuit output", () => client.readContract({ ...call, functionName: "eval", args: [id, input] }));
      assert.equal(onchain, evaluateLocalNetlist(netlist, input, info[0], info[1]));
    }
    await checkXLayerBlock(client, block);
    console.log("Matched " + cases.length + " X Layer reference vectors at block " + blockNumber + " for " + processor + " circuit #" + id);
  } else {
    assert.deepEqual(info, [64, 1, 0, policy.gates], "Circuit metadata");
    assert.equal(keccak256(netlist), policy.hash, "Published netlist matches the tested acceptance policy");
    for (const [expected, actual, output] of [
      [12500, 12500, "0x01"],
      [12500, 11750, "0x00"],
      [0xffffffff, 0xffffffff, "0x01"],
      [0xffffffff, 0x7fffffff, "0x00"],
    ] as const) {
      const value = await readDeploymentValue("the acceptance circuit output", () => client.readContract({ ...call, functionName: "eval", args: [id, policyInput(expected, actual)] }));
      assert.equal(value, output);
    }
    await checkXLayerBlock(client, block);
    console.log("Verified 4 vectors on " + profile.network + " at block " + blockNumber + " for " + processor + " circuit #" + id);
  }
}
