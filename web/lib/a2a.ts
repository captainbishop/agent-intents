import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { catalog } from "./catalog.ts";
import { providerJson } from "./provider-http.ts";
import { acceptsArtifact, artifactSchema, capabilitySchema, requiredReview } from "./work.ts";
import type { Artifact, Capability, Work } from "./work.ts";

const modes = z.array(z.string().min(1));
const cardSchema = z.object({
  protocolVersion: z.string().regex(/^0\.3\.\d+$/),
  name: z.string().trim().min(1).max(150),
  url: z.string().url(),
  preferredTransport: z.string().default("JSONRPC"),
  additionalInterfaces: z.array(z.object({ url: z.string().url(), transport: z.string() })).default([]),
  defaultInputModes: modes,
  defaultOutputModes: modes,
  skills: z.array(z.object({
    id: z.string().min(1).max(200), name: z.string(),
    inputModes: modes.optional(), outputModes: modes.optional(),
  })).max(256),
});
const settingsSchema = z.object({
  cardUrl: z.string().url(),
  skills: z.partialRecord(capabilitySchema, z.string().min(1).max(200)),
}).strict();

const part = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("data"), data: z.unknown() }),
  z.object({ kind: z.literal("text"), text: z.string() }),
  z.object({ kind: z.literal("file") }),
]);
const message = z.object({ kind: z.literal("message"), role: z.literal("agent"), parts: z.array(part) });
const task = z.object({
  kind: z.literal("task"), id: z.string().min(1).max(256), contextId: z.string().min(1).max(256),
  status: z.object({ state: z.string(), message: message.optional() }),
  artifacts: z.array(z.object({ parts: z.array(part) })).optional(),
});
const responseSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.string(),
  result: z.discriminatedUnion("kind", [message, task]),
});
const dispatchSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("sending") }),
  z.object({ state: z.literal("task"), id: z.string(), contextId: z.string(), endpoint: z.string() }),
  z.object({ state: z.literal("done"), artifact: artifactSchema }),
]);
type Dispatch = z.infer<typeof dispatchSchema>;
type Job = { id: string; deadline: number };
type Skill = { id: string; acceptsJson: boolean; output: string[] };
type Connection = { endpoint: URL; bindings: Map<Capability, Skill>; validUntil: number };

export class A2aDispatchStopped extends Error {}

function isProviderUrl(url: URL) {
  return url.protocol === "https:" && !url.username && !url.password && !url.hash;
}

function httpsUrl(value: string) {
  const url = new URL(value);
  if (!isProviderUrl(url)) {
    throw new Error("Use an approved HTTPS URL without embedded credentials.");
  }
  return url;
}

export async function inspectAgentCard(cardUrl: string, token?: string) {
  const source = httpsUrl(cardUrl);
  const headers = token ? { Authorization: "Bearer " + token } : undefined;
  const card = cardSchema.parse(await providerJson(source, { signal: AbortSignal.timeout(10000), headers }));
  const interfaces = [
    { url: card.url, transport: card.preferredTransport }, ...card.additionalInterfaces,
  ].filter(({ transport }) => transport === "JSONRPC");
  const endpoint = interfaces.map(({ url }) => new URL(url)).find((url) => isProviderUrl(url) && url.origin === source.origin);
  if (!endpoint) throw new Error("The Agent Card needs a same-origin A2A JSON-RPC endpoint.");
  if (new Set(card.skills.map(({ id }) => id)).size !== card.skills.length) {
    throw new Error("Agent Card skill IDs must be unique.");
  }
  return { card, endpoint };
}

async function saveDispatch(path: string, record: Dispatch) {
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

function deliverable(parts: z.infer<typeof part>[], work: Work): Artifact {
  const candidates = parts.flatMap((entry) => {
    if (entry.kind === "file") return [];
    let raw: unknown;
    try { raw = entry.kind === "data" ? entry.data : JSON.parse(entry.text); } catch { return []; }
    const parsed = artifactSchema.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
  if (candidates.length === 1 && acceptsArtifact(work, candidates[0])) return candidates[0];
  const texts = parts.flatMap((entry) => entry.kind === "text" ? [entry.text.trim()] : []).filter(Boolean);
  if (requiredReview(work) && candidates.length === 0 && texts.length === 1 && texts[0].length <= 600) {
    return artifactSchema.parse({ kind: "report", rows: [{ label: "Deliverable", value: texts[0] }] });
  }
  throw new Error("The A2A provider did not return one valid deliverable.");
}

export function createA2aProvider(configuration: unknown, capabilities: Capability[], token?: string) {
  const settings = settingsSchema.parse(configuration);
  const source = httpsUrl(settings.cardUrl);
  const headers = { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) };
  let connection: Connection | undefined;
  let refreshing: Promise<Connection> | undefined;

  async function connect() {
    const current = await inspectAgentCard(source.href, token);
    const bindings = new Map<Capability, Skill>();
    for (const capability of capabilities) {
      const skill = current.card.skills.find(({ id }) => id === settings.skills[capability]);
      if (!skill) throw new Error("The Agent Card does not advertise the approved skill for " + capability + ".");
      const input = skill.inputModes ?? current.card.defaultInputModes;
      const output = skill.outputModes ?? current.card.defaultOutputModes;
      const acceptsText = input.includes("text/plain");
      const acceptsJson = input.includes("application/json");
      const needsReview = catalog.find(({ id }) => id === capability)?.acceptance === "review";
      const supportedOutput = output.filter((mode) => mode === "application/json" || (needsReview && mode === "text/plain"));
      if ((!acceptsText && !acceptsJson) || !supportedOutput.length) {
        throw new Error("The approved skill cannot handle the required input or deliverable for " + capability + ".");
      }
      bindings.set(capability, { id: skill.id, acceptsJson, output: supportedOutput });
    }
    connection = { endpoint: current.endpoint, bindings, validUntil: Date.now() + 30000 };
    return connection;
  }

  async function refresh() {
    if (connection && Date.now() < connection.validUntil) return connection;
    refreshing ??= connect().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  async function rpc(endpoint: URL, method: string, params: object, signal: AbortSignal) {
    const id = randomUUID();
    const response = responseSchema.parse(await providerJson(endpoint, {
      method: "POST", headers, signal, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }));
    if (response.id !== id) throw new Error("The provider returned a mismatched RPC response.");
    return response.result;
  }

  async function getTask(endpoint: URL, id: string, contextId: string, signal: AbortSignal) {
    const result = await rpc(endpoint, "tasks/get", { id, historyLength: 0 }, signal);
    if (result.kind !== "task" || result.id !== id || result.contextId !== contextId) {
      throw new Error("The provider returned a different task.");
    }
    return result;
  }

  async function execute(job: Job, work: Work, path: string) {
    const saved = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const previous = saved ? dispatchSchema.parse(JSON.parse(saved)) : undefined;
    if (previous?.state === "done") {
      if (!acceptsArtifact(work, previous.artifact)) throw new Error("The saved deliverable does not match this job.");
      return previous.artifact;
    }
    if (previous?.state === "sending") throw new A2aDispatchStopped("The prior dispatch is unresolved. Check the job ID with the provider.");

    const remaining = job.deadline * 1000 - Date.now() - 5000;
    if (remaining <= 0) return;
    const signal = AbortSignal.timeout(remaining);
    let endpoint: URL;
    let result;
    if (previous?.state === "task") {
      endpoint = httpsUrl(previous.endpoint);
      if (endpoint.origin !== source.origin) throw new Error("The saved task endpoint is outside the approved origin.");
      result = await getTask(endpoint, previous.id, previous.contextId, signal);
    } else {
      const current = await refresh();
      const skill = current.bindings.get(work.capability);
      if (!skill) throw new Error("The provider has no approved skill binding for this job.");
      if (signal.aborted) return;
      endpoint = current.endpoint;
      // Persist the send before dispatch. A2A does not promise that sending twice is idempotent.
      await writeFile(path, JSON.stringify({ state: "sending" }), { flag: "wx", mode: 0o600, flush: true });
      const data = { id: job.id, deadline: job.deadline, skillId: skill.id, work };
      const text = "Return one Agent Intents deliverable for this task as JSON. " +
        'Use {"kind":"fields","fields":{...}}, {"kind":"program","instructions":[...]}, or ' +
        '{"kind":"report","rows":[{"label":"...","value":"..."}]}. ' + JSON.stringify(data);
      result = await rpc(endpoint, "message/send", {
        message: {
          kind: "message", role: "user", messageId: job.id,
          parts: skill.acceptsJson ? [{ kind: "data", data }] : [{ kind: "text", text }],
        },
        configuration: { blocking: false, historyLength: 0, acceptedOutputModes: skill.output },
      }, signal);
      if (result.kind === "task") {
        await saveDispatch(path, { state: "task", id: result.id, contextId: result.contextId, endpoint: endpoint.href });
      }
    }

    while (result.kind === "task" && ["submitted", "working"].includes(result.status.state)) {
      const { id, contextId } = result;
      await wait(1500, undefined, { signal });
      result = await getTask(endpoint, id, contextId, signal);
    }
    if (result.kind === "task" && result.status.state !== "completed") {
      if (["canceled", "failed", "rejected"].includes(result.status.state)) {
        throw new A2aDispatchStopped("The A2A provider ended the task in state " + result.status.state + ".");
      }
      throw new Error("The provider's task did not complete.");
    }
    const parts = result.kind === "message" ? result.parts :
      result.artifacts?.length ? result.artifacts.flatMap((artifact) => artifact.parts) : result.status.message?.parts ?? [];
    const artifact = deliverable(parts, work);
    await saveDispatch(path, { state: "done", artifact });
    return artifact;
  }

  return { refresh, execute };
}
