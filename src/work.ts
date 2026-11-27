import { encodeAbiParameters, keccak256, stringToHex } from "viem";
import type { Address, Hex } from "viem";
import { z } from "zod";
import { checkReport, commissionWorkSchema, expectedReport, extraCapabilities, needsReview, reportSchema,
  solveReport, templateWorkSchema } from "./catalog.ts";

export const invoiceCapability = "invoice.reconcile";
export const extractCapability = "data.extract.json";
export const expressionCapability = "code.implement.expression";
export const capabilities = [invoiceCapability, extractCapability, expressionCapability, ...extraCapabilities] as const;
export const capabilitySchema = z.enum(capabilities);
export type Capability = typeof capabilities[number];

export const invoice = { reference: "INV-2048", vendor: "Northstar Studio", expected: "125.00", expectedCents: 12500 };
const boundedInteger = z.number().int().min(-1_000_000).max(1_000_000);
const validText = (value: string) => value.isWellFormed();
const fields = z.object({
  project: z.string().min(1).max(120).refine(validText),
  release: z.string().min(1).max(120).refine(validText),
  owner: z.string().min(1).max(120).refine(validText),
}).strict();
const instructions = z.array(z.discriminatedUnion("op", [
  z.object({ op: z.literal("constant"), value: boundedInteger }).strict(),
  z.object({ op: z.enum(["input", "add", "multiply", "subtract", "absolute"]) }).strict(),
])).min(1).max(24);
export const artifactSchema = z.union([
  z.object({ kind: z.literal("fields"), fields }).strict(),
  z.object({ kind: z.literal("program"), instructions }).strict(),
  reportSchema,
]);

export type Artifact = z.infer<typeof artifactSchema>;
export type WorkCheck = {
  label: string; passed: boolean; input?: number; expected?: number; observed?: number;
};
type Program = z.infer<typeof instructions>;
type Fields = z.infer<typeof fields>;

export const scenarioSchema = z.enum(["matched", "short"]);
export const workRequestSchema = z.union([
  z.discriminatedUnion("capability", [
  z.object({ capability: z.literal(invoiceCapability), scenario: scenarioSchema }).strict(),
  z.object({ capability: z.literal(extractCapability), document: z.string().min(1).max(1500).refine(validText) }).strict(),
  z.object({
    capability: z.literal(expressionCapability), brief: z.string().trim().min(1).max(250).refine(validText),
    cases: z.array(z.object({ input: boundedInteger, expected: boundedInteger }).strict()).min(2).max(12)
      .refine((cases) => new Set(cases.map(({ input }) => input)).size === cases.length, "Use a different input for each test."),
  }).strict(),
  ]),
  templateWorkSchema,
  commissionWorkSchema,
]);
export type WorkRequest = z.infer<typeof workRequestSchema>;
type InvoiceRequest = Extract<WorkRequest, { capability: typeof invoiceCapability }>;
export type Work = (InvoiceRequest & { recipient: Address }) | Exclude<WorkRequest, InvoiceRequest>;
type ExpressionWork = Extract<Work, { capability: typeof expressionCapability }>;

export const sampleWork = {
  [extractCapability]: "Project: Nightwatch\nRelease: 2.4\nOwner: Platform\nNotes: Start with the staging group.",
  [expressionCapability]: {
    brief: "Return twice the absolute value of the input.",
    cases: [{ input: -3, expected: 6 }, { input: 0, expected: 0 }, { input: 4, expected: 8 }],
  },
};

const fieldNames = ["project", "release", "owner"] as const;
function sourceFields(document: string): Partial<Fields> {
  const lines = document.split(/\r?\n/);
  const output: Partial<Fields> = {};
  for (const name of fieldNames) {
    const label = new RegExp("^\\s*" + name + "\\s*:\\s*(.+?)\\s*$", "i");
    const matches = lines.flatMap((line) => {
      const value = label.exec(line)?.[1]?.trim();
      return value ? [value] : [];
    });
    if (matches.length === 1 && matches[0].length <= 120) output[name] = matches[0];
  }
  return output;
}

export function validWork(request: WorkRequest) {
  return request.capability !== extractCapability || fields.safeParse(sourceFields(request.document)).success;
}

export function requiredReview(work: Work) {
  return "source" in work && needsReview(work);
}

function evaluate(program: Program, input: number): number | undefined {
  const stack: number[] = [];
  for (const instruction of program) {
    if (instruction.op === "input") { stack.push(input); continue; }
    if (instruction.op === "constant") { stack.push(instruction.value); continue; }
    const right = stack.pop();
    if (right === undefined) return;
    if (instruction.op === "absolute") { stack.push(Math.abs(right)); continue; }
    const left = stack.pop();
    if (left === undefined) return;
    const result = instruction.op === "add" ? left + right :
      instruction.op === "subtract" ? left - right : left * right;
    if (!Number.isSafeInteger(result)) return;
    stack.push(result);
  }
  return stack.length === 1 ? stack[0] : undefined;
}

export function targetValue(work: Work) {
  if (work.capability === invoiceCapability) return invoice.expectedCents;
  if (work.capability === extractCapability) return 0b111;
  if ("source" in work) {
    if (needsReview(work)) return 1;
    const expected = expectedReport(work);
    if (!expected) throw new Error("The template inputs are invalid.");
    return expected.length + 1;
  }
  return work.cases.length;
}

export function workCommitment(work: Work): Hex {
  const capability = keccak256(stringToHex(work.capability));
  if (work.capability === invoiceCapability) {
    return keccak256(encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "uint32" }, { type: "string" }, { type: "string" }],
      [capability, work.recipient, targetValue(work), invoice.reference, work.scenario],
    ));
  }
  if (work.capability === extractCapability) {
    return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "string" }], [capability, work.document]));
  }
  if ("source" in work) {
    return keccak256(encodeAbiParameters(
      [{ type: "bytes32" }, { type: "string" }, { type: "string[]" }],
      [capability, work.source, work.checklist ?? []],
    ));
  }
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "string" }, { type: "int32[]" }, { type: "int32[]" }],
    [capability, work.brief, work.cases.map(({ input }) => input), work.cases.map(({ expected }) => expected)],
  ));
}

const opCodes = { input: 0, constant: 1, add: 2, multiply: 3, subtract: 4, absolute: 5 } as const;
export function identifyArtifact(intentId: Hex, artifact: Artifact): Hex {
  const content = artifact.kind === "fields" ? encodeAbiParameters(
    [{ type: "string" }, { type: "string" }, { type: "string" }],
    [artifact.fields.project, artifact.fields.release, artifact.fields.owner],
  ) : artifact.kind === "report" ? encodeAbiParameters(
    [{ type: "string[]" }, { type: "string[]" }],
    [artifact.rows.map(({ label }) => label), artifact.rows.map(({ value }) => value)],
  ) : encodeAbiParameters(
    [{ type: "uint8[]" }, { type: "int32[]" }],
    [artifact.instructions.map(({ op }) => opCodes[op]),
      artifact.instructions.filter((step) => step.op === "constant").map((step) => step.value)],
  );
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "string" }, { type: "bytes32" }],
    [intentId, artifact.kind, keccak256(content)]));
}

export function checkArtifact(work: Work, artifact: Artifact) {
  if ("source" in work && artifact.kind === "report") return checkReport(work, artifact);
  if (work.capability === extractCapability && artifact.kind === "fields") {
    const reference = sourceFields(work.document);
    const checks = fieldNames.map((name) => ({ label: name, passed: reference[name] === artifact.fields[name] }));
    return { value: checks.reduce((mask, check, i) => mask | (check.passed ? 1 << i : 0), 0), checks };
  }
  if (work.capability === expressionCapability && artifact.kind === "program") {
    const checks = work.cases.map(({ input, expected }) => {
      const observed = evaluate(artifact.instructions, input);
      return { label: "Input " + input, input, expected, observed, passed: observed === expected };
    });
    return { value: checks.filter(({ passed }) => passed).length, checks };
  }
}

export function acceptsArtifact(work: Work, artifact: Artifact) {
  return requiredReview(work) ? artifact.kind === "report" : checkArtifact(work, artifact) !== undefined;
}

function solveExpression(work: ExpressionWork): Program | undefined {
  const bases: Program[] = [
    [{ op: "input" }],
    [{ op: "input" }, { op: "absolute" }],
    [{ op: "input" }, { op: "input" }, { op: "multiply" }],
  ];
  const fits = (program: Program) => work.cases.every(({ input, expected }) => evaluate(program, input) === expected);
  const first = work.cases[0];
  if (work.cases.every(({ expected }) => expected === first.expected)) return [{ op: "constant", value: first.expected }];
  for (const base of bases) {
    const anchor = evaluate(base, first.input);
    const next = work.cases.find(({ input }) => evaluate(base, input) !== anchor);
    if (anchor === undefined || !next) continue;
    const nextValue = evaluate(base, next.input);
    if (nextValue === undefined) continue;
    const factor = (next.expected - first.expected) / (nextValue - anchor);
    const offset = first.expected - factor * anchor;
    if (!boundedInteger.safeParse(factor).success || !boundedInteger.safeParse(offset).success) continue;
    const program: Program = [...base];
    if (factor !== 1) program.push({ op: "constant", value: factor }, { op: "multiply" });
    if (offset !== 0) program.push({ op: "constant", value: offset }, { op: "add" });
    if (fits(program)) return program;
  }
}

export function solveArtifact(work: Work): Artifact | undefined {
  if ("source" in work) return solveReport(work);
  if (work.capability === extractCapability) {
    const parsed = fields.safeParse(sourceFields(work.document));
    if (parsed.success) return { kind: "fields", fields: parsed.data };
  }
  if (work.capability === expressionCapability) {
    const program = solveExpression(work);
    if (program) return { kind: "program", instructions: program };
  }
}
