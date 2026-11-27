import { encodeDeployData } from "viem";
import { verifyXLayerSettlement } from "../../web/lib/deployment.ts";
import type { DeploymentReader, DeploymentRoles, SettlementConfig } from "../../web/lib/deployment.ts";
import { compileArtifact } from "./compile-contracts.ts";

export async function prepareEscrowDeployment(client: DeploymentReader, config: SettlementConfig, roles: DeploymentRoles) {
  const { policy, blockNumber, circuitId, ...settlement } = await verifyXLayerSettlement(client, config, roles);
  const { token, processor, awarder, verifier } = settlement;
  const data = encodeDeployData({ ...compileArtifact("IntentEscrow"), args: [token, awarder, verifier, processor, circuitId, policy.hash] });
  return {
    ...settlement, blockNumber: blockNumber.toString(), circuitId: circuitId.toString(), netlistHash: policy.hash,
    transaction: { to: null, value: "0x0", data },
  };
}
