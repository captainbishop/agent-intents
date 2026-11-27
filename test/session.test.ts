import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { startTestApplication } from "../web/app/server.ts";

test("a reviewed job resumes on the same escrow after a saved restart", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "agent-intents-session-"));
  const settings = { port: 0, bidWindowMs: 1000, sessionDir };
  const source = JSON.stringify({ audience: "Pilot team", topic: "Training starts on Monday.", nextStep: "Review the session notes." });
  const checklist = ["Mention the start day and the preparation step."];
  let app: Awaited<ReturnType<typeof startTestApplication>> | undefined;

  function read(path: string, options?: RequestInit) {
    assert.ok(app);
    return fetch(app.url + path, options);
  }
  async function json(path: string) { return read(path).then((response) => response.json()); }
  function post(path: string, input: unknown) {
    return read(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
  }

  try {
    app = await startTestApplication(settings);
    const originalCatalog = await json("/api/catalog");
    assert.equal(originalCatalog.savesOnShutdown, true);
    await assert.rejects(startTestApplication(settings), /already open/);
    const opened = await post("/api/intents", {
      work: { capability: "communication.draft", source, checklist }, maxFee: "5.00", minutes: 3,
    });
    assert.equal(opened.status, 202);
    const { id, reviewKey } = await opened.json();
    const path = "/api/intents/" + id;
    for (let attempt = 0; (await json(path)).status !== "awaiting_review"; attempt++) {
      if (attempt === 80) assert.fail("The job did not reach review");
      await wait(100);
    }
    const before = await json(path);
    const another = await post("/api/intents", {
      work: { capability: "support.route", source: JSON.stringify({
        issue: "billing", serviceBlocked: false, request: "Please resend this month's receipt.",
      }) }, maxFee: "5.00", minutes: 3,
    });
    assert.equal(another.status, 202);
    const pendingPath = "/api/intents/" + (await another.json()).id;
    await app.close();
    app = undefined;

    app = await startTestApplication(settings);
    const catalog = await json("/api/catalog");
    assert.equal(catalog.escrow, originalCatalog.escrow);
    assert.equal(catalog.sessionId, originalCatalog.sessionId);
    const restored = await json(path);
    assert.equal(restored.status, "awaiting_review");
    assert.equal(restored.funding, before.funding);
    assert.equal(restored.award, before.award);
    assert.deepEqual(restored.evidence, before.evidence);
    const context = await read(path + "/review", { headers: { "X-Review-Key": reviewKey } });
    assert.equal(context.status, 200);
    assert.deepEqual(await context.json(), { source, checklist });
    assert.equal((await post(path + "/review", { accept: true, reviewKey })).status, 200);
    const paid = await json(path);
    assert.equal(paid.status, "paid");
    assert.equal(paid.settlement.paid, paid.winner.fee);
    assert.equal((await post(path + "/review", { accept: true, reviewKey })).status, 409);
    let routed;
    for (let attempt = 0; attempt <= 80; attempt++) {
      routed = await json(pendingPath);
      if (routed.status === "paid") break;
      if (["no_match", "interrupted", "refunded"].includes(routed.status)) assert.fail("Unexpected resumed job state: " + routed.status);
      await wait(100);
    }
    assert.equal(routed?.status, "paid");
    await app.close();
    app = undefined;

    app = await startTestApplication({ ...settings, autoSolvers: false });
    assert.deepEqual((await json(path)).settlement, paid.settlement);
    assert.equal((await json(path)).status, "paid");
  } finally {
    await app?.close();
    await rm(join(sessionDir, "session.bin"), { force: true });
    await rm(join(sessionDir, "session.lock"), { force: true });
    await rmdir(sessionDir);
  }
});
