import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const scripts = ["utils.js", "import-page.js", "auth-client.js"].map((name) =>
  readFileSync(new URL(`../app/static/js/${name}`, import.meta.url), "utf8"),
);
const waitingDoc = (jobId) => ({ id: jobId, jobId, filename: `${jobId}.csv`, status: "waiting" });
const response = (status) => ({ ok: true, json: async () => ({ status }) });
const httpError = (status) => ({ ok: false, status });

function abortablePending(signal) {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function page(mockFetch, { pathname = "/import", docs = [waitingDoc("first")], saved = null, getSession = null } = {}) {
  let now = 0;
  let nextTimer = 0;
  let jobs = (saved ? [saved] : docs).map(({ jobId, filename }) => ({ job_id: jobId, filename }));
  const timers = new Map();
  const listeners = new Map();
  const calls = [];
  const alerts = [];
  const schedule = (fn, delay, repeat = 0) => {
    const id = ++nextTimer;
    timers.set(id, { fn, at: now + delay, repeat });
    return id;
  };
  const context = createContext({
    location: { pathname, origin: "http://mock.test" },
    document: {
      getElementById: () => null,
      addEventListener: (name, fn) => listeners.set(name, fn),
    },
    API: { getCategories: () => new Promise(() => {}) },
    AbortController,
    Headers,
    supabase: { createClient: () => ({ auth: { getSession } }) },
    setTimeout: schedule,
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, delay) => schedule(fn, delay, delay),
    clearInterval: (id) => timers.delete(id),
    async fetch(url, { signal } = {}) {
      if (getSession && url === "/api/runtime/config") {
        return {
          json: async () => ({
            deployment_mode: "cloud",
            auth_mode: "supabase",
            supabase_url: "https://mock.test",
            supabase_anon_key: "synthetic",
          }),
        };
      }
      assert.match(url, /^\/api\/import\/job\//);
      const id = url.split("/").at(-1);
      calls.push({ id, at: now, signal });
      return mockFetch(id, signal);
    },
    mockQueue: async (update = (items) => items) => { jobs = update(jobs); return jobs; },
    mockAlert: (message) => alerts.push(message),
    savedDraft: saved,
    docs,
  });
  runInContext("window = globalThis", context);
  runInContext(scripts[0], context);
  if (getSession) runInContext(scripts[2], context);
  if (pathname === "/import") runInContext(scripts[1], context);
  runInContext("_updatePendingImportJobs = mockQueue; _showImportReadyToast = mockAlert;", context);
  if (pathname === "/import") {
    runInContext(`
      importDocs = docs;
      renderApp = () => {};
      deleteDraftFiles = async () => {};
      showAlert = (_container, message) => mockAlert(message);
      scheduleDraftSave = () => {};
      applyCsvResult = (doc) => { doc.applied = true; };
      activateDoc = () => {};
      if (savedDraft) {
        openImportDraftDb = async () => ({ transaction: () => ({ objectStore: () => ({ get: () => ({}) }) }) });
        idbRequestResult = async () => ({ importDocs: [savedDraft], currentStep: 2 });
        idbTransactionComplete = async () => {};
        getDraftFileMetaMap = async () => new Map();
      }
    `, context);
  }
  return {
    calls,
    alerts,
    jobs: () => jobs.map(({ job_id }) => job_id),
    start({ background = true } = {}) {
      if (background) listeners.get("DOMContentLoaded")();
      if (pathname === "/import") runInContext("startJobPoller()", context);
    },
    remove: (id) => runInContext(`removeImportDoc(${JSON.stringify(id)})`, context),
    restore: () => runInContext("restoreImportDraft()", context),
    draft: () => runInContext("serializeDocForDraft(importDocs[0])", context),
    async advance(ms) {
      const end = now + ms;
      await setImmediate();
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.at <= end)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.at;
        if (timer.repeat) timer.at += timer.repeat;
        else timers.delete(id);
        timer.fn();
        await setImmediate();
      }
      now = end;
    },
  };
}

test("foreground owns polling on Import and background still runs elsewhere", async () => {
  const foreground = page(() => response("pending"));
  foreground.start();
  await foreground.advance(6000);
  assert.deepEqual(foreground.calls.map(({ at }) => at), [2000, 4000, 6000]);

  const background = page(() => response("done"), { pathname: "/records" });
  background.start();
  await background.advance(15_000);
  assert.deepEqual(background.calls.map(({ at }) => at), [5000]);
  assert.deepEqual(background.alerts, [1]);
  assert.deepEqual(background.jobs(), []);
});

test("five consecutive transport or response failures pause the job and reload resumes its ID", async () => {
  const doc = waitingDoc("recovery");
  let attempt = 0;
  const original = page(() => {
    attempt++;
    if (attempt === 1) throw new Error("offline");
    if (attempt === 2) return { ok: true, json: async () => { throw new Error("invalid JSON"); } };
    if (attempt === 3) return response("unrecognized");
    return httpError(503);
  }, { docs: [doc] });
  original.start();
  await original.advance(60_000);
  assert.equal(original.calls.length, 5);
  assert.equal(doc.status, "error");
  assert.match(doc.errorMessage, /reload/i);
  assert.equal(doc.jobId, "recovery");
  assert.deepEqual(original.jobs(), ["recovery"]);

  const reloaded = page(() => response("done"), { docs: [], saved: original.draft() });
  assert.equal(await reloaded.restore(), true);
  await reloaded.advance(10_000);
  assert.deepEqual(reloaded.calls.map(({ id }) => id), ["recovery"]);
  assert.equal(reloaded.draft().status, "ready");
  assert.equal(reloaded.draft().jobId, null);
  assert.deepEqual(reloaded.jobs(), []);
});

test("a valid pending response resets the consecutive failure limit", async () => {
  const doc = waitingDoc("healthy");
  let attempt = 0;
  const testPage = page(() => {
    attempt++;
    if (attempt === 5) return response("pending");
    if (attempt === 10) return response("done");
    return httpError(503);
  }, { docs: [doc] });
  testPage.start();
  await testPage.advance(60_000);
  assert.equal(testPage.calls.length, 10);
  assert.equal(doc.status, "ready");
  assert.deepEqual(testPage.jobs(), []);
});

test("pausing one file leaves other files eligible for updates", async () => {
  const failing = waitingDoc("failing");
  const healthy = waitingDoc("healthy");
  let healthyChecks = 0;
  const testPage = page((id) => {
    if (id === "failing") return httpError(503);
    return response(++healthyChecks < 7 ? "pending" : "done");
  }, { docs: [failing, healthy] });
  testPage.start();
  await testPage.advance(60_000);
  assert.equal(testPage.calls.filter(({ id }) => id === "failing").length, 5);
  assert.equal(healthyChecks, 7);
  assert.equal(failing.status, "error");
  assert.equal(healthy.status, "ready");
  assert.deepEqual(testPage.jobs(), ["failing"]);
});

test("15 seconds bounds a hung request and a hung response body", async () => {
  for (const hangBody of [false, true]) {
    let attempt = 0;
    const doc = waitingDoc("slow");
    const testPage = page((_id, signal) => {
      if (++attempt > 1) return response("done");
      return hangBody ? { ok: true, json: () => abortablePending(signal) } : abortablePending(signal);
    }, { docs: [doc] });
    testPage.start({ background: false });
    await testPage.advance(16_999);
    assert.equal(testPage.calls.length, 1);
    assert.equal(testPage.calls[0].signal?.aborted, false);
    await testPage.advance(1);
    assert.equal(testPage.calls[0].signal.aborted, true);
    await testPage.advance(3000);
    assert.equal(testPage.calls.length, 2);
    assert.equal(doc.status, "ready");
  }
});

test("an auth stall cannot block the next job or apply a late response", async () => {
  const stalled = waitingDoc("stalled");
  const healthy = waitingDoc("healthy");
  let completeSession;
  let sessions = 0;
  const authSession = { data: { session: null } };
  const testPage = page(() => response("done"), {
    docs: [stalled, healthy],
    getSession: () => {
      if (++sessions === 1) return new Promise((resolve) => { completeSession = resolve; });
      return Promise.resolve(authSession);
    },
  });
  testPage.start();
  await testPage.advance(16_999);
  assert.equal(sessions, 1);
  assert.equal(testPage.calls.length, 0);

  await testPage.advance(1);
  assert.equal(healthy.status, "ready");
  assert.deepEqual(testPage.calls.map(({ id }) => id), ["healthy"]);

  completeSession(authSession);
  await testPage.advance(0);
  // The transport double deliberately returns a result despite the aborted signal.
  assert.equal(testPage.calls[1].signal.aborted, true);
  assert.equal(stalled.status, "waiting");
  assert.equal(stalled.applied, undefined);
  assert.deepEqual(testPage.jobs(), ["stalled"]);
});

test("removing a file ignores both late success and late expiry", async () => {
  for (const status of ["done", "expired"]) {
    let finish;
    const doc = waitingDoc("removed");
    const testPage = page(() => new Promise((resolve) => { finish = resolve; }), { docs: [doc] });
    testPage.start({ background: false });
    await testPage.advance(2000);
    testPage.remove(doc.id);
    finish(status === "done" ? response("done") : httpError(404));
    await testPage.advance(10_000);
    assert.deepEqual(testPage.alerts, []);
    assert.deepEqual(testPage.jobs(), []);
    assert.equal(testPage.calls.length, 1);
    assert.equal(doc.status, "waiting");
    assert.equal(doc.applied, undefined);
  }
});

test("a genuine expiry retires its job and still reports the terminal error", async () => {
  const doc = waitingDoc("expired");
  const testPage = page(() => httpError(404), { docs: [doc] });
  testPage.start();
  await testPage.advance(10_000);
  assert.equal(testPage.calls.length, 1);
  assert.equal(doc.status, "error");
  assert.equal(doc.jobId, null);
  assert.match(testPage.alerts[0], /expired/);
  assert.deepEqual(testPage.jobs(), []);
});
