import type { Hex } from "viem";
import { bytesToHex, keccak256 } from "viem";

export function buildAcceptancePolicy() {
  const records: number[] = [];
  const nand = (left: number, right: number) => {
    const signal = 66 + records.length / 7;
    records.push(0, left >>> 16, (left >>> 8) & 255, left & 255, right >>> 16, (right >>> 8) & 255, right & 255);
    return signal;
  };

  // Signals 2–33 and 34–65 are the expected and observed values, low bit first.
  let equal = 1;
  for (let i = 0; i < 32; i++) {
    const left = 2 + i;
    const right = 34 + i;
    const common = nand(left, right);
    const different = nand(nand(left, common), nand(right, common));
    const bitMatches = nand(different, different);
    const notEqual = nand(equal, bitMatches);
    equal = nand(notEqual, notEqual);
  }
  const netlist = bytesToHex(Uint8Array.from(records));
  return { netlist, hash: keccak256(netlist), inputBits: 64, outputBits: 1, gates: records.length / 7 };
}

export function policyInput(expectedValue: number, actualValue: number): Hex {
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, expectedValue, true);
  view.setUint32(4, actualValue, true);
  return bytesToHex(bytes);
}

export function evaluateLocalNetlist(netlist: Hex, inputs: Hex, inputBits: number, outputBits: number): Hex {
  const gates = Buffer.from(netlist.slice(2), "hex");
  const packed = Buffer.from(inputs.slice(2), "hex");
  if (gates.length % 7 || gates.length / 7 < outputBits || inputBits > 512 || gates.length > 16000) {
    throw new Error("Unsupported netlist dimensions");
  }
  const signals = new Uint8Array(2 + inputBits + gates.length / 7);
  signals[1] = 1;
  for (let bit = 0; bit < inputBits; bit++) signals[bit + 2] = ((packed[bit >>> 3] ?? 0) >>> (bit % 8)) & 1;
  for (let offset = 0; offset < gates.length; offset += 7) {
    const index = 2 + inputBits + offset / 7;
    const left = gates.readUIntBE(offset + 1, 3);
    const right = gates.readUIntBE(offset + 4, 3);
    if (gates[offset] !== 0 || left >= index || right >= index) throw new Error("Unsupported TapeOut gate");
    signals[index] = 1 - (signals[left] & signals[right]);
  }
  const output = new Uint8Array(Math.ceil(outputBits / 8));
  for (let bit = 0; bit < outputBits; bit++) {
    output[bit >>> 3] |= signals[signals.length - outputBits + bit] << (bit % 8);
  }
  return bytesToHex(output);
}
