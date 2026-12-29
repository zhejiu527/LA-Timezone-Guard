(() => {
  "use strict";

  function patchRealm(win) {
    const TARGET_TZ = "America/Los_Angeles";
    const GUARD_SYMBOL = Symbol.for("__la_tz_guard_v1__");
    const READY_EVENT = "__la_tz_engine_ready";
    const ENGINE_WAIT_MAX_MS = 350;

    if (!win || win[GUARD_SYMBOL]) return;
    try {
      void win.Date;
      void win.Intl;
    } catch {
      return;
    }

    // Legacy RFC2822 / Twitter-style UTC or numeric-offset date strings where the
    // offset appears BEFORE the 4-digit year, e.g. "Mon Dec 28 00:04:56 +0000 2026".
    const LEGACY_MID_OFFSET_RE =
      /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+)?([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}:\d{2}:\d{2})\s+([+-])(\d{2}):?(\d{2})\s+(\d{4})$/;
    const MONTHS = {
      Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06",
      Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12"
    };

    function normalizeLegacyDateString(val) {
      if (typeof val !== "string") return val;
      const trimmed = val.trim();
      const m = LEGACY_MID_OFFSET_RE.exec(trimmed);
      if (!m) return val;
      const month = MONTHS[m[1]];
      if (!month) return val;
      const day = m[2].padStart(2, "0");
      const clock = m[3];
      const sign = m[4];
      const oh = m[5];
      const om = m[6];
      const year = m[7];
      const tzSuffix = oh === "00" && om === "00" ? "Z" : `${sign}${oh}:${om}`;
      return `${year}-${month}-${day}T${clock}${tzSuffix}`;
    }

    function isAmbiguousLocalDateString(str) {
      if (typeof str !== "string") return false;
      const t = str.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return false;
      if (/Z$/i.test(t)) return false;
      if (/\b(?:UTC|GMT)\b/i.test(t)) return false;
      if (/[+-]\d{2}(?::?\d{2})?$/.test(t)) return false;
      if (/\s[+-]\d{2}:?\d{2}(?:\s+\d{4})?\b/.test(t)) return false;
      return true;
    }

    function parseShortOffsetEast(tzPart) {
      if (!tzPart || tzPart === "GMT" || tzPart === "UTC") return 0;
      const m = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?(?::(\d{2}))?$/.exec(tzPart);
      if (!m) return null;
      const sign = m[1] === "+" ? 1 : -1;
      const h = parseInt(m[2], 10);
      const min = m[3] ? parseInt(m[3], 10) : 0;
      const sec = m[4] ? parseInt(m[4], 10) : 0;
      return sign * (h * 60 + min + sec / 60);
    }

    const OrigDate = win.Date;
    const OrigDateParse = OrigDate.parse.bind(OrigDate);
    const OrigDTF = win.Intl.DateTimeFormat;
    const origResolvedOptions = OrigDTF.prototype.resolvedOptions;
    const origGetTimezoneOffset = OrigDate.prototype.getTimezoneOffset;
    const origToString = OrigDate.prototype.toString;
    const origToTimeString = OrigDate.prototype.toTimeString;
    const origToDateString = OrigDate.prototype.toDateString;
    const origToLocaleString = OrigDate.prototype.toLocaleString;
    const origToLocaleDateString = OrigDate.prototype.toLocaleDateString;
    const origToLocaleTimeString = OrigDate.prototype.toLocaleTimeString;
    const origSetTime = OrigDate.prototype.setTime;
    const origGetMs = OrigDate.prototype.getMilliseconds;
    const origSetters = {
      setHours: OrigDate.prototype.setHours,
      setMinutes: OrigDate.prototype.setMinutes,
      setSeconds: OrigDate.prototype.setSeconds,
      setDate: OrigDate.prototype.setDate,
      setMonth: OrigDate.prototype.setMonth,
      setFullYear: OrigDate.prototype.setFullYear
    };
    const origGetters = {
      getHours: OrigDate.prototype.getHours,
      getMinutes: OrigDate.prototype.getMinutes,
      getSeconds: OrigDate.prototype.getSeconds,
      getDate: OrigDate.prototype.getDate,
      getDay: OrigDate.prototype.getDay,
      getMonth: OrigDate.prototype.getMonth,
      getFullYear: OrigDate.prototype.getFullYear
    };

    const explicitTzInstances = new WeakSet();
    const DAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

    function currentBaseZone() {
      try {
        return origResolvedOptions.call(new OrigDTF()).timeZone;
      } catch {
        return "";
      }
    }

    function needEmulation() {
      return currentBaseZone() !== TARGET_TZ;
    }

    // Track engine-ready signal from content-ping.js to minimize cold-start wait
    let engineSignalReceived = false;
    let engineSignalOk = false;
    const engineWaiters = [];
    function flushEngineWaiters() {
      while (engineWaiters.length) {
        const fn = engineWaiters.shift();
        try {
          fn();
        } catch {}
      }
    }
    if (typeof win.addEventListener === "function") {
      win.addEventListener(READY_EVENT, (ev) => {
        engineSignalReceived = true;
        engineSignalOk = !!(ev && ev.detail && ev.detail.ok);
        flushEngineWaiters();
      });
    }

    function waitForEngineReady(maxMs = ENGINE_WAIT_MAX_MS) {
      if (!needEmulation()) return Promise.resolve(true);
      if (engineSignalReceived && !engineSignalOk) return Promise.resolve(false);
      return new Promise((resolve) => {
        let done = false;
        const deadline = OrigDate.now() + maxMs;
        let pollTimer = null;

        function clearPoll() {
          if (pollTimer !== null) {
            try {
              win.clearTimeout(pollTimer);
            } catch {}
            pollTimer = null;
          }
        }

        function finish(val) {
          if (done) return;
          done = true;
          clearPoll();
          resolve(val);
        }

        function check() {
          if (done) return;
          clearPoll();
          if (!needEmulation()) {
            finish(true);
            return;
          }
          if (OrigDate.now() >= deadline || (engineSignalReceived && !engineSignalOk)) {
            finish(!needEmulation());
            return;
          }
          pollTimer = win.setTimeout(check, 8);
        }

        engineWaiters.push(check);
        check();
      });
    }

    function offsetEastFor(date, tzId) {
      const f = new OrigDTF("en-US", { timeZone: tzId, timeZoneName: "shortOffset" });
      const parts = f.formatToParts(date);
      let tzPart = "GMT";
      for (let i = 0; i < parts.length; i++) {
        if (parts[i].type === "timeZoneName") {
          tzPart = parts[i].value;
          break;
        }
      }
      const off = parseShortOffsetEast(tzPart);
      return off === null ? 0 : off;
    }

    function laParts(date) {
      const f = new OrigDTF("en-US", {
        timeZone: TARGET_TZ,
        weekday: "short",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      });
      const parts = f.formatToParts(date);
      const map = {};
      for (let i = 0; i < parts.length; i++) {
        map[parts[i].type] = parts[i].value;
      }
      if (map.hour === "24") map.hour = "00";
      return {
        weekday: map.weekday,
        year: parseInt(map.year, 10),
        month0: parseInt(map.month, 10) - 1,
        monthStr: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][parseInt(map.month, 10) - 1],
        day: parseInt(map.day, 10),
        dayStr: map.day,
        hour: parseInt(map.hour, 10),
        hourStr: map.hour,
        minute: parseInt(map.minute, 10),
        minuteStr: map.minute,
        second: parseInt(map.second, 10),
        secondStr: map.second
      };
    }

    function longTzName(date) {
      try {
        const f = new OrigDTF("en-US", { timeZone: TARGET_TZ, timeZoneName: "long" });
        const parts = f.formatToParts(date);
        for (let i = 0; i < parts.length; i++) {
          if (parts[i].type === "timeZoneName") return parts[i].value;
        }
      } catch {}
      return TARGET_TZ;
    }

    function gmtString(date) {
      const east = Math.trunc(offsetEastFor(date, TARGET_TZ));
      const sign = east < 0 ? "-" : "+";
      const abs = Math.abs(east);
      const h = String(Math.floor(abs / 60)).padStart(2, "0");
      const m = String(abs % 60).padStart(2, "0");
      return `GMT${sign}${h}${m}`;
    }

    function computeLocalToLaAdjustment(parsedDate) {
      const baseZone = currentBaseZone();
      const baseEast = baseZone ? offsetEastFor(parsedDate, baseZone) : -origGetTimezoneOffset.call(parsedDate);
      const baseWest = -baseEast;
      const wallAsUtc = parsedDate.getTime() + baseWest * 60000;
      const estEast = offsetEastFor(new OrigDate(wallAsUtc), TARGET_TZ);
      let laEast = offsetEastFor(new OrigDate(wallAsUtc - estEast * 60000), TARGET_TZ);
      if (laEast !== estEast) {
        laEast = offsetEastFor(new OrigDate(wallAsUtc - laEast * 60000), TARGET_TZ);
      }
      return Math.round((-laEast - baseWest) * 60000);
    }

    function composeUtcFromLaLocal(year, month0, day, hour, minute, second, ms) {
      if (![year, month0, day, hour, minute, second, ms].every(Number.isFinite)) return NaN;
      let rawUtc;
      if (year >= 0 && year <= 99) {
        const tmp = new OrigDate(OrigDate.UTC(2000, month0, day, hour, minute, second, ms));
        tmp.setUTCFullYear(Math.trunc(year));
        rawUtc = tmp.getTime();
      } else {
        rawUtc = OrigDate.UTC(year, month0, day, hour, minute, second, ms);
      }
      if (!Number.isFinite(rawUtc)) return NaN;
      const est = offsetEastFor(new OrigDate(rawUtc), TARGET_TZ);
      let off = offsetEastFor(new OrigDate(rawUtc - est * 60000), TARGET_TZ);
      let epoch = rawUtc - off * 60000;
      const refined = offsetEastFor(new OrigDate(epoch), TARGET_TZ);
      if (refined !== off) {
        epoch = rawUtc - refined * 60000;
      }
      return epoch;
    }

    // 1. Intl.DateTimeFormat
    function GuardedDTF(...args) {
      const nt = new.target || OrigDTF;
      if (!needEmulation()) {
        return Reflect.construct(OrigDTF, args, nt);
      }
      const opts = args[1];
      if (opts && typeof opts === "object" && "timeZone" in opts && opts.timeZone !== undefined) {
        const inst = Reflect.construct(OrigDTF, args, nt);
        explicitTzInstances.add(inst);
        return inst;
      }
      const nextOpts = Object.assign({}, opts || {}, { timeZone: TARGET_TZ });
      return Reflect.construct(OrigDTF, [args[0], nextOpts], nt);
    }
    GuardedDTF.prototype = OrigDTF.prototype;
    GuardedDTF.supportedLocalesOf = OrigDTF.supportedLocalesOf;
    Object.defineProperty(GuardedDTF, "name", { value: "DateTimeFormat", configurable: true });
    Object.defineProperty(win.Intl, "DateTimeFormat", {
      value: GuardedDTF,
      writable: true,
      configurable: true,
      enumerable: false
    });

    OrigDTF.prototype.resolvedOptions = {
      resolvedOptions() {
        const res = origResolvedOptions.call(this);
        if (needEmulation() && !explicitTzInstances.has(this)) {
          res.timeZone = TARGET_TZ;
        }
        return res;
      }
    }.resolvedOptions;

    // 2. Date.prototype getters, offset, formatting, setters
    OrigDate.prototype.getTimezoneOffset = {
      getTimezoneOffset() {
        if (!needEmulation()) return origGetTimezoneOffset.call(this);
        if (Number.isNaN(this.getTime())) return NaN;
        const west = -offsetEastFor(this, TARGET_TZ);
        return west === 0 ? 0 : west;
      }
    }.getTimezoneOffset;

    for (const [name, field] of [
      ["getHours", "hour"],
      ["getMinutes", "minute"],
      ["getSeconds", "second"],
      ["getDate", "day"],
      ["getMonth", "month0"],
      ["getFullYear", "year"],
      ["getDay", "weekday"]
    ]) {
      const orig = origGetters[name];
      const wrapped = {
        m() {
          if (!needEmulation()) return orig.call(this);
          if (Number.isNaN(this.getTime())) return NaN;
          const p = laParts(this);
          return field === "weekday" ? (DAY_MAP[p.weekday] ?? 0) : p[field];
        }
      }.m;
      Object.defineProperty(wrapped, "name", { value: name, configurable: true });
      OrigDate.prototype[name] = wrapped;
    }

    OrigDate.prototype.toString = {
      toString() {
        if (!needEmulation()) return origToString.call(this);
        if (Number.isNaN(this.getTime())) return "Invalid Date";
        const p = laParts(this);
        return `${p.weekday} ${p.monthStr} ${p.dayStr} ${p.year} ${p.hourStr}:${p.minuteStr}:${p.secondStr} ${gmtString(this)} (${longTzName(this)})`;
      }
    }.toString;

    OrigDate.prototype.toTimeString = {
      toTimeString() {
        if (!needEmulation()) return origToTimeString.call(this);
        if (Number.isNaN(this.getTime())) return "Invalid Date";
        const p = laParts(this);
        return `${p.hourStr}:${p.minuteStr}:${p.secondStr} ${gmtString(this)} (${longTzName(this)})`;
      }
    }.toTimeString;

    OrigDate.prototype.toDateString = {
      toDateString() {
        if (!needEmulation()) return origToDateString.call(this);
        if (Number.isNaN(this.getTime())) return "Invalid Date";
        const p = laParts(this);
        return `${p.weekday} ${p.monthStr} ${p.dayStr} ${p.year}`;
      }
    }.toDateString;

    for (const [name, orig] of [
      ["toLocaleString", origToLocaleString],
      ["toLocaleDateString", origToLocaleDateString],
      ["toLocaleTimeString", origToLocaleTimeString]
    ]) {
      const wrapped = {
        m(locales, options) {
          if (!needEmulation()) return orig.apply(this, arguments);
          const opts = options && typeof options === "object" ? Object.assign({}, options) : {};
          if (!("timeZone" in opts) || opts.timeZone === undefined) opts.timeZone = TARGET_TZ;
          return orig.call(this, locales, opts);
        }
      }.m;
      Object.defineProperty(wrapped, "name", { value: name, configurable: true });
      OrigDate.prototype[name] = wrapped;
    }

    const setterSpecs = {
      setHours: (p, ms, a) => [p.year, p.month0, p.day, Number(a[0]), a.length >= 2 ? Number(a[1]) : p.minute, a.length >= 3 ? Number(a[2]) : p.second, a.length >= 4 ? Number(a[3]) : ms],
      setMinutes: (p, ms, a) => [p.year, p.month0, p.day, p.hour, Number(a[0]), a.length >= 2 ? Number(a[1]) : p.second, a.length >= 3 ? Number(a[2]) : ms],
      setSeconds: (p, ms, a) => [p.year, p.month0, p.day, p.hour, p.minute, Number(a[0]), a.length >= 2 ? Number(a[1]) : ms],
      setDate: (p, ms, a) => [p.year, p.month0, Number(a[0]), p.hour, p.minute, p.second, ms],
      setMonth: (p, ms, a) => [p.year, Number(a[0]), a.length >= 2 ? Number(a[1]) : p.day, p.hour, p.minute, p.second, ms],
      setFullYear: (p, ms, a) => [Number(a[0]), a.length >= 2 ? Number(a[1]) : p.month0, a.length >= 3 ? Number(a[2]) : p.day, p.hour, p.minute, p.second, ms]
    };

    for (const [name, buildArgs] of Object.entries(setterSpecs)) {
      const orig = origSetters[name];
      const wrapped = {
        m() {
          if (!needEmulation()) return orig.apply(this, arguments);
          const epoch = this.getTime();
          if (Number.isNaN(epoch) && name !== "setFullYear") return NaN;
          const base = Number.isNaN(epoch) ? new OrigDate(0) : this;
          const p = laParts(base);
          const ms = Number.isNaN(epoch) ? 0 : origGetMs.call(this);
          const nextEpoch = composeUtcFromLaLocal(...buildArgs(p, ms, arguments));
          origSetTime.call(this, nextEpoch);
          return nextEpoch;
        }
      }.m;
      Object.defineProperty(wrapped, "name", { value: name, configurable: true });
      OrigDate.prototype[name] = wrapped;
    }

    // 3. Date constructor & Date.parse
    function GuardedDate(...args) {
      const nt = new.target;
      if (!nt) {
        return needEmulation() ? new OrigDate().toString() : OrigDate();
      }
      const construct = (ctorArgs) => Reflect.construct(OrigDate, ctorArgs, nt);
      if (args.length === 0) return construct([]);
      if (args.length === 1) {
        const a = args[0];
        if (typeof a === "string") {
          const norm = normalizeLegacyDateString(a);
          if (!needEmulation()) return construct([norm]);
          const parsed = new OrigDate(norm);
          if (Number.isNaN(parsed.getTime())) return construct([norm]);
          if (isAmbiguousLocalDateString(norm)) {
            return construct([parsed.getTime() + computeLocalToLaAdjustment(parsed)]);
          }
          return construct([norm]);
        }
        return construct([a]);
      }
      if (!needEmulation()) return construct(args);
      const multi = [args[0], args[1], args[2] ?? 1, args[3] ?? 0, args[4] ?? 0, args[5] ?? 0, args[6] ?? 0];
      const parsed = Reflect.construct(OrigDate, multi);
      if (Number.isNaN(parsed.getTime())) return construct(multi);
      return construct([parsed.getTime() + computeLocalToLaAdjustment(parsed)]);
    }

    GuardedDate.prototype = OrigDate.prototype;
    Object.defineProperty(GuardedDate, "name", { value: "Date", configurable: true });
    Object.defineProperty(GuardedDate, "length", { value: 7, configurable: true });
    for (const key of Object.getOwnPropertyNames(OrigDate)) {
      if (key === "prototype" || key === "name" || key === "length" || key === "parse") continue;
      const desc = Object.getOwnPropertyDescriptor(OrigDate, key);
      if (desc) Object.defineProperty(GuardedDate, key, desc);
    }

    const guardedParse = {
      parse(str) {
        const norm = normalizeLegacyDateString(str);
        const epoch = OrigDateParse(norm);
        if (Number.isNaN(epoch)) return NaN;
        if (needEmulation() && typeof norm === "string" && isAmbiguousLocalDateString(norm)) {
          return epoch + computeLocalToLaAdjustment(new OrigDate(epoch));
        }
        return epoch;
      }
    }.parse;

    Object.defineProperty(GuardedDate, "parse", {
      value: guardedParse,
      writable: true,
      configurable: true,
      enumerable: false
    });
    Object.setPrototypeOf(GuardedDate, win.Function.prototype);
    Object.defineProperty(OrigDate.prototype, "constructor", {
      value: GuardedDate,
      writable: true,
      configurable: true,
      enumerable: false
    });
    win.Date = GuardedDate;

    // 4. Temporal.Now synchronous guard
    if (win.Temporal && win.Temporal.Now) {
      const TNow = win.Temporal.Now;
      const origTzId = TNow.timeZoneId.bind(TNow);
      const origPDT = TNow.plainDateTimeISO.bind(TNow);
      const origPD = TNow.plainDateISO.bind(TNow);
      const origPT = TNow.plainTimeISO.bind(TNow);
      const origZDT = TNow.zonedDateTimeISO.bind(TNow);

      const defineNow = (name, fn) => {
        const d = Object.getOwnPropertyDescriptor(TNow, name);
        Object.defineProperty(TNow, name, {
          value: fn,
          writable: d ? d.writable : true,
          configurable: d ? d.configurable : true,
          enumerable: d ? d.enumerable : false
        });
      };

      defineNow("timeZoneId", { timeZoneId() { return needEmulation() ? TARGET_TZ : origTzId(); } }.timeZoneId);
      defineNow("plainDateTimeISO", { plainDateTimeISO(tz) { return origPDT(tz === undefined && needEmulation() ? TARGET_TZ : tz); } }.plainDateTimeISO);
      defineNow("plainDateISO", { plainDateISO(tz) { return origPD(tz === undefined && needEmulation() ? TARGET_TZ : tz); } }.plainDateISO);
      defineNow("plainTimeISO", { plainTimeISO(tz) { return origPT(tz === undefined && needEmulation() ? TARGET_TZ : tz); } }.plainTimeISO);
      defineNow("zonedDateTimeISO", { zonedDateTimeISO(tz) { return origZDT(tz === undefined && needEmulation() ? TARGET_TZ : tz); } }.zonedDateTimeISO);
    }

    // 5. Outermost legacy-date normalizer wrapper in case GeoSpoof 2.3.0 installs
    // its Date constructor AFTER this script runs.
    let outermostProxy = null;
    function ensureLegacyDateProxy() {
      const cur = win.Date;
      if (!cur || cur === GuardedDate || cur === outermostProxy) return;
      const parseProxy = new Proxy(cur.parse, {
        apply(target, thisArg, args) {
          if (args.length === 1 && typeof args[0] === "string") {
            const norm = normalizeLegacyDateString(args[0]);
            if (norm !== args[0]) return Reflect.apply(target, thisArg, [norm]);
          }
          return Reflect.apply(target, thisArg, args);
        }
      });
      outermostProxy = new Proxy(cur, {
        construct(target, args, newTarget) {
          if (args.length === 1 && typeof args[0] === "string") {
            const norm = normalizeLegacyDateString(args[0]);
            if (norm !== args[0]) return Reflect.construct(target, [norm], newTarget);
          }
          return Reflect.construct(target, args, newTarget);
        },
        get(target, prop, receiver) {
          return prop === "parse" ? parseProxy : Reflect.get(target, prop, receiver);
        }
      });
      try {
        win.Date = outermostProxy;
      } catch {}
    }

    if (typeof win.queueMicrotask === "function") {
      win.queueMicrotask(ensureLegacyDateProxy);
    }
    if (typeof win.addEventListener === "function") {
      win.addEventListener("_gsu", ensureLegacyDateProxy);
    }
    if (win.document) {
      try {
        const mo = new win.MutationObserver(() => {
          mo.disconnect();
          ensureLegacyDateProxy();
        });
        mo.observe(win.document, { childList: true, subtree: true });
      } catch {}
      win.document.addEventListener("DOMContentLoaded", ensureLegacyDateProxy, { once: true });
    }

    // Shared helper for Blob/URL worker shims when engine CDP hasn't landed
    const trackedBlobs = new Map();
    let origCreateObjectURL = null;
    let origRevokeObjectURL = null;
    if (typeof win.Blob === "function" && win.URL && typeof win.URL.createObjectURL === "function") {
      origCreateObjectURL = win.URL.createObjectURL.bind(win.URL);
      origRevokeObjectURL = win.URL.revokeObjectURL.bind(win.URL);
      try {
        Object.defineProperty(win.URL, "createObjectURL", {
          configurable: true,
          writable: true,
          enumerable: true,
          value: function createObjectURL(obj) {
            const u = origCreateObjectURL(obj);
            try {
              if (obj instanceof win.Blob) {
                trackedBlobs.set(u, typeof WeakRef === "function" ? new WeakRef(obj) : { deref: () => obj });
              }
            } catch {}
            return u;
          }
        });
        Object.defineProperty(win.URL, "revokeObjectURL", {
          configurable: true,
          writable: true,
          enumerable: true,
          value: function revokeObjectURL(u) {
            trackedBlobs.delete(u);
            return origRevokeObjectURL(u);
          }
        });
      } catch {}
    }

    function buildWorkerShimCode() {
      return `(${patchRealm.toString()})(self);\n`;
    }

    function makeShimmedWorkerUrl(urlStr, isModule) {
      if (!origCreateObjectURL || typeof win.Blob !== "function") return null;
      const shimCode = buildWorkerShimCode();
      if (urlStr.startsWith("blob:")) {
        const ref = trackedBlobs.get(urlStr);
        const origBlob = ref ? ref.deref() : null;
        if (origBlob && !isModule) {
          return origCreateObjectURL(new win.Blob([shimCode, origBlob], { type: "text/javascript" }));
        }
        return null;
      }
      if (!urlStr.startsWith("data:") && win.location && typeof win.URL === "function") {
        const absUrl = new win.URL(urlStr, win.location.href).href;
        if (isModule) {
          const shimUrl = origCreateObjectURL(new win.Blob([shimCode], { type: "text/javascript" }));
          const entry = `import ${JSON.stringify(shimUrl)};\nimport ${JSON.stringify(absUrl)};\n`;
          return origCreateObjectURL(new win.Blob([entry], { type: "text/javascript" }));
        }
        const entry = `${shimCode}importScripts(${JSON.stringify(absUrl)});\n`;
        return origCreateObjectURL(new win.Blob([entry], { type: "text/javascript" }));
      }
      return null;
    }

    // 6. Cold-start / debugger-detached guard for Dedicated Workers
    if (typeof win.Worker === "function") {
      const OrigWorker = win.Worker;
      function GuardedWorker(scriptURL, options) {
        if (!needEmulation()) {
          return new OrigWorker(scriptURL, options);
        }
        try {
          const urlStr = typeof win.URL === "function" && scriptURL instanceof win.URL ? scriptURL.href : String(scriptURL);
          const isModule = !!(options && options.type === "module");
          const shimmed = makeShimmedWorkerUrl(urlStr, isModule);
          if (shimmed) return new OrigWorker(shimmed, options);
        } catch {}
        return new OrigWorker(scriptURL, options);
      }
      GuardedWorker.prototype = OrigWorker.prototype;
      Object.defineProperty(GuardedWorker, "name", { value: "Worker", configurable: true });
      Object.defineProperty(GuardedWorker, "length", { value: 1, configurable: true });
      try {
        Object.defineProperty(win, "Worker", {
          value: GuardedWorker,
          writable: true,
          configurable: true,
          enumerable: false
        });
      } catch {}
    }

    // 7. Cold-start guard for SharedWorker:
    // On brand-new tabs before CDP finishes attaching (typically 15-35ms), bridge
    // the port via MessageChannel and defer creating the real SharedWorker until
    // CDP lands, preserving genuine cross-tab SharedWorker identity and strict-CSP compatibility.
    if (typeof win.SharedWorker === "function" && typeof win.MessageChannel === "function") {
      const OrigSharedWorker = win.SharedWorker;
      function GuardedSharedWorker(scriptURL, options) {
        if (!needEmulation()) {
          return new OrigSharedWorker(scriptURL, options);
        }

        const channel = new win.MessageChannel();
        const clientPort = channel.port1;
        const bridgePort = channel.port2;
        const origClientClose = clientPort.close.bind(clientPort);
        let realSw = null;
        let closed = false;
        let onerrorHandler = null;
        const errorListeners = [];

        clientPort.close = function close() {
          closed = true;
          try { origClientClose(); } catch {}
          try { bridgePort.close(); } catch {}
          if (realSw) {
            try { realSw.port.close(); } catch {}
          }
        };

        const facade = Object.create(OrigSharedWorker.prototype);
        Object.defineProperty(facade, "port", {
          enumerable: true,
          configurable: true,
          get() { return clientPort; }
        });
        Object.defineProperty(facade, "onerror", {
          enumerable: true,
          configurable: true,
          get() { return onerrorHandler; },
          set(fn) {
            onerrorHandler = typeof fn === "function" ? fn : null;
            if (realSw) realSw.onerror = onerrorHandler;
          }
        });
        facade.addEventListener = function addEventListener(type, listener, opts) {
          if (realSw) return realSw.addEventListener(type, listener, opts);
          errorListeners.push([type, listener, opts]);
        };
        facade.removeEventListener = function removeEventListener(type, listener, opts) {
          if (realSw) return realSw.removeEventListener(type, listener, opts);
        };
        facade.dispatchEvent = function dispatchEvent(ev) {
          return realSw ? realSw.dispatchEvent(ev) : true;
        };

        waitForEngineReady().then((engineOk) => {
          if (closed) return;
          try {
            if (engineOk) {
              realSw = new OrigSharedWorker(scriptURL, options);
            } else {
              // Debugger canceled or unavailable: best-effort blob shim fallback
              const urlStr = typeof win.URL === "function" && scriptURL instanceof win.URL ? scriptURL.href : String(scriptURL);
              const isModule = !!(options && typeof options === "object" && options.type === "module");
              const shimmed = makeShimmedWorkerUrl(urlStr, isModule);
              realSw = new OrigSharedWorker(shimmed || scriptURL, options);
            }
          } catch (err) {
            try {
              realSw = new OrigSharedWorker(scriptURL, options);
            } catch {
              return;
            }
          }

          if (onerrorHandler) realSw.onerror = onerrorHandler;
          for (const args of errorListeners) {
            try { realSw.addEventListener(...args); } catch {}
          }
          errorListeners.length = 0;

          realSw.port.onmessage = (e) => {
            if (closed) return;
            try {
              bridgePort.postMessage(e.data, e.ports && e.ports.length ? Array.from(e.ports) : undefined);
            } catch {}
          };
          bridgePort.onmessage = (e) => {
            if (closed) return;
            try {
              realSw.port.postMessage(e.data, e.ports && e.ports.length ? Array.from(e.ports) : undefined);
            } catch {}
          };
          try { realSw.port.start(); } catch {}
          try { bridgePort.start(); } catch {}
        });

        return facade;
      }

      GuardedSharedWorker.prototype = OrigSharedWorker.prototype;
      Object.defineProperty(GuardedSharedWorker, "name", { value: "SharedWorker", configurable: true });
      Object.defineProperty(GuardedSharedWorker, "length", { value: 1, configurable: true });
      try {
        Object.defineProperty(win, "SharedWorker", {
          value: GuardedSharedWorker,
          writable: true,
          configurable: true,
          enumerable: false
        });
      } catch {}
    }

    // 8. Cold-start guard for ServiceWorker registration:
    // Defer navigator.serviceWorker.register() by ~15-35ms only on brand-new tabs
    // until CDP timezone override has landed, preventing SW startup race with Asia/Shanghai.
    if (win.navigator && win.navigator.serviceWorker) {
      try {
        const swContainer = win.navigator.serviceWorker;
        const swProto = Object.getPrototypeOf(swContainer);
        const regDesc = swProto ? Object.getOwnPropertyDescriptor(swProto, "register") : null;
        if (regDesc && typeof regDesc.value === "function") {
          const origRegister = regDesc.value;
          const guardedRegister = {
            register(scriptURL, options) {
              if (!needEmulation()) {
                return origRegister.call(this, scriptURL, options);
              }
              const selfContainer = this;
              return waitForEngineReady().then(() => origRegister.call(selfContainer, scriptURL, options));
            }
          }.register;
          Object.defineProperty(swProto, "register", {
            value: guardedRegister,
            writable: regDesc.writable ?? true,
            configurable: regDesc.configurable ?? true,
            enumerable: regDesc.enumerable ?? true
          });
        }
      } catch {}
    }

    // 9. Synchronously patch newly created same-origin / about:blank iframes
    if (win.HTMLIFrameElement && win.HTMLIFrameElement.prototype) {
      try {
        const cwDesc = Object.getOwnPropertyDescriptor(win.HTMLIFrameElement.prototype, "contentWindow");
        if (cwDesc && typeof cwDesc.get === "function") {
          const origGet = cwDesc.get;
          Object.defineProperty(win.HTMLIFrameElement.prototype, "contentWindow", {
            configurable: cwDesc.configurable,
            enumerable: cwDesc.enumerable,
            get() {
              const child = origGet.call(this);
              if (child) {
                try {
                  if (!child[GUARD_SYMBOL]) patchRealm(child);
                } catch {
                  // Cross-origin iframe: handled by all_frames + CDP
                }
              }
              return child;
            }
          });
        }
      } catch {}
    }

    Object.defineProperty(win, GUARD_SYMBOL, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false
    });
  }

  patchRealm(window);
})();
