import { encodeDeployData } from "viem";
import type { Address } from "viem";
import { buildAcceptancePolicy } from "../../agent-intents-tapeout/policy.ts";
import { checkXLayerBlock, readXLayerBlock } from "../../web/lib/deployment.ts";
import type { DeploymentReader } from "../../web/lib/deployment.ts";
import { compileArtifact } from "./compile-contracts.ts";

export async function prepareTestnetContracts(client: Pick<DeploymentReader, "getChainId" | "getBlock">, buyer: Address, payer: Address) {
  const block = await readXLayerBlock(client, "testnet");
  const policy = buildAcceptancePolicy();
  const tokenData = encodeDeployData({ ...compileArtifact("DemoDollar"), args: [buyer, payer] });
  const evaluatorData = encodeDeployData({ ...compileArtifact("LocalTapeOutProcessor"), args: [policy.netlist] });
  await checkXLayerBlock(client, block);
  return {
    ...block, blockNumber: block.blockNumber.toString(), buyer, payer, circuitId: "1", netlistHash: policy.hash,
    transactions: {
      settlementToken: { to: null, value: "0x0", data: tokenData },
      circuitEvaluator: { to: null, value: "0x0", data: evaluatorData },
    },
  };
}
