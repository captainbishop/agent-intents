import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { catalog } from "./catalog.ts";
import { draftingCapability } from "./handoff.ts";
import { ProviderHttpError, providerJson } from "./provider-http.ts";
import { isRepositoryPath } from "./repository.ts";
import { acceptsArtifact, artifactSchema, capabilitySchema, extractCapability, requiredReview } from "./work.ts";
import type { Artifact, Capability, Work } from "./work.ts";

const modes = z.array(z.string().min(1));
const cardSkill = z.object({
  id: z.string().min(1).max(200), name: z.string(), inputModes: modes.optional(), outputModes: modes.optional(),
});
const cardFields = z.object({
  name: z.string().trim().min(1).max(150),
  defaultInputModes: modes,
  defaultOutputModes: modes,
  skills: z.array(cardSkill).max(256),
});
const legacyCard = cardFields.extend({
  protocolVersion: z.string().regex(/^0\.3\.\d+$/),
  url: z.string().url(),
  preferredTransport: z.string().default("JSONRPC"),
  additionalInterfaces: z.array(z.object({ url: z.string().url(), transport: z.string() })).default([]),
});
const securityRequirements = z.array(z.object({ schemes: z.record(z.string(), z.unknown()).default({}) }));
const modernSkill = cardSkill.extend({ securityRequirements: securityRequirements.optional() });
const securitySchemes = z.record(z.string(), z.object({
  oauth2SecurityScheme: z.object({}).optional(), openIdConnectSecurityScheme: z.object({}).optional(),
  httpAuthSecurityScheme: z.object({ scheme: z.string() }).optional(),
}));
const modernCard = cardFields.extend({
  supportedInterfaces: z.array(z.object({
    url: z.string().url(), protocolBinding: z.string(), protocolVersion: z.string(), tenant: z.string().optional(),
  })),
  skills: z.array(modernSkill).max(256),
  securityRequirements: securityRequirements.default([]),
  securitySchemes: securitySchemes.default({}),
  capabilities: z.object({ extensions: z.array(z.object({ required: z.boolean().optional() })).default([]) }).optional(),
});
const modernProtocol = /^1\.0(?:\.\d+)?$/;
const wireVersion = z.enum(["0.3", "1.0"]);
const resultFormat = z.enum(["json-result", "draft-text"]);
const skillId = z.string().min(1).max(200);
const skillBinding = z.union([
  skillId.transform((id) => ({ id, format: undefined })),
  z.object({ id: skillId, format: resultFormat }).strict(),
]);
const settingsSchema = z.object({
  cardUrl: z.string().url(),
  skills: z.partialRecord(capabilitySchema, skillBinding),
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
const legacyResult = z.discriminatedUnion("kind", [message, task]);
const modernPart = z.object({ text: z.string().optional(), data: z.unknown().optional(),
  raw: z.string().optional(), url: z.string().optional() })
  .refine((value) => [value.text, value.data, value.raw, value.url].filter((entry) => entry !== undefined).length === 1)
  .transform((value): z.infer<typeof part> => value.text !== undefined ? { kind: "text", text: value.text } :
    value.data !== undefined ? { kind: "data", data: value.data } : { kind: "file" });
const modernMessage = z.object({ role: z.literal("ROLE_AGENT"), parts: z.array(modernPart) })
  .transform(({ parts }): z.infer<typeof message> => ({ kind: "message", role: "agent", parts }));
const modernTask = task.omit({ kind: true }).extend({
  contextId: z.string().max(256).optional().transform((value) => value || undefined),
  status: z.object({
    state: z.enum(["TASK_STATE_UNSPECIFIED", "TASK_STATE_SUBMITTED", "TASK_STATE_WORKING", "TASK_STATE_COMPLETED",
      "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_REJECTED", "TASK_STATE_AUTH_REQUIRED"])
      .transform((state) => state.slice("TASK_STATE_".length).toLowerCase().replaceAll("_", "-")),
    message: modernMessage.optional(),
  }),
  artifacts: z.array(z.object({ parts: z.array(modernPart) })).optional(),
}).transform((value) => ({ kind: "task" as const, ...value }));
const modernSend = z.union([
  z.object({ task: modernTask, message: z.never().optional() }).transform((value) => value.task),
  z.object({ message: modernMessage, task: z.never().optional() }).transform((value) => value.message),
]);
const responseSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.string(), result: z.unknown(),
});
const lookupErrorSchema = z.object({
  jsonrpc: z.literal("2.0"), id: z.string(), result: z.never().optional(),
  error: z.object({ code: z.number().int(), message: z.string() }),
});
const dispatchSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("sending") }),
  z.object({ state: z.literal("payment-required") }),
  z.object({ state: z.literal("task"), id: z.string(), contextId: z.string().optional(), endpoint: z.string(),
    protocol: wireVersion.default("0.3"), tenant: z.string().optional(), format: resultFormat.optional() }),
  z.object({ state: z.literal("done"), artifact: artifactSchema }),
]);
const wrappedFields = z.object({ result: z.unknown() });
type Dispatch = z.infer<typeof dispatchSchema>;
type ResultFormat = z.infer<typeof resultFormat>;
type Job = { id: string; deadline: number };
type Skill = { id: string; sendJson: boolean; output: string[]; format?: ResultFormat };
type Endpoint = { endpoint: URL; protocol: z.infer<typeof wireVersion>; tenant?: string };
type Connection = Endpoint & { bindings: Map<Capability, Skill>; validUntil: number };

export class A2aDispatchStopped extends Error {}
export class A2aConnectionError extends Error {}

function isProviderUrl(url: URL) {
  return url.protocol === "https:" && !url.username && !url.password && !url.hash;
}

function httpsUrl(value: string) {
  const url = new URL(value);
  if (!isProviderUrl(url)) {
    throw new A2aConnectionError("Use an approved HTTPS URL without embedded credentials.");
  }
  return url;
}

function authentication(requirements: z.infer<typeof securityRequirements>, schemes: z.infer<typeof securitySchemes>) {
  const alternatives = requirements.map(({ schemes }) => Object.keys(schemes));
  if (!alternatives.length || alternatives.some((names) => names.length === 0)) return "optional";
  return alternatives.some(([name, ...rest]) => {
    const scheme = schemes[name];
    return !rest.length && (scheme?.oauth2SecurityScheme || scheme?.openIdConnectSecurityScheme ||
      scheme?.httpAuthSecurityScheme?.scheme.toLowerCase() === "bearer");
  }) ? "bearer" : "unsupported";
}

export async function inspectAgentCard(cardUrl: string, token?: string) {
  const source = httpsUrl(cardUrl);
  const headers = token ? { Authorization: "Bearer " + token } : undefined;
  const raw = await providerJson(source, { signal: AbortSignal.timeout(10000), headers }, 128_000);
  const approves = (url: string, transport: string) => {
    const endpoint = new URL(url);
    return transport === "JSONRPC" && isProviderUrl(endpoint) && endpoint.origin === source.origin;
  };
  const modern = modernCard.safeParse(raw).data;
  const selected = modern?.supportedInterfaces.find(({ url, protocolBinding, protocolVersion }) =>
    modernProtocol.test(protocolVersion) && approves(url, protocolBinding));
  const legacy = selected ? undefined : legacyCard.safeParse(raw).data;
  const card = selected ? modern : legacy;
  if (card && new Set(card.skills.map(({ id }) => id)).size !== card.skills.length) {
    throw new A2aConnectionError("Agent Card skill IDs must be unique.");
  }
  if (modern && selected) {
    return { endpoint: new URL(selected.url), protocol: "1.0" as const, tenant: selected.tenant,
      auth: authentication(modern.securityRequirements, modern.securitySchemes),
      requiresExtension: modern.capabilities?.extensions.some(({ required }) => required === true) ?? false,
      card: { ...modern, protocolVersion: selected.protocolVersion } };
  }
  const legacyInterface = legacy && [{ url: legacy.url, transport: legacy.preferredTransport }, ...legacy.additionalInterfaces]
    .find(({ url, transport }) => approves(url, transport));
  if (!legacy || !legacyInterface) throw new A2aConnectionError("The Agent Card needs a supported same-origin A2A JSON-RPC endpoint.");
  return { endpoint: new URL(legacyInterface.url), protocol: "0.3" as const, tenant: undefined,
    auth: "optional" as const, requiresExtension: false, card: legacy };
}

export async function loadA2aProvider(file: string, capabilities: Capability[], token?: string) {
  const path = await realpath(file).catch(() => {
    throw new A2aConnectionError("Set SOLVER_A2A_FILE to a readable provider configuration file.");
  });
  if (isRepositoryPath(path)) throw new A2aConnectionError("Keep the provider configuration outside the repository.");
  let configuration: unknown;
  try {
    configuration = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new A2aConnectionError("The provider configuration must be a readable JSON file.");
  }
  return createA2aProvider(configuration, capabilities, token);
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

function deliverable(parts: z.infer<typeof part>[], work: Work, format?: ResultFormat): Artifact {
  const candidates = format === "draft-text" ? [] : parts.flatMap((entry) => {
    if (entry.kind === "file") return [];
    let raw: unknown;
    if (format === "json-result") {
      if (entry.kind !== "data") return [];
      const fields = wrappedFields.safeParse(entry.data);
      if (!fields.success) return [];
      raw = { kind: "fields", fields: fields.data.result };
    } else {
      try { raw = entry.kind === "data" ? entry.data : JSON.parse(entry.text); } catch { return []; }
    }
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
  const parsed = settingsSchema.safeParse(configuration);
  if (!parsed.success) throw new A2aConnectionError("Provide a cardUrl and valid Agent Card skill bindings.");
  const settings = parsed.data;
  const source = httpsUrl(settings.cardUrl);
  const headers = { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) };
  let connection: Connection | undefined;
  let refreshing: Promise<Connection> | undefined;

  async function connect() {
    const current = await inspectAgentCard(source.href, token);
    if (current.requiresExtension) throw new A2aConnectionError("The Agent Card requires an unsupported A2A extension.");
    if (current.auth === "unsupported") throw new A2aConnectionError("The Agent Card requires an unsupported authentication scheme.");
    if (current.auth === "bearer" && !token?.trim()) throw new A2aConnectionError("The Agent Card requires a configured bearer token.");
    const bindings = new Map<Capability, Skill>();
    for (const capability of capabilities) {
      const binding = settings.skills[capability];
      const skill: z.infer<typeof modernSkill> | undefined = current.card.skills.find(({ id }) => id === binding?.id);
      if (!binding || !skill) throw new A2aConnectionError("The Agent Card does not advertise the approved skill for " + capability + ".");
      if (current.protocol === "1.0" && skill.securityRequirements) {
        const auth = authentication(skill.securityRequirements, current.card.securitySchemes);
        if (auth === "unsupported") throw new A2aConnectionError("The approved skill requires an unsupported authentication scheme.");
        if (auth === "bearer" && !token?.trim()) throw new A2aConnectionError("The approved skill requires a configured bearer token.");
      }
      const input = skill.inputModes ?? current.card.defaultInputModes;
      const output = skill.outputModes ?? current.card.defaultOutputModes;
      const acceptsText = input.includes("text/plain");
      const acceptsJson = input.includes("application/json");
      const needsReview = catalog.find(({ id }) => id === capability)?.acceptance === "review";
      const draftText = binding.format === "draft-text";
      const supportedOutput = output.filter((mode) => draftText ? mode === "text/plain" || mode === "text/markdown" :
        mode === "application/json" || (needsReview && mode === "text/plain"));
      if (binding.format === "json-result" && (capability !== extractCapability || !acceptsText || !output.includes("application/json"))) {
        throw new A2aConnectionError("The json-result format requires document extraction with plain text input and JSON output.");
      }
      if (draftText && (capability !== draftingCapability || !acceptsText || !supportedOutput.length)) {
        throw new A2aConnectionError("The draft-text format requires a writing skill with plain text input and text or Markdown output.");
      }
      if ((!acceptsText && !acceptsJson) || !supportedOutput.length) {
        throw new A2aConnectionError("The approved skill cannot handle the required input or deliverable for " + capability + ".");
      }
      bindings.set(capability, { id: skill.id, sendJson: !binding.format && acceptsJson, output: supportedOutput, format: binding.format });
    }
    connection = { endpoint: current.endpoint, protocol: current.protocol, tenant: current.tenant, bindings, validUntil: Date.now() + 30000 };
    return connection;
  }

  async function refresh() {
    if (connection && Date.now() < connection.validUntil) return connection;
    refreshing ??= connect().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  function rpcRequest(target: Endpoint, operation: "send" | "get", params: object, signal: AbortSignal) {
    const id = randomUUID();
    const modern = target.protocol === "1.0";
    const methods = modern ? { send: "SendMessage", get: "GetTask" } : { send: "message/send", get: "tasks/get" };
    const init = {
      method: "POST", headers: modern ? { ...headers, "A2A-Version": target.protocol } : headers, signal,
      body: JSON.stringify({ jsonrpc: "2.0", id, method: methods[operation], params: { ...params, tenant: target.tenant } }),
    };
    return { id, init };
  }

  async function rpc(target: Endpoint, operation: "send" | "get", params: object, signal: AbortSignal) {
    const { id, init } = rpcRequest(target, operation, params, signal);
    const response = responseSchema.parse(await providerJson(target.endpoint, init));
    if (response.id !== id) throw new Error("The provider returned a mismatched RPC response.");
    if (target.protocol === "0.3") return legacyResult.parse(response.result);
    return operation === "send" ? modernSend.parse(response.result) : modernTask.parse(response.result);
  }

  async function checkConnection() {
    const target = await refresh();
    const { id, init } = rpcRequest(target, "get", { id: randomUUID(), historyLength: 0 }, AbortSignal.timeout(10000));
    const response = lookupErrorSchema.safeParse(await providerJson(target.endpoint, init, 48_000, [404]));
    if (!response.success) throw new A2aConnectionError("The task lookup did not return a valid JSON-RPC error.");
    if (response.data.id !== id) throw new A2aConnectionError("The provider returned a mismatched RPC response.");
    const { code } = response.data.error;
    if (code === -32601) throw new A2aConnectionError("The task endpoint does not support the advertised A2A lookup method.");
    if (code !== -32001) throw new A2aConnectionError("The provider rejected the task lookup (RPC error " + code + ").");
    return { protocol: target.protocol };
  }

  async function getTask(target: Endpoint, id: string, contextId: string | undefined, signal: AbortSignal) {
    const result = await rpc(target, "get", { id, historyLength: 0 }, signal);
    if (result.kind !== "task" || result.id !== id || result.contextId !== contextId) {
      throw new Error("The provider returned a different task.");
    }
    return result;
  }

  async function execute(job: Job, work: Work, path: string, canSend = true) {
    const saved = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const previous = saved ? dispatchSchema.parse(JSON.parse(saved)) : undefined;
    if (previous?.state === "done") {
      if (!acceptsArtifact(work, previous.artifact)) throw new Error("The saved deliverable does not match this job.");
      return previous.artifact;
    }
    if (previous?.state === "sending") throw new A2aDispatchStopped("The prior dispatch is unresolved. Check the job ID with the provider.");
    if (previous?.state === "payment-required") throw new ProviderHttpError(402);

    const remaining = job.deadline * 1000 - Date.now() - 5000;
    if (remaining <= 0) return;
    const signal = AbortSignal.timeout(remaining);
    let target: Endpoint;
    let format: ResultFormat | undefined;
    let result;
    if (previous?.state === "task") {
      const endpoint = httpsUrl(previous.endpoint);
      if (endpoint.origin !== source.origin) throw new Error("The saved task endpoint is outside the approved origin.");
      target = { endpoint, protocol: previous.protocol, tenant: previous.tenant };
      format = previous.format;
      result = await getTask(target, previous.id, previous.contextId, signal);
    } else {
      if (!canSend) throw new ProviderHttpError(402);
      const current = await refresh();
      const skill = current.bindings.get(work.capability);
      if (!skill) throw new Error("The provider has no approved skill binding for this job.");
      if (signal.aborted) return;
      target = current;
      format = skill.format;
      // Persist the send before dispatch. A2A does not promise that sending twice is idempotent.
      await writeFile(path, JSON.stringify({ state: "sending" }), { flag: "wx", mode: 0o600, flush: true });
      const data = { id: job.id, deadline: job.deadline, skillId: skill.id, work };
      let text: string;
      if (format === "json-result" && work.capability === extractCapability) {
        text = "Return a JSON object with three lowercase string keys: project, release, owner. " +
          "Copy the values exactly as written.\n\n" + work.document;
      } else if (format === "draft-text" && work.capability === draftingCapability) {
        text = "Rewrite the brief as the requested draft for its intended audience. Keep the supplied facts and follow the checklist. " +
          "Return only the draft, up to 400 characters.\n\n" + work.source + "\n\nChecklist\n" + work.checklist.join("\n");
      } else {
        text = "Return one Agent Intents deliverable for this task as JSON. " +
          'Use {"kind":"fields","fields":{...}}, {"kind":"program","instructions":[...]}, or ' +
          '{"kind":"report","rows":[{"label":"...","value":"..."}]}. ' + JSON.stringify(data);
      }
      const modern = target.protocol === "1.0";
      result = await rpc(target, "send", {
        message: {
          ...(modern ? { role: "ROLE_USER" } : { kind: "message", role: "user" }), messageId: job.id,
          parts: [skill.sendJson ? (modern ? { data } : { kind: "data", data }) : (modern ? { text } : { kind: "text", text })],
        },
        configuration: { ...(modern ? { returnImmediately: true } : { blocking: false }), historyLength: 0, acceptedOutputModes: skill.output },
      }, signal).catch(async (error: unknown) => {
        if (error instanceof ProviderHttpError && error.status === 402) {
          // The existing sending marker still prevents a second dispatch if this write fails.
          await saveDispatch(path, { state: "payment-required" }).catch(() => {});
        }
        throw error;
      });
      if (result.kind === "task") {
        await saveDispatch(path, { state: "task", id: result.id, contextId: result.contextId,
          endpoint: target.endpoint.href, protocol: target.protocol, tenant: target.tenant, format });
      }
    }

    while (result.kind === "task" && ["submitted", "working"].includes(result.status.state)) {
      const { id, contextId } = result;
      await wait(1500, undefined, { signal });
      result = await getTask(target, id, contextId, signal);
    }
    if (result.kind === "task" && result.status.state !== "completed") {
      if (["canceled", "failed", "rejected"].includes(result.status.state)) {
        throw new A2aDispatchStopped("The A2A provider ended the task in state " + result.status.state + ".");
      }
      throw new Error("The provider's task did not complete.");
    }
    const parts = result.kind === "message" ? result.parts :
      result.artifacts?.length ? result.artifacts.flatMap((artifact) => artifact.parts) : result.status.message?.parts ?? [];
    const artifact = deliverable(parts, work, format);
    await saveDispatch(path, { state: "done", artifact });
    return artifact;
  }

  return { refresh, execute, checkConnection };
}
