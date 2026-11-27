import { compileContracts } from "./lib/compile-contracts.ts";

const contracts = ["IntentEscrow", "DemoDollar", "LocalTapeOutProcessor"];
const compiled = compileContracts();
if (process.argv.includes("--artifact")) {
  const escrow = compiled["IntentEscrow.sol"]?.IntentEscrow;
  if (!escrow?.evm.bytecode.object) throw new Error("Missing IntentEscrow bytecode.");
  console.log(JSON.stringify({ abi: escrow.abi, bytecode: "0x" + escrow.evm.bytecode.object }, null, 2));
} else {
  for (const name of contracts) {
    const bytecode = compiled[name + ".sol"]?.[name]?.evm.bytecode.object;
    if (!bytecode) throw new Error("Missing bytecode for " + name);
    console.log(name + " compiled (" + bytecode.length / 2 + " bytes).");
  }
}
