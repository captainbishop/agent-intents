import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createA2aProvider, inspectAgentCard } from "../web/lib/a2a.ts";
import { draftingCapability, draftingWork } from "../web/lib/handoff.ts";
import { extractCapability } from "../web/lib/work.ts";
import type { Capability } from "../web/lib/work.ts";

const cardUrl = "https://swarm.example/.well-known/agent-card.json";
const card = {
  name: "Document swarm", url: "https://swarm.example/a2a", protocolVersion: "0.3.0",
  defaultInputModes: ["application/json"], defaultOutputModes: ["application/json"],
  skills: [{ id: "document-fields", name: "Document fields" }],
};
const settings = { cardUrl, skills: { [extractCapability]: "document-fields" } };
const capabilities: Capability[] = [extractCapability];
const work = { capability: extractCapability, document: "Project: Atlas\nRelease: 2.1\nOwner: Ada" } as const;
const job = () => ({ id: "0x" + "7".repeat(64), deadline: Math.floor(Date.now() / 1000) + 30, buyerReview: false });
const artifact = { kind: "fields", fields: { project: "Atlas", release: "2.1", owner: "Ada" } };
const remoteTask = { kind: "task", id: "task-01", contextId: "context-01" };

test("the A2A card must advertise the approved skill and a same-origin endpoint", async ({ mock }) => {
  const fetchCard = mock.method(globalThis, "fetch", async () => Response.json({ ...card, skills: [] }));
  await assert.rejects(createA2aProvider(settings, capabilities).refresh(), /does not advertise/);
  fetchCard.mock.mockImplementation(async () => Response.json({ ...card, url: "https://other.example/a2a" }));
  await assert.rejects(inspectAgentCard(cardUrl), /same-origin/);
  fetchCard.mock.mockImplementation(async () => Response.json({
    ...card, additionalInterfaces: [{ url: "http://other.example/a2a", transport: "JSONRPC" }],
    supportedInterfaces: [{ url: card.url, protocolBinding: "JSONRPC", protocolVersion: "0.3.0" }],
  }));
  assert.equal((await inspectAgentCard(cardUrl)).endpoint.href, card.url);
});

test("the connection check uses the selected A2A 1.0 endpoint, tenant and bearer token", async ({ mock }) => {
  const tenant = "document-team";
  const requests = mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-token");
    if (!init?.method) {
      assert.equal(url.href, cardUrl);
      return Response.json({ ...card, supportedInterfaces: [
        { url: card.url, protocolBinding: "JSONRPC", protocolVersion: "1.0.1", tenant },
      ] });
    }
    assert.equal(url.href, card.url);
    assert.equal(new Headers(init.headers).get("A2A-Version"), "1.0");
    const request = JSON.parse(String(init.body));
    assert.equal(request.method, "GetTask");
    assert.deepEqual(request.params, { id: request.params.id, historyLength: 0, tenant });
    assert.match(request.params.id, /^[0-9a-f-]{36}$/);
    assert.notEqual(request.params.id, request.id);
    return Response.json({ jsonrpc: "2.0", id: request.id, error: { code: -32001, message: "Task not found" } }, { status: 404 });
  });
  assert.deepEqual(await createA2aProvider(settings, capabilities, "test-token").checkConnection(), { protocol: "1.0" });
  assert.equal(requests.mock.callCount(), 2);
});

for (const { name, status, code, mismatched, expectedError } of [
  { name: "accepts a correlated task-not-found response", status: 200, code: -32001 },
  { name: "rejects an authentication failure", status: 401, code: -32001, expectedError: /HTTP 401/ },
  { name: "reports an unavailable lookup method", status: 404, code: -32601, expectedError: /does not support/ },
  { name: "rejects an error for a different request", status: 200, code: -32001, mismatched: true, expectedError: /mismatched RPC/ },
]) {
  test("the A2A 0.3 connection check " + name, async ({ mock }) => {
    mock.method(globalThis, "fetch", async (_url: URL, init?: RequestInit) => {
      if (!init?.method) return Response.json(card);
      assert.equal(new Headers(init.headers).get("A2A-Version"), null);
      const request = JSON.parse(String(init.body));
      assert.equal(request.method, "tasks/get");
      return Response.json({ jsonrpc: "2.0", id: mismatched ? "another-request" : request.id,
        error: { code, message: "Provider error" } }, { status });
    });
    const check = createA2aProvider(settings, capabilities).checkConnection();
    if (expectedError) await assert.rejects(check, expectedError);
    else assert.deepEqual(await check, { protocol: "0.3" });
  });
}

test("the adapter resumes the awarded A2A task and preserves its exact deliverable across restarts", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-a2a-"));
  const dispatch = join(directory, "dispatch.json");
  const request = job();
  const methods: string[] = [];
  let disconnected = true;
  let cardAvailable = true;
  mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    if (!init?.method) return cardAvailable ? Response.json(card) : new Response(null, { status: 503 });
    assert.equal(url.href, card.url);
    const body = JSON.parse(String(init.body));
    methods.push(body.method);
    if (body.method === "message/send") {
      assert.equal(body.params.message.messageId, request.id);
      assert.deepEqual(body.params.message.parts[0].data, {
        id: request.id, deadline: request.deadline, skillId: "document-fields", work,
      });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { ...remoteTask, status: { state: "working" } } });
    }
    assert.equal(body.method, "tasks/get");
    assert.equal(body.params.id, remoteTask.id);
    if (disconnected) return new Response(null, { status: 503 });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      ...remoteTask, status: { state: "completed" }, artifacts: [{ parts: [{ kind: "data", data: artifact }] }],
    } });
  });
  try {
    await assert.rejects(createA2aProvider(settings, capabilities).execute(request, work, dispatch), /503/);
    const { protocol, ...record } = JSON.parse(await readFile(dispatch, "utf8"));
    assert.equal(protocol, "0.3");
    assert.deepEqual(record, { state: "task", id: remoteTask.id, contextId: remoteTask.contextId, endpoint: card.url });
    await writeFile(dispatch, JSON.stringify(record));
    disconnected = false;
    cardAvailable = false;
    assert.deepEqual(await createA2aProvider(settings, capabilities).execute(request, work, dispatch, false), artifact);
    assert.deepEqual(await createA2aProvider(settings, capabilities).execute(request, work, dispatch), artifact);
    assert.deepEqual(methods, ["message/send", "tasks/get", "tasks/get"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("A2A 1.0 dispatch resumes the advertised endpoint and tenant after restart", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-a2a-"));
  const dispatch = join(directory, "dispatch.json");
  const request = job();
  const methods: string[] = [];
  const tenant = "document-team";
  const task = { id: remoteTask.id };
  let disconnected = true;
  mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    if (!init?.method) {
      assert.ok(disconnected, "A saved task should resume without reading a new card");
      return Response.json({ name: card.name, defaultInputModes: card.defaultInputModes,
        defaultOutputModes: card.defaultOutputModes, description: "x".repeat(50_000),
        skills: [{ ...card.skills[0], securityRequirements: [{ schemes: { oauth: {} } }] }],
        supportedInterfaces: [{ url: card.url, protocolBinding: "JSONRPC", protocolVersion: "1.0.1", tenant }],
        securitySchemes: { oauth: { oauth2SecurityScheme: {} } },
      });
    }
    assert.equal(url.href, card.url);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("A2A-Version"), "1.0");
    assert.equal(headers.get("Authorization"), "Bearer test-token");
    const body = JSON.parse(String(init.body));
    methods.push(body.method);
    if (body.method === "SendMessage") {
      assert.deepEqual(body.params, {
        tenant,
        message: { role: "ROLE_USER", messageId: request.id,
          parts: [{ data: { id: request.id, deadline: request.deadline, skillId: "document-fields", work } }] },
        configuration: { returnImmediately: true, historyLength: 0, acceptedOutputModes: ["application/json"] },
      });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { task: { ...task, status: { state: "TASK_STATE_WORKING" } } } });
    }
    assert.equal(body.method, "GetTask");
    assert.deepEqual(body.params, { tenant, id: remoteTask.id, historyLength: 0 });
    if (disconnected) return new Response(null, { status: 503 });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      ...task, status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ data: artifact }] }],
    } });
  });
  try {
    await assert.rejects(createA2aProvider(settings, capabilities).refresh(), /bearer token/i);
    await assert.rejects(createA2aProvider(settings, capabilities, "test-token").execute(request, work, dispatch), /503/);
    disconnected = false;
    assert.deepEqual(await createA2aProvider(settings, capabilities, "test-token").execute(request, work, dispatch), artifact);
    assert.deepEqual(methods, ["SendMessage", "GetTask", "GetTask"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an A2A 1.0 text-only provider can return a reviewed deliverable", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-a2a-"));
  const draft = { capability: "commission.communication", source: "Draft an update for Atlas 2.1.",
    checklist: ["Use the release number."] } as const;
  const draftSettings = { cardUrl, skills: { [draft.capability]: "write-draft" } };
  const fetch = mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    if (!init?.method) return Response.json({
      name: "Writing agent", defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
      skills: [{ id: "write-draft", name: "Write draft" }], supportedInterfaces: [
        { url: "https://other.example/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
        { url: card.url, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
        { url: card.url, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      ],
    });
    assert.equal(url.href, card.url);
    const body = JSON.parse(String(init.body));
    assert.equal(body.method, "SendMessage");
    assert.match(body.params.message.parts[0].text, /Draft an update for Atlas 2\.1/);
    assert.deepEqual(body.params.configuration.acceptedOutputModes, ["text/plain"]);
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { message: {
      role: "ROLE_AGENT", parts: [{ text: "Atlas 2.1 is ready." }],
    } } });
  });
  try {
    assert.deepEqual(await createA2aProvider(draftSettings, [draft.capability]).execute(
      job(), { ...draft, checklist: [...draft.checklist] }, join(directory, "dispatch.json"),
    ), { kind: "report", rows: [{ label: "Deliverable", value: "Atlas 2.1 is ready." }] });
    assert.equal(fetch.mock.callCount(), 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("A2A document extraction resumes and reads fields wrapped in a JSON result", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-a2a-"));
  const dispatch = join(directory, "dispatch.json");
  const request = job();
  const extractionSettings = { cardUrl, skills: { [extractCapability]: { id: "text-to-json", format: "json-result" } } };
  const { id, contextId } = remoteTask;
  let disconnected = true;
  const methods: string[] = [];
  mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    if (!init?.method) {
      assert.ok(disconnected, "The saved task should resume without reloading its card");
      return Response.json({ ...card, skills: [{ id: "text-to-json", name: "Text to JSON",
        inputModes: ["text/plain", "application/json"], outputModes: ["text/markdown", "application/json"] }],
        supportedInterfaces: [{ url: card.url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      });
    }
    assert.equal(url.href, card.url);
    assert.equal(new Headers(init.headers).get("A2A-Version"), "1.0");
    const body = JSON.parse(String(init.body));
    methods.push(body.method);
    if (body.method === "SendMessage") {
      const [{ text }] = body.params.message.parts;
      assert.ok(text.endsWith(work.document));
      assert.match(text, /project, release, owner/);
      assert.ok(!text.includes(request.id));
      assert.deepEqual(body.params.configuration.acceptedOutputModes, ["application/json"]);
      return Response.json({ jsonrpc: "2.0", id: body.id, result: {
        task: { id, contextId, status: { state: "TASK_STATE_WORKING" } },
      } });
    }
    assert.equal(body.method, "GetTask");
    assert.equal(body.params.id, id);
    if (disconnected) return new Response(null, { status: 503 });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      id, contextId, status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [
        { mediaType: "text/markdown", text: "```json\n" + JSON.stringify(artifact.fields) + "\n```\n\nExtracted fields." },
        { mediaType: "application/json", data: { result: artifact.fields, model: "extractor" } },
      ] }],
    } });
  });
  try {
    await assert.rejects(createA2aProvider(extractionSettings, capabilities).execute(request, work, dispatch), /503/);
    disconnected = false;
    assert.deepEqual(await createA2aProvider(settings, capabilities).execute(request, work, dispatch), artifact);
    assert.deepEqual(methods, ["SendMessage", "GetTask", "GetTask"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an A2A drafting specialist receives the handoff brief as text and returns a draft for review", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-a2a-"));
  const dispatch = join(directory, "dispatch.json");
  const handoff = { audience: "Customers", checklist: ["Include the release number.", "Name the owner."] };
  const draftWork = draftingWork(handoff, { kind: "fields", fields: artifact.fields });
  assert.ok(draftWork.capability === draftingCapability);
  const draftSettings = { cardUrl, skills: { [draftingCapability]: { id: "rewrite", format: "draft-text" } } };
  const draft = "Atlas 2.1 is ready for customers. Ada owns the release.";
  const { id, contextId } = remoteTask;
  mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    if (!init?.method) return Response.json({ ...card, skills: [{ id: "rewrite", name: "Rewrite",
      inputModes: ["text/plain", "application/json"], outputModes: ["text/markdown", "application/json"] }],
      supportedInterfaces: [{ url: card.url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    });
    assert.equal(url.href, card.url);
    const body = JSON.parse(String(init.body));
    if (body.method === "SendMessage") {
      const [part] = body.params.message.parts;
      assert.deepEqual(Object.keys(part), ["text"]);
      assert.match(part.text, /"audience":"Customers"/);
      assert.match(part.text, /"facts":\{"project":"Atlas","release":"2.1","owner":"Ada"\}/);
      for (const item of handoff.checklist) assert.ok(part.text.includes(item));
      assert.deepEqual(body.params.configuration.acceptedOutputModes, ["text/markdown"]);
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { task: { id, contextId, status: { state: "TASK_STATE_WORKING" } } } });
    }
    assert.equal(body.method, "GetTask");
    assert.equal(body.params.id, id);
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      id, contextId, status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [
        { mediaType: "text/markdown", text: draft },
        { mediaType: "application/json", data: { kind: "report", rows: [{ label: "Metadata", value: "Mirror of draft" }] } },
      ] }],
    } });
  });
  try {
    assert.deepEqual(await createA2aProvider(draftSettings, [draftingCapability]).execute(job(), draftWork, dispatch),
      { kind: "report", rows: [{ label: "Deliverable", value: draft }] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the adapter rejects an artifact for a different capability", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-a2a-"));
  mock.method(globalThis, "fetch", async (_url: URL, init?: RequestInit) => {
    if (!init?.method) return Response.json(card);
    const { id } = JSON.parse(String(init.body));
    return Response.json({ jsonrpc: "2.0", id, result: {
      kind: "message", role: "agent", parts: [{ kind: "data", data: { kind: "report", rows: [{ label: "Answer", value: "Atlas" }] } }],
    } });
  });
  try {
    await assert.rejects(createA2aProvider(settings, capabilities).execute(job(), work, join(directory, "dispatch.json")), /valid deliverable/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an uncertain A2A send is never replayed as a new task", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-a2a-"));
  const dispatch = join(directory, "dispatch.json");
  const request = job();
  let sends = 0;
  mock.method(globalThis, "fetch", async (_url: URL, init?: RequestInit) => {
    if (!init?.method) return Response.json(card);
    sends++;
    throw new Error("Connection closed");
  });
  try {
    await assert.rejects(createA2aProvider(settings, capabilities).execute(request, work, dispatch), /Connection closed/);
    await assert.rejects(createA2aProvider(settings, capabilities).execute(request, work, dispatch), /prior dispatch is unresolved/);
    assert.equal(sends, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an A2A payment response stops the same dispatch across restarts", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "agent-intents-a2a-"));
  const dispatch = join(directory, "dispatch.json");
  const request = job();
  let sends = 0;
  mock.method(globalThis, "fetch", async (_url: URL, init?: RequestInit) => {
    if (!init?.method) return Response.json(card);
    sends++;
    assert.equal(new Headers(init.headers).has("Payment-Signature"), false);
    return new Response(null, { status: 402, headers: { "Payment-Required": "provider-pricing" } });
  });
  try {
    await assert.rejects(createA2aProvider(settings, capabilities).execute(request, work, dispatch), /HTTP 402/);
    await assert.rejects(createA2aProvider(settings, capabilities).execute(request, work, dispatch), /HTTP 402/);
    assert.equal(sends, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
