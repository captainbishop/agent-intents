import { z } from "zod";
import { connectXLayerRpc, deploymentAddress, DeploymentCheckError, settlementSchema } from "../web/lib/deployment.ts";
import { xLayerNetworks } from "../web/lib/xlayer-rpc.ts";
import { prepareTestnetContracts } from "./lib/prepare-testnet.ts";

const settings = z.object({
  XLAYER_NETWORK: z.literal("testnet").optional(),
  XLAYER_RPC_URL: settlementSchema.shape.XLAYER_RPC_URL.default(xLayerNetworks.testnet.rpcUrl),
  XLAYER_TESTNET_BUYER: deploymentAddress,
  XLAYER_TESTNET_PAYER: deploymentAddress,
}).safeParse(process.env);

if (!settings.success) {
  const fields = settings.error.issues.map(({ path }) => path.join("."));
  console.error("Set valid testnet values for " + fields.join(", ") + ".");
  process.exitCode = 1;
} else {
  try {
    const config = settings.data;
    const { publicClient } = connectXLayerRpc(config.XLAYER_RPC_URL, "testnet");
    const plan = await prepareTestnetContracts(publicClient, config.XLAYER_TESTNET_BUYER, config.XLAYER_TESTNET_PAYER);
    console.log(JSON.stringify(plan, null, 2));
  } catch (error) {
    console.error(error instanceof DeploymentCheckError ? error.message : "The testnet contracts could not be prepared.");
    process.exitCode = 1;
  }
}
