const $ = (id) => document.getElementById(id);
const form = $("job-form");
const draftForm = $("draft-form");
const submit = $("submit");
const fields = $("job-fields");
const requestInput = $("request");
const jobHistory = $("job-history");
const agentDirectory = $("agent-directory");
const agentEditor = $("agent-editor");
const agentForm = $("agent-form");
const registrySearch = $("registry-search");
const buyerApi = document.querySelector('meta[name="routemill-buyer-api"]')?.content;
let buyerToken;
let routePending = false;
let proposal;
let draftRequestId;
let routeDetails = {};
let draftTerms;
let draftView = "compose";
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
let definitions = new Map();
let reviewPending = false;
let reviewContext;
let live = true;
let workspaceDeployment;
let tokenSymbol = "";
let refreshingAvailability = false;
let refreshingPool = false;
let agentListVersion;
let availabilityVersion;
let agentPoolOpener;
let poolRevision = 0;
let listedAgents = new Map();
let editingAgent;
let savingAgent = false;
let registrySelection;
let registryResults = new Map();
let registryRequest;

const phases = {
  funding: ["Confirming escrow", "active", -1],
  funding_failed: ["Escrow not funded", "warning", -1],
  matching: ["Finding an agent", "active", 0],
  awarded: ["In progress", "active", 1],
  verifying: ["Verifying", "active", 2],
  awaiting_review: ["Needs your review", "warning", 2],
  paid: ["Paid", "success", 4],
  refunded: ["Refunded", "warning", 4],
  no_match: ["No match", "warning", 0],
  interrupted: ["Interrupted", "warning", -1],
};
const progressCopy = {
  funding: "Waiting for the funding transaction to confirm.",
  funding_failed: "The funding transaction did not open escrow. You can review and submit a new request.",
  matching: "We’re comparing offers.",
  verifying: "Checking your acceptance rule.",
  awaiting_review: "Check the delivered work before releasing the fee.",
};
const priorities = { balanced: "Balanced", lowest_fee: "Favor lower fees", fastest: "Favor faster delivery" };
const invoiceTask = "invoice.reconcile";
const extractTask = "data.extract.json";
const expressionTask = "code.implement.expression";
const activeStatuses = ["funding", "matching", "awarded", "verifying", "awaiting_review", "interrupted"];
const buyerJobs = Object.create(null);
let jobStorage = buyerApi ? {
  getItem: (key) => buyerJobs[key] ?? null,
  setItem: (key, data) => { buyerJobs[key] = data; },
  removeItem: (key) => { delete buyerJobs[key]; },
} : sessionStorage;
const legacyStoragePrefix = "agent-intents.";
const legacyReviewKey = legacyStoragePrefix + "review-key";
let storagePrefix = "routemill.";
const activeJobKey = () => storagePrefix + "active-job";
const reviewKeyName = (id) => storagePrefix + "review-key." + id;
const savedReviewKey = (id) => jobStorage.getItem(reviewKeyName(id));
const historyPrefix = () => storagePrefix + "job.";
const jobId = /^0x[\da-f]{64}$/;

const escape = (input) => String(input ?? "").replace(/[&<>"']/g, (key) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[key]);
const abbreviate = (hex) => hex.slice(0, 10) + "…" + hex.slice(-7);
const address = (label, hex) => '<div><dt>' + escape(label) + '</dt><dd class="receipt-value"><code>' +
  escape(abbreviate(hex)) + '</code><button type="button" class="address" data-copy="' + escape(hex) +
  '" aria-label="Copy ' + escape(label) + '">Copy</button></dd></div>';
const value = (label, text) => '<div><dt>' + escape(label) + '</dt><dd>' + escape(text) + '</dd></div>';
const amount = (number) => escape(number) + " " + escape(tokenSymbol);
const connectedAgents = (count) => count === 0 ? "No agents connected" : count + (count === 1 ? " agent connected" : " agents connected");
const availabilityRows = (steps) => steps.map(({ title, agents }) =>
  '<li><span>' + escape(title) + '</span><span class="availability-count' + (agents ? ' ready">' : ' missing">') +
  connectedAgents(agents) + "</span></li>").join("");
const setError = (message, id = "form-error") => {
  $(id).hidden = !message;
  $(id).textContent = message ?? "";
};
function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2100);
}

const post = (body) => ({
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

function acceptanceCriteria(input) {
  const checklist = String(input).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (checklist.length && checklist.length <= 8 && checklist.every((line) => line.length <= 80)) return checklist;
}

function feeAmount(input) {
  const raw = String(input).trim();
  if (!/^\d{1,2}(?:\.\d{1,2})?$/.test(raw) || Number(raw) === 0) return;
  const [whole, cents = ""] = raw.split(".");
  return Number(whole).toString() + "." + cents.padEnd(2, "0");
}

async function api(path, options) {
  if (workspaceDeployment) {
    options = { ...options, headers: { ...options?.headers, "X-Workspace-Deployment": workspaceDeployment } };
  }
  if (buyerApi) {
    options = { ...options, headers: { ...options?.headers, Authorization: "Bearer " + buyerToken },
      credentials: "omit", redirect: "error" };
  }
  const response = await fetch(buyerApi ? buyerApi + path : path, options);
  if (buyerApi && buyerToken && workspaceDeployment && response.status === 401) {
    buyerToken = undefined;
    location.reload();
  }
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || "The workspace couldn’t complete this request.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function renderAgentList(agents) {
  const version = JSON.stringify(agents);
  if (version === agentListVersion) return;
  agentListVersion = version;
  listedAgents = new Map(agents.map((agent) => [agent.wallet, agent]));
  const list = $("agent-list");
  const focusedWallet = document.activeElement?.dataset.editAgent;
  const message = $("agent-list-message");
  list.hidden = !agents.length;
  message.hidden = Boolean(agents.length);
  message.textContent = agents.length ? "" : "Approve a provider’s wallet to let it join the pool.";
  const connection = (connected) => '<span class="agent-connection' + (connected ? ' connected">Connected' : '">Offline') + '</span>';
  list.innerHTML = agents.map((agent) => {
    const capabilities = agent.capabilities.map(({ id, connected }) =>
      "<li><span>" + escape(definitions.get(id)?.title ?? id) + "</span>" + connection(connected) + "</li>").join("");
    return '<li class="agent-entry"><div class="agent-entry-header"><strong><bdi>' +
      escape(agent.name ?? "Approved wallet") + "</bdi></strong>" + connection(agent.connected) +
      "</div><code>" + escape(agent.wallet) + '</code><ul class="agent-capabilities" role="list">' +
      capabilities + '</ul><button type="button" class="secondary agent-edit" data-edit-agent="' +
      escape(agent.wallet) + '" aria-label="Edit access for ' + escape(agent.name ?? abbreviate(agent.wallet)) + '">Edit access</button></li>';
  }).join("");
  if (focusedWallet) focusAgentAction(focusedWallet);
}

function focusAgentAction(wallet) {
  const edit = [...$("agent-list").querySelectorAll("[data-edit-agent]")].find((button) => button.dataset.editAgent === wallet);
  (edit ?? $("agent-add")).focus();
}

function openAgentPool(trigger) {
  agentPoolOpener = trigger;
  $("agent-pool-feedback").textContent = "";
  agentDirectory.showModal();
  void refreshAgentPool();
}

function showAgentEditor(agent, selection) {
  editingAgent = agent;
  registrySelection = selection;
  const wallet = $("agent-wallet");
  wallet.value = agent?.wallet ?? selection?.wallet ?? "";
  wallet.readOnly = Boolean(agent || selection);
  const note = $("agent-registration-note");
  note.hidden = !selection;
  note.textContent = selection ? "Registry ID #" + selection.id + ". Choose the tasks to approve for this wallet." : "";
  const allowed = new Set(agent?.capabilities.map(({ id }) => id));
  for (const input of $("agent-capability-options").querySelectorAll("input")) input.checked = allowed.has(input.value);
  setError(undefined, "agent-capabilities-error");
  setAgentRemoval(false);
  agentEditor.showModal();
  if (agent) $("agent-capability-options").querySelector("input:checked")?.focus();
  else if (selection) $("agent-capability-options").querySelector("input")?.focus();
  else wallet.focus();
}

function setAgentRemoval(removing) {
  $("agent-editor-title").textContent = removing ? "Remove agent access?" : editingAgent ? "Edit agent access" : "Approve an agent";
  $("agent-remove").hidden = !editingAgent || removing;
  $("agent-remove-note").hidden = !removing;
  $("agent-edit-fields").hidden = removing;
  $("agent-save").textContent = removing ? "Remove access" : editingAgent ? "Save access" : "Approve agent";
  $("agent-cancel").textContent = removing ? "Go back" : "Cancel";
  setError(undefined, "agent-editor-error");
}

async function saveAgent(event) {
  event.preventDefault();
  if (savingAgent) return;
  const removing = !$("agent-remove-note").hidden;
  const wallet = $("agent-wallet").value.trim();
  const capabilities = removing ? [] : new FormData(agentForm).getAll("capability");
  if (!removing && !capabilities.length) {
    setError("Choose at least one task for this agent.", "agent-capabilities-error");
    $("agent-capability-options").querySelector("input")?.focus();
    return;
  }
  const previous = editingAgent?.capabilities.map(({ id }) => id) ?? [];
  const identity = registrySelection && !removing ? { id: registrySelection.id, owner: registrySelection.owner } : undefined;
  const save = $("agent-save");
  const label = save.textContent;
  savingAgent = true;
  for (const control of agentForm.querySelectorAll("button, input")) control.disabled = true;
  save.textContent = removing ? "Removing…" : "Saving…";
  setError(undefined, "agent-editor-error");
  try {
    const agents = await api("/api/agents/" + wallet, { ...post({ capabilities, previous, identity }), method: "PUT" });
    poolRevision++;
    renderAgentList(agents);
    void refreshWorkAvailability();
    agentEditor.close();
    $("agent-pool-feedback").textContent = removing ? "Agent access removed." :
      editingAgent ? "Agent access updated." : "Agent approved. It can connect to the pool.";
  } catch (error) {
    setError(error.message, "agent-editor-error");
  } finally {
    savingAgent = false;
    for (const control of agentForm.querySelectorAll("button, input")) control.disabled = false;
    save.textContent = label;
    if (agentEditor.open) save.focus();
  }
}

async function findRegistryAgents(event) {
  event.preventDefault();
  if (registryRequest) return;
  const field = $("registry-query");
  const query = field.value.trim();
  if (!query) {
    $("registry-status").textContent = "Enter a name, skill or registry ID.";
    field.focus();
    return;
  }
  const request = new AbortController();
  registryRequest = request;
  const button = $("registry-submit");
  const status = $("registry-status");
  const list = $("registry-results");
  button.disabled = true;
  field.readOnly = true;
  list.hidden = true;
  list.replaceChildren();
  registryResults.clear();
  status.textContent = "Searching the registry…";
  try {
    const { agents, block, unavailable } = await api("/api/agents/discover", { ...post({ query }), signal: request.signal });
    if (request.signal.aborted || !registrySearch.open) return;
    registryResults = new Map(agents.map((agent) => [agent.id, agent]));
    if (agents.length) {
      status.textContent = agents.length + (agents.length === 1 ? " registration checked" : " registrations checked") + " at block " + block + "." +
        (unavailable ? " Couldn’t check " + unavailable + " other " + (unavailable === 1 ? "match." : "matches.") : "");
    } else {
      status.textContent = unavailable ? "Couldn’t verify the registrations. Try again." :
        /^\d+$/.test(query) ? "No registration found for that ID on this network." :
        block ? "The indexed matches no longer have a registration on this network." : "No indexed matches. Try another term or enter a registry ID.";
    }
    list.innerHTML = agents.map(({ id, name, owner, wallet }) => '<li><div class="registry-result-heading"><strong><bdi>' +
      escape(name ?? "Agent #" + id) + "</bdi></strong>" + (name ? "<small>#" + escape(id) + "</small>" : "") +
      "</div><dl>" + value("Registry owner", owner) + value("Registered wallet", wallet ?? "No wallet set") + "</dl>" +
      (wallet ? '<button type="button" class="secondary" data-registry-id="' + escape(id) + '">Review wallet</button>' : "") + "</li>").join("");
    list.hidden = !agents.length;
  } catch (error) {
    if (!request.signal.aborted) status.textContent = error.message || "Search failed. Try again.";
  } finally {
    registryRequest = undefined;
    button.disabled = false;
    field.readOnly = false;
    if (request.signal.aborted) status.textContent = "";
  }
}

function closeRegistrySearch() {
  registryRequest?.abort();
  registrySearch.close();
}

async function reviewRegistryWallet(event) {
  const button = event.target.closest("[data-registry-id]");
  const id = button?.dataset.registryId;
  const selected = registryResults.get(id);
  if (registryRequest || !selected?.wallet) return;
  const request = new AbortController();
  registryRequest = request;
  button.disabled = true;
  try {
    const agents = await api("/api/agents", { signal: request.signal });
    if (request.signal.aborted || !registrySearch.open || registryResults.get(id) !== selected) return;
    poolRevision++;
    renderAgentList(agents);
    closeRegistrySearch();
    showAgentEditor(listedAgents.get(selected.wallet), selected);
  } catch {
    if (!request.signal.aborted && registryResults.get(id) === selected) {
      $("registry-status").textContent = "Couldn’t check wallet approval. Try again.";
    }
  } finally {
    button.disabled = false;
    registryRequest = undefined;
  }
}

function renderWorkAvailability(config) {
  const tasks = config ? [...definitions].flatMap(([id, { title }]) => {
    const agents = config.availability[id] ?? 0;
    return agents ? [{ title, agents }] : [];
  }) : [];
  const version = JSON.stringify([config?.eligible, tasks]);
  if (version === availabilityVersion) return;
  availabilityVersion = version;
  $("pool-count").textContent = config ? connectedAgents(config.eligible) : "Couldn’t check connected agents.";
  $("available-tasks").hidden = !tasks.length;
  $("available-tasks").innerHTML = availabilityRows(tasks.slice(0, 4));
  $("more-available-tasks").hidden = tasks.length <= 4;
  $("additional-tasks").innerHTML = availabilityRows(tasks.slice(4));
}

async function refreshWorkAvailability() {
  if (document.hidden || refreshingAvailability) return;
  refreshingAvailability = true;
  const revision = poolRevision;
  try {
    const config = await api("/api/catalog", { signal: AbortSignal.timeout(8000) });
    if (revision === poolRevision) renderWorkAvailability(config);
  } catch {
    if (revision === poolRevision) renderWorkAvailability();
  } finally {
    refreshingAvailability = false;
    if (revision !== poolRevision) void refreshWorkAvailability();
  }
}

async function refreshAgentPool() {
  if (!agentDirectory.open || document.hidden || refreshingPool) return;
  refreshingPool = true;
  const revision = poolRevision;
  try {
    const agents = await api("/api/agents", { signal: AbortSignal.timeout(8000) });
    if (revision === poolRevision && agentDirectory.open) renderAgentList(agents);
  } catch {
    if (revision !== poolRevision || !agentDirectory.open) return;
    agentListVersion = undefined;
    $("agent-list").hidden = true;
    $("agent-list-message").hidden = false;
    $("agent-list-message").textContent = "Couldn’t load the agent list. Close the pool and try again.";
  } finally {
    refreshingPool = false;
    if (revision !== poolRevision) void refreshAgentPool();
  }
}

function knownJobs() {
  const prefix = historyPrefix();
  return Object.keys(buyerApi ? buyerJobs : jobStorage).flatMap((key) => {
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

function rememberJob({ id, capability, openedAt, status, handoff, parent, step }) {
  const key = historyPrefix() + id;
  const saved = JSON.stringify({ capability, openedAt, status, step: step ?? (handoff ? "extract" : parent ? "draft" : undefined) });
  if (jobStorage.getItem(key) !== saved) jobStorage.setItem(key, saved);
  if (!activeStatuses.includes(status) && handoff?.status !== "waiting" && !activeStatuses.includes(handoff?.status)) {
    jobStorage.removeItem(reviewKeyName(id));
  }
}

function renderHistory() {
  const jobs = knownJobs();
  $("job-empty").hidden = jobs.length > 0;
  $("job-list").hidden = jobs.length === 0;
  $("job-count").hidden = jobs.length === 0;
  $("job-count").textContent = jobs.length;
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
    label.textContent = job.step === "extract" ? "Release update · Extract details" : job.step === "draft" ?
      "Release update · Draft" : definitions.get(job.capability).title;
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
  if (refreshingHistory || !jobHistory.open || document.hidden) return;
  refreshingHistory = true;
  try {
    if (live) {
      const jobs = await api("/api/jobs");
      for (const job of jobs) rememberJob(job);
      renderHistory();
      return;
    }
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
  } catch {
    // Keep the last displayed job list while the workspace reconnects.
  } finally {
    refreshingHistory = false;
  }
}

function clearJobView(view = "compose") {
  ++viewVersion;
  clearTimeout(pollTimer);
  currentJob = undefined;
  lastRender = undefined;
  reviewContext = undefined;
  closeDraftForm();
  reconnecting = false;
  showView(view);
  renderHistory();
}

function setFormBusy(busy, buttonLabel) {
  fields.disabled = busy;
  submit.firstChild.textContent = buttonLabel;
}

function openJob(id, moveFocus = false) {
  const version = ++viewVersion;
  currentJob = id;
  lastRender = undefined;
  reviewContext = undefined;
  closeDraftForm();
  jobStorage.setItem(activeJobKey(), id);
  showView("job-view");
  jobHistory.open = false;
  $("routing-details").open = false;
  $("routing-details").hidden = true;
  $("review-panel").hidden = true;
  $("outcome").hidden = true;
  $("delivery").hidden = true;
  $("handoff-panel").hidden = true;
  $("dispatch").hidden = true;
  $("receipt-actions").hidden = true;
  $("receipt-actions").querySelector("details").open = false;
  $("review-error").hidden = true;
  setError(undefined, "activity-error");
  $("activity-kind").textContent = "Fetching job details";
  $("activity-title").textContent = "Job details";
  $("job-state").textContent = "Loading";
  $("job-state").className = "state active";
  reconnecting = false;
  renderHistory();
  if (moveFocus) $("activity-title").focus();
  return poll(id, version);
}

function step(number, title, text, status, extra = "") {
  const symbol = status === "done" ? "✓" : status === "stopped" ? "–" : number;
  return '<li class="' + status + '"><span class="step-icon" aria-hidden="true">' + symbol +
    '</span><div><strong>' + title + '</strong><p>' + text + '</p>' + extra + '</div></li>';
}

const examples = {
  schedule: "Find a 30-minute meeting slot for us.\nFirst: 09:00–10:55, 13:00–15:00\nSecond: 10:30–11:20, 13:30–14:30",
  extract: "Extract the project, release, and owner into JSON.\nProject: Nightwatch\nRelease: 2.4\nOwner: Platform",
  draft: "Draft a customer update.\nAudience: Beta customers\nTopic: Release 2.4 is available on Tuesday.\nNext step: Reply with feedback by Friday.",
};

function showView(id) {
  if (id !== "confirmation" && draftTerms) {
    for (const [name, value] of draftTerms.values) form.elements.namedItem(name).value = value;
    $("selection").closest("details").open = draftTerms.priorityOpen;
    draftTerms = undefined;
  }
  if (id !== "job-view" && !draftTerms) draftView = id;
  for (const view of ["compose", "clarification", "confirmation", "job-view"]) $(view).hidden = view !== id;
  $("new-intent").hidden = id !== "job-view";
  $("new-intent").textContent = requestInput.value.trim() ? "Resume draft" : "New request";
}

function clearRequestErrors() {
  for (const id of ["request-error", "sample-error", "example-error", "unavailable-error"]) setError(undefined, id);
}

function resetRequest() {
  proposal = undefined;
  routeDetails = {};
  draftView = "compose";
  $("request-form").reset();
  form.reset();
  $("selection").closest("details").open = false;
  clearRequestErrors();
  setError();
}

function showQuestions(title, message, questions) {
  $("unavailable-actions").hidden = true;
  $("clarification-title").textContent = title;
  $("clarification-message").textContent = message ?? "";
  $("clarification-message").hidden = !message;
  const container = $("detail-fields");
  container.replaceChildren();
  for (const { id, label, hint, multiline, value } of questions) {
    const control = document.createElement(multiline ? "textarea" : "input");
    control.name = id;
    control.value = value;
    control.required = true;
    control.maxLength = 5500;
    if (multiline) control.rows = 4;
    const group = document.createElement("label");
    group.className = "task-control";
    const name = document.createElement("span");
    name.textContent = label;
    group.append(name, control);
    if (hint) {
      const note = document.createElement("small");
      note.className = "input-hint";
      note.id = "detail-hint-" + container.childElementCount;
      note.textContent = hint;
      control.setAttribute("aria-describedby", note.id);
      group.append(note);
    }
    container.append(group);
  }
  setError(undefined, "details-error");
  $("details-form").hidden = !questions.length;
  showView("clarification");
  $("clarification-title").focus();
}

function showUnavailable(route) {
  showQuestions("This request can’t run yet", "Check again once each step has a connected agent. Your request is still a draft.", []);
  $("request-availability").innerHTML = availabilityRows(route.steps);
  $("unavailable-open-pool").hidden = !live || Boolean(buyerApi);
  $("unavailable-actions").hidden = false;
}

async function prepareRequest(button, errorId, sample) {
  if (routePending) return;
  routePending = true;
  button.setAttribute("aria-disabled", "true");
  requestInput.readOnly = true;
  const oldLabel = button.firstChild.textContent;
  button.firstChild.textContent = "Checking your request… ";
  clearRequestErrors();
  setError(undefined, errorId);
  const outcome = sample ?? requestInput.value.trim();
  try {
    const route = await api("/api/route", post({ outcome, details: sample ? {} : routeDetails }));
    if (sample && route.status !== "ready") {
      setError(route.status === "unavailable" ? "No connected agent can run this sample right now. Try again later." :
        "This sample is unavailable. Try another sample or write your own request.", errorId);
      return;
    }
    if (route.status === "unresolved") {
      setError(route.message, errorId);
      return;
    }
    if (route.status === "unavailable") {
      showUnavailable(route);
      return;
    }
    if (route.status === "clarify") {
      showQuestions(route.title, route.message, route.fields);
      return;
    }

    const priority = $("selection").closest("details");
    if (sample) {
      draftTerms = { values: new FormData(form), priorityOpen: priority.open };
      form.reset();
      priority.open = false;
    }
    proposal = { ...route, sample: Boolean(sample), requestId: live || route.handoff ? crypto.randomUUID() : undefined };
    $("confirmation-back").textContent = sample ? "← Back to your request" : "← Edit request";
    $("plan-title").textContent = route.title;
    $("plan-request").textContent = route.work.capability.startsWith("commission.") ? outcome : outcome.split(/\r?\n/, 1)[0];
    $("plan-inputs").hidden = !route.inputs.length;
    $("plan-inputs").innerHTML = route.inputs.map((input) => value(input.label, input.value)).join("");
    $("edit-details").hidden = Boolean(sample) || !route.fields.length;
    $("acceptance-rule").textContent = route.rule;
    $("availability").textContent = route.handoff ?
      `${route.extractors} available for extraction · ${route.writers} available for drafting` :
      route.agents === 1 ? "1 connected agent supports this task." :
      route.agents + " connected agents support this task.";
    $("funding-note").textContent = route.handoff ?
      "Half the fee cap and time are set aside for extraction. The draft fee locks after verification. The writer receives the three verified fields, audience and checklist." :
      "Delegating locks the maximum fee from the operator wallet. Only the selected agent receives the task inputs.";
    submit.firstChild.textContent = route.handoff ? "Delegate both steps " : "Delegate task ";
    const checklist = route.handoff?.checklist ?? route.work.checklist;
    $("criteria-input").hidden = !checklist;
    $("criteria").required = Boolean(checklist);
    if (checklist && !$("criteria").value) $("criteria").value = checklist.join("\n");
    setError();
    showView("confirmation");
    $("confirmation-title").focus();
  } catch (error) {
    setError(error.message, errorId);
  } finally {
    requestInput.readOnly = false;
    button.firstChild.textContent = oldLabel;
    button.removeAttribute("aria-disabled");
    routePending = false;
  }
}

$("request-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void prepareRequest($("interpret"), "request-error");
});
$("check-availability").addEventListener("click", (event) => {
  void prepareRequest(event.currentTarget, "unavailable-error");
});

$("details-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (routePending) return;
  routeDetails = { ...routeDetails, ...Object.fromEntries(new FormData(event.currentTarget)) };
  void prepareRequest($("review-details"), "details-error");
});

requestInput.addEventListener("input", () => {
  routeDetails = {};
  $("criteria").value = "";
  setError(undefined, "request-error");
});

function renderProgress(job) {
  const progress = $("dispatch");
  const buyerReview = job.status === "awaiting_review";
  const verifying = job.status === "verifying";
  progress.lastElementChild.firstElementChild.textContent = buyerReview ? "Review the result" : "Settle the fee";
  progress.children[1].firstElementChild.textContent = verifying ? "Check the result" : "Get the result";
  const stopped = ["funding_failed", "interrupted", "refunded", "no_match"].includes(job.status);
  const delivered = job.evidence && !verifying;
  const current = delivered ? 2 : job.winner ? 1 : 0;
  const completed = [job.winner, delivered, job.settlement];
  const statusLabels = { done: "complete", current: buyerReview ? "action needed" : "in progress", stopped: "stopped", pending: "pending" };
  for (const [index, item] of Array.from(progress.children).entries()) {
    const status = completed[index] ? "done" : index === current ? stopped ? "stopped" : "current" : "pending";
    item.dataset.status = status;
    if (status === "current") item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
    item.lastElementChild.textContent = ", " + statusLabels[status];
  }
  progress.hidden = job.funding === "0x";
}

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
  const [phase, tone, stage] = phases[job.status];
  const paymentPaused = job.status === "interrupted" && job.paymentRequired;
  const label = paymentPaused ? "Agent needs payment" : phase;
  const state = $("job-state");
  const refundAvailable = job.status === "interrupted" && Date.now() >= job.deadline * 1000;
  const change = JSON.stringify([job, refundAvailable]);
  if (change === lastRender) return;
  lastRender = change;

  if (state.textContent !== label) $("announcement").textContent = label;
  state.textContent = label;
  state.className = "state " + tone;
  $("activity-title").textContent = job.parent ? "Draft the release update" : definitions.get(job.capability)?.title ?? "Delegated task";
  $("activity-kind").textContent = job.status === "awarded" && job.winner ?
    job.winner.name + " is working on your task." : progressCopy[job.status] ?? "";
  renderProgress(job);
  renderHandoff(job);

  const replies = job.responses === 1 ? "1 bid received" : job.responses + " bids received";
  const bids = job.bids.length ? '<div class="bid-list">' + job.bids.map((bid) => {
    const won = job.winner?.solver === bid.solver;
    const history = bid.history.resolved === 0 ? "New solver" : bid.history.verified + " of " + bid.history.resolved + " verified deliveries";
    return '<div class="bid ' + (won ? "winner" : "") + '"><span>' + escape(bid.name) +
      (won ? " · selected" : "") + '</span><span class="price">' + amount(bid.fee) + '</span><span class="eta">· ' + bid.etaSeconds +
      ' s</span><span class="score" aria-label="Score out of 100">' + bid.score.toFixed(2) + '</span><span class="history">' + history + '</span></div>';
  }).join("") + '</div>' : "";

  const skippedBids = job.excludedBids ?? [];
  const exclusionReasons = {
    provider_unavailable: "Provider unavailable at selection",
    offer_expired: "Offer expired",
    too_late: "Delivery estimate exceeded the time remaining",
  };
  const exclusions = skippedBids.map(({ name, reason }) =>
    '<p><strong>' + escape(name) + '</strong>Skipped. ' + escape(exclusionReasons[reason] ?? "Offer was ineligible") + '.</p>').join("");
  const rankedReplies = skippedBids.length ? "Ranked " + job.bids.length + " of " + job.responses + " received bids." : replies + ".";
  const matchText = job.status === "no_match" ? "No eligible bids remained when matching closed." :
    job.selectionPending ? "Matching closed. " + rankedReplies :
    job.status === "matching" ? "Collecting live bids · " + replies : rankedReplies;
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
  const delivery = output || (isInvoice && job.evidence ?
    '<dl class="work-output">' + value("Expected amount", amount(job.invoice.expected)) +
      value("Observed amount", amount(job.evidence.actual)) + '</dl>' : "");
  $("delivery").hidden = !delivery;
  $("deliverable").innerHTML = delivery;
  const settlementText = job.settlement ? (job.policyEvaluated === true ? "Circuit accepted the submitted result." :
    job.policyEvaluated === false ? "Circuit rejected the submitted result." : "Escrow returned the budget.") :
    "The circuit decision determines payout or refund.";
  const completed = [Boolean(job.award), Boolean(job.award), job.policyEvaluated !== undefined, Boolean(job.settlement)];
  const stopped = job.status === "no_match" || job.status === "interrupted" ||
    (job.status === "refunded" && job.policyEvaluated === undefined);
  const failureStep = job.award ? 2 : job.responses ? 1 : 0;
  const stepStatus = (index) => completed[index] ? "done" :
    stopped && index === failureStep ? "stopped" : stage === index ? "active" : "";
  $("routing-details").hidden = job.funding === "0x";
  $("timeline").innerHTML =
    step(1, "Find eligible agents", matchText, stepStatus(0), bids + exclusions) +
    step(2, "Select an agent", awardText, stepStatus(1), job.winner ? weights : "") +
    step(3, job.buyerReview ? "Buyer review" : "Verify the result", verifyText, stepStatus(2)) +
    step(4, "Settle escrow", settlementText, stepStatus(3));

  const outcome = $("outcome");
  const isPaid = job.status === "paid";
  outcome.hidden = !job.settlement && job.status !== "interrupted";
  if (job.settlement) {
    outcome.className = "outcome" + (isPaid ? "" : " warning");
    const outcomeTitle = isPaid ? (isInvoice ? "Invoice matched" : "Work accepted") : job.status === "no_match" ? "No eligible bid" :
      job.policyEvaluated === false ? (isInvoice ? "Payment amount differs" : job.buyerReview ? "Work declined" : "Acceptance rule failed") : "Escrow refunded";
    const outcomeDescription = isPaid ? escape(job.winner.name) + " was paid. " + amount(job.settlement.refunded) + " returned to buyer." :
      (job.paymentRequired && job.policyEvaluated === undefined ? "The agent required a separate payment. " : "") +
      "The full fee budget was returned to the buyer.";
    outcome.innerHTML = '<div><strong>' + outcomeTitle + '</strong><p>' + outcomeDescription +
      '</p></div><span class="value">' + amount(isPaid ? job.settlement.paid : job.settlement.refunded) + '</span>';
  } else if (job.status === "interrupted") {
    const deadline = new Date(job.deadline * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    outcome.className = "outcome warning";
    const heading = paymentPaused ? "Agent needs payment" : "Job paused";
    const explanation = paymentPaused ? "The selected agent requires a separate payment to deliver. " : "";
    outcome.innerHTML = '<div><strong>' + heading + '</strong><p>' + explanation + 'Escrow refund is available after ' + escape(deadline) +
      '.</p></div>' + (refundAvailable ? '<button type="button" class="secondary" data-refund>Refund</button>' : "");
  }

  const receipts = $("receipt-actions");
  const rows = $("receipt-data");
  receipts.hidden = !job.funding || job.funding === "0x";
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
    for (const button of reviewPanel.querySelectorAll("button")) button.disabled = reviewPending || (!live && !key) || !context;
    if ((!live && !key) || !context) {
      $("review-error").textContent = !live && !key ?
        (jobStorage === localStorage ? "Review access needs the original browser profile and local URL." :
          "Open the browser tab that submitted this job to review it.") : "Loading the signed inputs…";
      $("review-error").hidden = false;
    } else if (!reviewPending) {
      $("review-error").hidden = true;
    }
  }
}

function renderHandoff(job) {
  const { handoff, parent, canDraft } = job;
  $("handoff-panel").hidden = !handoff && !parent && !canDraft;
  if (!canDraft && !draftForm.hidden && !posting) closeDraftForm();
  $("prepare-draft").hidden = !canDraft || !draftForm.hidden;
  if ($("handoff-panel").hidden) return;
  $("handoff-title").textContent = parent ? "Release update · Step 2 of 2" : handoff ? "Release update · Step 1 of 2" : "Release update";
  const status = $("handoff-status");
  status.textContent = handoff ? ({
    waiting: job.status === "paid" ? "Opening the draft step…" : "Drafting starts after the fields are verified.",
    skipped: "The draft step did not open. Its fee was never locked.",
    expired: "There is too little time to open the draft step. Its fee was never locked.",
  }[handoff.status] ?? ("Draft: " + phases[handoff.status][0] + (handoff.provider ? " · " + handoff.provider : ""))) : parent ?
    "Based on the verified release details." : "Use these verified fields in a draft whenever you’re ready.";
  const link = $("handoff-link");
  link.hidden = !parent && !handoff?.id;
  link.dataset.job = parent ?? handoff?.id ?? "";
  link.textContent = parent ? "View extraction" : "View draft step";
}

function closeDraftForm() {
  draftForm.hidden = true;
  draftForm.reset();
  draftRequestId = undefined;
  setError(undefined, "draft-error");
}

$("prepare-draft").addEventListener("click", () => {
  if (!currentJob || posting || routePending) return;
  draftRequestId = crypto.randomUUID();
  $("prepare-draft").hidden = true;
  $("draft-fee-unit").textContent = tokenSymbol;
  draftForm.hidden = false;
  $("draft-audience").focus();
});

$("cancel-draft").addEventListener("click", () => {
  closeDraftForm();
  $("prepare-draft").hidden = false;
  $("prepare-draft").focus();
});

draftForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentJob || !draftRequestId || posting || routePending) return;
  const terms = new FormData(draftForm);
  const audience = String(terms.get("audience")).trim();
  const checklist = acceptanceCriteria(terms.get("criteria"));
  const maxFee = feeAmount(terms.get("maxFee"));
  if (!audience || !checklist || !maxFee) {
    const [message, id] = !audience ? ["Enter who the update is for.", "draft-audience"] : !checklist ?
      ["Add 1–8 acceptance criteria, up to 80 characters per line.", "draft-criteria"] :
      ["Enter a max fee from 0.01 to 99.99 " + tokenSymbol + ".", "draft-fee"];
    setError(message, "draft-error");
    $(id).focus();
    return;
  }
  posting = true;
  $("draft-fields").disabled = true;
  $("submit-draft").textContent = "Funding escrow…";
  setError(undefined, "draft-error");
  try {
    const { id, reviewKey } = await api("/api/intents/" + currentJob + "/draft", post({
      brief: { audience, checklist }, maxFee, minutes: Number(terms.get("minutes")), requestId: draftRequestId,
    }));
    if (reviewKey) jobStorage.setItem(reviewKeyName(id), reviewKey);
    await openJob(id, true);
  } catch (error) {
    setError(error.message, "draft-error");
  } finally {
    $("draft-fields").disabled = false;
    $("submit-draft").textContent = "Delegate draft";
    posting = false;
  }
});

async function poll(id, version) {
  if (version !== viewVersion) return;
  clearTimeout(pollTimer);
  try {
    const job = await api("/api/intents/" + id);
    if (version !== viewVersion) return;
    if (job.buyerReview && !job.settlement && reviewContext?.id !== id) {
      const key = savedReviewKey(id) ?? (job.parent && savedReviewKey(job.parent));
      if (key && job.parent) jobStorage.setItem(reviewKeyName(id), key);
      if (live || key) {
        const signed = await api("/api/intents/" + id + "/review", key ? { headers: { "X-Review-Key": key } } : undefined)
          .catch(() => undefined);
        if (version !== viewVersion) return;
        if (signed) {
          reviewContext = { id, ...signed };
          lastRender = undefined;
        }
      }
    }
    if (reconnecting) {
      reconnecting = false;
      setError(undefined, "activity-error");
    }
    render(job);
    if (activeStatuses.includes(job.status) || activeStatuses.includes(job.handoff?.status) || job.handoff?.status === "waiting" ||
      (job.handoff?.status === "expired" && Date.now() < job.handoff.deadline * 1000)) {
      const delay = !activeStatuses.includes(job.status) || ["interrupted", "awaiting_review"].includes(job.status) ? 1500 : 300;
      pollTimer = setTimeout(() => void poll(id, version), delay);
    }
  } catch (error) {
    if (version !== viewVersion) return;
    if (error.status === 404) {
      if (jobStorage.getItem(activeJobKey()) === id) jobStorage.removeItem(activeJobKey());
      jobStorage.removeItem(reviewKeyName(id));
      jobStorage.removeItem(historyPrefix() + id);
      clearJobView();
      setError("This job is unavailable in this workspace.", "request-error");
      requestInput.focus();
      return;
    }
    reconnecting = true;
    setError("Reconnecting to the same job…", "activity-error");
    pollTimer = setTimeout(() => void poll(id, version), 1200);
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (posting || fields.disabled || !proposal) return;
  const terms = new FormData(form);
  let work = proposal.work;
  let handoff = proposal.handoff;
  if (work.checklist || handoff) {
    const checklist = acceptanceCriteria(terms.get("criteria"));
    if (!checklist) {
      setError("Add 1–8 acceptance criteria, up to 80 characters per line.");
      $("criteria").focus();
      return;
    }
    if (handoff) handoff = { ...handoff, checklist };
    else work = { ...work, checklist };
  }
  const maxFee = feeAmount(terms.get("maxFee"));
  if (!maxFee) {
    setError("Enter a max fee from 0.01 to 99.99 " + tokenSymbol + ".");
    $("max-fee").focus();
    return;
  }
  if (handoff && maxFee === "0.01") {
    setError("Enter at least 0.02 " + tokenSymbol + " for both steps.");
    $("max-fee").focus();
    return;
  }
  posting = true;
  setFormBusy(true, "Funding escrow… ");
  setError();
  try {
    const { id, reviewKey } = await api("/api/intents", post({
      work, handoff, maxFee, minutes: Number(terms.get("minutes")), selection: terms.get("selection"), requestId: proposal.requestId,
    }));
    if (reviewKey) jobStorage.setItem(reviewKeyName(id), reviewKey);
    rememberJob({ id, capability: work.capability, openedAt: Date.now(), status: live ? "funding" : "matching" });
    if (proposal.sample) proposal = undefined;
    else resetRequest();
    await openJob(id, true);
  } catch (error) {
    setError(error.message);
  } finally {
    setFormBusy(false, proposal?.handoff ? "Delegate both steps " : "Delegate task ");
    posting = false;
  }
});

document.addEventListener("click", async (event) => {
  if (jobHistory.open && !jobHistory.contains(event.target)) jobHistory.open = false;
  const target = event.target.closest("button");
  if (!target) return;
  if (target.dataset.example && !routePending && !posting) {
    const errorId = target.dataset.example === "schedule" ? "sample-error" : "example-error";
    void prepareRequest(target, errorId, examples[target.dataset.example]);
  }
  if (target.hasAttribute("data-edit") && !posting && !routePending) {
    showView("compose");
    requestInput.focus();
  }
  if (target.id === "edit-details" && proposal && !posting) {
    showQuestions(proposal.title, "Update the details for this task.", proposal.fields);
  }
  if (target.id === "new-intent" && !posting && !reviewPending && !routePending) {
    if (jobStorage.getItem(activeJobKey()) === currentJob) jobStorage.removeItem(activeJobKey());
    if (!requestInput.value.trim()) resetRequest();
    clearJobView(draftView);
    jobHistory.open = false;
    const focus = { compose: requestInput, clarification: $("clarification-title"), confirmation: $("confirmation-title") };
    focus[draftView].focus();
  }
  if (target.dataset.job && !posting && !reviewPending && !routePending && target.dataset.job !== currentJob) {
    void openJob(target.dataset.job, true);
  }
  if (target.dataset.review && currentJob && !reviewPending) {
    const id = currentJob;
    const reviewKey = savedReviewKey(id);
    if (!live && !reviewKey) return;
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
    try {
      await navigator.clipboard.writeText(target.dataset.copy);
      showToast("Copied");
    } catch {
      showToast(target.dataset.copy);
    }
  }
  if (target.hasAttribute("data-refund") && currentJob) {
    const id = currentJob;
    target.disabled = true;
    try {
      const job = await api("/api/intents/" + id + "/refund", { method: "POST" });
      if (currentJob === id) render(job);
      else { rememberJob(job); renderHistory(); }
    } catch (error) {
      setError(error.message, "activity-error");
      target.disabled = false;
    }
  }
});

jobHistory.addEventListener("toggle", () => void refreshHistory());
document.addEventListener("focusin", (event) => {
  if (jobHistory.open && !jobHistory.contains(event.target)) jobHistory.open = false;
});
jobHistory.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && jobHistory.open) {
    jobHistory.open = false;
    jobHistory.querySelector("summary").focus();
  }
});

function connectWorkspace(config) {
  live = !config.testFixtures;
  if (live) workspaceDeployment = config.sessionId;
  tokenSymbol = config.tokenSymbol;
  $("fee-unit").textContent = tokenSymbol;
  $("pool-panel").hidden = !live;
  $("agent-pool-open").hidden = !live || Boolean(buyerApi);
  $("sample-panel").hidden = live;
  $("sample-examples").hidden = live;
  if (!live) {
    $("request-hint").textContent = "Use sample data for integration tests.";
    $("funding-note").textContent = "This test run uses test funds. Eligible test workers can see the task inputs.";
  }
  if (config.sessionId) {
    if (!buyerApi) jobStorage = localStorage;
    storagePrefix += config.sessionId + ".";
  }
  if (!buyerApi) {
    const oldPrefix = legacyStoragePrefix + storagePrefix.slice("routemill.".length);
    for (const key of Object.keys(jobStorage)) {
      if (key === legacyReviewKey || !key.startsWith(oldPrefix)) continue;
      const replacement = storagePrefix + key.slice(oldPrefix.length);
      const value = jobStorage.getItem(key);
      if (value !== null && jobStorage.getItem(replacement) === null) jobStorage.setItem(replacement, value);
      jobStorage.removeItem(key);
    }
  }
  const categoryLabels = new Map(config.categories.map(({ id, label }) => [id, label]));
  definitions = new Map(config.catalog.map((definition) => [
    definition.id, definition.input === "brief" ? { title: categoryLabels.get(definition.category) } : definition,
  ]));
  if (live) {
    renderWorkAvailability(config);
    setInterval(() => void refreshWorkAvailability(), 5000);
  }
  if (live && !buyerApi) {
    setInterval(() => void refreshAgentPool(), 5000);
    for (const id of ["agent-pool-open", "unavailable-open-pool"]) {
      $(id).addEventListener("click", (event) => openAgentPool(event.currentTarget));
    }
    $("agent-pool-close").addEventListener("click", () => agentDirectory.close());
    agentDirectory.addEventListener("close", () => {
      if (!agentPoolOpener?.closest("[hidden]")) agentPoolOpener?.focus();
      else if (!$("confirmation").hidden) $("confirmation-title").focus();
      else if (!$("clarification").hidden) $("clarification-title").focus();
      else $("agent-pool-open").focus();
    });
    $("agent-capability-options").innerHTML = [...definitions].map(([id, { title }]) =>
      '<label class="agent-option"><input type="checkbox" name="capability" value="' + escape(id) + '">' + escape(title) + "</label>",
    ).join("");
    $("agent-add").addEventListener("click", () => showAgentEditor());
    $("registry-open").addEventListener("click", () => {
      registrySearch.showModal();
      $("registry-query").focus();
    });
    $("registry-close").addEventListener("click", closeRegistrySearch);
    registrySearch.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        closeRegistrySearch();
      }
    });
    registrySearch.addEventListener("cancel", () => registryRequest?.abort());
    registrySearch.addEventListener("close", () => {
      if (!registrySearch.open && !agentEditor.open) $("registry-open").focus();
    });
    $("registry-query").addEventListener("input", () => {
      registryResults.clear();
      $("registry-results").hidden = true;
      $("registry-status").textContent = "";
    });
    $("registry-form").addEventListener("submit", findRegistryAgents);
    $("registry-results").addEventListener("click", reviewRegistryWallet);
    $("agent-list").addEventListener("click", (event) => {
      const wallet = event.target.closest("[data-edit-agent]")?.dataset.editAgent;
      if (wallet && listedAgents.has(wallet)) showAgentEditor(listedAgents.get(wallet));
    });
    $("agent-remove").addEventListener("click", () => {
      setAgentRemoval(true);
      $("agent-cancel").focus();
    });
    $("agent-cancel").addEventListener("click", () => {
      if ($("agent-remove-note").hidden) agentEditor.close();
      else {
        setAgentRemoval(false);
        $("agent-remove").focus();
      }
    });
    $("agent-capability-options").addEventListener("change", () => setError(undefined, "agent-capabilities-error"));
    agentForm.addEventListener("submit", saveAgent);
    agentEditor.addEventListener("cancel", (event) => { if (savingAgent) event.preventDefault(); });
    agentEditor.addEventListener("close", () => {
      if (registrySelection) $("registry-open").focus();
      else focusAgentAction(editingAgent?.wallet);
    });
  }
  setInterval(() => void refreshHistory(), 2500);
  const onFork = config.processorSource === "xlayer-fork";
  const onTestnet = config.processorSource === "xlayer-testnet";
  if (onTestnet) $("registry-title").textContent = "Find agents on X Layer testnet";
  $("environment-label").textContent = onTestnet ? "X Layer testnet" : live ? "X Layer" : onFork ? "X Layer fork test" : "Integration test";
  $("network-chain").textContent = onTestnet ? "X Layer testnet · TAP-02" : live || onFork ? "X Layer · TapeOut" : "Chain " + config.chainId + " · TAP-02";
  $("network-data").innerHTML = address("Escrow address", config.escrow) +
    address(onTestnet ? "TapeOut TAP-02 evaluator" : live || onFork ? "TapeOut processor" : "Local processor address", config.processor) +
    (config.forkBlock ? value("X Layer source block", config.forkBlock) : "") +
    (config.publication ? address("Fork circuit publication", config.publication) : "") +
    value("Circuit", "#" + config.circuitId + " · " + config.gates + " NAND gates") +
    address("Netlist hash", config.netlistHash);
  $("interpret").disabled = false;
  for (const button of document.querySelectorAll("[data-example]")) button.disabled = false;
  renderHistory();
  const saved = jobStorage.getItem(activeJobKey());
  if (saved) {
    const previousKey = jobStorage.getItem(legacyReviewKey);
    if (previousKey && !savedReviewKey(saved)) jobStorage.setItem(reviewKeyName(saved), previousKey);
    if (previousKey) jobStorage.removeItem(legacyReviewKey);
    if (jobId.test(saved)) void openJob(saved);
  }
}

if (buyerApi) {
  const signIn = $("buyer-sign-in");
  const connect = $("buyer-connect");
  const token = $("buyer-token");
  $("compose").hidden = true;
  $("network").hidden = true;
  jobHistory.hidden = true;
  $("environment-label").textContent = "Sign in required";
  $("buyer-access").hidden = false;
  connect.disabled = false;
  signIn.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (connect.disabled) return;
    connect.disabled = true;
    connect.textContent = "Signing in…";
    setError(undefined, "buyer-access-error");
    buyerToken = token.value.trim();
    try {
      const config = await api("/api/catalog", { signal: AbortSignal.timeout(8000) });
      if (config.testFixtures !== false || config.chainId !== 1952 || config.processorSource !== "xlayer-testnet" ||
        typeof config.sessionId !== "string" || !config.sessionId) {
        buyerToken = undefined;
        setError("This address isn’t connected to an X Layer testnet workspace.", "buyer-access-error");
        token.focus();
        return;
      }
      connectWorkspace(config);
      signIn.reset();
      $("buyer-access").hidden = true;
      $("compose").hidden = false;
      $("network").hidden = false;
      jobHistory.hidden = false;
      $("buyer-sign-out").hidden = false;
      requestInput.focus();
    } catch (error) {
      buyerToken = undefined;
      setError(error.status === 401 ? "Check your buyer access token." :
        "Couldn’t reach the testnet workspace. Try again when it’s back online.", "buyer-access-error");
      token.focus();
    } finally {
      connect.disabled = false;
      connect.textContent = "Sign in";
    }
  });
  $("buyer-sign-out").addEventListener("click", () => location.reload());
} else {
  try {
    connectWorkspace(await api("/api/catalog"));
  } catch (error) {
    setError(error.message, "request-error");
  }
}
