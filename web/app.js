const $ = (id) => document.getElementById(id);
const form = $("job-form");
const submit = $("submit");
const fields = $("job-fields");
const initialTimeline = $("timeline").innerHTML;
let currentJob;
let viewVersion = 0;
let historyVersion;
let refreshingHistory = false;
let lastRender;
let receiptsFor;
let reconnecting = false;
let pollTimer;
let toastTimer;
let posting = false;
let restoringJob = false;
let availabilityByTask = {};
let definitions = new Map();
let checklistDefaults = [];
let renderedTask;
let reviewPending = false;
let reviewContext;
const drafts = new Map();

const phases = {
  matching: ["Finding solvers", "active", 0],
  awarded: ["Awarded", "active", 1],
  verifying: ["Verifying", "active", 2],
  awaiting_review: ["Needs your review", "warning", 2],
  paid: ["Paid", "success", 4],
  refunded: ["Refunded", "warning", 4],
  no_match: ["No match", "warning", 0],
  interrupted: ["Interrupted", "warning", -1],
};
const priorities = { balanced: "Balanced", lowest_fee: "Favor lower fees", fastest: "Favor faster delivery" };
const invoiceTask = "invoice.reconcile";
const extractTask = "data.extract.json";
const expressionTask = "code.implement.expression";
const activeStatuses = ["matching", "awarded", "verifying", "awaiting_review", "interrupted"];
let jobStorage = sessionStorage;
let storagePrefix = "agent-intents.";
const activeJobKey = () => storagePrefix + "active-job";
const reviewKeyName = (id) => storagePrefix + "review-key." + id;
const savedReviewKey = (id) => jobStorage.getItem(reviewKeyName(id));
const historyPrefix = () => storagePrefix + "job.";
const jobId = /^0x[\da-f]{64}$/;

const escape = (input) => String(input ?? "").replace(/[&<>"']/g, (key) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[key]);
const abbreviate = (hex) => hex.slice(0, 10) + "…" + hex.slice(-7);
const address = (label, hex) => '<div><dt>' + escape(label) + '</dt><dd><button type="button" class="address" data-copy="' + escape(hex) + '" aria-label="Copy ' + escape(label) + '">' + escape(abbreviate(hex)) + '</button></dd></div>';
const value = (label, text) => '<div><dt>' + escape(label) + '</dt><dd>' + escape(text) + '</dd></div>';
const amount = (number) => "$" + escape(number);
const setError = (message) => {
  $("form-error").hidden = !message;
  $("form-error").textContent = message ?? "";
};

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || "The demo cannot load this request.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function knownJobs() {
  const prefix = historyPrefix();
  return Object.keys(jobStorage).flatMap((key) => {
    if (!key.startsWith(prefix)) return [];
    const id = key.slice(prefix.length);
    if (!jobId.test(id)) return [];
    try {
      const record = JSON.parse(jobStorage.getItem(key));
      if (!record || !definitions.has(record.capability) || !Number.isFinite(record.openedAt) ||
        !Object.hasOwn(phases, record.status)) return [];
      return [{ ...record, id }];
    } catch {
      return [];
    }
  }).sort((a, b) => b.openedAt - a.openedAt);
}

function rememberJob({ id, capability, openedAt, status }) {
  const key = historyPrefix() + id;
  const saved = JSON.stringify({ capability, openedAt, status });
  if (jobStorage.getItem(key) !== saved) jobStorage.setItem(key, saved);
  if (!activeStatuses.includes(status)) jobStorage.removeItem(reviewKeyName(id));
}

function renderHistory() {
  const jobs = knownJobs();
  $("job-navigation").hidden = jobs.length === 0;
  $("job-count").textContent = jobs.length === 1 ? "1 job" : jobs.length + " jobs";
  const version = JSON.stringify([jobs, currentJob]);
  if (version === historyVersion) return;
  historyVersion = version;

  const list = $("job-list");
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.job : undefined;
  list.replaceChildren();
  for (const job of jobs) {
    const row = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.job = job.id;
    if (job.id === currentJob) button.setAttribute("aria-current", "true");
    const label = document.createElement("span");
    label.textContent = definitions.get(job.capability).title;
    const time = document.createElement("time");
    const opened = new Date(job.openedAt);
    time.dateTime = opened.toISOString();
    time.textContent = opened.toLocaleString([], { dateStyle: "short", timeStyle: "short" }) + " · #" + job.id.slice(2, 10);
    label.append(time);
    const status = document.createElement("span");
    const [name, tone] = phases[job.status];
    status.className = "state " + tone;
    status.textContent = name;
    button.append(label, status);
    row.append(button);
    list.append(row);
    if (focused === job.id) button.focus({ preventScroll: true });
  }
}

async function refreshHistory() {
  if (refreshingHistory || !$("job-history").open || document.hidden) return;
  refreshingHistory = true;
  try {
    const jobs = knownJobs().filter((job) => job.id !== currentJob && activeStatuses.includes(job.status));
    for (let offset = 0; offset < jobs.length; offset += 8) {
      await Promise.all(jobs.slice(offset, offset + 8).map(async ({ id }) => {
        if (id === currentJob) return;
        try {
          const job = await api("/api/intents/" + id);
          if (id !== currentJob) rememberJob(job);
        } catch (error) {
          if (error.status === 404 && id !== currentJob) {
            jobStorage.removeItem(historyPrefix() + id);
            jobStorage.removeItem(reviewKeyName(id));
          }
        }
      }));
    }
    renderHistory();
  } finally {
    refreshingHistory = false;
  }
}

function clearJobView() {
  ++viewVersion;
  clearTimeout(pollTimer);
  currentJob = undefined;
  lastRender = undefined;
  reviewContext = undefined;
  restoringJob = false;
  reconnecting = false;
  $("timeline").innerHTML = initialTimeline;
  $("activity-kind").textContent = "Matching, verification, and settlement";
  $("job-state").textContent = "Ready";
  $("job-state").className = "state";
  for (const id of ["outcome", "review-panel", "receipt-actions", "review-error"]) $(id).hidden = true;
  setFormBusy(false, "Submit intent ");
  renderHistory();
}

function setFormBusy(busy, buttonLabel) {
  fields.disabled = busy;
  submit.disabled = busy;
  for (const button of $("category-list").querySelectorAll("button")) button.disabled = busy;
  submit.firstChild.textContent = buttonLabel;
}

function openJob(id, restore = false) {
  const version = ++viewVersion;
  currentJob = id;
  lastRender = undefined;
  restoringJob = restore;
  jobStorage.setItem(activeJobKey(), id);
  setFormBusy(true, "Loading job… ");
  $("review-panel").hidden = true;
  $("outcome").hidden = true;
  $("receipt-actions").hidden = true;
  $("review-error").hidden = true;
  $("activity-kind").textContent = "Fetching job details";
  $("job-state").textContent = "Loading";
  $("job-state").className = "state active";
  $("timeline").innerHTML = initialTimeline;
  reconnecting = false;
  renderHistory();
  return poll(id, version);
}

function step(number, title, text, status, extra = "") {
  const symbol = status === "done" ? "✓" : status === "stopped" ? "–" : number;
  return '<li class="' + status + '"><span class="step-icon" aria-hidden="true">' + symbol +
    '</span><div><strong>' + title + '</strong><p>' + text + '</p>' + extra + '</div></li>';
}

function showAvailability(count) {
  const label = $("availability");
  label.parentElement.classList.toggle("empty", !count);
  const custom = definitions.get($("capability").value)?.input === "brief";
  const text = count === undefined ? "Availability unavailable" : custom ?
    (count === 0 ? "No registered specialists" : count + (count === 1 ? " registered specialist" : " registered specialists")) :
    count === 0 ? "No solvers available" : count + (count === 1 ? " solver available" : " solvers available");
  if (label.textContent !== text) label.textContent = text;
}

function updateTask() {
  const capability = $("capability").value;
  const definition = definitions.get(capability);
  if (!definition) return;
  $("invoice-input").hidden = capability !== invoiceTask;
  $("payment-scenario").hidden = capability !== invoiceTask;
  $("extract-input").hidden = capability !== extractTask;
  $("expression-input").hidden = capability !== expressionTask;
  $("catalog-input").hidden = definition.input === "existing";
  $("criteria-input").hidden = definition.acceptance !== "review";
  $("task-description").textContent = definition.description;
  $("acceptance-rule").textContent = definition.rule;
  if (renderedTask !== capability) {
    if (renderedTask) drafts.set(renderedTask, {
      source: $("task-source").value, criteria: $("criteria").value,
    });
    const isBrief = definition.input === "brief";
    $("source-label").textContent = isBrief ? "What should the specialist deliver?" : "Task inputs";
    $("source-hint").textContent = isBrief ?
      "Describe the outcome and constraints. The local custom worker bids on the exact brief and checklist it was given." :
      "Edit the sample inputs in JSON. Use sample data when testing.";
    const draft = drafts.get(capability);
    $("task-source").value = draft?.source ?? (definition.sample ? JSON.stringify(definition.sample, null, 2) : "");
    $("criteria").value = draft?.criteria ?? (definition.acceptance === "review" ? checklistDefaults.join("\n") : "");
    renderedTask = capability;
  }
  showAvailability(availabilityByTask[capability]);
}

function workFromForm(terms) {
  const capability = terms.get("capability");
  if (capability === invoiceTask) return { capability, scenario: terms.get("scenario") };
  if (capability === extractTask) return { capability, document: terms.get("document") };
  if (capability !== expressionTask) {
    const definition = definitions.get(capability);
    const source = String(terms.get("taskSource") ?? "").trim();
    if (!source) throw new Error("Enter the task inputs or a brief.");
    if (definition.input === "template") {
      try { JSON.parse(source); } catch { throw new Error("Enter valid JSON for this task's inputs."); }
    }
    if (definition.acceptance !== "review") return { capability, source };
    const checklist = String(terms.get("criteria") ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!checklist.length || checklist.length > 8 || checklist.some((line) => line.length > 80)) {
      throw new Error("Add 1–8 acceptance criteria, up to 80 characters per line.");
    }
    return { capability, source, checklist };
  }
  const brief = String(terms.get("brief")).trim();
  const lines = String(terms.get("cases")).trim().split(/\r?\n/);
  if (!brief || lines.length < 2 || lines.length > 12) throw new Error("Add a brief and 2–12 test cases.");
  const cases = lines.map((line) => {
    const match = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(line);
    if (!match) throw new Error("Enter an input and expected integer on each line, separated by a comma.");
    const [input, expected] = match.slice(1).map(Number);
    if ([input, expected].some((value) => !Number.isSafeInteger(value) || Math.abs(value) > 1000000)) {
      throw new Error("Use test values between −1,000,000 and 1,000,000.");
    }
    return { input, expected };
  });
  if (new Set(cases.map(({ input }) => input)).size !== cases.length) throw new Error("Use each input only once.");
  return { capability: expressionTask, brief, cases };
}

$("capability").addEventListener("change", () => { setError(); updateTask(); });

function showArtifact({ artifact, checks }) {
  if (artifact.kind === "report") {
    const reportRows = artifact.rows.map((row) => value(row.label, row.value)).join("");
    const failedChecks = checks.filter((check) => !check.passed);
    return '<dl class="work-output" aria-label="Delivered report">' + reportRows + '</dl>' +
      (failedChecks.length ? '<p>Failed checks include ' + failedChecks.map(({ label }) => escape(label)).join(", ") + '.</p>' : "");
  }
  if (artifact.kind === "fields") {
    const records = checks.map((check) => value(
      check.label.charAt(0).toUpperCase() + check.label.slice(1),
      artifact.fields[check.label] + (check.passed ? "" : " · Does not match"),
    )).join("");
    return '<dl class="work-output" aria-label="Extracted fields">' + records + '</dl>';
  }
  const rows = checks.map((check) => '<tr><td>' + escape(check.input) + '</td><td>' +
    escape(check.expected) + '</td><td>' + escape(check.observed ?? "No value") + '</td><td class="' +
    (check.passed ? 'passed">Passed' : 'failed">Failed') + '</td></tr>').join("");
  return '<div class="work-output"><table class="result-table" aria-label="Expression test results"><thead><tr>' +
    '<th scope="col">Input</th><th scope="col">Expected</th><th scope="col">Observed</th><th scope="col">Result</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table><details><summary>View expression instructions</summary><pre>' +
    escape(JSON.stringify(artifact.instructions, null, 2)) + '</pre></details></div>';
}

function render(job) {
  rememberJob(job);
  renderHistory();
  const [label, tone, stage] = phases[job.status];
  const state = $("job-state");
  const refundAvailable = job.status === "interrupted" && Date.now() >= job.deadline * 1000;
  const change = JSON.stringify([job, refundAvailable]);
  if (change === lastRender) return;
  lastRender = change;

  if (state.textContent !== label) $("announcement").textContent = label;
  state.textContent = label;
  state.className = "state " + tone;
  $("activity-kind").textContent = definitions.get(job.capability)?.title ?? job.capability;

  const replies = job.responses === 1 ? "1 bid received" : job.responses + " bids received";
  const bids = job.bids.length ? '<div class="bid-list">' + job.bids.map((bid) => {
    const won = job.winner?.solver === bid.solver;
    const history = bid.history.resolved === 0 ? "New solver" : bid.history.verified + " of " + bid.history.resolved + " verified deliveries";
    return '<div class="bid ' + (won ? "winner" : "") + '"><span>' + escape(bid.name) +
      (won ? " · selected" : "") + '</span><span class="price">' + amount(bid.fee) + '</span><span class="eta">· ' + bid.etaSeconds +
      ' s</span><span class="score" aria-label="Score out of 100">' + bid.score.toFixed(2) + '</span><span class="history">' + history + '</span></div>';
  }).join("") + '</div>' : "";

  const matchText = job.status === "no_match" ? "No eligible bids remained when matching closed." :
    job.status === "matching" ? "Collecting live bids · " + replies : replies + " from available solvers.";
  const nextBid = job.bids[1];
  const tieBreak = job.winner && nextBid?.score === job.winner.score ?
    (nextBid.fee !== job.winner.fee ? "lower fee" :
      nextBid.etaSeconds !== job.winner.etaSeconds ? "shorter quoted delivery" : "solver address order") : null;
  const awardText = tieBreak ? escape(job.winner.name) + " won the score tie on " + tieBreak + "." :
    job.winner ? escape(job.winner.name) + " scored highest for “" + escape(priorities[job.selection]) + "”." :
    "Matching ranks eligible bids by “" + escape(priorities[job.selection]) + "”.";
  const weights = '<p class="ranking-note">Fee ' + job.weights.fee + '% · Speed ' + job.weights.speed + '% · Track record ' + job.weights.reliability + '%</p>';
  const isInvoice = job.capability === invoiceTask;
  const checks = job.evidence?.checks;
  const verifyText = job.buyerReview ? (job.settlement ?
    (job.policyEvaluated === true ? "The buyer accepted the deliverable." : job.policyEvaluated === false ?
      "The buyer declined the deliverable." : job.evidence ? "The review expired." : "No deliverable reached review.") :
    "The buyer reviews the deliverable against the signed checklist.") :
    !job.evidence ? "The verifier checks the work against the signed acceptance rule." : isInvoice ?
    amount(job.evidence.actual) + " observed · " + amount(job.invoice.expected) + " expected." :
    checks.filter((check) => check.passed).length + " of " + checks.length +
    (job.capability === extractTask ? " fields matched the source." : job.capability === expressionTask ? " tests passed." : " checks passed.");
  const output = checks && (job.settlement || job.status === "awaiting_review") ? showArtifact(job.evidence) : "";
  const settlementText = job.settlement ? (job.policyEvaluated === true ? "Circuit accepted the submitted result." :
    job.policyEvaluated === false ? "Circuit rejected the submitted result." : "Escrow returned the budget.") :
    "The circuit decision determines payout or refund.";
  const completed = [Boolean(job.award), Boolean(job.award), job.policyEvaluated !== undefined, Boolean(job.settlement)];
  const stopped = job.status === "no_match" || job.status === "interrupted" ||
    (job.status === "refunded" && job.policyEvaluated === undefined);
  const failureStep = job.award ? 2 : job.responses ? 1 : 0;
  const stepStatus = (index) => completed[index] ? "done" :
    stopped && index === failureStep ? "stopped" : stage === index ? "active" : "";
  $("timeline").innerHTML =
    step(1, "Find available solvers", matchText, stepStatus(0), bids) +
    step(2, "Award the job", awardText, stepStatus(1), job.winner ? weights : "") +
    step(3, job.buyerReview ? "Buyer review" : "Verify the result", verifyText, stepStatus(2), output) +
    step(4, "Settle escrow", settlementText, stepStatus(3));

  const outcome = $("outcome");
  const isPaid = job.status === "paid";
  outcome.hidden = !job.settlement && job.status !== "interrupted";
  if (job.settlement) {
    outcome.className = "outcome" + (isPaid ? "" : " warning");
    const outcomeTitle = isPaid ? (isInvoice ? "Invoice matched" : "Work accepted") : job.status === "no_match" ? "No eligible bid" :
      job.policyEvaluated === false ? (isInvoice ? "Payment amount differs" : job.buyerReview ? "Work declined" : "Acceptance rule failed") : "Escrow refunded";
    const outcomeDescription = isPaid ? escape(job.winner.name) + " was paid. " + amount(job.settlement.refunded) + " returned to buyer." :
      "The full fee budget was returned to the buyer.";
    outcome.innerHTML = '<div><strong>' + outcomeTitle + '</strong><p>' + outcomeDescription +
      '</p></div><span class="value">' + amount(isPaid ? job.settlement.paid : job.settlement.refunded) + '</span>';
  } else if (job.status === "interrupted") {
    const deadline = new Date(job.deadline * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    outcome.className = "outcome warning";
    outcome.innerHTML = '<div><strong>Job paused</strong><p>Escrow refund is available after ' + escape(deadline) +
      '.</p></div>' + (refundAvailable ? '<button type="button" class="secondary" data-refund>Refund</button>' : "");
  }

  const receipts = $("receipt-actions");
  const rows = $("receipt-data");
  receipts.hidden = !job.funding;
  if (receiptsFor !== job.id) {
    rows.replaceChildren();
    receiptsFor = job.id;
  }
  const entries = {
    intent: ["Intent ID", job.id],
    specification: ["Signed specification hash", job.specHash],
    funding: ["Funding transaction", job.funding],
    award: ["Award transaction", job.award],
    payment: ["Payment transaction", job.evidence?.transaction],
    submitted: ["Submission transaction", job.evidence?.submission],
    settlement: ["Settlement transaction", job.settlement?.transaction],
  };
  for (const [key, [entryLabel, hash]] of Object.entries(entries)) {
    if (!hash || rows.querySelector("[data-receipt=" + key + "]")) continue;
    rows.insertAdjacentHTML("beforeend", address(entryLabel, hash));
    rows.lastElementChild.dataset.receipt = key;
  }

  const reviewPanel = $("review-panel");
  reviewPanel.hidden = job.status !== "awaiting_review";
  if (!reviewPanel.hidden) {
    const context = reviewContext?.id === job.id ? reviewContext : undefined;
    const deadline = new Date(job.deadline * 1000).toLocaleString([], {
      day: "numeric", month: "short", hour: "numeric", minute: "2-digit", second: "2-digit",
    });
    $("review-deadline").textContent = "Review by " + deadline + ". Escrow refunds after the deadline.";
    $("review-source").textContent = context?.source ?? "Signed inputs unavailable.";
    $("review-checklist").innerHTML = (context?.checklist ?? job.checklist).map((item) => "<li>" + escape(item) + "</li>").join("");
    const key = savedReviewKey(job.id);
    for (const button of reviewPanel.querySelectorAll("button")) button.disabled = reviewPending || !key || !context;
    if (!key || !context) {
      $("review-error").textContent = !key ?
        (jobStorage === localStorage ? "Review access needs the original browser profile and local URL." :
          "Open the browser tab that submitted this job to review it.") : "Loading the signed inputs…";
      $("review-error").hidden = false;
    } else if (!reviewPending) {
      $("review-error").hidden = true;
    }
  }
  const busy = activeStatuses.includes(job.status);
  setFormBusy(busy, job.status === "interrupted" ? "Escrow awaiting refund " :
    job.status === "awaiting_review" ? "Awaiting your review " : busy ? "Intent submitted " : "Submit another intent ");
}

async function poll(id, version) {
  if (version !== viewVersion) return;
  clearTimeout(pollTimer);
  try {
    const job = await api("/api/intents/" + id);
    if (version !== viewVersion) return;
    if (job.buyerReview && !job.settlement && reviewContext?.id !== id) {
      const key = savedReviewKey(id);
      if (key) {
        const signed = await api("/api/intents/" + id + "/review", { headers: { "X-Review-Key": key } }).catch(() => undefined);
        if (version !== viewVersion) return;
        if (signed) {
          reviewContext = { id, ...signed };
          lastRender = undefined;
        }
      }
    }
    if (restoringJob) {
      $("capability").value = job.capability;
      updateTask();
      if (reviewContext?.id === id) {
        $("task-source").value = reviewContext.source;
        $("criteria").value = reviewContext.checklist.join("\n");
      }
      restoringJob = false;
    }
    if (reconnecting) {
      reconnecting = false;
      setError();
    }
    render(job);
    if (activeStatuses.includes(job.status)) {
      pollTimer = setTimeout(() => void poll(id, version), ["interrupted", "awaiting_review"].includes(job.status) ? 1500 : 300);
    }
  } catch (error) {
    if (version !== viewVersion) return;
    if (error.status === 404) {
      if (jobStorage.getItem(activeJobKey()) === id) jobStorage.removeItem(activeJobKey());
      jobStorage.removeItem(reviewKeyName(id));
      jobStorage.removeItem(historyPrefix() + id);
      clearJobView();
      setError("This job is unavailable. The local chain may have been restarted.");
      return;
    }
    reconnecting = true;
    setError("Reconnecting to the same job…");
    pollTimer = setTimeout(() => void poll(id, version), 1200);
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (posting || fields.disabled) return;
  const terms = new FormData(form);
  let work;
  try {
    work = workFromForm(terms);
  } catch (error) {
    setError(error.message);
    return;
  }
  const rawFee = String(terms.get("maxFee")).trim();
  if (!/^\d{1,2}(?:\.\d{1,2})?$/.test(rawFee) || Number(rawFee) === 0) {
    setError("Enter a max fee from $0.01 to $99.99.");
    $("max-fee").focus();
    return;
  }
  const [whole, cents = ""] = rawFee.split(".");
  const maxFee = Number(whole).toString() + "." + cents.padEnd(2, "0");
  posting = true;
  setFormBusy(true, "Funding escrow… ");
  setError();
  try {
    const { id, reviewKey } = await api("/api/intents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        work, maxFee, minutes: Number(terms.get("minutes")), selection: terms.get("selection"),
      }),
    });
    if (reviewKey) jobStorage.setItem(reviewKeyName(id), reviewKey);
    rememberJob({ id, capability: work.capability, openedAt: Date.now(), status: "matching" });
    await openJob(id);
    $("activity-title").focus();
  } catch (error) {
    setError(error.message);
    setFormBusy(false, "Submit intent ");
  } finally {
    posting = false;
  }
});

document.addEventListener("click", async (event) => {
  const target = event.target.closest("button");
  if (!target) return;
  if (target.id === "new-intent" && !posting && !reviewPending) {
    if (jobStorage.getItem(activeJobKey()) === currentJob) jobStorage.removeItem(activeJobKey());
    clearJobView();
    setError();
    $("capability").focus();
  }
  if (target.dataset.job && !posting && !reviewPending && target.dataset.job !== currentJob) {
    setError();
    await openJob(target.dataset.job);
    $("activity-title").focus();
  }
  if (target.dataset.category && !fields.disabled) {
    $("capability").value = target.dataset.category;
    setError();
    updateTask();
    $("capability").focus();
  }
  if (target.dataset.review && currentJob && !reviewPending) {
    const id = currentJob;
    const reviewKey = savedReviewKey(id);
    if (!reviewKey) return;
    const errorBox = $("review-error");
    const buttons = $("review-panel").querySelectorAll("button");
    reviewPending = true;
    for (const button of buttons) button.disabled = true;
    errorBox.hidden = true;
    try {
      const job = await api("/api/intents/" + id + "/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accept: target.dataset.review === "accept", reviewKey }),
      });
      jobStorage.removeItem(reviewKeyName(id));
      render(job);
      $("activity-title").focus();
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
      for (const button of buttons) button.disabled = false;
    } finally {
      reviewPending = false;
    }
  }
  if (target.dataset.copy) {
    const toast = $("toast");
    try {
      await navigator.clipboard.writeText(target.dataset.copy);
      toast.textContent = "Copied";
    } catch {
      toast.textContent = target.dataset.copy;
    }
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 2100);
  }
  if (target.hasAttribute("data-refund") && currentJob) {
    const id = currentJob;
    target.disabled = true;
    try {
      const job = await api("/api/intents/" + id + "/refund", { method: "POST" });
      if (currentJob === id) render(job);
      else { rememberJob(job); renderHistory(); }
    } catch (error) {
      setError(error.message);
      target.disabled = false;
    }
  }
});

$("job-history").addEventListener("toggle", () => void refreshHistory());

try {
  const config = await api("/api/catalog");
  if (config.sessionId) {
    jobStorage = localStorage;
    storagePrefix += config.sessionId + ".";
  }
  availabilityByTask = config.availability;
  definitions = new Map(config.catalog.map((definition) => [definition.id, definition]));
  checklistDefaults = config.defaultChecklist;
  const choices = $("capability");
  choices.replaceChildren();
  for (const category of config.categories) {
    const tasks = config.catalog.filter(({ category: id }) => id === category.id);
    const group = document.createElement("optgroup");
    group.label = category.label;
    for (const task of tasks) group.append(new Option(
      task.input === "brief" ? "Custom brief · " + category.label : task.title, task.id,
    ));
    choices.append(group);
    const item = document.createElement("li");
    const title = document.createElement("strong");
    title.textContent = category.label;
    const examples = document.createElement("span");
    examples.textContent = category.examples;
    const actions = document.createElement("div");
    actions.className = "category-actions";
    for (const task of tasks) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.category = task.id;
      button.textContent = task.input === "brief" ? "Custom brief" : "Try sample";
      button.setAttribute("aria-label", button.textContent + " for " + category.label);
      actions.append(button);
    }
    item.append(title, examples, actions);
    $("category-list").append(item);
  }
  $("category-count").textContent = config.categories.length + " categories";
  choices.value = invoiceTask;
  $("document").value = config.samples[extractTask];
  $("brief").value = config.samples[expressionTask].brief;
  $("cases").value = config.samples[expressionTask].cases.map(({ input, expected }) => input + ", " + expected).join("\n");
  updateTask();
  setInterval(() => {
    if (document.hidden) return;
    void refreshHistory();
    void api("/api/catalog").then((latest) => {
      availabilityByTask = latest.availability;
      showAvailability(availabilityByTask[$("capability").value]);
    }, () => showAvailability());
  }, 2500);
  $("invoice-ref").textContent = config.invoice.reference;
  $("invoice-vendor").textContent = config.invoice.vendor;
  $("invoice-value").textContent = "$" + config.invoice.expected;
  const onFork = config.processorSource === "xlayer-fork";
  $("environment-label").textContent = onFork ? "X Layer local fork" : config.savesOnShutdown ? "Saved local session" : "Local demo";
  $("network-chain").textContent = onFork ? "X Layer fork · TapeOut" : "Chain " + config.chainId + " · TAP-02";
  $("network-data").innerHTML = address("Escrow address", config.escrow) +
    address(onFork ? "TapeOut processor" : "Local processor address", config.processor) +
    (config.forkBlock ? value("X Layer source block", config.forkBlock) : "") +
    (config.publication ? address("Fork circuit publication", config.publication) : "") +
    value("Circuit", "#" + config.circuitId + " · " + config.gates + " NAND gates") +
    address("Netlist hash", config.netlistHash);
  submit.disabled = false;
  renderHistory();
  const saved = jobStorage.getItem(activeJobKey());
  if (saved) {
    const previousKey = jobStorage.getItem("agent-intents.review-key");
    if (previousKey && !savedReviewKey(saved)) jobStorage.setItem(reviewKeyName(saved), previousKey);
    if (previousKey) jobStorage.removeItem("agent-intents.review-key");
    if (jobId.test(saved)) void openJob(saved, true);
  }
} catch (error) {
  setError(error.message);
  showAvailability();
}
