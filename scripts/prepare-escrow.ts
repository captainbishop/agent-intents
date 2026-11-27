import { connectXLayerRpc, DeploymentCheckError, deploymentRolesSchema, settlementSchema } from "../web/lib/deployment.ts";
import { prepareEscrowDeployment } from "./lib/prepare-escrow.ts";

const settings = settlementSchema.extend(deploymentRolesSchema.shape).safeParse(process.env);
if (!settings.success) {
  const fields = settings.error.issues.map(({ path }) => path.join("."));
  console.error("Set valid settlement values for " + fields.join(", ") + ".");
  process.exitCode = 1;
} else {
  try {
    const config = settings.data;
    const { publicClient } = connectXLayerRpc(config.XLAYER_RPC_URL, config.XLAYER_NETWORK);
    const plan = await prepareEscrowDeployment(publicClient, config, { awarder: config.XLAYER_AWARDER, verifier: config.XLAYER_VERIFIER });
    console.log(JSON.stringify(plan, null, 2));
  } catch (error) {
    console.error(error instanceof DeploymentCheckError ? error.message : "The escrow deployment could not be prepared.");
    process.exitCode = 1;
  }
}
