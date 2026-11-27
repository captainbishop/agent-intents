import { compileArtifact, compileContracts } from "./lib/compile-contracts.ts";

const contracts = ["IntentEscrow", "DemoDollar", "LocalTapeOutProcessor"];
if (process.argv.includes("--artifact")) {
  console.log(JSON.stringify(compileArtifact("IntentEscrow"), null, 2));
} else {
  const compiled = compileContracts();
  for (const name of contracts) {
    const bytecode = compiled[name + ".sol"]?.[name]?.evm.bytecode.object;
    if (!bytecode) throw new Error("Missing bytecode for " + name);
    console.log(name + " compiled (" + bytecode.length / 2 + " bytes).");
  }
}
