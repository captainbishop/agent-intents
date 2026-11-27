const $ = (id) => document.getElementById(id);
const form = $("job-form");
const submit = $("submit");
const fields = $("job-fields");
let currentJob;
let lastRender;
let receiptsFor;
let reconnecting = false;
let pollTimer;
let toastTimer;
let posting = false;
let restoringJob = false;
let availabilityByTask = {};

const phases = {
  matching: ["Finding solvers", "active", 0],
  awarded: ["Awarded", "active", 1],
  verifying: ["Verifying", "active", 2],
  paid: ["Paid", "success", 4],
  refunded: ["Refunded", "warning", 4],
  no_match: ["No match", "warning", 0],
  interrupted: ["Interrupted", "warning", -1],
};
const priorities = { balanced: "Balanced", lowest_fee: "Favor lower fees", fastest: "Favor faster delivery" };
const invoiceTask = "invoice.reconcile";
const extractTask = "data.extract.json";
const expressionTask = "code.implement.expression";
const taskCopy = {
  [invoiceTask]: ["Reconcile a stablecoin payment", "Payment amount must equal the invoice total."],
  [extractTask]: ["Turn a source document into JSON", "All three fields must match the source text."],
  [expressionTask]: ["Deliver an expression that passes tests", "The expression must return the expected result for every test."],
};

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

function step(number, title, text, status, extra = "") {
  const symbol = status === "done" ? "✓" : status === "stopped" ? "–" : number;
  return '<li class="' + status + '"><span class="step-icon" aria-hidden="true">' + symbol +
    '</span><div><strong>' + title + '</strong><p>' + text + '</p>' + extra + '</div></li>';
}

function showAvailability(count) {
  const label = $("availability");
  label.parentElement.classList.toggle("empty", !count);
  const text = count === undefined ? "Availability unavailable" :
    count === 0 ? "No solvers available" : count + (count === 1 ? " solver available" : " solvers available");
  if (label.textContent !== text) label.textContent = text;
}

function updateTask() {
  const capability = $("capability").value;
  $("invoice-input").hidden = capability !== invoiceTask;
  $("payment-scenario").hidden = capability !== invoiceTask;
  $("extract-input").hidden = capability !== extractTask;
  $("expression-input").hidden = capability !== expressionTask;
  $("task-description").textContent = taskCopy[capability][0];
  $("acceptance-rule").textContent = taskCopy[capability][1];
  showAvailability(availabilityByTask[capability]);
}

function workFromForm(terms) {
  const capability = terms.get("capability");
  if (capability === invoiceTask) return { capability, scenario: terms.get("scenario") };
  if (capability === extractTask) return { capability, document: terms.get("document") };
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
  const [label, tone, stage] = phases[job.status];
  const state = $("job-state");
  const refundAvailable = job.status === "interrupted" && Date.now() >= job.deadline * 1000;
  const change = JSON.stringify([job, refundAvailable]);
  if (change === lastRender) return;
  lastRender = change;

  if (state.textContent !== label) $("announcement").textContent = label;
  state.textContent = label;
  state.className = "state " + tone;
  $("activity-kind").textContent = taskCopy[job.capability][0];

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
  const verifyText = !job.evidence ? "The verifier checks the work against the signed acceptance rule." : isInvoice ?
    amount(job.evidence.actual) + " observed · " + amount(job.invoice.expected) + " expected." :
    checks.filter((check) => check.passed).length + " of " + checks.length +
    (job.capability === extractTask ? " fields matched the source." : " tests passed.");
  const output = checks && job.settlement ? showArtifact(job.evidence) : "";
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
    step(3, "Verify the result", verifyText, stepStatus(2), output) +
    step(4, "Settle escrow", settlementText, stepStatus(3));

  const outcome = $("outcome");
  const isPaid = job.status === "paid";
  outcome.hidden = !job.settlement && job.status !== "interrupted";
  if (job.settlement) {
    outcome.className = "outcome" + (isPaid ? "" : " warning");
    const outcomeTitle = isPaid ? (isInvoice ? "Invoice matched" : "Work accepted") : job.status === "no_match" ? "No eligible bid" :
      job.policyEvaluated === false ? (isInvoice ? "Payment amount differs" : "Acceptance rule failed") : "Escrow refunded";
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

  const busy = ["matching", "awarded", "verifying", "interrupted"].includes(job.status);
  fields.disabled = busy;
  submit.disabled = busy;
  submit.firstChild.textContent = job.status === "interrupted" ? "Escrow awaiting refund " :
    busy ? "Intent submitted " : "Submit another intent ";
}

async function poll(id) {
  clearTimeout(pollTimer);
  try {
    const job = await api("/api/intents/" + id);
    if (currentJob !== id) return;
    if (restoringJob) {
      $("capability").value = job.capability;
      updateTask();
      restoringJob = false;
    }
    if (reconnecting) {
      reconnecting = false;
      setError();
    }
    render(job);
    if (["matching", "awarded", "verifying", "interrupted"].includes(job.status)) {
      pollTimer = setTimeout(() => void poll(id), job.status === "interrupted" ? 1500 : 300);
    }
  } catch (error) {
    if (currentJob !== id) return;
    if (error.status === 404) {
      sessionStorage.removeItem("agent-intents.active-job");
      currentJob = undefined;
      restoringJob = false;
      fields.disabled = false;
      submit.disabled = false;
      submit.firstChild.textContent = "Submit intent ";
      setError("This job is unavailable. The local chain may have been restarted.");
      return;
    }
    reconnecting = true;
    setError("Reconnecting to the same job…");
    pollTimer = setTimeout(() => void poll(id), 1200);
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
  fields.disabled = true;
  submit.disabled = true;
  submit.firstChild.textContent = "Funding escrow… ";
  setError();
  try {
    const { id } = await api("/api/intents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        work, maxFee, minutes: Number(terms.get("minutes")), selection: terms.get("selection"),
      }),
    });
    currentJob = id;
    sessionStorage.setItem("agent-intents.active-job", id);
    await poll(id);
    $("activity-title").focus();
  } catch (error) {
    setError(error.message);
    fields.disabled = false;
    submit.disabled = false;
    submit.firstChild.textContent = "Submit intent ";
  } finally {
    posting = false;
  }
});

document.addEventListener("click", async (event) => {
  const target = event.target.closest("button");
  if (!target) return;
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
    target.disabled = true;
    try {
      const job = await api("/api/intents/" + currentJob + "/refund", { method: "POST" });
      render(job);
    } catch (error) {
      setError(error.message);
      target.disabled = false;
    }
  }
});

try {
  const config = await api("/api/catalog");
  availabilityByTask = config.availability;
  $("document").value = config.samples[extractTask];
  $("brief").value = config.samples[expressionTask].brief;
  $("cases").value = config.samples[expressionTask].cases.map(({ input, expected }) => input + ", " + expected).join("\n");
  updateTask();
  setInterval(() => {
    if (!document.hidden) void api("/api/catalog").then((latest) => {
      availabilityByTask = latest.availability;
      showAvailability(availabilityByTask[$("capability").value]);
    }, () => showAvailability());
  }, 2500);
  $("invoice-ref").textContent = config.invoice.reference;
  $("invoice-vendor").textContent = config.invoice.vendor;
  $("invoice-value").textContent = "$" + config.invoice.expected;
  const onFork = config.processorSource === "xlayer-fork";
  $("environment-label").textContent = onFork ? "X Layer local fork" : "Local demo";
  $("network-chain").textContent = onFork ? "X Layer fork · TapeOut" : "Chain " + config.chainId + " · TAP-02";
  $("network-data").innerHTML = address("Escrow address", config.escrow) +
    address(onFork ? "TapeOut processor" : "Local processor address", config.processor) +
    (config.forkBlock ? value("X Layer source block", config.forkBlock) : "") +
    (config.publication ? address("Fork circuit publication", config.publication) : "") +
    value("Circuit", "#" + config.circuitId + " · " + config.gates + " NAND gates") +
    address("Netlist hash", config.netlistHash);
  submit.disabled = false;
  const saved = sessionStorage.getItem("agent-intents.active-job");
  if (saved) {
    currentJob = saved;
    restoringJob = true;
    fields.disabled = true;
    submit.disabled = true;
    void poll(saved);
  }
} catch (error) {
  setError(error.message);
  showAvailability();
}
