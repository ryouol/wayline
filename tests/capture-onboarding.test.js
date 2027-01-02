"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { File } = require("node:buffer");
const source = fs.readFileSync(require.resolve("../lingbot_map/workspace/static/app.js"), "utf8");
const markup = fs.readFileSync(require.resolve("../lingbot_map/workspace/static/index.html"), "utf8");
const documentOrder = new Map([...markup.matchAll(/\bid="([^"]+)"/g)].map((match, index) => [match[1], index]));
const user = { tenantName: "Private space", displayName: "Visitor", accountType: "google" };
const allowance = (state, remaining = state === "used" ? 0 : 2) => ({ state, remaining, limit: 2, message: `Allowance: ${state}` });
const account = (state) => ({ user, csrfToken: "csrf", reconstructionAllowance: allowance(state) });
const capacityMessage = "Reconstruction is temporarily paused because preview capacity is full. Please try again later.";
const engines = (available = true) => ({ engines: [{ id: "lingbot-research-v1", available,
  unavailableReasons: available ? [] : [capacityMessage] }] });
const config = { googleSignIn: true, newAccountsAvailable: true, trialEnabled: true,
  maxVideoSeconds: 30, maxVideoDimension: 4096, maxUploadBytes: 10 * 1024 * 1024 };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

function harness(search = "", storage = new Map()) {
  const nodes = new Map(), timers = new Map(), windowEvents = new Map(), documentEvents = new Map();
  const videos = [], createdUrls = [], revokedUrls = [], requests = [];
  const historyEntries = [], scrolls = [], submissionTimings = [];
  let clock = 0;
  let timerId = 0;
  function element() {
    const classes = new Set(), attributes = new Map(), events = new Map();
    const listeners = new Map();
    let value = "";
    return {
      hidden: false, disabled: false, textContent: "", files: [], dataset: {}, style: {}, children: [], events,
      dispatchEvent(event) { if (event.type === "wayline-submission-timing") submissionTimings.push(event.detail); },
      open: false, returnValue: "", pauseCount: 0, focusCount: 0,
      get value() { return value; },
      set value(next) { value = next; if (next === "") this.files = []; },
      get src() { return attributes.get("src") || ""; },
      set src(next) { attributes.set("src", next); },
      get href() { return attributes.get("href") || ""; },
      set href(next) { attributes.set("href", next); },
      classList: { toggle(name, on) { if (on) classes.add(name); else classes.delete(name); }, contains: (name) => classes.has(name) },
      setAttribute(name, next) {
        attributes.set(name, next);
        if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = next;
      },
      removeAttribute: (name) => attributes.delete(name),
      getAttribute: (name) => attributes.get(name),
      hasAttribute(name) { return attributes.has(name) || (name.startsWith("data-") &&
        Object.hasOwn(this.dataset, name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()))); },
      closest(selector) { return selector.split(",").some((part) => this.hasAttribute(part.trim().slice(1, -1))) ? this : null; },
      addEventListener(name, callback, options = {}) {
        if (!listeners.has(name)) {
          listeners.set(name, []);
          events.set(name, (event = {}) => {
            let result;
            for (const listener of [...listeners.get(name)]) {
              if (listener.once) listeners.get(name).splice(listeners.get(name).indexOf(listener), 1);
              result = listener.callback(event);
            }
            return result;
          });
        }
        listeners.get(name).push({ callback, once: options.once });
      },
      append(...children) {
        for (const child of children) {
          if (child.parentNode) child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1);
          child.parentNode = this;
          this.children.push(child);
        }
      },
      prepend(child) {
        this.append(child);
        this.children.unshift(this.children.pop());
      },
      replaceChildren(...children) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...children);
      },
      querySelectorAll: () => [], focus() { this.focusCount++; }, load() {},
      pause() { this.pauseCount++; },
      showModal() { assert.equal(this.open, false, "do not reopen an open native dialog"); this.open = true; },
      close(returnValue) {
        if (!this.open) return;
        this.open = false;
        if (returnValue !== undefined) this.returnValue = returnValue;
        queueMicrotask(() => events.get("close")?.());
      },
    };
  }
  const node = (id) => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); };
  const setTimeout = (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; };
  const clearTimeout = (id) => timers.delete(id);
  class TestURL extends URL {
    static createObjectURL(file) { const url = `blob:test-${createdUrls.length}`; createdUrls.push({ file, url }); return url; }
    static revokeObjectURL(url) { revokedUrls.push(url); }
  }
  const location = new URL(`https://example.test/${search}`);
  location.reload = () => {};
  const history = Object.fromEntries(["pushState", "replaceState"].map((method) => [method,
    (_state, _unused, next) => {
      location.href = new URL(next, location).href;
      historyEntries.push({ method, url: location.href });
    }]));
  const context = vm.createContext({
    URL: TestURL, URLSearchParams, Headers, AbortController, DOMException, Date,
    performance: { now: () => clock },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
    crypto: { randomUUID: () => "request-id" }, location, history, setTimeout, clearTimeout,
    localStorage: { setItem() {}, removeItem() {} },
    sessionStorage: { getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) },
    FormData: class {
      constructor() { this.entries = []; }
      append(...args) { this.entries.push(args); }
    },
    window: { location, setTimeout, clearTimeout, addEventListener: (name, callback) => windowEvents.set(name, callback),
      scrollTo: (options) => scrolls.push(options),
      matchMedia: () => ({ matches: false }),
      SceneTimeline: class { attach() {} stop() {} wholeSpace() {} },
      WorkspaceSessionEvents: { dispatch() {} } },
    document: { visibilityState: "visible", getElementById: node, body: element(), addEventListener: (name, callback) => documentEvents.set(name, callback),
      querySelectorAll(selector) {
        assert.equal(selector, "dialog[open]");
        return [...nodes].filter(([id, target]) => id.endsWith("Dialog") && target.open)
          .sort(([left], [right]) => documentOrder.get(left) - documentOrder.get(right))
          .map(([, target]) => target);
      },
      querySelector: node, createElement(tag) { const created = element(); if (tag === "video") videos.push(created); return created; } },
    fetch: async (path, options = {}) => {
      requests.push({ path, method: options.method || "GET", options });
      const result = await (path === "/api/engines" ? context.engineResponse() : context.respond(path, options));
      if (result instanceof Response) return result;
      return { ok: true, status: 200, headers: new Headers(context.principalMarker ? { "X-Workspace-Principal": context.principalMarker } : {}), json: async () => result };
    },
    engineResponse: async () => engines(),
    respond: async (path) => {
      if (path === "/api/me") return account("available");
      if (path === "/api/config") return { ...config };
      throw new Error(`Unexpected request: ${path}`);
    },
  });
  vm.runInContext(`${source.slice(0, source.lastIndexOf("\nloadPublicConfig();"))}\nglobalThis.appState = state;`, context);
  // Keep real account, form, polling, and inventory behavior; scene rendering has its own suite.
  const renderRealJobDetail = context.renderJobDetail;
  context.renderJobDetail = async () => {};
  const state = context.appState;
  state.config = { ...config };
  state.engine = { available: true };
  context.showApp(user, "csrf", allowance("available"));
  node("signinNotice").hidden = true;
  node("sampleFps").value = "1";
  node("frameLimit").value = "12";
  function select(file = { name: "room.mp4", size: 1024 }) {
    node("video").files = [file];
    node("video").events.get("change")();
    return videos.at(-1);
  }
  const submit = () => node("researchForm").events.get("submit")({ preventDefault() {} });
  const click = (dataset) => {
    const target = element();
    Object.assign(target.dataset, dataset);
    return documentEvents.get("click")({ target, preventDefault() {} });
  };
  return { context, state, node, select, submit, click, videos, createdUrls, revokedUrls, timers,
    requests, windowEvents, documentEvents, historyEntries, scrolls, renderRealJobDetail, submissionTimings,
    replaceNode: (id) => { nodes.set(id, element()); },
    advance: (milliseconds) => { clock += milliseconds; } };
}

async function main() {
  for (const action of ["sign-out", "share"]) {
    for (const outcome of ["success", "rejected", "expired", "reset-success", "reset-transport", "new-success", "new-transport", "new-body", "cancelled", "timeout", ...(action === "share" ? ["reset-refresh", "new-refresh", "refresh-failure"] : [])]) {
      const h = harness(), response = deferred();
      const button = h.node(action === "share" ? "shareButton" : "logoutButton");
      h.node("shareButton").dataset.artifactId = "old-artifact";
      h.node("detailTitle").textContent = "Kitchen walkthrough";
      const refresh = outcome.endsWith("refresh") || outcome === "refresh-failure";
      h.context.respond = async (path) => {
        if (path.startsWith("/api/shares?")) return refresh ? response.promise : { shares: [], nextCursor: null };
        assert.equal(path, action === "share" ? "/api/artifacts/old-artifact/shares" : "/api/session");
        if (refresh) return { url: "/s#fixture-link" };
        if (outcome === "new-body") {
          const result = new Response("{}", { status: 200 });
          result.json = () => response.promise;
          return result;
        }
        return response.promise;
      };
      const pending = button.events.get("click")();
      await new Promise(setImmediate);
      assert.equal(button.disabled, true);
      await button.events.get("click")();
      assert.equal(h.requests.filter(r => r.method !== "GET").length, 1, "Repeated clicks cannot duplicate the mutation");
      const stale = outcome.startsWith("reset-") || outcome.startsWith("new-");
      if (stale) {
        h.context.showLogin();
        if (outcome.startsWith("new-")) h.context.showApp(user, "current-csrf", allowance("available"));
      }
      h.context.toast("Current session feedback");
      if (outcome === "timeout") [...h.timers.values()].find(t => t.delay === 60000).callback();
      if (outcome.endsWith("transport") || outcome === "new-body") response.reject(new TypeError("Old request failure"));
      else if (["cancelled", "timeout"].includes(outcome)) response.reject(new DOMException("Cancelled", "AbortError"));
      else if (["rejected", "refresh-failure", "expired"].includes(outcome)) response.resolve(new Response(JSON.stringify({ detail: "Current request denied" }), { status: outcome === "expired" ? 401 : 403 }));
      else response.resolve(refresh ? { shares: [], nextCursor: null } : { url: "/s#fixture-link" });
      await pending;
      assert.equal(button.disabled, false);
      assert.equal(h.state.foregroundRequests.size, 0);
      assert.equal(h.requests.filter(r => r.method !== "GET").length, 1);
      if (stale || outcome === "cancelled") {
        assert.equal(h.node("toast").textContent, "Current session feedback", `${action} ${outcome} cannot replace newer feedback`);
        assert.equal(h.node("shareDialog").open, false);
        if (stale) assert.equal(h.state.csrf, outcome.startsWith("new-") ? "current-csrf" : "");
      } else if (["rejected", "refresh-failure"].includes(outcome)) {
        assert.match(h.node("toast").textContent, /Current request denied/);
        assert.equal(h.node("appView").hidden, false);
      } else if (outcome === "timeout") assert.match(h.node("toast").textContent, /request timed out.*Refresh/);
      else if (outcome === "expired") {
        assert.equal(h.node("appView").hidden, true);
        assert.equal(h.node("toast").textContent, action === "share" ? "Your session ended. Sign in again." : "");
      } else if (action === "share") {
        assert.equal(h.node("shareDialog").open, true);
        assert.equal(h.node("shareUrl").value, "https://example.test/s#fixture-link");
        assert.equal(h.node("shareSceneName").textContent, "Kitchen walkthrough");
      } else assert.equal(h.node("appView").hidden, true);
    }
  }

  for (const responseState of ["cancelled", "cancelling"]) {
    for (const outcome of ["success", "refresh-failure", "detail-failure", "rejected", "switch-selection", "reset-mutation", "reset-refresh"]) {
      const h = harness(), mutation = deferred(), refresh = deferred();
      const name = "Kitchen <b>north</b>";
      const job = { id: "requested", displayName: name, state: responseState === "cancelled" ? "queued" : "running", provenance: {} };
      const other = { id: "other", displayName: "Bedroom", state: "running" };
      h.state.jobs = [job, other];
      h.state.selectedId = job.id;
      h.context.respond = async (path, options) => {
        if (options.method === "POST") {
          assert.equal(path, "/api/jobs/requested/cancel");
          return mutation.promise;
        }
        assert.ok(path.startsWith("/api/jobs?"));
        return refresh.promise;
      };
      if (outcome === "detail-failure") h.context.renderJobDetail = async () => { throw new Error("Details unavailable"); };
      const pending = h.node("cancelButton").events.get("click")();
      assert.equal(h.node("toast").textContent, "", "A pending mutation cannot claim cancellation");
      assert.equal(h.node("cancelButton").disabled, true);
      assert.equal(h.node("cancelButton").textContent, "Cancelling…");
      await h.renderRealJobDetail({ background: true, summary: job });
      assert.equal(h.node("cancelButton").disabled, true, "Metadata refresh preserves the pending state");
      await h.node("cancelButton").events.get("click")();
      assert.equal(h.requests.length, 1, "Repeated activation cannot submit a second pending cancellation");
      if (outcome === "rejected") {
        mutation.resolve(new Response(JSON.stringify({ detail: "Cancellation denied" }), { status: 409 }));
        await pending;
        assert.equal(h.node("cancelButton").disabled, false, "A rejected cancellation can be retried");
        assert.equal(h.node("cancelButton").textContent, "Cancel");
        assert.equal(h.node("toast").textContent, "Cancellation denied");
        assert.equal(h.requests.length, 1, "A rejection must not refresh or claim acceptance");
        assert.equal(h.state.selectedId, job.id);
        continue;
      }
      if (outcome === "switch-selection") {
        h.state.selectedId = other.id;
        job.displayName = "Renamed after submission";
      }
      if (outcome === "reset-mutation") {
        h.context.showLogin();
        h.context.showApp(user, "new-csrf", allowance("available"));
        h.context.toast("Current session feedback");
        h.state.selectedId = other.id;
        mutation.reject(new Error("Old cancellation failed"));
      } else {
        mutation.resolve({ state: responseState });
        await new Promise(setImmediate);
        assert.equal(h.node("toast").textContent, "", "Feedback awaits the refresh result");
        if (outcome !== "switch-selection") {
          await h.node("cancelButton").events.get("click")();
          assert.equal(h.node("cancelButton").disabled, true, "Pending refresh cannot submit another cancellation");
          assert.equal(h.requests.filter((r) => r.method === "POST").length, 1);
        }
        if (outcome === "reset-refresh") {
          h.context.showLogin();
          h.context.showApp(user, "new-csrf", allowance("available"));
          h.context.toast("Current session feedback");
          h.state.selectedId = other.id;
        }
        if (["refresh-failure", "reset-refresh"].includes(outcome)) refresh.reject(new Error("List unavailable"));
        else refresh.resolve({ jobs: [{ ...job, state: responseState === "cancelled" ? "cancelled" : "running" }, other], nextCursor: null });
      }
      await pending;
      assert.equal(h.node("cancelButton").disabled, false);
      assert.equal(h.node("cancelButton").textContent, "Cancel");
      if (outcome.startsWith("reset")) {
        assert.equal(h.node("toast").textContent, "Current session feedback");
        assert.equal(h.state.selectedId, other.id);
      } else {
        const message = responseState === "cancelled" ? `Scene creation cancelled for “${name}”.`
          : `Cancellation requested for “${name}”. Processing may still be stopping.`;
        const guidance = outcome.endsWith("failure") ? " The workspace couldn't refresh. Use Refresh scenes to check its status." : "";
        assert.equal(h.node("toast").textContent, message + guidance,
          "Feedback uses the accepted server state and the original literal scene name");
        assert.equal(h.state.selectedId, outcome === "switch-selection" ? other.id : job.id);
      }
      const requests = h.requests.filter((r) => r.method === "POST");
      assert.equal(requests.length, 1);
      assert.equal(requests[0].options.headers.get("Idempotency-Key"), "request-id");
      assert.equal(requests[0].options.headers.get("X-CSRF-Token"), "csrf");
    }
  }
  {
    const h = harness(), first = deferred(), second = deferred();
    const jobs = ["first", "second"].map((id) => ({ id, displayName: id, state: "running", provenance: {} }));
    h.state.jobs = jobs;
    h.context.respond = async (path, options) => options.method === "POST"
      ? (path === "/api/jobs/first/cancel" ? first.promise : second.promise) : { jobs, nextCursor: null };
    h.state.selectedId = "first";
    const pendingFirst = h.node("cancelButton").events.get("click")();
    h.state.selectedId = "second";
    await h.renderRealJobDetail({ background: true, summary: jobs[1] });
    assert.equal(h.node("cancelButton").disabled, false, "Another scene remains cancellable");
    const pendingSecond = h.node("cancelButton").events.get("click")();
    h.state.selectedId = "first";
    await h.renderRealJobDetail({ background: true, summary: jobs[0] });
    assert.equal(h.node("cancelButton").disabled, true, "Returning to a pending scene keeps it disabled");
    await h.node("cancelButton").events.get("click")();
    assert.equal(h.requests.filter((r) => r.method === "POST").length, 2);
    h.state.selectedId = "second";
    first.resolve({ state: "cancelling" });
    await pendingFirst;
    assert.equal(h.node("cancelButton").disabled, true, "The first completion cannot unlock the second scene");
    assert.equal(h.node("cancelButton").textContent, "Cancelling…");
    second.resolve({ state: "cancelling" });
    await pendingSecond;
    assert.equal(h.node("cancelButton").disabled, false);
  }
  for (const oldOutcome of ["accepted", "rejected"]) {
    const h = harness(), old = deferred(), current = deferred();
    const job = { id: "same-scene", displayName: "Studio", state: "running" };
    h.state.jobs = [job]; h.state.selectedId = job.id;
    let submissions = 0;
    h.context.respond = async (_path, options) => options.method === "POST"
      ? (++submissions === 1 ? old.promise : current.promise) : { jobs: [job], nextCursor: null };
    const oldPending = h.node("cancelButton").events.get("click")();
    h.context.showLogin();
    assert.equal(h.node("cancelButton").disabled, false, "Session reset clears the pending action");
    assert.equal(h.node("cancelButton").textContent, "Cancel");
    h.context.showApp(user, "new-csrf", allowance("available"));
    h.state.jobs = [job]; h.state.selectedId = job.id;
    const currentPending = h.node("cancelButton").events.get("click")();
    assert.equal(submissions, 2, "A new session can request cancellation for the same scene");
    if (oldOutcome === "accepted") old.resolve({ state: "cancelling" });
    else old.reject(new Error("Old request failed"));
    await oldPending;
    assert.equal(h.node("cancelButton").disabled, true, "An old session cannot unlock the current request");
    assert.equal(h.node("toast").textContent, "");
    await h.node("cancelButton").events.get("click")();
    assert.equal(submissions, 2);
    current.resolve({ state: "cancelling" });
    await currentPending;
    assert.equal(h.node("cancelButton").disabled, false);
    assert.equal(h.node("toast").textContent, "Cancellation requested for “Studio”. Processing may still be stopping.");
  }
  {
    const h = harness();
    const job = { id: "retry", displayName: "Kitchen", state: "running" };
    h.state.jobs = [job]; h.state.selectedId = job.id;
    let submissions = 0;
    h.context.respond = async (_path, options) => {
      if (options.method !== "POST") return { jobs: [job], nextCursor: null };
      return ++submissions === 1 ? new Response(JSON.stringify({ detail: "Try again" }), { status: 409 }) : { state: "cancelling" };
    };
    await h.node("cancelButton").events.get("click")();
    assert.equal(h.node("cancelButton").disabled, false);
    assert.equal(h.node("toast").textContent, "Try again");
    await h.node("cancelButton").events.get("click")();
    assert.equal(submissions, 2, "A settled failure allows an explicit retry");
    assert.equal(h.node("toast").textContent, "Cancellation requested for “Kitchen”. Processing may still be stopping.");
  }
  for (const refreshOutcome of ["failed", "stale"]) {
    const h = harness(), late = deferred();
    const asset = { id: "accepted-upload", name: "Kitchen.mp4", deletable: true, sizeBytes: 1024, createdAt: 1 };
    h.state.assets = [asset]; h.state.selectedAssets.add(asset.id); h.context.renderAssets();
    const oldSelector = h.node("assetList").children[0].children[0].children[0];
    let reads = 0;
    h.context.respond = async (_path, options) => {
      if (options.method === "DELETE") return { state: "deleting" };
      if (++reads === 1) return late.promise;
      if (refreshOutcome === "failed") throw new Error("List unavailable");
      return { assets: [{ ...asset }], nextCursor: "next" };
    };
    const oldRead = h.context.loadAssets();
    const pending = h.context.deleteAsset(asset); h.node("confirmAccept").events.get("click")(); await pending;
    const assertAccepted = () => {
      const row = h.node("assetList").children[0];
      assert.equal(row.children[2].textContent, "Deletion accepted");
      assert.equal(row.children[2].disabled, true);
      assert.equal(row.children[0].children[0].disabled, true);
      assert.equal(row.children[0].children[0].checked, false);
      assert.match(row.children[1].children[1].textContent, /Deletion accepted/);
      assert.equal(h.state.selectedAssets.size, 0);
    };
    assertAccepted();
    oldSelector.checked = true; oldSelector.events.get("change")();
    assert.equal(h.state.selectedAssets.size, 0, "An old row callback cannot reselect an accepted deletion");
    late.resolve({ assets: [{ ...asset }], nextCursor: "next" }); await oldRead;
    assertAccepted();
    h.context.respond = async () => ({ assets: [{ ...asset }], nextCursor: null });
    await h.context.loadAssets({ append: true }); assertAccepted();
    await h.context.deleteAsset(asset);
    await h.node("bulkDeleteButton").events.get("click")();
    assert.equal(h.node("confirmDialog").open, false);
    assert.equal(h.requests.filter(r => r.method === "DELETE").length, 1, "Acknowledged deletion cannot be resubmitted");
    h.context.respond = async () => ({ assets: [], nextCursor: null });
    await h.context.loadAssets(); assert.equal(h.node("assetList").children.length, 0);
    h.context.showLogin(); h.context.showApp(user, "new-csrf", allowance("available"));
    assert.equal(h.state.acceptedAssetDeletions.size, 0);
    h.state.assets = [asset]; h.context.renderAssets();
    assert.equal(h.node("assetList").children[0].children[2].disabled, false, "Acknowledgement does not leak across sessions");
  }
  for (const refreshOutcome of ["failed", "stale"]) {
    const h = harness(), refresh = deferred();
    const assets = ["accepted", "rejected"].map(id => ({ id, name: `${id}.mp4`, deletable: true }));
    h.state.assets = assets; assets.forEach(a => h.state.selectedAssets.add(a.id));
    h.context.respond = async (path, options) => {
      if (options.method === "POST") return { accepted: { jobs: [], assets: ["accepted"], shares: [] }, errors: { rejected: "Linked upload" } };
      if (path.startsWith("/api/assets")) return refresh.promise;
      return { jobs: [], shares: [], nextCursor: null };
    };
    const pending = h.node("bulkDeleteButton").events.get("click")(); h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    assert.equal(h.node("assetList").children[0].children[2].textContent, "Deletion accepted", "Bulk acknowledgement is visible before refresh settles");
    if (refreshOutcome === "failed") refresh.reject(new Error("List unavailable"));
    else refresh.resolve({ assets, nextCursor: null });
    await pending;
    assert.equal(h.node("assetList").children[0].children[2].disabled, true);
    assert.equal(h.node("assetList").children[1].children[2].disabled, false);
    assert.deepEqual([...h.state.selectedAssets], ["rejected"]);
    assert.deepEqual([...h.state.acceptedAssetDeletions], ["accepted"]);
    assert.match(h.node("toast").textContent, /Cleanup accepted with 1 record error/);
  }
  {
    const h = harness(), asset = { id: "uncertain", name: "Room.mp4", deletable: true };
    h.state.assets = [asset]; h.state.selectedAssets.add(asset.id);
    h.context.respond = async () => { throw new Error("Connection lost"); };
    const pending = h.context.deleteAsset(asset); h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    const retry = [...h.timers.values()].find(timer => timer.delay === 250);
    assert.ok(retry); retry.callback(); await pending;
    assert.equal(h.state.acceptedAssetDeletions.size, 0, "An uncertain transport outcome is not an acknowledgement");
    assert.equal(h.state.selectedAssets.has(asset.id), true);
    assert.equal(h.node("assetList").children[0].children[2].disabled, false);
  }
  for (const refreshOutcome of ["failed", "stale"]) {
    const h = harness(), late = deferred();
    const job = { id: "accepted-scene", displayName: "Kitchen", state: "failed", createdAt: 1 };
    h.state.jobs = [job]; h.state.selectedJobs.add(job.id); h.context.renderJobs();
    const oldSelector = h.node("managementJobList").children[0].children[0].children[0];
    let reads = 0;
    h.context.respond = async (path, options) => {
      if (options.method === "DELETE") return { state: "deleting" };
      if (path.startsWith("/api/jobs?")) {
        if (++reads === 1) return late.promise;
        if (refreshOutcome === "failed") throw new Error("List unavailable");
        return { jobs: [{ ...job }], nextCursor: "next" };
      }
      return { assets: [], shares: [], nextCursor: null };
    };
    const oldRead = h.context.loadJobs();
    const pending = h.context.deleteJob(job.id); h.node("confirmAccept").events.get("click")(); await pending;
    late.resolve({ jobs: [{ ...job }], nextCursor: "next" }); await oldRead;
    const assertAccepted = () => {
      const row = h.node("managementJobList").children[0];
      assert.equal(row.children[2].textContent, "Deletion accepted");
      assert.equal(row.children[2].disabled, true);
      assert.equal(row.children[0].children[0].disabled, true);
      assert.equal(row.children[0].children[0].checked, false);
      assert.match(row.children[1].children[1].textContent, /Deletion accepted/);
      assert.equal(h.state.selectedJobs.size, 0);
    };
    assertAccepted();
    assert.deepEqual([...h.state.acceptedJobDeletions], [job.id]);
    oldSelector.checked = true; oldSelector.events.get("change")();
    assert.equal(h.state.selectedJobs.size, 0, "A stale checkbox cannot reselect an accepted scene deletion");
    h.context.respond = async () => ({ jobs: [{ ...job }], nextCursor: null });
    await h.context.loadJobs({ append: true }); assertAccepted();
    h.state.selectedId = job.id; h.context.renderDeleteButton();
    assert.equal(h.node("deleteButton").disabled, true);
    assert.equal(h.node("deleteButton").textContent, "Deletion accepted");
    await h.context.deleteJob(job.id);
    await h.node("bulkDeleteButton").events.get("click")();
    assert.equal(h.node("confirmDialog").open, false);
    assert.equal(h.requests.filter(r => r.method === "DELETE").length, 1);
    h.state.selectedId = null;
    h.context.respond = async () => ({ jobs: [], nextCursor: null });
    await h.context.loadJobs(); assert.equal(h.node("managementJobList").children.length, 0);
    h.context.showLogin(); h.context.showApp(user, "new-csrf", allowance("available"));
    assert.equal(h.state.acceptedJobDeletions.size, 0);
    h.state.jobs = [job]; h.context.renderJobs();
    assert.equal(h.node("managementJobList").children[0].children[2].disabled, false);
  }
  for (const refreshOutcome of ["failed", "stale"]) {
    const h = harness(), refresh = deferred();
    const jobs = ["accepted", "rejected"].map(id => ({ id, displayName: id, state: "failed" }));
    h.state.jobs = jobs; jobs.forEach(j => h.state.selectedJobs.add(j.id));
    h.state.selectedId = "accepted";
    h.context.respond = async (path, options) => {
      if (options.method === "POST") return { accepted: { jobs: ["accepted"], assets: [], shares: [] }, errors: { rejected: "Unavailable" } };
      if (path.startsWith("/api/jobs?")) return refresh.promise;
      if (path.startsWith("/api/jobs/")) return jobs[0];
      return { assets: [], shares: [], nextCursor: null };
    };
    const pending = h.node("bulkDeleteButton").events.get("click")(); h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    assert.equal(h.node("managementJobList").children[0].children[2].textContent, "Deletion accepted");
    assert.equal(h.node("deleteButton").textContent, "Deletion accepted", "Selected-scene acknowledgement is immediate");
    if (refreshOutcome === "failed") refresh.reject(new Error("List unavailable"));
    else refresh.resolve({ jobs, nextCursor: null });
    await pending;
    assert.equal(h.node("managementJobList").children[0].children[2].disabled, true);
    assert.equal(h.node("managementJobList").children[1].children[2].disabled, false);
    assert.deepEqual([...h.state.selectedJobs], ["rejected"]);
    assert.deepEqual([...h.state.acceptedJobDeletions], ["accepted"]);
    assert.match(h.node("toast").textContent, /Cleanup accepted with 1 record error/);
  }
  {
    const h = harness(), job = { id: "uncertain", displayName: "Room", state: "failed" };
    h.state.jobs = [job]; h.state.selectedJobs.add(job.id);
    h.context.respond = async () => { throw new Error("Connection lost"); };
    const pending = h.context.deleteJob(job.id); h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    const retry = [...h.timers.values()].find(timer => timer.delay === 250);
    assert.ok(retry); retry.callback(); await pending;
    assert.equal(h.state.acceptedJobDeletions.size, 0, "An uncertain outcome is not acknowledgement");
    assert.equal(h.state.selectedJobs.has(job.id), true);
    assert.equal(h.node("managementJobList").children[0].children[2].disabled, false);
  }
  for (const kind of ["scene", "upload"]) {
    for (const outcome of ["accepted", "rejected", "reset-mutation", "reset-refresh"]) {
      const h = harness(), mutation = deferred(), refresh = deferred();
      const item = { id: "removed", name: "Walkthrough.mp4", displayName: "Kitchen", state: "failed", deletable: true, provenance: {} };
      const selected = kind === "scene" ? h.state.selectedJobs : h.state.selectedAssets;
      h.state[kind === "scene" ? "jobs" : "assets"] = [item];
      if (kind === "scene") h.state.selectedId = item.id;
      const rowAction = () => h.node(kind === "scene" ? "managementJobList" : "assetList").children[0].children[2];
      const remove = () => kind === "scene" ? h.context.deleteJob(item.id) : h.context.deleteAsset(item);
      selected.add(item.id);
      h.context[kind === "scene" ? "renderJobs" : "renderAssets"]();
      h.context.respond = async (_path, options) => options.method === "DELETE" ? mutation.promise : refresh.promise;
      const pending = remove();
      h.node("confirmAccept").events.get("click")();
      await new Promise(setImmediate);
      assert.equal(selected.has(item.id), true, "A pending deletion must retain the selection");
      assert.equal(h.node("toast").textContent, "");
      assert.equal(rowAction().disabled, true);
      assert.equal(rowAction().textContent, "Deleting…");
      h.context[kind === "scene" ? "renderManagedJobs" : "renderAssets"]();
      assert.equal(rowAction().disabled, true, "A list render cannot unlock a pending deletion");
      if (kind === "scene") {
        await h.renderRealJobDetail({ background: true, summary: item });
        assert.equal(h.node("deleteButton").disabled, true);
        assert.equal(h.node("deleteButton").textContent, "Deleting…");
      }
      await remove();
      await h.node("bulkDeleteButton").events.get("click")();
      assert.equal(h.node("confirmDialog").open, false, "Pending deletion blocks repeated and bulk confirmation");
      assert.equal(h.requests.length, 1);
      assert.equal(h.node("bulkDeleteButton").disabled, true);
      if (outcome === "rejected") {
        mutation.resolve(new Response(JSON.stringify({ detail: "Deletion denied" }), { status: 403 }));
        await pending;
        assert.equal(selected.has(item.id), true);
        assert.equal(h.node("toast").textContent, "Deletion denied");
        assert.equal(h.requests.length, 1, "A rejected deletion must not refresh or claim acceptance");
        assert.equal(rowAction().disabled, false);
        assert.equal(rowAction().textContent, "Delete");
        continue;
      }
      if (outcome === "reset-mutation") {
        h.context.showLogin();
        h.context.showApp(user, "new-csrf", allowance("available"));
        h.context.toast("Current session feedback");
        h.state.selectedId = "new-scene";
        mutation.reject(new Error("Old deletion failed"));
      } else {
        mutation.resolve({ state: "deleting" });
        await new Promise(setImmediate);
        assert.equal(selected.has(item.id), false, "Acceptance updates selection before the refresh finishes");
        if (kind === "scene") {
          assert.equal(h.state.jobs.length, 0);
        } else {
          assert.equal(h.node("assetList").children[0].children[0].children[0].checked, false,
            "The retained upload row immediately reflects deselection");
        }
        assert.equal(h.node("toast").textContent, "", "Completion waits for refresh results");
        await remove();
        await h.node("bulkDeleteButton").events.get("click")();
        assert.equal(h.node("confirmDialog").open, false, "Pending refresh retains the operation guard");
        assert.equal(h.requests.filter((r) => r.method === "DELETE").length, 1);
        if (outcome === "reset-refresh") {
          h.context.showLogin();
          h.context.showApp(user, "new-csrf", allowance("available"));
          h.context.toast("Current session feedback");
          h.state.selectedId = "new-scene";
        }
        refresh.reject(new Error("List unavailable"));
      }
      await pending;
      if (outcome.startsWith("reset")) {
        assert.equal(h.node("toast").textContent, "Current session feedback");
        assert.equal(h.state.selectedId, "new-scene");
        assert.equal(h.state.acceptedAssetDeletions.size, 0);
        assert.equal(h.state.acceptedJobDeletions.size, 0);
      } else {
        assert.match(h.node("toast").textContent, /deletion accepted|Deletion accepted/);
        assert.match(h.node("toast").textContent, /couldn't refresh/);
        assert.match(h.node("toast").textContent, kind === "scene" ? /Reload the page/ : /Use Refresh/);
      }
      assert.equal(h.requests.filter((r) => r.method === "DELETE").length, 1);
    }
  }
  for (const kind of ["scene", "upload"]) {
    for (const oldOutcome of ["accepted", "rejected"]) {
      const h = harness(), old = deferred(), current = deferred();
      const item = { id: "same-item", displayName: "Kitchen", name: "Walkthrough.mp4", state: "failed", deletable: true };
      const field = kind === "scene" ? "jobs" : "assets", list = kind === "scene" ? "managementJobList" : "assetList";
      const remove = () => kind === "scene" ? h.context.deleteJob(item.id) : h.context.deleteAsset(item);
      h.state[field] = [item];
      let mutations = 0;
      h.context.respond = async (_path, options) => options.method === "DELETE"
        ? (++mutations === 1 ? old.promise : current.promise) : { jobs: [], assets: [], shares: [], nextCursor: null };
      const oldPending = remove(); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
      h.context.showLogin(); h.context.showApp(user, "new-csrf", allowance("available")); h.state[field] = [item];
      const newPending = remove(); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
      assert.equal(mutations, 2, "Session reset permits a new request for the same item");
      if (oldOutcome === "accepted") old.resolve({ state: "deleting" }); else old.reject(new Error("Old deletion failed"));
      await oldPending;
      assert.equal(h.node(list).children[0].children[2].disabled, true, "Old completion cannot unlock the new deletion");
      assert.equal(h.node("toast").textContent, "");
      await remove(); assert.equal(h.node("confirmDialog").open, false); assert.equal(mutations, 2);
      current.resolve({ state: "deleting" }); await newPending;
      assert.equal(h.node("deleteButton").disabled, false);
    }
    {
      const h = harness(), first = deferred(), second = deferred();
      const items = ["first", "second"].map(id => ({ id, displayName: id, name: id, state: "failed", deletable: true, provenance: {} }));
      const field = kind === "scene" ? "jobs" : "assets", list = kind === "scene" ? "managementJobList" : "assetList";
      const remove = item => kind === "scene" ? h.context.deleteJob(item.id) : h.context.deleteAsset(item);
      h.state[field] = items;
      h.context.respond = async (path, options) => options.method === "DELETE"
        ? (path.endsWith("/first") ? first.promise.then(() => new Response(JSON.stringify({ detail: "Try again" }), { status: 409 })) : second.promise)
        : { jobs: kind === "scene" ? items : [], assets: kind === "upload" ? items : [], shares: [], nextCursor: null };
      const firstPending = remove(items[0]); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
      assert.equal(h.node(list).children[1].children[2].disabled, false, "Another item remains independently deletable");
      if (kind === "scene") {
        h.state.selectedId = items[1].id; await h.renderRealJobDetail({ background: true, summary: items[1] });
        assert.equal(h.node("deleteButton").disabled, false);
      }
      const secondPending = remove(items[1]); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
      first.resolve(); await firstPending;
      assert.equal(h.node(list).children[0].children[2].disabled, false);
      assert.equal(h.node(list).children[1].children[2].disabled, true, "One completion cannot unlock another item");
      const retry = remove(items[0]); h.node("confirmAccept").events.get("click")(); await retry;
      assert.equal(h.requests.filter(r => r.method === "DELETE").length, 3, "A settled failure permits explicit retry");
      assert.equal(h.node("toast").textContent, "Try again");
      second.resolve({ state: "deleting" }); await secondPending;
      assert.equal(h.node(list).children[1].children[2].disabled, true, "Accepted deletion stays inactive after a stale refresh");
      assert.equal(h.node(list).children[1].children[2].textContent, "Deletion accepted");
    }
    {
      const h = harness(), bulk = deferred();
      const item = { id: "selected", displayName: "Kitchen", name: "Walkthrough.mp4", state: "failed", deletable: true };
      h.state[kind === "scene" ? "jobs" : "assets"] = [item];
      h.state[kind === "scene" ? "selectedJobs" : "selectedAssets"].add(item.id);
      h.context.respond = async () => bulk.promise;
      const pending = h.node("bulkDeleteButton").events.get("click")(); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
      await (kind === "scene" ? h.context.deleteJob(item.id) : h.context.deleteAsset(item));
      assert.equal(h.node("confirmDialog").open, false, "Bulk cleanup blocks overlapping individual confirmation");
      const row = h.node(kind === "scene" ? "managementJobList" : "assetList").children[0];
      assert.equal(row.children[2].disabled, true); assert.equal(h.requests.length, 1);
      bulk.resolve(new Response(JSON.stringify({ detail: "Cleanup denied" }), { status: 403 })); await pending;
      assert.equal(h.node(kind === "scene" ? "managementJobList" : "assetList").children[0].children[2].disabled, false);
    }
  }
  {
    const h = harness(), assets = deferred(), shares = deferred();
    h.state.jobs = [{ id: "removed", displayName: "Kitchen", state: "failed" }];
    h.context.respond = async (path, options) => {
      if (options.method === "DELETE") return { state: "deleting" };
      if (path.startsWith("/api/assets")) return assets.promise;
      if (path.startsWith("/api/shares")) return shares.promise;
      return { jobs: [], nextCursor: null };
    };
    const pending = h.context.deleteJob("removed");
    h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    assets.reject(new Error("Uploads unavailable"));
    await new Promise(setImmediate);
    assert.equal(h.node("toast").textContent, "", "One failed list cannot finish feedback while another is pending");
    shares.resolve({ shares: [], nextCursor: null });
    await pending;
    assert.equal(h.node("toast").textContent,
      "Deletion accepted. Stored objects are being removed. Some lists couldn't refresh. Reload the page to update them.");
  }
  for (const failureCount of [0, 1, 2]) {
    const h = harness(), sharesRead = deferred(), assetRead = deferred();
    const shares = ["accepted", ...Array.from({ length: Math.max(failureCount, 1) }, (_, i) => `failed-${i}`)]
      .map(id => ({ id, filename: `${id}.glb`, expiresAt: 1e10 }));
    h.state.shares = shares;
    h.state.selectedShares.add("accepted");
    shares.slice(1, failureCount + 1).forEach(s => h.state.selectedShares.add(s.id));
    h.context.renderShares();
    h.context.respond = async (path, options) => {
      if (options.method === "POST") return { accepted: { jobs: [], assets: [], shares: ["accepted"] },
        errors: Object.fromEntries(Array.from({ length: failureCount }, (_, i) => [`failed-${i}`, "Unavailable"])) };
      if (path.startsWith("/api/assets")) return assetRead.promise;
      if (path.startsWith("/api/shares")) return sharesRead.promise;
      return { jobs: [], nextCursor: null };
    };
    const pending = h.node("bulkDeleteButton").events.get("click")();
    h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    assert.equal(h.state.revokedShares.has("accepted"), true);
    assert.equal(h.state.revokedShares.has("failed-0"), false);
    assert.equal(h.node("shareList").children[0].children[2].disabled, true);
    assert.equal(h.state.selectedShares.has("accepted"), false);
    assert.equal(h.state.selectedShares.has("failed-0"), failureCount > 0);
    assetRead.reject(new Error("Uploads unavailable"));
    await new Promise(setImmediate);
    assert.equal(h.state.bulkDeleting, true, "One failed refresh must not unlock cleanup while another list is pending");
    assert.equal(h.node("toast").textContent, "");
    sharesRead.resolve({ shares, nextCursor: null });
    await pending;
    const expected = failureCount ? `Cleanup accepted with ${failureCount} record error${failureCount === 1 ? "" : "s"}.` : "Cleanup accepted.";
    assert.equal(h.node("toast").textContent, `${expected} Some lists couldn't refresh. Reload the page to update them.`);
    assert.equal(h.node("shareList").children[0].children[2].disabled, true, "A stale read cannot reactivate a confirmed bulk revocation");
    assert.equal(h.node("shareList").children[1].children[2].disabled, false);
    assert.equal(h.state.bulkDeleting, false);
  }

  for (const outcome of ["success", "partial", "rejected", "refresh-failure"]) {
    const h = harness(), mutation = deferred(), refresh = deferred();
    const button = h.node("bulkDeleteButton"), click = button.events.get("click");
    h.state.selectedJobs.add("job-first");
    h.state.selectedAssets.add("asset-first");
    h.state.selectedShares.add("share-first");
    h.context.respond = async (path, options) => {
      if (options.method === "POST") return mutation.promise;
      await refresh.promise;
      return { jobs: [], assets: [], shares: [{ id: "share-other", expiresAt: 1e10 }], nextCursor: null };
    };
    const pending = click();
    assert.match(h.node("confirmMessage").textContent, /3 selected items/);
    h.state.selectedShares.add("share-other");
    h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    assert.deepEqual(JSON.parse(h.requests[0].options.body), {
      jobIds: ["job-first"], assetIds: ["asset-first"], shareIds: ["share-first"],
    }, "Cleanup uses the selection that was presented for confirmation");
    h.context.updateSelectionSummary();
    assert.equal(button.disabled, true, "Selection updates cannot unlock a pending cleanup");
    assert.equal(button.textContent, "Removing…");
    await click();
    assert.equal(h.node("confirmDialog").open, false);
    assert.equal(h.requests.filter((r) => r.method === "POST").length, 1);
    if (outcome === "rejected") {
      mutation.resolve(new Response(JSON.stringify({ detail: "Cleanup denied" }), { status: 403 }));
      await pending;
      assert.equal(h.node("toast").textContent, "Cleanup denied");
      assert.equal(h.state.selectedJobs.has("job-first"), true);
    } else {
      mutation.resolve({ accepted: { jobs: outcome === "partial" ? [] : ["job-first"], assets: ["asset-first"], shares: ["share-first"] },
        errors: outcome === "partial" ? { "job-first": "Unavailable" } : {} });
      await new Promise(setImmediate);
      h.context.updateSelectionSummary();
      assert.equal(button.disabled, true, "Follow-up refresh is part of the same cleanup operation");
      await click();
      assert.equal(h.requests.filter((r) => r.method === "POST").length, 1);
      if (outcome === "refresh-failure") refresh.reject(new Error("List unavailable"));
      else refresh.resolve();
      await pending;
      assert.equal(h.node("toast").textContent, outcome === "partial" ? "Cleanup accepted with 1 record error."
        : outcome === "refresh-failure" ? "Cleanup accepted. Some lists couldn't refresh. Reload the page to update them." : "Cleanup accepted.");
    }
    assert.equal(h.state.bulkDeleting, false);
    assert.equal(button.disabled, false, "A later explicit cleanup remains available");
    assert.equal(button.textContent, "Remove selected");
    assert.equal(h.state.selectedShares.has("share-other"), true);
    h.state.selectedJobs.clear(); h.state.selectedAssets.clear(); h.state.selectedShares.clear();
    h.context.updateSelectionSummary();
    assert.equal(button.disabled, true, "No selection stays disabled after completion");
  }

  for (const phase of ["confirmation", "mutation", "refresh"]) {
    const h = harness(), old = deferred(), next = deferred(), oldRefresh = deferred();
    const click = h.node("bulkDeleteButton").events.get("click");
    const accepted = { accepted: { jobs: [], assets: [], shares: ["first"] }, errors: {} };
    let posts = 0;
    h.context.respond = async (path, options) => {
      if (options.method === "POST") return ++posts === 1 ? old.promise : next.promise;
      await oldRefresh.promise;
      return { jobs: [], assets: [], shares: [], nextCursor: null };
    };
    h.state.selectedShares.add("first");
    const pending = click();
    if (phase === "confirmation") {
      h.context.showLogin();
      await pending;
      assert.equal(posts, 0);
      assert.equal(h.state.bulkDeleting, false);
      continue;
    }
    h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    if (phase === "refresh") { old.resolve(accepted); await new Promise(setImmediate); }
    h.context.showLogin();
    assert.equal(h.state.bulkDeleting, false);
    h.context.showApp(user, "new-csrf", allowance("available"));
    h.state.selectedShares.add("second");
    const current = click();
    h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    assert.equal(posts, 2);
    old.resolve(accepted); oldRefresh.resolve();
    await pending;
    assert.equal(h.state.bulkDeleting, true, "An old completion cannot unlock a new session's cleanup");
    assert.equal(h.node("bulkDeleteButton").disabled, true);
    assert.equal(h.node("toast").textContent, "");
    next.resolve(new Response(JSON.stringify({ detail: "Current request failed" }), { status: 403 }));
    await current;
    assert.equal(h.state.bulkDeleting, false);
    assert.equal(h.node("toast").textContent, "Current request failed");
  }

  {
    const h = harness();
    h.state.selectedShares.add("first");
    const pending = h.node("bulkDeleteButton").events.get("click")();
    h.node("confirmCancel").events.get("click")();
    await pending;
    assert.equal(h.requests.length, 0);
    assert.equal(h.state.bulkDeleting, false);
  }

  for (const outcome of ["success", "refresh-failure", "stale-list", "delete-rejected", "reset-delete", "reset-refresh"]) {
    const h = harness(), mutation = deferred(), inventory = deferred();
    const shares = ["first", "other"].map((id) => ({ id, filename: `${id}.glb`, expiresAt: 1e10, revokedAt: null }));
    h.state.shares = shares;
    shares.forEach((share) => h.state.selectedShares.add(share.id));
    h.context.renderShares();
    h.context.respond = (path, options) => options.method === "DELETE" ? mutation.promise : inventory.promise;
    const pending = h.context.revokeShare(shares[0]);
    h.node("confirmAccept").events.get("click")();
    await new Promise(setImmediate);
    assert.equal(h.state.revokedShares.size, 0, "A pending DELETE is not a confirmed revocation");
    assert.equal(h.requests.filter((request) => request.method === "DELETE").length, 1);
    assert.equal(h.node("shareList").children[0].children[2].textContent, "Revoking…");
    assert.equal(h.node("shareList").children[0].children[2].disabled, true);
    h.context.renderShares();
    assert.equal(h.node("shareList").children[0].children[2].disabled, true, "A list render preserves pending revocation");
    assert.equal(h.node("shareList").children[1].children[2].disabled, false, "Another link remains revocable");
    await h.context.revokeShare(shares[0]);
    await h.node("bulkDeleteButton").events.get("click")();
    assert.equal(h.node("confirmDialog").open, false, "Pending revocation blocks duplicate and bulk confirmation");
    assert.equal(h.node("bulkDeleteButton").disabled, true);
    assert.equal(h.requests.length, 1);
    if (outcome === "reset-delete") h.context.showLogin();
    mutation.resolve(outcome === "delete-rejected"
      ? new Response(JSON.stringify({ detail: "Revocation denied" }), { status: 403 })
      : { state: "revoked", id: "first" });
    await new Promise(setImmediate);
    if (["delete-rejected", "reset-delete"].includes(outcome)) {
      await pending;
      assert.equal(h.state.revokedShares.size, 0);
      if (outcome === "delete-rejected") {
        assert.equal(h.node("shareList").children[0].children[2].disabled, false);
        assert.equal(h.node("shareList").children[0].children[2].textContent, "Revoke");
        assert.equal(h.state.selectedShares.size, 2);
        assert.equal(h.node("toast").textContent, "Revocation denied");
      } else assert.equal(h.node("toast").textContent, "");
      continue;
    }
    assert.equal(h.state.revokedShares.has("first"), true);
    assert.equal(h.node("shareList").children[0].children[2].disabled, true,
      "The acknowledged row becomes inactive before its refresh completes");
    assert.equal(h.node("shareList").children[0].children[0].children[0].disabled, true);
    assert.equal(h.state.selectedShares.has("first"), false);
    assert.equal(h.state.selectedShares.has("other"), true);
    assert.equal(h.node("shareList").children[0].children[2].textContent, "Revoked", "Acknowledgement takes precedence over pending refresh");
    await h.context.revokeShare(shares[0]);
    await h.node("bulkDeleteButton").events.get("click")();
    assert.equal(h.node("confirmDialog").open, false, "Refresh retains cleanup coordination");
    assert.equal(h.node("bulkDeleteButton").disabled, true);
    if (outcome === "reset-refresh") h.context.showLogin();
    if (outcome === "refresh-failure") inventory.reject(new Error("List unavailable"));
    else inventory.resolve({ shares: shares.map((share) => ({ ...share,
      revokedAt: outcome === "success" && share.id === "first" ? 1 : null })), nextCursor: null });
    await pending;
    if (outcome === "reset-refresh") {
      assert.equal(h.state.revokedShares.size, 0);
      assert.equal(h.state.shares.length, 0);
      assert.equal(h.node("toast").textContent, "");
      continue;
    }
    assert.match(h.node("toast").textContent, outcome === "refresh-failure" ? /Share revoked.*couldn't refresh.*Refresh/ : /^Share revoked\.$/);
    assert.equal(h.node("shareList").children[0].children[2].disabled, true);
    assert.equal(h.node("shareList").children[1].children[2].disabled, false);
    assert.equal(h.node("bulkDeleteButton").disabled, false, "The remaining selection becomes actionable after refresh settles");
    h.context.respond = async () => ({ shares, nextCursor: null });
    await h.context.loadShares({ append: true });
    assert.equal(h.node("shareList").children[0].children[2].disabled, true,
      "A stale paginated row cannot undo an acknowledged revocation");
    h.context.secureReset();
    assert.equal(h.state.revokedShares.size, 0, "Revocation knowledge is scoped to the current session");
  }

  for (const phase of ["mutation", "refresh"]) {
    for (const outcome of ["accepted", "rejected"]) {
      const h = harness(), old = deferred(), oldRead = deferred(), current = deferred();
      const share = { id: "same-link", filename: "Kitchen.glb", expiresAt: 1e10, revokedAt: null };
      h.state.shares = [share];
      let mutations = 0;
      h.context.respond = async (_path, options) => options.method === "DELETE"
        ? (++mutations === 1 ? old.promise : current.promise) : mutations === 1 ? oldRead.promise : { shares: [share], nextCursor: null };
      const oldPending = h.context.revokeShare(share); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
      if (phase === "refresh") { old.resolve({ state: "revoked" }); await new Promise(setImmediate); }
      h.context.showLogin(); h.context.showApp(user, "new-csrf", allowance("available")); h.state.shares = [share];
      const newPending = h.context.revokeShare(share); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
      assert.equal(mutations, 2, "A new session can act on the same link");
      const previous = phase === "mutation" ? old : oldRead;
      if (outcome === "accepted") previous.resolve(phase === "mutation" ? { state: "revoked" } : { shares: [share], nextCursor: null });
      else previous.reject(new Error("Old operation failed"));
      await oldPending;
      assert.equal(h.node("shareList").children[0].children[2].textContent, "Revoking…");
      assert.equal(h.node("shareList").children[0].children[2].disabled, true, "Old completion cannot unlock the new request");
      assert.equal(h.node("toast").textContent, "");
      await h.context.revokeShare(share); assert.equal(h.node("confirmDialog").open, false); assert.equal(mutations, 2);
      current.resolve({ state: "revoked" }); await newPending;
      assert.equal(h.node("shareList").children[0].children[2].textContent, "Revoked");
      assert.equal(h.node("toast").textContent, "Share revoked.");
    }
  }
  {
    const h = harness(), first = deferred(), second = deferred();
    const shares = ["first", "second"].map(id => ({ id, filename: id + ".glb", expiresAt: 1e10, revokedAt: null }));
    h.state.shares = shares;
    let attempts = 0;
    h.context.respond = async (path, options) => options.method !== "DELETE" ? { shares, nextCursor: null }
      : path.endsWith("/first") ? first.promise : ++attempts === 1 ? second.promise : { state: "revoked" };
    const firstPending = h.context.revokeShare(shares[0]); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
    const secondPending = h.context.revokeShare(shares[1]); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
    first.resolve({ state: "revoked" }); await firstPending;
    assert.equal(h.node("shareList").children[0].children[2].textContent, "Revoked");
    assert.equal(h.node("shareList").children[1].children[2].textContent, "Revoking…", "A different link stays pending");
    second.resolve(new Response(JSON.stringify({ detail: "Try again" }), { status: 409 })); await secondPending;
    assert.equal(h.node("shareList").children[1].children[2].disabled, false);
    const retry = h.context.revokeShare(shares[1]); h.node("confirmAccept").events.get("click")(); await retry;
    assert.equal(attempts, 2, "An explicit retry can follow a rejected revocation");
    assert.equal(h.node("shareList").children[1].children[2].textContent, "Revoked");
  }
  {
    const h = harness(), bulk = deferred();
    const share = { id: "first", filename: "Kitchen.glb", expiresAt: 1e10, revokedAt: null };
    h.state.shares = [share]; h.state.selectedShares.add(share.id); h.context.respond = async () => bulk.promise;
    const pending = h.node("bulkDeleteButton").events.get("click")(); h.node("confirmAccept").events.get("click")(); await new Promise(setImmediate);
    await h.context.revokeShare(share);
    assert.equal(h.node("confirmDialog").open, false, "Bulk cleanup blocks individual revocation confirmation");
    assert.equal(h.node("shareList").children[0].children[2].disabled, true);
    assert.equal(h.requests.length, 1);
    bulk.resolve(new Response(JSON.stringify({ detail: "Cleanup denied" }), { status: 403 })); await pending;
    assert.equal(h.node("shareList").children[0].children[2].disabled, false);
    assert.equal(h.node("shareList").children[0].children[0].children[0].checked, true);
  }

  {
    const h = harness(), oldList = deferred();
    const share = { id: "first", filename: "first.glb", expiresAt: 1e10, revokedAt: null };
    h.state.shares = [share];
    let reads = 0;
    h.context.respond = async (path, options) => options.method === "DELETE"
      ? { state: "revoked", id: share.id } : ++reads === 1 ? oldList.promise
        : { shares: [{ ...share, revokedAt: 1 }], nextCursor: null };
    const stale = h.context.loadShares();
    const revoke = h.context.revokeShare(share);
    h.node("confirmAccept").events.get("click")();
    await revoke;
    oldList.resolve({ shares: [share], nextCursor: null });
    await stale;
    assert.equal(h.node("shareList").children[0].children[2].disabled, true,
      "A list requested before revocation cannot re-enable the link when it finishes later");
  }

  for (const outcome of ["success", "creation-failure", "inventory-failure"]) {
    const h = harness(), pending = deferred(), inventory = deferred();
    const button = h.node("shareButton"), click = button.events.get("click");
    button.dataset.artifactId = "art-test";
    let sequence = 0;
    h.context.crypto.randomUUID = () => `share-${++sequence}`;
    h.context.respond = (path, options) => {
      if (path === "/api/artifacts/art-test/shares" && options.method === "POST") return pending.promise;
      if (path.startsWith("/api/shares")) return inventory.promise;
      throw new Error(`Unexpected request: ${path}`);
    };
    const first = click(), repeated = click();
    assert.equal(h.requests.filter((request) => request.method === "POST").length, 1,
      "Repeated Share activation must not create separate links while a request is pending");
    await repeated;
    assert.equal(button.disabled, true);
    h.context.showApp(user, "csrf", allowance("available"));
    assert.equal(button.disabled, true, "Account refresh must not unlock a pending Share operation");
    if (outcome === "creation-failure") {
      pending.resolve(new Response(JSON.stringify({ detail: "Link creation failed" }), { status: 500 }));
    } else {
      pending.resolve({ url: "/s#original-link" });
      await new Promise(setImmediate);
      assert.equal(h.node("shareDialog").open, true);
      assert.equal(h.node("shareUrl").value, "https://example.test/s#original-link");
      assert.equal(button.disabled, true, "Inventory refresh is still part of this operation");
      await click();
      assert.equal(h.requests.filter((request) => request.method === "POST").length, 1);
      if (outcome === "inventory-failure") inventory.reject(new Error("Inventory unavailable"));
      else inventory.resolve({ shares: [], nextCursor: null });
    }
    await first;
    assert.equal(button.disabled, false, `${outcome} must release Share for an intentional later action`);
    h.node("shareDialog").close();
    await Promise.resolve();
    h.context.respond = async (path, options) => options.method === "POST"
      ? { url: "/s#next-link" } : { shares: [], nextCursor: null };
    await click();
    assert.equal(button.disabled, false);
    assert.equal(h.node("shareUrl").value, "https://example.test/s#next-link");
    const posts = h.requests.filter((request) => request.method === "POST");
    assert.equal(posts.length, 2, "A later deliberate Share can still create another link");
    assert.notEqual(posts[0].options.headers.get("Idempotency-Key"), posts[1].options.headers.get("Idempotency-Key"));
  }
  {
    const h = harness(), note = h.node("captureSampling");
    h.state.config.maxVideoSeconds = 60;
    h.node("sampleFps").value = "3"; h.node("frameLimit").value = "120";
    const metadata = h.select();
    assert.equal(note.hidden, true, "No estimate before metadata is available");
    metadata.duration = 5.1; metadata.onloadedmetadata();
    assert.match(note.textContent, /up to 16 frames across the whole clip/);
    assert.match(note.textContent, /final count depends on the source video/);
    assert.equal(note.hidden, false);
    const file = h.node("video").files[0], allowanceBefore = h.state.reconstructionAllowance;
    const edit = (id, value) => { h.node(id).value = value; h.node(id).events.get("input")(); };
    edit("sampleFps", "15"); edit("frameLimit", "30");
    assert.match(note.textContent, /up to 30 frames/);
    assert.match(note.textContent, /Maximum frames setting caps/);
    edit("sampleFps", "1");
    assert.match(note.textContent, /up to 6 frames/);
    assert.doesNotMatch(note.textContent, /setting caps/);
    for (const [id, bad, good] of [["sampleFps", "", "1"], ["sampleFps", "1.5", "1"],
      ["sampleFps", "16", "3"], ["frameLimit", "29", "30"], ["frameLimit", "121", "120"]]) {
      edit(id, bad); assert.equal(note.hidden, true); assert.equal(note.textContent, ""); edit(id, good);
    }
    const long = h.select(file); long.duration = 60; long.onloadedmetadata();
    assert.match(note.textContent, /up to 120 frames/);
    assert.match(note.textContent, /setting caps/);
    for (const field of ["pendingResearch", "pendingUpload"]) {
      h.state[field] = {}; h.context.renderReconstructionStatus();
      assert.equal(note.hidden, true, "An unconfirmed operation must not advertise new sampling settings");
      h.state[field] = null;
    }
    const unknown = h.select(file); unknown.onerror();
    assert.equal(note.hidden, true, "Unreadable metadata does not retain an old estimate");
    const invalid = h.select(file); invalid.duration = 61; invalid.onloadedmetadata();
    assert.equal(note.hidden, true, "An invalid capture has no sampling estimate");
    const short = h.select(file); short.duration = 0.1; short.onloadedmetadata();
    assert.match(note.textContent, /up to 2 frames/);
    assert.equal(h.node("video").files[0], file);
    assert.equal(h.state.reconstructionAllowance, allowanceBefore);
    assert.equal(h.requests.length, 0, "Sampling feedback is local and does not start processing");
    h.context.secureReset();
    assert.equal(note.hidden, true);
    assert.equal(note.textContent, "");
  }
  for (const failure of ["gateway", "network", "json", "timeout"]) {
    const h = harness("#scenes"), retry = h.node("retryCaptureConfigButton");
    const file = new File(["capture"], "room.mp4", { type: "video/mp4" });
    const metadata = h.select(file);
    metadata.duration = 5; metadata.onloadedmetadata();
    const pendingUpload = { file, headers: { "Idempotency-Key": "existing-upload" } };
    h.state.pendingUpload = pendingUpload;
    h.state.config = null;
    h.node("createDialog").open = true;
    retry.hidden = true;
    h.context.renderAccountActions();
    assert.equal(h.node("video").disabled, true);
    h.context.respond = (_path, options) => {
      if (failure === "timeout") return new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
      if (failure === "network") throw new TypeError("Failed to fetch");
      return new Response(failure === "json" ? "broken JSON" : "Bad gateway", { status: failure === "json" ? 200 : 502 });
    };
    const failed = h.context.loadPublicConfig();
    if (failure === "timeout") [...h.timers.values()].find(timer => timer.delay === 10000).callback();
    await failed;
    assert.equal(retry.hidden, false, "Signed-in users need recovery in the visible creation dialog");
    assert.match(h.node("captureLimits").textContent, /Capture limits.*Try again/);
    assert.equal(h.node("video").disabled, true);
    const response = deferred();
    h.context.respond = () => response.promise;
    h.context.document.activeElement = retry;
    const recovery = retry.events.get("click")();
    h.context.document.activeElement = failure === "network" ? h.node("accountTitle") : h.context.document.body;
    assert.equal(retry.disabled, true);
    assert.equal(h.node("retryConfigButton").disabled, true);
    await h.node("retryConfigButton").events.get("click")();
    await retry.events.get("click")();
    assert.equal(h.requests.length, 2, "Both controls share one in-flight request");
    if (failure === "json") h.state.reconstructionAllowance = allowance("used");
    response.resolve({ ...config });
    await recovery;
    assert.equal(retry.hidden, true);
    assert.equal(retry.disabled, false);
    assert.match(h.node("captureLimits").textContent, /30 seconds.*4096px/);
    assert.equal(h.node("video").disabled, failure === "json", "Recovery preserves allowance restrictions");
    const focusTarget = h.node(failure === "json" ? "captureLimits" : "video");
    assert.equal(focusTarget.focusCount, failure === "network" ? 0 : 1);
    assert.equal(h.node("video").files[0], file);
    assert.equal(h.state.pendingUpload, pendingUpload);
    assert.equal(h.state.csrf, "csrf");
    assert.equal(h.context.location.hash, "#scenes");
    assert.deepEqual(h.requests.map(r => [r.path, r.method]), [["/api/config", "GET"], ["/api/config", "GET"]]);
  }
  for (const failure of ["gateway", "network", "json"]) {
    const h = harness("#signin"), retry = h.node("retryConfigButton");
    h.state.config = null;
    retry.hidden = true;
    h.context.respond = async () => {
      if (failure === "network") throw new TypeError("Failed to fetch");
      return new Response(failure === "json" ? "broken JSON" : "Bad gateway", { status: failure === "json" ? 200 : 502 });
    };
    await h.context.loadPublicConfig();
    assert.equal(retry.hidden, false, "A failed configuration load must offer an in-page retry");
    assert.equal(retry.disabled, false);
    assert.match(h.node("onboardingStatus").textContent, /Try again/);
    const pending = deferred();
    h.context.respond = () => pending.promise;
    h.context.document.activeElement = retry;
    const recovery = retry.events.get("click")();
    assert.equal(retry.disabled, true);
    // Browsers blur a disabled button; a user may also move elsewhere while waiting.
    h.context.document.activeElement = failure === "network" ? h.node("accountTitle") : h.context.document.body;
    await h.context.loadPublicConfig();
    assert.equal(h.requests.length, 2, "Concurrent attempts do not duplicate the configuration request");
    pending.resolve({ ...config, newAccountsAvailable: false });
    await recovery;
    assert.equal(retry.hidden, true);
    assert.equal(retry.disabled, false);
    assert.equal(h.node("googleLogin").hidden, false, "Returning users retain sign-in when signup is full");
    assert.equal(h.node("googleLogin").focusCount, failure === "network" ? 0 : 1);
    assert.match(h.node("onboardingStatus").textContent, /Sign in securely/);
    assert.equal(h.context.location.hash, "#signin");
    assert.equal(h.state.csrf, "csrf");
    assert.deepEqual(h.requests.map(r => [r.path, r.method]), [["/api/config", "GET"], ["/api/config", "GET"]]);
    assert.equal(h.timers.size, 0, "Completed attempts release their timeout");
  }
  {
    const h = harness("#signup"), retry = h.node("retryConfigButton");
    h.state.config = null;
    let signal;
    h.context.respond = (_path, options) => new Promise((_resolve, reject) => {
      signal = options.signal;
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    const stalled = h.context.loadPublicConfig();
    const deadline = [...h.timers.values()].find(timer => timer.delay === 10000);
    assert.ok(deadline, "Configuration loading has a finite deadline");
    deadline.callback();
    await stalled;
    assert.equal(signal.aborted, true);
    assert.equal(retry.hidden, false);
    assert.equal(retry.disabled, false);
    assert.match(h.node("onboardingStatus").textContent, /too long.*Try again/);
    h.context.respond = async () => new Response("Unavailable", { status: 503 });
    await retry.events.get("click")();
    assert.equal(retry.hidden, false, "Another failed retry remains recoverable");
    h.context.respond = async () => ({ ...config, newAccountsAvailable: false });
    h.context.document.activeElement = retry;
    await retry.events.get("click")();
    assert.equal(h.node("googleLogin").hidden, true, "Retry does not bypass signup capacity");
    assert.equal(h.node("onboardingStatus").focusCount, 1);
    assert.equal(retry.hidden, true);
    assert.equal(h.requests.length, 3);
  }
  const acceptedVideoTypes = {
    "video/mp4": [".m4v", ".mov", ".mp4"], "video/quicktime": [".mov"],
    "video/x-msvideo": [".avi"], "video/x-matroska": [".mkv"],
  };
  for (const type of ["video/webm", "image/png", "application/octet-stream"]) {
    const h = harness();
    h.state.config.acceptedVideoTypes = acceptedVideoTypes;
    const file = new File(["unsupported contents"], "capture.webm", { type });
    h.select(file);
    assert.equal(h.state.captureCheck.status, "invalid", "Reject a published unsupported type before transfer");
    assert.equal(h.node("video").getAttribute("aria-invalid"), "true");
    assert.match(h.node("captureMessage").textContent, /file type is not supported/);
    assert.match(h.node("captureMessage").textContent, /\.mp4/);
    assert.equal(h.node("researchButton").disabled, true);
    assert.equal(h.node("capturePreviewPanel").hidden, true);
    assert.equal(h.videos.length, 0, "No metadata probe for a known unsupported type");
    await h.submit();
    assert.equal(h.requests.length, 0, "No preflight, upload, or reconstruction request");
    const replacement = h.select(new File(["supported contents"], "replacement.mp4", { type: "video/mp4" }));
    replacement.duration = 5; replacement.onloadedmetadata();
    assert.equal(h.state.captureCheck.status, "valid");
    assert.equal(h.node("video").hasAttribute("aria-invalid"), false);
    assert.equal(h.node("researchButton").disabled, false);
    assert.match(h.node("captureMessage").textContent, /ready to upload/);
  }
  for (const [name, type, expectedType, suppliedTypes] of [
    ["room.mp4", "", "video/mp4", acceptedVideoTypes],
    ["room.M4V", "", "video/mp4", acceptedVideoTypes],
    ["room.mov", "", "video/mp4", acceptedVideoTypes],
    ["room.avi", "", "video/x-msvideo", acceptedVideoTypes],
    ["room.mkv", "", "video/x-matroska", acceptedVideoTypes],
    ["room.mp4. ", "", "video/mp4", acceptedVideoTypes],
    ["room.mp4\u0085", "", "video/mp4", acceptedVideoTypes],
    ["room.mp4\u001c", "", "video/mp4", acceptedVideoTypes],
    ["a".repeat(130) + ".MP4", "", "video/mp4", acceptedVideoTypes],
    ["... ", "", "video/mp4", acceptedVideoTypes],
    ["room.webm", "", "", undefined],
    ["room.mp4", "video/webm", "video/webm", undefined],
    ["room.mp4", "video/webm", "video/webm", {}],
    ["room.mov", "video/mp4;codecs=avc1", "video/mp4;codecs=avc1", acceptedVideoTypes],
    ["room.mov", "video/quicktime", "video/quicktime", acceptedVideoTypes],
    ["room.mp4", "", "", undefined],
    ["room.mp4", "", "", {}],
  ]) {
    const h = harness(), file = new File(["exact video bytes"], name, { type });
    h.state.config.acceptedVideoTypes = suppliedTypes;
    let uploadEntries, pendingFile;
    h.context.respond = async (path, options) => {
      if (path === "/api/me") return account("available");
      assert.equal(path, "/api/assets");
      uploadEntries = options.body.entries;
      pendingFile = h.state.pendingUpload.file;
      return new Response("Fixture stops after checking the upload", { status: 415 });
    };
    h.select(file).onerror();
    await h.submit();
    const [[field, content, filename]] = uploadEntries;
    assert.equal(field, "file");
    assert.equal(filename ?? content.name, name, "Preserve the original filename in multipart");
    assert.equal(content.type, expectedType, name);
    assert.equal(await content.text(), await file.text(), "Preserve the video bytes");
    assert.equal(pendingFile, file, "Receipt state uses the selected File");
    if (expectedType === type) assert.equal(content, file);
    assert.equal(h.requests.filter(r => r.path === "/api/assets" && r.method === "POST").length, 1);
  }
  for (const [name, type, suppliedTypes] of [
    ["room.webm", "", acceptedVideoTypes], ["mp4", "", acceptedVideoTypes],
    [".mp4", "", acceptedVideoTypes], ["room.mp4.exe", "video/mp4", acceptedVideoTypes],
    ["room.avi", "video/mp4", acceptedVideoTypes], ["room.mp4", "video/quicktime", acceptedVideoTypes],
    ["a".repeat(116) + ".mp4.exe", "video/mp4", acceptedVideoTypes],
    ["room.mp4\ufeff", "video/mp4", acceptedVideoTypes],
    ["room.mp4", "", { "video/quicktime": [".mov"] }],
  ]) {
    const h = harness(); h.state.config.acceptedVideoTypes = suppliedTypes;
    h.select(new File(["video"], name, { type }));
    assert.equal(h.state.captureCheck.status, "invalid", name);
    assert.match(h.node("captureMessage").textContent, /filename is not supported.*ending in/);
    assert.equal(h.node("video").getAttribute("aria-invalid"), "true");
    assert.equal(h.node("researchButton").disabled, true);
    assert.equal(h.node("capturePreviewPanel").hidden, true);
    assert.equal(h.videos.length, 0, "No metadata probe for a server-rejected filename");
    await h.submit();
    assert.equal(h.requests.length, 0, "No preflight or transfer for a rejected filename");
    const replacement = h.select(new File(["video"], "replacement.mov", { type: "video/quicktime" }));
    replacement.duration = 5; replacement.onloadedmetadata();
    assert.equal(h.state.captureCheck.status, "valid");
    assert.equal(h.node("video").hasAttribute("aria-invalid"), false);
    assert.equal(h.node("researchButton").disabled, false);
  }
  for (const stage of ["upload", "research"]) for (const type of ["video/webm", "video/mp4", ""]) {
    const h = harness(), file = new File(["video"], "capture.webm", { type });
    h.context.respond = async path => {
      if (path === "/api/me") return account("available");
      if (path === "/api/assets") return stage === "upload"
        ? new Response("Upload acknowledgement lost", { status: 500 }) : { id: "accepted-upload" };
      if (path === "/api/jobs/research") return new Response("Queue acknowledgement lost", { status: 500 });
      if (path === `/api/submissions/${stage}`) return new Response("Not confirmed", { status: 404 });
      assert.fail(`Unexpected receipt request: ${path}`);
    };
    h.select(file).onerror(); await h.submit();
    const field = stage === "upload" ? "pendingUpload" : "pendingResearch", receipt = h.state[field];
    assert.ok(receipt, "Retain an unconfirmed submission made before the format list was available");
    h.state.config.acceptedVideoTypes = acceptedVideoTypes;
    h.context.validateSelectedCapture();
    assert.equal(h.state.captureCheck.status, "invalid");
    assert.equal(h.state[field], receipt);
    assert.equal(h.node("researchButton").disabled, false, "Local format validation must not block receipt recovery");
    const count = h.requests.length;
    await h.submit();
    const checks = h.requests.slice(count);
    assert.equal(checks[0].path, `/api/submissions/${stage}`);
    assert.ok(checks.every(r => r.method === "GET"), "Recovery does not retransmit the video or create another scene");
    assert.equal(h.state[field], receipt, "An unconfirmed status check retains the original receipt");
  }
  const receiptStorageKey = "wayline-pending-research-v1";
  const marker = "a".repeat(64);
  const receiptRecord = { version: 1, principal: marker, key: "original-queue-key" };
  const reloadHarness = (storage, gate = "available") => {
    const h = harness("#scenes", storage);
    h.context.principalMarker = marker;
    h.context.engineResponse = async () => engines(gate === "available");
    h.context.respond = async path => {
      if (path === "/api/me") return account(gate);
      if (path.startsWith("/api/jobs?")) return { jobs: [], nextCursor: null };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      if (path.startsWith("/api/shares?")) return { shares: [], nextCursor: null };
      assert.fail(`Unexpected reload request: ${path}`);
    };
    return h;
  };
  for (const gate of ["available", "used"]) {
    for (const outcome of ["found", "refresh-failed", "missing", "failed", "session", "capture", "unauthorized"]) {
      const storage = new Map(), initial = harness("", storage);
      initial.state.principalMarker = marker;
      initial.context.crypto.randomUUID = () => "original-queue-key";
      let savedBeforePost = false;
      initial.context.respond = async path => {
        if (path === "/api/me") return account("available");
        if (path === "/api/assets") return { id: "accepted-upload" };
        if (path === "/api/jobs/research") {
          savedBeforePost = storage.get(receiptStorageKey) === JSON.stringify(receiptRecord);
          return new Response("Lost queue acknowledgement", { status: 500 });
        }
        if (path === "/api/submissions/research") return new Response("Pending", { status: 404 });
        assert.fail(`Unexpected initial request: ${path}`);
      };
      initial.select().onerror(); await initial.submit();
      assert.ok(savedBeforePost, "Save the queue receipt before sending, so an in-flight reload is recoverable");
      assert.deepEqual(JSON.parse(storage.get(receiptStorageKey)), receiptRecord,
        "Persist only version, account marker and request identity, never video, filename or credentials");
      const h = reloadHarness(storage, gate), lookup = deferred();
      await h.context.initialize();
      assert.equal(h.node("video").files.length, 0);
      assert.equal(h.node("createDialog").open, true, "Reload should expose the retained status action");
      assert.equal(h.node("researchButton").textContent, "Check scene status");
      assert.equal(h.node("video").required, false);
      assert.equal(h.node("researchButton").formNoValidate, true);
      assert.equal(h.node("researchButton").disabled, false);
      assert.match(h.node("researchMessage").textContent, /Check scene status/);
      const before = h.requests.length;
      const standard = h.context.respond;
      h.context.respond = async (path, options) => {
        if (path === "/api/submissions/research") {
          assert.equal(options.method, "GET");
          assert.equal(options.headers.get("Idempotency-Key"), receiptRecord.key);
          return lookup.promise;
        }
        if (path.startsWith("/api/jobs?") && outcome === "refresh-failed") return new Response("Unavailable", { status: 503 });
        return standard(path, options);
      };
      const checking = h.submit(); await new Promise(setImmediate);
      await h.submit();
      assert.equal(h.requests.filter(r => r.path === "/api/submissions/research").length, 1);
      assert.ok([...h.timers.values()].some(timer => timer.delay === 10000));
      if (outcome === "session") h.context.showLogin();
      if (outcome === "capture") h.select({ name: "another.mp4", size: 1024 }).onerror();
      lookup.resolve(["missing", "failed", "unauthorized"].includes(outcome)
        ? new Response("Not confirmed", { status: { missing: 404, failed: 503, unauthorized: 401 }[outcome] }) : { id: "recovered-after-reload" });
      await checking;
      assert.ok(h.requests.slice(before).every(r => r.method === "GET"));
      assert.equal(h.submissionTimings.length, 0);
      if (["found", "refresh-failed"].includes(outcome)) {
        assert.equal(h.context.location.hash, "#scene=recovered-after-reload");
        assert.equal(h.node("createDialog").open, false);
        assert.equal(storage.has(receiptStorageKey), false);
      } else if (["missing", "failed"].includes(outcome)) {
        assert.equal(h.node("researchButton").textContent, "Check scene status");
        assert.deepEqual(JSON.parse(storage.get(receiptStorageKey)), receiptRecord);
        const again = reloadHarness(storage, gate); await again.context.initialize();
        assert.equal(again.node("researchButton").textContent, "Check scene status");
      } else {
        assert.equal(storage.has(receiptStorageKey), false);
        assert.equal(h.state.pendingResearch, null);
        assert.equal(h.state.selectedId, null);
      }
    }
  }
  for (const invalid of ["{", "null", JSON.stringify({ ...receiptRecord, version: 2 }),
    JSON.stringify({ ...receiptRecord, principal: "another-account" }),
    JSON.stringify({ ...receiptRecord, key: "short" }), JSON.stringify({ ...receiptRecord, key: "x".repeat(201) }),
    JSON.stringify({ ...receiptRecord, key: "invalid\\header" }), JSON.stringify({ ...receiptRecord, key: null })]) {
    const storage = new Map([[receiptStorageKey, invalid]]), h = reloadHarness(storage);
    await h.context.initialize();
    assert.equal(h.state.pendingResearch, null);
    assert.equal(storage.has(receiptStorageKey), false);
    assert.equal(h.node("researchButton").textContent, "Create scene");
    assert.ok(h.requests.every(r => r.method === "GET" && !r.path.startsWith("/api/submissions/")));
  }
  for (const failure of ["network", "unauthorized", "no-marker", "storage-unavailable"]) {
    const storage = new Map([[receiptStorageKey, JSON.stringify(receiptRecord)]]), h = reloadHarness(storage);
    const standard = h.context.respond;
    if (failure === "no-marker") h.context.principalMarker = "";
    if (failure === "storage-unavailable") h.context.sessionStorage.getItem = () => { throw new Error("Storage blocked"); };
    h.context.respond = async (path, options) => {
      if (path === "/api/me" && failure === "network") throw new TypeError("Offline");
      if (path === "/api/me" && failure === "unauthorized") return new Response("Signed out", { status: 401 });
      return standard(path, options);
    };
    await h.context.initialize();
    assert.equal(h.state.pendingResearch, null);
    assert.equal(h.node("researchButton").textContent, "Create scene");
    if (failure === "network") {
      assert.equal(h.node("startupNotice").hidden, false);
      assert.deepEqual(JSON.parse(storage.get(receiptStorageKey)), receiptRecord,
        "A transient startup failure must not erase the unconfirmed operation");
      h.context.respond = standard;
      await h.context.initialize();
      assert.equal(h.node("startupNotice").hidden, true);
      assert.equal(h.node("researchButton").textContent, "Check scene status");
    } else assert.equal(storage.has(receiptStorageKey), false);
  }
  for (const outcome of ["accepted", "rejected", "storage-unavailable"]) {
    const storage = new Map(), h = harness("", storage);
    h.state.principalMarker = marker;
    if (outcome === "storage-unavailable") {
      h.context.sessionStorage.setItem = () => { throw new Error("Storage full"); };
      h.context.sessionStorage.removeItem = () => { throw new Error("Storage blocked"); };
    }
    h.context.respond = async (path, options) => {
      if (path === "/api/me") return account("available");
      if (path === "/api/assets") return { id: "saved-upload" };
      if (path === "/api/jobs/research") return outcome === "accepted" ? { id: "accepted-scene" }
        : new Response("Not acknowledged", { status: outcome === "rejected" ? 422 : 500 });
      if (path === "/api/submissions/research") return new Response("Pending", { status: 404 });
      if (path === "/api/assets/saved-upload" && options.method === "DELETE") return {};
      if (path.startsWith("/api/jobs?")) return { jobs: [], nextCursor: null };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      assert.fail(`Unexpected request: ${path}`);
    };
    h.select().onerror(); await h.submit();
    assert.equal(storage.has(receiptStorageKey), false);
    assert.equal(h.node("researchButton").textContent, outcome === "storage-unavailable" ? "Check scene status" : "Create scene");
    if (outcome === "accepted") assert.equal(h.context.location.hash, "#scene=accepted-scene");
    if (outcome === "rejected") assert.ok(h.requests.some(r => r.method === "DELETE"));
  }
  const uploadStorageKey = "wayline-pending-upload-v1";
  const uploadRecord = { version: 1, principal: marker, key: "original-upload-key" };
  for (const gate of ["available", "used"]) {
    for (const outcome of ["found", "queue-rejected", "queue-uncertain", "missing", "failed", "session", "capture", "unauthorized"]) {
      const storage = new Map(), initial = harness("", storage);
      initial.state.principalMarker = marker;
      initial.context.crypto.randomUUID = () => uploadRecord.key;
      let savedBeforePost = false;
      initial.context.respond = async path => {
        if (path === "/api/me") return account("available");
        if (path === "/api/assets") {
          savedBeforePost = storage.get(uploadStorageKey) === JSON.stringify(uploadRecord);
          return new Response("Lost acknowledgement", { status: 500 });
        }
        if (path === "/api/submissions/upload") return new Response("Pending", { status: 404 });
        assert.fail(`Unexpected initial upload request: ${path}`);
      };
      initial.select().onerror(); await initial.submit();
      assert.ok(savedBeforePost, "Save the upload receipt before transfer, so an in-flight reload is recoverable");
      assert.deepEqual(JSON.parse(storage.get(uploadStorageKey)), uploadRecord,
        "Store receipt identity only, never file metadata, bytes, assets or credentials");
      const h = reloadHarness(storage, gate), lookup = deferred();
      await h.context.initialize();
      assert.equal(h.node("video").files.length, 0);
      assert.equal(h.node("createDialog").open, true);
      assert.equal(h.node("researchButton").textContent, "Check upload status");
      assert.equal(h.node("video").required, false);
      assert.equal(h.node("researchButton").formNoValidate, true);
      assert.equal(h.node("researchButton").disabled, false);
      const standard = h.context.respond, before = h.requests.length;
      let canQueue = gate === "available";
      h.context.engineResponse = async () => engines(canQueue);
      h.context.respond = async (path, options) => {
        if (path === "/api/me") return account(canQueue ? "available" : "used");
        if (path === "/api/submissions/upload") {
          assert.equal(options.headers.get("Idempotency-Key"), uploadRecord.key);
          return lookup.promise;
        }
        if (path === "/api/jobs/research") {
          assert.ok(canQueue);
          assert.equal(JSON.parse(options.body).assetId, "recovered-upload");
          assert.equal(options.headers.get("Idempotency-Key"), uploadRecord.key);
          assert.ok(storage.has(receiptStorageKey), "Persist queue identity before the queue POST");
          assert.equal(storage.has(uploadStorageKey), false, "Queue identity supersedes upload recovery");
          return outcome === "found" ? { id: "recovered-upload-scene" }
            : new Response("Not acknowledged", { status: outcome === "queue-rejected" ? 422 : 500 });
        }
        if (path === "/api/submissions/research") return new Response("Pending", { status: 404 });
        if (path === "/api/assets/recovered-upload" && options.method === "DELETE") {
          assert.equal(outcome, "queue-rejected"); return {};
        }
        return standard(path, options);
      };
      const checking = h.submit(); await new Promise(setImmediate);
      await h.submit();
      assert.equal(h.requests.filter(r => r.path === "/api/submissions/upload").length, 1);
      assert.ok([...h.timers.values()].some(timer => timer.delay === 10000));
      if (outcome === "session") h.context.showLogin();
      if (outcome === "capture") h.select({ name: "another.mp4", size: 1024 }).onerror();
      lookup.resolve(["missing", "failed", "unauthorized"].includes(outcome)
        ? new Response("Not confirmed", { status: { missing: 404, failed: 503, unauthorized: 401 }[outcome] })
        : { id: "recovered-upload" });
      await checking;
      assert.ok(h.requests.slice(before).every(r => r.method === "GET"));
      assert.equal(h.submissionTimings.length, 0, "Status checks cannot submit or emit new submission timing");
      if (["found", "queue-rejected", "queue-uncertain"].includes(outcome)) {
        assert.equal(h.node("researchButton").textContent, "Create scene");
        assert.equal(h.node("researchButton").disabled, gate !== "available");
        assert.equal(h.node("video").required, false);
        assert.equal(h.node("researchButton").formNoValidate, false, "Creating a scene still validates settings");
        assert.deepEqual(JSON.parse(storage.get(uploadStorageKey)), uploadRecord);
        const again = reloadHarness(storage, gate); await again.context.initialize();
        assert.equal(again.node("researchButton").textContent, "Check upload status",
          "Another reload must revalidate the upload receipt before creating a scene");
        canQueue = false; await h.submit();
        assert.equal(h.requests.some(r => r.path === "/api/jobs/research"), false);
        assert.equal(h.state.pendingUpload.asset.id, "recovered-upload");
        canQueue = true; await h.context.refreshAccount({ fresh: true });
        await h.submit();
        assert.equal(h.requests.some(r => r.path === "/api/assets" && r.method === "POST"), false);
        assert.equal(h.requests.filter(r => r.path === "/api/jobs/research").length, 1);
        assert.equal(storage.has(uploadStorageKey), false);
        assert.equal(storage.has(receiptStorageKey), outcome === "queue-uncertain");
        assert.equal(h.requests.some(r => r.method === "DELETE"), outcome === "queue-rejected");
        if (outcome === "found") {
          assert.equal(h.context.location.hash, "#scene=recovered-upload-scene");
          assert.equal(h.node("createDialog").open, false);
          assert.equal(h.state.submissionTiming.uploadRequestSeconds, null);
        }
      } else if (["missing", "failed"].includes(outcome)) {
        assert.equal(h.node("researchButton").textContent, "Check upload status");
        const again = reloadHarness(storage, gate); await again.context.initialize();
        assert.equal(again.node("researchButton").textContent, "Check upload status");
      } else {
        assert.equal(storage.has(uploadStorageKey), false);
        assert.equal(h.state.pendingUpload, null);
        assert.equal(h.state.selectedId, null);
      }
    }
  }
  for (const invalid of ["{", "null", JSON.stringify({ ...uploadRecord, version: 2 }),
    JSON.stringify({ ...uploadRecord, principal: "another-account" }),
    JSON.stringify({ ...uploadRecord, key: "short" }), JSON.stringify({ ...uploadRecord, key: "x".repeat(201) }),
    JSON.stringify({ ...uploadRecord, key: "invalid\\header" }), JSON.stringify({ ...uploadRecord, key: null })]) {
    const storage = new Map([[uploadStorageKey, invalid]]), h = reloadHarness(storage);
    await h.context.initialize();
    assert.equal(h.state.pendingUpload, null);
    assert.equal(storage.has(uploadStorageKey), false);
    assert.ok(h.requests.every(r => r.method === "GET" && !r.path.startsWith("/api/submissions/")));
  }
  for (const failure of ["network", "unauthorized", "no-marker", "storage-unavailable"]) {
    const storage = new Map([[uploadStorageKey, JSON.stringify(uploadRecord)]]), h = reloadHarness(storage);
    const standard = h.context.respond;
    if (failure === "no-marker") h.context.principalMarker = "";
    if (failure === "storage-unavailable") h.context.sessionStorage.getItem = () => { throw new Error("Storage blocked"); };
    h.context.respond = async (path, options) => {
      if (path === "/api/me" && failure === "network") throw new TypeError("Offline");
      if (path === "/api/me" && failure === "unauthorized") return new Response("Signed out", { status: 401 });
      return standard(path, options);
    };
    await h.context.initialize();
    assert.equal(h.state.pendingUpload, null);
    if (failure === "network") {
      assert.deepEqual(JSON.parse(storage.get(uploadStorageKey)), uploadRecord);
      h.context.respond = standard;
      await h.context.initialize();
      assert.equal(h.node("researchButton").textContent, "Check upload status");
    } else assert.equal(storage.has(uploadStorageKey), false);
  }
  for (const outcome of ["accepted", "rejected", "storage-unavailable"]) {
    const storage = new Map(), h = reloadHarness(storage);
    await h.context.initialize();
    if (outcome === "storage-unavailable") h.context.sessionStorage.setItem = () => { throw new Error("Storage full"); };
    const standard = h.context.respond;
    h.context.respond = async (path, options) => {
      if (path === "/api/assets") return outcome === "accepted" ? { id: "saved-upload" }
        : new Response("Not acknowledged", { status: outcome === "rejected" ? 422 : 500 });
      if (path === "/api/submissions/upload") return new Response("Pending", { status: 404 });
      if (path === "/api/jobs/research") return { id: "saved-scene" };
      return standard(path, options);
    };
    h.select().onerror(); await h.submit();
    assert.equal(storage.has(uploadStorageKey), false);
    assert.equal(h.node("researchButton").textContent, outcome === "storage-unavailable" ? "Check upload status" : "Create scene");
  }
  {
    // A crash between persisting the queue identity and removing the upload must not restore both.
    const storage = new Map([[uploadStorageKey, JSON.stringify(uploadRecord)], [receiptStorageKey, JSON.stringify(receiptRecord)]]);
    const h = reloadHarness(storage); await h.context.initialize();
    assert.equal(h.node("researchButton").textContent, "Check scene status");
    assert.equal(h.state.pendingUpload, null);
    assert.equal(storage.has(uploadStorageKey), false);
  }
  for (const gate of ["available", "used"]) {
    for (const mode of ["same-page", "reload"]) {
      for (const linkedJobCount of [1, 2]) {
        const storage = new Map([[uploadStorageKey, JSON.stringify(uploadRecord)]]), h = reloadHarness(storage, gate);
        await h.context.initialize();
        if (mode === "same-page") {
          const file = { name: "original.mp4", size: 1024 };
          h.node("video").files = [file]; h.state.pendingUpload.file = file;
          h.context.validateSelectedCapture(); h.videos.at(-1).onerror();
        }
        const standard = h.context.respond;
        h.context.respond = (path, options) => path === "/api/submissions/upload"
          ? { id: "already-used-upload", linkedJobCount } : standard(path, options);
        await h.submit();
        assert.equal(h.node("researchButton").textContent, "Already submitted",
          "A retained scene's upload must not be offered as another scene submission");
        assert.equal(h.node("researchButton").disabled, true);
        assert.match(h.node("researchMessage").textContent, /already.*scene.*Refresh scenes/);
        h.context.validateSelectedCapture(); if (mode === "same-page") h.videos.at(-1).onerror();
        h.node("createDialog").close(); await new Promise(setImmediate);
        h.context.openCreateScene({ refresh: false });
        assert.equal(h.node("researchButton").disabled, true);
        assert.match(h.node("researchMessage").textContent, /already.*scene.*Refresh scenes/);
        await h.submit();
        assert.ok(h.requests.every(r => r.method === "GET"));
        assert.equal(h.submissionTimings.length, 0);
        assert.deepEqual(JSON.parse(storage.get(uploadStorageKey)), uploadRecord);
        h.select({ name: "another.mp4", size: 1024 }).onerror();
        assert.equal(h.state.pendingUpload, null);
        assert.equal(storage.has(uploadStorageKey), false);
      }
    }
  }
  for (const mode of ["same-page", "reload"]) {
    for (const outcome of ["linked", "unlinked", "missing", "failed", "session", "capture", "unauthorized"]) {
      const storage = new Map([[uploadStorageKey, JSON.stringify(uploadRecord)]]), h = reloadHarness(storage), lookup = deferred();
      await h.context.initialize();
      if (mode === "same-page") {
        const file = { name: "original.mp4", size: 1024 };
        h.node("video").files = [file]; h.state.pendingUpload.file = file;
        h.context.validateSelectedCapture(); h.videos.at(-1).onerror();
      }
      let lookups = 0;
      const standard = h.context.respond;
      h.context.respond = (path, options) => {
        if (path === "/api/submissions/upload") {
          assert.equal(options.headers.get("Idempotency-Key"), uploadRecord.key);
          lookups++;
          return lookups === 1 ? { id: "recovered-upload", linkedJobCount: 0 } : lookup.promise;
        }
        if (path === "/api/jobs/research") {
          assert.equal(outcome, "unlinked");
          assert.equal(JSON.parse(options.body).assetId, "recovered-upload");
          return { id: "created-once" };
        }
        return standard(path, options);
      };
      await h.submit();
      assert.equal(h.node("researchButton").disabled, false);
      const count = h.requests.length, creating = h.submit(); await new Promise(setImmediate);
      assert.equal(lookups, 2, "Revalidate the receipt before reusing an upload confirmed earlier");
      assert.ok([...h.timers.values()].some(t => t.delay === 10000));
      await h.submit(); assert.equal(lookups, 2);
      if (outcome === "session") h.context.showLogin();
      if (outcome === "capture") h.select({ name: "another.mp4", size: 1024 }).onerror();
      lookup.resolve(["missing", "failed", "unauthorized"].includes(outcome)
        ? new Response("Unavailable", { status: { missing: 404, failed: 503, unauthorized: 401 }[outcome] })
        : { id: "recovered-upload", linkedJobCount: outcome === "linked" ? 1 : 0 });
      await creating;
      assert.equal(h.requests.some(r => r.method === "DELETE"), false, "Do not delete a linked, expired or uncertain upload");
      if (outcome === "unlinked") {
        assert.equal(h.context.location.hash, "#scene=created-once");
        assert.equal(h.requests.filter(r => r.method === "POST").length, 1);
        assert.equal(h.state.submissionTiming.uploadRequestSeconds, null);
      } else {
        assert.ok(h.requests.slice(count).every(r => r.method === "GET"));
        if (outcome === "linked") {
          assert.equal(h.node("researchButton").textContent, "Already submitted");
          assert.equal(h.node("researchButton").disabled, true);
          assert.equal(h.state.submissionTiming.outcome, "blocked");
        } else if (["missing", "failed"].includes(outcome)) {
          assert.equal(h.node("researchButton").textContent, "Check upload status");
          assert.equal(h.state.pendingUpload.asset, null);
          assert.deepEqual(JSON.parse(storage.get(uploadStorageKey)), uploadRecord);
        } else assert.equal(h.state.pendingUpload, null);
      }
    }
  }
  {
    const h = reloadHarness(new Map()); await h.context.initialize();
    const standard = h.context.respond;
    h.context.respond = (path, options) => {
      if (path === "/api/assets") return new Response("Lost upload response", { status: 500 });
      if (path === "/api/submissions/upload") return { id: "already-used-upload", linkedJobCount: 1 };
      return standard(path, options);
    };
    h.select().onerror(); await h.submit();
    assert.equal(h.node("researchButton").textContent, "Already submitted");
    assert.equal(h.node("researchButton").disabled, true);
    assert.ok(h.requests.every(r => r.method === "GET" || (r.path === "/api/assets" && r.method === "POST")));
    assert.equal(h.state.submissionTiming.outcome, "blocked");
  }
  for (const outcome of ["matching", "different", "missing", "failed", "session", "capture"]) {
    const tabs = [0, 1].map(() => reloadHarness(new Map([[uploadStorageKey, JSON.stringify(uploadRecord)]])));
    const accepted = new Map(), bothQueued = deferred();
    let posts = 0, receiptGets = 0;
    for (const [index, h] of tabs.entries()) {
      h.context.crypto.randomUUID = () => `tab-${index}-new-request`;
      const standard = h.context.respond;
      h.context.respond = async (path, options) => {
        if (path === "/api/submissions/upload") return { id: "shared-upload", linkedJobCount: 0 };
        if (path === "/api/jobs/research") {
          const key = options.headers.get("Idempotency-Key"), body = options.body;
          posts++;
          const prior = accepted.get(key);
          if (!prior) accepted.set(key, { body, id: `accepted-${accepted.size}` });
          if (posts === 2) bothQueued.resolve();
          await bothQueued.promise;
          if (prior && prior.body !== body) return new Response(JSON.stringify({
            detail: "Different request", code: "idempotency_conflict",
          }), { status: 409 });
          return { id: accepted.get(key).id };
        }
        if (path === "/api/submissions/research") {
          receiptGets++;
          assert.equal(options.headers.get("Idempotency-Key"), uploadRecord.key);
          if (outcome === "session") h.context.showLogin();
          if (outcome === "capture") h.select({ name: "next.mp4", size: 1024 }).onerror();
          if (["missing", "failed"].includes(outcome)) return new Response("Unconfirmed", { status: outcome === "missing" ? 404 : 503 });
          return { id: "accepted-0" };
        }
        return standard(path, options);
      };
      await h.context.initialize(); await h.submit();
      if (index === 1 && outcome !== "matching") h.node("frameLimit").value = "24";
    }
    await Promise.all(tabs.map(h => h.submit()));
    assert.equal(accepted.size, 1, "Tabs sharing an upload receipt must share a single scene operation");
    assert.equal(posts, 2);
    for (const h of tabs) {
      assert.ok(h.requests.every(r => r.method !== "DELETE" && r.path !== "/api/assets"));
      assert.equal(h.requests.find(r => r.path === "/api/jobs/research").options.headers.get("Idempotency-Key"), uploadRecord.key);
    }
    assert.equal(tabs[0].context.location.hash, "#scene=accepted-0");
    assert.equal(receiptGets, outcome === "matching" ? 0 : 1);
    if (["matching", "different"].includes(outcome)) {
      assert.equal(tabs[1].context.location.hash, "#scene=accepted-0");
      assert.equal(tabs[1].state.pendingResearch, null);
      if (outcome === "different") assert.match(tabs[1].node("toast").textContent, /existing scene.*settings were not applied/);
    } else if (["missing", "failed"].includes(outcome)) {
      assert.equal(tabs[1].node("researchButton").textContent, "Check scene status");
      assert.equal(tabs[1].state.pendingResearch.headers["Idempotency-Key"], uploadRecord.key);
    } else assert.equal(tabs[1].state.pendingResearch, null);
  }
  {
    const h = reloadHarness(new Map()); await h.context.initialize();
    let nextKey = 0, uploadedKey;
    h.context.crypto.randomUUID = () => `fresh-operation-${++nextKey}`;
    const standard = h.context.respond;
    h.context.respond = (path, options) => {
      if (path === "/api/assets") { uploadedKey = options.headers.get("Idempotency-Key"); return { id: "fresh-upload", linkedJobCount: 0 }; }
      if (path === "/api/jobs/research") {
        assert.equal(options.headers.get("Idempotency-Key"), uploadedKey, "Initial creation also uses the upload identity");
        return { id: "fresh-scene" };
      }
      return standard(path, options);
    };
    h.select().onerror(); await h.submit();
    assert.equal(h.context.location.hash, "#scene=fresh-scene");
  }
  // Private navigation must survive reload without depending on a loaded library page.
  const navigationJobs = Array.from({ length: 30 }, (_, i) => ({ id: `nav-${i}`, displayName: `Scene ${i}`,
    state: "ready", stage: "ready", progress: 1, provenance: {}, createdAt: 100 - i, artifacts: [] }));
  navigationJobs[29].id = "private / scene&30";
  const navigationHarness = (hash = "") => {
    const h = harness(hash);
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.respond = async path => {
      if (path === "/api/me") return account("available");
      if (path.startsWith("/api/jobs?")) return { jobs: navigationJobs.slice(0, 25), nextCursor: "page-two" };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      if (path.startsWith("/api/shares?")) return { shares: [], nextCursor: null };
      const job = navigationJobs.find(item => path === `/api/jobs/${encodeURIComponent(item.id)}`);
      return job || new Response(JSON.stringify({ detail: "Scene unavailable" }), { status: 404 });
    };
    return h;
  };
  for (const endpoint of ["account", "engines"]) {
    for (const failure of ["gateway", "network", "body"]) {
      const h = navigationHarness("#scene=nav-1");
      h.state.principal = ""; // Fresh page: no account has been verified yet.
      const standard = h.context.respond, engine = h.context.engineResponse;
      const fail = async () => {
        if (failure === "network") throw new TypeError("Connection lost");
        return new Response(failure === "body" ? "{" : "Gateway error", { status: failure === "body" ? 200 : 502 });
      };
      if (endpoint === "engines") h.context.engineResponse = fail;
      else h.context.respond = path => path === "/api/me" ? fail() : standard(path);
      await h.context.initialize();
      assert.equal(h.node("startupNotice").hidden, false, `${endpoint} ${failure} is visible`);
      assert.equal(h.node("appView").hidden, true, "No private workspace is shown before both checks succeed");
      assert.equal(h.context.location.hash, "#scene=nav-1");
      assert.ok(h.requests.every(r => ["/api/me", "/api/engines"].includes(r.path) && r.method === "GET"));
      let reloads = 0;
      h.context.location.reload = () => { reloads++; };
      await h.node("reloadWorkspaceButton").events.get("click")();
      assert.equal(reloads, 1);
      assert.equal(h.context.location.hash, "#scene=nav-1", "Reload retains the private bookmark");
      h.context.respond = standard; h.context.engineResponse = engine;
      await h.context.initialize();
      assert.equal(h.node("startupNotice").hidden, true);
      assert.equal(h.node("appView").hidden, false);
      assert.equal(h.state.selectedId, "nav-1");
    }
  }
  {
    const h = navigationHarness("#scene=nav-1"), standard = h.context.respond;
    h.state.principal = "";
    h.context.respond = (path, options) => path === "/api/me"
      ? new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Timed out", "AbortError"))))
      : standard(path);
    const loading = h.context.initialize();
    [...h.timers.values()].find(timer => timer.delay === 60000).callback();
    await loading;
    assert.equal(h.node("startupNotice").hidden, false, "An expired account check offers recovery");
    assert.equal(h.context.location.hash, "#scene=nav-1");
  }
  for (const change of ["unauthorized", "signed-out", "new-session"]) {
    const h = navigationHarness("#scene=nav-1"), pending = deferred();
    h.context.respond = () => pending.promise;
    const loading = h.context.initialize();
    if (change !== "unauthorized") h.context.showLogin();
    if (change === "new-session") h.context.showApp(user, "new-csrf", allowance("available"));
    pending.resolve(change === "unauthorized" ? new Response("Signed out", { status: 401 }) : account("available"));
    await loading;
    assert.equal(h.node("startupNotice").hidden, true, "Stale startup errors and 401s do not show a misleading reload prompt");
    assert.equal(h.node("appView").hidden, change !== "new-session");
    if (change === "new-session") assert.equal(h.state.csrf, "new-csrf");
  }
  {
    const last = navigationJobs[29];
    const h = navigationHarness();
    await h.context.initialize();
    assert.equal(h.state.selectedId, navigationJobs[0].id, "A bare workspace still opens its newest scene");
    await h.context.selectJob(last.id);
    const bookmark = `#scene=${encodeURIComponent(last.id)}`;
    assert.equal(h.context.location.hash, bookmark);
    assert.equal(h.historyEntries.at(-1).method, "pushState");
    const reload = navigationHarness(bookmark);
    await reload.context.initialize();
    assert.equal(reload.state.selectedId, last.id);
    assert.equal(reload.node("detailTitle").textContent, last.displayName);
    assert.equal(reload.state.jobs.length, 26, "A confirmed off-page scene joins the list exactly once");
    assert.equal(reload.state.jobs.at(-1).id, last.id);
    assert.equal(reload.state.jobCursor, "page-two", "The bookmark doesn't consume or reset pagination");
    assert.equal(reload.historyEntries.length, 0, "Reload does not append another history entry");
    await reload.context.loadJobs();
    assert.equal(reload.context.location.hash, bookmark);
    assert.equal(reload.state.selectedId, last.id);
    assert.equal(reload.state.jobs.length, 26);
    assert.ok(reload.requests.every(request => request.method === "GET"));
  }
  {
    const h = navigationHarness();
    await h.context.initialize();
    await h.context.selectJob("nav-1");
    h.click({ workspaceHome: "" });
    assert.equal(h.context.location.hash, "#scenes");
    assert.equal(h.state.selectedId, null);
    const historyCount = h.historyEntries.length;
    h.context.location.hash = "#scene=nav-1"; // Back
    await h.windowEvents.get("popstate")();
    await h.windowEvents.get("hashchange")();
    assert.equal(h.node("detailTitle").textContent, "Scene 1");
    assert.equal(h.requests.filter(request => request.path === "/api/jobs/nav-1").length, 2,
      "Back issues one request even when the browser also sends hashchange");
    h.context.location.hash = "#scenes"; // Forward
    await h.windowEvents.get("popstate")();
    assert.equal(h.state.selectedId, null);
    assert.equal(h.node("jobDetail").hidden, true);
    assert.equal(h.historyEntries.length, historyCount, "History traversal never pushes another entry");
    const reload = navigationHarness("#scenes");
    await reload.context.initialize();
    assert.equal(reload.state.selectedId, null, "An explicit home bookmark must not open the newest scene");
    assert.equal(reload.requests.some(request => request.path.startsWith("/api/jobs/")), false);
  }
  for (const status of [404, 500]) {
    const h = navigationHarness("#scene=unavailable");
    const respond = h.context.respond;
    h.context.respond = path => path === "/api/jobs/unavailable"
      ? new Response(JSON.stringify({ detail: "Scene unavailable" }), { status }) : respond(path);
    await h.context.initialize();
    assert.equal(h.node("appView").hidden, false, "A scene request error does not sign out a valid session");
    assert.equal(h.node("jobDetail").hidden, true);
    assert.equal(h.node("createDialog").open, false);
    assert.equal(h.requests.some(request => request.path === "/api/jobs/nav-0"), false,
      "A missing or temporarily unavailable bookmark must never open an unrelated scene");
    assert.equal(h.state.selectedId, status === 404 ? null : "unavailable");
    assert.equal(h.context.location.hash, status === 404 ? "#scenes" : "#scene=unavailable");
    assert.match(h.node("toast").textContent, status === 404 ? /no longer available/ : /Scene unavailable/);
  }
  {
    const h = navigationHarness(), pending = deferred();
    await h.context.initialize();
    const respond = h.context.respond;
    h.context.respond = path => path === "/api/jobs/nav-1" ? pending.promise : respond(path);
    const first = h.context.selectJob("nav-1");
    assert.equal(h.node("jobDetail").hidden, true, "Changing URL immediately removes the previous scene's actions");
    await h.context.selectJob("nav-2");
    pending.resolve(navigationJobs[1]);
    await first;
    assert.equal(h.node("detailTitle").textContent, "Scene 2");
    assert.equal(h.context.location.hash, "#scene=nav-2");
    h.context.secureReset();
    assert.equal(h.context.location.hash, "#scenes", "Session reset drops the previous principal's route");
    assert.equal(h.state.selectedId, null);
    assert.equal(h.node("jobDetail").hidden, true);
  }
  {
    const h = navigationHarness("#scene=private");
    h.context.respond = async () => new Response(JSON.stringify({ detail: "Sign in required" }), { status: 401 });
    await h.context.initialize();
    assert.equal(h.node("appView").hidden, true);
    assert.equal(h.requests.some(request => request.path.startsWith("/api/jobs")), false,
      "A private fragment must never bypass account verification");
  }
  for (const status of [200, 404, 500]) {
    const h = harness();
    const scene = { id: "old-artifact", kind: "scene", filename: "old.glb", sizeBytes: 100,
      metadata: {}, viewUrl: "/old-scene", downloadUrl: "/old-download" };
    const jobs = Array.from({ length: 30 }, (_, i) => ({ id: `library-${i}`, displayName: `Scene ${i}`,
      state: "ready", stage: "ready", progress: 1, provenance: {}, createdAt: 100 - i, artifacts: [scene] }));
    jobs[28].id = "z-same-time";
    jobs[29].id = "a-same-time";
    jobs[29].createdAt = jobs[28].createdAt;
    const selected = jobs[29];
    let refreshing = false, loads = 0, destroyed = 0;
    h.context.window.PointCloudViewer = class {
      async load() { loads++; }
      destroy() { destroyed++; }
    };
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.state.jobs = [...jobs];
    h.state.selectedId = selected.id;
    h.state.selectedJobs = new Set([selected.id, jobs[28].id]);
    h.state.jobCursor = "previous-cursor";
    h.context.respond = async path => {
      if (path.startsWith("/api/jobs?")) {
        const laterPage = new URL(path, "https://example.test").searchParams.has("cursor");
        return { jobs: laterPage ? jobs.slice(25) : jobs.slice(0, 25), nextCursor: laterPage ? null : "refreshed-cursor" };
      }
      if (path === `/api/jobs/${selected.id}` && refreshing && status !== 200) {
        return new Response(JSON.stringify({ detail: "Detail unavailable" }), { status });
      }
      return jobs.find(job => path === `/api/jobs/${job.id}`);
    };
    await h.renderRealJobDetail();
    const viewer = h.state.viewer;
    refreshing = true;
    if (status === 500) await assert.rejects(h.context.loadJobs(), /Detail unavailable/);
    else await h.context.loadJobs();
    assert.equal(h.requests.at(-1).path, `/api/jobs/${selected.id}`,
      "A selected scene outside the first page must be checked through its authenticated details");
    assert.equal(h.state.jobCursor, "refreshed-cursor", "A full refresh still resets pagination to the fresh first page");
    assert.equal(h.state.selectedJobs.has(jobs[28].id), false, "Unselected older rows are not retained by a full refresh");
    if (status === 404) {
      assert.equal(h.state.selectedId, null);
      assert.equal(h.state.jobs.length, 25);
      assert.equal(h.state.selectedJobs.has(selected.id), false);
      assert.equal(destroyed, 1);
      assert.equal(h.node("downloadLink").href, "");
      assert.match(h.node("toast").textContent, /no longer available/);
      assert.equal(h.node("emptyTitle").focusCount, 1);
    } else {
      assert.equal(h.state.selectedId, selected.id);
      assert.equal(h.state.jobs.length, 26);
      assert.equal(h.state.selectedJobs.has(selected.id), true);
      assert.equal(h.state.viewer, viewer);
      assert.equal(loads, 1, "Refreshing the same artifact preserves the current view without another download");
      assert.equal(destroyed, 0);
      assert.equal(h.node("detailTitle").textContent, selected.displayName);
      assert.equal(h.node("downloadLink").href, scene.downloadUrl);
      assert.equal(h.node("toast").textContent, "", "Pagination is not announced as deletion");
    }
    if (status === 200) {
      await h.context.loadJobs({ append: true });
      assert.equal(h.state.jobs.length, 30);
      assert.equal(new Set(h.state.jobs.map(job => job.id)).size, 30, "Loading the next page deduplicates the retained selection");
      assert.deepEqual(Array.from(h.state.jobs, job => job.id), jobs.map(job => job.id),
        "Loading more places the retained selection in server order, including equal creation times");
      await h.context.loadJobs({ selectNewest: true });
      assert.equal(h.state.selectedId, jobs[0].id, "An explicit newest-scene request still changes selection");
      assert.equal(h.state.jobs.length, 25);
    }
    assert.ok(h.requests.every(request => request.method === "GET"));
  }
  {
    const h = harness(), list = deferred();
    const old = { id: "old-selection", state: "ready" }, current = { id: "current-selection", state: "ready" };
    h.state.jobs = [old, current];
    h.state.selectedId = old.id;
    h.context.respond = () => list.promise;
    const refresh = h.context.loadJobs();
    h.state.selectedId = current.id;
    list.resolve({ jobs: [], nextCursor: null });
    await refresh;
    assert.equal(h.state.selectedId, current.id, "Refresh retains the selection at response time, not its starting selection");
    assert.deepEqual(Array.from(h.state.jobs, job => job.id), [current.id]);
  }
  for (const target of ["/api/assets", "/api/jobs/research"]) {
    for (const failure of ["stream", "truncated", "gateway-502", "gateway-504"]) {
      const h = harness(), accepted = new Map();
      let attempts = 0, keys = 0;
      h.context.crypto.randomUUID = () => `submission-key-${++keys}`;
      h.context.respond = async (path, options) => {
        if (path === "/api/me") return account("available");
        if (path.startsWith("/api/jobs?")) return { jobs: [{ id: "accepted-job", state: "queued", createdAt: 1 }], nextCursor: null };
        if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
        assert.ok(["/api/assets", "/api/jobs/research"].includes(path), "Recovery must not delete accepted assets");
        const key = `${path}:${options.headers.get("Idempotency-Key")}`;
        if (!accepted.has(key)) accepted.set(key, { id: path === "/api/assets" ? "accepted-upload" : "accepted-job" });
        if (path === target && ++attempts === 1) {
          if (failure.startsWith("gateway-")) return new Response("Gateway could not deliver the response", {
            status: Number(failure.slice(-3)),
          });
          return new Response(failure === "truncated" ? '{"id":' : new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode('{"id":')); },
            pull(controller) { controller.error(new TypeError("Response connection interrupted")); },
          }), { status: 201 });
        }
        return accepted.get(key);
      };
      h.select().onerror();
      h.node("createDialog").showModal();
      const submitting = h.submit();
      await new Promise(setImmediate);
      const retry = [...h.timers.values()].find(timer => timer.delay === 250);
      assert.ok(retry, "A lost acknowledgement retries with the original request identity");
      assert.equal(h.state.uploading, true, "The form remains locked during reconciliation");
      retry.callback();
      await submitting;
      const replays = h.requests.filter(request => request.path === target);
      assert.equal(replays.length, 2);
      assert.equal(replays[0].options.headers.get("Idempotency-Key"), replays[1].options.headers.get("Idempotency-Key"));
      assert.equal(replays[0].options.body, replays[1].options.body, "Replay uses the exact original request body");
      assert.equal(keys, 1, "One identity shared by route-scoped upload and scene requests, including retries");
      assert.equal(accepted.size, 2, "Reconciliation creates one asset and one job");
      assert.equal(h.state.selectedId, "accepted-job");
      assert.equal(h.state.submissionTiming.outcome, "queued");
      assert.equal(h.submissionTimings.length, 1);
      assert.equal(h.node("createDialog").open, false);
      assert.equal(h.node("video").files.length, 0);
      assert.equal(h.node("researchButton").disabled, true);
    }
  }
  for (const stage of ["upload", "queue"]) {
    for (const [first, last] of [["gateway", 429], ["transport", 409], ["body", 503],
      ["pending", 429], ["pending", "pending"], ["gateway", "pending"]]) {
      for (const recovery of ["found", "missing", "failed", "session"]) {
        const h = harness(), lookup = deferred();
        const target = stage === "upload" ? "/api/assets" : "/api/jobs/research";
        const receipt = `/api/submissions/${stage === "upload" ? "upload" : "research"}`;
        let attempts = 0, originalKey, originalBody;
        h.context.respond = async (path, options) => {
          if (path === "/api/me") return account("available");
          if (path === target) {
            attempts++;
            if (attempts === 1) {
              originalKey = options.headers.get("Idempotency-Key"); originalBody = options.body;
              if (first === "transport") throw new TypeError("Connection lost");
              if (first === "body") return new Response('{"id":', { status: 201 });
              if (first === "gateway") return new Response("Bad gateway", { status: 504 });
            } else {
              assert.equal(options.headers.get("Idempotency-Key"), originalKey);
              assert.equal(options.body, originalBody);
            }
            const pending = attempts === 1 || last === "pending";
            return new Response(JSON.stringify({ detail: "Retry not accepted",
              code: pending ? "idempotency_in_progress" : "admission_rejected" }), { status: pending ? 409 : last });
          }
          if (path === receipt) {
            assert.equal(options.method, "GET");
            assert.equal(options.headers.get("Idempotency-Key"), originalKey);
            return lookup.promise;
          }
          if (path === "/api/assets") return { id: "original-upload" };
          if (path === "/api/jobs/research") {
            assert.equal(recovery, "found");
            assert.equal(JSON.parse(options.body).assetId, "original-upload");
            return { id: "original-job" };
          }
          if (path.startsWith("/api/jobs?")) return { jobs: [{ id: "original-job", state: "queued", createdAt: 1 }], nextCursor: null };
          if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
          assert.fail(`An uncertain retry must not clean up its input: ${path}`);
        };
        h.select().onerror();
        h.context.openDialog(h.node("createDialog"));
        const submitting = h.submit();
        for (const delay of [first === "pending" ? 500 : 250, ...(last === "pending" ? [1000] : [])]) {
          await new Promise(setImmediate);
          const retry = [...h.timers.values()].find(timer => timer.delay === delay);
          assert.ok(retry); retry.callback();
        }
        await new Promise(setImmediate);
        assert.ok(h.requests.some(request => request.path === receipt),
          "A later rejection must not erase the original attempt's uncertain outcome");
        assert.equal(h.node("researchButton").disabled, true);
        assert.ok([...h.timers.values()].some(timer => timer.delay === 10000));
        if (recovery === "session") {
          h.context.showLogin();
          h.context.showApp(user, "new-session-csrf", allowance("available"));
          h.select({ name: "new.mp4", size: 1024 }).onerror();
          h.context.openDialog(h.node("createDialog"));
        }
        lookup.resolve(recovery === "missing" || recovery === "failed"
          ? new Response("Not confirmed", { status: recovery === "missing" ? 404 : 503 })
          : { id: stage === "upload" ? "original-upload" : "original-job" });
        await submitting;
        assert.equal(attempts, last === "pending" ? 3 : 2, "Do not expand mutation retries");
        assert.equal(h.requests.filter(request => request.path === receipt).length, 1);
        assert.equal(h.requests.some(request => request.method === "DELETE"), false);
        if (recovery === "found") {
          assert.equal(h.context.location.hash, "#scene=original-job");
          assert.equal(h.node("createDialog").open, false);
          assert.equal(h.node("video").files.length, 0);
          assert.equal(h.state.submissionTiming.outcome, "queued");
          assert.equal(h.submissionTimings.length, 1);
        } else {
          assert.equal(h.node("createDialog").open, true);
          if (recovery === "session") assert.equal(h.node("video").files[0].name, "new.mp4");
          else assert.match(h.node("researchMessage").textContent, /couldn't confirm/);
        }
      }
    }
    for (const status of [409, 429, 503]) {
      const h = harness();
      h.context.respond = async path => {
        if (path === "/api/me") return account("available");
        if (path === (stage === "upload" ? "/api/assets" : "/api/jobs/research")) return new Response("Rejected", { status });
        if (path === "/api/assets") return { id: "rejected-upload" };
        if (path === "/api/assets/rejected-upload") return null;
        assert.fail(`A definite first rejection needs no reconciliation: ${path}`);
      };
      h.select().onerror();
      await h.submit();
      assert.equal(h.requests.some(request => request.path.startsWith("/api/submissions/")), false);
      assert.equal(h.requests.filter(request => request.method === "DELETE").length, stage === "queue" ? 1 : 0);
    }
  }
  for (const failure of ["gateway", "transport", "body", "timeout"]) {
    for (const recovery of ["found", "missing", "failed", "session", "capture"]) {
      const h = harness(), lookup = deferred();
      let uploadKey, uploadBody, uuid = 0;
      h.context.crypto.randomUUID = () => `upload-recovery-request-${++uuid}`;
      h.context.respond = async (path, options) => {
        if (path === "/api/me") return account("available");
        if (path === "/api/assets") {
          const key = options.headers.get("Idempotency-Key");
          if (uploadKey) {
            assert.equal(key, uploadKey);
            assert.equal(options.body, uploadBody);
          } else { uploadKey = key; uploadBody = options.body; }
          if (failure === "timeout") return new Promise((resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new DOMException("Timed out", "AbortError")));
          });
          if (failure === "transport") throw new TypeError("Connection lost");
          return new Response(failure === "body" ? '{"id":' : "Bad gateway", { status: failure === "body" ? 201 : 504 });
        }
        if (path === "/api/submissions/upload") {
          assert.equal(options.method, "GET");
          assert.equal(options.headers.get("Idempotency-Key"), uploadKey);
          return lookup.promise;
        }
        if (path === "/api/jobs/research") {
          assert.equal(recovery, "found", "Only a current confirmed upload may queue");
          assert.equal(JSON.parse(options.body).assetId, "recovered-upload");
          assert.equal(options.headers.get("Idempotency-Key"), uploadKey);
          return { id: "recovered-upload-job" };
        }
        if (path.startsWith("/api/jobs?")) return { jobs: [{ id: "recovered-upload-job", state: "queued", createdAt: 1 }], nextCursor: null };
        if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
        assert.fail(`Upload recovery must not guess an asset to delete: ${path}`);
      };
      h.select().onerror();
      h.context.openDialog(h.node("createDialog"));
      const submitting = h.submit();
      await new Promise(setImmediate);
      const timer = [...h.timers.values()].find(item => item.delay === (failure === "timeout" ? 900000 : 250));
      assert.ok(timer);
      timer.callback();
      await new Promise(setImmediate);
      assert.ok(h.requests.some(request => request.path === "/api/submissions/upload"),
        "Exhausted upload retries must check the original receipt before failing");
      assert.equal(h.node("researchButton").disabled, true);
      assert.ok([...h.timers.values()].some(item => item.delay === 10000));
      if (recovery === "session") {
        h.context.showLogin();
        h.context.showApp(user, "new-session-csrf", allowance("available"));
        h.context.openDialog(h.node("createDialog"));
      }
      if (["session", "capture"].includes(recovery)) h.select({ name: "new.mp4", size: 1024 }).onerror();
      lookup.resolve(recovery === "missing" || recovery === "failed"
        ? new Response("Not confirmed", { status: recovery === "missing" ? 404 : 503 })
        : { id: "recovered-upload" });
      await submitting;
      assert.equal(h.requests.filter(request => request.path === "/api/assets" && request.method === "POST").length, failure === "timeout" ? 1 : 2);
      assert.equal(h.requests.filter(request => request.path === "/api/submissions/upload").length, 1);
      assert.equal(h.requests.filter(request => request.path === "/api/jobs/research").length, recovery === "found" ? 1 : 0);
      assert.equal(h.requests.some(request => request.method === "DELETE"), false);
      if (recovery === "found") {
        assert.equal(h.context.location.hash, "#scene=recovered-upload-job");
        assert.equal(h.node("createDialog").open, false);
        assert.equal(h.node("video").files.length, 0);
        assert.equal(h.state.submissionTiming.outcome, "queued");
        assert.equal(h.submissionTimings.length, 1);
      } else {
        assert.equal(h.node("createDialog").open, true);
        if (["session", "capture"].includes(recovery)) assert.equal(h.node("video").files[0].name, "new.mp4");
        else {
          assert.match(h.node("researchMessage").textContent, /couldn't confirm.*video.*No scene was submitted/);
          assert.equal(h.state.submissionTiming.endedAtStage, "uploadRequest");
        }
      }
    }
  }
  for (const failure of ["gateway", "transport", "body", "timeout"]) {
    for (const recovery of ["found", "missing", "failed", "session"]) {
      const h = harness(), lookup = deferred(), lookingUp = deferred();
      let queueKey;
      h.context.respond = async (path, options) => {
        if (path === "/api/me") return account("available");
        if (path === "/api/assets") return { id: "accepted-upload" };
        if (path === "/api/jobs/research") {
          queueKey = options.headers.get("Idempotency-Key");
          if (failure === "timeout") return new Promise((resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new DOMException("Timed out", "AbortError")));
          });
          if (failure === "transport") throw new TypeError("Connection lost");
          return new Response(failure === "body" ? '{"id":' : "Bad gateway", { status: failure === "body" ? 202 : 502 });
        }
        if (path === "/api/submissions/research") {
          assert.equal(options.method, "GET");
          assert.equal(options.headers.get("Idempotency-Key"), queueKey);
          lookingUp.resolve();
          return lookup.promise;
        }
        if (path.startsWith("/api/jobs?")) return { jobs: [{ id: "recovered-job", state: "queued", createdAt: 1 }], nextCursor: null };
        if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
        assert.fail(`Recovery must not delete the uncertain upload: ${path}`);
      };
      h.select().onerror();
      h.context.openDialog(h.node("createDialog"));
      const submitting = h.submit();
      await new Promise(setImmediate);
      const timer = [...h.timers.values()].find(item => item.delay === (failure === "timeout" ? 60000 : 250));
      assert.ok(timer);
      timer.callback();
      await new Promise(setImmediate);
      assert.ok(h.requests.some(request => request.path === "/api/submissions/research"),
        "Exhausted queue retries must check the original submission before treating it as failed");
      await lookingUp.promise;
      assert.equal(h.node("researchButton").disabled, true, "Keep the form locked while checking acceptance");
      assert.ok([...h.timers.values()].some(item => item.delay === 10000), "Read-only recovery has a separate bounded deadline");
      if (recovery === "session") {
        h.context.showLogin();
        h.context.showApp(user, "new-session-csrf", allowance("available"));
        h.select({ name: "new.mp4", size: 1024 }).onerror();
        h.context.openDialog(h.node("createDialog"));
      }
      lookup.resolve(recovery === "missing" || recovery === "failed"
        ? new Response("Not confirmed", { status: recovery === "missing" ? 404 : 503 })
        : { id: "recovered-job" });
      await submitting;
      assert.equal(h.requests.filter(request => request.path === "/api/jobs/research").length, failure === "timeout" ? 1 : 2);
      assert.equal(h.requests.filter(request => request.path === "/api/submissions/research").length, 1);
      assert.equal(h.requests.some(request => request.method === "DELETE"), false);
      if (recovery === "found") {
        assert.equal(h.state.selectedId, "recovered-job");
        assert.equal(h.context.location.hash, "#scene=recovered-job");
        assert.equal(h.node("createDialog").open, false);
        assert.equal(h.node("video").files.length, 0);
        assert.equal(h.state.submissionTiming.outcome, "queued");
        assert.equal(h.submissionTimings.length, 1);
      } else {
        assert.equal(h.node("createDialog").open, true);
        assert.equal(h.state.selectedId, null);
        if (recovery === "session") assert.equal(h.node("video").files[0].name, "new.mp4");
        else assert.match(h.node("researchMessage").textContent, /couldn't confirm.*Refresh scenes/);
      }
    }
  }
  for (const gate of ["available", "used"]) {
    for (const outcome of ["found", "queue-rejected", "queue-uncertain", "missing", "failed", "session", "capture"]) {
      const h = harness(), recheck = deferred();
      let lookups = 0, uploadKey, checkingAgain = false, canQueue = true, keys = 0;
      h.context.crypto.randomUUID = () => `upload-check-${++keys}`;
      h.context.respond = async (path, options) => {
        if (path === "/api/me") return account(canQueue ? "available" : "used");
        if (path === "/api/assets" && !checkingAgain) {
          uploadKey = options.headers.get("Idempotency-Key");
          return new Response("Acknowledgement lost", { status: 500 });
        }
        if (path === "/api/submissions/upload") {
          assert.equal(options.method, "GET");
          assert.equal(options.headers.get("Idempotency-Key"), uploadKey);
          lookups++;
          return lookups === 1 ? new Response("Still pending", { status: 404 }) : recheck.promise;
        }
        if (path === "/api/jobs/research") {
          assert.ok(canQueue);
          assert.equal(JSON.parse(options.body).assetId, "original-upload");
          assert.equal(options.headers.get("Idempotency-Key"), uploadKey);
          if (outcome === "queue-rejected") return new Response("Rejected", { status: 422 });
          if (outcome === "queue-uncertain") return new Response("Lost acknowledgement", { status: 500 });
          return { id: "original-job" };
        }
        if (path === "/api/submissions/research") return new Response("Still pending", { status: 404 });
        if (path === "/api/assets/original-upload" && options.method === "DELETE") {
          assert.equal(outcome, "queue-rejected"); return {};
        }
        if (path.startsWith("/api/jobs?")) return { jobs: [{ id: "original-job", state: "queued", createdAt: 1 }], nextCursor: null };
        if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
        assert.fail(`Upload status checks must not upload again or submit a scene: ${path}`);
      };
      h.context.engineResponse = async () => engines(canQueue);
      h.select().onerror();
      h.context.openDialog(h.node("createDialog"));
      await h.submit();
      assert.equal(lookups, 1);
      assert.equal(h.node("researchButton").textContent, "Check upload status",
        "An unconfirmed upload must retain its original read-only receipt action");
      checkingAgain = true; canQueue = gate === "available";
      await h.context.refreshAccount({ fresh: true });
      h.context.validateSelectedCapture(); h.videos.at(-1).onerror();
      h.node("createDialog").close(); await new Promise(setImmediate);
      h.context.openDialog(h.node("createDialog"));
      assert.equal(h.node("researchButton").disabled, false);
      assert.match(h.node("researchMessage").textContent, /Check upload status/);
      const count = h.requests.length, timingCount = h.submissionTimings.length;
      const checking = h.submit();
      await new Promise(setImmediate);
      assert.equal(h.node("researchButton").textContent, "Checking upload status…");
      assert.equal(h.node("researchButton").disabled, true);
      assert.ok([...h.timers.values()].some(timer => timer.delay === 10000));
      await h.submit(); assert.equal(lookups, 2);
      if (outcome === "session") {
        h.context.showLogin(); h.context.showApp(user, "new-csrf", allowance("available"));
      }
      if (["session", "capture"].includes(outcome)) {
        h.select({ name: "different.mp4", size: 1024 }).onerror();
        h.context.openDialog(h.node("createDialog"));
      }
      recheck.resolve(["missing", "failed"].includes(outcome)
        ? new Response("Not confirmed", { status: outcome === "missing" ? 404 : 503 }) : { id: "original-upload" });
      await checking;
      assert.equal(h.requests.slice(count).every(request => request.method === "GET"), true);
      assert.equal(h.submissionTimings.length, timingCount, "Receipt checks are not new submissions");
      assert.equal(h.node("createDialog").open, true);
      assert.equal(h.state.selectedId, null);
      if (["missing", "failed"].includes(outcome)) {
        assert.equal(h.node("researchButton").textContent, "Check upload status");
        await h.submit(); assert.equal(lookups, 3);
        assert.equal(h.requests.slice(count).every(request => request.method === "GET"), true);
      } else if (["session", "capture"].includes(outcome)) {
        assert.equal(h.node("video").files[0].name, "different.mp4");
        assert.equal(h.state.pendingUpload, null);
      } else {
        assert.equal(h.node("researchButton").textContent, "Create scene");
        assert.equal(h.node("researchButton").disabled, gate !== "available");
        h.context.validateSelectedCapture(); h.videos.at(-1).onerror();
        assert.match(h.node("researchMessage").textContent, /Video uploaded.*Create scene/);
        // Even a newly lost allowance must be rechecked before creating from a saved upload.
        canQueue = false;
        await h.submit();
        assert.equal(h.requests.some(request => request.path === "/api/jobs/research"), false);
        assert.equal(h.state.pendingUpload.asset.id, "original-upload");
        canQueue = true; await h.context.refreshAccount({ fresh: true });
        await h.submit();
        assert.equal(h.requests.filter(request => request.path === "/api/assets" && request.method === "POST").length, 1);
        assert.equal(h.requests.filter(request => request.path === "/api/jobs/research").length, 1);
        assert.equal(h.state.pendingUpload, null);
        if (outcome === "found") {
          assert.equal(h.context.location.hash, "#scene=original-job");
          assert.equal(h.node("createDialog").open, false);
          assert.equal(h.node("video").files.length, 0);
          assert.equal(h.state.submissionTiming.uploadRequestSeconds, null, "Reused bytes have no new upload duration");
        } else {
          assert.equal(h.requests.some(request => request.method === "DELETE"), outcome === "queue-rejected");
          assert.equal(h.node("researchButton").textContent, outcome === "queue-rejected" ? "Create scene" : "Check scene status");
        }
      }
    }
  }
  for (const gate of ["available", "used"]) {
    for (const outcome of ["found", "refresh-failed", "missing", "failed", "session", "capture"]) {
      const h = harness(), recheck = deferred();
      let lookups = 0, queueKey, checkingAgain = false;
      h.context.respond = async (path, options) => {
        if (path === "/api/me") return account(checkingAgain ? gate : "available");
        if (path === "/api/assets" && !checkingAgain) return { id: "original-upload" };
        if (path === "/api/jobs/research" && !checkingAgain) {
          queueKey = options.headers.get("Idempotency-Key");
          return new Response("Acknowledgement lost", { status: 500 });
        }
        if (path === "/api/submissions/research") {
          assert.equal(options.method, "GET");
          assert.equal(options.headers.get("Idempotency-Key"), queueKey);
          lookups++;
          return lookups === 1 ? new Response("Still pending", { status: 404 }) : recheck.promise;
        }
        if (path.startsWith("/api/jobs?")) {
          if (outcome === "refresh-failed") return new Response("Unavailable", { status: 503 });
          return { jobs: [{ id: "original-job", state: "queued", createdAt: 1 }], nextCursor: null };
        }
        if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
        assert.fail(`Status checks must not repeat or clean up a submission: ${path}`);
      };
      h.select().onerror();
      h.context.openDialog(h.node("createDialog"));
      await h.submit();
      assert.equal(lookups, 1);
      assert.equal(h.node("researchButton").textContent, "Check scene status",
        "An unconfirmed scene must retain a read-only recovery action");
      checkingAgain = true;
      h.context.engineResponse = async () => engines(gate === "available");
      await h.context.refreshAccount({ fresh: true });
      // Configuration reloads and reopening the dialog must retain the original receipt.
      h.context.validateSelectedCapture(); h.videos.at(-1).onerror();
      h.node("createDialog").close();
      await new Promise(setImmediate);
      h.context.openDialog(h.node("createDialog"));
      assert.equal(h.node("researchButton").disabled, false, "Read-only recovery needs no processing allowance");
      h.node("frameLimit").value = "99";
      const requestCount = h.requests.length, timingCount = h.submissionTimings.length;
      const checking = h.submit();
      await new Promise(setImmediate);
      assert.equal(h.node("researchButton").disabled, true);
      assert.equal(h.node("researchButton").textContent, "Checking scene status…");
      assert.ok([...h.timers.values()].some(timer => timer.delay === 10000));
      await h.submit();
      assert.equal(lookups, 2, "Repeated clicks cannot overlap receipt checks");
      if (outcome === "session") {
        h.context.showLogin();
        h.context.showApp(user, "new-csrf", allowance("available"));
      }
      if (["session", "capture"].includes(outcome)) {
        h.select({ name: "different.mp4", size: 1024 }).onerror();
        h.context.openDialog(h.node("createDialog"));
      }
      recheck.resolve(outcome === "missing" || outcome === "failed"
        ? new Response("Not confirmed", { status: outcome === "missing" ? 404 : 503 })
        : { id: "original-job" });
      await checking;
      assert.equal(h.requests.slice(requestCount).every(request => request.method === "GET"), true);
      assert.equal(h.submissionTimings.length, timingCount, "A receipt check is not a new submission timing");
      if (["found", "refresh-failed"].includes(outcome)) {
        assert.equal(h.context.location.hash, "#scene=original-job");
        assert.equal(h.node("createDialog").open, false);
        assert.equal(h.node("video").files.length, 0);
        assert.equal(h.node("researchButton").textContent, "Create scene");
        if (outcome === "refresh-failed") assert.match(h.node("toast").textContent, /queued.*couldn't refresh/);
      } else {
        assert.equal(h.node("createDialog").open, true);
        assert.equal(h.state.selectedId, null);
        if (["session", "capture"].includes(outcome)) {
          assert.equal(h.node("video").files[0].name, "different.mp4");
          assert.equal(h.node("researchButton").textContent, "Create scene");
        } else {
          assert.equal(h.node("researchButton").textContent, "Check scene status");
          assert.equal(h.node("researchButton").disabled, false);
          assert.match(h.node("researchMessage").textContent, /Check scene status/);
          await h.submit();
          assert.equal(lookups, 3, "An unresolved receipt remains available for another bounded check");
          assert.equal(h.requests.slice(requestCount).every(request => request.method === "GET"), true);
        }
      }
    }
  }
  for (const [first, second] of [[502, 504], [504, "transport"], [502, "body"], ["transport", 502]]) {
    const h = harness();
    h.context.respond = async () => {
      const failure = h.requests.length === 1 ? first : second;
      if (failure === "transport") throw new TypeError("Disconnected");
      if (failure === "body") return new Response('{"id":', { status: 202 });
      return new Response("Gateway unavailable", { status: failure });
    };
    const pending = h.context.api("/api/jobs/research", { method: "POST", idempotent: true,
      headers: { "Idempotency-Key": "original-operation" }, json: { assetId: "original-upload" } });
    const rejected = assert.rejects(pending, error => typeof second === "number" ? error.status === second
      : error.name === (second === "body" ? "SyntaxError" : "TypeError"));
    await new Promise(setImmediate);
    [...h.timers.values()].find(timer => timer.delay === 250).callback();
    await rejected;
    assert.equal(h.requests.length, 2, "Gateway, connection and body failures share one retry budget");
    assert.ok(h.requests.every(request => request.options.headers.get("Idempotency-Key") === "original-operation"));
    assert.equal(h.requests[0].options.body, h.requests[1].options.body);
    assert.equal(h.state.controllers.size, 0);
    assert.equal(h.state.foregroundRequests.size, 0);
    assert.equal([...h.timers.values()].some(timer => timer.delay === 60000), false);
  }
  for (const [method, idempotent, status] of [["GET", false, 502], ["POST", false, 504],
    ["POST", true, 403], ["POST", true, 408], ["POST", true, 429], ["POST", true, 503]]) {
    const h = harness();
    h.context.respond = async () => new Response(JSON.stringify({ detail: "Request rejected" }), { status });
    await assert.rejects(h.context.api("/api/test", { method, idempotent }), error => error.status === status);
    assert.equal(h.requests.length, 1, "Reads, unkeyed writes and application rejections are not gateway retries");
    assert.equal([...h.timers.values()].some(timer => timer.delay === 250), false);
  }
  for (const cancelAt of ["principal", "backoff", "timeout"]) {
    const h = harness();
    h.state.principalMarker = "original";
    h.context.respond = async () => new Response("Gateway unavailable", { status: 502,
      headers: { "X-Workspace-Principal": cancelAt === "principal" ? "another-account" : "original" } });
    const pending = h.context.api("/api/jobs/research", { method: "POST", idempotent: true });
    const rejected = assert.rejects(pending, error => cancelAt === "timeout" ? /timed out/.test(error.message)
      : error.name === "AbortError");
    await new Promise(setImmediate);
    if (cancelAt !== "principal") {
      const retry = [...h.timers.values()].find(timer => timer.delay === 250);
      assert.ok(retry);
      if (cancelAt === "backoff") h.context.secureReset();
      else [...h.timers.values()].find(timer => timer.delay === 60000).callback();
      retry.callback();
    }
    await rejected;
    assert.equal(h.requests.length, 1, "Gateway recovery cannot replay after a session change or the original deadline");
    assert.equal(h.state.controllers.size, 0);
    assert.equal(h.state.foregroundRequests.size, 0);
  }
  for (const firstFailure of ["body", "transport"]) {
    const h = harness();
    h.context.respond = async () => {
      if (firstFailure === "transport" && h.requests.length === 1) throw new TypeError("Disconnected");
      return new Response('{"id":', { status: 202 });
    };
    const pending = h.context.api("/api/jobs/research", { method: "POST", idempotent: true, json: { assetId: "asset" } });
    const rejected = assert.rejects(pending, { name: "SyntaxError" });
    await new Promise(setImmediate);
    [...h.timers.values()].find(timer => timer.delay === 250).callback();
    await rejected;
    assert.equal(h.requests.length, 2, "Body and connection failures share one transport retry budget");
    assert.equal(h.state.controllers.size, 0);
    assert.equal(h.state.foregroundRequests.size, 0);
    assert.equal([...h.timers.values()].some(timer => timer.delay === 60000), false, "The request deadline is cleared after failure");
  }
  for (const firstResponse of ["in_progress", "body", "gateway"]) {
    const h = harness();
    h.context.respond = async () => {
      if (h.requests.length === 3) return { id: "replayed-job" };
      if (h.requests.length === 1 && firstResponse === "body") return new Response('{"id":', { status: 202 });
      if (h.requests.length === 1 && firstResponse === "gateway") return new Response("Bad gateway", { status: 502 });
      return new Response(JSON.stringify({ code: "idempotency_in_progress" }), { status: 409 });
    };
    const pending = h.context.api("/api/jobs/research", { method: "POST", idempotent: true,
      headers: { "Idempotency-Key": "existing-caller-key" } });
    for (const delay of [firstResponse === "in_progress" ? 500 : 250, 1000]) {
      await new Promise(setImmediate);
      const retry = [...h.timers.values()].find(timer => timer.delay === delay);
      assert.ok(retry, "Existing in-progress recovery remains bounded and available");
      retry.callback();
    }
    assert.equal((await pending).id, "replayed-job");
    assert.equal(h.requests.length, 3);
    assert.ok(h.requests.every(request => request.options.headers.get("Idempotency-Key") === "existing-caller-key"));
  }
  for (const scenario of ["get", "unkeyed", "rejected", "unauthorized", "conflict", "empty", "aborted", "principal"]) {
    const h = harness();
    const status = { rejected: 503, unauthorized: 401, conflict: 409, empty: 204 }[scenario] || 200;
    h.state.principalMarker = "original";
    h.context.respond = async () => {
      const response = new Response(status === 204 ? null : '{"id":', {
        status, headers: { "X-Workspace-Principal": scenario === "principal" ? "changed" : "original" },
      });
      if (scenario === "aborted") response.json = async () => { throw new DOMException("Cancelled", "AbortError"); };
      return response;
    };
    const pending = h.context.api("/api/test", { method: scenario === "get" ? "GET" : "POST",
      idempotent: !["get", "unkeyed"].includes(scenario) });
    if (scenario === "empty") assert.equal(await pending, null);
    else await assert.rejects(pending);
    assert.equal(h.requests.length, 1, `${scenario} must not enter successful-body recovery`);
    assert.equal([...h.timers.values()].some(timer => timer.delay === 250), false);
    assert.equal(h.state.controllers.size, 0);
  }
  for (const cancelAt of ["reading", "backoff", "timeout"]) {
    const h = harness(), body = deferred();
    h.context.respond = async () => {
      const response = new Response(null, { status: 202 });
      response.json = () => body.promise;
      return response;
    };
    const pending = h.context.api("/api/jobs/research", { method: "POST", idempotent: true });
    const rejected = assert.rejects(pending);
    await new Promise(setImmediate);
    if (cancelAt === "reading") h.context.secureReset();
    body.reject(new TypeError("Disconnected while reading"));
    await new Promise(setImmediate);
    if (cancelAt !== "reading") {
      const retry = [...h.timers.values()].find(timer => timer.delay === 250);
      assert.ok(retry);
      if (cancelAt === "backoff") h.context.secureReset();
      else [...h.timers.values()].find(timer => timer.delay === 60000).callback();
      retry.callback();
    }
    await rejected;
    assert.equal(h.requests.length, 1, "A session change or timeout cannot replay a mutation after backoff");
    assert.equal(h.state.controllers.size, 0);
    assert.equal(h.state.foregroundRequests.size, 0);
  }
  for (const [sent, received] of [['W/"same"', '"same"'], ['"same"', 'W/"same"']]) {
    const h = harness(), value = { id: "same-scene" };
    h.context.respond = async () => new Response(null, { status: 304, headers: { ETag: received } });
    assert.equal(await h.context.api("/api/jobs/same-scene", { conditional: { etag: sent, value } }), value,
      "GET validation compares opaque tags independently of a proxy's weak prefix");
  }
  {
    const h = harness();
    const scene = { id: "scene", kind: "scene", filename: "scene.glb", sizeBytes: 100,
      metadata: {}, viewUrl: "/scene", downloadUrl: "/download" };
    let job = { id: "validated", state: "ready", stage: "ready", displayName: "Studio",
      provenance: {}, createdAt: 100, expiresAt: Date.now() / 1000 + 100, artifacts: [scene] };
    let etag = 'W/"first"', loads = 0, destroyed = 0, unchanged = 0;
    h.context.window.PointCloudViewer = class {
      async load() { loads++; if (loads === 1) throw new Error("Temporary artifact failure"); }
      destroy() { destroyed++; }
    };
    h.context.renderTimeline = () => {};
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.state.selectedId = job.id;
    h.context.respond = async (_path, options) => {
      if (options.headers.get("If-None-Match") === etag) {
        unchanged++;
        return new Response(null, { status: 304, headers: { ETag: etag.replace(/^W\//, "") } });
      }
      return new Response(JSON.stringify(job), { headers: { ETag: etag } });
    };
    await h.renderRealJobDetail();
    await h.renderRealJobDetail({ background: true });
    assert.equal(unchanged, 1, "A ready scene is revalidated without retransferring its details");
    assert.equal(loads, 1, "An unchanged detail must not redownload a failed preview in the background");
    assert.equal(h.node("retryPreviewButton").hidden, false);
    await h.node("retryPreviewButton").events.get("click")();
    assert.equal(loads, 2, "Only an explicit preview retry starts another artifact load");
    assert.equal(h.node("retryPreviewButton").hidden, true);
    assert.equal(h.node("sceneCanvas").focusCount, 1);
    assert.equal(h.node("downloadLink").href, "/download");
    assert.equal(h.node("requestStatus").hidden, true);
    h.context.Date = class extends Date { static now() { return (job.expiresAt + 1) * 1000; } };
    await h.renderRealJobDetail({ background: true });
    assert.equal(unchanged, 2);
    assert.match(h.node("detailMeta").textContent, /Removal due/, "Time-based labels advance even on 304");
    job = { ...job, expiresAt: 100 };
    etag = '"deadline-changed"';
    await h.renderRealJobDetail({ background: true });
    assert.match(h.node("detailMeta").textContent, /Removal due/);
    job = { ...job, artifacts: [] };
    etag = '"artifacts-removed"';
    await h.renderRealJobDetail({ background: true });
    assert.equal(h.node("viewerSection").hidden, true);
    assert.equal(h.node("downloadLink").href, "");
    assert.equal(destroyed, 2, "Failed and subsequently removed viewers both release their resources");
    await h.renderRealJobDetail();
    assert.equal(h.requests.at(-1).options.headers.has("If-None-Match"), false, "Direct refresh fetches full details");
    h.context.secureReset();
    assert.equal(h.state.detailCache, null);
  }
  for (const outcome of ["resolve", "reject", "newer", "removed", "session", "selection", "artifact-removed", "401", "404"]) {
    const h = harness(), pending = deferred(), newer = deferred(), viewers = [];
    const scene = { id: "cancel-artifact", kind: "scene", filename: "scene.glb", sizeBytes: 100,
      metadata: {}, viewUrl: "/scene", downloadUrl: "/download" };
    let job = { id: "cancel-preview", state: "ready", stage: "ready", displayName: "Studio",
      provenance: {}, createdAt: 100, artifacts: [scene] };
    h.context.window.PointCloudViewer = class {
      constructor() { viewers.push(this); }
      async load() { if (viewers.length === 1) return pending.promise; if (outcome === "newer") return newer.promise; }
      destroy() { this.destroyed = true; }
    };
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.renderTimeline = () => {};
    h.state.selectedId = job.id;
    h.context.respond = async () => job;
    const loading = h.renderRealJobDetail();
    await new Promise(setImmediate);
    const cancel = h.node("cancelPreviewButton");
    assert.equal(typeof cancel.events.get("click"), "function", "A pending private preview needs a cancel action");
    assert.equal(cancel.hidden, false);
    cancel.events.get("click")(); cancel.events.get("click")();
    assert.equal(viewers[0].destroyed, true);
    assert.equal(h.state.viewer, null);
    assert.equal(h.state.viewerArtifact, null);
    assert.equal(h.state.viewerAttempt.loading, false);
    assert.equal(cancel.hidden, true);
    assert.equal(h.node("retryPreviewButton").hidden, false);
    assert.equal(h.node("retryPreviewButton").disabled, false);
    assert.equal(h.node("retryPreviewButton").focusCount, 1);
    assert.match(h.node("viewerStatus").textContent, /Preview cancelled.*Retry/);
    assert.equal(h.node("downloadLink").href, "/download");
    assert.equal(h.node("shareButton").dataset.artifactId, scene.id);
    await h.renderRealJobDetail({ background: true }); await h.renderRealJobDetail();
    assert.equal(viewers.length, 1, "Polling and refresh must not restart a cancelled preview");
    let retry;
    if (outcome === "newer") {
      retry = h.node("retryPreviewButton").events.get("click")(); await new Promise(setImmediate);
      assert.equal(cancel.hidden, false);
    }
    if (outcome === "removed") {
      h.context.respond = async () => new Response('{"detail":"Gone"}', { status: 404 });
      await h.renderRealJobDetail({ background: true });
    }
    if (outcome === "session") h.context.secureReset();
    if (outcome === "selection") {
      h.context.clearDetail(); h.state.selectedId = "another";
      job = { ...job, id: "another", artifacts: [{ ...scene, id: "another-artifact" }] };
      await h.renderRealJobDetail();
    }
    if (outcome === "artifact-removed") { job.artifacts = []; await h.renderRealJobDetail({ background: true }); }
    const status = h.node("viewerStatus").textContent, current = h.state.viewer;
    if (outcome === "resolve" || outcome === "newer") pending.resolve(); else pending.reject(new Error("Late cancelled response"));
    await loading;
    assert.equal(h.state.viewer, current, "Late completion cannot replace the current viewer");
    assert.equal(h.node("viewerStatus").textContent, status, "Late errors cannot replace cancellation or a newer scene");
    if (outcome === "newer") {
      assert.equal(cancel.hidden, false, "Old completion cannot hide a newer cancel action");
      assert.equal(h.node("retryPreviewButton").disabled, true);
      newer.resolve(); await retry;
      assert.equal(h.state.viewerArtifact, scene.id);
      assert.equal(cancel.hidden, true);
      assert.equal(h.node("retryPreviewButton").hidden, true);
    } else if (["resolve", "reject", "401", "404"].includes(outcome)) {
      if (["401", "404"].includes(outcome)) h.context.respond = async () => new Response('{"detail":"Unavailable"}', { status: Number(outcome) });
      await h.node("retryPreviewButton").events.get("click")();
      assert.equal(viewers.length, ["401", "404"].includes(outcome) ? 1 : 2, "Retry rechecks access before a new transfer");
      assert.equal(h.requests.at(-1).options.headers.has("If-None-Match"), false);
      assert.equal(h.node("retryPreviewButton").hidden, true);
      assert.equal(cancel.hidden, true);
    } else {
      assert.equal(cancel.hidden, true);
      assert.equal(h.node("retryPreviewButton").hidden, true);
    }
  }
  for (const recovery of ["retry", "removed", "session", "selection"]) {
    const h = harness(), viewers = [];
    const scene = { id: "graphics-artifact", kind: "scene", filename: "scene.glb", sizeBytes: 100,
      metadata: {}, viewUrl: "/scene", downloadUrl: "/download" };
    const job = { id: "graphics-job", state: "ready", stage: "ready", displayName: "Studio",
      provenance: {}, createdAt: 100, artifacts: [scene] };
    h.context.window.PointCloudViewer = class {
      constructor(canvas) { this.canvas = canvas; viewers.push(this); }
      async load() {}
      destroy() { this.destroyed = true; if (h.node("sceneCanvas") === this.canvas) h.replaceNode("sceneCanvas"); }
    };
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.renderTimeline = () => {};
    h.state.selectedId = job.id;
    h.context.respond = async () => job;
    await h.renderRealJobDetail();
    const lost = h.node("sceneCanvas").events.get("wayline-viewer-unavailable");
    assert.equal(typeof lost, "function", "A loaded preview must offer recovery after graphics interruption");
    viewers[0].contextLost = true;
    lost();
    assert.equal(viewers[0].destroyed, true);
    assert.equal(h.state.viewer, null);
    assert.equal(h.state.viewerArtifact, null);
    assert.equal(h.node("retryPreviewButton").hidden, false);
    assert.match(h.node("viewerStatus").textContent, /interrupted.*Retry/);
    assert.doesNotMatch(h.node("viewerStatus").textContent, /Reload/);
    assert.equal(h.node("downloadLink").href, "/download");
    await h.renderRealJobDetail({ background: true });
    assert.equal(viewers.length, 1, "Polling must not retransmit an interrupted preview");
    if (recovery === "removed") h.context.respond = async () => new Response('{"detail":"Gone"}', { status: 404 });
    if (recovery === "session") h.context.secureReset();
    if (recovery === "selection") {
      h.context.clearDetail(); h.state.selectedId = "another";
      job.id = "another"; job.artifacts = [{ ...scene, id: "another-artifact" }];
      await h.renderRealJobDetail();
    }
    await h.node("retryPreviewButton").events.get("click")();
    assert.equal(h.node("retryPreviewButton").hidden, true);
    assert.equal(viewers.length, ["retry", "selection"].includes(recovery) ? 2 : 1);
    if (recovery === "retry") assert.equal(h.node("sceneCanvas").focusCount, 1);
    const current = h.state.viewer, status = h.node("viewerStatus").textContent;
    lost();
    assert.equal(h.state.viewer, current, "An old viewer event cannot discard the new scene or session");
    assert.equal(h.node("viewerStatus").textContent, status);
    if (current) {
      h.node("sceneCanvas").events.get("wayline-viewer-unavailable")();
      assert.equal(h.node("retryPreviewButton").hidden, false, "A second graphics interruption remains recoverable");
    }
  }
  for (const constructorFailure of [false, true]) {
    const h = harness();
    const scene = { id: "failed-artifact", kind: "scene", filename: "scene.glb", sizeBytes: 100,
      metadata: {}, viewUrl: "/scene", downloadUrl: "/download" };
    const job = { id: "failed-preview", state: "ready", stage: "ready", displayName: "Studio",
      provenance: {}, createdAt: 100, artifacts: [scene] };
    let attempts = 0, loads = 0;
    h.context.window.PointCloudViewer = class {
      constructor() { attempts++; if (constructorFailure) throw new Error("WebGL unavailable"); }
      async load() { loads++; throw new Error("Unsupported geometry"); }
      destroy() {}
    };
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.state.selectedId = job.id;
    h.context.respond = async () => job;
    await h.renderRealJobDetail();
    for (let poll = 0; poll < 3; poll++) await h.renderRealJobDetail({ background: true });
    assert.equal(attempts, 1, "Polling must not recreate failed graphics or transfer invalid geometry");
    assert.equal(loads, constructorFailure ? 0 : 1);
    assert.equal(h.node("downloadLink").href, "/download");
    assert.equal(h.node("retryPreviewButton").hidden, false);
    await h.node("retryPreviewButton").events.get("click")();
    assert.equal(attempts, 2);
    assert.equal(h.node("retryPreviewButton").hidden, false, "Another failure allows another explicit retry");
    assert.equal(h.node("retryPreviewButton").disabled, false);
    job.artifacts = [{ ...scene, id: "replacement" }];
    await h.renderRealJobDetail({ background: true });
    assert.equal(attempts, 3, "A newly published artifact gets its own initial preview attempt");
    job.artifacts = [];
    await h.renderRealJobDetail({ background: true });
    assert.equal(h.node("retryPreviewButton").hidden, true);
    assert.equal(h.state.viewerAttempt, null);
  }
  {
    const h = harness();
    h.state.selectedId = "lost-on-first-draw";
    h.context.respond = async () => ({ id: h.state.selectedId, state: "ready", stage: "ready", displayName: "Studio",
      provenance: {}, createdAt: 100, artifacts: [{ id: "artifact", kind: "scene", metadata: {}, sizeBytes: 100 }] });
    h.context.window.PointCloudViewer = class {
      async load() { this.contextLost = true; }
      destroy() {}
    };
    await h.renderRealJobDetail();
    assert.equal(h.state.viewerArtifact, null, "Context loss during the first draw must not mark the artifact ready");
    assert.equal(h.node("retryPreviewButton").hidden, false);
    assert.match(h.node("viewerStatus").textContent, /interrupted.*Retry/);
  }
  for (const invalidation of ["none", "removed", "session", "selection"]) {
    const h = harness(), waiting = deferred();
    const scene = { id: "artifact", kind: "scene", filename: "scene.glb", sizeBytes: 100,
      metadata: {}, viewUrl: "/scene", downloadUrl: "/download" };
    const job = { id: "retrying", state: "ready", stage: "ready", displayName: "Studio",
      provenance: {}, createdAt: 100, artifacts: [scene] };
    let loads = 0, destroyed = 0, missing = false;
    h.context.window.PointCloudViewer = class {
      async load() { loads++; if (loads === 1) throw new Error("Temporary failure"); if (loads === 2) return waiting.promise; }
      destroy() { destroyed++; }
    };
    h.context.renderTimeline = () => {};
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.state.selectedId = job.id;
    h.context.respond = async () => missing ? new Response('{"detail":"Job not found."}', { status: 404 }) : job;
    await h.renderRealJobDetail();
    const retry = h.node("retryPreviewButton").events.get("click")();
    await new Promise(setImmediate);
    assert.equal(h.node("retryPreviewButton").disabled, true);
    await h.node("retryPreviewButton").events.get("click")();
    await h.renderRealJobDetail({ background: true });
    await h.renderRealJobDetail();
    assert.equal(loads, 2, "Polling, refresh and repeated clicks cannot overlap the pending artifact transfer");
    if (invalidation === "removed") { missing = true; await h.renderRealJobDetail({ background: true }); }
    if (invalidation === "session") h.context.secureReset();
    if (invalidation === "selection") {
      h.context.clearDetail(); h.state.selectedId = "another";
      job.id = "another"; job.artifacts = [{ ...scene, id: "another-artifact" }];
      await h.renderRealJobDetail();
      h.node("viewerStatus").textContent = "Another scene is ready";
    }
    const status = h.node("viewerStatus").textContent;
    if (invalidation === "none") waiting.resolve(); else waiting.reject(new Error("Late failed response"));
    await retry;
    assert.equal(h.node("retryPreviewButton").hidden, true);
    assert.equal(h.node("retryPreviewButton").disabled, false);
    if (invalidation === "none") {
      assert.equal(h.state.viewerArtifact, scene.id);
      assert.equal(h.node("sceneCanvas").focusCount, 1);
    } else {
      assert.equal(h.node("viewerStatus").textContent, status, "Late errors cannot overwrite the current session or selection");
      assert.equal(h.node("sceneCanvas").focusCount, 0);
      assert.equal(destroyed, 2);
      if (invalidation !== "selection") assert.equal(h.state.viewerAttempt, null);
    }
  }
  for (const status of [401, 404]) {
    const h = harness();
    const scene = { id: "private-artifact", kind: "scene", filename: "scene.glb", sizeBytes: 100,
      metadata: {}, viewUrl: "/private-scene", downloadUrl: "/download" };
    const job = { id: "private-job", state: "ready", stage: "ready", displayName: "Private",
      provenance: {}, createdAt: 100, artifacts: [scene] };
    let loads = 0;
    h.context.window.PointCloudViewer = class {
      async load() { loads++; throw new Error("Temporary failure"); }
      destroy() {}
    };
    h.context.renderJobDetail = h.renderRealJobDetail; h.state.selectedId = job.id;
    h.context.respond = async () => job;
    await h.renderRealJobDetail();
    h.context.respond = async () => new Response('{"detail":"Unavailable"}', { status });
    await h.node("retryPreviewButton").events.get("click")();
    assert.equal(loads, 1, "Retry revalidates scene access before requesting its artifact");
    assert.equal(h.node("retryPreviewButton").hidden, true);
    assert.equal(h.node("jobDetail").hidden, true);
    assert.equal(h.node("downloadLink").href, "");
  }
  assert.match(markup, /<button[^>]+id="retryPreviewButton"[^>]+type="button"[^>]+hidden>Retry preview<\/button>/);
  assert.match(markup, /<button[^>]+id="cancelPreviewButton"[^>]+type="button"[^>]+hidden>Cancel preview<\/button>/);
  for (const changed of ["selection", "session", "principal"]) {
    const h = harness(), pending = deferred();
    const job = { id: "private", state: "ready", stage: "ready", displayName: "Private",
      provenance: {}, createdAt: 100, artifacts: [] };
    h.state.selectedId = job.id;
    h.context.respond = async () => new Response(JSON.stringify(job), { headers: { ETag: '"private"', "X-Workspace-Principal": "old" } });
    await h.renderRealJobDetail();
    h.context.respond = async () => pending.promise;
    const refresh = h.renderRealJobDetail({ background: true });
    if (changed === "selection") {
      h.state.selectedId = "another";
      h.node("detailTitle").textContent = "Another scene";
    }
    if (changed === "session") h.context.secureReset();
    pending.resolve(new Response(null, { status: 304, headers: { ETag: '"private"',
      "X-Workspace-Principal": changed === "principal" ? "new" : "old" } }));
    await refresh;
    if (changed !== "selection") {
      assert.equal(h.state.detailCache, null);
      assert.equal(h.node("jobDetail").hidden, true);
    } else {
      assert.equal(h.state.selectedId, "another");
      assert.equal(h.node("detailTitle").textContent, "Another scene");
    }
  }
  {
    const h = harness();
    const snapshot = { etag: '"old"', value: { private: true } };
    h.context.respond = async () => new Response(null, { status: 304, headers: { ETag: '"different"' } });
    await assert.rejects(h.context.api("/api/jobs/private", { conditional: snapshot }), /Request failed \(304\)/);
    await assert.rejects(h.context.api("/api/jobs/private"), /Request failed \(304\)/);
    h.context.respond = async () => new Response(null, { status: 401 });
    await assert.rejects(h.context.api("/api/jobs/private", { conditional: snapshot }), /session ended/);
    assert.equal(h.state.detailCache, null);
  }
  {
    const h = harness();
    const job = id => ({ id, state: "ready", displayName: id });
    const newest = job("new"), older = job("older"), gone = job("gone");
    h.state.jobs = [older, gone];
    h.state.selectedJobs = new Set([older.id, gone.id]);
    h.state.jobCursor = "older-page";
    let checked;
    h.context.respond = async path => {
      const query = new URL(path, "https://example.test").searchParams;
      checked = query.getAll("knownId");
      return { jobs: [newest], nextCursor: "first-page", missingIds: [gone.id] };
    };
    await h.context.pollJobs();
    assert.deepEqual(Array.from(h.state.jobs, item => item.id), [newest.id, older.id]);
    assert.deepEqual(checked, [older.id, gone.id]);
    assert.deepEqual(Array.from(h.state.selectedJobs), [older.id]);
    assert.equal(h.state.jobCursor, "older-page");
    assert.equal(h.node("selectionSummary").textContent, "1 scene selected");
    assert.equal(h.requests.length, 1, "Presence checks ride on the existing list request");
    assert.equal(h.node("toast").textContent, "", "Unselected removals stay quiet");
  }
  {
    const h = harness(), checked = [];
    const jobs = Array.from({ length: 250 }, (_, index) => ({ id: `scene-${index}`, state: "ready" }));
    h.state.jobs = jobs;
    h.context.respond = async path => {
      const ids = new URL(path, "https://example.test").searchParams.getAll("knownId");
      assert.ok(ids.length <= 100 && ids.length > 0);
      checked.push(...ids);
      return { jobs: jobs.slice(0, 25), nextCursor: "more", missingIds: [] };
    };
    for (let poll = 0; poll < 3; poll++) await h.context.pollJobs();
    assert.equal(new Set(checked).size, 250, "Larger libraries rotate through every loaded row");
    assert.equal(checked.length, 250);
    const offset = h.state.jobCheckOffset;
    h.context.respond = async () => { throw new Error("Connection lost."); };
    await h.context.pollJobs();
    assert.equal(h.state.jobCheckOffset, offset, "Failed polls do not skip a batch");
    assert.equal(h.state.jobs.length, 250);
    h.context.secureReset();
    assert.equal(h.state.jobCheckOffset, 0);
  }
  {
    const h = harness(), pending = deferred();
    const job = { id: "selected-during-refresh", state: "ready", displayName: "Scene" };
    h.state.jobs = [job];
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.respond = async path => path.startsWith("/api/jobs?") ? pending.promise
      : new Response(JSON.stringify({ detail: "Job not found." }), { status: 404 });
    const polling = h.context.pollJobs();
    h.state.selectedId = job.id;
    pending.resolve({ jobs: [], nextCursor: null, missingIds: [job.id] });
    await polling;
    assert.equal(h.requests.length, 2, "A newly selected missing row still uses detail confirmation");
    assert.equal(h.state.selectedId, null);
    assert.equal(h.state.jobs.length, 0);
    assert.match(h.node("toast").textContent, /no longer available/);
  }
  {
    const h = harness();
    const job = { id: "expired", displayName: "Old scene", engineId: "synthetic-sample-v1",
      state: "ready", stage: "ready", progress: 1, provenance: {}, createdAt: 100 };
    const other = { ...job, id: "other", displayName: "Other scene" };
    const artifact = { id: "artifact", kind: "scene", filename: "scene.glb", sizeBytes: 100,
      viewUrl: "/scene", downloadUrl: "/download", metadata: {} };
    let missing = false, destroyed = 0, exits = 0;
    h.context.window.PointCloudViewer = class {
      async load() {}
      destroy() { destroyed++; }
    };
    h.context.document.exitFullscreen = async () => { exits++; };
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.state.jobs = [job, other];
    h.state.selectedId = job.id;
    h.state.selectedJobs = new Set([job.id, other.id]);
    h.state.jobCursor = "older-page";
    h.context.respond = async (path) => {
      if (path.startsWith("/api/jobs?")) return { jobs: [other], nextCursor: "fresh-page" };
      assert.equal(path, "/api/jobs/expired");
      return missing ? new Response(JSON.stringify({ detail: "Job not found." }), { status: 404 })
        : { ...job, artifacts: [artifact] };
    };
    await h.renderRealJobDetail();
    h.context.document.fullscreenElement = h.node("viewerSection");
    missing = true;
    await h.context.pollJobs();
    assert.equal(h.state.selectedId, null, "A confirmed missing scene is no longer selected");
    assert.deepEqual(Array.from(h.state.jobs, item => item.id), [other.id]);
    assert.deepEqual(Array.from(h.state.selectedJobs), [other.id], "Only the missing bulk selection is removed");
    assert.equal(h.state.jobCursor, "older-page", "Older-page navigation remains intact");
    assert.equal(destroyed, 1);
    assert.equal(exits, 1, "Unavailable scene leaves full screen");
    assert.equal(h.state.viewer, null);
    assert.equal(h.state.viewerArtifact, null);
    assert.equal(h.node("jobDetail").hidden, true);
    assert.equal(h.node("emptyDetail").hidden, false);
    assert.equal(h.node("downloadLink").href, "");
    assert.equal(h.node("shareButton").dataset.artifactId, undefined);
    assert.equal(h.node("selectionSummary").textContent, "1 scene selected");
    assert.equal(h.state.reconstructionAllowance.remaining, 2, "Removal does not change processing credits");
    assert.match(h.node("toast").textContent, /no longer available/);
    const noticeTimer = h.state.toastTimer, before = h.requests.length;
    await h.context.pollJobs();
    assert.equal(h.requests.length - before, 1, "Following polls no longer fetch missing details");
    assert.equal(h.state.toastTimer, noticeTimer, "The missing-scene notice is not repeated");
    assert.equal(h.node("emptyTitle").focusCount, 0, "Background removal does not steal focus");
  }
  for (const status of [403, 500]) {
    const h = harness();
    const job = { id: "existing", state: "ready", displayName: "Existing" };
    const viewer = { destroy() { assert.fail("A temporary failure must not discard the viewer"); } };
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.state.jobs = [job];
    h.state.selectedId = job.id;
    h.state.viewer = viewer;
    h.context.respond = async path => path.startsWith("/api/jobs?") ? { jobs: [job], nextCursor: null }
      : new Response(JSON.stringify({ detail: "Try again later." }), { status });
    await h.context.pollJobs();
    assert.equal(h.state.selectedId, job.id);
    assert.equal(h.state.jobs.length, 1);
    assert.equal(h.state.viewer, viewer);
    assert.equal(h.node("toast").textContent, "Try again later.");
    assert.equal(h.timers.get(h.state.pollTimer).delay, 5000);
  }
  for (const resetSession of [false, true]) {
    const h = harness(), pending = deferred();
    h.state.jobs = [{ id: "old", state: "ready" }];
    h.state.selectedId = "old";
    h.context.respond = () => pending.promise;
    const detail = h.renderRealJobDetail();
    if (resetSession) h.context.secureReset();
    const current = { id: resetSession ? "old" : "new", state: "ready" };
    const viewer = { destroy() { assert.fail("A late 404 cannot dispose a different scene"); } };
    h.state.selectedId = current.id;
    h.state.jobs = [current];
    h.state.viewer = viewer;
    pending.resolve(new Response(JSON.stringify({ detail: "Job not found." }), { status: 404 }));
    await detail;
    assert.equal(h.state.selectedId, current.id);
    assert.equal(h.state.jobs[0], current);
    assert.equal(h.state.viewer, viewer);
    assert.equal(h.node("toast").textContent, "", "Late errors do not report a stale selection");
  }
  {
    const h = harness();
    h.state.jobs = [{ id: "gone", state: "ready" }];
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.respond = async () => new Response(JSON.stringify({ detail: "Job not found." }), { status: 404 });
    await h.context.selectJob("gone");
    assert.equal(h.state.selectedId, null);
    assert.equal(h.node("emptyTitle").focusCount, 1, "A failed direct selection focuses the visible empty state");
    assert.equal(h.node("detailTitle").focusCount, 0, "Do not focus a hidden scene heading");
    assert.match(markup.match(/<h1\b[^>]*\bid="emptyTitle"[^>]*>/)?.[0] || "", /tabindex="-1"/,
      "The visible recovery heading can receive keyboard focus");
  }
  {
    const h = harness();
    let job = { id: "processing", displayName: "Studio", engineId: "synthetic-sample-v1",
      state: "queued", stage: "queued", progress: 0, provenance: {}, createdAt: 100,
      expiresAt: null, usedUnits: 0, reservedUnits: 1 };
    h.state.selectedId = job.id;
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.respond = async (path) => {
      assert.ok(path.startsWith("/api/jobs?"), "Non-ready polling needs only the fresh list response");
      return { jobs: [{ ...job }], nextCursor: null };
    };
    for (const update of [
      {}, { state: "running", stage: "generating", progress: 0.3 },
      { progress: 0.7 }, { cancellationRequested: true },
      { state: "cancelled", stage: "cancelled", expiresAt: 200 },
      { state: "failed", stage: "failed", error: { message: "Capture could not be processed." } },
    ]) {
      job = { ...job, ...update };
      const before = h.requests.length;
      await h.context.pollJobs();
      assert.equal(h.requests.length - before, 1, "Each non-ready refresh uses one request");
      assert.equal(h.node("progressBar").getAttribute("aria-valuenow"), String(job.progress * 100));
      assert.equal(h.node("cancelButton").hidden, ["cancelled", "failed"].includes(job.state));
      assert.equal(h.node("requestStatus").hidden, true);
      assert.equal(h.node("toast").textContent, "");
      if (job.cancellationRequested && job.state === "running") assert.equal(h.node("progressTitle").textContent, "Stopping safely");
      if (job.expiresAt) assert.match(h.node("detailMeta").textContent, /Removal due/);
    }
    assert.equal(h.node("jobMessage").textContent, "Capture could not be processed.");
  }
  {
    const h = harness();
    const job = { id: "selected", displayName: "Studio", engineId: "synthetic-sample-v1",
      state: "running", stage: "generating", progress: 0.3, provenance: {}, createdAt: 100,
      expiresAt: null, usedUnits: 0, reservedUnits: 1 };
    let rows = [job];
    h.state.jobs = rows;
    h.state.selectedId = job.id;
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.respond = async (path) => path.startsWith("/api/jobs?")
      ? { jobs: rows, nextCursor: null } : { ...job, progress: 0.8, artifacts: [] };
    await h.context.loadJobs();
    assert.equal(h.requests.length, 2, "Manual refresh always fetches current selected details");
    assert.equal(h.node("progressBar").getAttribute("aria-valuenow"), "80");
    rows = [];
    await h.context.pollJobs();
    assert.equal(h.requests.length, 4, "An older selected scene outside the refreshed page still needs details");
    assert.equal(h.state.selectedId, job.id);
    h.context.respond = async (path) => {
      if (path.startsWith("/api/jobs?")) return { jobs: [], nextCursor: null };
      throw new Error("Job not found.");
    };
    await h.context.pollJobs();
    assert.equal(h.node("toast").textContent, "Job not found.", "A missing selected scene is revalidated, not reused from loaded pages");
  }
  {
    const h = harness();
    let job = { id: "transition", displayName: "Studio", engineId: "synthetic-sample-v1",
      state: "running", stage: "generating", progress: 0.3, provenance: {}, createdAt: 100,
      expiresAt: null, usedUnits: 0, reservedUnits: 1 };
    const scene = { id: "scene", kind: "scene", filename: "scene.glb", sizeBytes: 100, metadata: {},
      viewUrl: "/scene", downloadUrl: "/download" };
    let published = [scene], loads = 0, destroyed = 0;
    h.context.window.PointCloudViewer = class {
      async load() { loads++; }
      destroy() { destroyed++; }
    };
    h.context.renderTimeline = () => {};
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.state.selectedId = job.id;
    h.context.respond = async (path) => path.startsWith("/api/jobs?")
      ? { jobs: [job], nextCursor: null } : { ...job, artifacts: published };
    await h.context.pollJobs();
    assert.equal(h.requests.length, 1);
    job = { ...job, state: "ready", stage: "ready", progress: 1, expiresAt: 200 };
    await h.context.pollJobs();
    assert.equal(h.requests.length, 3, "Completion fetches newly published artifacts immediately");
    assert.equal(loads, 1);
    assert.equal(h.node("viewerSection").hidden, false);
    published = [];
    await h.context.pollJobs();
    assert.equal(h.requests.length, 5, "Ready details refresh even with an unchanged summary");
    assert.equal(h.node("viewerSection").hidden, true);
    assert.equal(destroyed, 1, "Artifact cleanup is reflected without a job-version change");
  }
  {
    const h = harness(), list = deferred();
    const previous = { id: "previous", state: "running" };
    const selected = { id: "selected", displayName: "Selected scene", state: "running",
      stage: "generating", progress: 0.6, provenance: {}, artifacts: [] };
    h.state.jobs = [previous, selected];
    h.state.selectedId = previous.id;
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.respond = async (path) => {
      if (path.startsWith("/api/jobs?")) return list.promise;
      assert.equal(path, "/api/jobs/selected");
      return selected;
    };
    const polling = h.context.pollJobs();
    h.state.selectedId = selected.id;
    list.resolve({ jobs: [previous], nextCursor: null });
    await polling;
    assert.equal(h.node("detailTitle").textContent, "Selected scene", "Selection changes during a refresh never render another scene's summary");
  }
  for (const background of [true, false]) {
    const h = harness(), list = deferred(), detail = deferred();
    const job = { id: "processing", displayName: "Studio", engineId: "lingbot-research-v1",
      state: "ready", stage: "ready", progress: 1, provenance: {}, artifacts: [],
      usedUnits: 0, reservedUnits: 0 };
    h.state.jobs = [job];
    h.state.selectedId = job.id;
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.context.respond = (path) => path.startsWith("/api/jobs?") ? list.promise : detail.promise;
    const refresh = background ? h.context.pollJobs() : h.context.loadJobs();
    const assertFeedback = () => {
      assert.equal(h.node("requestStatus").hidden, background, "Only foreground scene reads show Working feedback");
      assert.equal(h.context.document.body.getAttribute("aria-busy"), String(!background));
    };
    assertFeedback();
    list.resolve({ jobs: [job], nextCursor: null });
    await new Promise(setImmediate);
    assert.equal(h.requests.at(-1).path, "/api/jobs/processing");
    assertFeedback();
    detail.resolve(job);
    await refresh;
    assert.equal(h.node("detailTitle").textContent, "Studio", "Quiet detail reads still render completed scenes");
    assert.equal(h.node("requestStatus").hidden, true);
    assert.equal(h.context.document.body.getAttribute("aria-busy"), "false");
    assert.equal(h.timers.get(h.state.pollTimer).delay, 5000);
  }
  for (const narrow of [false, true]) {
    for (const outcome of ["success", "failure"]) {
      const h = harness(), pending = deferred(), detail = deferred();
      const job = { id: "navigate-preview", displayName: "Studio", engineId: "synthetic-sample-v1",
        state: "ready", stage: "ready", progress: 1, provenance: {}, createdAt: 100,
        artifacts: [{ id: "navigate-artifact", kind: "scene", filename: "scene.glb", sizeBytes: 100,
          metadata: {}, viewUrl: "/scene", downloadUrl: "/download" }] };
      let loads = 0, scrolls = 0;
      h.context.window.PointCloudViewer = class {
        async load() { loads++; return pending.promise; }
        destroy() {}
      };
      h.context.window.matchMedia = () => ({ matches: narrow });
      h.node("workspaceMain").scrollIntoView = () => { scrolls++; };
      h.context.renderJobDetail = h.renderRealJobDetail;
      h.context.respond = async path => {
        assert.equal(path, "/api/jobs/navigate-preview");
        return detail.promise;
      };
      let selected = false;
      const selecting = h.context.selectJob(job.id).then(() => { selected = true; });
      assert.equal(h.node("detailTitle").focusCount, 0, "Navigation waits for authenticated details");
      assert.equal(scrolls, 0);
      detail.resolve(job);
      await new Promise(setImmediate);
      assert.equal(selected, true, "Scene navigation must not wait for the preview transfer");
      await selecting;
      assert.equal(h.node("jobDetail").hidden, false);
      assert.equal(h.node("detailTitle").focusCount, 1);
      assert.equal(scrolls, narrow ? 1 : 0);
      assert.equal(h.state.viewerAttempt.loading, true);
      assert.equal(loads, 1);
      assert.equal(h.node("downloadLink").href, "/download");
      if (outcome === "failure") pending.reject(new Error("Preview interrupted")); else pending.resolve();
      await new Promise(setImmediate);
      assert.equal(h.node("detailTitle").focusCount, 1, "Finishing the preview must not move focus again");
      assert.equal(scrolls, narrow ? 1 : 0, "Finishing the preview must not repeat scrolling");
      assert.equal(h.node("sceneCanvas").focusCount, 0);
      assert.equal(h.node("retryPreviewButton").hidden, outcome === "success");
      assert.equal(h.state.viewerAttempt.loading, false);
      assert.equal(loads, 1);
    }
  }
  for (const background of [true, false]) {
    for (const outcome of ["removed", "session", "failure", "cancel", "success", "hidden"]) {
      const h = harness(), pending = deferred(), viewers = [];
      const job = { id: "poll-preview", displayName: "Studio", engineId: "synthetic-sample-v1",
        state: "ready", stage: "ready", progress: 1, provenance: {}, createdAt: 100,
        artifacts: [{ id: "poll-artifact", kind: "scene", filename: "scene.glb", sizeBytes: 100,
          metadata: {}, viewUrl: "/scene", downloadUrl: "/download" }] };
      let removed = false;
      h.context.window.PointCloudViewer = class {
        constructor() { viewers.push(this); }
        async load() { return pending.promise; }
        destroy() { this.destroyed = true; }
      };
      h.context.renderJobDetail = h.renderRealJobDetail;
      h.state.selectedId = job.id;
      h.context.respond = async path => path.startsWith("/api/jobs?") ? { jobs: [job], nextCursor: null }
        : removed ? new Response('{"detail":"Gone"}', { status: 404 }) : job;
      let refreshed = false;
      const refresh = (background ? h.context.pollJobs() : h.context.loadJobs()).then(() => { refreshed = true; });
      await new Promise(setImmediate);
      assert.equal(refreshed, true, "A pending artifact must not hold scene polling open");
      await refresh;
      assert.equal(h.state.pollRefresh, null);
      assert.equal(h.state.viewerAttempt.loading, true);
      assert.equal(h.timers.get(h.state.pollTimer).delay, 5000);
      const nextPoll = async () => {
        const timer = h.timers.get(h.state.pollTimer);
        h.timers.delete(h.state.pollTimer);
        await timer.callback();
      };
      await nextPoll();
      assert.equal(h.requests.filter(r => r.path === "/api/jobs/poll-preview").length, 2);
      assert.equal(viewers.length, 1, "Polling rechecks details without another artifact transfer");
      if (outcome === "removed") { removed = true; await nextPoll(); }
      if (outcome === "session") h.context.secureReset();
      if (outcome === "cancel") h.node("cancelPreviewButton").events.get("click")();
      if (outcome === "hidden") {
        h.context.document.visibilityState = "hidden";
        await h.documentEvents.get("visibilitychange")();
      }
      if (["removed", "session", "cancel"].includes(outcome)) assert.equal(viewers[0].destroyed, true);
      if (outcome === "failure") pending.reject(new Error("Preview interrupted")); else pending.resolve();
      await new Promise(setImmediate);
      assert.equal(h.node("cancelPreviewButton").hidden, true);
      if (["removed", "session"].includes(outcome)) {
        assert.equal(h.state.selectedId, null);
        assert.equal(h.state.viewer, null);
        assert.equal(h.node("downloadLink").href, "");
      } else if (["failure", "cancel"].includes(outcome)) {
        assert.equal(h.node("retryPreviewButton").hidden, false);
        assert.equal(h.node("retryPreviewButton").disabled, false);
        assert.equal(h.node("downloadLink").href, "/download");
        await nextPoll();
        assert.equal(viewers.length, 1, "Completed background polls never retry failed or cancelled previews");
      } else assert.equal(h.state.viewerArtifact, "poll-artifact");
      if (["session", "hidden"].includes(outcome)) assert.equal(h.state.pollTimer, null);
      else assert.ok(h.state.pollTimer, "Preview completion must preserve the next metadata check");
    }
  }
  for (const backgroundFinishesFirst of [true, false]) {
    const h = harness(), jobs = deferred(), accountResult = deferred();
    h.context.respond = (path) => path.startsWith("/api/jobs?") ? jobs.promise : accountResult.promise;
    const polling = h.context.pollJobs();
    const foreground = h.context.api("/api/me");
    assert.equal(h.node("requestStatus").hidden, false, "Foreground work remains visible alongside polling");
    const finishPoll = async () => { jobs.resolve({ jobs: [], nextCursor: null }); await polling; };
    const finishForeground = async () => { accountResult.resolve(account("available")); await foreground; };
    await (backgroundFinishesFirst ? finishPoll() : finishForeground());
    assert.equal(h.node("requestStatus").hidden, !backgroundFinishesFirst, "Only outstanding foreground work owns feedback");
    assert.equal(h.context.document.body.getAttribute("aria-busy"), String(backgroundFinishesFirst));
    await (backgroundFinishesFirst ? finishForeground() : finishPoll());
    assert.equal(h.node("requestStatus").hidden, true);
  }
  {
    const h = harness(), oldJobs = deferred(), newAccount = deferred();
    h.context.respond = () => oldJobs.promise;
    const polling = h.context.pollJobs();
    h.context.secureReset();
    assert.equal(h.requests[0].options.signal.aborted, true, "Quiet requests remain abortable on session reset");
    h.context.respond = () => newAccount.promise;
    const foreground = h.context.api("/api/me");
    oldJobs.resolve({ jobs: [{ id: "private", state: "ready" }], nextCursor: null });
    await polling;
    assert.equal(h.state.jobs.length, 0);
    assert.equal(h.node("requestStatus").hidden, false, "Late quiet cleanup cannot hide new foreground work");
    newAccount.resolve(account("available"));
    await foreground;
    assert.equal(h.node("requestStatus").hidden, true);
  }
  for (const jobState of ["running", "ready"]) {
    const h = harness();
    h.state.jobs = [{ id: "scene", state: jobState }];
    h.context.schedulePoll();
    const scheduled = h.timers.get(h.state.pollTimer);
    assert.equal(scheduled.delay, jobState === "running" ? 900 : 5000);
    h.context.document.visibilityState = "hidden";
    await h.documentEvents.get("visibilitychange")();
    assert.equal(h.state.pollTimer, null, "Hiding the workspace cancels its scheduled refresh");
    assert.equal(h.timers.size, 0);
    await scheduled.callback();
    assert.equal(h.requests.length, 0, "An already queued timer cannot start a hidden refresh");
    h.context.schedulePoll();
    assert.equal(h.timers.size, 0, "Hidden workspaces never schedule scene polling");
  }
  {
    const h = harness(), waiting = deferred();
    h.state.jobs = [{ id: "older", state: "ready" }];
    h.state.selectedId = "older";
    h.state.jobCursor = "older-page";
    h.context.respond = async (path) => path.startsWith("/api/jobs?") ? waiting.promise : account("available");
    h.context.document.visibilityState = "hidden";
    await h.documentEvents.get("visibilitychange")();
    h.context.document.visibilityState = "visible";
    const resumed = h.documentEvents.get("visibilitychange")();
    const repeated = h.documentEvents.get("visibilitychange")();
    assert.equal(h.requests.filter(r => r.path.startsWith("/api/jobs?")).length, 1,
      "Returning starts one immediate refresh, even across repeated visibility events");
    assert.equal(h.requests.filter(r => r.path === "/api/me").length, 1, "Session revalidation is retained");
    waiting.resolve({ jobs: [{ id: "new", state: "ready" }], nextCursor: "new-page" });
    await Promise.all([resumed, repeated]);
    assert.deepEqual(Array.from(h.state.jobs, job => job.id), ["new", "older"]);
    assert.equal(h.state.selectedId, "older", "Returning preserves the selected older scene");
    assert.equal(h.state.jobCursor, "older-page");
    assert.equal(h.timers.size, 1, "One polling timer remains after the refresh");
    assert.equal(h.timers.get(h.state.pollTimer).delay, 5000);
  }
  {
    const h = harness(), waiting = deferred();
    h.context.respond = async () => waiting.promise;
    h.context.schedulePoll();
    const timer = h.timers.get(h.state.pollTimer);
    h.timers.delete(h.state.pollTimer);
    const polling = timer.callback();
    h.context.document.visibilityState = "hidden";
    await h.documentEvents.get("visibilitychange")();
    waiting.resolve({ jobs: [], nextCursor: null });
    await polling;
    assert.equal(h.state.pollTimer, null, "A refresh that finishes hidden does not restart polling");
    assert.equal(h.timers.size, 0);
  }
  {
    const h = harness();
    let attempts = 0;
    h.state.jobs = [{ id: "active", state: "running" }];
    h.context.respond = async () => {
      if (++attempts === 1) throw new Error("Temporary network failure");
      return { jobs: [{ id: "active", state: "running" }], nextCursor: null };
    };
    h.context.schedulePoll();
    let timer = h.timers.get(h.state.pollTimer);
    h.timers.delete(h.state.pollTimer);
    await timer.callback();
    assert.equal(h.node("toast").textContent, "Temporary network failure", "Quiet polling still reports failures");
    assert.equal(h.timers.get(h.state.pollTimer).delay, 5000, "A failed refresh retries at a slower pace");
    timer = h.timers.get(h.state.pollTimer);
    h.timers.delete(h.state.pollTimer);
    await timer.callback();
    assert.equal(attempts, 2);
    assert.equal(h.timers.get(h.state.pollTimer).delay, 900, "Successful processing refresh restores the active cadence");
  }
  {
    const h = harness(), waiting = deferred();
    h.context.respond = async () => waiting.promise;
    h.context.schedulePoll();
    const timer = h.timers.get(h.state.pollTimer);
    h.timers.delete(h.state.pollTimer);
    const polling = timer.callback();
    h.context.renderJobDetail = h.renderRealJobDetail;
    h.state.selectedId = "private";
    h.context.showLogin();
    waiting.resolve({ jobs: [{ id: "private", state: "ready" }], nextCursor: null });
    await polling;
    assert.equal(h.state.jobs.length, 0, "A late polling response cannot restore signed-out private data");
    assert.equal(h.state.pollTimer, null);
    assert.equal(h.timers.size, 0);
    await h.documentEvents.get("visibilitychange")();
    assert.equal(h.requests.length, 1, "Returning to a signed-out page does not poll or revalidate");
  }
  {
    const h = harness(), oldResponse = deferred(), newResponse = deferred();
    h.context.respond = async () => oldResponse.promise;
    const oldPoll = h.context.pollJobs();
    h.context.secureReset();
    h.context.showApp(user, "new-csrf", allowance("available"));
    h.context.respond = async () => newResponse.promise;
    const newPoll = h.context.pollJobs();
    oldResponse.resolve({ jobs: [{ id: "old-private", state: "ready" }], nextCursor: null });
    await oldPoll;
    assert.equal(h.state.pollRefresh, newPoll, "Old cleanup cannot clear a new session's refresh");
    assert.equal(h.state.pollTimer, null);
    newResponse.resolve({ jobs: [{ id: "new-private", state: "ready" }], nextCursor: null });
    await newPoll;
    assert.deepEqual(Array.from(h.state.jobs, job => job.id), ["new-private"]);
    assert.equal(h.timers.size, 1);
  }
  {
    const h = harness(), section = h.node("viewerSection"), button = h.node("fullScreen");
    const doc = h.context.document;
    const changed = () => h.documentEvents.get("fullscreenchange")();
    section.hidden = false;
    let entries = 0, exits = 0;
    section.requestFullscreen = async () => { entries++; doc.fullscreenElement = section; changed(); };
    doc.exitFullscreen = async () => { exits++; doc.fullscreenElement = null; changed(); };
    await button.events.get("click")();
    assert.equal(entries, 1, "Fullscreen targets the complete viewer section, including its timeline");
    assert.equal(button.getAttribute("aria-label"), "Exit full screen");
    assert.equal(button.getAttribute("title"), "Exit full screen");
    assert.equal(h.node("fullScreenIcon").getAttribute("src"), "/static/icons/x.svg");
    await button.events.get("click")();
    assert.equal(exits, 1);
    assert.equal(button.getAttribute("aria-label"), "Full screen");
    assert.equal(h.node("fullScreenIcon").getAttribute("src"), "/static/icons/arrows-out.svg");
    assert.equal(button.focusCount, 1, "Exiting returns keyboard focus to the fullscreen control");
    await button.events.get("click")();
    doc.fullscreenElement = null;
    changed();
    assert.equal(button.getAttribute("aria-label"), "Full screen", "Browser Escape updates the control too");
    assert.equal(button.focusCount, 2);
    doc.fullscreenElement = {};
    changed();
    assert.equal(button.focusCount, 2, "Other fullscreen changes do not move viewer focus");
    await button.events.get("click")();
    assert.equal(entries, 3, "An unrelated fullscreen element is not mistaken for the viewer");
    h.context.clearDetail();
    assert.equal(doc.fullscreenElement, null, "Removing the selected scene exits fullscreen");
    assert.equal(button.focusCount, 2, "Clearing private content does not focus its hidden controls");
  }
  {
    const h = harness(), section = h.node("viewerSection"), button = h.node("fullScreen");
    section.hidden = false;
    await button.events.get("click")();
    assert.match(h.node("toast").textContent, /unavailable/, "Unsupported browsers get a useful message");
    section.requestFullscreen = async () => { throw new Error("User activation denied"); };
    await button.events.get("click")();
    assert.match(h.node("toast").textContent, /unavailable/, "Denied fullscreen requests leave the viewer usable");
  }
  {
    const h = harness(), section = h.node("viewerSection"), waiting = deferred();
    section.hidden = false;
    section.requestFullscreen = async () => {
      await waiting.promise;
      h.context.document.fullscreenElement = section;
      h.documentEvents.get("fullscreenchange")();
    };
    h.context.document.exitFullscreen = async () => {
      h.context.document.fullscreenElement = null;
      h.documentEvents.get("fullscreenchange")();
    };
    const entering = h.node("fullScreen").events.get("click")();
    h.context.secureReset();
    waiting.resolve();
    await entering;
    assert.equal(h.context.document.fullscreenElement, null, "Late entry cannot reopen a reset session in fullscreen");
    assert.equal(h.node("fullScreen").focusCount, 0);
  }
  for (const failedRead of [null, "account", "scenes", "uploads"]) {
    const h = harness();
    const failRefresh = Boolean(failedRead);
    let checks = 0, recovering = false;
    h.context.respond = async (path) => {
      if (path === "/api/me") {
        h.advance(++checks === 1 ? 2000 : 9000);
        if (failedRead === "account" && checks === 2) throw new Error("Post-queue refresh failed");
        return account("available");
      }
      if (path === "/api/assets") { h.advance(5000); return { id: "private-upload" }; }
      if (path === "/api/jobs/research") { h.advance(3000); return { id: "private-job" }; }
      if (path.startsWith("/api/jobs?")) {
        if (failedRead === "scenes" && !recovering) throw new Error("Scene refresh failed");
        return { jobs: [{ id: "private-job", displayName: "Queued capture", state: "queued", createdAt: 1 }], nextCursor: null };
      }
      if (path.startsWith("/api/assets?")) {
        if (failedRead === "uploads" && !recovering) throw new Error("Upload inventory refresh failed");
        return { assets: [], nextCursor: null };
      }
      throw new Error(path);
    };
    h.select({ name: "private-location.mp4", size: 1024 }).onerror();
    h.context.openDialog(h.node("createDialog"));
    await h.submit();
    assert.ok(h.state.submissionTiming, "The browser must expose the missing submission measurement");
    assert.deepEqual(JSON.parse(JSON.stringify(h.state.submissionTiming)), {
      preflightSeconds: 2, uploadRequestSeconds: 5, queueRequestSeconds: 3,
      totalSeconds: 10, outcome: "queued", endedAtStage: "queueRequest",
    }, "Submission timings separate preflight, upload and queue and exclude post-queue refreshes");
    assert.equal(h.submissionTimings.length, 1);
    assert.equal(h.state.submissionTiming.outcome, "queued", "A failed UI refresh cannot reclassify an acknowledged submission");
    assert.equal(h.submissionTimings[0], h.state.submissionTiming);
    assert.equal(Object.isFrozen(h.state.submissionTiming), true);
    assert.equal(h.requests.filter(request => request.method === "POST").length, 2, "Timing adds no telemetry requests");
    assert.equal(h.node("createDialog").open, false, "An accepted submission closes even if refresh fails");
    assert.equal(h.node("video").files.length, 0, "An accepted video cannot remain ready to submit again");
    assert.equal(h.state.captureCheck, null);
    assert.equal(h.node("captureMessage").textContent, "", "Old readiness text is cleared with the video");
    assert.equal(h.node("researchMessage").textContent, "", "Reopening cannot still claim the accepted scene is being queued");
    assert.equal(h.node("researchButton").disabled, true);
    if (failRefresh) {
      assert.match(h.node("toast").textContent, /scene was queued.*Refresh scenes/);
      assert.equal(h.node("toast").parentNode, h.context.document.body, "Recovery guidance stays outside the closed dialog");
      assert.equal(h.node("refreshButton").focusCount, 1);
    }
    await h.submit();
    assert.equal(h.requests.filter(request => request.method === "POST").length, 2,
      "Submitting the cleared form cannot upload or queue another reconstruction");
    recovering = true;
    await h.node("refreshButton").events.get("click")();
    assert.equal(h.state.selectedId, "private-job", "Refresh returns to the acknowledged scene");
    assert.equal(h.requests.filter(request => request.method !== "GET").length, 2,
      "Recovery performs only reads and never deletes the accepted asset");
    assert.doesNotMatch(JSON.stringify(h.state.submissionTiming), /private-|csrf|request-id/);
    h.context.secureReset();
    assert.equal(h.state.submissionTiming, null, "Sign-out clears local diagnostic state");
  }
  {
    const h = harness();
    h.context.respond = async () => { h.advance(2500); return account("used"); };
    h.select().onerror();
    await h.submit();
    assert.equal(h.state.submissionTiming.outcome, "blocked");
    assert.equal(h.state.submissionTiming.endedAtStage, "preflight");
    assert.equal(h.state.submissionTiming.preflightSeconds, 2.5);
    assert.equal(h.state.submissionTiming.uploadRequestSeconds, null, "An unattempted stage is unknown, not zero");
    assert.equal(h.state.submissionTiming.queueRequestSeconds, null);
  }
  for (const failure of ["uploadRequest", "queueRequest"]) {
    const h = harness(), fetch = h.context.fetch;
    let checks = 0;
    h.context.respond = async (path) => {
      if (path === "/api/me") { h.advance(++checks === 1 ? 1000 : 9000); return account("available"); }
      if (path === "/api/assets") { h.advance(4000); return { id: "private-upload" }; }
      if (path === "/api/assets/private-upload") { h.advance(7000); return null; }
      throw new Error(path);
    };
    h.context.fetch = async (path, options) => {
      const target = failure === "uploadRequest" ? "/api/assets" : "/api/jobs/research";
      if (path !== target) return fetch(path, options);
      h.advance(failure === "uploadRequest" ? 4000 : 3000);
      return { ok: false, status: 503, headers: new Headers(), json: async () => ({ detail: "Private error details" }) };
    };
    h.select().onerror();
    await h.submit();
    const timing = h.state.submissionTiming;
    assert.equal(timing.outcome, "failed");
    assert.equal(timing.endedAtStage, failure);
    assert.equal(timing.uploadRequestSeconds, 4);
    assert.equal(timing.queueRequestSeconds, failure === "uploadRequest" ? null : 3);
    assert.equal(timing.totalSeconds, failure === "uploadRequest" ? 5 : 8, "Cleanup and recovery requests are outside the measured submission");
    assert.equal(h.submissionTimings.length, 1);
    assert.doesNotMatch(JSON.stringify(timing), /private|Private/);
    assert.equal(h.node("video").files.length, 1, "An unaccepted submission keeps the video for retry");
  }
  {
    const h = harness(), refresh = deferred();
    h.context.respond = async (path) => {
      if (path === "/api/me") return account("available");
      if (path === "/api/assets") return { id: "old-upload" };
      if (path === "/api/jobs/research") return { id: "old-job" };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      throw new Error(path);
    };
    h.context.loadJobs = async () => refresh.promise;
    h.select().onerror();
    const submitting = h.submit();
    await new Promise(setImmediate);
    assert.equal(h.state.submissionTiming.outcome, "queued");
    h.context.secureReset();
    h.context.showApp(user, "new-session-csrf", allowance("available"));
    h.select({ name: "new-session.mp4", size: 1024 }).onerror();
    h.node("createDialog").showModal();
    const selection = h.state.captureCheck;
    refresh.reject(new Error("Old refresh failed"));
    await submitting;
    assert.equal(h.state.captureCheck, selection, "A late accepted submission cannot clear another session's capture");
    assert.equal(h.node("createDialog").open, true);
    assert.equal(h.node("refreshButton").focusCount, 0);
    assert.equal(h.node("toast").textContent, "");
  }
  {
    const h = harness(), upload = deferred();
    h.context.respond = async (path) => path === "/api/me" ? account("available") : upload.promise;
    h.select().onerror();
    const submitting = h.submit();
    await new Promise(setImmediate);
    h.context.secureReset();
    h.state.submissionTiming = { outcome: "new-session" };
    h.advance(5000);
    upload.resolve({ id: "old-private-upload" });
    await submitting;
    assert.equal(h.state.submissionTiming.outcome, "new-session", "A late old upload cannot overwrite the current account's diagnostics");
    assert.equal(h.submissionTimings.length, 0, "Stale sessions publish no diagnostic event");
  }
  {
    const h = harness(), fetch = h.context.fetch;
    let attempts = 0;
    h.context.respond = async (path) => {
      if (path === "/api/me") return account("available");
      if (path === "/api/assets") { h.advance(1000); return { id: "upload" }; }
      if (path === "/api/jobs/research") return { id: "job" };
      if (path.startsWith("/api/jobs?")) return { jobs: [], nextCursor: null };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      throw new Error(path);
    };
    h.context.fetch = async (path, options) => {
      if (path === "/api/assets" && ++attempts === 1) { h.advance(2000); throw new Error("Connection interrupted"); }
      return fetch(path, options);
    };
    h.select().onerror();
    const submitting = h.submit();
    await new Promise(setImmediate);
    const retry = [...h.timers.values()].find(timer => timer.delay === 250);
    assert.ok(retry);
    h.advance(250);
    retry.callback();
    await submitting;
    assert.equal(attempts, 2);
    assert.equal(h.state.submissionTiming.uploadRequestSeconds, 3.25, "Upload timing includes existing transport retry and backoff");
    assert.equal(h.submissionTimings.length, 1, "A transport retry still produces one submission receipt");
  }
  {
    const h = harness();
    const retention = { terminalJobSeconds: 7 * 86400, unattachedUploadSeconds: 3600, workspaceExpiresAt: null };
    h.context.respond = async () => ({ ...account("available"), retention });
    await h.context.refreshAccount();
    assert.match(h.node("creationRetention").textContent, /7 days after processing finishes/);
    assert.match(h.node("creationRetention").textContent, /does not restore video processing credits/);
    assert.match(h.node("managementRetention").textContent, /Unused uploads are removed after 1 hour/);
    const expiry = Date.now() / 1000 + 600;
    h.context.showApp({ ...user, accountType: "trial" }, "csrf", null, { ...retention, workspaceExpiresAt: expiry });
    assert.match(h.node("creationRetention").textContent, /This playground and its scenes expire/);
    assert.ok(h.node("creationRetention").textContent.includes(h.context.formatDate(expiry)));
    assert.doesNotMatch(h.node("creationRetention").textContent, /7 days|credits/);
    h.context.showApp(user, "csrf", allowance("available"), retention);
    assert.doesNotMatch(h.node("creationRetention").textContent, /This playground/);
    const job = { id: "expiry-test", displayName: "Test scene", engineId: "synthetic-sample-v1", state: "ready",
      expiresAt: expiry, createdAt: expiry - 86400, stage: "ready", progress: 1, provenance: {}, artifacts: [],
      usedUnits: 0, reservedUnits: 0 };
    h.state.jobs = [job];
    h.state.selectedId = job.id;
    h.context.renderJobs();
    assert.ok(h.node("jobList").children[0].children[0].children[2].textContent.includes(h.context.formatDate(expiry)));
    assert.ok(h.node("managementJobList").children[0].children[1].children[1].textContent.includes(h.context.formatDate(expiry)));
    h.context.respond = async () => job;
    await h.renderRealJobDetail();
    assert.ok(h.node("detailMeta").textContent.includes(`Expires ${h.context.formatDate(expiry)}`));
    assert.match(h.context.expiryLabel({ expiresAt: 100 }), /^Removal due /);
    assert.equal(h.context.expiryLabel({ expiresAt: null }), "");
  }
  {
    const h = harness();
    const steps = Array.from({ length: 5 }, (_, i) => h.node(`step-${i}`));
    h.node("stageList").querySelectorAll = () => steps;
    let job = { id: "processing-a", displayName: "Studio", engineId: "lingbot-research-v1",
      state: "running", stage: "reconstructing", progress: 0.3, provenance: {}, artifacts: [],
      usedUnits: 0, reservedUnits: 0 };
    h.state.selectedId = job.id;
    h.context.respond = async () => job;
    await h.renderRealJobDetail();
    assert.equal(h.node("progressTitle").textContent, "Building your space");
    assert.equal(h.node("progressBar").getAttribute("aria-valuenow"), "30");
    assert.equal(h.node("progressFill").style.transform, "scaleX(0.3)");
    assert.equal(h.node("progressFill").style.transition, "none", "first render does not animate from another scene");
    assert.equal(steps[2].getAttribute("aria-current"), "step");
    assert.equal(steps[1].classList.contains("complete"), true);
    job = { ...job, stage: "storing", progress: 0.92 };
    await h.renderRealJobDetail();
    assert.equal(h.node("progressTitle").textContent, "Saving your scene");
    assert.equal(h.node("progressFill").style.transform, "scaleX(0.92)");
    assert.equal(h.node("progressFill").style.transition, "", "same-job updates use the CSS transition");
    assert.equal(steps[3].getAttribute("aria-current"), "step", "storing stays in the finishing step");
    assert.equal(steps[2].getAttribute("aria-current"), undefined);
    let mutations = 0;
    for (const node of [h.node("progressSection"), h.node("progressBar"), ...steps]) {
      const original = node.setAttribute;
      node.setAttribute = function (...args) { mutations++; return original.apply(this, args); };
    }
    await h.renderRealJobDetail();
    assert.equal(mutations, 0, "unchanged polling does not rewrite progress accessibility attributes");
    for (const [stage, expectedStep] of [["queued", 0], ["validating", 1], ["uploading_to_gpu", 1], ["generating", 2], ["exporting", 3]]) {
      job = { ...job, stage, state: stage === "queued" ? "queued" : "running" };
      await h.renderRealJobDetail();
      assert.equal(steps[expectedStep].getAttribute("aria-current"), "step", stage);
    }
    job = { ...job, state: "running", stage: "reconstructing", cancellationRequested: true };
    await h.renderRealJobDetail();
    assert.equal(h.node("progressTitle").textContent, "Stopping safely", "late worker stage updates cannot hide pending cancellation");
    assert.equal(steps.some((step) => step.hasAttribute("aria-current")), false);
    for (const [state, title] of [["failed", "We couldn't finish this scene"], ["cancelled", "Scene creation cancelled"]]) {
      job = { ...job, state, stage: state };
      await h.renderRealJobDetail();
      assert.equal(h.node("progressTitle").textContent, title, "terminal state wins over the cancellation flag");
      assert.equal(h.node("cancelButton").hidden, true);
      assert.equal(h.node("progressSection").dataset.status, state);
    }
    job = { ...job, state: "queued", stage: "recovered", progress: 0, cancellationRequested: false };
    await h.renderRealJobDetail();
    assert.match(h.node("progressDescription").textContent, /queued to resume/);
    for (const [progress, value] of [[NaN, "0"], [-0.5, "0"], [1.5, "100"]]) {
      job = { ...job, state: "running", stage: "new-stage", progress };
      await h.renderRealJobDetail();
      assert.equal(h.node("progressBar").getAttribute("aria-valuenow"), value);
      assert.equal(steps.some((step) => step.hasAttribute("aria-current")), false);
    }
    job = { ...job, id: "processing-b", stage: "validating", progress: 0.05 };
    h.state.selectedId = job.id;
    await h.renderRealJobDetail();
    assert.equal(h.node("progressFill").style.transition, "none");
    job = { ...job, state: "ready", stage: "ready", progress: 1 };
    await h.renderRealJobDetail();
    assert.equal(h.node("progressSection").hidden, true, "finished scenes hand over to the viewer");
    h.context.clearDetail();
    assert.equal(h.node("progressSection").hidden, true);
    assert.equal(h.node("progressSection").dataset.jobId, undefined);
  }

  {
    let now = 1700000000000;
    const job = { id: "long-running-scene", displayName: "Room", engineId: "lingbot-research-v1",
      state: "queued", stage: "queued", progress: 0, provenance: {}, artifacts: [],
      createdAt: now / 1000 - 79, startedAt: null, usedUnits: 0, reservedUnits: 0 };
    const open = async () => {
      const h = harness();
      h.context.Date = class extends Date { static now() { return now; } };
      h.state.jobs = [job];
      h.state.selectedId = job.id;
      h.context.renderJobDetail = h.renderRealJobDetail;
      h.context.respond = async path => path.startsWith("/api/jobs?") ? { jobs: [job], nextCursor: null } : job;
      await h.renderRealJobDetail();
      return h;
    };
    const h = await open();
    assert.equal(h.node("progressElapsed").textContent, "1m 19s since submission, including queue time.");
    assert.equal(h.node("progressElapsed").hidden, false);
    assert.match(h.node("progressNote").textContent, /close this page and return/);
    Object.assign(job, { state: "running", stage: "reconstructing", progress: 0.3, startedAt: now / 1000 });
    now += 61000;
    await h.context.pollJobs();
    assert.equal(h.node("progressElapsed").textContent, "2m 20s since submission, including queue time.");
    assert.equal(h.node("progressBar").getAttribute("aria-valuenow"), "30", "Elapsed time never advances the stage percentage");
    assert.equal((await open()).node("progressElapsed").textContent, h.node("progressElapsed").textContent,
      "Reopening the scene derives the same age from its original submission");
    now += 3600000;
    await h.context.pollJobs();
    assert.equal(h.node("progressElapsed").textContent, "1h 2m since submission, including queue time.");
    for (const createdAt of [undefined, null, NaN, Infinity, -1, now / 1000 + 10]) {
      h.context.updateProgress({ ...job, createdAt });
      assert.equal(h.node("progressElapsed").hidden, true, "Missing, invalid or future timestamps do not invent an age");
      assert.equal(h.node("progressElapsed").textContent, "");
    }
    for (const status of [{ cancellationRequested: true }, { state: "failed" }, { state: "cancelled" }, { state: "ready" }]) {
      h.context.respond = async () => ({ ...job, ...status });
      await h.renderRealJobDetail();
      assert.equal(h.node("progressElapsed").hidden, true, "Cancellation and completion remove the active wait counter");
      assert.equal(h.node("progressElapsed").textContent, "");
      if (status.state !== "ready") assert.doesNotMatch(h.node("progressNote").textContent, /close this page/);
    }
    h.context.respond = async () => ({ ...job, id: "newer-scene", createdAt: now / 1000 - 5 });
    h.state.selectedId = "newer-scene";
    await h.renderRealJobDetail();
    assert.equal(h.node("progressElapsed").textContent, "0m 5s since submission, including queue time.");
    assert.ok(h.requests.every(request => !request.options.method || request.options.method === "GET"));
    assert.match(markup, /<p class="progress-note" id="progressElapsed" hidden><\/p>/,
      "The ticking age stays outside the live status region");
  }

  {
    const h = harness();
    for (const remaining of [2, 1, 0]) {
      h.context.showApp(user, "csrf", allowance(remaining ? "available" : "used", remaining));
      assert.equal(h.node("researchStatus").textContent,
        remaining ? `${remaining} of 2 videos remaining` : "Both videos used");
      assert.equal(h.node("video").disabled, remaining === 0);
    }
  }
  {
    const h = harness();
    h.context.showApp({ ...user, accountType: "owner" }, "csrf", null);
    assert.equal(h.node("video").disabled, false);
    assert.equal(h.node("researchStatus").textContent, "Owner account · No video limit");
    assert.match(h.node("researchReason").textContent, /Project spending/);
  }
  for (const fails of [false, true]) {
    const h = harness(), pending = deferred(), button = h.node("logoutButton");
    h.select();
    h.context.respond = (path, options) => {
      assert.equal(path, "/api/session");
      assert.equal(options.method, "DELETE");
      return pending.promise;
    };
    const signingOut = button.events.get("click")();
    assert.equal(button.disabled, true);
    assert.equal(button.textContent, "Signing out…");
    assert.equal(h.node("appView").hidden, false, "keep the session visible until revocation succeeds");
    await button.events.get("click")();
    assert.equal(h.requests.length, 1, "a repeated click cannot submit another logout");
    if (fails) pending.reject(new Error("Connection unavailable"));
    else pending.resolve({});
    await signingOut;
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, "Sign out");
    assert.equal(h.node("appView").hidden, !fails);
    if (fails) {
      assert.equal(h.node("toast").textContent, "Sign out failed: Connection unavailable");
      h.context.respond = async () => ({});
      await button.events.get("click")();
      assert.equal(h.node("appView").hidden, true, "logout can be retried after failure");
    }
    assert.equal(h.node("video").files.length, 0, "logout clears the private capture selection");
    assert.equal(h.state.controllers.size, 0);
  }
  {
    const h = harness();
    const pending = Object.fromEntries(["assets", "shares", "jobs"].map((name) => [name, deferred()]));
    h.context.respond = (path) => pending[path.split("/").at(-1).split("?")[0]].promise;
    h.click({ manageWorkspace: "" });
    const status = h.node("requestStatus"), dialog = h.node("managementDialog");
    assert.equal(status.parentNode, dialog, "management loading feedback belongs to the active modal");
    assert.equal(dialog.children[0], status, "pending feedback precedes the scrollable inventory");
    assert.equal(status.hidden, false);
    assert.equal(h.state.controllers.size, 3);
    pending.assets.resolve({ assets: [], nextCursor: null });
    await new Promise(setImmediate);
    assert.equal(status.hidden, false, "one completed request cannot hide other pending requests");
    pending.shares.reject(new Error("Shares unavailable"));
    await new Promise(setImmediate);
    assert.equal(h.node("toast").textContent, "Shares unavailable");
    assert.equal(h.node("toast").parentNode, dialog);
    assert.equal(status.hidden, false, "an inventory error cannot hide the pending scene request");
    pending.jobs.resolve({ jobs: [], nextCursor: null });
    await new Promise(setImmediate);
    assert.equal(status.hidden, true);
    assert.equal(h.context.document.body.getAttribute("aria-busy"), "false");
  }
  {
    const h = harness(), pending = deferred();
    h.context.respond = () => pending.promise;
    const request = h.context.api("/api/me");
    const status = h.node("requestStatus"), body = h.context.document.body;
    assert.equal(status.parentNode, body);
    h.context.openCreateScene({ refresh: false });
    assert.equal(status.parentNode, h.node("createDialog"), "opening a dialog carries existing pending feedback into it");
    const confirmation = h.context.confirmAction("Continue?", "Test confirmation", "Continue");
    assert.equal(status.parentNode, h.node("confirmDialog"), "only the front modal owns the indicator");
    h.node("confirmCancel").events.get("click")();
    assert.equal(await confirmation, false);
    assert.equal(status.parentNode, h.node("createDialog"), "closing a nested dialog restores the underlying dialog's feedback");
    h.node("createDialog").close();
    await Promise.resolve();
    assert.equal(status.parentNode, body, "native Escape/close returns ongoing feedback to the page");
    assert.equal(status.classList.contains("dialog-request-status"), false);
    assert.equal(status.hidden, false);
    pending.resolve(account("available"));
    await request;
    assert.equal(status.hidden, true);
  }
  {
    const h = harness(), oldPending = deferred(), currentPending = deferred();
    h.context.respond = () => oldPending.promise;
    h.context.openCreateScene({ refresh: false });
    const oldRequest = h.context.api("/api/me");
    const stale = assert.rejects(oldRequest, { name: "AbortError" });
    const status = h.node("requestStatus"), body = h.context.document.body;
    h.context.secureReset();
    assert.equal(h.requests[0].options.signal.aborted, true);
    assert.equal(status.hidden, true, "session reset clears feedback before an aborted transport settles");
    assert.equal(status.parentNode, body);
    assert.equal(body.getAttribute("aria-busy"), "false");
    h.context.respond = () => currentPending.promise;
    const currentRequest = h.context.api("/api/me");
    oldPending.resolve(account("available"));
    await stale;
    assert.equal(status.hidden, false, "late old-session cleanup cannot clear a new request's indicator");
    assert.equal(body.getAttribute("aria-busy"), "true");
    currentPending.resolve(account("available"));
    await currentRequest;
    assert.equal(status.hidden, true);
    assert.equal(body.getAttribute("aria-busy"), "false");
  }
  {
    const h = harness(), sharePost = deferred(), shares = deferred();
    h.node("shareButton").dataset.artifactId = "art-test";
    h.state.selectedId = "job-test";
    h.context.respond = (path, options) => {
      if (path === "/api/artifacts/art-test/shares" && options.method === "POST") return sharePost.promise;
      if (path.startsWith("/api/shares")) return shares.promise;
      throw new Error(`Unexpected request: ${path}`);
    };
    const sharing = h.node("shareButton").events.get("click")();
    const deleting = h.node("deleteButton").events.get("click")();
    assert.equal(h.node("confirmDialog").open, true);
    sharePost.resolve({ url: "/s#local-test" });
    await new Promise(setImmediate);
    assert.equal(h.node("shareDialog").open, true);
    assert.equal(h.node("requestStatus").parentNode, h.node("shareDialog"),
      "a late Share response opens above confirmation despite its earlier DOM position");
    assert.equal(h.node("requestStatus").hidden, false);
    shares.reject(new Error("Share inventory unavailable"));
    await sharing;
    assert.equal(h.node("toast").parentNode, h.node("shareDialog"), "errors use the same front dialog");
    assert.equal(h.node("requestStatus").hidden, true);
    h.node("shareDialog").close();
    await Promise.resolve();
    assert.equal(h.node("requestStatus").parentNode, h.node("confirmDialog"));
    h.node("confirmCancel").events.get("click")();
    await deleting;
    assert.equal(h.requests.some((request) => request.method === "DELETE"), false);
    assert.equal(h.node("requestStatus").parentNode, h.context.document.body);
  }
  {
    const h = harness();
    const video = h.select();
    assert.equal(h.node("researchButton").disabled, true, "wait for metadata before upload");
    video.duration = 12;
    video.onloadedmetadata();
    assert.equal(h.node("researchButton").disabled, false);
    for (const state of [null, "processing", "used", "retry_later"]) {
      h.context.showApp(user, "csrf", state && allowance(state));
      assert.equal(h.node("video").disabled, true, `block picker for ${state}`);
      assert.equal(h.node("researchButton").disabled, true, `block submit for ${state}`);
    }
    h.context.showApp(user, "csrf");
    assert.equal(h.node("video").disabled, true, "missing Google allowance fails closed");
    h.context.showApp({ ...user, accountType: "operator" }, "csrf", null);
    assert.equal(h.node("researchButton").disabled, false, "operator has no one-video allowance");
  }
  {
    const h = harness();
    h.select({ name: "large.mp4", size: config.maxUploadBytes + 1 });
    assert.equal(h.videos.length, 0, "reject size before creating a metadata URL");
    assert.equal(h.node("video").getAttribute("aria-invalid"), "true");
    let video = h.select();
    video.duration = 30.1;
    video.onloadedmetadata();
    assert.equal(h.node("researchButton").disabled, true);
    assert.match(h.node("captureMessage").textContent, /up to 30 seconds/);
    assert.equal(h.revokedUrls.length, 1);
    video = h.select();
    video.onerror();
    assert.equal(h.node("researchButton").disabled, false, "unsupported metadata falls back to server validation");
    assert.match(h.node("captureMessage").textContent, /checked after upload/);
    video = h.select();
    const staleCallback = video.onloadedmetadata;
    const replacement = h.select({ name: "replacement.mov", size: 2048 });
    video.duration = 100;
    staleCallback();
    assert.equal(h.state.captureCheck.status, "checking", "old selection cannot reject the replacement");
    replacement.duration = 5;
    replacement.onloadedmetadata();
    assert.equal(h.state.captureCheck.status, "valid");
    video = h.select();
    const afterLogout = video.onloadedmetadata;
    h.context.showLogin();
    afterLogout();
    assert.equal(h.state.captureCheck, null);
    assert.equal(h.node("captureMessage").textContent, "");
    assert.equal(h.createdUrls.length, h.revokedUrls.length, "every metadata URL is released, including replacement and logout");
    assert.equal(h.timers.size, 0, "metadata checks leave no timeout after teardown");
  }
  {
    const h = harness();
    h.select();
    const timeout = [...h.timers.values()].find((timer) => timer.delay === 10000);
    timeout.callback();
    assert.equal(h.state.captureCheck.status, "fallback", "a stalled decoder cannot block upload indefinitely");
    assert.equal(h.revokedUrls.length, 1);
  }
  {
    const h = harness();
    h.select().onerror();
    h.context.respond = async () => account("used");
    await h.submit();
    assert.deepEqual(h.requests.map((request) => request.path), ["/api/me", "/api/engines"], "fresh used allowance stops before bytes are uploaded");
    assert.equal(h.node("researchButton").disabled, true);
    assert.match(h.node("researchMessage").textContent, /used/);
  }
  {
    const h = harness(), response = deferred();
    h.select().onerror();
    h.context.respond = () => response.promise;
    const pending = h.submit();
    const focused = h.windowEvents.get("focus")();
    assert.equal(h.requests.length, 2, "focus and pre-upload share one account and capacity refresh");
    assert.equal(h.node("video").disabled, true);
    assert.equal(h.node("researchButton").disabled, true);
    response.resolve(account("used"));
    await Promise.all([pending, focused]);
    assert.equal(h.requests.length, 2);
    assert.equal(h.state.uploading, false);
  }
  {
    const h = harness();
    let checks = 0;
    h.context.respond = async (path) => {
      if (path === "/api/me") return account(++checks === 1 ? "available" : "processing");
      if (path === "/api/assets") return { id: "upload-1" };
      if (path === "/api/jobs/research") return { id: "job-1" };
      if (path.startsWith("/api/jobs?")) return { jobs: [{ id: "job-1", engineId: "lingbot-research-v1", state: "queued" }], nextCursor: null };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      throw new Error(path);
    };
    h.select().onerror();
    await h.submit();
    assert.equal(checks, 2, "refresh allowance before upload and after queue");
    assert.equal(h.state.reconstructionAllowance.state, "processing");
    assert.equal(h.node("researchButton").disabled, true);
    assert.equal(h.requests.filter((request) => request.method === "POST").length, 2);
    const submission = h.requests.find((request) => request.path === "/api/jobs/research");
    assert.equal(JSON.parse(submission.options.body).assetId, "upload-1");
    await h.context.loadJobs();
    assert.equal(checks, 2, "unchanged job polls do not poll the account");
    h.context.respond = async (path) => path === "/api/me" ? account("used")
      : { jobs: [{ id: "job-1", engineId: "lingbot-research-v1", state: "ready" }], nextCursor: null };
    await h.context.loadJobs();
    assert.equal(h.state.reconstructionAllowance.state, "used", "terminal transition refreshes included-video status");
    const requests = h.requests.length;
    await h.context.loadJobs();
    assert.equal(h.requests.length, requests + 1, "terminal job is not a perpetual account poll");
  }
  {
    const h = harness(), response = deferred();
    h.select().onerror();
    h.context.respond = () => response.promise;
    const oldUpload = h.submit();
    h.context.showLogin();
    h.state.uploading = true; // A later session owns this lock.
    response.resolve(account("available"));
    await oldUpload;
    assert.equal(h.state.principal, "", "stale account response does not restore a signed-out identity");
    assert.equal(h.state.captureCheck, null);
    assert.equal(h.state.uploading, true, "old submit cleanup cannot unlock the next session");
    assert.equal(h.requests.length, 2, "stale preflight never uploads");
  }
  {
    const h = harness(), body = deferred(), responseReady = deferred();
    h.context.fetch = async () => {
      responseReady.resolve();
      return { ok: true, status: 200, headers: new Headers(), json: () => body.promise };
    };
    const refresh = h.context.refreshAccount();
    await responseReady.promise;
    await Promise.resolve();
    h.context.showLogin();
    body.resolve(account("available"));
    await assert.rejects(refresh, { name: "AbortError" });
    assert.equal(h.node("appView").hidden, true, "logout during JSON decoding keeps the private view closed");
  }
  {
    const h = harness("?signin=capacity");
    h.context.showApp({ ...user, accountType: "trial" }, "csrf");
    h.context.respond = async () => ({ ...config, newAccountsAvailable: false });
    await h.context.loadPublicConfig();
    assert.equal(h.node("googleLogin").hidden, false, "returning Google accounts can still sign in");
    assert.equal(h.context.location.hash, "#signin", "callback failures route to returning sign-in");
    assert.equal(h.context.location.search, "", "callback feedback is consumed from the URL");
    assert.equal(h.node("trialButton").hidden, true, "full signup never promotes the synthetic playground");
    assert.equal(h.node("googleLoginLabel").textContent, "Continue with Google");
    assert.match(h.node("onboardingStatus").textContent, /Sign in securely/);
    assert.equal(h.node("loginView").hidden, true);
    assert.equal(h.node("signinNotice").hidden, false, "capacity notice survives restoring an existing trial session");
    assert.match(h.node("signinNotice").textContent, /currently full/);
    assert.match(h.node("captureLimits").textContent, /30 seconds.*10.0 MiB/);
    h.context.respond = async () => ({ ...config });
    await h.context.loadPublicConfig();
    assert.equal(h.node("googleLogin").hidden, false);
    assert.equal(h.node("trialButton").hidden, true, "open signup also keeps the sample CTA hidden");
    const unknown = harness("?signin=toString");
    await unknown.context.loadPublicConfig();
    assert.equal(unknown.node("signinNotice").hidden, true);
  }
  {
    const h = harness(), response = deferred(), started = deferred();
    h.state.jobs = [{ id: "job-1", engineId: "lingbot-research-v1", state: "queued" }];
    h.context.respond = async (path) => {
      if (path === "/api/me") { started.resolve(); return response.promise; }
      return { jobs: [{ id: "job-1", engineId: "lingbot-research-v1", state: "ready" }], nextCursor: null };
    };
    const loading = h.context.loadJobs();
    await started.promise;
    h.context.showLogin();
    response.resolve(account("used"));
    await loading;
    assert.equal(h.node("appView").hidden, true);
    assert.equal(h.state.pollTimer, null, "terminal refresh cannot restart polling after logout");
    assert.equal(h.timers.size, 0);
  }
  {
    const h = harness(), snapshot = deferred();
    let checks = 0;
    h.state.jobs = [{ id: "job-1", engineId: "lingbot-research-v1", state: "queued" }];
    h.context.respond = async (path) => path === "/api/me"
      ? (++checks === 1 ? snapshot.promise : account("used"))
      : { jobs: [{ id: "job-1", engineId: "lingbot-research-v1", state: "ready" }], nextCursor: null };
    const focus = h.context.revalidateSession();
    const terminal = h.context.loadJobs();
    await new Promise(setImmediate);
    snapshot.resolve(account("processing"));
    await Promise.all([focus, terminal]);
    assert.equal(checks, 2, "completion requests a snapshot after the transition");
    assert.equal(h.state.reconstructionAllowance.state, "used");
    await h.context.loadJobs();
    assert.equal(checks, 2, "unchanged terminal polls do not keep refreshing the account");
  }
  {
    const h = harness("?signin=capacity");
    h.context.showApp({ ...user, accountType: "trial" }, "csrf");
    h.context.fetch = async () => { throw new Error("Offline"); };
    await h.context.loadPublicConfig();
    assert.equal(h.node("loginView").hidden, true);
    assert.equal(h.node("signinNotice").hidden, false, "callback feedback is independent of config");
    assert.match(h.node("signinNotice").textContent, /currently full/);
  }
  {
    const h = harness();
    h.context.showApp(user, "csrf", allowance("processing"));
    let checks = 0;
    h.context.respond = async (path) => {
      if (path === "/api/me") { checks++; return account("available"); }
      return { jobs: [{ id: "missed-job", engineId: "lingbot-research-v1", state: "failed" }], nextCursor: null };
    };
    await h.context.loadJobs();
    assert.equal(checks, 1, "initial job snapshot reconciles a missed terminal transition");
    assert.equal(h.state.reconstructionAllowance.state, "available", "failed capture can be retried");
    await h.context.loadJobs();
    assert.equal(checks, 1, "reconciled state does not add recurring account polls");
  }
  {
    const h = harness(), capacity = deferred();
    h.select().onerror();
    h.context.engineResponse = () => capacity.promise;
    const upload = h.submit();
    await new Promise(setImmediate);
    assert.deepEqual(h.requests.map((request) => request.path), ["/api/me", "/api/engines"]);
    assert.equal(h.node("researchButton").disabled, true, "account success cannot unlock a pending capacity check");
    assert.equal(h.node("video").disabled, true);
    capacity.resolve(engines(false));
    await upload;
    assert.equal(h.requests.some((request) => request.method === "POST"), false,
      "full global capacity stops before uploading any bytes");
    assert.equal(h.state.reconstructionAllowance.state, "available");
    assert.equal(h.node("video").disabled, true);
    assert.match(h.node("researchReason").textContent, /preview capacity is full/);
    assert.match(h.node("researchReason").textContent, /remaining videos.*capacity returns/);
    assert.equal(h.node("researchMessage").textContent, "", "the live capacity status owns the pause message");
    h.context.engineResponse = async () => engines();
    await h.windowEvents.get("focus")();
    assert.equal(h.node("researchButton").disabled, false, "focus can observe capacity reopening");
    assert.equal(h.node("video").disabled, false);
  }
  {
    const h = harness();
    h.state.engine = engines(false).engines[0];
    for (const state of ["used", "processing", "retry_later"]) {
      h.context.showApp(user, "csrf", allowance(state));
      assert.equal(h.node("researchReason").textContent, `Allowance: ${state}`,
        "global capacity does not overwrite the user's existing restriction");
    }
  }
  {
    const h = harness();
    const operator = { user: { ...user, accountType: "operator" }, csrfToken: "csrf", reconstructionAllowance: null };
    h.context.showApp(operator.user, "csrf");
    h.context.respond = async () => operator;
    h.select().onerror();
    h.context.engineResponse = async () => { throw new Error("Capacity check offline"); };
    await h.submit();
    assert.equal(h.requests.some((request) => request.method === "POST"), false);
    assert.equal(h.state.engine, null);
    assert.equal(h.node("video").disabled, true, "operator upload also fails closed on a failed capacity check");
    assert.equal(h.node("researchButton").disabled, true);
    assert.match(h.node("researchReason").textContent, /could not be confirmed/);
    h.context.engineResponse = async () => engines();
    await h.windowEvents.get("focus")();
    assert.equal(h.node("researchButton").disabled, false, "a successful check restores operator upload");
  }
  {
    const h = harness(), snapshot = deferred();
    let checks = 0;
    h.context.engineResponse = async () => ++checks === 1 ? snapshot.promise : engines(false);
    const oldRefresh = h.context.refreshAccount();
    const freshRefresh = h.context.refreshAccount({ fresh: true });
    await new Promise(setImmediate);
    assert.equal(checks, 1, "the fresh refresh waits for the entire preceding account/capacity pair");
    snapshot.resolve(engines());
    await Promise.all([oldRefresh, freshRefresh]);
    assert.equal(checks, 2);
    assert.equal(h.requests.filter((request) => request.path === "/api/me").length, 2);
    assert.equal(h.state.engine.available, false, "the later capacity snapshot wins");
    assert.equal(h.node("video").disabled, true);
  }
  {
    const h = harness(), capacity = deferred();
    h.context.engineResponse = () => capacity.promise;
    h.select().onerror();
    const oldUpload = h.submit();
    await new Promise(setImmediate);
    h.context.showLogin();
    h.state.uploading = true;
    capacity.resolve(engines());
    await oldUpload;
    assert.equal(h.state.engine, null, "late engine response cannot restore signed-out state");
    assert.equal(h.state.uploading, true, "late preflight cannot unlock a new session's upload");
    assert.equal(h.requests.some((request) => request.method === "POST"), false);
  }
  {
    const h = harness();
    const operator = { user: { ...user, accountType: "operator" }, csrfToken: "csrf", reconstructionAllowance: null };
    h.context.showApp(operator.user, "csrf");
    h.state.jobs = [{ id: "operator-job", engineId: "lingbot-research-v1", state: "queued" }];
    h.context.respond = async (path) => path === "/api/me" ? operator
      : { jobs: [{ id: "operator-job", engineId: "lingbot-research-v1", state: "ready" }], nextCursor: null };
    h.context.engineResponse = async () => engines(false);
    await h.context.loadJobs();
    assert.equal(h.state.engine.available, false, "operator job completion also refreshes global capacity");
    assert.equal(h.node("researchReason").textContent, capacityMessage);
  }
  {
    const h = harness();
    h.context.respond = async (path) => {
      if (path === "/api/me") return account("available");
      if (path.startsWith("/api/jobs?")) return { jobs: [], nextCursor: null };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      if (path.startsWith("/api/shares?")) return { shares: [], nextCursor: null };
      throw new Error(path);
    };
    await h.context.initialize();
    assert.equal(h.requests.filter((request) => request.path === "/api/engines").length, 1,
      "initialization fetches capacity once");
    h.context.engineResponse = async () => engines(false);
    await h.node("refreshButton").events.get("click")();
    assert.equal(h.state.engine.available, false, "manual refresh updates account and capacity together");
  }
  for (const failure of ["transport", "success-body", "error-body", "timeout"]) {
    for (const reset of [false, true]) {
      const h = harness(), deferredFailure = deferred();
      h.context.respond = async () => {
        if (failure === "transport" || failure === "timeout") return deferredFailure.promise;
        const response = new Response("{}", { status: failure === "error-body" ? 403 : 200 });
        response.json = () => deferredFailure.promise;
        return response;
      };
      const pending = h.context.api("/api/session", { method: "POST", json: { token: "synthetic-token" } })
        .catch(error => error);
      await new Promise(setImmediate);
      if (failure === "timeout") [...h.timers.values()].find(timer => timer.delay === 60000).callback();
      if (reset) {
        h.context.showLogin();
        h.context.showApp(user, "current-csrf", allowance("available"));
        h.context.toast("Current session feedback");
      }
      if (failure === "error-body") deferredFailure.resolve({ detail: "Request denied" });
      else deferredFailure.reject(failure === "timeout" ? new DOMException("Timed out", "AbortError")
        : new TypeError("Request or body failed"));
      const error = await pending;
      if (reset) {
        assert.equal(error.name, "AbortError", `${failure} from an old session must be discarded`);
        assert.equal(h.state.csrf, "current-csrf");
        assert.equal(h.node("toast").textContent, "Current session feedback");
      } else {
        assert.match(error.message, failure === "timeout" ? /request timed out.*Refresh/ :
          failure === "error-body" ? /Request denied/ : /Request or body failed/);
        if (failure === "error-body") assert.equal(error.status, 403);
      }
      assert.equal(h.requests.length, 1, "An unkeyed sign-in request must not be replayed");
      assert.equal(h.state.controllers.size, 0);
      assert.equal(h.state.foregroundRequests.size, 0);
      assert.equal([...h.timers.values()].some(timer => timer.delay === 60000), false,
        "Settled requests release their deadline");
    }
  }
  for (const outcome of ["success", "jobs-failure", "assets-failure", "shares-failure", "account-failure", "engines-failure", "rejected", "unauthorized", "expired", "reset-request", "reset-transport", "reset-refresh"]) {
    const h = harness("#signin"), pending = deferred();
    h.context.showLogin();
    h.node("token").value = "  synthetic-test-token  ";
    const identity = { user: { ...user, accountType: "operator" }, csrfToken: "accepted-csrf" };
    const unavailable = () => new Response(JSON.stringify({ detail: "Workspace read unavailable" }), { status: 503 });
    h.context.respond = async (path, options) => {
      if (path === "/api/session") {
        assert.equal(options.method, "POST");
        assert.equal(JSON.parse(options.body).token, "synthetic-test-token");
        if (["reset-request", "reset-transport"].includes(outcome)) return pending.promise;
        if (["rejected", "unauthorized"].includes(outcome)) {
          return new Response(JSON.stringify({ detail: "Invalid workspace token" }), { status: outcome === "rejected" ? 403 : 401 });
        }
        return identity;
      }
      if (path === "/api/me") {
        if (outcome === "account-failure") return unavailable();
        if (outcome === "expired") return new Response("{}", { status: 401 });
        return identity;
      }
      for (const kind of ["jobs", "assets", "shares"]) {
        if (path.startsWith(`/api/${kind}?`)) {
          if (kind === "jobs" && outcome === "reset-refresh") return pending.promise;
          return outcome === `${kind}-failure` ? unavailable() : { [kind]: [], nextCursor: null };
        }
      }
      throw new Error(path);
    };
    if (outcome === "engines-failure") h.context.engineResponse = async () => unavailable();
    const entry = h.node("loginForm").events.get("submit")({ preventDefault() {},
      currentTarget: { querySelector: () => h.node("loginButton") } });
    if (outcome.startsWith("reset-")) {
      await new Promise(setImmediate);
      h.context.showLogin();
      h.context.showApp(user, "current-csrf", allowance("available"));
      h.context.toast("Current session feedback");
      h.node("loginMessage").textContent = "Current sign-in message";
      if (outcome === "reset-transport") pending.reject(new TypeError("Old transport failure"));
      else pending.resolve(outcome === "reset-request" ? identity : unavailable());
    }
    await entry;
    assert.equal(h.node("loginButton").disabled, false);
    assert.equal(h.requests.filter(request => request.path === "/api/session").length, 1);
    if (outcome.endsWith("-failure")) {
      assert.equal(h.node("appView").hidden, false);
      assert.equal(h.state.csrf, "accepted-csrf", "A workspace read failure preserves the accepted session");
      assert.equal(h.node("loginMessage").textContent, "");
      assert.equal(h.node("token").getAttribute("aria-invalid"), undefined);
      assert.equal(h.node("toast").hidden, false);
      assert.match(h.node("toast").textContent, /Signed in, but the workspace couldn't finish loading.*Reload this page/);
      assert.equal(h.node("workspaceMain").focusCount, 1);
    } else if (["rejected", "unauthorized"].includes(outcome)) {
      assert.equal(h.node("appView").hidden, true);
      assert.equal(h.node("token").getAttribute("aria-invalid"), "true");
      assert.match(h.node("loginMessage").textContent, outcome === "rejected" ? /Invalid workspace token/ : /Your session ended/);
    } else if (outcome.startsWith("reset-")) {
      assert.equal(h.state.csrf, "current-csrf");
      assert.equal(h.node("toast").textContent, "Current session feedback");
      assert.equal(h.node("loginMessage").textContent, "Current sign-in message");
      assert.equal(h.node("token").getAttribute("aria-invalid"), undefined);
      assert.equal(h.node("workspaceMain").focusCount, 0);
    } else if (outcome === "expired") {
      assert.equal(h.node("appView").hidden, true);
      assert.equal(h.node("toast").textContent, "");
      assert.equal(h.node("token").getAttribute("aria-invalid"), undefined);
      assert.equal(h.node("workspaceMain").focusCount, 0);
    } else {
      assert.equal(h.node("appView").hidden, false);
      assert.equal(h.node("loginMessage").textContent, "");
      assert.equal(h.node("workspaceMain").focusCount, 1);
    }
  }
  for (const accountType of ["operator", "trial"]) {
    const h = harness(), capacity = deferred();
    const identity = { user: { ...user, accountType }, csrfToken: "csrf", reconstructionAllowance: null };
    let checks = 0;
    h.context.engineResponse = async () => ++checks === 1 ? capacity.promise : engines(false);
    h.context.respond = async (path) => {
      if (["/api/session", "/api/trial", "/api/me"].includes(path)) return identity;
      if (path.startsWith("/api/jobs?")) return { jobs: [], nextCursor: null };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      if (path.startsWith("/api/shares?")) return { shares: [], nextCursor: null };
      throw new Error(path);
    };
    h.node("sampleButton").click = () => {};
    const entry = accountType === "operator"
      ? h.node("loginForm").events.get("submit")({ preventDefault() {},
        currentTarget: { querySelector: () => h.node("loginButton") } })
      : h.node("trialButton").events.get("click")();
    await new Promise(setImmediate);
    const newer = h.context.refreshAccount({ fresh: true });
    await new Promise(setImmediate);
    assert.equal(checks, 1, `${accountType} entry participates in the shared refresh coordinator`);
    capacity.resolve(engines());
    await Promise.all([entry, newer]);
    assert.equal(checks, 2);
    assert.equal(h.state.engine.available, false, "older entry response cannot overwrite newer capacity");
    assert.equal(h.node("video").disabled, true);
  }
  {
    const h = harness();
    h.context.showLogin();
    assert.equal(h.node("loginView").hidden, false, "first arrival shows the public landing");
    assert.equal(h.node("accountView").hidden, true);
    h.click({ accountEntry: "signup" });
    assert.equal(h.context.location.hash, "#signup");
    assert.equal(h.node("loginView").hidden, true);
    assert.equal(h.node("accountView").hidden, false);
    assert.equal(h.node("appView").hidden, true);
    assert.equal(h.node("googleLogin").hidden, false);
    assert.equal(h.node("trialButton").hidden, true);
    assert.match(h.node("accountTitle").textContent, /Your own space/);
    assert.equal(h.node("accountTitle").focusCount, 1);
    assert.equal(h.node("skipLink").href, "#accountTitle");
    assert.equal(h.requests.length, 0, "Get started opens the account step before contacting Google");
    assert.equal(h.context.location.pathname, "/");

    h.click({ accountEntry: "login" });
    assert.equal(h.context.location.hash, "#signin");
    assert.equal(h.node("accountTitle").textContent, "Welcome back.");
    assert.equal(h.node("accountSwitch").hidden, true);
    assert.equal(h.requests.length, 0, "returning sign-in navigation also waits for explicit Google continuation");
    h.click({ publicHome: "" });
    assert.equal(h.context.location.hash, "");
    assert.equal(h.node("loginView").hidden, false);
    assert.equal(h.node("accountView").hidden, true);
    assert.equal(h.node("skipLink").href, "#loginTitle");
    assert.equal(h.node("loginTitle").focusCount, 1);

    h.context.location.hash = "#signup";
    h.windowEvents.get("popstate")();
    assert.equal(h.node("accountView").hidden, false, "browser back/forward restores the account route");
    h.context.location.hash = "#how-it-works";
    h.windowEvents.get("hashchange")();
    assert.equal(h.node("loginView").hidden, false, "landing section anchors do not enter authentication");
    assert.equal(h.node("accountView").hidden, true);
  }
  {
    const h = harness();
    h.context.showLogin();
    h.state.config = { ...config, newAccountsAvailable: false };
    h.click({ accountEntry: "signup" });
    assert.match(h.node("accountTitle").textContent, /preview is full/);
    assert.equal(h.node("googleLogin").hidden, true, "full capacity does not offer a new-account action");
    assert.equal(h.node("accountSwitch").hidden, false, "existing accounts retain a visible sign-in path");
    assert.equal(h.node("trialButton").hidden, true, "full capacity cannot turn signup into a sample promotion");
    h.click({ accountEntry: "login" });
    assert.equal(h.node("googleLogin").hidden, false);
    assert.equal(h.node("accountTitle").textContent, "Welcome back.");
    h.state.config = { ...config, googleSignIn: false };
    h.context.renderSignInOptions();
    assert.equal(h.node("googleLogin").hidden, true);
    assert.equal(h.node("trialButton").hidden, true, "disabled Google sign-in also does not advertise the sample");
  }
  for (const [surface, targetId] of [
    ["signup", "accountTitle"], ["login", "accountTitle"],
    ["landing", "loginTitle"], ["workspace", "workspaceMain"],
  ]) {
    const h = harness();
    if (surface !== "workspace") h.context.showLogin();
    if (surface === "signup" || surface === "login") h.click({ accountEntry: surface });
    const route = h.context.location.hash;
    const focusCount = h.node(targetId).focusCount;
    let prevented = false;
    h.node("skipLink").events.get("click")({ preventDefault() { prevented = true; } });
    // The anchor's normal default would change the hash and invoke the public router.
    if (!prevented) {
      h.context.location.hash = h.node("skipLink").href;
      h.windowEvents.get("hashchange")();
    }
    assert.equal(prevented, true, `${surface} skip navigation prevents a route-changing fragment jump`);
    assert.equal(h.context.location.hash, route);
    assert.equal(h.node(targetId).focusCount, focusCount + 1, `${surface} skip navigation focuses its visible main content`);
    assert.equal(h.node("accountView").hidden, targetId !== "accountTitle");
    assert.equal(h.node("appView").hidden, surface !== "workspace");
    assert.equal(h.node("loginView").hidden, surface !== "landing");
  }
  for (const signin of ["cancelled", "capacity", "failed", "expired"]) {
    const h = harness(`?signin=${signin}`);
    h.context.showLogin();
    const configReady = deferred();
    h.context.respond = () => configReady.promise;
    const loading = h.context.loadPublicConfig();
    // Startup's account request may finish while the independent config fetch is pending.
    h.context.showLogin();
    assert.equal(h.context.location.hash, "#signin");
    assert.equal(h.node("accountView").hidden, false);
    assert.equal(h.node("signinNotice").hidden, false);
    configReady.resolve({ ...config });
    await loading;
    assert.equal(h.node("googleLogin").hidden, false);
    assert.equal(h.node("trialButton").hidden, true);
  }
  for (const [width, height, invalid] of [[4096, 2160, false], [2160, 4096, false],
    [4097, 2160, true], [2160, 4097, true], [5120, 2880, true],
    [0, 0, false], [NaN, 720, false], [640, Infinity, false], [5120, 0, false]]) {
    const h = harness(), video = h.select();
    Object.assign(video, { duration: 5, videoWidth: width, videoHeight: height });
    video.onloadedmetadata();
    assert.equal(h.state.captureCheck.status, invalid ? "invalid" : "valid");
    assert.equal(h.node("researchButton").disabled, invalid);
    if (invalid) {
      assert.equal(h.node("video").getAttribute("aria-invalid"), "true");
      assert.match(h.node("captureMessage").textContent, /4096px on its longest side/);
      assert.ok(h.node("captureMessage").textContent.includes(`${width} × ${height}px`));
      assert.equal(h.node("capturePreviewPanel").hidden, true);
      assert.equal(h.createdUrls.length, 1);
      assert.equal(h.revokedUrls.length, 1);
      await h.submit();
      assert.equal(h.requests.length, 0, "An oversized video cannot start transfer or processing");
    }
  }
  for (const finish of ["error", "timeout"]) {
    const h = harness(), video = h.select();
    Object.assign(video, { videoWidth: 5120, videoHeight: 2880 });
    if (finish === "error") video.onerror();
    else [...h.timers.values()].find(t => t.delay === 10000).callback();
    assert.equal(h.state.captureCheck.status, "invalid", "Known oversized dimensions still block when duration is unavailable");
    assert.equal(h.node("researchButton").disabled, true);
    assert.equal(h.revokedUrls.length, 1);
  }
  {
    const h = harness();
    h.context.respond = async () => ({ ...config, maxVideoDimension: 2048 });
    await h.context.loadPublicConfig();
    assert.match(h.node("captureLimits").textContent, /2048px longest side/);
    let video = h.select();
    Object.assign(video, { duration: 5, videoWidth: 2049, videoHeight: 1080 }); video.onloadedmetadata();
    assert.equal(h.state.captureCheck.status, "invalid", "Use the configured limit, not a hardcoded default");
    const stale = h.select(), callback = stale.onloadedmetadata;
    Object.assign(stale, { duration: 5, videoWidth: 5120, videoHeight: 2880 });
    video = h.select({ name: "smaller.mp4", size: 1024 });
    Object.assign(video, { duration: 5, videoWidth: 2048, videoHeight: 1080 }); video.onloadedmetadata(); callback();
    assert.equal(h.state.captureCheck.status, "valid");
    assert.equal(h.node("researchButton").disabled, false);
    assert.equal(h.node("video").hasAttribute("aria-invalid"), false);
  }
  {
    const h = harness();
    delete h.state.config.maxVideoDimension;
    const video = h.select();
    Object.assign(video, { duration: 5, videoWidth: 5120, videoHeight: 2880 }); video.onloadedmetadata();
    assert.equal(h.state.captureCheck.status, "valid", "An unavailable local limit leaves server validation authoritative");
  }
  for (const metadataAvailable of [true, false]) {
    const h = harness(), metadata = h.select();
    if (metadataAvailable) {
      Object.assign(metadata, { duration: 12, videoWidth: 1080, videoHeight: 1920 });
      metadata.onloadedmetadata();
      h.node("captureCropButton").events.get("click")();
    } else metadata.onerror();
    const preview = h.node("capturePreview"), previewError = preview.onerror;
    assert.equal(typeof previewError, "function", "Handle an unsupported browser preview");
    previewError();
    assert.equal(preview.hidden, true);
    assert.equal(h.node("capturePreviewPanel").hidden, false);
    assert.equal(h.node("capturePreviewStatus").hidden, false);
    assert.match(h.node("capturePreviewStatus").textContent, /Preview unavailable.*Create scene.*after upload/);
    assert.match(h.node("capturePreviewMeta").textContent, /room.mp4/);
    assert.equal(h.node("captureCropButton").hidden, true);
    assert.equal(h.node("captureCropHelp").hidden, true);
    assert.equal(h.node("capturePreviewPanel").classList.contains("cropped"), false);
    assert.equal(h.node("researchButton").disabled, false);
    assert.equal(h.state.captureCheck.status, metadataAvailable ? "valid" : "fallback");
    assert.equal(h.requests.length, 0, "A preview failure never uploads or submits by itself");
    const oldUrl = h.state.capturePreviewUrl;
    const replacement = h.select({ name: "replacement.mp4", size: 1024 });
    assert.equal(h.node("capturePreviewStatus").hidden, true);
    assert.equal(h.node("capturePreviewStatus").textContent, "");
    Object.assign(replacement, { duration: 4, videoWidth: 1280, videoHeight: 720 });
    replacement.onloadedmetadata();
    previewError();
    assert.equal(preview.hidden, false, "A stale error cannot hide the replacement preview");
    assert.equal(h.node("capturePreviewStatus").hidden, true);
    assert.equal(h.revokedUrls.filter(url => url === oldUrl).length, 1);
    const replacementError = preview.onerror;
    h.context.showLogin();
    replacementError();
    assert.equal(preview.onerror, null);
    assert.equal(h.node("capturePreviewStatus").hidden, true);
    assert.equal(h.node("capturePreviewPanel").hidden, true);
  }
  assert.match(markup, /id="capturePreviewStatus"[^>]*role="status"[^>]*hidden/);
  for (const [width, height, portrait] of [[1080, 1920, true], [720, 1280, true], [1920, 1080, false],
    [1080, 1080, false], [0, 1920, false], [1080, 0, false], [NaN, 1920, false], [1080, Infinity, false]]) {
    const h = harness(), metadata = h.select();
    Object.assign(metadata, { duration: 12, videoWidth: width, videoHeight: height });
    metadata.onloadedmetadata();
    const button = h.node("captureCropButton"), preview = h.node("capturePreview"), panel = h.node("capturePreviewPanel");
    assert.equal(button.hidden, !portrait, "Only portrait captures with known dimensions offer a crop preview");
    assert.equal(button.getAttribute("aria-pressed"), "false");
    assert.equal(h.node("captureCropHelp").hidden, !portrait);
    assert.equal(panel.classList.contains("cropped"), false);
    if (!portrait) continue;
    const url = preview.src, created = h.createdUrls.length, requestCount = h.requests.length;
    preview.currentTime = 4;
    button.events.get("click")();
    assert.equal(panel.classList.contains("cropped"), true);
    assert.equal(button.getAttribute("aria-pressed"), "true");
    assert.match(h.node("captureCropHelp").textContent, /Approximate center crop.*important details/);
    assert.equal(preview.src, url); assert.equal(preview.currentTime, 4);
    assert.equal(h.createdUrls.length, created); assert.equal(h.requests.length, requestCount);
    button.events.get("click")();
    assert.equal(panel.classList.contains("cropped"), false);
    assert.match(h.node("captureCropHelp").textContent, /top and bottom/);
    button.events.get("click")();
    h.select({ name: "replacement.mp4", size: 1024 });
    assert.equal(panel.classList.contains("cropped"), false);
    assert.equal(button.hidden, true);
    assert.equal(button.getAttribute("aria-pressed"), "false");
    assert.equal(h.node("captureCropHelp").textContent, "");
    assert.equal(h.revokedUrls.filter(x => x === url).length, 1);
  }
  {
    const h = harness(), old = h.select(), stale = old.onloadedmetadata;
    Object.assign(old, { duration: 12, videoWidth: 1080, videoHeight: 1920 });
    const current = h.select({ name: "landscape.mp4", size: 1024 });
    Object.assign(current, { duration: 12, videoWidth: 1920, videoHeight: 1080 });
    current.onloadedmetadata(); stale();
    assert.equal(h.node("captureCropButton").hidden, true, "Old portrait metadata cannot alter the new preview");
    h.context.showLogin();
    assert.equal(h.node("capturePreviewPanel").hidden, true);
    assert.equal(h.node("captureCropHelp").textContent, "");
  }
  {
    const h = harness();
    h.context.openCreateScene({ refresh: false });
    const video = h.select();
    video.duration = 12;
    video.onloadedmetadata();
    const previewUrl = h.state.capturePreviewUrl;
    assert.equal(h.node("capturePreview").src, previewUrl);
    assert.equal(h.node("capturePreviewPanel").hidden, false);
    assert.match(h.node("capturePreviewMeta").textContent, /room.mp4.*12.0 seconds/);
    assert.equal(h.revokedUrls.includes(previewUrl), false, "the visible preview keeps its object URL");
    const pauses = h.node("capturePreview").pauseCount;
    h.click({ dialogClose: "createDialog" });
    await Promise.resolve();
    assert.equal(h.node("createDialog").open, false);
    assert.equal(h.node("capturePreview").pauseCount, pauses + 1, "closing a capture pauses local playback");
    h.context.openCreateScene({ refresh: false });
    assert.equal(h.node("capturePreview").src, previewUrl, "reopening preserves the selected capture");
    h.select({ name: "next.mp4", size: 2048 });
    assert.equal(h.revokedUrls.filter((url) => url === previewUrl).length, 1, "replacement revokes the prior preview once");
    assert.equal(h.node("capturePreviewPanel").hidden, true);
    h.windowEvents.get("pagehide")();
    assert.equal(h.state.capturePreviewUrl, null);
    assert.equal(h.state.captureCheck, null);
    assert.equal(h.node("capturePreview").src, "");
    assert.deepEqual([...h.revokedUrls].sort(), h.createdUrls.map(({ url }) => url).sort(),
      "page exit releases both active metadata and preview URLs without duplicate revocation");
    assert.equal(h.timers.size, 0);
  }
  {
    const h = harness();
    h.context.openCreateScene({ refresh: false });
    h.context.openDialog(h.node("managementDialog"));
    h.state.jobs = [{ id: "private-job", displayName: "Private customer room", state: "ready" }];
    h.context.renderJobs();
    assert.equal(h.node("managementJobList").children.length, 1);
    const confirmation = h.context.confirmAction("Delete scene?", "Private customer room", "Delete");
    assert.equal(h.node("confirmDialog").open, true);
    assert.equal(await h.context.confirmAction("Duplicate", "Do not replace", "Delete"), false);
    assert.equal(h.node("confirmMessage").textContent, "Private customer room");
    h.context.showLogin();
    assert.equal(await confirmation, false, "logout cancels a pending confirmation");
    for (const id of ["createDialog", "managementDialog", "confirmDialog"]) assert.equal(h.node(id).open, false);
    assert.equal(h.node("managementJobList").children.length, 0, "reset removes previous-account names from storage management");
    assert.equal(h.node("emptyManagedJobs").hidden, false);
    h.context.showApp(user, "csrf", allowance("available"));
    const accepted = h.context.confirmAction("Delete scene?", "Current account", "Delete");
    h.node("confirmAccept").events.get("click")();
    assert.equal(await accepted, true, "a fresh confirmation can complete after reset");
    const signedOut = h.context.confirmAction("Delete scene?", "Current account", "Delete");
    h.node("confirmAccept").events.get("click")();
    h.context.showLogin();
    assert.equal(await signedOut, false, "a close event delivered after logout cannot authorize an old mutation");
  }
  {
    const h = harness();
    const file = { name: "retained.mp4", size: 2048 };
    h.select(file).onerror();
    const oldPreview = h.state.capturePreviewUrl;
    const decoders = h.videos.length;
    h.windowEvents.get("pagehide")();
    assert.equal(h.node("video").files[0], file, "the browser retains the selected File in its page cache");
    assert.equal(h.state.captureCheck, null);
    assert.equal(h.state.capturePreviewUrl, null);
    assert.equal(h.revokedUrls.filter((url) => url === oldPreview).length, 1);
    h.windowEvents.get("pageshow")({ persisted: false });
    assert.equal(h.videos.length, decoders, "ordinary pageshow does not duplicate capture validation");
    h.windowEvents.get("pageshow")({ persisted: true });
    assert.equal(h.videos.length, decoders + 1, "returning from the page cache revalidates the retained File");
    assert.equal(h.state.captureCheck.status, "checking");
    assert.equal(h.node("researchButton").disabled, true);
    const restored = h.videos.at(-1);
    restored.duration = 8;
    restored.onloadedmetadata();
    assert.equal(h.state.captureCheck.status, "valid");
    assert.equal(h.node("researchButton").disabled, false);
    assert.notEqual(h.state.capturePreviewUrl, oldPreview);
    assert.equal(h.node("capturePreview").src, h.state.capturePreviewUrl);
    assert.equal(h.node("capturePreviewPanel").hidden, false);
    h.state.uploading = true;
    h.windowEvents.get("pageshow")({ persisted: true });
    assert.equal(h.videos.length, decoders + 1, "a submission retains ownership of its capture snapshot");
    h.context.showLogin();
    h.windowEvents.get("pageshow")({ persisted: true });
    assert.equal(h.videos.length, decoders + 1, "returning after logout cannot restore a private selection");
  }
  for (const failedRefresh of [true, false]) {
    const h = harness();
    let recovering = false;
    h.context.openCreateScene({ refresh: false });
    h.context.respond = async (path) => {
      if (path === "/api/jobs/sample") return { id: "accepted-sample" };
      if (path.startsWith("/api/jobs?")) {
        if (failedRefresh && !recovering) throw new Error("Scene refresh failed");
        return { jobs: [{ id: "accepted-sample", displayName: "Synthetic studio", state: "queued" }], nextCursor: null };
      }
      throw new Error(path);
    };
    await h.node("sampleButton").events.get("click")();
    assert.equal(h.node("createDialog").open, false, "An acknowledged sample closes even when library refresh fails");
    assert.equal(h.state.selectedId, "accepted-sample");
    assert.equal(h.context.location.hash, "#scene=accepted-sample");
    assert.equal(h.state.uploading, false);
    assert.equal(h.node("sampleButton").disabled, false);
    assert.equal(h.node("sampleButton").textContent, "Create synthetic scene");
    assert.equal(h.node(failedRefresh ? "refreshButton" : "detailTitle").focusCount, 1);
    assert.match(h.node("toast").textContent, failedRefresh ? /Synthetic scene was queued.*Refresh scenes/ : /Synthetic scene queued/);
    assert.equal(h.node("toast").parentNode, h.context.document.body);
    recovering = true;
    await h.node("refreshButton").events.get("click")();
    assert.equal(h.state.selectedId, "accepted-sample");
    assert.equal(h.requests.filter(request => request.method !== "GET").length, 1,
      "Checking an acknowledged sample performs reads only, without creating or deleting another scene");
  }
  {
    const h = harness();
    h.context.openCreateScene({ refresh: false });
    h.context.respond = async () => new Response(JSON.stringify({ detail: "Sample capacity is full" }), { status: 503 });
    await h.node("sampleButton").events.get("click")();
    assert.equal(h.node("createDialog").open, true, "A rejected sample remains available for a later deliberate attempt");
    assert.match(h.node("toast").textContent, /Sample capacity is full/);
    assert.equal(h.state.selectedId, null);
    assert.equal(h.requests.length, 1);
    assert.equal(h.state.uploading, false);
  }
  for (const waitingAt of ["queue", "refresh"]) {
    const h = harness(), waiting = deferred(), started = deferred();
    h.context.openCreateScene({ refresh: false });
    h.context.respond = async (path) => {
      if (path === "/api/jobs/sample" && waitingAt === "refresh") return { id: "old-sample" };
      started.resolve();
      return waiting.promise;
    };
    const sample = h.node("sampleButton").events.get("click")();
    await started.promise;
    h.context.showLogin();
    h.context.showApp(user, "new-csrf", allowance("available"));
    h.context.openCreateScene({ refresh: false });
    h.context.toast("Current session feedback");
    h.state.selectedId = "new-scene";
    waiting.reject(new Error("Old session request failed"));
    await sample;
    assert.equal(h.node("createDialog").open, true, "An old sample cannot close the current session's dialog");
    assert.equal(h.node("toast").textContent, "Current session feedback");
    assert.equal(h.state.selectedId, "new-scene");
    assert.equal(h.node("refreshButton").focusCount, 0);
    assert.equal(h.node("detailTitle").focusCount, 0);
  }
  {
    const h = harness(), queued = deferred();
    h.context.openCreateScene({ refresh: false });
    h.select().onerror();
    h.context.respond = async (path) => {
      if (path === "/api/jobs/sample") return queued.promise;
      if (path.startsWith("/api/jobs?")) return { jobs: [{
        id: "sample-job", displayName: "Synthetic studio", engineId: "synthetic-sample-v1", state: "queued",
      }], nextCursor: null };
      throw new Error(path);
    };
    const sample = h.node("sampleButton").events.get("click")();
    assert.equal(h.state.uploading, true);
    assert.equal(h.node("sampleButton").disabled, true);
    assert.equal(h.node("video").disabled, true);
    assert.equal(h.node("researchButton").disabled, true);
    await h.submit();
    await h.node("sampleButton").events.get("click")();
    assert.deepEqual(h.requests.map(({ path }) => path), ["/api/jobs/sample"],
      "a pending sample excludes both a second sample and a video submission");
    h.click({ dialogClose: "createDialog" });
    assert.equal(h.node("createDialog").open, true, "the close button cannot hide a pending sample submission");
    let cancelled = false;
    h.node("createDialog").events.get("cancel")({ preventDefault() { cancelled = true; } });
    assert.equal(cancelled, true, "Escape also waits for sample submission to finish");
    assert.match(h.node("toast").textContent, /being submitted/);
    assert.equal(h.node("toast").parentNode, h.node("createDialog"), "submission feedback is inside the native top layer");
    queued.resolve({ id: "sample-job" });
    await sample;
    assert.equal(h.node("createDialog").open, false);
    assert.equal(h.state.uploading, false);
    assert.equal(h.node("sampleButton").disabled, false);
    assert.equal(h.node("toast").parentNode, h.context.document.body, "completion feedback returns to the page after the dialog closes");
    assert.equal(h.node("toast").classList.contains("dialog-toast"), false);
  }
  {
    const h = harness(), checked = deferred();
    h.select().onerror();
    h.context.respond = () => checked.promise;
    const upload = h.submit();
    assert.equal(h.node("sampleButton").disabled, true, "video submission also disables synthetic creation");
    await h.node("sampleButton").events.get("click")();
    assert.equal(h.requests.some(({ path }) => path === "/api/jobs/sample"), false);
    checked.resolve(account("used"));
    await upload;
    assert.equal(h.node("sampleButton").disabled, false, "a stopped video submission releases the sample action");
  }
  {
    const h = harness();
    const toast = h.node("toast");
    h.context.openDialog(h.node("managementDialog"));
    h.context.toast("Storage refreshed");
    assert.equal(toast.parentNode, h.node("managementDialog"));
    assert.equal(toast.classList.contains("dialog-toast"), true);
    h.context.openDialog(h.node("confirmDialog"));
    h.context.toast("Confirmation feedback");
    assert.equal(toast.parentNode, h.node("confirmDialog"), "feedback moves to the later open dialog");
    assert.equal(h.node("managementDialog").children.includes(toast), false, "moving feedback leaves no duplicate in the previous dialog");
    h.node("confirmDialog").close();
    h.context.toast("Storage feedback");
    assert.equal(toast.parentNode, h.node("managementDialog"));
    h.node("managementDialog").close();
    h.context.toast("Workspace feedback");
    assert.equal(toast.parentNode, h.context.document.body);
    assert.equal(toast.classList.contains("dialog-toast"), false);
    assert.equal(h.context.document.body.children.filter((child) => child === toast).length, 1);
    assert.equal([...h.timers.values()].filter(({ delay }) => delay === 4000).length, 1,
      "moving the existing toast retains only the latest dismissal timer");
  }
  {
    const h = harness();
    const job = (id) => ({ id, displayName: id, state: "ready", engineId: "synthetic-sample-v1" });
    const newest = job("newest"), current = job("current"), removed = job("removed");
    h.state.jobs = [newest, current, removed];
    h.state.selectedId = current.id;
    h.state.selectedJobs.add(removed.id);
    let destroyed = 0;
    const viewer = { destroy() { destroyed++; } };
    h.state.viewer = viewer;
    h.context.respond = async (path, options) => {
      if (path === "/api/jobs/removed" && options.method === "DELETE") return { state: "deleting" };
      if (path.startsWith("/api/jobs?")) return { jobs: [newest, current], nextCursor: null };
      if (path.startsWith("/api/assets?")) return { assets: [], nextCursor: null };
      if (path.startsWith("/api/shares?")) return { shares: [], nextCursor: null };
      throw new Error(path);
    };
    const deletion = h.context.deleteJob(removed.id);
    h.node("confirmAccept").events.get("click")();
    await deletion;
    assert.equal(h.state.selectedId, current.id, "deleting another scene does not jump to the newest scene");
    assert.equal(h.state.viewer, viewer);
    assert.equal(destroyed, 0, "an unrelated deletion does not dispose the active viewport");
    assert.equal(h.state.jobs.some(({ id }) => id === removed.id), false, "an accepted deletion is removed even while preserving older loaded pages");
    assert.equal(h.state.selectedJobs.has(removed.id), false);
    assert.equal(h.requests.filter(({ method }) => method === "DELETE").length, 1);
  }
  {
    const h = harness(), loaded = [], destroyed = [];
    h.context.window.PointCloudViewer = class {
      async load(url) { loaded.push(url); }
      destroy() { destroyed.push(this); }
    };
    const artifact = { id: "artifact-a", kind: "scene", filename: "a.glb", sizeBytes: 1024,
      downloadUrl: "/api/artifacts/artifact-a/download", viewUrl: "/api/artifacts/artifact-a/content",
      licenseId: "CC0-1.0", sha256: "a".repeat(64), metadata: { pointCount: 100 } };
    const job = { id: "ready-a", displayName: "Scene A", engineId: "synthetic-sample-v1", state: "ready",
      stage: "ready", progress: 1, provenance: {}, usedUnits: 0, reservedUnits: 0, artifacts: [artifact] };
    h.context.respond = async (path) => {
      if (path === "/api/jobs/ready-a") return job;
      if (path === "/api/jobs/processing-b") return { ...job, id: "processing-b", displayName: "Scene B",
        state: "running", stage: "generating", progress: 0.25, artifacts: [] };
      if (path === "/api/me") return account("available");
      throw new Error(path);
    };
    h.state.selectedId = job.id;
    await h.renderRealJobDetail();
    assert.equal(h.node("shareButton").hidden, false);
    assert.equal(h.node("shareButton").dataset.artifactId, artifact.id);
    assert.equal(h.node("downloadLink").href, artifact.downloadUrl);
    assert.deepEqual(loaded, [artifact.viewUrl], "the ready artifact is actually loaded through the detail renderer");

    h.state.selectedId = "processing-b";
    await h.renderRealJobDetail();
    assert.equal(h.node("shareButton").hidden, true);
    assert.equal(h.node("shareButton").dataset.artifactId, undefined);
    assert.equal(h.node("downloadLink").hidden, true);
    assert.equal(h.node("downloadLink").href, "");
    assert.equal(h.state.viewer, null);
    assert.equal(destroyed.length, 1);
    await h.windowEvents.get("focus")();
    assert.equal(h.node("shareButton").hidden, true, "account refresh cannot resurrect Scene A's share action while Scene B has no artifact");
    assert.equal(h.node("shareButton").dataset.artifactId, undefined);
    await h.node("shareButton").events.get("click")();
    assert.equal(h.requests.some(({ path }) => path.endsWith("/shares")), false,
      "even a programmatic stale click cannot create a share for the previous scene");

    h.state.selectedId = job.id;
    await h.renderRealJobDetail();
    h.context.clearDetail();
    h.context.showApp(user, "csrf", allowance("available"));
    assert.equal(h.node("shareButton").hidden, true, "returning to the library also clears the artifact-backed action");
    assert.equal(h.node("shareButton").dataset.artifactId, undefined);
    assert.equal(h.node("downloadLink").href, "");
  }
  console.log("Capture allowance, onboarding, metadata, and session behavior passed");
}

let settled = false;
process.once("beforeExit", () => {
  if (!settled) throw new Error("Capture suite exited with an unresolved test operation");
});
main().then(() => { settled = true; }, (error) => { settled = true; console.error(error); process.exitCode = 1; });
