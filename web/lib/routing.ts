import { z } from "zod";
import { catalog, categoryList, defaultChecklist } from "./catalog.ts";
import type { Category, TemplateId } from "./catalog.ts";
import { expressionCapability, extractCapability, invoice, invoiceCapability, validWork, workRequestSchema } from "./work.ts";
import { draftingCapability, handoffSchema, handoffTitle } from "./handoff.ts";

export const routeRequestSchema = z.object({
  outcome: z.string().trim().min(1).max(5500).refine((text) => text.isWellFormed()),
  details: z.record(z.string().max(40), z.string().max(5500)).default({}),
}).strict();

type Field = { id: string; label: string; hint?: string; multiline?: boolean };
const field = (id: string, label: string, hint?: string, multiline = false): Field => ({ id, label, hint, multiline });
const lines = (value: string) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const columns = (line: string) => line.split("|").map((part) => part.trim());
const integer = (value: string) => /^-?\d+$/.test(value) ? Number(value) : NaN;

function windows(value: string) {
  const clock = (text: string) => {
    const [hour, minute] = text.split(":").map(Number);
    return hour <= 24 && minute < 60 && (hour < 24 || minute === 0) ? hour * 60 + minute : NaN;
  };
  return value.split(",").map((range) => {
    const match = /^\s*(\d{1,2}:\d{2})\s*[-–]\s*(\d{1,2}:\d{2})\s*$/.exec(range);
    return match ? [clock(match[1]), clock(match[2])] : [];
  });
}

type TemplateRoute = {
  match: RegExp;
  fields: Field[];
  read(values: Record<string, string>): object;
};

const templates: Record<TemplateId, TemplateRoute> = {
  "planning.schedule": {
    match: /^(?:(?:find|suggest) (?:a|the earliest) (?:\d+-minute )?(?:(?:meeting|shared|available) (?:slot|time)|time to meet)|schedule (?:a|the) (?:\d+-minute )?meeting)(?: for (?:us|our team|both of us)| that works for both of us)?$/i,
    fields: [
      field("duration", "Duration in minutes"),
      field("first", "First calendar", "Use 24-hour ranges like 09:00–11:00, 13:00–15:00."),
      field("second", "Second calendar", "Use the same date and time zone as the first calendar."),
    ],
    read: ({ duration, first, second }) => ({ durationMinutes: integer(duration), first: windows(first), second: windows(second) }),
  },
  "communication.draft": {
    match: /^(?:draft|write) (?:a|an|the) (?:stakeholder|customer|team|release|project) update$/i,
    fields: [field("audience", "Audience"), field("topic", "What happened"), field("next step", "What should readers do next?")],
    read: ({ audience, topic, "next step": nextStep }) => ({ audience, topic, nextStep }),
  },
  "research.evidence": {
    match: /^(?:compile|summarize|build|create) (?:a |an |the )?(?:evidence brief|source-backed brief|source findings)$/i,
    fields: [field("sources", "Source findings", "Enter one source name | finding per line.", true)],
    read: ({ sources }) => ({ sources: lines(sources).map((line) => {
      const [source, observation, ...extra] = columns(line);
      return extra.length ? null : { source, observation };
    }) }),
  },
  "media.storyboard": {
    match: /^(?:create|make|draft|design|build) (?:a|the) (?:storyboard|shot list)$/i,
    fields: [field("theme", "Theme"), field("audience", "Audience"), field("call to action", "Call to action")],
    read: ({ theme, audience, "call to action": callToAction }) => ({ theme, audience, callToAction }),
  },
  "operations.reserve": {
    match: /^(?:calculate|prepare|plan|propose) (?:an?|the) (?:inventory|stock) reservation$/i,
    fields: [field("sku", "SKU"), field("available", "Units in stock"), field("requested", "Units to reserve"),
      field("minimum", "Minimum to keep")],
    read: ({ sku, available, requested, minimum }) =>
      ({ sku, available: integer(available), requested: integer(requested), minimum: integer(minimum) }),
  },
  "support.route": {
    match: /^(?:triage|route|classify) (?:a|the|this) (?:support request|support ticket|service ticket)$/i,
    fields: [field("request", "Ticket text", undefined, true), field("issue", "Issue type", "Use access, billing, bug or general."),
      field("blocked", "Is the service blocked?", "Enter yes or no.")],
    read: ({ request, issue, blocked }) => ({ request, issue: issue.toLowerCase(),
      serviceBlocked: /^(yes|no)$/i.test(blocked) ? /^yes$/i.test(blocked) : null }),
  },
  "monitoring.alert": {
    match: /^(?:check|flag|triage|classify) (?:a |the |this )?(?:threshold breaches|metric snapshot)$/i,
    fields: [field("metric", "Metric"), field("threshold", "Threshold"), field("readings", "Readings", "Separate whole numbers with commas.")],
    read: ({ metric, threshold, readings }) =>
      ({ metric, threshold: integer(threshold), readings: readings.split(",").map((item) => integer(item.trim())) }),
  },
  "learning.practice": {
    match: /^(?:prepare|make|create|write|design) (?:a|the) (?:practice|training) exercise$/i,
    fields: [field("topic", "Learning goal"), field("level", "Learner level"), field("example", "Example to use")],
    read: ({ topic, level, example }) => ({ topic, level, example }),
  },
  "analysis.compare": {
    match: /^(?:compare|rank) (?:these |the )?options within (?:a|the) (?:budget|cost cap)$/i,
    fields: [field("budget", "Budget for the options"),
      field("options", "Options", "Enter one name | cost | benefit score (0–100) per line.", true)],
    read: ({ budget, options }) => ({ budget: integer(budget), options: lines(options).map((line) => {
      const [name, cost = "", benefit = "", ...extra] = columns(line);
      return extra.length ? null : { name, cost: integer(cost), benefit: integer(benefit) };
    }) }),
  },
};

const categoryCues: Record<Category, RegExp> = {
  research: /\b(research|fact.check|investigate|evidence|sources|look up)\b/i,
  data: /\b(extract|spreadsheet|dataset|data cleaning|convert .* to (?:csv|json))\b/i,
  engineering: /\b(code|software|debug|implement|refactor|migrate|formula)\b/i,
  communication: /\b(edit|translate|email|announcement|update|newsletter)\b/i,
  media: /\b(design|image|video|audio|storyboard|animation|illustrat(?:e|ion))\b/i,
  planning: /\b(schedule|calendars?|meeting|travel|itinerary|coordinate|plan)\b/i,
  operations: /\b(inventory|stock|purchase|order|procurement|record keeping)\b/i,
  finance: /\b(invoice|payment|reconcil(?:e|iation)|wallet|accounting|finance|onchain)\b/i,
  support: /\b(support|troubleshoot|onboard|customer service|ticket)\b/i,
  monitoring: /\b(monitor|alert|threshold|anomaly|quality check|compliance)\b/i,
  learning: /\b(tutor|teach|exercise|coach|lesson|train(?:ing)?)\b/i,
  analysis: /\b(compare|rank|evaluat(?:e|ion)|trade.off|recommend|assess)\b/i,
};

export function interpretIntent({ outcome, details }: z.output<typeof routeRequestSchema>, availability: Record<string, number>, testFixtures = false) {
  const [firstLine, ...bodyLines] = outcome.split(/\r?\n/);
  const goal = firstLine.trim().replace(/^(?:(?:please|can you|could you)\s+)+/i, "").replace(/[.!?]+$/, "");
  const body = bodyLines.join("\n").trim();
  const handoffRequest = /^(?:extract|pull) (?:the )?project,\s*release(?: version)?,?\s*and\s+(?:the )?owner(?: fields)?(?: from (?:the|this|these) (?:text|document|(?:release )?notes?))?,?\s+(?:and then|then|and) (?:draft|write) (?:a|an|the) (customer|team|stakeholder) update(?: (?:from|using) (?:those|the|these) (?:fields|details))?$/i.exec(goal) ??
    /^turn (?:the|this|these) release (?:notes?|document) into (?:a|an|the) (customer|team|stakeholder) update$/i.exec(goal) ??
    /^(?:write|draft) (?:a|an|the) (customer|team|stakeholder) update (?:based on|using|from) (?:the|this|these) release (?:notes?|document)(?: below)?$/i.exec(goal);
  if (handoffRequest) {
    const extractors = availability[extractCapability] ?? 0;
    const writers = availability[draftingCapability] ?? 0;
    if (!extractors || !writers) return {
      status: "unavailable", title: handoffTitle, steps: [
        { title: "Extract document fields", agents: extractors },
        { title: "Draft the update", agents: writers },
      ],
    } as const;
    const audiences: Record<string, string> = { customer: "Customers", team: "Team members", stakeholder: "Stakeholders" };
    const fields = [
      { ...field("document", "Release notes", "Include one Project, Release and Owner line.", true), value: details.document?.trim() ?? body },
      { ...field("audience", "Who should read the update?"), value: details.audience?.trim() ?? audiences[handoffRequest[1].toLowerCase()] },
    ];
    const work = workRequestSchema.safeParse({ capability: extractCapability, document: fields[0].value });
    const handoff = handoffSchema.safeParse({ audience: fields[1].value, checklist: [
      "Use the verified project, release and owner details.", "Write an update the intended audience can use.",
    ] });
    if (!work.success || !validWork(work.data) || !handoff.success) {
      return { status: "clarify", title: handoffTitle, fields,
        message: "Enter the release notes and check who should receive the draft." } as const;
    }
    return {
      status: "ready", title: handoffTitle, work: work.data, handoff: handoff.data, fields, inputs: fields,
      extractors, writers,
      rule: "Verified fields go to the selected writer. You review the draft before its fee is paid.",
    } as const;
  }
  if (/\bupdate\b/i.test(goal) && /\brelease (?:notes?|document)\b/i.test(goal)) {
    return { status: "unresolved", message: "Try ‘Turn these release notes into a customer update.’ You can set the audience before delegating." } as const;
  }
  const samplePayment = testFixtures && !body && /^(?:check|reconcile|verify) the (?:(full|short|exact) )?sample payment$/i.exec(goal);
  const extract = /^(?:extract|pull) (?:the )?project,\s*release,?\s*and\s+(?:the )?owner(?: fields)?(?: from (?:the|this) (?:text|document))?(?: (?:into|as) JSON)?$/i.test(goal);
  const formula = /^(?:implement|write|build|create) (?:an?|the) (?:tested )?(?:formula|expression)(?: ((?:that|to) .{1,200}))?$/i.exec(goal);
  const [templateId, matchedTemplate] = Object.entries(templates).find(([, template]) => template.match.test(goal)) ?? [];
  const inputLines = lines(body).map((line) => {
    const separator = line.indexOf(":");
    return separator < 0 ? ["", line] as const : [line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim()] as const;
  });
  const provided = new Map(inputLines);
  // A specialist receives the full brief when a template cannot carry all of its details.
  const template = matchedTemplate && provided.size === inputLines.length &&
    inputLines.every(([key]) => matchedTemplate.fields.some(({ id }) => key === id)) ? matchedTemplate : undefined;
  const concrete = samplePayment ? invoiceCapability : extract ? extractCapability : formula ? expressionCapability :
    template ? templateId : undefined;
  const categories = categoryList.filter(({ id }) => categoryCues[id].test(goal));
  const multipleActions = /\b(?:and|then|also)\s+(?:then\s+)?(?:find|draft|write|extract|build|create|compare|send|book|pay|purchase|schedule|reserve)\b/i.test(goal);
  if (multipleActions || (!concrete && categories.length > 1)) {
    return { status: "unresolved", message: "This sounds like more than one task. Describe one thing you want back." } as const;
  }
  const category = categories[0] ?? (/\b(draft|write|summarize)\b/i.test(goal) ? categoryList.find(({ id }) => id === "communication") : undefined);
  const capability = concrete ?? (category && "commission." + category.id);
  const definition = catalog.find(({ id }) => id === capability);
  if (!definition || !capability) {
    return { status: "unresolved", message: "Describe what you want back, such as a written update, a meeting time, or fields extracted from a document." } as const;
  }
  const title = definition.input === "brief" ? category?.label ?? definition.title : definition.title;
  const agents = availability[capability] ?? 0;
  if (!agents) return { status: "unavailable", title, steps: [{ title, agents }] } as const;

  const checklist = definition.acceptance === "review" ? defaultChecklist : undefined;
  let fields: Field[] = template?.fields ?? [];
  let inputs: Record<string, string> = {};
  let draft: object;
  if (samplePayment) {
    const short = samplePayment[1]?.toLowerCase() === "short";
    inputs = { "Invoice": invoice.reference + " · " + invoice.vendor, "Expected amount": "$" + invoice.expected,
      "Sample transfer": short ? "Short payment" : "Exact amount" };
    draft = { capability, scenario: short ? "short" : "matched" };
  } else if (extract) {
    fields = [field("document", "Source text", "Paste text with one Project, Release and Owner line.", true)];
    inputs = { document: details.document?.trim() ?? body };
    draft = { capability, document: inputs.document };
  } else if (formula) {
    fields = [field("brief", "Formula behavior"), field("cases", "Test cases", "Enter 2–12 lines with input, expected result.", true)];
    inputs = { brief: details.brief?.trim() ?? formula[1]?.replace(/^that /i, "") ?? "", cases: details.cases?.trim() ?? body };
    const cases = lines(inputs.cases).map((line) => {
      const parts = line.split(",").map((part) => part.trim());
      return parts.length === 2 ? { input: integer(parts[0]), expected: integer(parts[1]) } : null;
    });
    draft = { capability, brief: inputs.brief, cases };
  } else if (template) {
    const duration = /\b(\d+)[ -]+minutes?\b/i.exec(goal)?.[1];
    if (capability === "planning.schedule" && duration && !provided.has("duration")) provided.set("duration", duration);
    inputs = Object.fromEntries(fields.map(({ id }) => [id, details[id]?.trim() ?? provided.get(id) ?? ""]));
    draft = { capability, source: JSON.stringify(template.read(inputs)), checklist };
  } else {
    draft = { capability, source: outcome, checklist };
  }
  const work = workRequestSchema.safeParse(draft);
  const empty = fields.filter(({ id }) => !inputs[id]);
  if (!work.success || !validWork(work.data)) {
    return {
      status: "clarify", title, fields: (empty.length ? empty : fields).map((field) => ({ ...field, value: inputs[field.id] })),
      message: empty.length ? undefined : "Check the values and formats below.",
    } as const;
  }
  const editable = fields.map((field) => ({ ...field, value: inputs[field.id] }));
  const labels = fields.length ? editable : Object.entries(inputs).map(([label, value]) => ({ label, value }));
  return { status: "ready", title, agents, work: work.data, rule: definition.rule, inputs: labels, fields: editable } as const;
}
