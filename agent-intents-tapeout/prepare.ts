import { z } from "zod";
import { connectXLayerRpc, deploymentAddress, DeploymentCheckError, settlementSchema } from "../web/lib/deployment.ts";
import { prepareTapeOutPublication } from "./publication.ts";

const settings = z.object({
  XLAYER_NETWORK: z.literal("mainnet").optional(),
  XLAYER_RPC_URL: settlementSchema.shape.XLAYER_RPC_URL,
  TAPEOUT_PROCESSOR: deploymentAddress,
  TAPEOUT_PUBLISHER: deploymentAddress,
}).safeParse(process.env);
if (!settings.success) {
  const fields = settings.error.issues.map(({ path }) => path.join("."));
  console.error("Set valid publication values for " + fields.join(", ") + ".");
  process.exitCode = 1;
} else {
  try {
    const config = settings.data;
    const { publicClient } = connectXLayerRpc(config.XLAYER_RPC_URL);
    const plan = await prepareTapeOutPublication(publicClient, config.TAPEOUT_PROCESSOR, config.TAPEOUT_PUBLISHER);
    console.log(JSON.stringify(plan, null, 2));
    if (!plan.ready) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof DeploymentCheckError ? error.message : "The TapeOut publication could not be prepared.");
    process.exitCode = 1;
  }
}
