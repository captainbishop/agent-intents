import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Abi, Hex } from "viem";
import solc from "solc";
import { projectRoot } from "../../web/lib/repository.ts";

type Artifact = { abi: Abi; evm: { bytecode: { object: string } } };
let compilation: Record<string, Record<string, Artifact>> | undefined;

export function compileContracts() {
  if (compilation) return compilation;
  const files = ["DemoDollar", "LocalTapeOutProcessor", "IntentEscrow"];
  const sources = Object.fromEntries(files.map((file) => [
    file + ".sol", { content: readFileSync(join(projectRoot, "contracts", file + ".sol"), "utf8") },
  ]));
  const result = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources,
    settings: {
      evmVersion: "cancun",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  }), {
    import: (path: string) => {
      if (!path.startsWith("@openzeppelin/contracts/") || path.includes("..")) return { error: "Unknown Solidity import" };
      return { contents: readFileSync(join(projectRoot, "node_modules", path), "utf8") };
    },
  })) as { contracts: typeof compilation; errors?: { severity: string; formattedMessage: string }[] };
  const errors = result.errors?.filter((entry) => entry.severity === "error") ?? [];
  if (errors.length || !result.contracts) throw new Error(errors.map((entry) => entry.formattedMessage).join("\n"));
  compilation = result.contracts;
  return compilation;
}

export function compileArtifact(name: string) {
  const artifact = compileContracts()[name + ".sol"]?.[name];
  if (!artifact?.evm.bytecode.object) throw new Error("Missing bytecode for " + name + ".");
  return { abi: artifact.abi, bytecode: ("0x" + artifact.evm.bytecode.object) as Hex };
}
