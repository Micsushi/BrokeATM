window.__BROKEATM_SETTINGS = window.__BROKEATM_SETTINGS || { default_currency: "CAD" };
window.__BROKEATM_SETTINGS_LOADED = window.__BROKEATM_SETTINGS_LOADED || false;

function setAppSettingsCache(settings) {
  const next = {
    ...window.__BROKEATM_SETTINGS,
    ...(settings || {}),
    default_currency: (settings?.default_currency || window.__BROKEATM_SETTINGS.default_currency || "CAD").toUpperCase(),
  };
  window.__BROKEATM_SETTINGS = next;
  window.__BROKEATM_SETTINGS_LOADED = true;
  window.dispatchEvent(new CustomEvent("app-settings-updated", { detail: next }));
  return next;
}

function getAppCurrency() {
  return window.__BROKEATM_SETTINGS?.default_currency || "CAD";
}

async function loadAppSettings(force = false) {
  if (!force && window.__BROKEATM_SETTINGS_LOADED) {
    return window.__BROKEATM_SETTINGS;
  }
  try {
    const res = await fetch("/api/settings");
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return setAppSettingsCache(await res.json());
  } catch (_) {
    return setAppSettingsCache({ default_currency: "CAD" });
  }
}

function fmtCurrency(amount, currency = getAppCurrency(), options = {}) {
  const value = Number(amount) || 0;
  const {
    minimumFractionDigits = 2,
    maximumFractionDigits = 2,
    notation,
  } = options;
  try {
    return new Intl.NumberFormat("en-CA", {
      style: "currency",
      currency,
      minimumFractionDigits,
      maximumFractionDigits,
      notation,
    }).format(value);
  } catch (_) {
    return `${currency} ${value.toFixed(maximumFractionDigits)}`;
  }
}

function fmtCurrencyCompact(amount, currency = getAppCurrency()) {
  return fmtCurrency(amount, currency, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
    notation: "compact",
  });
}

function fmtDate(dateStr) {
  if (!dateStr) return "-";
  const d = new Date(dateStr + "T00:00:00");
  return d.toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });
}

function fmtDateTime(isoStr) {
  if (!isoStr) return "-";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  return d.toLocaleString("en-CA", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function typeBadge(type) {
  const map = {
    expense: ["badge-expense", "Expense"],
    income: ["badge-income", "Income"],
    refund: ["badge-refund", "Refund"],
    transfer: ["badge-transfer", "Transfer"],
  };
  const [cls, label] = map[type] || ["badge", type];
  return `<span class="badge ${cls}">${label}</span>`;
}

function showAlert(container, message, type = "error") {
  const el = document.createElement("div");
  el.className = `alert alert-${type}`;
  el.textContent = message;
  container.prepend(el);
  setTimeout(() => el.remove(), 6000);
}

function setActive(navHref) {
  document.querySelectorAll(".nav-links a").forEach((a) => {
    a.classList.toggle("active", a.getAttribute("href") === navHref);
  });
}

function monthLabel(year, month) {
  return new Date(year, month - 1, 1).toLocaleDateString("en-CA", { year: "numeric", month: "short" });
}

function escHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function confirmDialog({ title = "Confirm", message = "", confirmLabel = "Confirm", confirmClass = "btn-danger", cancelLabel = "Cancel" } = {}) {
  return new Promise(resolve => {
    let overlay = document.getElementById("__confirm-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "__confirm-overlay";
      overlay.className = "modal-overlay";
      overlay.style.display = "none";
      overlay.innerHTML = `
        <div class="modal" style="max-width:420px">
          <h2 id="__confirm-title" style="margin-bottom:0.6rem"></h2>
          <p id="__confirm-msg" class="modal-copy" style="margin:0;white-space:pre-wrap"></p>
          <div class="modal-actions">
            <button class="btn btn-secondary btn-sm" id="__confirm-cancel"></button>
            <button class="btn btn-sm" id="__confirm-ok"></button>
          </div>
        </div>`;
      document.body.appendChild(overlay);
      overlay.addEventListener("click", e => { if (e.target === overlay) cleanup(false); });
    }
    document.getElementById("__confirm-title").textContent = title;
    document.getElementById("__confirm-msg").textContent = message;
    const okBtn = document.getElementById("__confirm-ok");
    const cancelBtn = document.getElementById("__confirm-cancel");
    okBtn.textContent = confirmLabel;
    okBtn.className = `btn btn-sm ${confirmClass}`;
    cancelBtn.textContent = cancelLabel;
    overlay.style.display = "flex";

    function cleanup(result) {
      overlay.style.display = "none";
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      resolve(result);
    }
    okBtn.onclick = () => cleanup(true);
    cancelBtn.onclick = () => cleanup(false);
  });
}

const CategoryBus = (() => {
  const ch = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("brokeatm_categories") : null;
  const listeners = [];
  if (ch) ch.onmessage = () => listeners.forEach(fn => fn());
  return {
    emit() { ch?.postMessage("changed"); },
    onChanged(fn) { listeners.push(fn); },
  };
})();

const TransactionBus = (() => {
  const ch = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("brokeatm_transactions") : null;
  const listeners = [];
  if (ch) ch.onmessage = () => listeners.forEach(fn => fn());
  return {
    emit() { ch?.postMessage("changed"); },
    onChanged(fn) { listeners.push(fn); },
  };
})();

function debounce(fn, ms = 300) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

async function processRecurringOnLoad() {
  try {
    const result = await fetch("/api/recurring/process", { method: "POST" }).then(r => r.json());
    if (result.created > 0) {
      const container = document.getElementById("alerts") || document.body;
      showAlert(container, `${result.created} recurring entr${result.created === 1 ? "y" : "ies"} added automatically.`, "success");
      TransactionBus.emit();
    }
  } catch (_) {
    // Ignore recurring catch-up errors.
  }
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const child of children) {
    if (typeof child === "string") node.appendChild(document.createTextNode(child));
    else if (child) node.appendChild(child);
  }
  return node;
}

const _IMPORT_JOBS_STORAGE_KEY = "brokeatm-import-pending-jobs";
let _pendingImportJobsDb;

function _showImportReadyToast(count) {
  let toast = document.getElementById("__import-bg-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "__import-bg-toast";
    toast.className = "app-toast";
    toast.style.cssText = "pointer-events:auto;max-width:320px;line-height:1.4";
    document.body.appendChild(toast);
  }
  toast.innerHTML = `${count} file${count !== 1 ? "s" : ""} parsed and ready. <a href="/import" style="color:#fff;text-decoration:underline">Review \u2192</a>`;
  toast.classList.add("show");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => toast.classList.remove("show"), 9000);
}

function _openPendingImportJobs() {
  _pendingImportJobsDb ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(_IMPORT_JOBS_STORAGE_KEY, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("queue");
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => { _pendingImportJobsDb = undefined; };
      db.onversionchange = () => { db.close(); _pendingImportJobsDb = undefined; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch(error => {
    _pendingImportJobsDb = undefined;
    throw error;
  });
  return _pendingImportJobsDb;
}

async function _updatePendingImportJobs(update = jobs => jobs) {
  const db = await _openPendingImportJobs();
  return new Promise((resolve, reject) => {
    // A read/write transaction serializes queue edits and completion claims between tabs.
    const transaction = db.transaction("queue", "readwrite");
    const store = transaction.objectStore("queue");
    const read = store.get("jobs");
    let jobs;
    let snapshot;
    read.onsuccess = () => {
      // Old tabs can still enqueue after the first IndexedDB migration.
      const current = read.result?.jobs ?? read.result ?? [];
      // A legacy append can carry IDs that another tab has already completed.
      // Remember only the IDs from the last snapshot until the old key clears.
      const imported = read.result?.imported ?? [];
      let legacyIds = imported;
      let merged = current;
      try {
        snapshot = localStorage.getItem(_IMPORT_JOBS_STORAGE_KEY);
        legacyIds = [];
        const legacy = JSON.parse(snapshot);
        if (Array.isArray(legacy)) {
          const ids = new Set([...imported, ...current.map(job => job.job_id)]);
          for (const job of legacy) {
            if (typeof job?.job_id !== "string" || !job.job_id) continue;
            legacyIds.push(job.job_id);
            if (ids.has(job.job_id)) continue;
            if (merged === current) merged = current.slice();
            merged.push(job);
            ids.add(job.job_id);
          }
        }
      } catch (_) {
        // Clear malformed snapshots after commit. Unreadable storage is retried later.
      }
      jobs = update(merged);
      if (read.result === undefined || jobs !== current || imported.length || legacyIds.length) {
        store.put(legacyIds.length ? { jobs, imported: legacyIds } : jobs, "jobs");
      }
    };
    transaction.oncomplete = () => {
      // Leave concurrent legacy additions for the next merge.
      try {
        if (snapshot != null && localStorage.getItem(_IMPORT_JOBS_STORAGE_KEY) === snapshot) {
          localStorage.removeItem(_IMPORT_JOBS_STORAGE_KEY);
        }
      } catch (_) {}
      resolve(jobs);
    };
    transaction.onabort = () => reject(transaction.error ?? new Error("Import queue transaction aborted."));
  });
}

const _IMPORT_JOB_MAX_FAILURES = 5;
let _importJobPollRunning = false;

async function _fetchImportJob(jobId) {
  const controller = new AbortController();
  const deadline = new Promise(resolve => {
    controller.signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  const timeout = setTimeout(() => controller.abort(), 15000);
  const readJob = async () => {
    const response = await fetch(`/api/import/job/${jobId}`, { signal: controller.signal });
    if (controller.signal.aborted) return null;
    if (response.status === 404) return { status: "error", expired: true };
    if (!response.ok) return null;

    const job = await response.json();
    return ["pending", "done", "error"].includes(job?.status) ? job : null;
  };

  try {
    // The auth wrapper can wait for a session before native fetch sees the signal.
    return await Promise.race([readJob(), deadline]);
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function pollPendingImportJobs() {
  if (_importJobPollRunning || window.location.pathname === "/import") return;

  const failures = new Map();
  const completed = new Set();
  const canPoll = job => (failures.get(job.job_id) ?? 0) < _IMPORT_JOB_MAX_FAILURES;

  _importJobPollRunning = true;
  try {
    let jobs = await _updatePendingImportJobs();
    while (jobs.some(canPoll)) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      jobs = await _updatePendingImportJobs();
      const ids = new Set(jobs.filter(canPoll).map(job => job.job_id));
      const finished = new Map();
      await Promise.all([...ids].map(async jobId => {
        const status = (await _fetchImportJob(jobId))?.status;
        if (status) {
          failures.delete(jobId);
        } else {
          failures.set(jobId, (failures.get(jobId) ?? 0) + 1);
        }
        if (status === "done" || status === "error") finished.set(jobId, status);
      }));

      const claimed = [];
      jobs = await _updatePendingImportJobs(current => {
        const pending = current.filter(job => !finished.has(job.job_id));
        if (pending.length === current.length) return current;
        for (const { job_id } of current) {
          if (finished.get(job_id) === "done") claimed.push(job_id);
        }
        return pending;
      });
      for (const jobId of claimed) completed.add(jobId);
    }
  } catch (_) {
    // Foreground imports still work when browser storage is unavailable.
  } finally {
    _importJobPollRunning = false;
  }
  if (completed.size) _showImportReadyToast(completed.size);
}

document.addEventListener("DOMContentLoaded", () => { void pollPendingImportJobs(); });
