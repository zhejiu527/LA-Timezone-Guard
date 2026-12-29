"use strict";

const TARGET_TZ = "America/Los_Angeles";
const CDP_VERSION = "1.3";
const CMD_TIMEOUT_MS = 1200;

// Use waitForDebuggerOnStart: false so child service_worker / iframe / worker targets
// can NEVER deadlock or wedge page reloads in Chrome's extension debugger IPC.
// Cold-start t=0ms timing on brand-new tabs is coordinated with main-guard.js + content-ping.js.
const AUTO_ATTACH_PARAMS = {
  autoAttach: true,
  waitForDebuggerOnStart: false,
  flatten: true
};

// Track attached tabs and standalone worker targets
const attachedTabs = new Map();     // tabId -> { attaching: Promise|null, attached: boolean, autoAttachEnabled: boolean, children: Set<string>, userCanceled: boolean }
const attachedTargets = new Set();  // targetId strings attached directly
const attachingTargets = new Map(); // targetId -> Promise

function isHttpUrl(url) {
  return typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));
}

function getTabState(tabId) {
  let st = attachedTabs.get(tabId);
  if (!st) {
    st = {
      attaching: null,
      attached: false,
      autoAttachEnabled: false,
      children: new Set(),
      userCanceled: false
    };
    attachedTabs.set(tabId, st);
  }
  return st;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`CDP timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isBenignTzError(err) {
  const msg = String(err?.message || err || "");
  return (
    msg.includes("Timezone override is already in effect") ||
    msg.includes("already in effect")
  );
}

function isAlreadyAttachedError(err) {
  const msg = String(err?.message || err || "");
  return msg.includes("Another debugger is already attached");
}

function isDetachedError(err) {
  const msg = String(err?.message || err || "");
  return (
    msg.includes("Debugger is not attached") ||
    msg.includes("No target with given id") ||
    msg.includes("Session with given id not found") ||
    msg.includes("Target closed") ||
    msg.includes("Inspected target navigated or closed")
  );
}

async function sendCmd(debuggee, method, params = {}) {
  return withTimeout(chrome.debugger.sendCommand(debuggee, method, params), CMD_TIMEOUT_MS);
}

async function applyTimezoneToDebuggee(debuggee) {
  try {
    await sendCmd(debuggee, "Emulation.setTimezoneOverride", { timezoneId: TARGET_TZ });
    return true;
  } catch (err) {
    if (isBenignTzError(err)) return true;
    throw err;
  }
}

async function enableAutoAttach(debuggee) {
  try {
    await sendCmd(debuggee, "Target.setAutoAttach", AUTO_ATTACH_PARAMS);
    return true;
  } catch (err) {
    if (!isDetachedError(err)) {
      console.debug("[LA-TZ] Target.setAutoAttach skipped:", debuggee, err?.message || err);
    }
    return false;
  }
}

function updateBadge(tabId, status) {
  if (!chrome.action || tabId == null) return;
  const cfg =
    status === "active"
      ? { text: "LA", color: "#15803d" }
      : status === "paused"
        ? { text: "OFF", color: "#b91c1c" }
        : { text: "", color: "#64748b" };
  chrome.action.setBadgeText({ tabId, text: cfg.text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: cfg.color }).catch(() => {});
}

async function attachTab(tabId, url, { force = false, queueAfterInFlight = false, refreshAutoAttach = false } = {}) {
  if (tabId == null || !isHttpUrl(url)) return false;
  const st = getTabState(tabId);
  if (st.userCanceled && !force) return false;
  if (force) st.userCanceled = false;

  if (st.attaching) {
    if (!queueAfterInFlight) return st.attaching;
    try {
      await st.attaching;
    } catch {}
    if (st.userCanceled && !force) return false;
  }

  const task = (async () => {
    const debuggee = { tabId };
    try {
      if (!st.attached) {
        try {
          await withTimeout(chrome.debugger.attach(debuggee, CDP_VERSION), CMD_TIMEOUT_MS);
          st.attached = true;
          st.autoAttachEnabled = false;
        } catch (err) {
          if (!isAlreadyAttachedError(err)) {
            console.debug(`[LA-TZ] attach tab ${tabId} failed:`, err?.message || err);
            return false;
          }
          st.attached = true;
        }
      }

      await applyTimezoneToDebuggee(debuggee);
      if (!st.autoAttachEnabled || refreshAutoAttach) {
        const ok = await enableAutoAttach(debuggee);
        if (ok) st.autoAttachEnabled = true;
      }
      updateBadge(tabId, "active");
      return true;
    } catch (err) {
      if (isDetachedError(err)) {
        st.attached = false;
        st.autoAttachEnabled = false;
        st.children.clear();
        try {
          await withTimeout(chrome.debugger.attach(debuggee, CDP_VERSION), CMD_TIMEOUT_MS);
          st.attached = true;
          await applyTimezoneToDebuggee(debuggee);
          const ok = await enableAutoAttach(debuggee);
          if (ok) st.autoAttachEnabled = true;
          updateBadge(tabId, "active");
          return true;
        } catch (retryErr) {
          st.attached = false;
          st.autoAttachEnabled = false;
          console.debug(`[LA-TZ] retry attach tab ${tabId} failed:`, retryErr?.message || retryErr);
          return false;
        }
      }
      console.debug(`[LA-TZ] setup tab ${tabId} error:`, err?.message || err);
      return false;
    } finally {
      st.attaching = null;
    }
  })();

  st.attaching = task;
  return task;
}

async function attachStandaloneWorkerTarget(target) {
  if (!target || !target.id || target.attached) return false;
  if (target.type !== "service_worker" && target.type !== "shared_worker") {
    return false;
  }
  if (!isHttpUrl(target.url)) return false;
  if (attachedTargets.has(target.id)) return true;
  if (attachingTargets.has(target.id)) return attachingTargets.get(target.id);

  const task = (async () => {
    const debuggee = { targetId: target.id };
    try {
      await withTimeout(chrome.debugger.attach(debuggee, CDP_VERSION), CMD_TIMEOUT_MS);
      attachedTargets.add(target.id);
      await applyTimezoneToDebuggee(debuggee);
      return true;
    } catch (err) {
      if (!isAlreadyAttachedError(err) && !isDetachedError(err)) {
        console.debug(`[LA-TZ] attach ${target.type} ${target.url} failed:`, err?.message || err);
      }
      return false;
    } finally {
      attachingTargets.delete(target.id);
    }
  })();

  attachingTargets.set(target.id, task);
  return task;
}

async function sweepStandaloneWorkers(originFilter = null) {
  try {
    const targets = await chrome.debugger.getTargets();
    const candidates = targets.filter((t) => {
      if (t.attached) return false;
      if (t.type !== "service_worker" && t.type !== "shared_worker") return false;
      if (!isHttpUrl(t.url)) return false;
      if (originFilter) {
        try {
          return new URL(t.url).origin === originFilter;
        } catch {
          return false;
        }
      }
      return true;
    });
    await Promise.allSettled(candidates.map((t) => attachStandaloneWorkerTarget(t)));
  } catch (err) {
    console.debug("[LA-TZ] sweepStandaloneWorkers failed:", err?.message || err);
  }
}

async function attachAllHttpTabs({ force = false } = {}) {
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.allSettled(
      tabs
        .filter((t) => t.id != null && !t.discarded && isHttpUrl(t.url))
        .map((t) => attachTab(t.id, t.url, { force }))
    );
  } catch (err) {
    console.debug("[LA-TZ] attachAllHttpTabs failed:", err?.message || err);
  }
  await sweepStandaloneWorkers();
}

// Handle child target auto-attach: iframe, worker, shared_worker, service_worker, nested targets
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Target.attachedToTarget") {
    const sessionId = params?.sessionId;
    const targetInfo = params?.targetInfo;
    const waiting = params?.waitingForDebugger === true;
    if (!sessionId) return;

    const childDebuggee =
      source.tabId != null
        ? { tabId: source.tabId, sessionId }
        : source.targetId != null
          ? { targetId: source.targetId, sessionId }
          : null;
    if (!childDebuggee) return;

    if (source.tabId != null) {
      getTabState(source.tabId).children.add(sessionId);
    }

    (async () => {
      let resumed = false;
      try {
        const type = targetInfo?.type || "";
        const url = targetInfo?.url || "";
        const isExt = url.startsWith("chrome-extension://") || url.startsWith("chrome://");
        if (!isExt && (type === "iframe" || type === "worker" || type === "shared_worker" || type === "service_worker" || type === "page")) {
          if (waiting && type === "service_worker") {
            const tzP = applyTimezoneToDebuggee(childDebuggee).catch((err) => {
              if (!isDetachedError(err)) {
                console.debug(`[LA-TZ] sw TZ override failed (${url}):`, err?.message || err);
              }
            });
            try {
              await sendCmd(childDebuggee, "Runtime.runIfWaitingForDebugger");
              resumed = true;
            } catch {}
            await tzP;
            return;
          }

          try {
            await applyTimezoneToDebuggee(childDebuggee);
          } catch (err) {
            if (!isDetachedError(err)) {
              console.debug(`[LA-TZ] child TZ override failed (${type} ${url}):`, err?.message || err);
            }
          }
          if (type === "iframe" || type === "page") {
            await enableAutoAttach(childDebuggee);
          }
        }
      } finally {
        if (waiting && !resumed) {
          try {
            await sendCmd(childDebuggee, "Runtime.runIfWaitingForDebugger");
          } catch (err) {
            if (!isDetachedError(err)) {
              console.debug("[LA-TZ] runIfWaitingForDebugger failed:", err?.message || err);
            }
          }
        }
      }
    })();
  } else if (method === "Target.detachedFromTarget") {
    const sessionId = params?.sessionId;
    if (source.tabId != null && sessionId) {
      attachedTabs.get(source.tabId)?.children.delete(sessionId);
    }
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId != null) {
    const st = attachedTabs.get(source.tabId);
    if (st) {
      st.attached = false;
      st.autoAttachEnabled = false;
      st.children.clear();
      if (reason === "canceled_by_user") {
        st.userCanceled = true;
        updateBadge(source.tabId, "paused");
      } else {
        updateBadge(source.tabId, "idle");
      }
    }
  }
  if (source.targetId != null) {
    attachedTargets.delete(source.targetId);
  }
});

// Fast handshake from content-ping.js at document_start so brand-new tabs get CDP
// timezone applied before deferred SharedWorker / ServiceWorker registration fires.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "ENSURE_ATTACH") {
    const tabId = sender?.tab?.id;
    const tabUrl = sender?.tab?.url || msg.url || sender?.url;
    const frameUrl = msg.url || sender?.url || tabUrl;
    if (tabId == null || !isHttpUrl(tabUrl)) {
      sendResponse({ ok: false });
      return false;
    }
    let origin = null;
    try {
      origin = new URL(frameUrl).origin;
    } catch {}
    (async () => {
      const ok = await attachTab(tabId, tabUrl, { queueAfterInFlight: true });
      if (ok) {
        await sweepStandaloneWorkers(origin);
      }
      sendResponse({ ok });
    })();
    return true;
  }
  return false;
});

chrome.tabs.onCreated.addListener((tab) => {
  const url = tab.pendingUrl || tab.url;
  if (tab.id != null && isHttpUrl(url)) {
    attachTab(tab.id, url);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab.url;
  if (!isHttpUrl(url)) return;
  if (changeInfo.status === "loading" || changeInfo.url) {
    attachTab(tabId, url);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
});

chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId === 0 && isHttpUrl(details.url)) {
    attachTab(details.tabId, details.url);
  }
});

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0 && isHttpUrl(details.url)) {
    attachTab(details.tabId, details.url, { queueAfterInFlight: true });
  }
});

chrome.webNavigation.onCompleted.addListener((details) => {
  if (details.frameId === 0 && isHttpUrl(details.url)) {
    let origin = null;
    try {
      origin = new URL(details.url).origin;
    } catch {}
    sweepStandaloneWorkers(origin);
  }
});

chrome.action.onClicked.addListener(async (tab) => {
  if (tab?.id != null && isHttpUrl(tab.url)) {
    await attachTab(tab.id, tab.url, { force: true, refreshAutoAttach: true });
  }
  await sweepStandaloneWorkers();
});

chrome.runtime.onInstalled.addListener(() => {
  attachAllHttpTabs({ force: true });
});

chrome.runtime.onStartup.addListener(() => {
  attachAllHttpTabs({ force: true });
});

// Prime immediately when the MV3 service worker wakes up
attachAllHttpTabs();
