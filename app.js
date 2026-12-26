/* LabourWave — Offline-first iOS Contraction Tracker & Hospital Proof Log */
(() => {
  "use strict";

  const STORAGE_KEY = "labourwave_state_v1";
  const URGENT_EVENTS = new Set(["water_colored", "bleeding", "movement", "severe_pain"]);

  const RULE_PRESETS = {
    "5-1-1": { freqMin: 5, durSec: 60, windowMin: 60 },
    "4-1-1": { freqMin: 4, durSec: 60, windowMin: 60 },
    "3-1-1": { freqMin: 3, durSec: 60, windowMin: 60 }
  };

  const defaultState = () => ({
    version: 1,
    lang: (navigator.language || "en").toLowerCase().startsWith("es") ? "es" : "en",
    theme: "system",
    preset: "5-1-1",
    rule: { freqMin: 5, durSec: 60, windowMin: 60 },
    soundAlert: true,
    wakeLock: true,
    activeStartMs: null,
    contractions: [], // { id, startMs, endMs, intensity: 0-3, note, source: 'live'|'manual', edited: bool }
    events: [],       // { id, timeMs, type, note, urgent: bool }
    patient: { name: "", edd: "", parity: "", provider: "", allergies: "" },
    firstRuleMetAt: null,
    bannerDismissedAt: null,
    isDemo: false
  });

  let state = loadState();
  let currentTab = "timer";
  let historyFilter = "all";
  let lastSavedContractionId = null;
  let quickBarTimer = null;
  let tickInterval = null;
  let wakeLockSentinel = null;
  let audioCtx = null;

  // ---------- Helpers ----------
  const $ = (id) => document.getElementById(id);
  const t = (key, vars = {}) => {
    const dict = window.I18N[state.lang] || window.I18N.en;
    let str = dict[key];
    if (str === undefined) str = window.I18N.en[key] ?? key;
    if (typeof str === "string") {
      Object.entries(vars).forEach(([k, v]) => {
        str = str.replaceAll(`{${k}}`, String(v));
      });
    }
    return str;
  };
  const evLabel = (type) => {
    const dict = window.I18N[state.lang] || window.I18N.en;
    return dict.evLabels[type] || type;
  };
  const evShort = (type) => {
    const dict = window.I18N[state.lang] || window.I18N.en;
    return dict.evShort[type] || type;
  };

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function escapeHtml(s) {
    return String(s ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      return {
        ...base,
        ...parsed,
        rule: { ...base.rule, ...(parsed.rule || {}) },
        patient: { ...base.patient, ...(parsed.patient || {}) },
        contractions: Array.isArray(parsed.contractions) ? parsed.contractions : [],
        events: Array.isArray(parsed.events) ? parsed.events : []
      };
    } catch {
      return defaultState();
    }
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.warn("Storage save failed:", e);
    }
  }

  function getSortedContractions() {
    return [...state.contractions].sort((a, b) => a.startMs - b.startMs);
  }

  function getSortedEvents() {
    return [...state.events].sort((a, b) => a.timeMs - b.timeMs);
  }

  function ruleLabel() {
    const r = state.rule;
    const durM = r.durSec % 60 === 0 ? r.durSec / 60 : `${r.durSec}s`;
    const winH = r.windowMin % 60 === 0 ? r.windowMin / 60 : `${r.windowMin}m`;
    return `${r.freqMin}-${durM}-${winH}`;
  }

  function pad(n) {
    return String(Math.floor(n)).padStart(2, "0");
  }

  function formatClock(sec) {
    const s = Math.max(0, Math.floor(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
  }

  function formatDur(sec) {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}${t("secAbbr")}`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${pad(r)}`;
  }

  function formatMinSec(minVal) {
    if (!Number.isFinite(minVal) || minVal < 0) return t("noDataDash");
    const totalSec = Math.round(minVal * 60);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${pad(s)}`;
  }

  function formatTime(ms, withSec = false) {
    const d = new Date(ms);
    return d.toLocaleTimeString(state.lang === "es" ? "es-ES" : "en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      ...(withSec ? { second: "2-digit" } : {}),
      hour12: false
    });
  }

  function formatDateShort(ms) {
    const d = new Date(ms);
    return d.toLocaleDateString(state.lang === "es" ? "es-ES" : "en-GB", {
      day: "2-digit",
      month: "short"
    });
  }

  function formatDateTime(ms) {
    const d = new Date(ms);
    return d.toLocaleString(state.lang === "es" ? "es-ES" : "en-GB", {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false
    });
  }

  function toDateInputVal(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function toTimeInputVal(ms) {
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function parseDateTimeInput(dateStr, timeStr) {
    const [y, mo, da] = dateStr.split("-").map(Number);
    const parts = (timeStr || "00:00:00").split(":").map(Number);
    const h = parts[0] || 0;
    const mi = parts[1] || 0;
    const se = parts[2] || 0;
    return new Date(y, mo - 1, da, h, mi, se).getTime();
  }

  function intensityLabel(val) {
    if (val === 1) return t("intensityMild");
    if (val === 2) return t("intensityModerate");
    if (val === 3) return t("intensityStrong");
    return "";
  }

  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add("hidden"), 2400);
  }

  // ---------- Audio Chime (zero dependencies) ----------
  function unlockAudio() {
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) audioCtx = new AC();
      }
      if (audioCtx && audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }
    } catch {}
  }

  function playAlertChime() {
    if (!state.soundAlert) return;
    try {
      unlockAudio();
      if (!audioCtx) return;
      const now = audioCtx.currentTime;
      const notes = [523.25, 659.25, 783.99]; // calm warm C5-E5-G5
      notes.forEach((freq, i) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, now + i * 0.22);
        gain.gain.exponentialRampToValueAtTime(0.14, now + i * 0.22 + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.22 + 0.65);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + i * 0.22);
        osc.stop(now + i * 0.22 + 0.7);
      });
      if (navigator.vibrate) navigator.vibrate([120, 80, 120]);
    } catch {}
  }

  // ---------- Screen Wake Lock ----------
  async function syncWakeLock() {
    const shouldLock = state.wakeLock && (state.activeStartMs !== null || currentTab === "timer" || document.body.classList.contains("staff-mode"));
    if (!("wakeLock" in navigator)) return;
    if (shouldLock && !wakeLockSentinel && document.visibilityState === "visible") {
      try {
        wakeLockSentinel = await navigator.wakeLock.request("screen");
        wakeLockSentinel.addEventListener("release", () => {
          wakeLockSentinel = null;
        });
      } catch {}
    } else if (!shouldLock && wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch {}
      wakeLockSentinel = null;
    }
  }

  // ---------- Clinical Analytics & Rule Engine ----------
  function enrichContractions(sorted) {
    return sorted.map((c, idx) => {
      const durSec = Math.max(0, (c.endMs - c.startMs) / 1000);
      const prev = idx > 0 ? sorted[idx - 1] : null;
      const freqMin = prev ? (c.startMs - prev.startMs) / 60000 : null;
      const restSec = prev ? Math.max(0, (c.startMs - prev.endMs) / 1000) : null;
      return { ...c, index: idx + 1, durSec, freqMin, restSec };
    });
  }

  function statsForWindow(enriched, startCutoffMs, endCutoffMs, rule) {
    const inWin = enriched.filter((c) => c.startMs >= startCutoffMs && c.startMs <= endCutoffMs);
    const count = inWin.length;
    if (count === 0) {
      return {
        contractions: [],
        count: 0,
        avgDurSec: null,
        minDurSec: null,
        maxDurSec: null,
        avgFreqMin: null,
        minFreqMin: null,
        maxFreqMin: null,
        spanMin: 0,
        durMetCount: 0,
        durMetPct: 0,
        freqTotal: 0,
        freqMetCount: 0,
        freqMetPct: 0,
        meetsFreq: false,
        meetsDur: false,
        meetsSpan: false,
        meetsCount: false,
        allMet: false,
        firstStartMs: null,
        lastEndMs: null
      };
    }

    const durs = inWin.map((c) => c.durSec);
    const avgDurSec = durs.reduce((a, b) => a + b, 0) / durs.length;
    const minDurSec = Math.min(...durs);
    const maxDurSec = Math.max(...durs);
    const durMetCount = durs.filter((d) => d >= rule.durSec).length;
    const durMetPct = durMetCount / count;

    // Intervals measured start-to-start ONLY within the window (consecutive inside inWin)
    const freqs = [];
    for (let i = 1; i < inWin.length; i++) {
      freqs.push((inWin[i].startMs - inWin[i - 1].startMs) / 60000);
    }
    const freqTotal = freqs.length;
    const avgFreqMin = freqTotal > 0 ? freqs.reduce((a, b) => a + b, 0) / freqTotal : null;
    const minFreqMin = freqTotal > 0 ? Math.min(...freqs) : null;
    const maxFreqMin = freqTotal > 0 ? Math.max(...freqs) : null;
    const freqMetCount = freqs.filter((f) => f <= rule.freqMin).length;
    const freqMetPct = freqTotal > 0 ? freqMetCount / freqTotal : 0;

    const firstStartMs = inWin[0].startMs;
    const lastEndMs = inWin[inWin.length - 1].endMs;
    const spanMin = Math.max(0, (lastEndMs - firstStartMs) / 60000);

    // Minimum sensible count & span so e.g. 5-1-1 alerts right at 60 minutes sustained
    const expectedCount = Math.max(3, Math.floor(rule.windowMin / rule.freqMin));
    const minCount = Math.max(3, expectedCount - 2);
    const requiredSpanMin = Math.max(rule.windowMin - rule.freqMin, rule.windowMin * 0.85);

    const meetsFreq = avgFreqMin !== null && avgFreqMin <= rule.freqMin && freqMetPct >= 0.65;
    const meetsDur = avgDurSec >= rule.durSec && durMetPct >= 0.65;
    const meetsSpan = spanMin >= requiredSpanMin;
    const meetsCount = count >= minCount;
    const allMet = meetsFreq && meetsDur && meetsSpan && meetsCount;

    return {
      contractions: inWin,
      count,
      avgDurSec,
      minDurSec,
      maxDurSec,
      avgFreqMin,
      minFreqMin,
      maxFreqMin,
      spanMin,
      durMetCount,
      durMetPct,
      freqTotal,
      freqMetCount,
      freqMetPct,
      meetsFreq,
      meetsDur,
      meetsSpan,
      meetsCount,
      minCount,
      requiredSpanMin,
      allMet,
      firstStartMs,
      lastEndMs
    };
  }

  function evaluateLabour() {
    const sorted = getSortedContractions();
    const enriched = enrichContractions(sorted);
    const rule = state.rule;
    const winMs = rule.windowMin * 60 * 1000;
    const now = Date.now();

    // Current evaluation window anchored to now (or last contraction end if demo/recent)
    const winStats = statsForWindow(enriched, now - winMs, now, rule);

    // Session overall stats
    const sessionStats = enriched.length
      ? statsForWindow(enriched, enriched[0].startMs, enriched[enriched.length - 1].endMs, rule)
      : statsForWindow([], 0, 0, rule);

    // Find earliest point where the rule was historically met
    let earliestMetAt = null;
    for (let i = 0; i < enriched.length; i++) {
      const endMs = enriched[i].endMs;
      const st = statsForWindow(enriched, endMs - winMs, endMs, rule);
      if (st.allMet) {
        earliestMetAt = endMs;
        break;
      }
    }

    const urgentEvents = getSortedEvents().filter((e) => URGENT_EVENTS.has(e.type) || e.urgent);

    // Compute calm, meaningful progress percentage (0 - 100)
    let progress = 0;
    if (winStats.count > 0) {
      const durScore = Math.min(1, (winStats.avgDurSec || 0) / rule.durSec) * 30;
      const freqScore = winStats.avgFreqMin
        ? Math.min(1, rule.freqMin / Math.max(0.5, winStats.avgFreqMin)) * 30
        : 0;
      const spanScore = Math.min(1, winStats.spanMin / Math.max(1, winStats.requiredSpanMin)) * 40;
      progress = Math.round(Math.min(100, durScore + freqScore + spanScore));
    }

    let status = "idle"; // idle | early | building | go | urgent
    if (urgentEvents.length > 0) {
      status = "urgent";
    } else if (winStats.allMet) {
      status = "go";
    } else if (enriched.length === 0) {
      status = "idle";
    } else if (winStats.meetsFreq || winStats.meetsDur || (winStats.count >= 4 && winStats.spanMin >= 15)) {
      status = "building";
    } else {
      status = "early";
    }

    return { enriched, winStats, sessionStats, earliestMetAt, urgentEvents, progress, status };
  }

  function recomputeFirstRuleMet(playSoundOnNew = false) {
    const prev = state.firstRuleMetAt;
    const evalRes = evaluateLabour();
    state.firstRuleMetAt = evalRes.earliestMetAt;
    if (playSoundOnNew && !prev && state.firstRuleMetAt) {
      state.bannerDismissedAt = null;
      playAlertChime();
    }
    return evalRes;
  }

  // ---------- Theme & Language ----------
  function applyTheme() {
    document.documentElement.setAttribute("data-theme", state.theme);
    const meta = $("metaThemeColor");
    if (meta) {
      const isDark =
        state.theme === "dark" ||
        (state.theme === "system" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
      meta.setAttribute("content", isDark ? "#121619" : "#2E6F65");
    }
  }

  function applyStaticI18n() {
    document.documentElement.lang = state.lang;
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      if (key) el.textContent = t(key);
    });
    // Event select options
    const emType = $("emType");
    if (emType) {
      Array.from(emType.options).forEach((opt) => {
        opt.textContent = evLabel(opt.value);
      });
    }
    // Patient placeholders
    $("ptName").placeholder = t("phName");
    $("ptEDD").placeholder = t("phEDD");
    $("ptParity").placeholder = t("phParity");
    $("ptProvider").placeholder = t("phProvider");
    $("ptAllergies").placeholder = t("phAllergies");

    // Lang toggle active pill
    document.querySelectorAll(".lang-opt").forEach((opt) => {
      opt.classList.toggle("active", opt.dataset.lang === state.lang);
    });

    // Offline indicator
    const offlineEl = $("offlineStatus");
    if (offlineEl) {
      offlineEl.textContent = navigator.onLine ? t("localBadge") : t("offlineReady");
    }
  }

  // ---------- Rendering ----------
  const STATUS_ICONS = {
    idle: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
    early: `<svg viewBox="0 0 24 24"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg>`,
    building: `<svg viewBox="0 0 24 24"><path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>`,
    go: `<svg viewBox="0 0 24 24"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/></svg>`,
    urgent: `<svg viewBox="0 0 24 24"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>`
  };

  function renderAll() {
    applyStaticI18n();
    $("demoBanner").classList.toggle("hidden", !state.isDemo);
    $("demoBannerText").textContent = t("demoClearBanner");

    const evalRes = evaluateLabour();
    renderTimerTab(evalRes);
    renderHistoryTab(evalRes);
    renderReportTab(evalRes);
    renderSettingsTab();

    // Red dot on Proof tab when rule met or urgent
    const showDot = evalRes.status === "go" || evalRes.status === "urgent";
    $("reportAlertDot").classList.toggle("hidden", !showDot);
  }

  function renderTimerTab(evalRes) {
    const rLabel = ruleLabel();
    const card = $("statusCard");
    card.className = `status-card status-${evalRes.status}`;
    $("statusIconWrap").innerHTML = STATUS_ICONS[evalRes.status];

    const metaEl = $("statusMeta");
    const actionsEl = $("statusActions");
    metaEl.classList.add("hidden");
    actionsEl.classList.add("hidden");

    if (evalRes.status === "urgent") {
      $("statusTitle").textContent = t("statusUrgentTitle");
      $("statusSub").textContent = t("statusUrgentSub", { rule: rLabel });
      const latestUrgent = evalRes.urgentEvents[evalRes.urgentEvents.length - 1];
      metaEl.textContent = `${evShort(latestUrgent.type)} · ${formatTime(latestUrgent.timeMs)}`;
      metaEl.classList.remove("hidden");
      actionsEl.classList.remove("hidden");
      $("statusDismissBtn").classList.add("hidden");
    } else if (evalRes.status === "go") {
      $("statusTitle").textContent = t("statusGoTitle");
      $("statusSub").textContent = t("statusGoSub", { rule: rLabel });
      if (state.firstRuleMetAt) {
        metaEl.textContent = t("ruleMetAt", { time: formatTime(state.firstRuleMetAt) });
        metaEl.classList.remove("hidden");
      }
      actionsEl.classList.remove("hidden");
      $("statusDismissBtn").classList.toggle("hidden", Boolean(state.bannerDismissedAt));
    } else if (evalRes.status === "building") {
      $("statusTitle").textContent = t("statusBuildingTitle");
      $("statusSub").textContent = t("statusBuildingSub");
    } else if (evalRes.status === "early") {
      $("statusTitle").textContent = t("statusEarlyTitle");
      $("statusSub").textContent = t("statusEarlySub");
    } else {
      $("statusTitle").textContent = t("statusIdleTitle");
      $("statusSub").textContent = t("statusIdleSub");
    }

    // Main button state
    const isRunning = state.activeStartMs !== null;
    const btn = $("mainTimerBtn");
    btn.classList.toggle("is-running", isRunning);
    btn.setAttribute("aria-pressed", String(isRunning));
    $("mainBtnLabel").textContent = isRunning ? t("btnStop") : t("btnStart");
    $("mainBtnSub").textContent = isRunning ? t("btnTapToStop") : t("btnTapToStart");
    $("breatheHint").classList.toggle("hidden", !isRunning);
    $("readoutClock").classList.toggle("is-active", isRunning);

    updateLiveClock();

    // Progress card
    const ws = evalRes.winStats;
    const r = state.rule;
    $("progressCardTitle").textContent = t("progressTitle", { rule: rLabel });
    $("activeRulePill").textContent = rLabel;

    $("metricFreqVal").textContent = ws.avgFreqMin !== null ? formatMinSec(ws.avgFreqMin) : t("noDataDash");
    $("metricFreqSub").textContent = t("metricFreqSub", { val: `${r.freqMin}:00` });
    $("tileFreq").classList.toggle("met", ws.meetsFreq);

    $("metricDurVal").textContent = ws.avgDurSec !== null ? formatDur(ws.avgDurSec) : t("noDataDash");
    $("metricDurSub").textContent = t("metricDurSub", { win: r.windowMin, val: formatDur(r.durSec) });
    $("tileDur").classList.toggle("met", ws.meetsDur);

    $("metricSpanVal").textContent = ws.count > 0 ? `${Math.round(ws.spanMin)} ${t("minAbbr")}` : t("noDataDash");
    $("metricSpanSub").textContent = t("metricSpanSub", { val: r.windowMin });
    $("tileSpan").classList.toggle("met", ws.meetsSpan);

    $("metricCountVal").textContent = String(ws.count);
    $("metricCountSub").textContent = t("metricCountSub", { win: r.windowMin });
    $("tileCount").classList.toggle("met", ws.meetsCount);

    $("ruleProgressFill").style.width = `${evalRes.progress}%`;

    // Recent mini-list (latest 4 contractions)
    const recent = [...evalRes.enriched].reverse().slice(0, 4);
    const recentCard = $("recentCard");
    if (recent.length === 0) {
      recentCard.classList.add("hidden");
    } else {
      recentCard.classList.remove("hidden");
      $("recentList").innerHTML = recent
        .map((c) => {
          const intBadge = c.intensity
            ? `<span class="badge badge-int-${c.intensity}">${escapeHtml(intensityLabel(c.intensity))}</span>`
            : "";
          const freqStr = c.freqMin !== null ? `${formatMinSec(c.freqMin)} ${t("colFreq").toLowerCase()}` : t("sessionStarted");
          return `<div class="mini-row" data-edit-id="${c.id}">
            <strong>#${c.index}</strong>
            <div>
              <strong>${formatDur(c.durSec)}</strong>
              <span class="mini-time"> · ${freqStr}</span>
              ${intBadge}
            </div>
            <span class="mini-time">${formatTime(c.startMs)}</span>
          </div>`;
        })
        .join("");
      $("recentList").querySelectorAll("[data-edit-id]").forEach((el) => {
        el.addEventListener("click", () => openContractionModal(el.dataset.editId));
      });
    }
  }

  function updateLiveClock() {
    const now = Date.now();
    if (state.activeStartMs !== null) {
      const elapsedSec = Math.max(0, (now - state.activeStartMs) / 1000);
      $("readoutLabel").textContent = t("activeLabel");
      $("readoutClock").textContent = formatClock(elapsedSec);
      const sorted = getSortedContractions();
      if (sorted.length > 0) {
        const last = sorted[sorted.length - 1];
        const gapMin = (state.activeStartMs - last.startMs) / 60000;
        $("readoutSub").textContent = `${t("colFreq")}: ${formatMinSec(gapMin)}`;
      } else {
        $("readoutSub").textContent = `${t("colStart")}: ${formatTime(state.activeStartMs, true)}`;
      }
      return;
    }

    const sorted = getSortedContractions();
    if (sorted.length === 0) {
      $("readoutLabel").textContent = t("tagline");
      $("readoutClock").textContent = "00:00";
      $("readoutSub").innerHTML = "&nbsp;";
    } else {
      const last = sorted[sorted.length - 1];
      const sinceStartSec = Math.max(0, (now - last.startMs) / 1000);
      const sinceEndSec = Math.max(0, (now - last.endMs) / 1000);
      $("readoutLabel").textContent = t("restLabel");
      $("readoutClock").textContent = formatClock(sinceStartSec);
      $("readoutSub").textContent = `${t("restEndLabel")}: ${formatClock(sinceEndSec)}`;
    }
  }

  function renderHistoryTab(evalRes) {
    const container = $("historyList");
    const items = [];

    if (historyFilter === "all" || historyFilter === "contractions") {
      evalRes.enriched.forEach((c) => items.push({ kind: "contraction", timeMs: c.startMs, data: c }));
    }
    if (historyFilter === "all" || historyFilter === "events") {
      getSortedEvents().forEach((e) => items.push({ kind: "event", timeMs: e.timeMs, data: e }));
    }

    items.sort((a, b) => b.timeMs - a.timeMs);

    if (items.length === 0) {
      container.innerHTML = `<div class="empty-state"><strong>${escapeHtml(t("emptyHistoryTitle"))}</strong>${escapeHtml(t("emptyHistorySub"))}</div>`;
      return;
    }

    container.innerHTML = items
      .map((item) => {
        if (item.kind === "contraction") {
          const c = item.data;
          const badges = [];
          if (c.intensity) badges.push(`<span class="badge badge-int-${c.intensity}">${escapeHtml(intensityLabel(c.intensity))}</span>`);
          if (c.source === "manual") badges.push(`<span class="badge badge-manual">${escapeHtml(t("badgeManual"))}</span>`);
          else badges.push(`<span class="badge badge-live">${escapeHtml(t("badgeLive"))}</span>`);
          if (c.edited) badges.push(`<span class="badge badge-edited">${escapeHtml(t("badgeEdited"))}</span>`);

          const freqStr = c.freqMin !== null ? formatMinSec(c.freqMin) : "—";
          const restStr = c.restSec !== null ? formatDur(c.restSec) : "—";

          return `<div class="hist-item" data-edit-contraction="${c.id}">
            <div class="hist-top">
              <div class="hist-primary">#${c.index} · ${formatDur(c.durSec)} ${badges.join(" ")}</div>
              <div class="hist-time">${formatDateShort(c.startMs)} ${formatTime(c.startMs, true)}</div>
            </div>
            <div class="hist-meta">
              <span>${escapeHtml(t("colFreq"))}: <strong>${freqStr}</strong></span>
              <span>${escapeHtml(t("colRest"))}: <strong>${restStr}</strong></span>
              <span>${escapeHtml(t("colEnd"))}: ${formatTime(c.endMs, true)}</span>
            </div>
            ${c.note ? `<div class="hist-note">${escapeHtml(c.note)}</div>` : ""}
          </div>`;
        } else {
          const e = item.data;
          const isUrg = URGENT_EVENTS.has(e.type) || e.urgent;
          return `<div class="hist-item is-event ${isUrg ? "is-urgent" : ""}" data-delete-event="${e.id}">
            <div class="hist-top">
              <div class="hist-primary">${escapeHtml(evLabel(e.type))} ${isUrg ? `<span class="badge badge-urgent">${escapeHtml(t("badgeUrgent"))}</span>` : ""}</div>
              <div class="hist-time">${formatDateShort(e.timeMs)} ${formatTime(e.timeMs)}</div>
            </div>
            ${e.note ? `<div class="hist-note">${escapeHtml(e.note)}</div>` : ""}
          </div>`;
        }
      })
      .join("");

    container.querySelectorAll("[data-edit-contraction]").forEach((el) => {
      el.addEventListener("click", () => openContractionModal(el.dataset.editContraction));
    });
    container.querySelectorAll("[data-delete-event]").forEach((el) => {
      el.addEventListener("click", () => {
        if (confirm(t("confirmDeleteEntry"))) {
          state.events = state.events.filter((ev) => ev.id !== el.dataset.deleteEvent);
          saveState();
          recomputeFirstRuleMet(false);
          renderAll();
        }
      });
    });
  }

  // ---------- Hospital Proof Report & SVG Charts ----------
  function renderReportTab(evalRes) {
    const r = state.rule;
    const rLabel = ruleLabel();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";

    $("docDemoWatermark").classList.toggle("hidden", !state.isDemo);
    $("docGeneratedVal").textContent = formatDateTime(Date.now());
    $("docTzVal").textContent = tz;
    $("docRuleVal").textContent = `${rLabel} (≤${r.freqMin}m, ≥${r.durSec}s, ${r.windowMin}m)`;

    // Patient header grid (only rendered if at least one field filled)
    const p = state.patient;
    const pItems = [
      [t("docPatientName"), p.name],
      [t("docEDD"), p.edd],
      [t("docParity"), p.parity],
      [t("docProvider"), p.provider],
      [t("docAllergies"), p.allergies]
    ].filter(([, v]) => v && v.trim());

    const pGrid = $("docPatientGrid");
    if (pItems.length > 0) {
      pGrid.classList.remove("hidden");
      pGrid.innerHTML = pItems
        .map(([k, v]) => `<div><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`)
        .join("");
    } else {
      pGrid.classList.add("hidden");
    }

    // Verdict box
    const verdict = $("docVerdict");
    if (evalRes.status === "urgent") {
      verdict.className = "doc-verdict v-urgent";
      const list = evalRes.urgentEvents.map((e) => `${evShort(e.type)} (${formatTime(e.timeMs)})`).join(", ");
      verdict.innerHTML = `<h3>${escapeHtml(t("verdictUrgent"))}</h3><p>${escapeHtml(t("verdictUrgentSub"))} — ${escapeHtml(list)}</p>`;
    } else if (evalRes.status === "go") {
      verdict.className = "doc-verdict v-met";
      verdict.innerHTML = `<h3>${escapeHtml(t("verdictMet", { rule: rLabel }))}</h3><p>${escapeHtml(t("verdictMetSub", { time: state.firstRuleMetAt ? formatDateTime(state.firstRuleMetAt) : formatTime(Date.now()) }))}</p>`;
    } else if (evalRes.status === "building") {
      verdict.className = "doc-verdict v-building";
      verdict.innerHTML = `<h3>${escapeHtml(t("verdictBuilding", { rule: rLabel }))}</h3><p>${escapeHtml(t("verdictNotMetSub"))}</p>`;
    } else {
      verdict.className = "doc-verdict";
      verdict.innerHTML = `<h3>${escapeHtml(t("verdictNotMet", { rule: rLabel }))}</h3><p>${escapeHtml(t("verdictNotMetSub"))}</p>`;
    }

    // Window stats
    const ws = evalRes.winStats;
    $("docWindowTitle").textContent = t("sectionWindowSummary", { win: r.windowMin });
    $("docWindowStats").innerHTML = [
      [t("statContractions"), String(ws.count)],
      [t("statAvgFreq"), ws.avgFreqMin !== null ? formatMinSec(ws.avgFreqMin) : "—"],
      [t("statFreqRange"), ws.freqTotal > 0 ? `${formatMinSec(ws.minFreqMin)}–${formatMinSec(ws.maxFreqMin)}` : "—"],
      [t("statAvgDur"), ws.avgDurSec !== null ? formatDur(ws.avgDurSec) : "—"],
      [t("statDurRange"), ws.count > 0 ? `${formatDur(ws.minDurSec)}–${formatDur(ws.maxDurSec)}` : "—"],
      [t("statSustained"), ws.count > 0 ? `${Math.round(ws.spanMin)} ${t("minAbbr")}` : "—"],
      [t("statMeetDur"), ws.count > 0 ? `${ws.durMetCount}/${ws.count} (${Math.round(ws.durMetPct * 100)}%)` : "—"],
      [t("statMeetFreq"), ws.freqTotal > 0 ? `${ws.freqMetCount}/${ws.freqTotal} (${Math.round(ws.freqMetPct * 100)}%)` : "—"],
      [t("statLongest"), ws.maxDurSec !== null ? formatDur(ws.maxDurSec) : "—"]
    ]
      .map(([k, v]) => `<div class="doc-stat"><div class="doc-stat-k">${escapeHtml(k)}</div><div class="doc-stat-v">${escapeHtml(v)}</div></div>`)
      .join("");

    // Session stats
    const ss = evalRes.sessionStats;
    $("docSessionStats").innerHTML = [
      [t("statContractions"), String(ss.count)],
      [t("statSessionStart"), ss.firstStartMs ? formatDateTime(ss.firstStartMs) : "—"],
      [t("statLastEnd"), ss.lastEndMs ? formatTime(ss.lastEndMs, true) : "—"],
      [t("statAvgFreq"), ss.avgFreqMin !== null ? formatMinSec(ss.avgFreqMin) : "—"],
      [t("statAvgDur"), ss.avgDurSec !== null ? formatDur(ss.avgDurSec) : "—"],
      [t("statShortestGap"), ss.minFreqMin !== null ? formatMinSec(ss.minFreqMin) : "—"]
    ]
      .map(([k, v]) => `<div class="doc-stat"><div class="doc-stat-k">${escapeHtml(k)}</div><div class="doc-stat-v" style="font-size:${k === t("statSessionStart") ? "0.82rem" : "1.05rem"}">${escapeHtml(v)}</div></div>`)
      .join("");

    // Key events
    const evs = getSortedEvents();
    const evBlock = $("docEventsBlock");
    if (evs.length === 0) {
      evBlock.innerHTML = `<p class="doc-footnote" style="margin:0">${escapeHtml(t("noKeyEvents"))}</p>`;
    } else {
      evBlock.innerHTML = `<ul class="doc-events-list">${evs
        .map((e) => {
          const isUrg = URGENT_EVENTS.has(e.type) || e.urgent;
          return `<li class="doc-ev-item ${isUrg ? "urgent" : ""}">
            <div>${escapeHtml(evLabel(e.type))}${e.note ? ` — ${escapeHtml(e.note)}` : ""}</div>
            <div class="doc-ev-time">${formatDateShort(e.timeMs)} ${formatTime(e.timeMs)}</div>
          </li>`;
        })
        .join("")}</ul>`;
    }

    // SVG Trend Charts
    renderProofCharts(evalRes.enriched, r);

    // Integrity counts
    const liveCount = evalRes.enriched.filter((c) => c.source !== "manual" && !c.edited).length;
    const manualCount = evalRes.enriched.filter((c) => c.source === "manual").length;
    const editedCount = evalRes.enriched.filter((c) => c.edited).length;
    $("docIntegrityCounts").textContent = t("liveRecordCount", {
      live: liveCount,
      manual: manualCount,
      edited: editedCount
    });

    // Combined chronological table (contractions + events)
    const tableWrap = $("docTableWrap");
    if (evalRes.enriched.length === 0 && evs.length === 0) {
      tableWrap.innerHTML = `<p class="doc-footnote">${escapeHtml(t("noContractionsInReport"))}</p>`;
      return;
    }

    const rows = [];
    evalRes.enriched.forEach((c) => rows.push({ kind: "c", timeMs: c.startMs, c }));
    evs.forEach((e) => rows.push({ kind: "e", timeMs: e.timeMs, e }));
    rows.sort((a, b) => a.timeMs - b.timeMs);

    const tbody = rows
      .map((row) => {
        if (row.kind === "e") {
          const e = row.e;
          const isUrg = URGENT_EVENTS.has(e.type) || e.urgent;
          return `<tr class="${isUrg ? "row-urgent" : "row-event"}">
            <td>—</td>
            <td>${formatTime(e.timeMs)}</td>
            <td colspan="6"><strong>${escapeHtml(evLabel(e.type))}</strong>${e.note ? ` · ${escapeHtml(e.note)}` : ""}</td>
          </tr>`;
        }
        const c = row.c;
        const mark = c.source === "manual"
          ? `<span class="mark mark-manual">${escapeHtml(t("badgeManual"))}</span>`
          : c.edited
            ? `<span class="mark mark-edited">${escapeHtml(t("badgeEdited"))}</span>`
            : `<span class="mark mark-live">${escapeHtml(t("badgeLive"))}</span>`;
        return `<tr>
          <td>${c.index}</td>
          <td>${formatTime(c.startMs, true)}</td>
          <td>${formatTime(c.endMs, true)}</td>
          <td><strong>${formatDur(c.durSec)}</strong></td>
          <td>${c.freqMin !== null ? formatMinSec(c.freqMin) : "—"}</td>
          <td>${c.restSec !== null ? formatDur(c.restSec) : "—"}</td>
          <td>${c.intensity ? escapeHtml(intensityLabel(c.intensity)) : "—"}</td>
          <td>${mark}${c.note ? ` ${escapeHtml(c.note)}` : ""}</td>
        </tr>`;
      })
      .join("");

    tableWrap.innerHTML = `<table class="doc-table">
      <thead>
        <tr>
          <th>#</th>
          <th>${escapeHtml(t("colStart"))}</th>
          <th>${escapeHtml(t("colEnd"))}</th>
          <th>${escapeHtml(t("colDur"))}</th>
          <th>${escapeHtml(t("colFreq"))}</th>
          <th>${escapeHtml(t("colRest"))}</th>
          <th>${escapeHtml(t("colIntensity"))}</th>
          <th>${escapeHtml(t("colNotes"))}</th>
        </tr>
      </thead>
      <tbody>${tbody}</tbody>
    </table>`;
  }

  function renderProofCharts(enriched, rule) {
    const wrap = $("docChartContainer");
    if (enriched.length < 2) {
      wrap.innerHTML = `<p class="doc-footnote" style="margin:0">${escapeHtml(t("chartEmpty"))}</p>`;
      return;
    }

    // Show latest 28 contractions cleanly
    const data = enriched.slice(-28);
    const W = 560;
    const H = 135;
    const padL = 36;
    const padR = 14;
    const padT = 16;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    // Chart 1: Duration bars (seconds)
    const maxDur = Math.max(rule.durSec * 1.35, ...data.map((d) => d.durSec), 90);
    const barGap = 3;
    const barW = Math.max(4, plotW / data.length - barGap);
    const durTargetY = padT + plotH * (1 - rule.durSec / maxDur);

    const durBars = data
      .map((d, i) => {
        const bh = Math.max(2, (d.durSec / maxDur) * plotH);
        const x = padL + i * (plotW / data.length) + barGap / 2;
        const y = padT + plotH - bh;
        const fill = d.durSec >= rule.durSec ? "#1E744F" : "#C9A27E";
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${fill}" />`;
      })
      .join("");

    const firstLabel = formatTime(data[0].startMs);
    const midLabel = formatTime(data[Math.floor(data.length / 2)].startMs);
    const lastLabel = formatTime(data[data.length - 1].startMs);

    const durSvg = `<div class="chart-box">
      <div class="chart-box-title">${escapeHtml(t("chartDurTitle"))} · ${escapeHtml(t("chartTargetLine"))}: ≥${rule.durSec}s</div>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(t("chartDurTitle"))}">
        <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#CFD6DC" stroke-width="1"/>
        <line x1="${padL}" y1="${durTargetY.toFixed(1)}" x2="${W - padR}" y2="${durTargetY.toFixed(1)}" stroke="#1E744F" stroke-width="1.3" stroke-dasharray="4 3"/>
        <text x="${padL - 5}" y="${(durTargetY + 3).toFixed(1)}" text-anchor="end" font-size="9" font-weight="700" fill="#1E744F">${rule.durSec}s</text>
        <text x="${padL - 5}" y="${padT + 6}" text-anchor="end" font-size="8.5" fill="#5E6A75">${Math.round(maxDur)}s</text>
        <text x="${padL - 5}" y="${padT + plotH + 3}" text-anchor="end" font-size="8.5" fill="#5E6A75">0</text>
        ${durBars}
        <text x="${padL}" y="${H - 6}" text-anchor="start" font-size="9" fill="#5E6A75">${firstLabel}</text>
        <text x="${padL + plotW / 2}" y="${H - 6}" text-anchor="middle" font-size="9" fill="#5E6A75">${midLabel}</text>
        <text x="${W - padR}" y="${H - 6}" text-anchor="end" font-size="9" fill="#5E6A75">${lastLabel}</text>
      </svg>
    </div>`;

    // Chart 2: Frequency line/dots (start-to-start minutes)
    const freqPoints = data
      .map((d, i) => (d.freqMin !== null ? { i, f: d.freqMin, ms: d.startMs } : null))
      .filter(Boolean);

    let freqSvg = "";
    if (freqPoints.length >= 1) {
      const maxFreq = Math.min(30, Math.max(rule.freqMin * 2, ...freqPoints.map((p) => p.f), 10));
      const freqTargetY = padT + plotH * (1 - rule.freqMin / maxFreq);
      const pts = freqPoints.map((p) => {
        const clampedF = Math.min(maxFreq, p.f);
        const x = padL + (p.i + 0.5) * (plotW / data.length);
        const y = padT + plotH * (1 - clampedF / maxFreq);
        return { x, y, f: p.f };
      });

      const poly = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
      const dots = pts
        .map((p) => {
          const fill = p.f <= rule.freqMin ? "#1E744F" : "#C85A3A";
          return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.4" fill="${fill}" stroke="#FFFFFF" stroke-width="1"/>`;
        })
        .join("");

      freqSvg = `<div class="chart-box">
        <div class="chart-box-title">${escapeHtml(t("chartFreqTitle"))} · ${escapeHtml(t("chartTargetLine"))}: ≤${rule.freqMin}m</div>
        <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(t("chartFreqTitle"))}">
          <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#CFD6DC" stroke-width="1"/>
          <line x1="${padL}" y1="${freqTargetY.toFixed(1)}" x2="${W - padR}" y2="${freqTargetY.toFixed(1)}" stroke="#1E744F" stroke-width="1.3" stroke-dasharray="4 3"/>
          <text x="${padL - 5}" y="${(freqTargetY + 3).toFixed(1)}" text-anchor="end" font-size="9" font-weight="700" fill="#1E744F">${rule.freqMin}m</text>
          <text x="${padL - 5}" y="${padT + 6}" text-anchor="end" font-size="8.5" fill="#5E6A75">${Math.round(maxFreq)}m</text>
          <text x="${padL - 5}" y="${padT + plotH + 3}" text-anchor="end" font-size="8.5" fill="#5E6A75">0</text>
          ${pts.length > 1 ? `<polyline points="${poly}" fill="none" stroke="#4D5966" stroke-width="1.6" stroke-linejoin="round"/>` : ""}
          ${dots}
          <text x="${padL}" y="${H - 6}" text-anchor="start" font-size="9" fill="#5E6A75">${firstLabel}</text>
          <text x="${padL + plotW / 2}" y="${H - 6}" text-anchor="middle" font-size="9" fill="#5E6A75">${midLabel}</text>
          <text x="${W - padR}" y="${H - 6}" text-anchor="end" font-size="9" fill="#5E6A75">${lastLabel}</text>
        </svg>
      </div>`;
    }

    wrap.innerHTML = durSvg + freqSvg;
  }

  function renderSettingsTab() {
    $("rulePresetSelect").value = state.preset;
    $("customFreqInput").value = state.rule.freqMin;
    $("customDurInput").value = state.rule.durSec;
    $("customWinInput").value = state.rule.windowMin;
    $("soundAlertToggle").checked = state.soundAlert;
    $("wakeLockToggle").checked = state.wakeLock;
    $("langSelect").value = state.lang;
    $("themeSelect").value = state.theme;
    $("ptName").value = state.patient.name || "";
    $("ptEDD").value = state.patient.edd || "";
    $("ptParity").value = state.patient.parity || "";
    $("ptProvider").value = state.patient.provider || "";
    $("ptAllergies").value = state.patient.allergies || "";
  }

  // ---------- Plain-Text Summary & Exports ----------
  function buildTextSummary() {
    const evalRes = evaluateLabour();
    const ws = evalRes.winStats;
    const r = state.rule;
    const lines = [];
    lines.push(`${t("docHeaderTitle")} (${ruleLabel()})`);
    if (state.isDemo) lines.push(`[${t("docDemoWatermark")}]`);
    lines.push(`${t("docGenerated")}: ${formatDateTime(Date.now())}`);
    if (state.patient.name) lines.push(`${t("docPatientName")}: ${state.patient.name}`);
    if (state.patient.edd) lines.push(`${t("docEDD")}: ${state.patient.edd}`);
    if (state.patient.parity) lines.push(`${t("docParity")}: ${state.patient.parity}`);
    lines.push("");

    if (evalRes.status === "urgent") {
      lines.push(`⚠️ ${t("verdictUrgent")}`);
    } else if (evalRes.status === "go") {
      lines.push(`✅ ${t("verdictMet", { rule: ruleLabel() })}`);
      if (state.firstRuleMetAt) lines.push(t("ruleMetAt", { time: formatTime(state.firstRuleMetAt) }));
    } else {
      lines.push(`${t("verdictNotMet", { rule: ruleLabel() })}`);
    }

    lines.push("");
    lines.push(`${t("sectionWindowSummary", { win: r.windowMin })}:`);
    lines.push(`• ${t("statContractions")}: ${ws.count}`);
    lines.push(`• ${t("statAvgFreq")}: ${ws.avgFreqMin !== null ? formatMinSec(ws.avgFreqMin) : "—"}`);
    lines.push(`• ${t("statAvgDur")}: ${ws.avgDurSec !== null ? formatDur(ws.avgDurSec) : "—"}`);
    lines.push(`• ${t("statSustained")}: ${Math.round(ws.spanMin)} min`);

    const evs = getSortedEvents();
    if (evs.length > 0) {
      lines.push("");
      lines.push(`${t("sectionKeyEvents")}:`);
      evs.forEach((e) => {
        lines.push(`• ${formatTime(e.timeMs)} — ${evLabel(e.type)}${e.note ? ` (${e.note})` : ""}`);
      });
    }

    const recent = evalRes.enriched.slice(-10);
    if (recent.length > 0) {
      lines.push("");
      lines.push(`${t("sectionLog")} (last ${recent.length}):`);
      recent.forEach((c) => {
        const freq = c.freqMin !== null ? formatMinSec(c.freqMin) : "—";
        const intStr = c.intensity ? `, ${intensityLabel(c.intensity)}` : "";
        lines.push(`#${c.index} ${formatTime(c.startMs, true)} | ${formatDur(c.durSec)} | freq ${freq}${intStr}`);
      });
    }
    return lines.join("\n");
  }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCSV() {
    const evalRes = evaluateLabour();
    const header = ["#", "Type", "Start ISO", "End ISO", "Duration (s)", "Frequency start-start (min)", "Rest end-start (s)", "Intensity", "Source", "Edited", "Notes"];
    const rows = [];
    evalRes.enriched.forEach((c) => rows.push({ timeMs: c.startMs, kind: "c", c }));
    getSortedEvents().forEach((e) => rows.push({ timeMs: e.timeMs, kind: "e", e }));
    rows.sort((a, b) => a.timeMs - b.timeMs);

    const csvCell = (v) => `"${String(v ?? "").replaceAll('"', '""')}"`;
    const lines = [header.map(csvCell).join(",")];
    rows.forEach((r) => {
      if (r.kind === "c") {
        const c = r.c;
        lines.push([
          c.index,
          "contraction",
          new Date(c.startMs).toISOString(),
          new Date(c.endMs).toISOString(),
          Math.round(c.durSec),
          c.freqMin !== null ? c.freqMin.toFixed(2) : "",
          c.restSec !== null ? Math.round(c.restSec) : "",
          c.intensity || "",
          c.source || "live",
          c.edited ? "yes" : "no",
          c.note || ""
        ].map(csvCell).join(","));
      } else {
        const e = r.e;
        lines.push([
          "",
          `event:${e.type}`,
          new Date(e.timeMs).toISOString(),
          "",
          "",
          "",
          "",
          URGENT_EVENTS.has(e.type) ? "URGENT" : "",
          "live",
          "no",
          e.note || ""
        ].map(csvCell).join(","));
      }
    });
    const stamp = toDateInputVal(Date.now());
    downloadFile(`labourwave-log-${stamp}.csv`, lines.join("\n"), "text/csv;charset=utf-8");
  }

  function exportJSON() {
    const stamp = toDateInputVal(Date.now());
    downloadFile(`labourwave-backup-${stamp}.json`, JSON.stringify(state, null, 2), "application/json");
  }

  // ---------- Main Timer Action ----------
  function handleMainTimerTap() {
    unlockAudio();
    const now = Date.now();
    if (state.activeStartMs === null) {
      state.activeStartMs = now;
      $("quickIntensityBar").classList.add("hidden");
      saveState();
      syncWakeLock();
      renderAll();
    } else {
      const startMs = state.activeStartMs;
      const endMs = Math.max(startMs + 1000, now);
      const durSec = Math.round((endMs - startMs) / 1000);
      const entry = {
        id: uid(),
        startMs,
        endMs,
        intensity: 0,
        note: "",
        source: "live",
        edited: false
      };
      state.activeStartMs = null;
      state.contractions.push(entry);
      lastSavedContractionId = entry.id;
      recomputeFirstRuleMet(true);
      saveState();
      syncWakeLock();
      renderAll();

      // Show non-blocking quick intensity prompt
      const bar = $("quickIntensityBar");
      $("qiTitle").textContent = t("quickIntensityTitle", { dur: formatDur(durSec) });
      bar.querySelectorAll(".qi-chip").forEach((ch) => ch.classList.remove("selected"));
      bar.classList.remove("hidden");
      clearTimeout(quickBarTimer);
      quickBarTimer = setTimeout(() => bar.classList.add("hidden"), 20000);
    }
  }

  // ---------- Modals ----------
  function openContractionModal(editId = null) {
    const modal = $("contractionModal");
    const isEdit = Boolean(editId);
    $("cModalTitle").textContent = isEdit ? t("editTitle") : t("addManualTitle");
    $("cmDeleteBtn").classList.toggle("hidden", !isEdit);

    if (isEdit) {
      const c = state.contractions.find((x) => x.id === editId);
      if (!c) return;
      $("cmId").value = c.id;
      $("cmDate").value = toDateInputVal(c.startMs);
      $("cmTime").value = toTimeInputVal(c.startMs);
      $("cmDuration").value = Math.round((c.endMs - c.startMs) / 1000);
      $("cmIntensity").value = String(c.intensity || 0);
      $("cmNote").value = c.note || "";
    } else {
      const now = Date.now() - 60000;
      $("cmId").value = "";
      $("cmDate").value = toDateInputVal(now);
      $("cmTime").value = toTimeInputVal(now);
      $("cmDuration").value = "60";
      $("cmIntensity").value = "2";
      $("cmNote").value = "";
    }
    modal.classList.remove("hidden");
  }

  function openEventModal(presetType = "water_clear") {
    const modal = $("eventModal");
    const now = Date.now();
    $("emType").value = presetType;
    $("emDate").value = toDateInputVal(now);
    $("emTime").value = toTimeInputVal(now);
    $("emNote").value = "";
    $("emUrgentNotice").classList.toggle("hidden", !URGENT_EVENTS.has(presetType));
    modal.classList.remove("hidden");
  }

  // ---------- Demo Data Loader (realistic 5-1-1 progression) ----------
  function loadDemoData() {
    const now = Date.now();
    const contractions = [];
    const events = [];

    // Build realistic labour moving from ~8m apart/40s to solid 4.4-4.8m apart/62-74s over 95 min
    const schedule = [
      // [minutesAgoStart, durationSec, intensity]
      [96, 42, 1],
      [88, 45, 1],
      [80.5, 48, 2],
      [73.5, 53, 2],
      [67.5, 58, 2],
      [62.0, 62, 2],
      [57.2, 64, 2],
      [52.6, 61, 2],
      [47.8, 66, 3],
      [43.2, 68, 3],
      [38.5, 65, 2],
      [34.0, 70, 3],
      [29.3, 63, 3],
      [24.6, 72, 3],
      [20.1, 66, 3],
      [15.4, 69, 3],
      [10.9, 64, 3],
      [6.2, 71, 3],
      [1.8, 67, 3]
    ];

    schedule.forEach(([minAgo, durSec, intensity], idx) => {
      const startMs = now - minAgo * 60 * 1000;
      contractions.push({
        id: "demo_c_" + idx,
        startMs,
        endMs: startMs + durSec * 1000,
        intensity,
        note: idx === 10 ? (state.lang === "es" ? "Respiración en ducha" : "Warm shower breathing") : "",
        source: "live",
        edited: false
      });
    });

    events.push({
      id: "demo_e_1",
      timeMs: now - 54 * 60 * 1000,
      type: "water_clear",
      note: state.lang === "es" ? "Líquido claro sin olor" : "Clear fluid, no odor",
      urgent: false
    });

    state.activeStartMs = null;
    state.contractions = contractions;
    state.events = events;
    state.preset = "5-1-1";
    state.rule = { ...RULE_PRESETS["5-1-1"] };
    state.isDemo = true;
    state.bannerDismissedAt = null;
    recomputeFirstRuleMet(false);
    saveState();
    switchTab("timer");
    renderAll();
    toast(state.lang === "es" ? "Ejemplo 5-1-1 cargado" : "5-1-1 sample loaded");
  }

  // ---------- Tab Switching ----------
  function switchTab(tab) {
    currentTab = tab;
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tab}`);
    });
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tab);
    });
    window.scrollTo({ top: 0, behavior: "instant" });
    if (tab === "report") {
      renderReportTab(evaluateLabour());
    }
    syncWakeLock();
  }

  // ---------- Event Bindings ----------
  function bindEvents() {
    // Bottom nav
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    // Language toggle (header)
    $("langToggle").addEventListener("click", () => {
      state.lang = state.lang === "en" ? "es" : "en";
      saveState();
      renderAll();
    });

    // Main timer button
    $("mainTimerBtn").addEventListener("click", handleMainTimerTap);

    // Quick intensity chips
    document.querySelectorAll(".qi-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        if (!lastSavedContractionId) return;
        const c = state.contractions.find((x) => x.id === lastSavedContractionId);
        if (!c) return;
        c.intensity = Number(chip.dataset.intensity);
        saveState();
        chip.parentElement.querySelectorAll(".qi-chip").forEach((ch) => ch.classList.remove("selected"));
        chip.classList.add("selected");
        renderAll();
        clearTimeout(quickBarTimer);
        quickBarTimer = setTimeout(() => $("quickIntensityBar").classList.add("hidden"), 700);
        toast(t("saved"));
      });
    });

    $("qiUndoBtn").addEventListener("click", () => {
      if (!lastSavedContractionId) return;
      state.contractions = state.contractions.filter((x) => x.id !== lastSavedContractionId);
      lastSavedContractionId = null;
      $("quickIntensityBar").classList.add("hidden");
      recomputeFirstRuleMet(false);
      saveState();
      renderAll();
    });

    // Status banner actions
    $("statusProofBtn").addEventListener("click", () => switchTab("report"));
    $("statusDismissBtn").addEventListener("click", () => {
      state.bannerDismissedAt = Date.now();
      saveState();
      $("statusDismissBtn").classList.add("hidden");
    });

    // Quick event chips
    document.querySelectorAll(".event-chip").forEach((chip) => {
      chip.addEventListener("click", () => openEventModal(chip.dataset.event));
    });

    // See all history link
    $("seeAllHistoryBtn").addEventListener("click", () => switchTab("history"));

    // History filters
    document.querySelectorAll(".filter-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        historyFilter = pill.dataset.filter;
        document.querySelectorAll(".filter-pill").forEach((p) => p.classList.toggle("active", p === pill));
        renderHistoryTab(evaluateLabour());
      });
    });

    $("addManualBtn").addEventListener("click", () => openContractionModal(null));

    // Contraction modal
    $("cmCancelBtn").addEventListener("click", () => $("contractionModal").classList.add("hidden"));
    $("contractionModal").addEventListener("click", (e) => {
      if (e.target === $("contractionModal")) $("contractionModal").classList.add("hidden");
    });
    $("contractionForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const id = $("cmId").value;
      const startMs = parseDateTimeInput($("cmDate").value, $("cmTime").value);
      const durSec = Math.max(5, Math.min(600, Number($("cmDuration").value) || 60));
      const endMs = startMs + durSec * 1000;
      const intensity = Number($("cmIntensity").value) || 0;
      const note = $("cmNote").value.trim();

      if (id) {
        const c = state.contractions.find((x) => x.id === id);
        if (c) {
          c.startMs = startMs;
          c.endMs = endMs;
          c.intensity = intensity;
          c.note = note;
          c.edited = true;
        }
      } else {
        state.contractions.push({
          id: uid(),
          startMs,
          endMs,
          intensity,
          note,
          source: "manual",
          edited: false
        });
      }
      $("contractionModal").classList.add("hidden");
      recomputeFirstRuleMet(true);
      saveState();
      renderAll();
    });

    $("cmDeleteBtn").addEventListener("click", () => {
      const id = $("cmId").value;
      if (!id) return;
      if (confirm(t("confirmDeleteEntry"))) {
        state.contractions = state.contractions.filter((x) => x.id !== id);
        $("contractionModal").classList.add("hidden");
        recomputeFirstRuleMet(false);
        saveState();
        renderAll();
      }
    });

    // Event modal
    $("emType").addEventListener("change", () => {
      $("emUrgentNotice").classList.toggle("hidden", !URGENT_EVENTS.has($("emType").value));
    });
    $("emCancelBtn").addEventListener("click", () => $("eventModal").classList.add("hidden"));
    $("eventModal").addEventListener("click", (e) => {
      if (e.target === $("eventModal")) $("eventModal").classList.add("hidden");
    });
    $("eventForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const type = $("emType").value;
      const timeMs = parseDateTimeInput($("emDate").value, $("emTime").value);
      const note = $("emNote").value.trim();
      const urgent = URGENT_EVENTS.has(type);
      state.events.push({ id: uid(), timeMs, type, note, urgent });
      $("eventModal").classList.add("hidden");
      if (urgent) playAlertChime();
      saveState();
      renderAll();
      toast(t("eventLoggedToast"));
    });

    // Report actions
    $("enterStaffModeBtn").addEventListener("click", () => {
      document.body.classList.add("staff-mode");
      $("staffModeBar").classList.remove("hidden");
      window.scrollTo({ top: 0, behavior: "instant" });
      syncWakeLock();
    });
    $("exitStaffModeBtn").addEventListener("click", () => {
      document.body.classList.remove("staff-mode");
      $("staffModeBar").classList.add("hidden");
      syncWakeLock();
    });
    $("printReportBtn").addEventListener("click", () => window.print());
    $("csvReportBtn").addEventListener("click", exportCSV);
    $("copyReportBtn").addEventListener("click", async () => {
      const text = buildTextSummary();
      try {
        await navigator.clipboard.writeText(text);
        toast(t("copiedToast"));
      } catch {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
        toast(t("copiedToast"));
      }
    });
    $("shareReportBtn").addEventListener("click", async () => {
      const text = buildTextSummary();
      if (navigator.share) {
        try {
          await navigator.share({ title: t("shareSubject"), text });
          return;
        } catch (err) {
          if (err && err.name === "AbortError") return;
        }
      }
      try {
        await navigator.clipboard.writeText(text);
        toast(t("copiedToast"));
      } catch {}
    });

    // Settings controls
    $("rulePresetSelect").addEventListener("change", (e) => {
      const val = e.target.value;
      state.preset = val;
      if (RULE_PRESETS[val]) {
        state.rule = { ...RULE_PRESETS[val] };
      }
      recomputeFirstRuleMet(false);
      saveState();
      renderAll();
    });

    const onCustomRuleInput = () => {
      state.preset = "custom";
      state.rule = {
        freqMin: Math.max(1, Number($("customFreqInput").value) || 5),
        durSec: Math.max(15, Number($("customDurInput").value) || 60),
        windowMin: Math.max(15, Number($("customWinInput").value) || 60)
      };
      $("rulePresetSelect").value = "custom";
      recomputeFirstRuleMet(false);
      saveState();
      renderAll();
    };
    $("customFreqInput").addEventListener("change", onCustomRuleInput);
    $("customDurInput").addEventListener("change", onCustomRuleInput);
    $("customWinInput").addEventListener("change", onCustomRuleInput);

    $("soundAlertToggle").addEventListener("change", (e) => {
      state.soundAlert = e.target.checked;
      saveState();
    });
    $("wakeLockToggle").addEventListener("change", (e) => {
      state.wakeLock = e.target.checked;
      saveState();
      syncWakeLock();
    });
    $("langSelect").addEventListener("change", (e) => {
      state.lang = e.target.value;
      saveState();
      renderAll();
    });
    $("themeSelect").addEventListener("change", (e) => {
      state.theme = e.target.value;
      saveState();
      applyTheme();
    });

    // Patient fields
    const ptMap = {
      ptName: "name",
      ptEDD: "edd",
      ptParity: "parity",
      ptProvider: "provider",
      ptAllergies: "allergies"
    };
    Object.entries(ptMap).forEach(([elId, key]) => {
      $(elId).addEventListener("input", (e) => {
        state.patient[key] = e.target.value;
        saveState();
      });
    });

    // Data controls
    $("loadDemoBtn").addEventListener("click", () => {
      if (state.contractions.length > 0 && !state.isDemo) {
        if (!confirm(t("confirmLoadDemo"))) return;
      }
      loadDemoData();
    });
    $("demoExitBtn").addEventListener("click", clearAllData);
    $("clearAllBtn").addEventListener("click", clearAllData);
    $("exportJsonBtn").addEventListener("click", exportJSON);
    $("importJsonBtn").addEventListener("click", () => $("importFileInput").click());
    $("importFileInput").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          if (!parsed || !Array.isArray(parsed.contractions)) throw new Error("Invalid");
          state = { ...defaultState(), ...parsed };
          recomputeFirstRuleMet(false);
          saveState();
          applyTheme();
          renderAll();
          toast(t("importSuccess"));
        } catch {
          toast(t("importError"));
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    });

    // Lifecycle & connectivity
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        updateLiveClock();
        renderAll();
        syncWakeLock();
      }
    });
    window.addEventListener("pageshow", () => {
      updateLiveClock();
      renderAll();
    });
    window.addEventListener("online", applyStaticI18n);
    window.addEventListener("offline", applyStaticI18n);
    if (window.matchMedia) {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
    }
  }

  function clearAllData() {
    if (!confirm(t("confirmClearAll"))) return;
    state.activeStartMs = null;
    state.contractions = [];
    state.events = [];
    state.firstRuleMetAt = null;
    state.bannerDismissedAt = null;
    state.isDemo = false;
    lastSavedContractionId = null;
    $("quickIntensityBar").classList.add("hidden");
    saveState();
    syncWakeLock();
    renderAll();
  }

  // ---------- Service Worker Registration ----------
  function registerSW() {
    if ("serviceWorker" in navigator) {
      window.addEventListener("load", () => {
        navigator.serviceWorker.register("./sw.js").catch(() => {});
      });
    }
  }

  // ---------- Init ----------
  applyTheme();
  bindEvents();
  renderAll();
  syncWakeLock();
  registerSW();

  // Smooth live clock tick (reads Date.now(), immune to screen sleep)
  tickInterval = setInterval(updateLiveClock, 250);
  // Keep window metrics fresh even if user sits idle watching elapsed time
  setInterval(() => {
    if (currentTab === "timer") {
      renderTimerTab(evaluateLabour());
    }
  }, 15000);
})();

