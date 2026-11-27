import { z } from "zod";

export const categoryList = [
  { id: "research", label: "Research and knowledge", examples: "Search, fact checking, evidence synthesis, knowledge management" },
  { id: "data", label: "Data and analytics", examples: "Extraction, cleaning, transformation, analysis, reporting" },
  { id: "engineering", label: "Software and engineering", examples: "Implementation, debugging, migrations, testing, technical design" },
  { id: "communication", label: "Writing and communication", examples: "Drafting, editing, translation, outreach, meeting summaries" },
  { id: "media", label: "Creative and media", examples: "Design briefs, images, audio, video, interactive assets" },
  { id: "planning", label: "Planning and coordination", examples: "Scheduling, logistics, travel planning, resource allocation" },
  { id: "operations", label: "Operations and commerce", examples: "Records, purchasing, inventory, business workflows, authorized actions" },
  { id: "finance", label: "Finance and onchain", examples: "Reconciliation, accounting, payment checks, portfolio analysis, onchain receipts" },
  { id: "support", label: "Support and service", examples: "Triage, onboarding, troubleshooting, CRM and service workflows" },
  { id: "monitoring", label: "Monitoring and quality", examples: "Alerts, anomaly triage, QA, compliance checks, status reports" },
  { id: "learning", label: "Learning and coaching", examples: "Tutoring, feedback, exercises, training, assessment" },
  { id: "analysis", label: "Decision support and advice", examples: "Compare options, evaluate proposals, model trade-offs, draft recommendations" },
] as const;

export type Category = typeof categoryList[number]["id"];
export type Acceptance = "deterministic" | "review";

const boundedText = (max: number) => z.string().trim().min(1).max(max).refine((value) => value.isWellFormed());
const label = boundedText(80);
const number = z.number().int().min(0).max(1_000_000);
const criteriaSchema = z.array(label).min(1).max(8);
const row = z.object({ label, value: boundedText(600) }).strict();
export const reportSchema = z.object({ kind: z.literal("report"), rows: z.array(row).min(1).max(12) })
  .strict().refine(({ rows }) => new Set(rows.map(({ label }) => label)).size === rows.length);
export type Report = z.infer<typeof reportSchema>;
type Rows = Report["rows"];
type Template = {
  category: Category; title: string; description: string; rule: string;
  acceptance: Acceptance; sample: object; read(source: string): Rows | undefined;
};

function template<T extends z.ZodType<object>>(
  description: Omit<Template, "sample" | "read"> & { sample: z.input<T> },
  input: T,
  run: (value: z.output<T>) => Rows,
): Template {
  return {
    ...description,
    sample: input.parse(description.sample),
    read(source) {
      try {
        const value: unknown = JSON.parse(source);
        const parsed = input.safeParse(value);
        return parsed.success ? run(parsed.data) : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

const cell = (label: string, value: string | number) => ({ label, value: String(value) });
const datedFact = z.object({ source: label, observation: boundedText(200) }).strict();
const unique = <T>(items: T[]) => new Set(items).size === items.length;
const facts = z.array(datedFact).min(1).max(5).refine((items) => unique(items.map(({ source }) => source)));

function mergeWindows(windows: [number, number][]) {
  const merged: [number, number][] = [];
  for (const [start, end] of windows.slice().sort((first, second) => first[0] - second[0])) {
    const previous = merged.at(-1);
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const templates = {
  "research.evidence": template({
    category: "research", title: "Compile a source-backed brief",
    description: "Build an evidence brief from supplied source records.",
    rule: "Include every source ID and its observed finding.",
    acceptance: "deterministic",
    sample: { sources: [
      { source: "Study A", observation: "Activation increased from 58% to 66%." },
      { source: "Study B", observation: "Support volume stayed within the expected range." },
    ] },
  }, z.object({ sources: facts }).strict(), ({ sources }) =>
    sources.map(({ source, observation }) => cell(source, observation))),

  "communication.draft": template({
    category: "communication", title: "Draft a stakeholder update",
    description: "Ask an agent to draft a message from your facts.",
    rule: "You review the wording, audience, and checklist before payout.",
    acceptance: "review",
    sample: { audience: "Beta customers", topic: "Release 2.4 is available on Tuesday.",
      nextStep: "Reply with feedback by Friday." },
  }, z.object({ audience: label, topic: boundedText(180), nextStep: boundedText(180) }).strict(),
  ({ audience, topic, nextStep }) => [cell("Audience", audience), cell("Message",
    "Hello " + audience + ",\n\n" + topic + "\n\n" + nextStep + "\n\nThank you.")]),

  "media.storyboard": template({
    category: "media", title: "Create a storyboard",
    description: "Commission a shot list for a short creative brief.",
    rule: "You review the shot choices and fit to the brief before payout.",
    acceptance: "review",
    sample: { theme: "A neighborhood bakery at dawn", audience: "Local customers",
      callToAction: "Visit for the weekend special." },
  }, z.object({ theme: label, audience: label, callToAction: boundedText(150) }).strict(),
  ({ theme, audience, callToAction }) => [
    cell("Audience", audience), cell("Opening", "Wide establishing shot: " + theme + "."),
    cell("Middle", "Cut to three close-ups that show the process and people behind the scene."),
    cell("End card", callToAction),
  ]),

  "planning.schedule": template({
    category: "planning", title: "Find a meeting slot",
    description: "Find the earliest overlap in two calendars.",
    rule: "Return the earliest shared slot that fits the signed duration.",
    acceptance: "deterministic",
    sample: { durationMinutes: 30, first: [[540, 655], [780, 900]], second: [[630, 680], [810, 870]] },
  }, z.object({
    durationMinutes: number.min(1).max(180),
    first: z.array(z.tuple([number.max(1440), number.max(1440)])).min(1).max(8),
    second: z.array(z.tuple([number.max(1440), number.max(1440)])).min(1).max(8),
  }).strict().refine(({ first, second }) => [...first, ...second].every(([start, end]) => start < end)),
  ({ first, second, durationMinutes }) => {
    const otherCalendar = mergeWindows(second);
    const starts = mergeWindows(first).flatMap(([a, b]) => otherCalendar.flatMap(([c, d]) => {
      const start = Math.max(a, c);
      return Math.min(b, d) - start >= durationMinutes ? [start] : [];
    })).sort((a, b) => a - b);
    const start = starts[0];
    if (start === undefined) return [cell("Availability", "No shared slot")];
    const clock = (minutes: number) => String(Math.floor(minutes / 60)).padStart(2, "0") + ":" +
      String(minutes % 60).padStart(2, "0");
    return [cell("Start", clock(start)), cell("End", clock(start + durationMinutes))];
  }),

  "operations.reserve": template({
    category: "operations", title: "Prepare an inventory reservation",
    description: "Calculate a proposed stock change from an inventory record.",
    rule: "Respect the stock and preserve the minimum quantity.",
    acceptance: "deterministic",
    sample: { sku: "BOX-042", available: 85, requested: 30, minimum: 20 },
  }, z.object({ sku: label, available: number, requested: number.min(1), minimum: number }).strict(),
  ({ sku, available, requested, minimum }) => {
    const approved = available - requested >= minimum;
    return [
      cell("SKU", sku), cell("Reservation", approved ? "Can reserve" : "Insufficient available stock"),
      cell("Quantity to reserve", approved ? requested : 0), cell("Projected remaining", approved ? available - requested : available),
    ];
  }),

  "support.route": template({
    category: "support", title: "Route a support request",
    description: "Triage a service ticket into the right queue.",
    rule: "Queue and priority must follow the agreed ticket routing rules.",
    acceptance: "deterministic",
    sample: { issue: "access", serviceBlocked: true, request: "The new team member cannot sign in." },
  }, z.object({ issue: z.enum(["access", "billing", "bug", "general"]), serviceBlocked: z.boolean(),
    request: boundedText(240) }).strict(),
  ({ issue, serviceBlocked }) => [
    cell("Queue", { access: "Account access", billing: "Billing", bug: "Engineering support", general: "General support" }[issue]),
    cell("Priority", serviceBlocked ? "Urgent" : "Standard"),
    cell("Follow-up", serviceBlocked ? "Escalate to the owning team" : "Confirm receipt and request details"),
  ]),

  "monitoring.alert": template({
    category: "monitoring", title: "Triage a metric snapshot",
    description: "Classify supplied measurements against a threshold.",
    rule: "Identify every threshold breach and derive the correct status.",
    acceptance: "deterministic",
    sample: { metric: "Response time", threshold: 220, readings: [168, 195, 251, 210, 282] },
  }, z.object({ metric: label, threshold: number, readings: z.array(number).min(1).max(10) }).strict(),
  ({ metric, threshold, readings }) => {
    const breaches = readings.flatMap((value, i) => value > threshold ? [String(i + 1)] : []);
    return [cell("Metric", metric), cell("Status", breaches.length ? "Alert" : "Normal"),
      cell("Breaching samples", breaches.join(", ") || "None"), cell("Peak", Math.max(...readings))];
  }),

  "learning.practice": template({
    category: "learning", title: "Prepare a practice exercise",
    description: "Ask for an exercise with feedback for a learning goal.",
    rule: "You review the level, question, and feedback before payout.",
    acceptance: "review",
    sample: { topic: "Identify strong evidence", level: "Beginner",
      example: "Compare a customer quote with a measured change in activation." },
  }, z.object({ topic: label, level: label, example: boundedText(200) }).strict(),
  ({ topic, level, example }) => [
    cell("Level", level), cell("Prompt", topic + ". " + example + " Which evidence better supports the claim, and why?"),
    cell("Feedback", "Check whether the answer links evidence directly to the claim and explains the limitations of each example."),
  ]),

  "analysis.compare": template({
    category: "analysis", title: "Compare options within a budget",
    description: "Rank a set of options against a cost cap and benefit score.",
    rule: "Exclude options over budget, then rank by benefit and lower cost.",
    acceptance: "deterministic",
    sample: { budget: 100, options: [
      { name: "Starter", cost: 40, benefit: 60 }, { name: "Standard", cost: 80, benefit: 85 },
      { name: "Premium", cost: 120, benefit: 98 },
    ] },
  }, z.object({
    budget: number,
    options: z.array(z.object({ name: label, cost: number, benefit: number.max(100) }).strict())
      .min(1).max(8).refine((items) => unique(items.map(({ name }) => name))),
  }).strict(),
  ({ budget, options }) => {
    const eligible = options.filter(({ cost }) => cost <= budget).sort((a, b) =>
      b.benefit - a.benefit || a.cost - b.cost || (a.name < b.name ? -1 : Number(a.name > b.name)));
    return [cell("Recommendation", eligible[0]?.name ?? "No option fits the budget"),
      ...eligible.map(({ name }, index) => cell("Rank " + (index + 1), name)),
      cell("Eligible options", eligible.length)];
  }),
} as const satisfies Record<string, Template>;

export type TemplateId = keyof typeof templates;
export type CommissionId = `commission.${Category}`;
const templateIds = Object.keys(templates) as TemplateId[];
const commissionIds = categoryList.map(({ id }): CommissionId => `commission.${id}`);
export const extraCapabilities = [...templateIds, ...commissionIds];
export const demoCapabilities = templateIds;
export type ExtraCapability = typeof extraCapabilities[number];
function isTemplate(id: ExtraCapability): id is TemplateId { return Object.hasOwn(templates, id); }

export const templateWorkSchema = z.object({
  capability: z.enum(templateIds), source: boundedText(5500), checklist: criteriaSchema.optional(),
}).strict().superRefine((work, context) => {
  const definition = templates[work.capability];
  if (!definition.read(work.source)) context.addIssue({ code: "custom", path: ["source"], message: "The inputs do not match this task's template." });
  if (Boolean(work.checklist) !== (definition.acceptance === "review")) {
    context.addIssue({ code: "custom", path: ["checklist"], message: "Provide a checklist for buyer review only." });
  }
});
export const commissionWorkSchema = z.object({
  capability: z.enum(commissionIds), source: boundedText(5500), checklist: criteriaSchema,
}).strict();
export type CatalogWork = z.infer<typeof templateWorkSchema> | z.infer<typeof commissionWorkSchema>;

export const initialCapabilities = {
  "invoice.reconcile": {
    category: "finance", title: "Reconcile a payment", description: "Verify an ERC-20 receipt against an invoice.",
    rule: "Payment amount must equal the invoice total.", acceptance: "deterministic",
  },
  "data.extract.json": {
    category: "data", title: "Extract document fields", description: "Turn a source document into JSON.",
    rule: "All three fields must match the source text.", acceptance: "deterministic",
  },
  "code.implement.expression": {
    category: "engineering", title: "Implement a tested formula", description: "Deliver an expression that passes tests.",
    rule: "The expression must return the expected result for every test.", acceptance: "deterministic",
  },
} as const;

export const catalog = [
  ...Object.entries(initialCapabilities).map(([id, definition]) => ({ id, ...definition, input: "existing" })),
  ...templateIds.map((id) => {
    const { read: _read, ...definition } = templates[id];
    return { id, ...definition, input: "template" };
  }),
  ...categoryList.map(({ id }) => ({
    id: `commission.${id}`, category: id, title: "Custom brief", input: "brief",
    description: "Commission a deliverable from a specialist using your own brief.",
    rule: "The buyer decides whether the result meets the signed checklist.", acceptance: "review",
  })),
];

export const defaultChecklist = ["The result addresses the full brief.", "The deliverable can be used as provided."];

export function needsReview(work: CatalogWork) {
  return !isTemplate(work.capability) || templates[work.capability].acceptance === "review";
}
export function expectedReport(work: CatalogWork) {
  if (isTemplate(work.capability)) return templates[work.capability].read(work.source);
}
export function solveReport(work: CatalogWork): Report | undefined {
  const rows = expectedReport(work);
  if (!rows) return;
  const parsed = reportSchema.safeParse({ kind: "report", rows });
  return parsed.success ? parsed.data : undefined;
}

export function checkReport(work: CatalogWork, report: Report) {
  const expected = expectedReport(work);
  if (!expected || needsReview(work)) return;
  const actual = new Map(report.rows.map(({ label, value }) => [label, value]));
  const labels = new Set(expected.map(({ label }) => label));
  const checks = expected.map(({ label, value }) => ({ label, passed: actual.get(label) === value }));
  checks.push({ label: "Only requested result fields", passed: report.rows.every(({ label }) => labels.has(label)) });
  return { value: checks.filter(({ passed }) => passed).length, checks };
}
