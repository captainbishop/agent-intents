import { connectXLayerRpc, DeploymentCheckError, deploymentAddress, deploymentSchema, verifyXLayerDeployment } from "../web/lib/deployment.ts";

const verificationConfig = deploymentSchema.extend({
  XLAYER_AWARDER: deploymentAddress,
  XLAYER_VERIFIER: deploymentAddress,
});
const settings = verificationConfig.safeParse(process.env);
if (!settings.success) {
  const fields = settings.error.issues.map(({ path }) => path.join("."));
  console.error("Set valid deployment values for " + fields.join(", ") + ".");
  process.exitCode = 1;
} else {
  try {
    const { publicClient } = connectXLayerRpc(settings.data.XLAYER_RPC_URL);
    const { policy, blockNumber, circuitId, ...deployment } = await verifyXLayerDeployment(publicClient, settings.data, {
      awarder: settings.data.XLAYER_AWARDER, verifier: settings.data.XLAYER_VERIFIER,
    });
    console.log(JSON.stringify({
      ...deployment, blockNumber: blockNumber.toString(), circuitId: circuitId.toString(),
      netlistHash: policy.hash, gates: policy.gates,
    }, null, 2));
  } catch (error) {
    console.error(error instanceof DeploymentCheckError ? error.message : "The deployment check could not finish.");
    process.exitCode = 1;
  }
}
