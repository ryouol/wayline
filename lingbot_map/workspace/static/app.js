"use strict";

const byId = (id) => document.getElementById(id);
const state = {
  csrf: "", jobs: [], assets: [], shares: [], selectedId: null, engine: null, viewer: null,
  viewerArtifact: null, viewerAttempt: null, pollTimer: null, pollRefresh: null, toastTimer: null, epoch: 0, controllers: new Set(),
  foregroundRequests: new Set(), principal: "", principalMarker: "", jobCursor: null, assetCursor: null, shareCursor: null,
  selectedJobs: new Set(), selectedAssets: new Set(), selectedShares: new Set(), revokedShares: new Set(), bulkDeleting: false,
  pendingCancellations: new Set(),
  pendingJobDeletions: new Set(), pendingAssetDeletions: new Set(),
  pendingShareRevocations: new Set(),
  acceptedAssetDeletions: new Set(), acceptedJobDeletions: new Set(),
  jobsRenderKey: "", jobCheckOffset: 0, accountType: "operator", config: null,
  reconstructionAllowance: null, accountRefresh: null, uploading: false, captureCheck: null,
  capturePreviewUrl: null, retention: null, submissionTiming: null, detailCache: null, pendingResearch: null, pendingUpload: null,
};
const timeline = new window.SceneTimeline(byId("timeline"), byId("viewModeLabel"));
const terminalStates = new Set(["ready", "failed", "cancelled"]);
const sessionChannel = "BroadcastChannel" in window
  ? new BroadcastChannel("lingbot-workspace-session-v1") : null;

const pause = (milliseconds) => new Promise((resolve) => window.setTimeout(resolve, milliseconds));

function formatBytes(value) {
  if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatDate(value) {
  if (!value) return "Not started";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value * 1000));
}

function retentionDuration(seconds) {
  for (const [unit, size] of [["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]]) {
    if (seconds >= size && seconds % size === 0) {
      const count = seconds / size;
      return `${count} ${unit}${count === 1 ? "" : "s"}`;
    }
  }
  return "0 seconds";
}

function expiryLabel(job) {
  if (!Number.isFinite(job.expiresAt)) return "";
  return `${job.expiresAt <= Date.now() / 1000 ? "Removal due" : "Expires"} ${formatDate(job.expiresAt)}`;
}

function renderRetention() {
  const policy = state.retention;
  const lifetime = policy?.workspaceExpiresAt != null
    ? `This playground and its scenes expire ${formatDate(policy.workspaceExpiresAt)}.`
    : policy ? `Scenes are kept for ${retentionDuration(policy.terminalJobSeconds)} after processing finishes.`
      : "Scenes are temporary.";
  const credits = state.accountType === "google"
    ? " Deletion or expiry does not restore video processing credits." : "";
  const notice = `${lifetime} Download a copy before expiry.${credits}`;
  byId("creationRetention").textContent = notice;
  byId("managementRetention").textContent = notice + (policy && policy.workspaceExpiresAt == null
    ? ` Unused uploads are removed after ${retentionDuration(policy.unattachedUploadSeconds)}.` : "");
}

async function api(path, options = {}) {
  const requestEpoch = state.epoch;
  const method = options.method || "GET";
  const headers = new Headers(options.headers || {});
  const conditional = method === "GET" ? options.conditional : null;
  if (conditional?.etag && conditional.value) headers.set("If-None-Match", conditional.etag);
  if (method !== "GET" && method !== "HEAD" && state.csrf) headers.set("X-CSRF-Token", state.csrf);
  if (options.idempotent && !headers.has("Idempotency-Key")) {
    // This header instance is reused by transport and in-progress retries. A
    // lost response can therefore never turn one click into two mutations.
    headers.set("Idempotency-Key", crypto.randomUUID());
  }
  let body = options.body;
  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.json);
  }
  const controller = new AbortController();
  // Background polling stays abortable without marking the whole page busy.
  state.controllers.add(controller);
  if (!options.background) state.foregroundRequests.add(controller);
  renderRequestStatus();
  let timedOut = false, outcomeUnknown = false;
  let sessionEndedEpoch = null;
  const timeout = window.setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs || 60000);
  const retryTransport = async (error, attempt) => {
    // A later admission error cannot establish what the original attempt did.
    if (options.idempotent && error?.name !== "AbortError") outcomeUnknown = true;
    if (!options.idempotent || error?.name === "AbortError" || controller.signal.aborted
        || requestEpoch !== state.epoch || attempt >= 1) throw error;
    await pause(250);
  };
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (requestEpoch !== state.epoch || controller.signal.aborted) throw new DOMException("Request cancelled", "AbortError");
      let response;
      try {
        response = await fetch(path, {
          method, headers, body, credentials: "same-origin", signal: controller.signal,
        });
      } catch (error) {
        await retryTransport(error, attempt);
        continue;
      }
      if (requestEpoch !== state.epoch) throw new DOMException("Stale session response", "AbortError");
      const principalMarker = response.headers.get("X-Workspace-Principal");
      if (principalMarker && state.principalMarker && principalMarker !== state.principalMarker) {
        broadcastSession("account-changed");
        secureReset();
        window.location.reload();
        throw new DOMException("Workspace account changed", "AbortError");
      }
      if (principalMarker) state.principalMarker = principalMarker;
      if (response.status === 401) {
        broadcastSession("signed-out");
        showLogin();
        sessionEndedEpoch = state.epoch;
        throw new Error("Your session ended. Sign in again.");
      }
      if (options.idempotent && response.status === 409) {
        let code = "";
        try { code = (await response.clone().json()).code || ""; } catch (_) { /* not JSON */ }
        if (code === "idempotency_in_progress") {
          outcomeUnknown = true;
          if (attempt < 2) {
            await pause(500 * (attempt + 1));
            continue;
          }
        }
      }
      // Intermediaries can weaken the full response's ETag. GET validation uses
      // weak comparison, so the same opaque tag remains valid on a strong 304.
      if (response.status === 304 && conditional?.value && conditional.etag
          && response.headers.get("ETag")?.replace(/^W\//, "") === conditional.etag.replace(/^W\//, "")) return conditional.value;
      if (!response.ok) {
        let detail = `Request failed (${response.status}).`, code = "";
        try {
          const payload = await response.json(), value = payload.detail;
          if (typeof payload.code === "string") code = payload.code;
          if (typeof value === "string") detail = value;
          else if (Array.isArray(value)) detail = value.map((item) => `${item.loc?.slice(1).join(".") || "Input"}: ${item.msg}`).join("; ");
        } catch (_) { /* response was not JSON */ }
        const error = Object.assign(new Error(detail), { status: response.status, code, outcomeUnknown });
        // A gateway can lose the acknowledgement after the server commits.
        // Reconcile with the original key, within the shared retry/deadline budget.
        if (options.idempotent && [502, 504].includes(response.status) && attempt < 1) {
          await retryTransport(error, attempt);
          continue;
        }
        throw error;
      }
      if (response.status === 204) return null;
      let result;
      try { result = await response.json(); }
      catch (error) {
        // Headers can arrive before the connection drops. Reconcile a lost or
        // truncated success body using the same key, payload and retry budget.
        await retryTransport(error, attempt);
        continue;
      }
      if (requestEpoch !== state.epoch) throw new DOMException("Stale session response", "AbortError");
      if (conditional) {
        conditional.etag = response.headers.get("ETag");
        conditional.value = result;
      }
      return result;
    }
    throw new Error("The request did not receive a response.");
  } catch (error) {
    // Failed fetches and body reads must obey the same session boundary as successes.
    // Keep the 401 message when this request itself ended the current session.
    if (requestEpoch !== state.epoch && sessionEndedEpoch !== state.epoch) {
      throw new DOMException("Stale session response", "AbortError");
    }
    if (timedOut) throw new Error("The request timed out. Refresh to check its status before trying again.");
    throw error;
  } finally {
    window.clearTimeout(timeout);
    state.controllers.delete(controller);
    state.foregroundRequests.delete(controller);
    renderRequestStatus();
  }
}

const dialogOrder = new Set();

function activeDialog() {
  return Array.from(dialogOrder).filter((dialog) => dialog.open).at(-1);
}

function openDialog(dialog) {
  if (!dialog.open) {
    dialog.showModal();
    dialogOrder.delete(dialog);
    dialogOrder.add(dialog);
  }
  renderRequestStatus();
}

function renderRequestStatus() {
  const node = byId("requestStatus");
  const dialog = activeDialog();
  const host = dialog || document.body;
  if (node.parentNode !== host) {
    if (dialog) host.prepend(node); else host.append(node);
  }
  node.classList.toggle("dialog-request-status", Boolean(dialog));
  node.hidden = state.foregroundRequests.size === 0;
  document.body.setAttribute("aria-busy", String(state.foregroundRequests.size > 0));
}

function broadcastSession(type) {
  const event = { type, at: Date.now() };
  sessionChannel?.postMessage(event);
  try {
    localStorage.setItem("lingbot-workspace-session-event", JSON.stringify(event));
    localStorage.removeItem("lingbot-workspace-session-event");
  } catch (_) { /* storage can be disabled */ }
}

function refreshAccount({ fresh = false } = {}) {
  const epoch = state.epoch;
  if (state.accountRefresh) {
    if (!fresh) return state.accountRefresh;
    // A job transition needs a snapshot requested after that transition.
    return state.accountRefresh.then(() => {
      if (epoch !== state.epoch) throw new DOMException("Stale account refresh", "AbortError");
      return refreshAccount();
    });
  }
  const pending = (async () => {
    try {
      const [result, engines] = await Promise.all([api("/api/me"), api("/api/engines")]);
      if (epoch !== state.epoch) throw new DOMException("Stale account response", "AbortError");
      showApp(result.user, result.csrfToken, result.reconstructionAllowance, result.retention);
      state.engine = engines.engines.find((engine) => engine.id === "lingbot-research-v1");
      renderReconstructionStatus();
      return result;
    } catch (error) {
      if (epoch === state.epoch) {
        state.engine = null;
        if (state.accountType === "google") state.reconstructionAllowance = null;
        renderReconstructionStatus();
      }
      throw error;
    } finally {
      if (state.accountRefresh === pending) state.accountRefresh = null;
    }
  })();
  state.accountRefresh = pending;
  return pending;
}

async function revalidateSession(options) {
  if (byId("appView").hidden) return;
  try {
    await refreshAccount(options);
  } catch (error) {
    if (error?.name !== "AbortError" && !byId("appView").hidden) report(error);
  }
}

function handleSessionEvent(event) {
  window.WorkspaceSessionEvents.dispatch(event, {
    signedOut: showLogin,
    accountChanged: () => {
      secureReset();
      window.location.reload();
    },
    sessionChanged: revalidateSession,
  });
}

sessionChannel?.addEventListener("message", (event) => handleSessionEvent(event.data));
window.addEventListener("storage", (event) => {
  if (event.key !== "lingbot-workspace-session-event" || !event.newValue) return;
  try { handleSessionEvent(JSON.parse(event.newValue)); } catch (_) { /* malformed peer event */ }
});
window.addEventListener("focus", () => revalidateSession());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") stopPolling();
  else return Promise.all([revalidateSession(), pollJobs()]);
});

function clearDetail() {
  state.detailCache = null;
  byId("jobDetail").hidden = true;
  byId("emptyDetail").hidden = false;
  byId("viewerSection").hidden = true;
  if (document.fullscreenElement === byId("viewerSection")) document.exitFullscreen().catch(() => {});
  byId("downloadLink").removeAttribute("href");
  byId("downloadLink").hidden = true;
  byId("shareButton").hidden = true;
  delete byId("shareButton").dataset.artifactId;
  byId("artifactFacts").replaceChildren();
  byId("provenanceList").replaceChildren();
  byId("detailEngine").textContent = "Engine";
  byId("detailTitle").textContent = "Scene";
  byId("detailMeta").textContent = "";
  byId("progressSection").hidden = true;
  delete byId("progressSection").dataset.jobId;
  byId("jobMessage").textContent = "";
  byId("viewerStatus").textContent = "Waiting for a scene.";
  byId("cancelButton").hidden = true;
  renderCancellationState();
  byId("deleteButton").hidden = true;
  renderDeleteButton();
  stopPlayback();
  timeline.attach(null);
  if (state.viewer) state.viewer.destroy();
  state.viewer = null;
  state.viewerArtifact = null;
  state.viewerAttempt = null;
  byId("retryPreviewButton").hidden = true;
  byId("retryPreviewButton").disabled = false;
  byId("cancelPreviewButton").hidden = true;
}

function sceneIdFromLocation() {
  return new URLSearchParams(location.hash.slice(1)).get("scene") || null;
}

function updateSceneLocation(jobId, { replace = false } = {}) {
  // A private bookmark carries no credential and stays out of HTTP requests/referrers.
  const hash = jobId ? `#scene=${encodeURIComponent(jobId)}` : "#scenes";
  if (location.hash !== hash) {
    history[replace ? "replaceState" : "pushState"](null, "", `${location.pathname}${location.search}${hash}`);
  }
}

const compareJobs = (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function secureReset({ preserveRecovery = false } = {}) {
  byId("startupNotice").hidden = true;
  if (state.principal && sceneIdFromLocation()) updateSceneLocation(null, { replace: true });
  state.epoch += 1;
  cancelCaptureCheck();
  releaseCapturePreview();
  state.reconstructionAllowance = null;
  state.retention = null;
  state.submissionTiming = null;
  for (const field of ["pendingResearch", "pendingUpload"]) {
    if (preserveRecovery) state[field] = null;
    else clearPendingSubmission(field);
  }
  state.accountRefresh = null;
  state.uploading = false;
  state.controllers.forEach((controller) => controller.abort());
  state.controllers.clear();
  state.foregroundRequests.clear();
  stopPolling();
  state.pollRefresh = null;
  state.csrf = "";
  state.jobs = [];
  state.jobsRenderKey = "";
  state.jobCheckOffset = 0;
  state.assets = [];
  state.shares = [];
  state.jobCursor = null;
  state.assetCursor = null;
  state.shareCursor = null;
  state.selectedJobs.clear();
  state.selectedAssets.clear();
  state.selectedShares.clear();
  state.revokedShares.clear();
  state.acceptedAssetDeletions.clear();
  state.acceptedJobDeletions.clear();
  state.pendingCancellations.clear();
  state.pendingJobDeletions.clear();
  state.pendingAssetDeletions.clear();
  state.pendingShareRevocations.clear();
  state.bulkDeleting = false;
  state.selectedId = null;
  state.engine = null;
  state.principal = "";
  state.principalMarker = "";
  clearToast();
  byId("jobList").replaceChildren();
  byId("managementJobList").replaceChildren();
  byId("emptyManagedJobs").hidden = false;
  byId("assetList").replaceChildren();
  byId("shareList").replaceChildren();
  byId("workspaceName").textContent = "Workspace";
  byId("researchStatus").textContent = "Checking";
  byId("researchReason").textContent = "Research configuration is checked after sign-in.";
  byId("loginMessage").textContent = "";
  byId("token").value = "";
  byId("video").value = "";
  byId("selectedFilename").textContent = "Choose a video";
  byId("researchMessage").textContent = "";
  byId("captureMessage").textContent = "";
  byId("video").removeAttribute("aria-invalid");
  byId("shareUrl").value = "";
  byId("shareSceneName")?.replaceChildren();
  document.querySelectorAll("dialog[open]").forEach((dialog) => dialog.close());
  renderRequestStatus();
  byId("emptyJobs").hidden = false;
  byId("emptyAssets").hidden = false;
  byId("emptyShares").hidden = false;
  byId("loadMoreJobs").hidden = true;
  byId("loadMoreManagedJobs").hidden = true;
  byId("loadMoreAssets").hidden = true;
  byId("loadMoreShares").hidden = true;
  updateSelectionSummary();
  clearDetail();
}

function showLogin({ preserveRecovery = false } = {}) {
  secureReset({ preserveRecovery });
  byId("appView").hidden = true;
  byId("mobileWorkspaceCta").hidden = true;
  renderPublicRoute();
}

function renderPublicRoute({ focus = false } = {}) {
  const route = location.hash;
  const account = route === "#signup" || route === "#signin";
  byId("loginView").hidden = account;
  byId("accountView").hidden = !account;
  document.body.dataset.surface = account ? "account" : "landing";
  byId("skipLink").href = account ? "#accountTitle" : "#loginTitle";
  renderSignInOptions();
  if (focus) {
    byId(account ? "accountTitle" : "loginTitle").focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: "instant" });
  }
}

function openAccount(mode) {
  if (!byId("appView").hidden) { openCreateScene(); return; }
  history.pushState(null, "", mode === "login" ? "#signin" : "#signup");
  renderPublicRoute({ focus: true });
}

function renderSignInOptions() {
  const returning = location.hash === "#signin";
  const config = state.config;
  const full = Boolean(config?.googleSignIn && !config.newAccountsAvailable);
  byId("accountTitle").textContent = returning ? "Welcome back." : full ? "The preview is full right now." : "Your own space starts here.";
  byId("accountDescription").textContent = returning ? "Your spaces are right where you left them."
    : full ? "We’re keeping the preview small while we improve reconstruction."
      : "Two videos to start. A new way to see it.";
  byId("accountSwitch").hidden = returning;
  byId("googleLogin").hidden = !config?.googleSignIn || (full && !returning);
  byId("googleLoginLabel").textContent = "Continue with Google";
  byId("trialButton").hidden = true;
  if (!config) return;
  byId("onboardingStatus").textContent = !config.googleSignIn
    ? "Google sign-in is not available on this installation yet."
    : full && !returning ? "Already have an account? Sign in below to open your spaces."
      : returning ? "Sign in securely with your Google account." : "A private workspace. Two videos to start. No card needed.";
}

function openCreateScene({ refresh = true } = {}) {
  if (byId("appView").hidden) { openAccount("signup"); return; }
  const dialog = byId("createDialog");
  openDialog(dialog);
  renderReconstructionStatus();
  if (refresh) refreshAccount({ fresh: true }).catch(report);
}

function showApp(user, csrfToken, allowance = null, retention = null) {
  const principal = `${user.tenantName}\u0000${user.displayName}`;
  if (state.principal && state.principal !== principal) secureReset();
  state.principal = principal;
  state.csrf = csrfToken || "";
  state.accountType = user.accountType || "operator";
  state.reconstructionAllowance = allowance;
  state.retention = retention;
  renderRetention();
  byId("shareButton").hidden = state.accountType === "trial" || !byId("shareButton").dataset.artifactId;
  renderAccountActions();
  byId("startupNotice").hidden = true;
  byId("loginView").hidden = true;
  byId("accountView").hidden = true;
  byId("appView").hidden = false;
  byId("mobileWorkspaceCta").hidden = true;
  document.body.dataset.surface = "workspace";
  byId("skipLink").href = "#workspaceMain";
  byId("workspaceName").textContent = `${user.tenantName} · ${user.displayName}`;
}

function renderAccountActions() {
  byId("saveWorkspace").hidden = state.accountType !== "trial" || !state.config?.googleSignIn;
  byId("saveWorkspace").textContent = state.config?.newAccountsAvailable
    ? "Sign in with Google" : "Returning Google sign-in";
  byId("researchForm").hidden = state.accountType === "trial";
  renderReconstructionStatus();
}

function clearToast() {
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = null;
  byId("toast").hidden = true;
  byId("toast").textContent = "";
}

function toast(message) {
  const node = byId("toast");
  const dialog = activeDialog();
  (dialog || document.body).append(node);
  node.classList.toggle("dialog-toast", Boolean(dialog));
  if (state.toastTimer) clearTimeout(state.toastTimer);
  node.textContent = message;
  node.hidden = false;
  state.toastTimer = window.setTimeout(() => {
    node.hidden = true;
    node.textContent = "";
    state.toastTimer = null;
  }, 4000);
}

function report(error) {
  if (error?.name !== "AbortError") toast(error.message);
}

function addFact(list, label, value) {
  const container = document.createElement("div");
  const term = document.createElement("dt");
  const detail = document.createElement("dd");
  term.textContent = label;
  detail.textContent = String(value ?? "Not recorded");
  container.append(term, detail);
  list.append(container);
}

function renderJobs() {
  const list = byId("jobList");
  const key = JSON.stringify([state.jobs, state.selectedId, [...state.selectedJobs]]);
  if (state.jobsRenderKey === key) return;
  state.jobsRenderKey = key;
  list.replaceChildren();
  byId("emptyJobs").hidden = state.jobs.length > 0;
  byId("emptyTitle").textContent = state.jobs.length ? "Your spaces." : "Create your first scene.";
  byId("emptyDescription").textContent = state.jobs.length
    ? "Open a scene from your library, or start with a new capture."
    : "A short walkthrough becomes a space you can look around and return to.";
  state.jobs.forEach((job) => {
    const item = document.createElement("li");
    item.className = "job-row";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "job-button";
    button.setAttribute("aria-current", String(job.id === state.selectedId));
    const name = document.createElement("span");
    name.className = "job-name";
    name.textContent = job.displayName;
    const jobState = document.createElement("span");
    jobState.className = "job-state";
    jobState.textContent = job.state;
    const timestamp = document.createElement("span");
    timestamp.className = "job-time";
    timestamp.textContent = expiryLabel(job) || formatDate(job.createdAt);
    button.append(name, jobState, timestamp);
    button.addEventListener("click", () => selectJob(job.id).catch(report));
    item.append(button);
    list.append(item);
  });
  renderManagedJobs();
}

function renderManagedJobs() {
  const list = byId("managementJobList");
  list.replaceChildren();
  const jobs = state.jobs.filter((job) => terminalStates.has(job.state));
  byId("emptyManagedJobs").hidden = jobs.length > 0;
  jobs.forEach((job) => list.append(inventoryRow({
    id: job.id,
    name: job.displayName,
    meta: `${state.acceptedJobDeletions.has(job.id) ? "Deletion accepted" : job.state} · ${expiryLabel(job) || formatDate(job.createdAt)}`,
    selected: state.selectedJobs.has(job.id) && !state.acceptedJobDeletions.has(job.id),
    disabled: state.bulkDeleting || state.pendingJobDeletions.has(job.id) || state.acceptedJobDeletions.has(job.id),
    actionLabel: state.acceptedJobDeletions.has(job.id) ? "Deletion accepted" : state.pendingJobDeletions.has(job.id) ? "Deleting…" : "Delete",
    onSelect: (checked) => {
      if (state.acceptedJobDeletions.has(job.id)) return;
      if (checked) state.selectedJobs.add(job.id); else state.selectedJobs.delete(job.id);
      updateSelectionSummary();
    },
    onAction: () => deleteJob(job.id),
  })));
}

async function loadJobs({ selectNewest = false, append = false, preserveLoaded = false, background = false } = {}) {
  const epoch = state.epoch;
  const activeResearch = new Set(state.jobs.filter((job) => job.engineId === "lingbot-research-v1"
    && !terminalStates.has(job.state)).map((job) => job.id));
  const cursor = append ? state.jobCursor : null;
  const loadedCursor = state.jobCursor;
  const query = new URLSearchParams({ limit: "25" });
  if (cursor) query.set("cursor", cursor);
  // Rotate bounded presence checks through loaded rows without extra requests.
  // Keep the selected scene on its existing detail-confirmation path.
  const candidates = preserveLoaded && background
    ? state.jobs.filter((job) => job.id !== state.selectedId) : [];
  const checkOffset = candidates.length ? state.jobCheckOffset % candidates.length : 0;
  const checkedIds = candidates.slice(checkOffset, checkOffset + 100).map((job) => job.id);
  checkedIds.forEach((id) => query.append("knownId", id));
  const result = await api(`/api/jobs?${query}`, { background });
  const selectedJob = state.jobs.find((job) => job.id === state.selectedId);
  if (candidates.length) state.jobCheckOffset = (checkOffset + checkedIds.length) % candidates.length;
  const missing = new Set((result.missingIds || []).filter((id) => checkedIds.includes(id)));
  const freshJobs = result.jobs.filter((job) => !missing.has(job.id));
  if (append) {
    const seen = new Set(state.jobs.map((job) => job.id));
    state.jobs.push(...freshJobs.filter((job) => !seen.has(job.id)));
    // A retained selection may belong after rows from this page.
    state.jobs.sort(compareJobs);
  } else if (preserveLoaded) {
    const refreshed = new Set(freshJobs.map((job) => job.id));
    state.jobs = [...freshJobs, ...state.jobs.filter((job) => !refreshed.has(job.id)
      && (!missing.has(job.id) || job.id === state.selectedId))];
  } else {
    state.jobs = freshJobs;
  }
  // A first-page refresh cannot prove that a loaded selection was removed.
  // Keep it until its authenticated detail request confirms availability.
  if (!selectNewest && selectedJob && !state.jobs.some((job) => job.id === selectedJob.id)) {
    state.jobs.push(selectedJob);
  }
  state.jobCursor = preserveLoaded && loadedCursor ? loadedCursor : result.nextCursor;
  byId("loadMoreJobs").hidden = !state.jobCursor;
  byId("loadMoreManagedJobs").hidden = !state.jobCursor;
  if (selectNewest) {
    state.selectedId = state.jobs[0]?.id || null;
    updateSceneLocation(state.selectedId, { replace: true });
  }
  // A bookmark can point beyond this page; its authenticated detail request decides availability.
  const jobIds = new Set(state.jobs.map((job) => job.id));
  state.selectedJobs.forEach((id) => { if ((!jobIds.has(id) && !append) || state.acceptedJobDeletions.has(id)) state.selectedJobs.delete(id); });
  renderJobs();
  updateSelectionSummary();
  const unobservedCompletion = state.reconstructionAllowance?.state === "processing"
    && !state.jobs.some((job) => job.engineId === "lingbot-research-v1" && !terminalStates.has(job.state));
  if (state.accountType !== "trial" && (unobservedCompletion
      || freshJobs.some((job) => activeResearch.has(job.id) && terminalStates.has(job.state)))) {
    await revalidateSession({ fresh: true });
  }
  if (epoch !== state.epoch) return;
  if (state.selectedId) {
    await renderJobDetail({ background, summary: freshJobs.find((job) => job.id === state.selectedId), waitForPreview: false });
  } else clearDetail();
  if (epoch === state.epoch) schedulePoll();
}

function updateSelectionSummary() {
  const counts = [state.selectedJobs.size, state.selectedAssets.size, state.selectedShares.size];
  const total = counts.reduce((sum, value) => sum + value, 0);
  const labels = ["scene", "upload", "share"];
  const selected = counts.flatMap((count, index) => count
    ? [`${count} ${labels[index]}${count === 1 ? "" : "s"}`] : []);
  byId("selectionSummary").textContent = total
    ? `${selected.join(" · ")} selected`
    : "Nothing selected";
  const button = byId("bulkDeleteButton");
  button.disabled = state.bulkDeleting || hasPendingCleanup() || total === 0;
  button.textContent = state.bulkDeleting ? "Removing…" : "Remove selected";
}

function inventoryRow({ id, name, meta, selected, disabled = false, actionLabel, onSelect, onAction }) {
  const item = document.createElement("li");
  item.className = "inventory-row";
  const selector = document.createElement("input");
  selector.type = "checkbox";
  selector.className = "record-selector";
  selector.checked = selected;
  selector.disabled = disabled;
  selector.setAttribute("aria-label", `Select ${name}`);
  selector.addEventListener("change", () => onSelect(selector.checked));
  const copy = document.createElement("span");
  copy.className = "inventory-copy";
  const title = document.createElement("span");
  title.className = "inventory-name";
  title.textContent = name;
  const detail = document.createElement("span");
  detail.className = "inventory-meta";
  detail.textContent = meta;
  copy.append(title, detail);
  const action = document.createElement("button");
  action.type = "button";
  action.className = "text-button danger inventory-action";
  action.textContent = actionLabel;
  action.disabled = disabled;
  action.dataset.recordId = id;
  action.addEventListener("click", onAction);
  const target = document.createElement("label");
  target.className = "selector-target";
  target.append(selector);
  item.append(target, copy, action);
  return item;
}

function renderAssets() {
  const list = byId("assetList");
  list.replaceChildren();
  byId("emptyAssets").hidden = state.assets.length > 0;
  state.assets.forEach((asset) => {
    const accepted = state.acceptedAssetDeletions.has(asset.id);
    const deleteBlocked = !asset.deletable;
    const metadata = `${formatBytes(asset.sizeBytes)} · ${formatDate(asset.createdAt)}`;
    list.append(inventoryRow({
      id: asset.id,
      name: asset.name,
      meta: accepted ? `${metadata} · Deletion accepted` : deleteBlocked ? `${metadata} · ${asset.deleteBlockedReason}` : metadata,
      selected: state.selectedAssets.has(asset.id),
      disabled: deleteBlocked || accepted || state.bulkDeleting || state.pendingAssetDeletions.has(asset.id),
      actionLabel: accepted ? "Deletion accepted" : state.pendingAssetDeletions.has(asset.id) ? "Deleting…" : deleteBlocked ? `Linked to ${asset.linkedJobCount}` : "Delete",
      onSelect: (checked) => {
        if (state.acceptedAssetDeletions.has(asset.id)) return;
        if (checked) state.selectedAssets.add(asset.id); else state.selectedAssets.delete(asset.id);
        updateSelectionSummary();
      },
      onAction: () => deleteAsset(asset),
    }));
  });
}

function renderShares() {
  const list = byId("shareList");
  list.replaceChildren();
  byId("emptyShares").hidden = state.shares.length > 0;
  const now = Date.now() / 1000;
  state.shares.forEach((share) => {
    const inactive = state.revokedShares.has(share.id) || Boolean(share.revokedAt) || share.expiresAt <= now;
    const pending = state.pendingShareRevocations.has(share.id);
    list.append(inventoryRow({
      id: share.id,
      name: share.filename,
      meta: inactive ? "Inactive" : `Expires ${formatDate(share.expiresAt)}`,
      selected: state.selectedShares.has(share.id),
      disabled: inactive || pending || state.bulkDeleting,
      actionLabel: inactive ? "Revoked" : pending ? "Revoking…" : "Revoke",
      onSelect: (checked) => {
        if (checked) state.selectedShares.add(share.id); else state.selectedShares.delete(share.id);
        updateSelectionSummary();
      },
      onAction: () => revokeShare(share),
    }));
  });
}

function mergeInventoryRows(existing, incoming) {
  const rows = new Map(existing.map((row) => [row.id, row]));
  incoming.forEach((row) => rows.set(row.id, row));
  return [...rows.values()];
}

async function loadAssets({ append = false } = {}) {
  const query = new URLSearchParams({ limit: "25" });
  if (append && state.assetCursor) query.set("cursor", state.assetCursor);
  const result = await api(`/api/assets?${query}`);
  state.assets = append ? mergeInventoryRows(state.assets, result.assets) : result.assets;
  const deletableIds = new Set(state.assets.filter((asset) => asset.deletable && !state.acceptedAssetDeletions.has(asset.id)).map((asset) => asset.id));
  state.selectedAssets.forEach((id) => {
    if (!deletableIds.has(id)) state.selectedAssets.delete(id);
  });
  state.assetCursor = result.nextCursor;
  byId("loadMoreAssets").hidden = !state.assetCursor;
  renderAssets();
  updateSelectionSummary();
}

async function loadShares({ append = false } = {}) {
  const query = new URLSearchParams({ limit: "25" });
  if (append && state.shareCursor) query.set("cursor", state.shareCursor);
  const result = await api(`/api/shares?${query}`);
  state.shares = append ? mergeInventoryRows(state.shares, result.shares) : result.shares;
  const now = Date.now() / 1000;
  const activeIds = new Set(state.shares.filter((share) => !state.revokedShares.has(share.id) && !share.revokedAt && share.expiresAt > now).map((share) => share.id));
  state.selectedShares.forEach((id) => {
    if (!activeIds.has(id)) state.selectedShares.delete(id);
  });
  state.shareCursor = result.nextCursor;
  byId("loadMoreShares").hidden = !state.shareCursor;
  renderShares();
  updateSelectionSummary();
}

async function loadInventory() {
  await Promise.all([loadAssets(), loadShares()]);
  updateSelectionSummary();
}

async function deleteAsset(asset) {
  const epoch = state.epoch;
  if (state.bulkDeleting || state.pendingAssetDeletions.has(asset.id) || state.acceptedAssetDeletions.has(asset.id)) return;
  if (!asset.deletable) {
    toast(asset.deleteBlockedReason);
    return;
  }
  if (!await confirmAction("Delete this upload?", `“${asset.name}” will be permanently removed.`, "Delete upload")) return;
  if (epoch !== state.epoch || state.bulkDeleting || state.pendingAssetDeletions.has(asset.id) || state.acceptedAssetDeletions.has(asset.id)) return;
  state.pendingAssetDeletions.add(asset.id);
  renderCleanupActions();
  try {
    await api(`/api/assets/${encodeURIComponent(asset.id)}`, { method: "DELETE", idempotent: true });
    if (epoch !== state.epoch) return;
    state.acceptedAssetDeletions.add(asset.id);
    state.selectedAssets.delete(asset.id);
    renderAssets();
    updateSelectionSummary();
    let refreshed = true;
    try { await loadAssets(); }
    catch (error) {
      if (epoch !== state.epoch || error?.name === "AbortError") return;
      refreshed = false;
    }
    if (epoch === state.epoch) toast(refreshed ? "Upload deletion accepted."
      : "Upload deletion accepted, but the list couldn't refresh. Use Refresh to update it.");
  } catch (error) {
    if (epoch === state.epoch && error?.name !== "AbortError") toast(error.message);
  } finally {
    if (epoch === state.epoch) {
      state.pendingAssetDeletions.delete(asset.id);
      renderCleanupActions();
    }
  }
}

async function revokeShare(share) {
  const epoch = state.epoch;
  if (state.bulkDeleting || state.pendingShareRevocations.has(share.id)) return;
  if (!await confirmAction("Revoke this link?", `The link to “${share.filename}” will stop working immediately.`, "Revoke link")) return;
  if (epoch !== state.epoch || state.bulkDeleting || state.pendingShareRevocations.has(share.id)) return;
  state.pendingShareRevocations.add(share.id);
  renderCleanupActions();
  try {
    await api(`/api/shares/${encodeURIComponent(share.id)}`, { method: "DELETE", idempotent: true });
    if (epoch !== state.epoch) return;
    state.revokedShares.add(share.id);
    state.selectedShares.delete(share.id);
    renderShares();
    updateSelectionSummary();
    let refreshed = true;
    try { await loadShares(); }
    catch (error) {
      if (epoch !== state.epoch || error?.name === "AbortError") return;
      refreshed = false;
    }
    if (epoch === state.epoch) toast(refreshed ? "Share revoked."
      : "Share revoked, but the list couldn't refresh. Use Refresh to update it.");
  } catch (error) {
    if (epoch === state.epoch && error?.name !== "AbortError") toast(error.message);
  } finally {
    if (epoch === state.epoch) {
      state.pendingShareRevocations.delete(share.id);
      renderCleanupActions();
    }
  }
}

function stopPolling() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

function pollJobs() {
  if (document.visibilityState !== "visible" || byId("appView").hidden) return;
  if (state.pollRefresh) return state.pollRefresh;
  stopPolling();
  const epoch = state.epoch;
  const pending = (async () => {
    let failed = false;
    try {
      await loadJobs({ preserveLoaded: true, background: true });
    } catch (error) {
      if (epoch === state.epoch) { failed = true; report(error); }
    } finally {
      if (state.pollRefresh === pending) {
        state.pollRefresh = null;
        if (epoch === state.epoch) schedulePoll({ retry: failed });
      }
    }
  })();
  state.pollRefresh = pending;
  return pending;
}

function schedulePoll({ retry = false } = {}) {
  stopPolling();
  if (document.visibilityState !== "visible" || byId("appView").hidden || state.pollRefresh) return;
  const hasActive = state.jobs.some((job) => !terminalStates.has(job.state));
  const timer = window.setTimeout(() => {
    if (state.pollTimer !== timer) return;
    state.pollTimer = null;
    return pollJobs();
  }, hasActive && !retry ? 900 : 5000);
  state.pollTimer = timer;
}

async function selectJob(jobId, { fromLocation = false } = {}) {
  const epoch = state.epoch;
  if (state.selectedId !== jobId) clearDetail();
  state.detailCache = null;
  state.selectedId = jobId;
  if (!fromLocation) updateSceneLocation(jobId);
  renderJobs();
  if (!jobId) {
    clearDetail();
    byId("workspaceMain").focus({ preventScroll: true });
    return;
  }
  await renderJobDetail({ waitForPreview: false });
  if (epoch !== state.epoch || state.selectedId !== jobId) return;
  byId("detailTitle").focus({ preventScroll: true });
  if (window.matchMedia("(max-width: 860px)").matches) byId("workspaceMain").scrollIntoView({ block: "start" });
}

function updateProgress(job) {
  const section = byId("progressSection"), bar = byId("progressBar"), fill = byId("progressFill");
  const stopped = job.state === "failed" || job.state === "cancelled";
  const cancelling = !terminalStates.has(job.state) && (job.cancellationRequested || job.stage === "cancelling");
  const stages = {
    queued: [0, "Your scene is in line", "Waiting for a processing slot. We'll begin automatically."],
    validating: [1, "Preparing your video", "Checking your capture and selecting frames for your scene."],
    uploading_to_gpu: [1, "Preparing your video", "Transferring your frames to the private processing runner."],
    generating: [2, "Creating your sample", "Generating the points that make up your synthetic scene."],
    reconstructing: [2, "Building your space", "Finding depth and camera positions. This is usually the longest step."],
    exporting: [3, "Bringing it together", "Preparing your scene for viewing and download."],
    storing: [3, "Saving your scene", "Saving the finished files to your workspace."],
    ready: [4, "Your scene is ready", "Ready to explore."],
  };
  let [step, title, description] = stages[job.stage] || [-1, "Creating your scene", "Waiting for the next processing update."];
  if (job.state === "queued") {
    [step, title, description] = stages.queued;
    if (["interrupted", "recovered"].includes(job.stage)) description = "Processing was interrupted. Your scene is queued to resume.";
  }
  if (stopped || cancelling) {
    step = -1;
    title = job.state === "failed" ? "We couldn't finish this scene" : cancelling ? "Stopping safely" : "Scene creation cancelled";
    description = job.state === "failed" ? "Your scene wasn't completed. You can start again from New scene."
      : cancelling ? "Waiting for processing to stop and resources to be released." : "Processing has stopped. You can start a new scene whenever you're ready.";
  }
  const percent = Number.isFinite(job.progress) ? Math.round(Math.min(1, Math.max(0, job.progress)) * 100) : 0;
  const setText = (id, text) => { if (byId(id).textContent !== text) byId(id).textContent = text; };
  if (section.hidden !== (job.state === "ready")) section.hidden = job.state === "ready";
  const setAttribute = (node, name, value) => { if (node.getAttribute(name) !== value) node.setAttribute(name, value); };
  const transition = section.dataset.jobId === job.id ? "" : "none";
  if (fill.style.transition !== transition) fill.style.transition = transition;
  const transform = `scaleX(${percent / 100})`;
  if (fill.style.transform !== transform) fill.style.transform = transform;
  setAttribute(section, "data-status", stopped ? job.state : cancelling ? "cancelling" : "active");
  setAttribute(section, "data-job-id", job.id);
  setAttribute(bar, "aria-valuenow", String(percent));
  setAttribute(bar, "aria-valuetext", `${percent}%. ${title}.`);
  setText("progressPercent", `${percent}%`);
  setText("progressTitle", title);
  setText("progressDescription", description);
  setText("progressStep", stopped ? "Processing stopped" : cancelling ? "Cancellation requested" : step >= 0 ? `Step ${step + 1} of 5` : "In progress");
  setText("progressNote", stopped || cancelling ? "The bar shows the last reported progress." : "You can close this page and return to this scene. Progress updates by stage; some steps take longer than others.");
  // Submission age includes queue time and survives refreshes and worker retries.
  // Reuse successful job polling; this is not a completion estimate or heartbeat.
  const seconds = Math.floor(Date.now() / 1000 - job.createdAt);
  const showElapsed = !terminalStates.has(job.state) && !cancelling
    && Number.isFinite(job.createdAt) && job.createdAt >= 0 && seconds >= 0;
  const minutes = Math.floor(seconds / 60);
  const elapsed = minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  setText("progressElapsed", showElapsed ? `${elapsed} since submission, including queue time.` : "");
  if (byId("progressElapsed").hidden !== !showElapsed) byId("progressElapsed").hidden = !showElapsed;
  byId("stageList").querySelectorAll("li").forEach((item, index) => {
    item.classList.toggle("complete", step > index);
    item.classList.toggle("current", step === index);
    if (step === index) setAttribute(item, "aria-current", "step");
    else if (item.hasAttribute("aria-current")) item.removeAttribute("aria-current");
  });
}

async function renderJobDetail({ background = false, summary = null, retryPreview = false, waitForPreview = true } = {}) {
  if (!state.selectedId) { clearDetail(); return; }
  const selected = state.selectedId, epoch = state.epoch;
  // Only ready jobs expose artifacts. Other states have complete details in the
  // fresh list response; never substitute an older entry from loaded pages.
  const useSummary = background && summary?.id === selected
    && ["queued", "running", "failed", "cancelled"].includes(summary.state);
  // Keep one in-memory detail snapshot; every reuse still checks the server.
  // Copy it so late responses cannot mutate a newer request's snapshot.
  const conditional = background && state.detailCache?.id === selected
    ? { ...state.detailCache } : { id: selected, etag: null, value: null };
  let job;
  try {
    job = useSummary ? { ...summary, artifacts: [] }
      : await api(`/api/jobs/${encodeURIComponent(selected)}`, { background, conditional });
  } catch (error) {
    if (epoch !== state.epoch || selected !== state.selectedId) return;
    if (error.status !== 404) throw error;
    // A paginated refresh alone cannot prove removal. A current detail 404 can.
    state.jobs = state.jobs.filter((item) => item.id !== selected);
    state.selectedJobs.delete(selected);
    state.selectedId = null;
    updateSceneLocation(null, { replace: true });
    clearDetail();
    renderJobs();
    updateSelectionSummary();
    toast("This scene is no longer available. It may have expired or been deleted.");
    if (!background && !activeDialog()) byId("emptyTitle").focus({ preventScroll: true });
    return;
  }
  if (epoch !== state.epoch || selected !== state.selectedId) return;
  if (!state.jobs.some((item) => item.id === job.id)) {
    state.jobs.push(job);
    state.jobs.sort(compareJobs);
    renderJobs();
  }
  state.detailCache = !useSummary && job.state === "ready" ? conditional : null;
  byId("emptyDetail").hidden = true;
  byId("jobDetail").hidden = false;
  byId("detailEngine").textContent = job.engineId === "synthetic-sample-v1" ? "Synthetic sample" : "Research reconstruction";
  byId("detailTitle").textContent = job.displayName;
  byId("detailMeta").textContent = `Created ${formatDate(job.createdAt)}${job.expiresAt != null ? ` · ${expiryLabel(job)}` : ""}`;
  updateProgress(job);
  byId("cancelButton").hidden = terminalStates.has(job.state);
  renderCancellationState();
  byId("deleteButton").hidden = !terminalStates.has(job.state);
  renderDeleteButton();
  byId("jobMessage").textContent = job.error?.message || (job.state === "cancelled" ? "Scene creation was cancelled." : "");
  byId("jobMessage").classList.toggle("success-message", job.state === "ready");

  const provenance = byId("provenanceList");
  provenance.replaceChildren();
  addFact(provenance, "Engine", job.provenance.engine);
  addFact(provenance, "Commercial clearance", job.provenance.commerciallyCleared === false ? "Not cleared" : "Sample only");
  addFact(provenance, "License", job.provenance.license || "NOASSERTION");
  addFact(provenance, "Source imagery", job.provenance.sourceImages === false ? "None" : "User upload");
  addFact(provenance, "Model inference", job.provenance.modelInference === false ? "None" : "Research-only");
  addFact(provenance, "Compute units", `${job.usedUnits} used · ${job.reservedUnits} reserved initially`);

  const scene = job.artifacts?.find((artifact) => artifact.kind === "scene");
  byId("viewerSection").hidden = !scene;
  byId("downloadLink").hidden = !scene;
  byId("shareButton").hidden = !scene || state.accountType === "trial";
  if (!scene) {
    delete byId("shareButton").dataset.artifactId;
    byId("downloadLink").removeAttribute("href");
  }
  if (scene) {
    byId("downloadLink").href = scene.downloadUrl;
    byId("downloadLink").setAttribute("download", scene.filename);
    byId("shareButton").dataset.artifactId = scene.id;
    const facts = byId("artifactFacts");
    facts.replaceChildren();
    addFact(facts, "Artifact", scene.filename);
    addFact(facts, "Size", formatBytes(scene.sizeBytes));
    addFact(facts, "License", scene.licenseId);
    addFact(facts, "SHA-256", scene.sha256);
    addFact(facts, "Points", scene.metadata.pointCount?.toLocaleString() || "Not reported");
    addFact(facts, "Storage", "Tenant-scoped object");
    // Poll details for removal and expiry, but never repeat a failed or pending
    // artifact transfer without an explicit retry.
    if (state.viewerArtifact !== scene.id && (state.viewerAttempt?.artifactId !== scene.id
        || (retryPreview && !state.viewerAttempt.loading))) {
      const attempt = state.viewerAttempt = { artifactId: scene.id, loading: true };
      const retry = byId("retryPreviewButton");
      const cancel = byId("cancelPreviewButton");
      retry.disabled = true;
      cancel.hidden = false;
      const previewFailed = (error) => {
        if (state.viewerAttempt !== attempt || state.epoch !== epoch || state.selectedId !== selected) return;
        timeline.attach(null);
        state.viewer?.destroy();
        state.viewer = null;
        state.viewerArtifact = null;
        retry.hidden = false;
        byId("viewerStatus").textContent = `${error.message} Retry the preview or download this scene.`;
      };
      attempt.cancel = () => {
        if (!attempt.loading || state.viewerAttempt !== attempt || state.epoch !== epoch || state.selectedId !== selected) return;
        previewFailed(new Error("Preview cancelled."));
        state.viewerAttempt = { artifactId: scene.id, loading: false };
        cancel.hidden = true;
        retry.disabled = false;
        retry.focus();
      };
      // Metadata polling must continue while a large or stalled preview loads.
      // Explicit retry still awaits the preview for canvas focus.
      const loading = (async () => {
        try {
          timeline.attach(null);
          state.viewer?.destroy();
          state.viewer = null;
          const viewer = state.viewer = new window.PointCloudViewer(byId("sceneCanvas"), byId("viewerStatus"));
          await viewer.load(scene.viewUrl);
          if (state.viewerAttempt !== attempt || state.epoch !== epoch || state.selectedId !== selected) return;
          if (viewer.contextLost) throw new Error("The 3D preview was interrupted.");
          byId("sceneCanvas").addEventListener("wayline-viewer-unavailable", () => {
            if (state.viewer === viewer) previewFailed(new Error("The 3D preview was interrupted."));
          }, { once: true });
          state.viewerArtifact = scene.id;
          renderTimeline();
          retry.hidden = true;
          if (retryPreview) byId("sceneCanvas").focus();
        } catch (error) {
          previewFailed(error);
        } finally {
          if (state.viewerAttempt === attempt) {
            attempt.loading = false;
            cancel.hidden = true;
            retry.disabled = false;
          }
        }
      })();
      if (waitForPreview) await loading;
    }
  } else {
    stopPlayback();
    timeline.attach(null);
    state.viewer?.destroy();
    state.viewer = null;
    state.viewerArtifact = null;
    state.viewerAttempt = null;
    byId("retryPreviewButton").hidden = true;
    byId("retryPreviewButton").disabled = false;
    byId("cancelPreviewButton").hidden = true;
  }
}

const unconfirmedResearchMessage = "We couldn't confirm whether your scene was queued. Choose Check scene status to check again without resubmitting, or use Refresh scenes.";
const unconfirmedUploadMessage = "We couldn't confirm whether your video was uploaded. No scene was submitted. Choose Check upload status to check again without uploading.";
const confirmedUploadMessage = "Video uploaded. Choose Create scene to continue without uploading again.";
const linkedUploadMessage = "This video already belongs to a scene. Close this dialog and use Refresh scenes to check it.";
const uploadRecoveryMessage = (asset) => asset.linkedJobCount > 0 ? linkedUploadMessage : confirmedUploadMessage;
const pendingSubmissionStorageKeys = {
  pendingResearch: "wayline-pending-research-v1", pendingUpload: "wayline-pending-upload-v1",
};

function clearPendingSubmission(field) {
  state[field] = null;
  try { sessionStorage.removeItem(pendingSubmissionStorageKeys[field]); } catch (_) { /* storage may be unavailable */ }
}

function rememberPendingSubmission(field, file, headers) {
  state[field] = { file, headers };
  if (!state.principalMarker) return;
  try {
    // This tab retains only receipt identity, never video bytes or credentials.
    sessionStorage.setItem(pendingSubmissionStorageKeys[field], JSON.stringify({ version: 1,
      principal: state.principalMarker, key: headers["Idempotency-Key"] }));
  } catch (_) { /* same-page recovery remains available without browser storage */ }
}

function restorePendingSubmissions() {
  for (const [field, storageKey] of Object.entries(pendingSubmissionStorageKeys)) {
    // A queue receipt supersedes its upload, including a reload during handoff.
    if (field === "pendingUpload" && state.pendingResearch) { clearPendingSubmission(field); continue; }
    if (state[field]) continue;
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (!raw) continue;
      const saved = JSON.parse(raw);
      if (saved?.version !== 1 || !state.principalMarker || saved.principal !== state.principalMarker
          || typeof saved.key !== "string" || !/^[a-z0-9-]{8,200}$/i.test(saved.key)) {
        clearPendingSubmission(field);
        continue;
      }
      state[field] = { headers: { "Idempotency-Key": saved.key } };
    } catch (_) { clearPendingSubmission(field); }
  }
  if (state.pendingResearch || state.pendingUpload) validateSelectedCapture();
}

function renderReconstructionStatus() {
  renderCaptureSampling();
  const trial = state.accountType === "trial";
  const google = state.accountType === "google";
  const owner = state.accountType === "owner";
  const allowance = state.reconstructionAllowance;
  const allowed = !trial && (!google || allowance?.state === "available");
  const enabled = allowed && Boolean(state.engine?.available);
  const canChoose = enabled && Boolean(state.config) && !state.uploading;
  byId("video").disabled = !canChoose;
  byId("sampleButton").disabled = state.uploading;
  byId("sampleFps").disabled = !canChoose;
  byId("frameLimit").disabled = !canChoose;
  byId("capturePicker").classList.toggle("unavailable", !canChoose);
  const pending = state.pendingResearch && state.pendingResearch.file === byId("video").files[0];
  const pendingUpload = state.pendingUpload?.file === byId("video").files[0] ? state.pendingUpload : null;
  const checkingReceipt = pending || (pendingUpload && !pendingUpload.asset);
  byId("video").required = !pending && !pendingUpload;
  byId("researchButton").formNoValidate = Boolean(checkingReceipt);
  const linkedUpload = pendingUpload?.asset?.linkedJobCount > 0;
  byId("researchButton").disabled = linkedUpload || (checkingReceipt ? state.uploading
    : !canChoose || (!pendingUpload?.asset && !["valid", "fallback"].includes(state.captureCheck?.status)));
  byId("researchButton").textContent = linkedUpload ? "Already submitted" : pending
    ? (state.uploading ? "Checking scene status…" : "Check scene status")
    : pendingUpload && !pendingUpload.asset ? (state.uploading ? "Checking upload status…" : "Check upload status") : "Create scene";
  const titles = { available: `${allowance?.remaining ?? 2} of ${allowance?.limit ?? 2} videos remaining`, processing: "Reconstruction in progress",
    used: "Both videos used", retry_later: "Try again later" };
  const unavailableReason = state.engine?.unavailableReasons?.join(" ")
    || "Reconstruction availability could not be confirmed. Refresh to try again.";
  byId("researchStatus").textContent = trial ? "Synthetic playground"
    : google && !allowed ? (titles[allowance?.state] || "Checking your video allowance")
      : enabled ? (google ? titles.available : owner ? "Owner account · No video limit" : "Ready to reconstruct") : "Reconstruction unavailable";
  byId("researchStatus").classList.toggle("available", enabled);
  byId("researchReason").textContent = trial
    ? (state.config?.googleSignIn ? (state.config.newAccountsAvailable
      ? "Sign in with Google to reconstruct your own capture."
      : "New video accounts are currently full. Existing accounts can still sign in with Google.")
      : "This private, one-hour playground creates synthetic scenes. Video signup is still being connected.")
    : google && !allowed ? (allowance?.message || "Refresh your account to check availability before uploading.")
      : enabled ? (google ? allowance.message : owner ? "No personal processing quota. Project spending and file-size safeguards still apply." : "Your capture is processed privately. Research preview; no payment required.")
        : `${unavailableReason}${google && allowed ? " Your remaining videos will be available when capacity returns." : ""}`;
}

function cancelCaptureCheck() {
  state.captureCheck?.cancel?.();
  state.captureCheck = null;
  renderCaptureSampling();
}

function renderCaptureSampling() {
  const check = state.captureCheck, node = byId("captureSampling");
  const fps = Number(byId("sampleFps").value), limit = Number(byId("frameLimit").value);
  const valid = check?.file === byId("video").files[0] && check?.status === "valid"
    && Number.isFinite(check.duration) && check.duration > 0
    && Number.isInteger(fps) && fps >= 1 && fps <= 15
    && Number.isInteger(limit) && limit >= 30 && limit <= 120
    && !state.pendingResearch && !state.pendingUpload;
  let text = "";
  if (valid) {
    const requested = Math.max(2, Math.ceil(check.duration * fps));
    text = `Estimated sampling: up to ${Math.min(limit, requested)} frames across the whole clip.`
      + (requested > limit ? " The Maximum frames setting caps this estimate." : "")
      + " The final count depends on the source video.";
  }
  if (node.textContent !== text) node.textContent = text;
  node.hidden = !valid;
}

function renderCaptureCrop(cropped = false) {
  const button = byId("captureCropButton"), help = byId("captureCropHelp");
  byId("capturePreviewPanel").classList.toggle("cropped", cropped);
  button.setAttribute("aria-pressed", String(cropped));
  help.hidden = button.hidden;
  help.textContent = button.hidden ? "" : cropped
    ? "Approximate center crop shown. Check that important details remain visible."
    : "Portrait clips are cropped at the top and bottom during reconstruction. Preview the approximate crop before uploading.";
}

function releaseCapturePreview() {
  const preview = byId("capturePreview");
  preview.onerror = null;
  preview.pause();
  preview.removeAttribute("src");
  preview.load();
  if (state.capturePreviewUrl) URL.revokeObjectURL(state.capturePreviewUrl);
  state.capturePreviewUrl = null;
  preview.hidden = false;
  byId("capturePreviewPanel").hidden = true;
  byId("capturePreviewMeta").textContent = "";
  byId("capturePreviewStatus").textContent = "";
  byId("capturePreviewStatus").hidden = true;
  byId("captureCropButton").hidden = true;
  renderCaptureCrop();
}

function showCapturePreview(file, duration, width, height) {
  releaseCapturePreview();
  try {
    const preview = byId("capturePreview"), url = URL.createObjectURL(file);
    state.capturePreviewUrl = url;
    preview.onerror = () => {
      if (state.capturePreviewUrl !== url) return;
      preview.hidden = true;
      byId("capturePreviewStatus").textContent = "Preview unavailable in this browser. Create scene will check the video after upload.";
      byId("capturePreviewStatus").hidden = false;
      byId("captureCropButton").hidden = true;
      renderCaptureCrop();
    };
    preview.src = url;
    byId("capturePreviewMeta").textContent = `${file.name} · ${formatBytes(file.size)}${duration ? ` · ${duration.toFixed(1)} seconds` : ""}`;
    byId("capturePreviewPanel").hidden = false;
    byId("captureCropButton").hidden = !(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > width);
    renderCaptureCrop();
  } catch (_) { /* server validation remains available when local playback is unsupported */ }
}

function captureFilenameExtension(file) {
  // Match the server's full, unclipped filename when checking its extension.
  const name = (file.name.split("/").filter(Boolean).pop() || "")
    .replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, "")
    .replace(/[^A-Za-z0-9._ -]/gu, "_").replace(/^[. ]+|[. ]+$/g, "") || "upload.mp4";
  return name.match(/\.[^.]+$/)?.[0].toLowerCase();
}

function validateSelectedCapture() {
  cancelCaptureCheck();
  releaseCapturePreview();
  const file = byId("video").files[0];
  byId("selectedFilename").textContent = file ? file.name : "Choose a video";
  byId("video").removeAttribute("aria-invalid");
  byId("captureMessage").textContent = "";
  if (state.pendingResearch && state.pendingResearch.file !== file) clearPendingSubmission("pendingResearch");
  if (state.pendingUpload && state.pendingUpload.file !== file) clearPendingSubmission("pendingUpload");
  byId("researchMessage").textContent = state.pendingResearch ? unconfirmedResearchMessage
    : state.pendingUpload ? (state.pendingUpload.asset ? uploadRecoveryMessage(state.pendingUpload.asset) : unconfirmedUploadMessage) : "";
  if (!file) { renderReconstructionStatus(); return; }
  const check = { file, status: "checking", cancel: null };
  state.captureCheck = check;
  const epoch = state.epoch;
  const current = () => epoch === state.epoch && state.captureCheck === check;
  const display = (status, message) => {
    if (!current()) return;
    check.status = status;
    byId("captureMessage").textContent = message;
    byId("captureMessage").classList.toggle("invalid", status === "invalid");
    if (status === "invalid") byId("video").setAttribute("aria-invalid", "true");
    renderReconstructionStatus();
  };
  if (state.config && file.size > state.config.maxUploadBytes) {
    display("invalid", `Choose a video no larger than ${formatBytes(state.config.maxUploadBytes)}.`);
    return;
  }
  const acceptedTypes = state.config?.acceptedVideoTypes;
  const declaredType = (file.type || "").toLowerCase().split(";", 1)[0];
  if (declaredType && acceptedTypes && Object.keys(acceptedTypes).length && !Object.hasOwn(acceptedTypes, declaredType)) {
    const formats = [...new Set(Object.values(acceptedTypes).flat())].join(", ");
    display("invalid", `This file type is not supported. Choose a video in one of these formats: ${formats}.`);
    return;
  }
  if (acceptedTypes && Object.keys(acceptedTypes).length) {
    const extensions = declaredType ? acceptedTypes[declaredType] : [...new Set(Object.values(acceptedTypes).flat())];
    if (!extensions.includes(captureFilenameExtension(file))) {
      display("invalid", `This video filename is not supported. Choose a video ending in ${extensions.join(", ")}.`);
      return;
    }
  }
  display("checking", "Checking clip length…");
  const video = document.createElement("video");
  let url = null, timer = null, finished = false;
  const finish = (duration, cancelled = false) => {
    if (finished) return;
    finished = true;
    const width = video.videoWidth, height = video.videoHeight;
    window.clearTimeout(timer);
    video.onloadedmetadata = null;
    video.onerror = null;
    video.removeAttribute("src");
    video.load();
    if (url) URL.revokeObjectURL(url);
    if (cancelled || !current()) return;
    const dimensionLimit = state.config?.maxVideoDimension;
    if (Number.isFinite(dimensionLimit) && dimensionLimit > 0
        && Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
        && Math.max(width, height) > dimensionLimit) {
      display("invalid", `Choose a video up to ${dimensionLimit}px on its longest side. This clip is ${width} × ${height}px.`);
      return;
    }
    if (Number.isFinite(duration) && duration > 0) {
      if (state.config && duration > state.config.maxVideoSeconds) {
        display("invalid", `Choose a clip up to ${state.config.maxVideoSeconds} seconds. This clip is ${Math.ceil(duration)} seconds.`);
      } else {
        check.duration = duration;
        display("valid", `${formatBytes(file.size)} · ${duration.toFixed(1)} seconds · ready to upload`);
        showCapturePreview(file, duration, width, height);
      }
    } else {
      display("fallback", `${formatBytes(file.size)} · clip length will be checked after upload`);
      showCapturePreview(file, null, width, height);
    }
  };
  check.cancel = () => finish(null, true);
  video.preload = "metadata";
  video.onloadedmetadata = () => finish(video.duration);
  video.onerror = () => finish(null);
  timer = window.setTimeout(() => finish(null), 10000);
  try {
    url = URL.createObjectURL(file);
    video.src = url;
  } catch (_) { finish(null); }
}

async function initialize() {
  const epoch = state.epoch;
  try {
    await refreshAccount();
  } catch (error) {
    // A confirmed sign-out or newer session has already chosen the right view.
    if (epoch !== state.epoch || error?.name === "AbortError") return;
    // A transient startup read failure must not erase a saved receipt. A 401
    // already clears recovery through api() before reaching this catch.
    showLogin({ preserveRecovery: true });
    byId("startupNotice").hidden = false;
    return;
  }
  restorePendingSubmissions();
  const linkedScene = sceneIdFromLocation(), restoreHome = location.hash === "#scenes";
  clearDetail();
  state.selectedId = linkedScene;
  try {
    await Promise.all([loadJobs({ selectNewest: !linkedScene && !restoreHome }), loadInventory()]);
    if (!linkedScene && !restoreHome && state.accountType === "google" && !state.jobs.length) openCreateScene({ refresh: false });
  } catch (error) { report(error); }
  if (state.pendingResearch || state.pendingUpload) openCreateScene({ refresh: false });
}

byId("reloadWorkspaceButton").addEventListener("click", () => window.location.reload());

byId("loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "Signing in…";
  byId("token").removeAttribute("aria-invalid");
  byId("loginMessage").textContent = "Signing in…";
  let signedInEpoch = null;
  try {
    const result = await api("/api/session", { method: "POST", json: { token: byId("token").value.trim() } });
    byId("token").value = "";
    showApp(result.user, result.csrfToken);
    signedInEpoch = state.epoch;
    byId("loginMessage").textContent = "";
    broadcastSession("session-changed");
    await Promise.all([refreshAccount(), loadJobs({ selectNewest: true }), loadInventory()]);
    byId("workspaceMain").focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: "instant" });
  } catch (error) {
    if (error?.name === "AbortError") return;
    if (signedInEpoch !== null) {
      if (signedInEpoch === state.epoch && !byId("appView").hidden) {
        toast("Signed in, but the workspace couldn't finish loading. Reload this page to try again.");
        byId("workspaceMain").focus({ preventScroll: true });
        window.scrollTo({ top: 0, behavior: "instant" });
      }
    } else {
      byId("loginMessage").textContent = error.message;
      byId("token").setAttribute("aria-invalid", "true");
    }
  } finally {
    button.disabled = false;
    button.textContent = "Continue";
  }
});

byId("logoutButton").addEventListener("click", async () => {
  const button = byId("logoutButton");
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "Signing out…";
  try {
    await api("/api/session", { method: "DELETE" });
    broadcastSession("signed-out");
    history.replaceState(null, "", location.pathname);
    showLogin();
  } catch (error) {
    if (error?.name !== "AbortError" && !byId("appView").hidden) toast(`Sign out failed: ${error.message}`);
  } finally {
    button.disabled = false;
    button.textContent = "Sign out";
  }
});

byId("sampleButton").addEventListener("click", async () => {
  const button = byId("sampleButton"), epoch = state.epoch;
  if (state.uploading || button.disabled) return;
  let queued = false, refreshed = false;
  state.uploading = true;
  renderReconstructionStatus();
  button.textContent = "Creating scene…";
  try {
    const job = await api("/api/jobs/sample", { method: "POST", idempotent: true });
    queued = true;
    clearDetail();
    state.selectedId = job.id;
    updateSceneLocation(job.id);
    await loadJobs();
    refreshed = true;
  } catch (error) {
    if (epoch === state.epoch && !queued && error?.name !== "AbortError") toast(error.message);
  } finally {
    if (epoch === state.epoch) {
      // An accepted sample stays queued even when the following library read fails.
      if (queued) {
        byId("createDialog").close();
        byId(refreshed ? "detailTitle" : "refreshButton").focus({ preventScroll: true });
        toast(refreshed ? "Synthetic scene queued."
          : "Synthetic scene was queued, but the workspace couldn't refresh. Use Refresh scenes to check its progress.");
      }
      state.uploading = false;
      button.textContent = "Create synthetic scene";
      renderReconstructionStatus();
    }
  }
});

byId("researchForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.uploading || byId("researchButton").disabled) return;
  const file = byId("video").files[0];
  const selection = state.captureCheck, epoch = state.epoch;
  const pending = state.pendingResearch?.file === file ? state.pendingResearch : null;
  const savedUpload = state.pendingUpload?.file === file ? state.pendingUpload : null;
  const checkingUpload = savedUpload && !savedUpload.asset;
  if (!pending && !savedUpload && (!file || selection?.file !== file)) return;
  const assertCurrent = () => {
    if (epoch !== state.epoch || state.captureCheck !== selection
        || (pending && !queued && state.pendingResearch !== pending)
        || (savedUpload && phase !== "queueRequest" && state.pendingUpload !== savedUpload)) throw new DOMException("Capture changed", "AbortError");
  };
  const params = { extractFps: Number(byId("sampleFps").value), maxFrames: Number(byId("frameLimit").value) };
  const started = performance.now();
  const timings = { preflightSeconds: null, uploadRequestSeconds: null, queueRequestSeconds: null };
  let phase = "preflight", recorded = false;
  if (!pending && !checkingUpload) state.submissionTiming = null;
  const measure = async (stage, operation) => {
    phase = stage;
    const stageStarted = performance.now();
    try { return await operation(); }
    finally { timings[`${stage}Seconds`] = (performance.now() - stageStarted) / 1000; }
  };
  const recordTiming = (outcome) => {
    if (pending || checkingUpload || recorded || epoch !== state.epoch) return;
    recorded = true;
    state.submissionTiming = Object.freeze({ ...timings,
      totalSeconds: (performance.now() - started) / 1000, outcome, endedAtStage: phase });
    byId("researchForm").dispatchEvent(new CustomEvent("wayline-submission-timing", { detail: state.submissionTiming }));
  };
  let asset = null, queued = false, refreshed = false, existingScene = false, uncertainQueue = Boolean(pending);
  state.uploading = true;
  renderReconstructionStatus();
  byId("researchMessage").textContent = pending ? "Checking whether your scene was queued…" : "Checking your account before upload…";
  try {
    if (checkingUpload) {
      byId("researchMessage").textContent = "Checking whether your video was uploaded…";
      try {
        const recovered = await api("/api/submissions/upload", { headers: savedUpload.headers, timeoutMs: 10000 });
        assertCurrent();
        savedUpload.asset = recovered;
        byId("researchMessage").textContent = uploadRecoveryMessage(recovered);
      } catch (_) {
        assertCurrent();
        throw new Error(unconfirmedUploadMessage);
      }
      // Checking status is read-only. Scene creation requires another explicit click.
      return;
    }
    if (!pending) {
      await measure("preflight", () => refreshAccount({ fresh: true }));
      assertCurrent();
      if (state.accountType === "google" && state.reconstructionAllowance?.state !== "available") {
        byId("researchMessage").textContent = state.reconstructionAllowance?.message || "Your video allowance could not be checked. Refresh to try again.";
        recordTiming("blocked");
        return;
      }
      if (state.accountType === "trial" || !state.engine?.available) {
        byId("researchMessage").textContent = "";
        recordTiming("blocked");
        return;
      }
      if (savedUpload?.asset) {
        // Another tab may have submitted this upload since the last status check.
        savedUpload.asset = null;
        try {
          const recovered = await api("/api/submissions/upload", { headers: savedUpload.headers, timeoutMs: 10000 });
          assertCurrent();
          savedUpload.asset = recovered;
          asset = recovered;
        } catch (_) {
          assertCurrent();
          throw new Error(unconfirmedUploadMessage);
        }
      } else {
        byId("researchMessage").textContent = "Uploading video…";
        const body = new FormData();
        let content = file;
        if (file.type === "") {
          const extension = captureFilenameExtension(file);
          const mediaType = Object.entries(state.config?.acceptedVideoTypes || {})
            .find(([, extensions]) => extensions.includes(extension))?.[0];
          if (mediaType) content = file.slice(0, file.size, mediaType);
        }
        body.append("file", content, file.name);
        const uploadHeaders = { "Idempotency-Key": crypto.randomUUID() };
        asset = await measure("uploadRequest", async () => {
          rememberPendingSubmission("pendingUpload", file, uploadHeaders);
          try {
            return await api("/api/assets", { method: "POST", body, headers: uploadHeaders, idempotent: true, timeoutMs: 15 * 60 * 1000 });
          } catch (error) {
            assertCurrent();
            if (error?.name === "AbortError" || (error.status && !error.outcomeUnknown && ![500, 502, 504].includes(error.status))) {
              clearPendingSubmission("pendingUpload");
              throw error;
            }
            byId("researchMessage").textContent = "Checking whether your video was uploaded…";
            try {
              // Resolve the saved upload without sending the video again.
              return await api("/api/submissions/upload", { headers: uploadHeaders, timeoutMs: 10000 });
            } catch (_) {
              assertCurrent();
              throw new Error(unconfirmedUploadMessage);
            }
          }
        });
      }
      assertCurrent();
      if (asset.linkedJobCount > 0) {
        state.pendingUpload.asset = asset;
        asset = null; // A retained scene owns this upload; never queue or delete it.
        byId("researchMessage").textContent = linkedUploadMessage;
        recordTiming("blocked");
        return;
      }
      byId("researchMessage").textContent = "Video uploaded. Queuing reconstruction…";
    }
    // Upload and scene receipts are route-scoped. Sharing their identity also
    // makes tabs recovering the same upload share one atomic scene operation.
    const queueHeaders = pending?.headers || state.pendingUpload.headers;
    const job = await measure("queueRequest", async () => {
      if (!pending) {
        // Save before sending so a reload during the request can still check it.
        rememberPendingSubmission("pendingResearch", file, queueHeaders);
        clearPendingSubmission("pendingUpload");
        try {
          return await api("/api/jobs/research", {
            method: "POST", idempotent: true, headers: queueHeaders,
            json: { assetId: asset.id, ...params, rotate: false, maskSky: false, memoryGuard: true, mode: "streaming" },
          });
        } catch (error) {
          assertCurrent();
          existingScene = error.status === 409 && error.code === "idempotency_conflict";
          if (error?.name === "AbortError" || (error.status && !error.outcomeUnknown && !existingScene && ![500, 502, 504].includes(error.status))) throw error;
          uncertainQueue = true;
        }
      }
      byId("researchMessage").textContent = "Checking whether your scene was queued…";
      try {
        // Read the original receipt; never create a new operation to check acceptance.
        return await api("/api/submissions/research", { headers: queueHeaders, timeoutMs: 10000 });
      } catch (_) {
        assertCurrent();
        throw new Error(unconfirmedResearchMessage);
      }
    });
    assertCurrent();
    clearDetail();
    state.selectedId = job.id;
    updateSceneLocation(job.id);
    asset = null;
    queued = true;
    clearPendingSubmission("pendingResearch");
    recordTiming("queued");
    await Promise.all([refreshAccount({ fresh: true }), loadJobs(), loadAssets()]);
    assertCurrent();
    refreshed = true;
  } catch (error) {
    recordTiming(error?.name === "AbortError" ? "cancelled" : "failed");
    if (epoch !== state.epoch || error?.name === "AbortError") return;
    if (queued) return;
    if (asset && !uncertainQueue) {
      clearPendingSubmission("pendingResearch");
      try { await api(`/api/assets/${encodeURIComponent(asset.id)}`, { method: "DELETE", idempotent: true }); }
      catch (_) { /* a submitted job owns the asset or the server will reclaim it */ }
    }
    if (epoch === state.epoch) {
      toast(error.message);
      byId("researchMessage").textContent = error.message;
      await revalidateSession({ fresh: true });
    }
  } finally {
    if (epoch === state.epoch) {
      // Acknowledgement is final even when a later account or inventory read
      // fails. Never leave this accepted video ready for another submission.
      if (queued) {
        byId("video").value = "";
        validateSelectedCapture();
        byId("createDialog").close();
        byId(refreshed ? "detailTitle" : "refreshButton").focus({ preventScroll: true });
        if (existingScene) toast("Opened the existing scene for this video; your new settings were not applied."
          + (refreshed ? "" : " Use Refresh scenes to check its progress."));
        else if (!refreshed) toast("Your scene was queued, but the workspace couldn't refresh. Use Refresh scenes to check its progress.");
      }
      state.uploading = false;
      renderReconstructionStatus();
    }
  }
});

byId("refreshButton").addEventListener("click", () => Promise.all([loadJobs(), revalidateSession({ fresh: true })]).catch(report));
["loadMoreJobs", "loadMoreManagedJobs"].forEach((id) =>
  byId(id).addEventListener("click", () => loadJobs({ append: true }).catch(report)));
byId("loadMoreAssets").addEventListener("click", () => loadAssets({ append: true }).catch(report));
byId("loadMoreShares").addEventListener("click", () => loadShares({ append: true }).catch(report));
byId("refreshInventoryButton").addEventListener("click", () => loadInventory().catch(report));
function renderCancellationState() {
  const pending = state.pendingCancellations.has(state.selectedId);
  byId("cancelButton").disabled = pending;
  byId("cancelButton").textContent = pending ? "Cancelling…" : "Cancel";
}
byId("cancelButton").addEventListener("click", async () => {
  if (!state.selectedId || state.pendingCancellations.has(state.selectedId)) return;
  const epoch = state.epoch, jobId = state.selectedId;
  const name = state.jobs.find((job) => job.id === jobId)?.displayName;
  state.pendingCancellations.add(jobId);
  renderCancellationState();
  try {
    const result = await api(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST", idempotent: true });
    if (epoch !== state.epoch) return;
    let refreshed = true;
    try { await loadJobs(); }
    catch (error) {
      if (epoch !== state.epoch || error?.name === "AbortError") return;
      refreshed = false;
    }
    const target = name ? ` for “${name}”` : "";
    const message = result.state === "cancelled" ? `Scene creation cancelled${target}.`
      : `Cancellation requested${target}. Processing may still be stopping.`;
    if (epoch === state.epoch) toast(message
      + (refreshed ? "" : " The workspace couldn't refresh. Use Refresh scenes to check its status."));
  } catch (error) {
    if (epoch === state.epoch && error?.name !== "AbortError") toast(error.message);
  } finally {
    if (epoch === state.epoch) {
      state.pendingCancellations.delete(jobId);
      renderCancellationState();
    }
  }
});
function hasPendingCleanup() {
  return state.pendingJobDeletions.size > 0 || state.pendingAssetDeletions.size > 0 || state.pendingShareRevocations.size > 0;
}
function renderDeleteButton() {
  const pending = state.pendingJobDeletions.has(state.selectedId);
  const accepted = state.acceptedJobDeletions.has(state.selectedId);
  byId("deleteButton").disabled = state.bulkDeleting || pending || accepted;
  byId("deleteButton").textContent = accepted ? "Deletion accepted" : pending ? "Deleting…" : "Delete";
}
function renderCleanupActions() {
  renderDeleteButton();
  renderManagedJobs();
  renderAssets();
  renderShares();
  updateSelectionSummary();
}
async function deleteJob(jobId) {
  const epoch = state.epoch;
  if (!jobId || state.bulkDeleting || state.pendingJobDeletions.has(jobId) || state.acceptedJobDeletions.has(jobId)) return;
  if (!await confirmAction("Delete this scene?", "Its source video, artifacts, and share links will also be removed. This cannot be undone.", "Delete scene")) return;
  if (epoch !== state.epoch || state.bulkDeleting || state.pendingJobDeletions.has(jobId) || state.acceptedJobDeletions.has(jobId)) return;
  state.pendingJobDeletions.add(jobId);
  renderCleanupActions();
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}`, { method: "DELETE", idempotent: true });
    if (epoch !== state.epoch) return;
    state.acceptedJobDeletions.add(jobId);
    state.jobs = state.jobs.filter((job) => job.id !== jobId);
    state.selectedJobs.delete(jobId);
    const deletedSelection = state.selectedId === jobId;
    if (deletedSelection) { state.selectedId = null; updateSceneLocation(null, { replace: true }); clearDetail(); }
    renderJobs();
    updateSelectionSummary();
    const refresh = await Promise.allSettled([
      loadJobs({ selectNewest: deletedSelection, preserveLoaded: true }), loadAssets(), loadShares(),
    ]);
    const message = "Deletion accepted. Stored objects are being removed.";
    if (epoch === state.epoch) toast(refresh.some((result) => result.status === "rejected")
      ? `${message} Some lists couldn't refresh. Reload the page to update them.` : message);
  } catch (error) {
    if (epoch === state.epoch && error?.name !== "AbortError") toast(error.message);
  } finally {
    if (epoch === state.epoch) {
      state.pendingJobDeletions.delete(jobId);
      renderCleanupActions();
    }
  }
}
byId("deleteButton").addEventListener("click", () => deleteJob(state.selectedId));

byId("shareButton").addEventListener("click", async () => {
  const button = byId("shareButton"), artifactId = button.dataset.artifactId;
  if (!artifactId || button.disabled) return;
  const sceneName = byId("detailTitle").textContent;
  button.disabled = true;
  try {
    const result = await api(`/api/artifacts/${encodeURIComponent(artifactId)}/shares`, {
      method: "POST", json: { ttlSeconds: 86400 },
      idempotent: true,
    });
    if (byId("toast").parentNode === byId("shareDialog")) clearToast();
    byId("shareUrl").value = new URL(result.url, window.location.origin).href;
    const sceneNotice = byId("shareSceneName");
    if (sceneNotice) sceneNotice.textContent = sceneName;
    const expiryNotice = byId("shareExpiryNotice");
    if (expiryNotice) expiryNotice.textContent = Number.isFinite(result.expiresAt)
      ? `Link expires ${formatDate(result.expiresAt)}.` : "This link lasts up to 24 hours.";
    openDialog(byId("shareDialog"));
    await loadShares();
  } catch (error) { if (error?.name !== "AbortError") toast(error.message); }
  finally { button.disabled = false; }
});
byId("copyShare").addEventListener("click", async () => {
  const url = byId("shareUrl").value, epoch = state.epoch;
  const isCurrent = () => epoch === state.epoch && byId("shareDialog").open && byId("shareUrl").value === url;
  try {
    await navigator.clipboard.writeText(url);
    if (isCurrent()) toast("Share URL copied.");
  } catch (_) {
    if (!isCurrent()) return;
    byId("shareUrl").focus();
    byId("shareUrl").select();
    toast("Clipboard unavailable. Copy the selected link manually.");
  }
});
byId("bulkDeleteButton").addEventListener("click", async () => {
  if (state.bulkDeleting || hasPendingCleanup()) return;
  const epoch = state.epoch;
  const selection = {
    jobIds: [...state.selectedJobs],
    assetIds: [...state.selectedAssets],
    shareIds: [...state.selectedShares],
  };
  const total = Object.values(selection).reduce((sum, ids) => sum + ids.length, 0);
  if (!total || !await confirmAction("Remove selected items?", `${total} selected item${total === 1 ? "" : "s"} will be permanently removed, including linked files and shares.`, "Remove selected")) return;
  if (epoch !== state.epoch || state.bulkDeleting || hasPendingCleanup()) return;
  state.bulkDeleting = true;
  renderCleanupActions();
  try {
    const result = await api("/api/bulk-delete", {
      method: "POST",
      idempotent: true,
      json: selection,
    });
    if (epoch !== state.epoch) return;
    Object.values(result.accepted).flat().forEach((id) => {
      state.selectedJobs.delete(id);
      state.selectedAssets.delete(id);
      state.selectedShares.delete(id);
    });
    result.accepted.shares.forEach((id) => state.revokedShares.add(id));
    result.accepted.assets.forEach((id) => state.acceptedAssetDeletions.add(id));
    result.accepted.jobs.forEach((id) => state.acceptedJobDeletions.add(id));
    renderCleanupActions();
    const refresh = await Promise.allSettled([loadJobs({ selectNewest: true }), loadAssets(), loadShares()]);
    const failures = Object.keys(result.errors).length;
    const message = failures ? `Cleanup accepted with ${failures} record error${failures === 1 ? "" : "s"}.` : "Cleanup accepted.";
    if (epoch === state.epoch) toast(refresh.some((result) => result.status === "rejected")
      ? `${message} Some lists couldn't refresh. Reload the page to update them.` : message);
  } catch (error) {
    if (epoch === state.epoch && error?.name !== "AbortError") toast(error.message);
  } finally {
    if (epoch === state.epoch) { state.bulkDeleting = false; renderCleanupActions(); }
  }
});

function stopPlayback() { timeline.stop(); }
byId("cancelPreviewButton").addEventListener("click", () => state.viewerAttempt?.cancel?.());
byId("retryPreviewButton").addEventListener("click", async () => {
  const button = byId("retryPreviewButton");
  if (button.disabled || button.hidden || !state.selectedId) return;
  const selected = state.selectedId, epoch = state.epoch;
  button.disabled = true;
  try { await renderJobDetail({ retryPreview: true }); }
  catch (error) { report(error); }
  finally {
    if (state.selectedId === selected && state.epoch === epoch) button.disabled = Boolean(state.viewerAttempt?.loading);
  }
});

function renderTimeline() { timeline.attach(state.viewer); }
function wholeSpace() { timeline.wholeSpace(); }
byId("resetView").addEventListener("click", wholeSpace);
byId("zoomIn").addEventListener("click", () => { stopPlayback(); state.viewer?.zoom(0.8); });
byId("zoomOut").addEventListener("click", () => { stopPlayback(); state.viewer?.zoom(1.25); });
let viewerFullscreen = false;
document.addEventListener("fullscreenchange", () => {
  const active = document.fullscreenElement === byId("viewerSection");
  const button = byId("fullScreen");
  const label = active ? "Exit full screen" : "Full screen";
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  byId("fullScreenIcon").setAttribute("src", active ? "/static/icons/x.svg" : "/static/icons/arrows-out.svg");
  if (viewerFullscreen && !active && !byId("viewerSection").hidden) button.focus({ preventScroll: true });
  viewerFullscreen = active;
});
byId("fullScreen").addEventListener("click", async () => {
  const section = byId("viewerSection"), epoch = state.epoch;
  try {
    if (document.fullscreenElement === section) await document.exitFullscreen();
    else if (section.requestFullscreen) {
      await section.requestFullscreen();
      if ((epoch !== state.epoch || section.hidden) && document.fullscreenElement === section) await document.exitFullscreen();
    } else toast("Full screen is unavailable in this browser. Rotate your phone for a wider view.");
  } catch (_) { toast("Full screen is unavailable in this browser."); }
});
byId("video").addEventListener("change", validateSelectedCapture);
byId("sampleFps").addEventListener("input", renderCaptureSampling);
byId("frameLimit").addEventListener("input", renderCaptureSampling);
byId("trialButton").addEventListener("click", async () => {
  const button = byId("trialButton"); button.disabled = true;
  byId("trialMessage").textContent = "Opening your private playground…";
  try {
    const result = await api("/api/trial", { method: "POST" });
    showApp(result.user, result.csrfToken); broadcastSession("session-changed");
    await Promise.all([refreshAccount(), loadJobs(), loadInventory()]);
    byId("sampleButton").click();
    byId("workspaceMain").focus({ preventScroll: true });
  } catch (error) { byId("trialMessage").textContent = error.message; }
  finally { button.disabled = false; }
});
async function loadPublicConfig() {
  const retries = [byId("retryConfigButton"), byId("retryCaptureConfigButton")];
  if (retries.some(button => button.disabled)) return;
  const focusedRetry = retries.find(button => document.activeElement === button);
  for (const button of retries) button.disabled = true;
  byId("onboardingStatus").textContent = "Loading sign-in options…";
  byId("captureLimits").textContent = "Loading capture limits…";
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 10000);
  const messages = { cancelled: "Google sign-in was cancelled. You can try again.",
    capacity: "New video accounts are currently full. Existing accounts can still sign in.",
    failed: "Google sign-in did not finish. Please try again.",
    expired: "Your sign-in expired. Please start again." };
  const signin = new URLSearchParams(location.search).get("signin");
  if (Object.hasOwn(messages, signin)) {
    byId("signinNotice").textContent = messages[signin];
    byId("signinNotice").hidden = false;
    history.replaceState(null, "", `${location.pathname}#signin`);
  }
  try {
    const response = await fetch("/api/config", { signal: controller.signal });
    if (!response.ok) throw new Error("Configuration request failed.");
    state.config = await response.json();
    renderAccountActions();
    const dimensionLimit = state.config.maxVideoDimension;
    byId("captureLimits").textContent = `Up to ${state.config.maxVideoSeconds} seconds · ${formatBytes(state.config.maxUploadBytes)} maximum`
      + (Number.isFinite(dimensionLimit) && dimensionLimit > 0 ? ` · ${dimensionLimit}px longest side` : "");
    if (byId("video").files[0] && !state.uploading) validateSelectedCapture();
    renderSignInOptions();
    const restoreFocus = focusedRetry && (document.activeElement === focusedRetry || document.activeElement === document.body);
    for (const button of retries) button.hidden = true;
    if (restoreFocus) {
      if (focusedRetry === byId("retryCaptureConfigButton")) {
        if (byId("createDialog").open) byId(byId("video").disabled ? "captureLimits" : "video").focus();
      } else byId(byId("googleLogin").hidden ? "onboardingStatus" : "googleLogin").focus();
    }
  } catch (_) {
    byId("onboardingStatus").textContent = controller.signal.aborted
      ? "Sign-in options took too long to load. Try again."
      : "Sign-in options could not be loaded. Try again.";
    byId("captureLimits").textContent = controller.signal.aborted
      ? "Capture limits took too long to load. Try again."
      : "Capture limits could not be loaded. Try again.";
    for (const button of retries) button.hidden = false;
  } finally {
    window.clearTimeout(timeout);
    for (const button of retries) button.disabled = false;
  }
}
byId("retryConfigButton").addEventListener("click", loadPublicConfig);
byId("retryCaptureConfigButton").addEventListener("click", loadPublicConfig);

function confirmAction(title, message, label) {
  const dialog = byId("confirmDialog");
  if (dialog.open) return Promise.resolve(false);
  const epoch = state.epoch;
  byId("confirmTitle").textContent = title;
  byId("confirmMessage").textContent = message;
  byId("confirmAccept").textContent = label;
  dialog.returnValue = "";
  openDialog(dialog);
  byId("confirmCancel").focus();
  return new Promise((resolve) => dialog.addEventListener("close", () => {
    resolve(dialog.returnValue === "confirm" && epoch === state.epoch);
  }, { once: true }));
}

byId("confirmAccept").addEventListener("click", () => byId("confirmDialog").close("confirm"));
byId("confirmCancel").addEventListener("click", () => byId("confirmDialog").close("cancel"));
byId("createDialog").addEventListener("cancel", (event) => {
  if (state.uploading) { event.preventDefault(); toast("Your scene is being submitted. Wait for it to finish before closing."); }
});
byId("createDialog").addEventListener("close", () => byId("capturePreview").pause());
byId("captureCropButton").addEventListener("click", () => {
  if (!byId("captureCropButton").hidden) renderCaptureCrop(byId("captureCropButton").getAttribute("aria-pressed") !== "true");
});
["createDialog", "managementDialog", "shareDialog", "confirmDialog"].forEach((id) => {
  const dialog = byId(id);
  dialog.addEventListener("close", () => {
    if (!dialog.open) dialogOrder.delete(dialog);
    renderRequestStatus();
  });
});
document.addEventListener("click", (event) => {
  const target = event.target.closest("[data-account-entry], [data-public-home], [data-workspace-home], [data-create-scene], [data-manage-workspace], [data-dialog-close]");
  if (!target) return;
  event.preventDefault();
  if (target.hasAttribute("data-account-entry")) openAccount(target.dataset.accountEntry);
  else if (target.hasAttribute("data-public-home")) {
    history.pushState(null, "", location.pathname);
    renderPublicRoute({ focus: true });
  } else if (target.hasAttribute("data-workspace-home")) {
    selectJob(null).catch(report);
  } else if (target.hasAttribute("data-create-scene")) openCreateScene();
  else if (target.hasAttribute("data-manage-workspace")) {
    openDialog(byId("managementDialog"));
    Promise.all([loadInventory(), loadJobs({ preserveLoaded: true })]).catch(report);
  } else if (target.dataset.dialogClose === "createDialog" && state.uploading) {
    toast("Your scene is being submitted. Wait for it to finish before closing.");
  } else byId(target.dataset.dialogClose).close();
});
byId("skipLink").addEventListener("click", (event) => {
  event.preventDefault();
  const target = byId(!byId("appView").hidden ? "workspaceMain"
    : !byId("accountView").hidden ? "accountTitle" : "loginTitle");
  target.focus();
});
function restoreLocation({ focus = false } = {}) {
  if (byId("appView").hidden) { renderPublicRoute({ focus }); return; }
  const jobId = sceneIdFromLocation();
  // Browsers may emit both events for one history move. Fetch the scene once.
  if (jobId !== state.selectedId) return selectJob(jobId, { fromLocation: true }).catch(report);
}
window.addEventListener("popstate", () => restoreLocation({ focus: true }));
window.addEventListener("hashchange", () => restoreLocation());
window.addEventListener("pagehide", () => { releaseCapturePreview(); cancelCaptureCheck(); });
window.addEventListener("pageshow", (event) => {
  if (event.persisted && byId("video").files[0] && !state.uploading) validateSelectedCapture();
});
byId("startupLoading")?.setAttribute("hidden", "");
loadPublicConfig();
initialize();
