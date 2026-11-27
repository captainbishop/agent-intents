import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { spawn } from "node:child_process";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { startTestApplication } from "../web/app/server.ts";

let app: Awaited<ReturnType<typeof startTestApplication>>;
const common = { maxFee: "5.00", minutes: 3 };
before(async () => { app = await startTestApplication({ port: 0, bidWindowMs: 900 }); });
after(async () => { await app?.close(); });

const get = (path: string) => fetch(app.url + path).then((response) => response.json());
const post = (path: string, body: unknown) => fetch(app.url + path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

async function until(path: string, states: string[]) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await get(path);
    if (states.includes(result.status)) return result;
    if (["no_match", "interrupted", "refunded"].includes(result.status)) assert.fail("Unexpected result: " + result.status);
    await wait(100);
  }
  assert.fail("No result for " + path);
}

test("every category exposes a live template and a custom brief", async () => {
  const catalog = await get("/api/catalog");
  assert.equal(catalog.categories.length, 12);
  assert.equal(catalog.catalog.length, 24);
  for (const category of catalog.categories) {
    const tasks = catalog.catalog.filter((task: { category: string }) => task.category === category.id);
    assert.equal(tasks.length, 2);
    const example = tasks.find((task: { input: string }) => task.input !== "brief");
    const custom = tasks.find((task: { input: string }) => task.input === "brief");
    assert.ok(catalog.availability[example.id] >= 2);
    assert.equal(catalog.availability[custom.id], 0);
  }
});

const expected = [
  { capability: "research.evidence", label: "Study A", result: "Activation increased from 58% to 66%." },
  { capability: "planning.schedule", label: "Start", result: "13:30" },
  { capability: "operations.reserve", label: "Projected remaining", result: "55" },
  { capability: "support.route", label: "Queue", result: "Account access" },
  { capability: "monitoring.alert", label: "Breaching samples", result: "3, 5" },
  { capability: "analysis.compare", label: "Recommendation", result: "Standard" },
];
for (const { capability, label, result } of expected) {
  test(capability + " pays only after verifying the expected report", async () => {
    const { catalog } = await get("/api/catalog");
    const task = catalog.find(({ id }: { id: string }) => id === capability);
    const response = await post("/api/intents", { ...common, work: { capability, source: JSON.stringify(task.sample) } });
    assert.equal(response.status, 202);
    const { id } = await response.json();
    const job = await until("/api/intents/" + id, ["paid"]);
    assert.equal(job.bids.length, 2);
    assert.equal(job.policyEvaluated, true);
    assert.deepEqual(job.evidence.artifact.rows.find((row: { label: string }) => row.label === label), { label, value: result });
  });
}

test("contiguous calendar windows count as continuous availability", async () => {
  const source = JSON.stringify({ durationMinutes: 30, first: [[540, 560], [560, 580]], second: [[540, 580]] });
  const response = await post("/api/intents", { ...common, work: { capability: "planning.schedule", source } });
  assert.equal(response.status, 202);
  const { id } = await response.json();
  const job = await until("/api/intents/" + id, ["paid"]);
  assert.deepEqual(job.evidence.artifact.rows, [
    { label: "Start", value: "09:00" }, { label: "End", value: "09:30" },
  ]);
});

for (const [capability, accept] of [["communication.draft", true], ["media.storyboard", false], ["learning.practice", true]] as const) {
  test(capability + " waits for the buyer and settles the signed decision", async () => {
    const { catalog } = await get("/api/catalog");
    const entry = catalog.find(({ id }: { id: string }) => id === capability);
    const checklist = ["The result is ready to use."];
    const source = JSON.stringify(entry.sample);
    const response = await post("/api/intents", { ...common, work: { capability, source, checklist } });
    assert.equal(response.status, 202);
    const { id, reviewKey } = await response.json();
    const path = "/api/intents/" + id;
    assert.match(reviewKey, /^[0-9a-f]{64}$/);
    const waiting = await until(path, ["awaiting_review"]);
    assert.deepEqual(waiting.checklist, checklist);
    assert.equal(waiting.reviewKey, undefined);
    assert.equal(waiting.settlement, undefined);
    assert.equal((await fetch(app.url + path + "/review")).status, 403);
    const context = await fetch(app.url + path + "/review", { headers: { "X-Review-Key": reviewKey } });
    assert.equal(context.status, 200);
    assert.deepEqual(await context.json(), { source, checklist });
    assert.equal((await post(path + "/review", { accept, reviewKey: "0".repeat(64) })).status, 403);
    const reviewed = await post(path + "/review", { accept, reviewKey });
    assert.equal(reviewed.status, 200);
    const job = await reviewed.json();
    assert.equal(job.status, accept ? "paid" : "refunded");
    assert.equal(job.policyEvaluated, accept);
    assert.equal((await post(path + "/review", { accept: !accept, reviewKey })).status, 409);
  });
}

test("an independent specialist can bid on and deliver a custom brief", async () => {
  const work = { capability: "commission.research", source: "Summarize the supplied survey evidence.", checklist: ["Include an evidence summary."] };
  const artifact = { kind: "report", rows: [{ label: "Summary", value: "Thirty of forty participants selected option B." }] };
  const directory = await mkdtemp(join(tmpdir(), "intent-commission-"));
  const file = join(directory, "job.json");
  await writeFile(file, JSON.stringify({ work, artifact }));
  const worker = spawn(process.execPath, [fileURLToPath(new URL("../scripts/solver.ts", import.meta.url)),
    app.url, "Independent Researcher", "2.10", "12", "logs", work.capability],
    { windowsHide: true, stdio: "ignore", env: { ...process.env, SOLVER_JOB_FILE: file, SOLVER_PRIVATE_KEY: "" } });
  try {
    for (let attempt = 0; (await get("/api/catalog")).availability[work.capability] !== 1; attempt++) {
      if (attempt === 60 || worker.exitCode !== null) assert.fail("Independent agent did not advertise its custom capability");
      await wait(100);
    }
    const route = await post("/api/route", { outcome: work.source });
    assert.equal(route.status, 200);
    const plan = await route.json();
    assert.equal(plan.status, "ready");
    assert.equal(plan.work.capability, work.capability);
    assert.equal(plan.work.source, work.source);
    const response = await post("/api/intents", { ...common, work: { ...plan.work, checklist: work.checklist } });
    assert.equal(response.status, 202);
    const { id, reviewKey } = await response.json();
    const job = await until("/api/intents/" + id, ["awaiting_review"]);
    assert.equal(job.winner.name, "Independent Researcher");
    assert.deepEqual(job.evidence.artifact, artifact);
    const reviewed = await post("/api/intents/" + id + "/review", { accept: true, reviewKey });
    assert.equal(reviewed.status, 200);
    assert.equal((await reviewed.json()).settlement.paid, "2.10");
  } finally {
    worker.kill();
    await unlink(file);
    await rmdir(directory);
  }
});
