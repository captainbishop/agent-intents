import { z } from "zod";
import { A2aConnectionError, loadA2aProvider } from "../web/lib/a2a.ts";
import { ProviderHttpError } from "../web/lib/provider-http.ts";
import { capabilitySchema } from "../web/lib/work.ts";

async function main() {
  const [advertised, ...extra] = process.argv.slice(2);
  const capabilities = z.array(capabilitySchema).min(1).safeParse(advertised?.split(","));
  if (!capabilities.success || extra.length) {
    throw new A2aConnectionError("Pass the same comma-separated capability IDs as the solver, such as data.extract.json.");
  }
  const file = process.env.SOLVER_A2A_FILE;
  if (!file) throw new A2aConnectionError("Set SOLVER_A2A_FILE to your private provider configuration file.");
  const provider = await loadA2aProvider(file, [...new Set(capabilities.data)], process.env.SOLVER_A2A_TOKEN);
  const { protocol } = await provider.checkConnection();
  console.log("A2A " + protocol + " Agent Card and task lookup verified.");
}

await main().catch((error: unknown) => {
  if (error instanceof ProviderHttpError && [401, 403].includes(error.status)) {
    console.error(error.message + " Check the provider's bearer token and permissions.");
  } else if (error instanceof A2aConnectionError || error instanceof ProviderHttpError) {
    console.error(error.message);
  } else {
    console.error("Could not check the provider. Check that the Agent Card and task endpoint are reachable and return JSON.");
  }
  process.exitCode = 1;
});
