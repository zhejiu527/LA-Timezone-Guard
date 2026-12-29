(() => {
  "use strict";

  const READY_EVENT = "__la_tz_engine_ready";

  function notifyMain(ok) {
    try {
      window.dispatchEvent(new CustomEvent(READY_EVENT, { detail: { ok: !!ok } }));
    } catch {}
  }

  function requestAttach() {
    try {
      chrome.runtime.sendMessage({ type: "ENSURE_ATTACH", url: location.href }, (resp) => {
        if (chrome.runtime.lastError) {
          notifyMain(false);
          return;
        }
        notifyMain(!!resp?.ok);
      });
    } catch {
      notifyMain(false);
    }
  }

  requestAttach();
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) requestAttach();
  });
})();
