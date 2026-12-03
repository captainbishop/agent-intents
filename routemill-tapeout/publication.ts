import { encodeFunctionData, parseAbi, toHex } from "viem";
import type { Address, PublicClient } from "viem";
import { checkXLayerBlock, deploymentAddress, DeploymentCheckError, readDeploymentValue, readXLayerBlock } from "../web/lib/deployment.ts";
import type { DeploymentReader } from "../web/lib/deployment.ts";
import { buildAcceptancePolicy } from "./policy.ts";

const publicationAbi = parseAbi([
  "function TAPEOUT_FEE() view returns (uint256)",
  "function transistors() view returns (address)",
  "function tapeout(bytes list, uint32 nIn, uint32 nOut) payable returns (uint256)",
]);
const inventoryAbi = parseAbi(["function balanceOf(address account, uint256 id) view returns (uint256)"]);
const nandTokenId = 0n;
type PublicationReader = DeploymentReader & Pick<PublicClient, "getBalance" | "simulateContract">;

export async function prepareTapeOutPublication(client: PublicationReader, processor: Address, publisher: Address) {
  const block = await readXLayerBlock(client);
  const { blockNumber } = block;
  const settings = { address: processor, abi: publicationAbi, blockNumber } as const;
  const [fee, rawGateContract, nativeBalance] = await readDeploymentValue("the TapeOut fee, gate contract and publisher balance", () => Promise.all([
    client.readContract({ ...settings, functionName: "TAPEOUT_FEE" }),
    client.readContract({ ...settings, functionName: "transistors" }),
    client.getBalance({ address: publisher, blockNumber }),
  ]));
  const gateContract = deploymentAddress.safeParse(rawGateContract);
  if (!gateContract.success) throw new DeploymentCheckError("The processor did not return a valid transistor contract address.");
  const gateBalance = await readDeploymentValue("the publisher's NAND inventory", () => client.readContract({
    address: gateContract.data, abi: inventoryAbi, functionName: "balanceOf", args: [publisher, nandTokenId], blockNumber,
  }));
  const policy = buildAcceptancePolicy();
  const required = BigInt(policy.gates);
  const missingGates = gateBalance < required ? required - gateBalance : 0n;
  const missingFee = nativeBalance < fee ? fee - nativeBalance : 0n;

  let transaction;
  if (!missingGates && !missingFee) {
    const call = { ...settings, functionName: "tapeout", args: [policy.netlist, policy.inputBits, policy.outputBits], value: fee } as const;
    await readDeploymentValue("a TapeOut publication preview for the publisher", () => client.simulateContract({ ...call, account: publisher }));
    transaction = { from: publisher, to: processor, value: toHex(fee), data: encodeFunctionData(call) };
  }
  await checkXLayerBlock(client, block);
  return {
    ...block, blockNumber: blockNumber.toString(), processor, publisher, gateContract: gateContract.data,
    netlistHash: policy.hash, gatesRequired: policy.gates, gatesOwned: gateBalance.toString(), gatesMissing: missingGates.toString(),
    feeWei: fee.toString(), publisherBalanceWei: nativeBalance.toString(), feeShortfallWei: missingFee.toString(),
    ready: transaction !== undefined, transaction,
  };
}
