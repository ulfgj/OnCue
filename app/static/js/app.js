// OnCue — Stay in flow. Step in on cue. (Ephemeral Daily Slate)
let alarms = [];
let audioCtx = null;
let audioOutput = null;
let chimeInterval = null;
let activeTriggerAlarm = null;
let selectedLeadMinutes = null;
let currentView = localStorage.getItem("oncue_view") || "grid";
let defaultSnoozeMinutes = parseInt(localStorage.getItem("oncue_default_snooze"), 10) || 5;
let defaultSound = localStorage.getItem("oncue_default_sound") || localStorage.getItem("oncue_alarm_sound") || "chime";
if (defaultSound === "heffalumps") defaultSound = "chime";
let isPreviewPlaying = false;
let previewTimeout = null;
let triggerSnoozeMinutes = defaultSnoozeMinutes;
let lastKnownDay = new Date().getDate();
const MAX_ALARM_CATCHUP_MS = 15 * 60 * 1000;
const appStartTimeMs = Date.now();
const triggeredAlarmKeys = new Set();
let tickerWorker = null;
let lastTickRunAtMs = 0;
let isChimeRinging = false;
let activeChimeSound = "chime";
let lastChimePlayedAtMs = 0;

document.addEventListener("DOMContentLoaded", () => {
  initClock();
  initViewSwitcher();
  updateDefaultSnoozeDisplay();
  initSoundSettings();
  initAudioUnlockListeners();
  fetchAlarms();
  startBackgroundTicker();

  document.getElementById("openAddModalBtn").addEventListener("click", () => {
    openAlarmModal();
  });

  const alarmTimeInput = document.getElementById("alarmTime");
  if (alarmTimeInput) {
    alarmTimeInput.addEventListener("input", () => updateLeadPreview());
  }
});

// View Switcher (Grid vs. Table)
function initViewSwitcher() {
  switchView(currentView, false);
}

function switchView(view, save = true) {
  currentView = view;
  if (save) {
    localStorage.setItem("oncue_view", view);
  }

  const gridBtn = document.getElementById("viewGridBtn");
  const tableBtn = document.getElementById("viewTableBtn");
  const gridContainer = document.getElementById("alarmsList");
  const tableContainer = document.getElementById("alarmsTableContainer");

  if (view === "table") {
    if (gridBtn) gridBtn.classList.remove("active");
    if (tableBtn) tableBtn.classList.add("active");
    if (gridContainer) gridContainer.style.display = "none";
    if (tableContainer) tableContainer.style.display = "block";
  } else {
    if (tableBtn) tableBtn.classList.remove("active");
    if (gridBtn) gridBtn.classList.add("active");
    if (tableContainer) tableContainer.style.display = "none";
    if (gridContainer) gridContainer.style.display = "grid";
  }

  renderAlarms();
}

// Digital Clock in Header & Midnight Date Flip Detection
function initClock() {
  updateClock();
  setInterval(updateClock, 1000);
}

function updateClock() {
  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const dateStr = now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

  const digitalTimeEl = document.getElementById("digitalTime");
  const digitalDateEl = document.getElementById("digitalDate");
  if (digitalTimeEl) digitalTimeEl.textContent = timeStr;
  if (digitalDateEl) digitalDateEl.textContent = dateStr;

  // Detect midnight boundary (new calendar day)
  if (now.getDate() !== lastKnownDay) {
    lastKnownDay = now.getDate();
    triggeredAlarmKeys.clear();
    // Fresh slate for the new day
    renderAlarms();
  }
}

// Reliable Alarm Trigger Tracking & Unthrottled Background Ticker
function getTodayDateKey(dateObj = new Date()) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getAlarmTargetMsToday(alarm, refDate = new Date()) {
  const ringTime = alarm.alert_time || alarm.time;
  const [aHours, aMins] = ringTime.split(":").map(Number);
  const target = new Date(refDate);
  target.setHours(aHours, aMins, 0, 0);
  return target.getTime();
}

function getAlarmTriggerKey(alarm, refDate = new Date()) {
  const ringTime = alarm.alert_time || alarm.time;
  return `${getTodayDateKey(refDate)}|${alarm.id}|${ringTime}`;
}

function clearAlarmTriggerKeys(alarmId) {
  const needle = `|${alarmId}|`;
  for (const key of Array.from(triggeredAlarmKeys)) {
    if (key.includes(needle)) {
      triggeredAlarmKeys.delete(key);
    }
  }
}

function syncAlarmTriggerEligibility(alarm, cutoffMs = Date.now()) {
  clearAlarmTriggerKeys(alarm.id);
  const now = new Date();
  if (getAlarmTargetMsToday(alarm, now) < cutoffMs) {
    triggeredAlarmKeys.add(getAlarmTriggerKey(alarm, now));
  }
}

function startBackgroundTicker() {
  if (typeof Worker !== "undefined" && typeof Blob !== "undefined" && typeof URL !== "undefined") {
    try {
      const blob = new Blob(["setInterval(function(){postMessage('tick');}, 1000);"], {
        type: "application/javascript",
      });
      const workerUrl = URL.createObjectURL(blob);
      tickerWorker = new Worker(workerUrl);
      tickerWorker.onmessage = () => {
        updateClock();
        tick();
      };
    } catch (e) {
      console.warn("Web Worker ticker unavailable, falling back to main-thread timer:", e);
    }
  }

  // Fallback main-thread timer (runs tick if worker is unavailable or delayed)
  setInterval(() => {
    if (!tickerWorker || Date.now() - lastTickRunAtMs > 1500) {
      tick();
    }
  }, 1000);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      unlockAudioContext();
      updateClock();
      tick();
    }
  });

  window.addEventListener("focus", () => {
    updateClock();
    tick();
  });
}

function initAudioUnlockListeners() {
  const unlock = () => unlockAudioContext();
  document.addEventListener("pointerdown", unlock, { passive: true });
  document.addEventListener("keydown", unlock, { passive: true });
}

function unlockAudioContext() {
  try {
    const ctx = getAudioContext();
    if (ctx.state === "suspended" || ctx.state === "interrupted") {
      ctx.resume().catch(() => {});
    }
  } catch (e) {
    // Ignore before user gesture support
  }
}

// Lead Time & Event Helpers
function computeAlertTime(eventTimeStr, leadMinutes) {
  if (!eventTimeStr || typeof eventTimeStr !== "string" || !eventTimeStr.includes(":")) {
    return null;
  }
  const [hStr, mStr] = eventTimeStr.split(":");
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  const lead = Number(leadMinutes);
  if (!Number.isInteger(lead) || lead < 0) {
    return null;
  }
  const totalMins = h * 60 + m - lead;
  if (totalMins < 0) {
    return null;
  }
  const alertH = String(Math.floor(totalMins / 60)).padStart(2, "0");
  const alertM = String(totalMins % 60).padStart(2, "0");
  return `${alertH}:${alertM}`;
}

function normalizeAlarm(alarm) {
  const leadMinutes = Number.isFinite(Number(alarm.lead_minutes))
    ? Math.max(0, Math.trunc(Number(alarm.lead_minutes)))
    : 0;
  const alertTime =
    alarm.alert_time && String(alarm.alert_time).trim()
      ? String(alarm.alert_time).trim()
      : computeAlertTime(alarm.time, leadMinutes) || alarm.time;
  const sound = alarm.sound === "pulse" ? "pulse" : "chime";
  return {
    ...alarm,
    lead_minutes: leadMinutes,
    alert_time: alertTime,
    sound: sound,
  };
}

function getSoundIcon(sound) {
  if (sound === "pulse") return "📡";
  return "🔔";
}

function getSoundTitle(sound) {
  if (sound === "pulse") return "Pulsating Beacon";
  return "Theater Chime";
}

function getRingMetaLabel(alarm) {
  const alertTime = alarm.alert_time || alarm.time;
  if (alertTime === alarm.time) {
    return "";
  }
  const leadMinutes = Number(alarm.lead_minutes) || 0;
  if (leadMinutes > 0 && computeAlertTime(alarm.time, leadMinutes) === alertTime) {
    return `Rings ${alertTime} (−${leadMinutes}m)`;
  }
  return `Rings ${alertTime} · Snoozed`;
}

function getEventBufferText(eventTimeStr) {
  if (!eventTimeStr || !eventTimeStr.includes(":")) return "";
  const [h, m] = eventTimeStr.split(":").map(Number);
  const now = new Date();
  const eventDate = new Date();
  eventDate.setHours(h, m, 0, 0);
  const diffMins = Math.round((eventDate - now) / 60000);
  if (diffMins > 0) {
    return `🎯 Event at ${eventTimeStr} · in ${diffMins} min`;
  }
  if (diffMins === 0) {
    return `🎯 Event starts now (${eventTimeStr})`;
  }
  return `🎯 Event was at ${eventTimeStr} (${Math.abs(diffMins)} min ago)`;
}

// Fetch Cues from Backend
async function fetchAlarms() {
  try {
    const res = await fetch("/api/alarms");
    if (!res.ok) throw new Error("Failed to load cues");
    const data = await res.json();
    alarms = (data.alarms || []).map(normalizeAlarm);
    alarms.forEach((a) => syncAlarmTriggerEligibility(a, appStartTimeMs));
    renderAlarms();
  } catch (err) {
    console.error("Error fetching cues:", err);
  }
}

// Calculate Today-Bound Time Diff (Strictly for Today)
function getTodayCueStatus(timeStr) {
  const [hours, minutes] = timeStr.split(":").map(Number);
  const now = new Date();
  const target = new Date();
  target.setHours(hours, minutes, 0, 0);

  const diffMs = target - now;

  if (diffMs <= 0) {
    return { isPassed: true, diffMs, target };
  }
  return { isPassed: false, diffMs, target };
}

// Format Milliseconds into "00h 00m 00s"
function formatCountdown(diffMs) {
  if (diffMs <= 0) return "Passed";

  const totalSecs = Math.floor(diffMs / 1000);
  const hrs = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;

  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(hrs)}h ${pad(mins)}m ${pad(secs)}s`;
}

// Tick function running every second (immune to skipped :00 seconds & background timer drift)
function tick() {
  const now = new Date();
  const nowMs = now.getTime();
  lastTickRunAtMs = nowMs;

  // Check if any cue has reached or crossed its target time today
  alarms.forEach((alarm) => {
    const triggerKey = getAlarmTriggerKey(alarm, now);
    if (triggeredAlarmKeys.has(triggerKey)) return;

    const targetMs = getAlarmTargetMsToday(alarm, now);
    if (nowMs < targetMs) return;

    const elapsedMs = nowMs - targetMs;
    if (!alarm.is_enabled) {
      if (elapsedMs >= 60 * 1000) {
        triggeredAlarmKeys.add(triggerKey);
      }
      return;
    }

    triggeredAlarmKeys.add(triggerKey);
    if (elapsedMs <= MAX_ALARM_CATCHUP_MS) {
      triggerAlarm(alarm);
    }
  });

  // Backup heartbeat so active ringing chime never stalls if main-thread setInterval is throttled
  if (isChimeRinging) {
    const loopMs = activeChimeSound === "pulse" ? 1300 : 1400;
    if (nowMs - lastChimePlayedAtMs >= loopMs + 250) {
      playSingleSound(activeChimeSound);
    }
  }

  // Re-render countdowns and maintain closest-first sorted order
  renderAlarms();
}

// Render and Dynamic Ephemeral Sort:
// 1. Upcoming active cues (closest first)
// 2. Inactive cues
// 3. Passed cues from earlier today
function renderAlarms() {
  const grid = document.getElementById("alarmsList");
  const tableContainer = document.getElementById("alarmsTableContainer");
  const tableBody = document.getElementById("alarmsTableBody");
  const emptyState = document.getElementById("emptyState");
  const activeCountBadge = document.getElementById("activeCountBadge");
  const dangerZone = document.getElementById("dangerZone");

  if (!grid || !tableBody) return;

  const activeCues = alarms.filter(a => a.is_enabled);
  if (activeCountBadge) {
    activeCountBadge.textContent = `${activeCues.length} active today`;
  }

  if (dangerZone) {
    dangerZone.style.display = alarms.length > 0 ? "block" : "none";
  }

  if (alarms.length === 0) {
    grid.innerHTML = "";
    tableBody.innerHTML = "";
    if (emptyState) emptyState.style.display = "block";
    if (tableContainer) tableContainer.style.display = "none";
    if (grid) grid.style.display = "none";
    return;
  } else {
    if (emptyState) emptyState.style.display = "none";
    if (currentView === "table") {
      if (tableContainer) tableContainer.style.display = "block";
      if (grid) grid.style.display = "none";
    } else {
      if (grid) grid.style.display = "grid";
      if (tableContainer) tableContainer.style.display = "none";
    }
  }

  // Calculate status for each cue strictly today
  const enriched = alarms.map((alarm) => {
    const ringTime = alarm.alert_time || alarm.time;
    const { isPassed, diffMs } = getTodayCueStatus(ringTime);

    if (isPassed) {
      return {
        ...alarm,
        ringTime,
        isPassed: true,
        diffMs,
        sortGroup: 2,
        statusText: "Passed today",
      };
    }

    if (!alarm.is_enabled) {
      return {
        ...alarm,
        ringTime,
        isPassed: false,
        diffMs,
        sortGroup: 1,
        statusText: "Paused",
      };
    }

    return {
      ...alarm,
      ringTime,
      isPassed: false,
      diffMs,
      sortGroup: 1,
      statusText: formatCountdown(diffMs),
    };
  });

  // Sort groups:
  // Group 1: Today's upcoming cues (both active & paused, ascending by scheduled time / diffMs)
  // Group 2: Passed today (descending, so most recently passed is at top of passed group)
  enriched.sort((a, b) => {
    if (a.sortGroup !== b.sortGroup) {
      return a.sortGroup - b.sortGroup;
    }
    if (a.sortGroup === 1) {
      return a.diffMs - b.diffMs;
    }
    if (a.sortGroup === 2) {
      return b.diffMs - a.diffMs;
    }
    return 0;
  });

  // 1. Render Grid View
  grid.innerHTML = enriched
    .map((alarm) => {
      const isImminent = alarm.sortGroup === 1 && alarm.diffMs < 5 * 60 * 1000; // < 5 mins
      const isPassed = alarm.sortGroup === 2;
      const hasNotes = alarm.notes && alarm.notes.trim().length > 0;
      const ringMetaLabel = getRingMetaLabel(alarm);

      return `
        <div class="alarm-card ${!alarm.is_enabled ? 'disabled' : ''} ${isPassed ? 'passed' : ''}" data-id="${alarm.id}">
          ${isPassed ? '<span class="passed-ribbon">✓ Completed Today</span>' : ''}
          <div class="alarm-header">
            <div class="alarm-time-wrapper">
              <span class="alarm-time">${escapeHtml(alarm.time)}</span>
              ${ringMetaLabel ? `<span class="alarm-ring-badge">🔔 ${escapeHtml(ringMetaLabel)}</span>` : ''}
              <span class="alarm-sound-badge" title="Sound: ${getSoundTitle(alarm.sound)}">${getSoundIcon(alarm.sound)}</span>
              <span class="alarm-title">${escapeHtml(alarm.title || "Cue")}</span>
            </div>
            ${isPassed ? '' : `
            <label class="switch" title="Toggle Cue Active">
              <input type="checkbox" ${alarm.is_enabled ? "checked" : ""} onchange="handleToggleAlarm(${alarm.id})">
              <span class="slider"></span>
            </label>
            `}
          </div>

          <div class="countdown-box">
            <span class="countdown-label">${isPassed ? 'Status' : (alarm.is_enabled ? (ringMetaLabel ? 'Rings in' : 'Time to Cue') : 'Status')}</span>
            <span class="countdown-val ${isImminent ? 'imminent' : ''} ${isPassed ? 'passed-val' : (!alarm.is_enabled ? 'paused-val' : '')}">
              ${alarm.statusText}
            </span>
          </div>

          ${hasNotes ? `<div class="alarm-notes">${escapeHtml(alarm.notes)}</div>` : ''}

          <div class="card-actions">
            <button class="btn btn-secondary btn-sm" onclick="openAlarmModal(${alarm.id})">✏️ Edit</button>
            <button class="btn btn-danger-outline btn-sm" onclick="handleDeleteAlarm(${alarm.id})">🗑️ Delete</button>
          </div>
        </div>
      `;
    })
    .join("");

  // 2. Render Table View
  tableBody.innerHTML = enriched
    .map((alarm) => {
      const isImminent = alarm.sortGroup === 1 && alarm.diffMs < 5 * 60 * 1000;
      const isPassed = alarm.sortGroup === 2;
      const hasNotes = alarm.notes && alarm.notes.trim().length > 0;
      const ringMetaLabel = getRingMetaLabel(alarm);

      let statusBadge = '<span class="badge badge-info">Active</span>';
      if (isPassed) {
        statusBadge = '<span class="badge" style="background:#1e293b; color:#94a3b8;">Passed</span>';
      } else if (!alarm.is_enabled) {
        statusBadge = '<span class="badge" style="background:#334155; color:#94a3b8;">Paused</span>';
      }

      return `
        <tr class="${isPassed ? 'row-passed' : (!alarm.is_enabled ? 'row-disabled' : '')}" data-id="${alarm.id}">
          <td class="td-status">${statusBadge}</td>
          <td class="td-time">
            <div class="table-event-time">${escapeHtml(alarm.time)}</div>
            ${ringMetaLabel ? `<div class="table-ring-meta">🔔 ${escapeHtml(ringMetaLabel)}</div>` : ''}
          </td>
          <td class="td-cue">
            <div class="cue-row-title">
              <span title="Sound: ${getSoundTitle(alarm.sound)}">${getSoundIcon(alarm.sound)}</span>
              ${escapeHtml(alarm.title || "Cue")}
            </div>
            ${hasNotes ? `<div class="cue-row-notes" title="${escapeHtml(alarm.notes)}">${escapeHtml(alarm.notes)}</div>` : ''}
          </td>
          <td class="td-countdown">
            <span class="countdown-val ${isImminent ? 'imminent' : ''} ${isPassed ? 'passed-val' : (!alarm.is_enabled ? 'paused-val' : '')}">
              ${alarm.statusText}
            </span>
          </td>
          <td class="td-toggle">
            ${isPassed ? '<span class="passed-mark" title="Passed for today">✓</span>' : `
            <label class="switch" title="Toggle Cue Active">
              <input type="checkbox" ${alarm.is_enabled ? "checked" : ""} onchange="handleToggleAlarm(${alarm.id})">
              <span class="slider"></span>
            </label>
            `}
          </td>
          <td class="td-actions">
            <div class="card-actions">
              <button class="btn btn-secondary btn-sm" onclick="openAlarmModal(${alarm.id})" title="Edit Cue">✏️</button>
              <button class="btn btn-danger-outline btn-sm" onclick="handleDeleteAlarm(${alarm.id})" title="Delete Cue">🗑️</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");
}

// Modal Handling
function openAlarmModal(alarmId = null) {
  const modal = document.getElementById("alarmModal");
  const modalTitle = document.getElementById("modalTitle");
  const form = document.getElementById("alarmForm");
  const idInput = document.getElementById("alarmId");
  const timeInput = document.getElementById("alarmTime");
  const titleInput = document.getElementById("alarmTitle");
  const notesInput = document.getElementById("alarmNotes");
  const soundInput = document.getElementById("alarmSound");
  const enabledGroup = document.getElementById("enabledFieldGroup");
  const enabledInput = document.getElementById("alarmEnabled");

  form.reset();

  if (alarmId) {
    const found = alarms.find((a) => a.id === alarmId);
    if (!found) return;
    const alarm = normalizeAlarm(found);
    modalTitle.textContent = "Edit Cue";
    idInput.value = alarm.id;
    timeInput.value = alarm.time;
    titleInput.value = alarm.title;
    notesInput.value = alarm.notes;
    if (soundInput) soundInput.value = alarm.sound || "chime";
    enabledInput.checked = alarm.is_enabled;
    enabledGroup.style.display = "block";
    setSelectedLeadMinutes(alarm.lead_minutes);
  } else {
    modalTitle.textContent = "Schedule Today's Cue";
    idInput.value = "";
    // Default to now + 30 minutes today (clamped to 23:59)
    const now = new Date();
    const targetMins = Math.min(now.getHours() * 60 + now.getMinutes() + 30, 23 * 60 + 59);
    const defH = String(Math.floor(targetMins / 60)).padStart(2, "0");
    const defM = String(targetMins % 60).padStart(2, "0");
    timeInput.value = `${defH}:${defM}`;
    if (soundInput) soundInput.value = defaultSound;
    enabledGroup.style.display = "none";
    enabledInput.checked = true;
    setSelectedLeadMinutes(0);
  }

  modal.style.display = "flex";
}

function closeAlarmModal() {
  document.getElementById("alarmModal").style.display = "none";
}

function openTimePicker() {
  const timeInput = document.getElementById("alarmTime");
  if (!timeInput) return;
  timeInput.focus();
  if (typeof timeInput.showPicker === "function") {
    try {
      timeInput.showPicker();
    } catch (err) {
      // Fallback when browser restricts programmatic showPicker
    }
  }
}

function resetLeadSelection() {
  selectedLeadMinutes = null;
  const hiddenInput = document.getElementById("alarmLeadMinutes");
  const customInput = document.getElementById("customLeadInput");
  const errorEl = document.getElementById("leadError");
  if (hiddenInput) hiddenInput.value = "";
  if (customInput) customInput.value = "";
  if (errorEl) {
    errorEl.textContent = "";
    errorEl.style.display = "none";
  }
  document.querySelectorAll(".btn-lead-preset").forEach((btn) => {
    btn.classList.remove("active");
  });
  updateLeadPreview();
}

function setSelectedLeadMinutes(val, updateCustomField = true) {
  const parsed = Number(val);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 720) {
    return;
  }
  selectedLeadMinutes = parsed;
  const hiddenInput = document.getElementById("alarmLeadMinutes");
  const customInput = document.getElementById("customLeadInput");
  const errorEl = document.getElementById("leadError");

  if (hiddenInput) hiddenInput.value = String(parsed);
  if (updateCustomField && customInput) {
    customInput.value = String(parsed);
  }
  if (errorEl) {
    errorEl.textContent = "";
    errorEl.style.display = "none";
  }

  document.querySelectorAll(".btn-lead-preset").forEach((btn) => {
    const btnLead = Number(btn.dataset.lead);
    btn.classList.toggle("active", btnLead === parsed);
  });

  updateLeadPreview();
}

function selectLeadPreset(minutes) {
  setSelectedLeadMinutes(minutes, true);
}

function adjustCustomLead(delta) {
  const base = selectedLeadMinutes === null ? 0 : selectedLeadMinutes;
  const next = Math.max(0, Math.min(720, base + delta));
  setSelectedLeadMinutes(next, true);
}

function handleCustomLeadInput(e) {
  const raw = e.target.value.trim();
  const errorEl = document.getElementById("leadError");
  if (raw === "") {
    selectedLeadMinutes = null;
    const hiddenInput = document.getElementById("alarmLeadMinutes");
    if (hiddenInput) hiddenInput.value = "";
    document.querySelectorAll(".btn-lead-preset").forEach((btn) => btn.classList.remove("active"));
    if (errorEl) {
      errorEl.textContent = "";
      errorEl.style.display = "none";
    }
    updateLeadPreview();
    return;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 720) {
    selectedLeadMinutes = null;
    const hiddenInput = document.getElementById("alarmLeadMinutes");
    if (hiddenInput) hiddenInput.value = "";
    document.querySelectorAll(".btn-lead-preset").forEach((btn) => btn.classList.remove("active"));
    if (errorEl) {
      errorEl.textContent = "Enter a whole number between 0 and 720 minutes.";
      errorEl.style.display = "block";
    }
    updateLeadPreview();
    return;
  }
  setSelectedLeadMinutes(parsed, false);
}

function updateLeadPreview() {
  const previewEl = document.getElementById("leadPreview");
  const timeInput = document.getElementById("alarmTime");
  if (!previewEl) return;

  const eventTime = timeInput ? timeInput.value : "";
  if (selectedLeadMinutes === null) {
    previewEl.className = "lead-preview neutral";
    previewEl.textContent = "Choose how far ahead the alarm should ring.";
    return;
  }

  if (!eventTime) {
    previewEl.className = "lead-preview neutral";
    previewEl.textContent = "Enter an event time above to preview when the alarm rings.";
    return;
  }

  const alertTime = computeAlertTime(eventTime, selectedLeadMinutes);
  if (!alertTime) {
    previewEl.className = "lead-preview error";
    previewEl.textContent = `Cannot ring ${selectedLeadMinutes}m before ${eventTime} — that would be before midnight (00:00).`;
    return;
  }

  previewEl.className = "lead-preview";
  if (selectedLeadMinutes === 0) {
    previewEl.textContent = `Rings at ${alertTime} (at event start time)`;
  } else {
    previewEl.textContent = `Rings at ${alertTime} — ${selectedLeadMinutes} min before ${eventTime}`;
  }
}

// Form Submission (Add or Edit)
async function handleAlarmSubmit(e) {
  e.preventDefault();
  unlockAudioContext();
  if ("Notification" in window && Notification.permission === "default") {
    try {
      const perm = Notification.requestPermission();
      if (perm && typeof perm.catch === "function") perm.catch(() => {});
    } catch (err) {
      // Ignore legacy Notification API quirks
    }
  }
  const id = document.getElementById("alarmId").value;
  const time = document.getElementById("alarmTime").value;
  const title = document.getElementById("alarmTitle").value;
  const notes = document.getElementById("alarmNotes").value;
  const soundEl = document.getElementById("alarmSound");
  const sound = soundEl ? soundEl.value : defaultSound;
  const is_enabled = document.getElementById("alarmEnabled").checked;
  const errorEl = document.getElementById("leadError");

  if (selectedLeadMinutes === null) {
    if (errorEl) {
      errorEl.textContent = "Please choose how far ahead the alarm should ring.";
      errorEl.style.display = "block";
    }
    return;
  }

  const computedAlert = computeAlertTime(time, selectedLeadMinutes);
  if (!computedAlert) {
    if (errorEl) {
      errorEl.textContent = "Ring ahead lead time cannot place the alert before midnight (00:00).";
      errorEl.style.display = "block";
    }
    return;
  }

  try {
    if (id) {
      // Edit
      const res = await fetch(`/api/alarms/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          time,
          lead_minutes: selectedLeadMinutes,
          title,
          notes,
          sound,
          is_enabled,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || "Failed to update cue");
      }
      const updated = normalizeAlarm(await res.json());
      const idx = alarms.findIndex((a) => a.id === Number(id));
      if (idx !== -1) alarms[idx] = updated;
      syncAlarmTriggerEligibility(updated, Date.now());
    } else {
      // Create
      const res = await fetch("/api/alarms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          time,
          lead_minutes: selectedLeadMinutes,
          title,
          notes,
          sound,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || "Failed to create cue");
      }
      const created = normalizeAlarm(await res.json());
      alarms.push(created);
      syncAlarmTriggerEligibility(created, Date.now());
    }

    closeAlarmModal();
    renderAlarms();
  } catch (err) {
    alert("Error: " + err.message);
  }
}

// Toggle enabled status
async function handleToggleAlarm(alarmId) {
  try {
    const res = await fetch(`/api/alarms/${alarmId}/toggle`, { method: "PATCH" });
    if (!res.ok) throw new Error("Failed to toggle cue status");
    const updated = normalizeAlarm(await res.json());
    const idx = alarms.findIndex((a) => a.id === alarmId);
    if (idx !== -1) alarms[idx] = updated;
    if (updated.is_enabled) {
      syncAlarmTriggerEligibility(updated, Date.now());
    }
    renderAlarms();
  } catch (err) {
    alert("Error toggling cue: " + err.message);
  }
}

// Delete cue
async function handleDeleteAlarm(alarmId) {
  if (!confirm("Are you sure you want to remove this cue?")) return;
  try {
    const res = await fetch(`/api/alarms/${alarmId}`, { method: "DELETE" });
    if (!res.ok) throw new Error("Failed to remove cue");
    alarms = alarms.filter((a) => a.id !== alarmId);
    renderAlarms();
  } catch (err) {
    alert("Error removing cue: " + err.message);
  }
}

// Settings Modal
function openSettingsModal() {
  const modal = document.getElementById("settingsModal");
  if (modal) modal.style.display = "flex";
}

function closeSettingsModal() {
  const modal = document.getElementById("settingsModal");
  if (modal) modal.style.display = "none";
}

// Clear Today's Slate Danger Modal
function openClearSlateModal() {
  const modal = document.getElementById("clearSlateModal");
  const countEl = document.getElementById("clearSlateCount");
  if (countEl) {
    const cueCount = alarms.length;
    countEl.textContent = `${cueCount} cue${cueCount === 1 ? '' : 's'}`;
  }
  if (modal) modal.style.display = "flex";
}

function closeClearSlateModal() {
  const modal = document.getElementById("clearSlateModal");
  if (modal) modal.style.display = "none";
}

async function confirmClearSlate() {
  try {
    const res = await fetch("/api/alarms", { method: "DELETE" });
    if (!res.ok) throw new Error("Failed to clear today's slate");
    alarms = [];
    closeClearSlateModal();
    closeSettingsModal();
    renderAlarms();
  } catch (err) {
    alert("Error clearing slate: " + err.message);
  }
}

// Sound Synthesis via Web Audio API
function getAudioContext() {
  if (!audioCtx || audioCtx.state === "closed") {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    audioOutput = null;
  }
  if (audioCtx.state === "suspended" || audioCtx.state === "interrupted") {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function getAudioOutput() {
  const ctx = getAudioContext();
  if (!audioOutput) {
    const masterGain = ctx.createGain();
    masterGain.gain.setValueAtTime(1.15, ctx.currentTime);

    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.setValueAtTime(-2, ctx.currentTime);
    limiter.knee.setValueAtTime(6, ctx.currentTime);
    limiter.ratio.setValueAtTime(12, ctx.currentTime);
    limiter.attack.setValueAtTime(0.003, ctx.currentTime);
    limiter.release.setValueAtTime(0.15, ctx.currentTime);

    masterGain.connect(limiter);
    limiter.connect(ctx.destination);
    audioOutput = masterGain;
  }
  return { ctx, out: audioOutput };
}

function scheduleWithAudioOutput(scheduleFn) {
  try {
    const { ctx, out } = getAudioOutput();
    if (ctx.state === "running") {
      scheduleFn(ctx, out);
    } else {
      ctx
        .resume()
        .then(() => {
          scheduleFn(ctx, out);
        })
        .catch((e) => {
          console.warn("Audio resume blocked or failed:", e);
        });
    }
  } catch (e) {
    console.warn("Audio playback not supported or blocked by browser:", e);
  }
}

// 1. Calm, Resonant Two-Tone Theater Chime (High-Projection Envelope)
function playChimeBeep() {
  scheduleWithAudioOutput((ctx, out) => {
    const t = ctx.currentTime;

    // First bell: G5 (783.99Hz) + warm triangle body for speaker projection
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = "sine";
    osc1.frequency.setValueAtTime(783.99, t);
    gain1.gain.setValueAtTime(0.001, t);
    gain1.gain.linearRampToValueAtTime(0.78, t + 0.015);
    gain1.gain.linearRampToValueAtTime(0.52, t + 0.16);
    gain1.gain.exponentialRampToValueAtTime(0.001, t + 0.72);
    osc1.connect(gain1);
    gain1.connect(out);
    osc1.start(t);
    osc1.stop(t + 0.75);

    const body1 = ctx.createOscillator();
    const bodyGain1 = ctx.createGain();
    body1.type = "triangle";
    body1.frequency.setValueAtTime(783.99, t);
    bodyGain1.gain.setValueAtTime(0.001, t);
    bodyGain1.gain.linearRampToValueAtTime(0.24, t + 0.015);
    bodyGain1.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
    body1.connect(bodyGain1);
    bodyGain1.connect(out);
    body1.start(t);
    body1.stop(t + 0.58);

    // Second bell: C6 (1046.5Hz) - harmonious step-in chime
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = "sine";
    osc2.frequency.setValueAtTime(1046.5, t + 0.18);
    gain2.gain.setValueAtTime(0.001, t + 0.18);
    gain2.gain.linearRampToValueAtTime(0.88, t + 0.195);
    gain2.gain.linearRampToValueAtTime(0.58, t + 0.38);
    gain2.gain.exponentialRampToValueAtTime(0.001, t + 1.10);
    osc2.connect(gain2);
    gain2.connect(out);
    osc2.start(t + 0.18);
    osc2.stop(t + 1.15);

    const body2 = ctx.createOscillator();
    const bodyGain2 = ctx.createGain();
    body2.type = "triangle";
    body2.frequency.setValueAtTime(1046.5, t + 0.18);
    bodyGain2.gain.setValueAtTime(0.001, t + 0.18);
    bodyGain2.gain.linearRampToValueAtTime(0.26, t + 0.195);
    bodyGain2.gain.exponentialRampToValueAtTime(0.001, t + 0.85);
    body2.connect(bodyGain2);
    bodyGain2.connect(out);
    body2.start(t + 0.18);
    body2.stop(t + 0.88);
  });
}

// 2. Rhythmic Pulsating Beacon (3 strong pulses with harmonic warmth)
function playPulseBeep() {
  scheduleWithAudioOutput((ctx, out) => {
    const t = ctx.currentTime;

    // Pulse sequence parameters
    const pulseCount = 3;
    const pulseDuration = 0.24;
    const pulseInterval = 0.32;
    const baseFreq = 523.25; // C5 warm anchor

    for (let i = 0; i < pulseCount; i++) {
      const pStart = t + (i * pulseInterval);
      const pEnd = pStart + pulseDuration;

      // Primary tone (triangle wave for strong body)
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(baseFreq, pStart);
      // Subtle pitch lift on each pulse gives a crisp presence
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 1.04, pEnd);

      // Strong envelope attack, brief hold, and clean decay
      gain.gain.setValueAtTime(0.0001, pStart);
      gain.gain.linearRampToValueAtTime(0.78, pStart + 0.03);
      gain.gain.linearRampToValueAtTime(0.72, pStart + 0.11);
      gain.gain.exponentialRampToValueAtTime(0.0001, pEnd);

      osc.connect(gain);
      gain.connect(out);
      osc.start(pStart);
      osc.stop(pEnd + 0.05);

      // Harmonic overtone (sine wave) for acoustic depth & audibility
      const overtone = ctx.createOscillator();
      const overGain = ctx.createGain();
      overtone.type = "sine";
      overtone.frequency.setValueAtTime(baseFreq * 1.5, pStart); // G5 5th
      overGain.gain.setValueAtTime(0.0001, pStart);
      overGain.gain.linearRampToValueAtTime(0.26, pStart + 0.03);
      overGain.gain.linearRampToValueAtTime(0.22, pStart + 0.11);
      overGain.gain.exponentialRampToValueAtTime(0.0001, pEnd);

      overtone.connect(overGain);
      overGain.connect(out);
      overtone.start(pStart);
      overtone.stop(pEnd + 0.05);
    }
  });
}

function playSingleSound(soundType) {
  lastChimePlayedAtMs = Date.now();
  const sound = soundType || defaultSound;
  if (sound === "pulse") {
    playPulseBeep();
  } else {
    playChimeBeep();
  }
}

function startChime(soundType) {
  stopChime();
  const sound = soundType || (activeTriggerAlarm && activeTriggerAlarm.sound) || defaultSound;
  activeChimeSound = sound;
  isChimeRinging = true;
  playSingleSound(sound);
  const loopInterval = sound === "pulse" ? 1300 : 1400;
  chimeInterval = setInterval(() => {
    if (isChimeRinging) {
      playSingleSound(activeChimeSound);
    }
  }, loopInterval);
}

function stopChime() {
  isChimeRinging = false;
  if (chimeInterval) {
    clearInterval(chimeInterval);
    chimeInterval = null;
  }
}

// Sound Settings & Preview Controls
function initSoundSettings() {
  const selector = document.getElementById("soundSelector");
  if (selector) {
    selector.value = defaultSound;
  }
}

function changeDefaultSoundPreference(sound) {
  defaultSound = sound;
  localStorage.setItem("oncue_default_sound", sound);
  const selector = document.getElementById("soundSelector");
  if (selector) {
    selector.value = sound;
  }
}

function previewCurrentSound() {
  const previewBtn = document.getElementById("previewSoundBtn");
  const selector = document.getElementById("soundSelector");
  const sound = selector ? selector.value : defaultSound;

  if (isPreviewPlaying) {
    if (previewTimeout) clearTimeout(previewTimeout);
    isPreviewPlaying = false;
    if (previewBtn) previewBtn.innerHTML = "▶ Preview Sound";
    return;
  }

  isPreviewPlaying = true;
  if (previewBtn) previewBtn.innerHTML = "⏹ Playing...";

  playSingleSound(sound);

  const duration = sound === "pulse" ? 1100 : 1000;
  previewTimeout = setTimeout(() => {
    isPreviewPlaying = false;
    if (previewBtn) previewBtn.innerHTML = "▶ Preview Sound";
  }, duration);
}

function previewModalSound() {
  const previewBtn = document.getElementById("previewCueSoundBtn");
  const selector = document.getElementById("alarmSound");
  const sound = selector ? selector.value : defaultSound;

  if (isPreviewPlaying) {
    if (previewTimeout) clearTimeout(previewTimeout);
    isPreviewPlaying = false;
    if (previewBtn) previewBtn.innerHTML = "▶ Preview";
    return;
  }

  isPreviewPlaying = true;
  if (previewBtn) previewBtn.innerHTML = "⏹";

  playSingleSound(sound);

  const duration = sound === "pulse" ? 1100 : 1000;
  previewTimeout = setTimeout(() => {
    isPreviewPlaying = false;
    if (previewBtn) previewBtn.innerHTML = "▶ Preview";
  }, duration);
}

// Snooze / Standby Interval Controls (+ / -)
function updateDefaultSnoozeDisplay() {
  const el = document.getElementById("defaultSnoozeDisplay");
  if (el) el.textContent = `${defaultSnoozeMinutes} min`;
}

function adjustDefaultSnooze(delta) {
  defaultSnoozeMinutes = Math.max(5, Math.min(120, defaultSnoozeMinutes + delta));
  localStorage.setItem("oncue_default_snooze", defaultSnoozeMinutes);
  updateDefaultSnoozeDisplay();
}

function updateTriggerSnoozeDisplay() {
  const displayEl = document.getElementById("triggerSnoozeDisplay");
  const btnEl = document.getElementById("triggerSnoozeBtn");
  if (displayEl) displayEl.textContent = `${triggerSnoozeMinutes} min`;
  if (btnEl) btnEl.textContent = `💤 Snooze (+${triggerSnoozeMinutes}m)`;
}

function adjustTriggerSnooze(delta) {
  triggerSnoozeMinutes = Math.max(5, Math.min(120, triggerSnoozeMinutes + delta));
  updateTriggerSnoozeDisplay();
}

// Trigger Cue Event
function triggerAlarm(alarm) {
  activeTriggerAlarm = alarm;
  triggerSnoozeMinutes = defaultSnoozeMinutes;
  updateTriggerSnoozeDisplay();
  startChime(alarm.sound);

  const ringTime = alarm.alert_time || alarm.time;
  const modal = document.getElementById("triggerModal");
  const timeDisplay = document.getElementById("alertTimeDisplay");
  const eventMetaDisplay = document.getElementById("alertEventMeta");
  const titleDisplay = document.getElementById("alertTitleDisplay");
  const notesDisplay = document.getElementById("alertNotesDisplay");

  if (timeDisplay) timeDisplay.textContent = ringTime;
  if (eventMetaDisplay) {
    if (ringTime !== alarm.time) {
      eventMetaDisplay.textContent = getEventBufferText(alarm.time);
      eventMetaDisplay.style.display = "inline-block";
    } else {
      eventMetaDisplay.textContent = "";
      eventMetaDisplay.style.display = "none";
    }
  }
  if (titleDisplay) titleDisplay.textContent = alarm.title || "Cue";
  if (notesDisplay) {
    if (alarm.notes && alarm.notes.trim()) {
      notesDisplay.textContent = alarm.notes;
      notesDisplay.style.display = "block";
    } else {
      notesDisplay.textContent = "";
      notesDisplay.style.display = "none";
    }
  }

  if (modal) modal.style.display = "flex";

  // Browser Notification if permitted
  if ("Notification" in window && Notification.permission === "granted") {
    const eventInfo = ringTime !== alarm.time ? `Event at ${alarm.time}. ` : "";
    new Notification(`OnCue: ${alarm.title || ringTime}`, {
      body: alarm.notes
        ? `${eventInfo}${alarm.notes}`
        : `${eventInfo}It is now ${ringTime}. Step in on cue.`,
      icon: "🎭",
    });
  }
}

function dismissCurrentAlarm() {
  stopChime();
  const modal = document.getElementById("triggerModal");
  if (modal) modal.style.display = "none";
  activeTriggerAlarm = null;
}

function snoozeCurrentAlarm() {
  stopChime();
  const modal = document.getElementById("triggerModal");
  if (modal) modal.style.display = "none";

  if (activeTriggerAlarm) {
    const cueToUpdate = activeTriggerAlarm;
    // Calculate new delayed alert time today (preserving Event Time)
    const now = new Date();
    const snoozeTotalMins = Math.min(
      now.getHours() * 60 + now.getMinutes() + triggerSnoozeMinutes,
      23 * 60 + 59
    );
    const h = String(Math.floor(snoozeTotalMins / 60)).padStart(2, "0");
    const m = String(snoozeTotalMins % 60).padStart(2, "0");
    const newTime = `${h}:${m}`;

    // Update existing cue in place (do NOT create a duplicate cue)
    fetch(`/api/alarms/${cueToUpdate.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        time: cueToUpdate.time,
        lead_minutes: cueToUpdate.lead_minutes || 0,
        alert_time: newTime,
        title: cueToUpdate.title,
        notes: cueToUpdate.notes,
        sound: cueToUpdate.sound || defaultSound,
        is_enabled: true,
      }),
    })
      .then((r) => {
        if (!r.ok) throw new Error("Failed to update cue time for standby");
        return r.json();
      })
      .then((updatedAlarm) => {
        const normalized = normalizeAlarm(updatedAlarm);
        const idx = alarms.findIndex((a) => a.id === normalized.id);
        if (idx !== -1) {
          alarms[idx] = normalized;
        }
        syncAlarmTriggerEligibility(normalized, Date.now());
        renderAlarms();
      })
      .catch((e) => console.error("Failed to standby cue:", e));
  }

  activeTriggerAlarm = null;
}

// Utility: escape HTML
function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
