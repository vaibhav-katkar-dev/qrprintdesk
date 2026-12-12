// QrPrintDesk Vendor Desktop  renderer.js
// Modern SaaS UI v2.0.0
'use strict';

let config = null;
let ws = null;
let wsReconnectTimer = null;
let wsReconnectAttempts = 0;
let dashboardPollTimer = null;
let _lastSubscriptionFetch = 0;
let _connApplied = 'connecting';
let _connFailures = 0;
let _connDroppedAt = null;
let _connOffline = false;
let audioCtx = null;
let currentRejectJobId = null;
let currentJobModalId = null;
let allFetchedJobs = [];
let currentFilter = 'all';
let currentSearchQuery = '';

// ── FIFO Print Queue ────────────────────────────────────────────────────────
// Guarantees jobs are printed one-at-a-time in arrival order.
// Multiple simultaneous WebSocket jobs are queued, never run in parallel.
const _printQueue = [];
let _isPrinting = false;

function enqueuePrintJob(jobId) {
  _printQueue.push(jobId);
  _flushPrintQueue();
}

async function _flushPrintQueue() {
  if (_isPrinting || _printQueue.length === 0) return;
  _isPrinting = true;
  const jobId = _printQueue.shift();
  try {
    await _executePrintJob(jobId);
  } catch (e) {
    console.error('[PrintQueue] Job failed:', jobId, e);
  } finally {
    _isPrinting = false;
    _flushPrintQueue(); // process next job immediately
  }
}

async function _executePrintJob(jobId) {
  const shortId = jobId.substring(0, 8);

  // ── Pre-flight: check printer is ready before downloading ─────────────────
  const printers = await window.electronAPI.getPrinters().catch(() => []);
  const selectedName = (config.printerName || '').toLowerCase();
  const target = printers.find(p =>
    selectedName ? p.name.toLowerCase() === selectedName : p.isDefault
  ) || printers[0];

  if (target && target.status && target.status.toLowerCase().includes('offline')) {
    // Printer offline → hold job in queue tail, alert shopkeeper
    logPrinterActivity(`[HOLD] Printer offline — Job #${shortId} re-queued`, 'orange');
    showToast(`Printer offline: Job #${shortId} held — connect printer to auto-resume.`, 'error');
    _printQueue.unshift(jobId); // push back to front
    _isPrinting = false;
    // Retry automatically in 10 seconds
    setTimeout(() => _flushPrintQueue(), 10_000);
    return;
  }

  // ── Download & spool ───────────────────────────────────────────────────────
  logPrinterActivity(`[QUEUE] Starting job #${shortId} (${_printQueue.length} remaining after this)`, 'blue');
  const meta = await _getJobDownloadMeta(jobId);
  const downloadUrls = _applyFileOverrides(jobId, meta.files);
  const overrides = (window.jobOverrides && window.jobOverrides[jobId]) || {};
  const effectivePrintOptions = Object.assign({}, meta.printOptions, overrides);
  const r = await window.electronAPI.printJob({ jobId, downloadUrls, printOptions: effectivePrintOptions });

  if (r.success) {
    showToast(`Job #${shortId} printed successfully`, 'success');
    logPrinterActivity(`[DONE] Job #${shortId} printed successfully`, 'green');
  } else {
    showToast(`Print issue on #${shortId}: ${r.error || 'Check printer'}`, 'error');
    logPrinterActivity(`[FAIL] Job #${shortId}: ${r.error || 'Device busy'}`, 'red');
  }
  invalidateCache('jobs', 'dashboard');
  refreshDashboard(true);
}

// ── Status badge helper ─────────────────────────────────────────────────────
// Returns a badge <span> with a colored pulsing dot for every known job state.
const STATUS_META = {
  queued:                 { dot: '#f59e0b', pulse: true,  label: 'Queued'        },
  pay_at_counter_pending: { dot: '#eab308', pulse: true,  label: 'Pay at Counter'},
  downloading:            { dot: '#8b5cf6', pulse: true,  label: 'Downloading'   },
  print_submitted:  { dot: '#3b82f6', pulse: true,  label: 'Submitted'     },
  printing:         { dot: '#3b82f6', pulse: true,  label: 'Printing'      },
  completed:        { dot: '#16a34a', pulse: false, label: 'Completed'     },
  failed:           { dot: '#ef4444', pulse: false, label: 'Failed'        },
  rejected:         { dot: '#dc2626', pulse: false, label: 'Rejected'      },
  cancelled:        { dot: '#94a3b8', pulse: false, label: 'Cancelled'     },
  waiting_printer:  { dot: '#f97316', pulse: true,  label: 'Printer Hold'  },
  printer_offline:  { dot: '#dc2626', pulse: true,  label: 'Printer Off'   },
};

function statusBadgeHtml(rawStatus) {
  const key = (rawStatus || '').toLowerCase().replace(/ /g, '_');
  const meta = STATUS_META[key] || { dot: '#94a3b8', pulse: false, label: rawStatus || '-' };
  const dotClass = meta.pulse ? 'status-indicator-dot pulse' : 'status-indicator-dot';
  return `<span class="badge ${key}">` +
    `<span class="${dotClass}" style="background:${meta.dot};box-shadow:0 0 0 2px ${meta.dot}22;"></span>` +
    `${meta.label}` +
    `</span>`;
}

//  API Cache (stale-while-revalidate) 
// Avoids redundant network calls for the same data within a short window.
// Each key stores { data, ts } where ts is the timestamp of last fetch.
const _apiCache = new Map();
const CACHE_TTL = {
  jobs:       30_000,   // 30 s   jobs list
  dashboard:  20_000,   // 20 s   stats & shop info
  settings:  300_000,   // 5 min  shop settings (rarely changes)
  easysplit: 300_000,   // 5 min  bank/split config
  dlurl:      55_000,   // 55 s   presigned download URL (B2 URLs expire in 60 s)
};

/**
 * Fetch with in-memory TTL cache + stale-while-revalidate.
 * @param {string} cacheKey  - Unique key (e.g. 'jobs', 'dashboard', 'dlurl:<jobId>')
 * @param {string} url       - Full URL to fetch
 * @param {object} opts      - fetch() options (headers etc.)
 * @param {number} ttl       - TTL in ms (from CACHE_TTL)
 * @param {boolean} [force]  - Bypass cache and force a fresh fetch
 */
async function apiFetch(cacheKey, url, opts, ttl, force = false) {
  const now = Date.now();
  const cached = _apiCache.get(cacheKey);

  // Return cached data instantly if still fresh
  if (!force && cached && (now - cached.ts) < ttl) {
    return cached.data;
  }

  // Fetch fresh data
  const res = await fetch(url, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();

  _apiCache.set(cacheKey, { data, ts: Date.now() });
  return data;
}

/** Invalidate one or more cache keys (call after mutations like status changes) */
function invalidateCache(...keys) {
  keys.forEach(k => _apiCache.delete(k));
}

//  Init 
window.addEventListener('error', (e) => {
  console.error('Uncaught error:', e.message, e.filename, e.lineno);
});

window.addEventListener('DOMContentLoaded', async () => {
  console.log('Renderer: DOMContentLoaded fired');
  setupNavigation();
  setupEventListeners();

  try {
    config = await window.electronAPI.getConfig();
    console.log('Renderer: config loaded:', JSON.stringify(config));
  } catch (err) {
    console.error('Renderer: getConfig error:', err);
  }

  if (!config || !config.agentToken) {
    console.log('Renderer: showing setup modal');
    showSetupModal(true);
  } else {
    console.log('Renderer: applying config and connecting');
    applyConfigUI();
    initWebSocket();
    refreshDashboard();
    loadPrinters();
    loadQR();
    startDashboardPolling();
    // Real-time continuous printer status check (every 4 seconds)
    setInterval(loadPrinters, 4000);
  }
});

//  Navigation 
function setupNavigation() {
  const navItems  = document.querySelectorAll('.nav-item');
  const pages     = document.querySelectorAll('.page');
  const pageTitle = document.getElementById('page-title');
  const pageSub   = document.getElementById('page-sub');

  const titles = {
    dashboard:    { title: 'Print Queue',        sub: 'Live incoming customer print requests' },
    jobs:         { title: 'Order History',      sub: 'Search, filter, and reprint previous customer orders' },
    analytics:    { title: 'Shop Analytics',     sub: 'Footfall patterns, peak rush hours, and page velocity' },
    qr:           { title: 'Counter QR Standee', sub: 'Counter standee QR code, username & printable poster' },
    settings:     { title: 'Station Settings',   sub: 'Printer hardware, per-page rates, and counter workflow' },
    subscription: { title: 'Billing & Limits',   sub: 'Quota usage, total billed, plan purchase history & upgrades' },
    support:      { title: 'Station Helpdesk',   sub: 'Direct support, diagnostic tools, and spooler checks' }
  };

  navItems.forEach(item => {
    item.addEventListener('click', () => {
      const target = item.getAttribute('data-page');
      if (!target) return; // e.g. logout button

      navItems.forEach(n => n.classList.remove('active'));
      pages.forEach(p => p.classList.remove('active'));

      item.classList.add('active');

      if (target === 'analytics') {
        const pageEl = document.getElementById('page-finances');
        if (pageEl) pageEl.classList.add('active');
      } else {
        const pageEl = document.getElementById(`page-${target}`);
        if (pageEl) pageEl.classList.add('active');
      }

      if (titles[target]) {
        pageTitle.innerText = titles[target].title;
        pageSub.innerText   = titles[target].sub;
      }

      if (target === 'dashboard') refreshDashboard();
      if (target === 'jobs')      loadAllJobs();
      if (target === 'analytics') loadAnalytics(currentAnalyticsPeriod, true);
      if (target === 'qr')           { loadQR(); loadCustomerAppQR(); }
      if (target === 'settings')     loadSettingsFromServer(true);
      if (target === 'subscription') loadSubscriptionFromServer(true);
    });
  });
}

//  Event Listeners 
function setupEventListeners() {
  document.getElementById('refresh-btn').addEventListener('click', () => {
    refreshDashboard();
    const jobPage = document.getElementById('page-jobs');
    if (jobPage && jobPage.classList.contains('active')) loadAllJobs();
    logPrinterActivity('Dashboard manually refreshed', 'blue');
  });

  document.getElementById('open-shop-btn').addEventListener('click', () => {
    if (config && config.shopSlug) {
      window.electronAPI.openExternal(`${config.serverUrl}/shop/${config.shopSlug}`);
    } else {
      showToast('Store URL not configured yet.', 'error');
    }
  });

  document.getElementById('flush-spooler-btn').addEventListener('click', flushPrintSpooler);

  document.getElementById('toggle-mode-btn').addEventListener('click', async () => {
    config.autoPrint = !config.autoPrint;
    await window.electronAPI.saveConfig(config);
    updateModeUI();
    showToast(config.autoPrint ? '[AUTO] Auto-Print ON' : '[SEMI] Semi-Auto ON');
    logPrinterActivity(`Print mode changed to ${config.autoPrint ? 'AUTO' : 'SEMI-AUTO'}`, 'orange');
  });

  document.getElementById('copy-qr-link-btn').addEventListener('click', () => {
    const val = document.getElementById('qr-link-input').value;
    navigator.clipboard.writeText(val).catch(() => {});
    const btn = document.getElementById('copy-qr-link-btn');
    btn.innerText = 'Copied!';
    setTimeout(() => { btn.innerText = 'Copy'; }, 1800);
  });

  document.getElementById('reload-qr-btn').addEventListener('click', loadQR);
  document.getElementById('print-poster-btn').addEventListener('click', printCounterPoster);
  const dlPosterBtn = document.getElementById('download-poster-btn');
  if (dlPosterBtn) dlPosterBtn.addEventListener('click', downloadCounterPoster);

  const copyAppLinkBtn = document.getElementById('copy-app-link-btn');
  if (copyAppLinkBtn) {
    copyAppLinkBtn.addEventListener('click', () => {
      const val = document.getElementById('customer-app-link-input')?.value || '';
      navigator.clipboard.writeText(val).catch(() => {});
      copyAppLinkBtn.innerText = 'Copied!';
      setTimeout(() => { copyAppLinkBtn.innerText = 'Copy'; }, 1800);
    });
  }
  const dlAppBtn = document.getElementById('download-app-apk-btn');
  if (dlAppBtn) dlAppBtn.addEventListener('click', downloadCustomerApp);
  const printAppBtn = document.getElementById('print-app-poster-btn');
  if (printAppBtn) printAppBtn.addEventListener('click', printCustomerAppPoster);
  const dlAppPosterBtn = document.getElementById('download-app-poster-btn');
  if (dlAppPosterBtn) dlAppPosterBtn.addEventListener('click', downloadCustomerAppPoster);
  const reloadAppQrBtn = document.getElementById('reload-app-qr-btn');
  if (reloadAppQrBtn) reloadAppQrBtn.addEventListener('click', loadCustomerAppQR);
  document.getElementById('save-settings-btn').addEventListener('click', saveSettings);
  document.getElementById('reset-setup-btn').addEventListener('click', () => showSetupModal(true));
  document.getElementById('jobs-status-filter').addEventListener('change', loadAllJobs);

  // Search input on dashboard
  const dashSearch = document.getElementById('dash-search-input');
  if (dashSearch) {
    dashSearch.addEventListener('input', (e) => {
      currentSearchQuery = e.target.value.trim().toLowerCase();
      applyDashboardFilter();
    });
  }

  // Filter dropdown on dashboard
  const filterSelect = document.getElementById('dash-job-filter-select');
  if (filterSelect) {
    filterSelect.addEventListener('change', (e) => {
      setDashboardFilter(e.target.value);
    });
  }

  // Filter tabs on dashboard
  const filterPills = document.querySelectorAll('.filter-pill');
  filterPills.forEach(pill => {
    pill.addEventListener('click', () => {
      const filter = pill.getAttribute('data-filter');
      setDashboardFilter(filter);
    });
  });

  // CTA Scan QR button
  const ctaBtn = document.getElementById('cta-scan-qr-btn');
  if (ctaBtn) {
    ctaBtn.addEventListener('click', () => {
      const qrNav = document.querySelector('.nav-item[data-page="qr"]');
      if (qrNav) qrNav.click();
    });
  }

  // Select all checkbox
  const checkAll = document.getElementById('dash-check-all');
  if (checkAll) {
    checkAll.addEventListener('change', (e) => {
      const checks = document.querySelectorAll('.row-job-check');
      checks.forEach(c => c.checked = e.target.checked);
    });
  }

  // View all activity link
  const viewAllAct = document.getElementById('view-all-activity-link');
  if (viewAllAct) {
    viewAllAct.addEventListener('click', (e) => {
      e.preventDefault();
      const jobsNav = document.querySelector('.nav-item[data-page="jobs"]');
      if (jobsNav) jobsNav.click();
    });
  }

  // Auth Gate Screen Tabs
  const authTabLogin = document.getElementById('auth-tab-login');
  const authTabReg = document.getElementById('auth-tab-register');
  if (authTabLogin && authTabReg) {
    authTabLogin.addEventListener('click', () => {
      authTabLogin.classList.add('active');
      authTabReg.classList.remove('active');
      document.getElementById('auth-login-pane').style.display = 'block';
      document.getElementById('auth-register-pane').style.display = 'none';
    });
    authTabReg.addEventListener('click', () => {
      authTabReg.classList.add('active');
      authTabLogin.classList.remove('active');
      document.getElementById('auth-register-pane').style.display = 'block';
      document.getElementById('auth-login-pane').style.display = 'none';
    });
  }

  document.getElementById('submit-register-btn').addEventListener('click', handleRegister);
  document.getElementById('submit-login-btn').addEventListener('click', handleEmailLogin);

  const googleLoginBtn = document.getElementById('google-login-btn');
  if (googleLoginBtn) googleLoginBtn.addEventListener('click', handleGoogleDesktopLogin);
  const googleRegBtn = document.getElementById('google-reg-btn');
  if (googleRegBtn) googleRegBtn.addEventListener('click', handleGoogleDesktopLogin);
  const googleCancelBtn = document.getElementById('google-login-cancel-btn');
  if (googleCancelBtn) googleCancelBtn.addEventListener('click', cancelGoogleDesktopLogin);

  // Optional store profile handlers (Settings & Registration)
  _wireOptionalStoreProfileHandlers();

  const logoutBtn = document.getElementById('nav-logout-btn');
  if (logoutBtn) logoutBtn.addEventListener('click', handleLogout);

  // Reject modal confirm
  document.getElementById('confirm-reject-btn').addEventListener('click', confirmReject);

  // Pay at counter toggle handler
  const pacToggle = document.getElementById('settings-pay-counter') || document.getElementById('settings-pay-at-counter');
  if (pacToggle) {
    pacToggle.addEventListener('change', (e) => {
      const row = document.getElementById('pac-autoprint-row');
      if (row) row.style.display = e.target.checked ? 'flex' : 'none';
    });
  }
}

//  Config UI 
function applyConfigUI() {
  document.getElementById('sidebar-shop-name').innerText    = config.shopName || 'QrPrintDesk';
  document.getElementById('sidebar-station-name').innerText = config.shopSlug ? `@${config.shopSlug}` : 'Vendor Station';
  updateModeUI();
  document.getElementById('settings-auto-enhance').checked = config.autoEnhance !== false;
  document.getElementById('settings-sound-alert').checked  = config.soundAlert  !== false;

  const cacheSel = document.getElementById('settings-doc-cache-hours');
  if (cacheSel) {
    cacheSel.value = String(config.docCacheHours ?? 24);
  }

  const pacInput = document.getElementById('settings-pay-counter') || document.getElementById('settings-pay-at-counter');
  const pacAutoPrintInput = document.getElementById('settings-pac-autoprint');
  const pacRow = document.getElementById('pac-autoprint-row');
  if (pacInput) {
    pacInput.checked = config.payAtCounter !== false;
    if (pacRow) pacRow.style.display = pacInput.checked ? 'flex' : 'none';
  }
  if (pacAutoPrintInput) {
    pacAutoPrintInput.checked = config.pacAutoPrint === true;
  }
}

function updateModeUI() {
  const badge = document.getElementById('mode-badge');
  const text  = document.getElementById('mode-btn-text');
  if (config.autoPrint) {
    badge.innerText = 'AUTO';
    badge.style.background = '#dcfce7';
    badge.style.color = '#15803d';
    text.innerText = 'Auto-Print';
  } else {
    badge.innerText = 'SEMI';
    badge.style.background = '#fef3c7';
    badge.style.color = '#b45309';
    text.innerText = 'Semi-Auto';
  }
}

//  WebSocket 
function initWebSocket() {
  if (ws) { try { ws.close(); } catch (e) {} ws = null; }

  updateConnectionStatus('connecting');

  const wsUrl = config.serverUrl.replace(/^http/, 'ws')
    + `/ws/agent?token=${encodeURIComponent(config.agentToken)}`;

  try {
    ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      wsReconnectAttempts = 0;
      updateConnectionStatus('online');
      logPrinterActivity('[ONLINE] Connected to QrPrintDesk Cloud Engine', 'green');
      refreshDashboard();
    };

    ws.onmessage = async (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'job' && msg.id) {
          const shortId = msg.id.substring(0, 8);
          logPrinterActivity(`Incoming job #${shortId} received`, 'blue');
          if (config.soundAlert) playChime();
          showProminentJobNotifier(msg.id);
          const isPayAtCounterJob = msg.payAtCounter === true;
          const shouldAutoPrint = config.autoPrint && (!isPayAtCounterJob || config.pacAutoPrint === true);
          if (shouldAutoPrint) {
            handleAutoPrint(msg.id); // non-blocking: queued in FIFO
          } else {
            if (isPayAtCounterJob && !config.pacAutoPrint) {
              logPrinterActivity(`Pay-at-counter order #${shortId} held for manual print (pre-fetching files...)`, 'orange');
            }
            // Background pre-download on arrival so View/Print clicks happen instantaneously with 0 wait
            preArriveCacheJob(msg.id);
          }
          invalidateCache('jobs', 'dashboard', 'analytics:today', 'analytics:week', 'analytics:month', 'analytics:all', 'analytics:monthly');
          refreshDashboard(true);
          const jobPage = document.getElementById('page-jobs');
          if (jobPage && jobPage.classList.contains('active')) loadAllJobs();
        }
      } catch (err) { console.error('WS message error:', err); }
    };

    ws.onclose = (event) => {
      updateConnectionStatus('disconnected');
      const code = event && event.code;
      if (code === 4003 || code === 4008) {
        logPrinterActivity('[AUTH] Station token rejected - check vendor station setup', 'red');
        return;
      }
      logPrinterActivity('[RETRY] WebSocket disconnected - retrying...', 'orange');
      scheduleReconnect();
    };

    ws.onerror = () => {
      updateConnectionStatus('disconnected');
    };
  } catch (err) { scheduleReconnect(); }
}

function updateConnectionStatus(status) {
  const pill = document.getElementById('sidebar-connection-pill');
  const dot  = document.getElementById('status-dot');
  const text = document.getElementById('status-text');

  pill.className = `connection-pill ${status}`;
  dot.className  = `status-dot ${status}`;

  if (status === 'online') {
    text.innerText = 'Connected';
  } else if (status === 'connecting') {
    text.innerText = 'Connecting...';
  } else {
    text.innerText = 'Offline';
  }
}

function scheduleReconnect() {
  if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
  const attempt = Math.min(wsReconnectAttempts, 6);
  const delay = Math.min(60000, 4000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 500);
  wsReconnectAttempts += 1;
  wsReconnectTimer = setTimeout(initWebSocket, delay);
}

function startDashboardPolling() {
  if (dashboardPollTimer) clearInterval(dashboardPollTimer);
  dashboardPollTimer = setInterval(() => {
    const dash = document.getElementById('page-dashboard');
    if (dash && dash.classList.contains('active')) refreshDashboard();
  }, 45000);
}

//  Prominent Job Notifier & Chime 
let jobToastTimer = null;
let jobCountdownInterval = null;

function showProminentJobNotifier(jobId) {
  const toast = document.getElementById('new-job-toast');
  const sub = document.getElementById('new-job-toast-sub');
  const countdownBar = document.getElementById('toast-auto-countdown-bar');
  const countdownSec = document.getElementById('toast-countdown-seconds');
  const countdownProgress = document.getElementById('toast-countdown-progress');

  if (!toast) return;

  const shortId = (jobId || '').substring(0, 8);
  sub.innerText = `Job #${shortId} ready for counter pickup`;
  toast.style.display = 'block';

  if (jobToastTimer) clearTimeout(jobToastTimer);
  if (jobCountdownInterval) clearInterval(jobCountdownInterval);

  if (config.autoPrint) {
    countdownBar.style.display = 'block';
    countdownSec.innerText = 'Sending to printer...';
    countdownProgress.style.width = '100%';
    countdownProgress.style.background = '#22c55e';
    // Auto dismiss after 4 seconds once printed
    jobToastTimer = setTimeout(() => { dismissNewJobToast(); }, 4000);
  } else {
    countdownBar.style.display = 'none';
    jobToastTimer = setTimeout(() => { dismissNewJobToast(); }, 8000);
  }
}

window.dismissNewJobToast = function() {
  const toast = document.getElementById('new-job-toast');
  if (toast) toast.style.display = 'none';
  if (jobToastTimer) clearTimeout(jobToastTimer);
  if (jobCountdownInterval) clearInterval(jobCountdownInterval);
};

function playChime() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const now = audioCtx.currentTime;
    [{ f: 587, t: 'sine', d: 0 }, { f: 880, t: 'sine', d: .15 }, { f: 440, t: 'triangle', d: 0 }].forEach(({ f, t, d }) => {
      const osc = audioCtx.createOscillator();
      const g   = audioCtx.createGain();
      osc.type = t; osc.frequency.value = f;
      g.gain.setValueAtTime(.14, now + d);
      g.gain.exponentialRampToValueAtTime(.001, now + d + .7);
      osc.connect(g); g.connect(audioCtx.destination);
      osc.start(now + d); osc.stop(now + d + .75);
    });
  } catch (e) {}
}

//  Activity Log Helper 
function logPrinterActivity(msg, type = 'blue') {
  const list = document.getElementById('printer-activity-list');
  if (!list) return;

  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  const item = document.createElement('div');
  item.className = 'activity-row';
  item.innerHTML = `
    <div class="activity-dot ${type}"></div>
    <span class="activity-time">${timeStr}</span>
    <span class="activity-msg">${escHtml(msg)}</span>
  `;

  list.insertBefore(item, list.firstChild);
  while (list.children.length > 8) {
    list.removeChild(list.lastChild);
  }
}

//  Toast 
function showToast(message, type = 'info') {
  let c = document.getElementById('toast-container');
  if (!c) {
    c = document.createElement('div');
    c.id = 'toast-container';
    c.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:8px;';
    document.body.appendChild(c);
  }
  const t = document.createElement('div');
  const bg = type === 'error' ? '#ef4444' : type === 'success' ? '#10b981' : '#0f172a';
  t.style.cssText = `background:${bg};color:#ffffff;padding:10px 16px;border-radius:10px;font-size:12.5px;font-weight:600;box-shadow:0 8px 24px rgba(0,0,0,.15);max-width:320px;animation:slideIn .25s ease;`;
  t.innerText = message;
  c.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 250); }, 3500);
}

//  Flush Print Spooler 
async function flushPrintSpooler() {
  const btn = document.getElementById('flush-spooler-btn');
  if (!confirm('This will purge all queued Windows print spooler documents.\n\nContinue?')) return;

  btn.disabled = true;
  btn.innerText = 'Purging...';

  try {
    const result = await window.electronAPI.flushSpooler();
    if (result.success) {
      showToast(result.message || 'Windows print spooler cleared!', 'success');
      logPrinterActivity(result.message || 'Windows print spooler flushed', 'orange');
      // Immediately refresh printer status and queue count
      await refreshPrinterList();
    } else {
      showToast(`[WARN] Spooler flush: ${result.message || 'Partial'}`, 'error');
    }
  } catch (err) {
    showToast(`[ERROR] Spooler flush error: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 .49-3.37"/></svg> Flush Spooler`;
  }
}

//  Hardware Print Spooler Page Audit 
window.runSpoolerAudit = async function() {
  const btn = document.getElementById('spooler-audit-btn');
  if (btn) btn.disabled = true;
  showToast('Auditing hardware print spooler...', 'info');
  try {
    const res = await window.electronAPI.getSpoolerAudit();
    const jobs = res && res.jobs ? res.jobs : [];
    const totalQueuedPages = jobs.reduce((sum, j) => sum + (Number(j.TotalPages) || 0), 0);
    const totalPrinted = jobs.reduce((sum, j) => sum + (Number(j.PagesPrinted) || 0), 0);
    const activePrinters = jobs.map(j => j.DriverName).filter(Boolean);
    const uniqueDrivers = Array.from(new Set(activePrinters)).join(', ') || config.printerName || 'Default Printer';

    alert(`Hardware Print Spooler Audit:\n\nActive Printer: ${uniqueDrivers}\nTotal Spooler Jobs: ${jobs.length}\nTotal Pages Spooled: ${totalQueuedPages}\nPages Completed: ${totalPrinted}\n\nTip: Match this against your daily counter log to verify 100% paper accountability.`);
    logPrinterActivity(`Hardware spooler audit run: ${jobs.length} jobs, ${totalQueuedPages} pages`, 'blue');
  } catch (err) {
    showToast(`Audit error: ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
};

//  Hardware Diagnostic Test 
async function testPrinterCommunication() {
  showToast('Testing printer connection...', 'info');
  try {
    const printers = await window.electronAPI.getPrinters();
    const active = printers.find(p => p.name === config.printerName || (!config.printerName && p.isDefault));
    if (active) {
      showToast(`[OK] Printer responded: ${active.name} [${active.status || 'Ready'}]`, 'success');
      logPrinterActivity(`Printer health test passed: ${active.name}`, 'green');
    } else {
      showToast('No active printer responded to test query', 'error');
    }
  } catch (e) {
    showToast(`Test failed: ${e.message}`, 'error');
  }
}

// Pre-Arrive Background File Caching (Zero-Wait View & Print)
const _preArriveInFlight = new Set();
const _preArriveDone = new Set();

async function preArriveCacheJob(jobId) {
  if (!jobId || !config?.agentToken || !window.electronAPI?.cacheJobFile) return;
  if (_preArriveDone.has(jobId) || _preArriveInFlight.has(jobId)) return;
  _preArriveInFlight.add(jobId);

  try {
    const hdr = { 'Authorization': `Bearer ${config.agentToken}` };
    const dlMeta = await apiFetch(
      `dlurl:${jobId}`,
      `${config.serverUrl}/api/agent/jobs/${jobId}/download-url?prefetch=1`,
      { headers: hdr },
      CACHE_TTL.dlurl
    );
    const files = Array.isArray(dlMeta?.files) ? dlMeta.files : [];
    for (let idx = 0; idx < files.length; idx++) {
      const f = files[idx];
      if (!f || !f.downloadUrl) continue;
      await window.electronAPI.cacheJobFile({
        fileUrl: f.downloadUrl,
        filename: f.originalFilename || 'document.pdf',
        jobId,
        index: idx
      }).catch(() => {});
    }
    _preArriveDone.add(jobId);
  } catch (err) {
    console.warn('Pre-arrive cache notice:', err?.message || err);
  } finally {
    _preArriveInFlight.delete(jobId);
  }
}

//  Auto-Print — now routes through FIFO queue for safe serial execution
function handleAutoPrint(jobId) {
  logPrinterActivity(`[QUEUE] Job #${jobId.substring(0, 8)} added to print queue (pos ${_printQueue.length + (_isPrinting ? 1 : 0) + 1})`, 'blue');
  enqueuePrintJob(jobId);
}

//  Dashboard 
async function refreshDashboard(force = false) {
  if (!config || !config.agentToken) return;
  const hdr = { 'Authorization': `Bearer ${config.agentToken}` };

  //  Stale-while-revalidate: render cached data instantly 
  const cachedDash = _apiCache.get('dashboard');
  if (cachedDash && !force) _applyDashboardData(cachedDash.data);
  const cachedJobs = _apiCache.get('jobs');
  if (cachedJobs && !force) {
    allFetchedJobs = cachedJobs.data.jobs || [];
    updatePillCounts();
    applyDashboardFilter();
  }

  //  Fetch fresh data in background (or immediately if forced) 
  try {
    const [dashData, jobsData] = await Promise.all([
      apiFetch('dashboard', `${config.serverUrl}/api/vendor/dashboard`,    { headers: hdr }, CACHE_TTL.dashboard, force),
      apiFetch('jobs',      `${config.serverUrl}/api/vendor/jobs?limit=50`, { headers: hdr }, CACHE_TTL.jobs,      force)
    ]);
    _applyDashboardData(dashData);
    allFetchedJobs = jobsData.jobs || [];
    updatePillCounts();
    applyDashboardFilter();
    const subscriptionPageActive = document.getElementById('page-subscription')?.classList.contains('active');
    if (subscriptionPageActive || Date.now() - _lastSubscriptionFetch > 60000) {
      loadSubscriptionFromServer(force && subscriptionPageActive);
    }

    // Pre-cache up to 3 active QUEUED jobs in background in case a WS arrival was missed
    const queuedToPrefetch = allFetchedJobs
      .filter(j => (j.status || '').toUpperCase() === 'QUEUED' && !_preArriveDone.has(j.jobId) && !_preArriveInFlight.has(j.jobId))
      .slice(0, 3);
    queuedToPrefetch.forEach(j => preArriveCacheJob(j.jobId));
  } catch (err) {
    console.error('Dashboard refresh failed:', err);
  }
}

/** Apply dashboard API response to the DOM */
function _applyDashboardData(data) {
  if (!data || !data.stats) return;
  const s = data.stats;
  document.getElementById('stat-today-orders').innerText   = s.todayOrders         ?? 0;
  document.getElementById('stat-pending-jobs').innerText   = s.pendingJobs         ?? 0;
  document.getElementById('stat-completed-jobs').innerText = s.completedTodayJobs  ?? 0;
  document.getElementById('stat-today-revenue').innerText  = `${s.revenueTodayRupees ?? '0.00'}`;
  if (data.shop && data.shop.name) {
    config.shopName = data.shop.name;
    document.getElementById('sidebar-shop-name').innerText = data.shop.name;
  }
  if (data.subscription) {
    const sub = data.subscription;
    const sidebarQuotaText = document.getElementById('sidebar-quota-text');
    if (sidebarQuotaText) {
      const limitStr = sub.monthlyOrderLimit >= 999999 ? 'Unl.' : sub.monthlyOrderLimit;
      sidebarQuotaText.textContent = `${sub.ordersThisMonth || 0} / ${limitStr}`;
      const pct = sub.usagePercent || 0;
      if (pct >= 100) sidebarQuotaText.style.color = '#dc2626';
      else if (pct >= 80) sidebarQuotaText.style.color = '#d97706';
      else sidebarQuotaText.style.color = '#2563eb';
    }
  }
}

function updatePillCounts() {
  const allCount       = allFetchedJobs.length;
  const activeCount    = allFetchedJobs.filter(j => ['QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED', 'PRINTING'].includes((j.status || '').toUpperCase())).length;
  const completedCount = allFetchedJobs.filter(j => (j.status || '').toUpperCase() === 'COMPLETED').length;
  const failedCount    = allFetchedJobs.filter(j => ['FAILED', 'REJECTED'].includes((j.status || '').toUpperCase())).length;
  const cancelledCount = allFetchedJobs.filter(j => (j.status || '').toUpperCase() === 'CANCELLED').length;

  document.getElementById('pill-count-all').innerText       = allCount;
  document.getElementById('pill-count-active').innerText    = activeCount;
  document.getElementById('pill-count-completed').innerText = completedCount;
  document.getElementById('pill-count-failed').innerText    = failedCount;
  document.getElementById('pill-count-cancelled').innerText = cancelledCount;
}

function setDashboardFilter(filter) {
  currentFilter = filter;

  // Update pills active class
  document.querySelectorAll('.filter-pill').forEach(pill => {
    if (pill.getAttribute('data-filter') === filter) pill.classList.add('active');
    else pill.classList.remove('active');
  });

  // Sync dropdown
  const filterSelect = document.getElementById('dash-job-filter-select');
  if (filterSelect && filterSelect.value !== filter) filterSelect.value = filter;

  applyDashboardFilter();
}

function applyDashboardFilter() {
  let filtered = allFetchedJobs;

  if (currentFilter === 'active') {
    filtered = filtered.filter(j => ['QUEUED', 'DOWNLOADING', 'PRINT_SUBMITTED', 'PRINTING'].includes((j.status || '').toUpperCase()));
  } else if (currentFilter === 'completed') {
    filtered = filtered.filter(j => (j.status || '').toUpperCase() === 'COMPLETED');
  } else if (currentFilter === 'failed') {
    filtered = filtered.filter(j => ['FAILED', 'REJECTED'].includes((j.status || '').toUpperCase()));
  } else if (currentFilter === 'cancelled') {
    filtered = filtered.filter(j => (j.status || '').toUpperCase() === 'CANCELLED');
  }

  if (currentSearchQuery) {
    filtered = filtered.filter(j => {
      const o = j.order || {};
      const cName = (o.customerName || '').toLowerCase();
      const cPhone = (o.customerPhone || '').toLowerCase();
      const fNames = (o.files || []).map(f => (f.originalFilename || '').toLowerCase()).join(' ');
      const jid = (j.jobId || '').toLowerCase();
      return cName.includes(currentSearchQuery) || cPhone.includes(currentSearchQuery) || fNames.includes(currentSearchQuery) || jid.includes(currentSearchQuery);
    });
  }

  renderDashboardTable(filtered);
}

function renderDashboardTable(jobs) {
  const tbody = document.getElementById('dashboard-jobs-tbody');
  const emptyState = document.getElementById('dash-empty-state');
  const table = document.getElementById('dash-table');

  if (!jobs || jobs.length === 0) {
    tbody.innerHTML = '';
    table.style.display = 'none';
    emptyState.style.display = 'flex';
    return;
  }

  table.style.display = 'table';
  emptyState.style.display = 'none';

  tbody.innerHTML = jobs.map((j) => {
    const o   = j.order || {};
    const pickupCode = o.pickupCode || j.pickupCode || (j.orderId ? '#' + j.orderId.slice(-4).toUpperCase() : (j.jobId ? '#' + j.jobId.slice(-4).toUpperCase() : '-'));
    const customerDisplay = buildCustomerDisplay(o);
    const documentName    = buildDocumentDisplay(o);
    const pageCount       = (o.files || []).reduce((acc, f) => acc + (f.pageCount || 1), 0);
    const optsDisplay     = buildOptsDisplay(o);
    const amt  = o.amountRupees ? `${o.amountRupees}` : '-';
    const time = j.createdAt ? new Date(j.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '-';
    const st   = (j.status || '').toLowerCase();
    const canAct = !['completed', 'rejected', 'cancelled'].includes(st);

    return `<tr>
      <td style="width:85px;"><span class="pickup-badge">${escHtml(pickupCode)}</span></td>
      <td style="width:140px;">${customerDisplay}</td>
      <td style="min-width:160px;max-width:260px;">${documentName}</td>
      <td style="width:55px;text-align:center;font-weight:700;">${pageCount}</td>
      <td style="width:130px;">${optsDisplay}</td>
      <td style="width:75px;text-align:right;"><strong>${amt}</strong></td>
      <td style="width:95px;text-align:center;">${statusBadgeHtml(j.status)}</td>
      <td style="width:75px;text-align:center;font-size:11px;color:var(--text-dim);">${time}</td>
      <td style="text-align:right;white-space:nowrap;min-width:165px;">
        <button class="btn btn-secondary btn-xs" onclick="openJobModal('${j.jobId}')">View</button>
        ${st === 'completed' 
          ? `<button class="btn btn-secondary btn-xs" style="margin-left:2px;" onclick="printJobRow('${j.jobId}')">Reprint</button>` 
          : `<button class="btn btn-primary btn-xs" onclick="printJobRow('${j.jobId}')">Print</button>
             <button class="btn btn-xs" style="background:#059669;color:#ffffff;border:none;margin-left:2px;display:inline-flex;align-items:center;gap:4px;" onclick="completeJobRow('${j.jobId}')" title="Mark completed">
               <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>
               Done
             </button>`
        }
        ${canAct ? `<button class="btn btn-danger btn-xs" onclick="openRejectModal('${j.jobId}')">Reject</button>` : ''}
      </td>
    </tr>`;
  }).join('');
}

//  Build Display Helpers 
function buildCustomerDisplay(o) {
  if (!o) return '<span style="color:var(--text-dim)">-</span>';
  const name  = o.customerName  ? `<div style="font-weight:700;color:#0f172a;">${escHtml(o.customerName)}</div>` : '<div style="font-weight:600;color:#64748b;">Walk-in</div>';
  const phone = o.customerPhone ? `<div style="font-size:11px;color:var(--text-dim);">${escHtml(o.customerPhone)}</div>` : '';
  const note  = o.customerNote  ? `<div style="font-size:10.5px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:4px;padding:1px 5px;margin-top:2px;max-width:165px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escHtml(o.customerNote)}">Note: ${escHtml(o.customerNote)}</div>` : '';
  return name + phone + note;
}

function buildDocumentDisplay(o) {
  if (!o || !o.files || o.files.length === 0) return '<span style="color:var(--text-dim)">-</span>';
  const first = o.files[0];
  const name = escHtml(first.originalFilename || 'Document');
  const extra = o.files.length > 1 ? ` <span style="font-size:10.5px;color:#2563eb;font-weight:600;">+${o.files.length - 1} more</span>` : '';
  return `<div style="font-weight:600;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${name}${extra}</div>`;
}

function normalizePagesPerSheet(value) {
  const n = Math.floor(Number(value) || 1);
  return n === 2 || n === 4 ? n : 1;
}

function isPdfJobFile(f) {
  return !isImageJobFile(f) && (f?.mimeType?.includes('pdf') || /\.pdf$/i.test(f?.originalFilename || ''));
}

function isImageJobFile(f) {
  return f?.mimeType?.includes('image') || /\.(jpe?g|png|webp|bmp|jfif)$/i.test(f?.originalFilename || '');
}

function buildOptsDisplay(o) {
  if (!o) return '-';
  const tags = [];
  if (o.colorMode)      tags.push(o.colorMode === 'color' ? ' Color' : ' B&W');
  if (o.copies > 1)     tags.push(`${o.copies}`);
  if (o.duplexMode && o.duplexMode !== 'simplex') tags.push('2-sided');
  const pagesPerSheet = normalizePagesPerSheet(o.pagesPerSheet);
  if (pagesPerSheet > 1) tags.push(pagesPerSheet === 2 ? '2-on-1' : `${pagesPerSheet}-up`);
  if (o.orientation)    tags.push(o.orientation);
  if (o.pageRange)      tags.push(` p.${o.pageRange}`);
  return `<div class="opts-pill">${tags.map(t => `<span class="opt-tag">${t}</span>`).join('')}</div>`;
}

//  Job Detail Modal (Instant Render — Zero Blocking PowerShell / Network Waits)
window._cachedPrintersList = window._cachedPrintersList || [];

window.openJobModal = async function(jobId) {
  currentJobModalId = jobId;
  document.getElementById('job-modal').classList.add('active');

  try {
    const hdr = { 'Authorization': `Bearer ${config.agentToken}` };

    // 1. Find job instantaneously from live memory list or cache first
    let job = allFetchedJobs.find(j => j.jobId === jobId) || null;
    if (!job) {
      const cachedJobs = _apiCache.get('jobs');
      if (cachedJobs) job = (cachedJobs.data.jobs || []).find(j => j.jobId === jobId);
    }

    if (!job) {
      document.getElementById('job-modal-content').innerHTML = '<div style="text-align:center;padding:32px;color:var(--text-dim);">Loading job specifications...</div>';
      document.getElementById('job-modal-actions').innerHTML = '';
      const data = await apiFetch('jobs', `${config.serverUrl}/api/vendor/jobs?limit=50`, { headers: hdr }, CACHE_TTL.jobs);
      job = (data.jobs || []).find(j => j.jobId === jobId);
    }
    if (!job) throw new Error('Job not found');

    // Use cached printers list immediately (refresh quietly in background if empty)
    const printersList = Array.isArray(window._cachedPrintersList) ? window._cachedPrintersList : [];
    if (printersList.length === 0) {
      loadPrinters().then(() => {
        const sel = document.getElementById(`override-printer-${jobId}`);
        if (sel && Array.isArray(window._cachedPrintersList) && window._cachedPrintersList.length) {
          const curVal = window.jobOverrides?.[jobId]?.printerName || config.printerName || '';
          sel.innerHTML = [
            `<option value="">(Windows Default${config.printerName ? ' · Active: ' + escHtml(config.printerName) : ''})</option>`,
            ...window._cachedPrintersList.map(p => `<option value="${escHtml(p.name)}" ${curVal === p.name ? 'selected' : ''}>${escHtml(p.displayName || p.name)}${p.status ? ' (' + escHtml(p.status) + ')' : ''}</option>`)
          ].join('');
        }
      }).catch(() => {});
    }

    // Grab any already-cached download URLs without awaiting network first
    const cachedDl = _apiCache.get(`dlurl:${jobId}`);
    let downloadUrls = (cachedDl && cachedDl.data && Array.isArray(cachedDl.data.files)) ? cachedDl.data.files : [];

    const o   = job.order || {};
    const pickupCode = o.pickupCode || job.pickupCode || (job.orderId ? '#' + job.orderId.slice(-4).toUpperCase() : (job.jobId ? '#' + job.jobId.slice(-4).toUpperCase() : '-'));
    const st  = (job.status || '').toLowerCase();
    const canAct = !['completed', 'rejected', 'cancelled'].includes(st);

    window.jobOverrides = window.jobOverrides || {};
    window.fileOverrides = window.fileOverrides || {};
    window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
    window.fileOverrides[jobId] = window.fileOverrides[jobId] || {};

    const ov = window.jobOverrides[jobId];
    if (ov.printerName === undefined) ov.printerName = config.printerName || '';
    if (!ov.paperSize) ov.paperSize = 'A4';
    if (!ov.fitMode) ov.fitMode = 'fit';
    if (ov.autoEnhance === undefined) ov.autoEnhance = config.autoEnhance !== false;
    if (!ov.colorMode) ov.colorMode = o.colorMode || 'monochrome';
    if (ov.stampPaperMode === undefined) ov.stampPaperMode = Boolean(o.stampPaperMode);
    if (!ov.duplexMode) ov.duplexMode = o.duplexMode || 'simplex';
    if (!ov.orientation) ov.orientation = o.orientation || 'portrait';
    if (ov.pagesPerSheet === undefined) ov.pagesPerSheet = normalizePagesPerSheet(o.pagesPerSheet || 1);
    if (ov.globalCopies === undefined) ov.globalCopies = o.copies || 1;

    const activeColor   = ov.colorMode;
    const activeStamp   = ov.stampPaperMode;
    const activeDuplex  = ov.duplexMode;
    const activeLayout  = normalizePagesPerSheet(ov.pagesPerSheet);
    const activeOrientation = ov.orientation === 'landscape' ? 'landscape' : 'portrait';
    const activePrinter = ov.printerName;
    const activePaper   = ov.paperSize;
    const activeFit     = ov.fitMode;
    const activeEnhance = ov.autoEnhance;
    const activeCopies  = ov.globalCopies;

    const files = o.files || [];
    files.forEach((f, idx) => {
      if (!window.fileOverrides[jobId][idx]) {
        window.fileOverrides[jobId][idx] = {
          colorMode: f.colorMode || activeColor || 'monochrome',
          copies: f.copies || o.copies || 1,
          pageRange: f.pageRange || '',
          pagesPerSheet: activeLayout > 1 ? activeLayout : normalizePagesPerSheet(f.pagesPerSheet || 1)
        };
      } else if (activeLayout > 1) {
        window.fileOverrides[jobId][idx].pagesPerSheet = activeLayout;
      }
    });
    window.vendorMergeOpts = window.vendorMergeOpts || {};
    window.vendorMergeOpts[jobId] = window.vendorMergeOpts[jobId] || {
      orientation: 'portrait',
      marginPt: 20,
      drawBorder: false
    };
    const vmo = window.vendorMergeOpts[jobId];

    const printerOptionsHtml = [
      `<option value="">(Windows Default${config.printerName ? ' · Active: ' + escHtml(config.printerName) : ''})</option>`,
      ...printersList.map(p => {
        const sel = activePrinter === p.name ? 'selected' : '';
        return `<option value="${escHtml(p.name)}" ${sel}>${escHtml(p.displayName || p.name)}${p.status ? ' (' + escHtml(p.status) + ')' : ''}</option>`;
      })
    ].join('');

    const content = `
      <div style="display:grid;grid-template-columns:450px 1fr;gap:18px;height:100%;min-height:0;overflow:hidden;">
        <!-- LEFT PANE: Summary, Full Print Configuration & Merge (compact fit, no scroll needed on desktop) -->
        <div style="overflow-y:auto;padding-right:4px;display:flex;flex-direction:column;gap:8px;min-height:0;">
          <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:8px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px;">
            <div>
              <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#1e40af;letter-spacing:0.5px;">Pickup Code</div>
              <div style="font-size:11px;color:#3b82f6;margin-top:1px;">Customer · ${escHtml(o.customerName || 'Walk-in')}${o.customerPhone ? ' (' + escHtml(o.customerPhone) + ')' : ''}</div>
            </div>
            <div class="pickup-badge" style="font-size:18px;padding:5px 12px;border-radius:8px;background:#ffffff;box-shadow:0 1px 3px rgba(37,99,235,0.15);">${escHtml(pickupCode)}</div>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;">
            <div class="job-detail-item" style="padding:7px 9px;">
              <div class="job-detail-label" style="font-size:9.5px;">Counter Total</div>
              <div class="job-detail-value" style="font-size:13px;color:#059669;">Rs. ${o.amountRupees || '0.00'}</div>
            </div>
            <div class="job-detail-item" style="padding:7px 9px;">
              <div class="job-detail-label" style="font-size:9.5px;">Status</div>
              <div class="job-detail-value" style="font-size:11.5px;">${statusBadgeHtml(job.status)}</div>
            </div>
            <div class="job-detail-item" style="padding:7px 9px;">
              <div class="job-detail-label" style="font-size:9.5px;">Job Ref</div>
              <div class="job-detail-value" style="font-family:monospace;font-size:11px;">#${escHtml((job.jobId || '').substring(0, 8))} · ${files.length}f</div>
            </div>
          </div>
          ${o.customerNote ? `<div style="background:#fffbeb;border:1px solid #fde68a;color:#92400e;font-size:11.5px;padding:6px 10px;border-radius:8px;line-height:1.35;"><strong>Customer Note:</strong> ${escHtml(o.customerNote)}</div>` : ''}
          ${job.failureReason ? `<div style="background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;font-size:11px;padding:5px 8px;border-radius:7px;">${escHtml(job.failureReason)}</div>` : ''}

          <!-- Full Printer & Print Settings Card -->
          <div style="background:#f8fafc;border:1px solid var(--border);border-radius:10px;padding:9px 11px;">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
              <div style="font-size:10.5px;font-weight:800;color:#0f172a;text-transform:uppercase;letter-spacing:0.4px;">Full Print Settings</div>
              <select id="override-printer-${jobId}" onchange="setJobPrinter('${jobId}', this.value)" class="form-select" style="width:230px;font-size:11.5px;padding:3px 7px;">
                ${printerOptionsHtml}
              </select>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;margin-bottom:6px;">
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">Paper Size</div>
                <select id="override-paper-${jobId}" onchange="setJobPaperSize('${jobId}', this.value)" style="width:100%;font-size:11px;font-weight:700;border:none;background:transparent;outline:none;cursor:pointer;">
                  <option value="A4" ${activePaper === 'A4' ? 'selected' : ''}>A4 (Default)</option>
                  <option value="Letter" ${activePaper === 'Letter' ? 'selected' : ''}>Letter</option>
                  <option value="Legal" ${activePaper === 'Legal' ? 'selected' : ''}>Legal</option>
                  <option value="A3" ${activePaper === 'A3' ? 'selected' : ''}>A3</option>
                </select>
              </div>
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">Orientation</div>
                <select id="override-orientation-${jobId}" onchange="setJobOrientation('${jobId}', this.value)" style="width:100%;font-size:11px;font-weight:700;border:none;background:transparent;outline:none;cursor:pointer;">
                  <option value="portrait" ${activeOrientation === 'portrait' ? 'selected' : ''}>Portrait</option>
                  <option value="landscape" ${activeOrientation === 'landscape' ? 'selected' : ''}>Landscape</option>
                </select>
              </div>
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">Fit / Scale</div>
                <select id="override-fit-${jobId}" onchange="setJobFitMode('${jobId}', this.value)" style="width:100%;font-size:11px;font-weight:700;border:none;background:transparent;outline:none;cursor:pointer;">
                  <option value="fit" ${activeFit === 'fit' ? 'selected' : ''}>Fit Page</option>
                  <option value="shrink" ${activeFit === 'shrink' ? 'selected' : ''}>Shrink Only</option>
                  <option value="noscale" ${activeFit === 'noscale' ? 'selected' : ''}>100% Actual</option>
                </select>
              </div>
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">Print Sides</div>
                <button type="button" id="override-duplex-${jobId}" class="btn btn-xs ${activeDuplex === 'duplexlong' ? 'btn-primary' : 'btn-secondary'}" onclick="toggleJobDuplex('${jobId}')" style="width:100%;font-size:10.5px;">
                  ${activeDuplex === 'duplexlong' ? 'Both Sides' : 'Single Side'}
                </button>
              </div>
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">Pages / Sheet</div>
                <select id="override-layout-${jobId}" onchange="setJobPagesPerSheet('${jobId}', this.value)" style="width:100%;font-size:11px;font-weight:700;border:none;background:transparent;outline:none;cursor:pointer;">
                  <option value="1" ${activeLayout === 1 ? 'selected' : ''}>1 Page</option>
                  <option value="2" ${activeLayout === 2 ? 'selected' : ''}>2 Pages</option>
                  <option value="4" ${activeLayout === 4 ? 'selected' : ''}>4 Pages</option>
                </select>
              </div>
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">Stamp Margin</div>
                <button type="button" id="override-stamp-${jobId}" class="btn btn-xs ${activeStamp ? 'btn-primary' : 'btn-secondary'}" onclick="toggleJobStamp('${jobId}')" style="width:100%;font-size:10.5px;">
                  ${activeStamp ? 'Stamp (3.5")' : 'Standard'}
                </button>
              </div>
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">Photo Enhance</div>
                <button type="button" id="override-enhance-${jobId}" class="btn btn-xs ${activeEnhance ? 'btn-primary' : 'btn-secondary'}" onclick="toggleJobAutoEnhance('${jobId}')" style="width:100%;font-size:10.5px;">
                  ${activeEnhance ? 'Enhance ON' : 'Raw Photo'}
                </button>
              </div>
            </div>

            <div style="display:grid;grid-template-columns:1.2fr 1fr;gap:6px;">
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">All Files Color</div>
                <div style="display:flex;gap:4px;">
                  <button type="button" class="btn btn-xs btn-secondary" style="flex:1;font-size:10.5px;" onclick="applyGlobalColorToJob('${jobId}', 'monochrome', ${files.length})">All B&amp;W</button>
                  <button type="button" class="btn btn-xs btn-secondary" style="flex:1;font-size:10.5px;" onclick="applyGlobalColorToJob('${jobId}', 'color', ${files.length})">All Color</button>
                </div>
              </div>
              <div style="background:#ffffff;padding:5px 7px;border-radius:7px;border:1px solid var(--border);">
                <div style="font-size:9.5px;font-weight:700;color:var(--text-muted);margin-bottom:3px;">All Files Copies</div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:4px;">
                  <button type="button" class="btn btn-xs btn-secondary" style="padding:2px 9px;" onclick="adjustJobGlobalCopies('${jobId}', -1, ${files.length})">-</button>
                  <span id="override-global-copies-${jobId}" style="font-size:12px;font-weight:800;color:#0f172a;">${activeCopies}</span>
                  <button type="button" class="btn btn-xs btn-secondary" style="padding:2px 9px;" onclick="adjustJobGlobalCopies('${jobId}', 1, ${files.length})">+</button>
                </div>
              </div>
            </div>
          </div>

          ${files.length >= 2 ? `
          <!-- Merge Selected Documents onto 1 A4 Sheet -->
          <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:9px 11px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px;">
              <div>
                <div style="font-size:10.5px;font-weight:800;color:#0f172a;text-transform:uppercase;letter-spacing:0.4px;">Merge 2-on-1 · <span id="merge-count-label-${jobId}" style="font-weight:600;color:var(--text-muted);text-transform:none;">Check 2+ docs on right</span></div>
              </div>
              <button type="button" class="btn btn-xs btn-secondary" onclick="selectAllMergeFiles('${jobId}')">Select All (${files.length})</button>
            </div>
            <div style="display:grid;grid-template-columns:repeat(3, 1fr);gap:6px;margin-bottom:7px;">
              <div style="background:#ffffff;padding:4px 6px;border-radius:6px;border:1px solid var(--border);">
                <div style="font-size:9px;font-weight:700;color:var(--text-muted);margin-bottom:2px;">Layout</div>
                <button type="button" id="vmo-orient-${jobId}" class="btn btn-xs btn-secondary" style="width:100%;font-size:10px;padding:2px;" onclick="toggleVendorMergeOption('${jobId}', 'orientation')">
                  ${vmo.orientation === 'landscape' ? 'Side-by-Side' : 'Top/Bottom'}
                </button>
              </div>
              <div style="background:#ffffff;padding:4px 6px;border-radius:6px;border:1px solid var(--border);">
                <div style="font-size:9px;font-weight:700;color:var(--text-muted);margin-bottom:2px;">Margin</div>
                <button type="button" id="vmo-margin-${jobId}" class="btn btn-xs btn-secondary" style="width:100%;font-size:10px;padding:2px;" onclick="toggleVendorMergeOption('${jobId}', 'marginPt')">
                  ${vmo.marginPt === 0 ? 'Borderless' : (vmo.marginPt <= 8 ? 'Tight' : 'Normal')}
                </button>
              </div>
              <div style="background:#ffffff;padding:4px 6px;border-radius:6px;border:1px solid var(--border);">
                <div style="font-size:9px;font-weight:700;color:var(--text-muted);margin-bottom:2px;">Cut Line</div>
                <button type="button" id="vmo-border-${jobId}" class="btn btn-xs ${vmo.drawBorder ? 'btn-primary' : 'btn-secondary'}" style="width:100%;font-size:10px;padding:2px;" onclick="toggleVendorMergeOption('${jobId}', 'drawBorder')">
                  ${vmo.drawBorder ? 'On' : 'Off'}
                </button>
              </div>
            </div>
            <div style="display:flex;gap:6px;">
              <button type="button" id="btn-merge-preview-${jobId}" class="btn btn-secondary btn-xs" style="flex:1;padding:5px;" onclick="runVendorMergeAction('${jobId}', 'preview')">
                Preview Merge
              </button>
              <button type="button" id="btn-merge-print-${jobId}" class="btn btn-primary btn-xs" style="flex:1;padding:5px;" onclick="runVendorMergeAction('${jobId}', 'print')">
                Print Merged
              </button>
            </div>
          </div>` : ''}
        </div>

        <!-- RIGHT PANE: Scrollable Document List with Instant Preview & Per-File Overrides -->
        <div style="overflow-y:auto;padding-left:16px;border-left:1px solid #e2e8f0;padding-right:6px;display:flex;flex-direction:column;min-height:0;">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;position:sticky;top:0;background:#ffffff;padding-bottom:6px;z-index:2;border-bottom:1px solid #f1f5f9;">
            <div class="job-detail-label" style="margin:0;">Documents (${files.length})</div>
            <div style="display:flex;align-items:center;gap:8px;">
              <span style="font-size:11px;color:var(--text-dim);">Click any file to preview</span>
              <button type="button" class="btn btn-secondary btn-xs" onclick="openJobReview('${jobId}')">Review All</button>
            </div>
          </div>
          <div class="files-list" style="margin-top:2px;">
            ${files.map((f, idx) => {
              const dl = downloadUrls[idx] || downloadUrls.find(d => d.originalFilename === f.originalFilename) || {};
              const fileUrl = dl.downloadUrl || '';
              const fo = window.fileOverrides[jobId][idx];
              const isImg = isImageJobFile(f);
              const isPdf = isPdfJobFile(f);
              const pageTotal = f.pageCount || 1;
              const docIcon = isImg
                ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#2563eb" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`
                : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#dc2626" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
              return `
              <div class="file-row" style="display:flex;flex-direction:column;gap:9px;padding:10px 12px;background:#ffffff;border:1px solid var(--border);border-radius:10px;margin-bottom:9px;box-shadow:0 1px 2px rgba(0,0,0,0.03);">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
                  <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1;">
                    ${files.length >= 2 ? `<input type="checkbox" class="merge-pick-cb-${jobId}" id="merge-pick-${jobId}-${idx}" data-idx="${idx}" onchange="updateVendorMergeBar('${jobId}')" style="width:16px;height:16px;cursor:pointer;accent-color:#2563eb;flex-shrink:0;" title="Select to merge onto 1 sheet" />` : ''}
                    <div id="job-file-thumb-${jobId}-${idx}" onclick="previewSpecificFile('${encodeURIComponent(fileUrl)}', '${escHtml(f.originalFilename)}', '${jobId}', ${idx})" style="cursor:pointer;display:flex;align-items:center;justify-content:center;width:42px;height:42px;background:var(--surface-subtle);border-radius:7px;border:1px solid var(--border);overflow:hidden;flex-shrink:0;" title="Click to preview">${docIcon}</div>
                    <div style="min-width:0;flex:1;">
                      <div class="file-name" style="font-weight:700;font-size:13px;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escHtml(f.originalFilename)}</div>
                      <div class="file-meta" style="font-size:11px;color:var(--text-muted);margin-top:2px;">
                        ${pageTotal} ${pageTotal === 1 ? 'page' : 'pages'} · ${formatSize(f.fileSize)}
                      </div>
                    </div>
                  </div>
                  <div style="display:flex;gap:6px;align-items:center;flex-shrink:0;">
                    <button type="button" class="btn btn-secondary btn-sm" onclick="previewSpecificFile('${encodeURIComponent(fileUrl)}', '${escHtml(f.originalFilename)}', '${jobId}', ${idx})">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-1px;margin-right:3px;"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                      View
                    </button>
                    <button type="button" class="btn btn-primary btn-sm" onclick="printSingleFileFromJob('${jobId}', ${idx})" title="Print only this document">
                      Print File
                    </button>
                  </div>
                </div>

                <!-- Per-Document Editable Settings Bar -->
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:8px;border-top:1px dashed var(--border);flex-wrap:wrap;">
                  <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                    <button type="button" id="file-color-${jobId}-${idx}" class="btn btn-xs ${fo.colorMode === 'color' ? 'btn-primary' : 'btn-secondary'}" onclick="toggleFileOverrideColor('${jobId}', ${idx})">
                      ${fo.colorMode === 'color' ? 'Full Color' : 'B&amp;W'}
                    </button>
                    <div style="display:flex;align-items:center;gap:4px;background:#f8fafc;border:1px solid var(--border);border-radius:6px;padding:2px 6px;">
                      <button type="button" class="btn btn-secondary btn-xs" style="padding:1px 7px;" onclick="adjustFileOverrideCopies('${jobId}', ${idx}, -1)">-</button>
                      <span id="file-copies-${jobId}-${idx}" style="font-size:11.5px;font-weight:700;min-width:44px;text-align:center;">${fo.copies} ${fo.copies === 1 ? 'copy' : 'copies'}</span>
                      <button type="button" class="btn btn-secondary btn-xs" style="padding:1px 7px;" onclick="adjustFileOverrideCopies('${jobId}', ${idx}, 1)">+</button>
                    </div>
                    ${isPdf && pageTotal > 1 ? `
                    <select id="file-pages-${jobId}-${idx}" data-file-idx="${idx}" onchange="setFileOverridePagesPerSheet('${jobId}', ${idx}, this.value)" class="form-select" style="width:104px;font-size:11px;padding:3px 6px;" ${activeLayout > 1 ? 'disabled title="Job Pages / Sheet is active"' : ''}>
                      <option value="1" ${normalizePagesPerSheet(fo.pagesPerSheet) === 1 ? 'selected' : ''}>1 / sheet</option>
                      <option value="2" ${normalizePagesPerSheet(fo.pagesPerSheet) === 2 ? 'selected' : ''}>2 / sheet</option>
                      <option value="4" ${normalizePagesPerSheet(fo.pagesPerSheet) === 4 ? 'selected' : ''}>4 / sheet</option>
                    </select>` : ''}
                  </div>
                  ${isPdf && pageTotal > 1 ? `
                  <div style="display:flex;align-items:center;gap:6px;">
                    <span style="font-size:11px;font-weight:600;color:var(--text-muted);">Pages:</span>
                    <input type="text" value="${escHtml(fo.pageRange || '')}" placeholder="All (${pageTotal})" oninput="setFileOverrideRange('${jobId}', ${idx}, this.value)" style="width:92px;font-size:11.5px;padding:3px 7px;border:1px solid var(--border);border-radius:6px;" />
                  </div>` : ''}
                </div>
              </div>`;
            }).join('')}
          </div>
        </div>
      </div>
    `;

    document.getElementById('job-modal-content').innerHTML = content;

    const actionsHtml = canAct ? `
      <button class="btn btn-primary" onclick="printJobRow('${jobId}');closeJobModal();">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
        Print All (${files.length})
      </button>
      <button class="btn" style="background:#059669;color:#ffffff;border:none;display:inline-flex;align-items:center;gap:6px;" onclick="completeJobRow('${jobId}');closeJobModal();" title="Mark print completed and ready">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
        Mark Done
      </button>
      <button class="btn btn-danger" onclick="closeJobModal();openRejectModal('${jobId}')">
        Reject Job
      </button>
    ` : `
      <button class="btn btn-secondary" onclick="printJobRow('${jobId}');closeJobModal();">
        Reprint All
      </button>
      <span style="color:var(--text-dim);font-size:12.5px;margin-left:8px;">Job is ${job.status}</span>
    `;

    document.getElementById('job-modal-actions').innerHTML = actionsHtml;

    // Non-blocking: fetch download URLs if not yet cached, then pre-cache & load thumbnails cleanly
    if (downloadUrls.length > 0) {
      _precacheJobFiles(jobId, files, downloadUrls);
    } else {
      _getJobDownloadMeta(jobId, false, true).then((dlMeta) => {
        const freshUrls = dlMeta?.files || [];
        if (freshUrls.length > 0) _precacheJobFiles(jobId, files, freshUrls);
      }).catch(() => {});
    }
  } catch (err) {
    document.getElementById('job-modal-content').innerHTML = `<div style="color:var(--red);padding:20px;">${err.message}</div>`;
  }
};

// Lightweight Built-In Document Viewer State & Functions
let _viewerState = { jobId: null, index: 0, fileUrl: '', localFileUrl: '', targetPath: '', filename: '', ext: '', zoom: 1, rotation: 0, reviewFiles: null };

async function _precacheJobFiles(jobId, files, downloadUrls) {
  if (!window.electronAPI?.cacheJobFile) return;
  for (let idx = 0; idx < files.length; idx++) {
    const f = files[idx];
    const dl = downloadUrls[idx] || downloadUrls.find(d => d.originalFilename === f.originalFilename) || {};
    if (!dl.downloadUrl) continue;
    window.electronAPI.cacheJobFile({
      fileUrl: dl.downloadUrl,
      filename: f.originalFilename,
      jobId,
      index: idx
    }).then((res) => {
      if (res && res.success && res.localFileUrl) {
        const isImg = /\.(jpe?g|png|webp|bmp|gif|jfif)$/i.test(res.ext || '');
        if (isImg) {
          const thumbEl = document.getElementById(`job-file-thumb-${jobId}-${idx}`);
          if (thumbEl) {
            thumbEl.innerHTML = `<img src="${res.localFileUrl}" style="width:100%;height:100%;object-fit:cover;" alt="preview" />`;
          }
        } else if ((res.ext || '').toLowerCase() === '.pdf') {
          const thumbEl = document.getElementById(`job-file-thumb-${jobId}-${idx}`);
          const pageLabel = f.pageCount > 1 ? `<div style="font-size:8.5px;font-weight:800;color:#7f1d1d;margin-top:2px;">${f.pageCount}p</div>` : '';
          if (thumbEl) {
            thumbEl.innerHTML = `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;background:#fef2f2;color:#b91c1c;font-size:10px;font-weight:800;">PDF${pageLabel}</div>`;
          }
        }
      }
    }).catch(() => {});
  }
}

function _applyViewerTransform() {
  const img = document.getElementById('doc-viewer-img');
  const pdf = document.getElementById('doc-viewer-pdf');
  const lbl = document.getElementById('doc-viewer-zoom-label');
  const posEl = document.getElementById('doc-viewer-file-pos');
  const prevBtn = document.getElementById('doc-viewer-prev-btn');
  const nextBtn = document.getElementById('doc-viewer-next-btn');
  const rotateBtn = document.getElementById('doc-viewer-rotate-btn');
  const zoom = Number(_viewerState.zoom) || 1;

  if (img && img.style.display !== 'none') {
    img.style.transform = `scale(${zoom}) rotate(${_viewerState.rotation}deg)`;
  } else if (img) {
    img.style.transform = '';
  }

  if (pdf && pdf.style.display !== 'none') {
    pdf.style.zoom = String(zoom);
    pdf.style.transform = '';
  } else if (pdf) {
    pdf.style.zoom = '';
    pdf.style.transform = '';
  }

  if (lbl) lbl.innerText = `${Math.round(zoom * 100)}%`;

  const reviewFiles = Array.isArray(_viewerState.reviewFiles) ? _viewerState.reviewFiles : [];
  if (posEl) {
    if (reviewFiles.length > 1) {
      const pos = reviewFiles.findIndex(f => Number(f.index) === Number(_viewerState.index));
      posEl.innerText = `File ${Math.max(0, pos) + 1} of ${reviewFiles.length}`;
    } else {
      posEl.innerText = '';
    }
  }
  if (prevBtn) prevBtn.disabled = reviewFiles.length < 2;
  if (nextBtn) nextBtn.disabled = reviewFiles.length < 2;
  if (rotateBtn) rotateBtn.style.display = (img && img.style.display !== 'none') ? '' : 'none';
}

window.adjustViewerZoom = function(delta) {
  _viewerState.zoom = Math.max(0.5, Math.min(3.5, _viewerState.zoom + delta));
  _applyViewerTransform();
};

window.rotateViewerImage = function(deg) {
  _viewerState.rotation = (_viewerState.rotation + deg) % 360;
  _applyViewerTransform();
};

window.resetViewerTransform = function() {
  _viewerState.zoom = 1;
  _viewerState.rotation = 0;
  _applyViewerTransform();
};

window.stepViewerFile = async function(delta) {
  const reviewFiles = Array.isArray(_viewerState.reviewFiles) ? _viewerState.reviewFiles : [];
  if (reviewFiles.length < 2 || !_viewerState.jobId) return;
  const pos = reviewFiles.findIndex(f => Number(f.index) === Number(_viewerState.index));
  const nextPos = (Math.max(0, pos) + delta + reviewFiles.length) % reviewFiles.length;
  const next = reviewFiles[nextPos];
  if (!next) return;
  await window.previewSpecificFile(encodeURIComponent(next.url || ''), next.filename, _viewerState.jobId, next.index, reviewFiles);
};

window.openJobReview = async function(jobId) {
  try {
    const meta = await _getJobDownloadMeta(jobId);
    const files = meta?.files || [];
    if (!files.length) {
      showToast('No files available to review for this job', 'error');
      return;
    }
    const reviewFiles = files.map((f, i) => ({
      url: f.downloadUrl || '',
      filename: f.originalFilename || `Document ${i + 1}`,
      index: Number.isInteger(f.index) ? f.index : i
    }));
    const first = reviewFiles[0];
    await window.previewSpecificFile(encodeURIComponent(first.url), first.filename, jobId, first.index, reviewFiles);
  } catch (err) {
    showToast(`Review failed: ${err.message}`, 'error');
  }
};

window.closeDocViewer = function() {
  document.getElementById('doc-viewer-modal').classList.remove('active');
  const pdfEl = document.getElementById('doc-viewer-pdf');
  const imgEl = document.getElementById('doc-viewer-img');
  const fbTitle = document.getElementById('doc-viewer-fallback-title');
  const fbDesc = document.getElementById('doc-viewer-fallback-desc');
  if (pdfEl) { pdfEl.src = 'about:blank'; pdfEl.style.display = 'none'; pdfEl.style.zoom = ''; pdfEl.style.transform = ''; }
  if (imgEl) { imgEl.src = ''; imgEl.style.display = 'none'; imgEl.style.transform = ''; }
  _viewerState.reviewFiles = null;
  _applyViewerTransform();
  if (fbTitle) fbTitle.innerText = 'Preview not available inline for this format';
  if (fbDesc) fbDesc.innerText = 'Open safely in fast PDF reader or browser to view this document without slowing down the print station.';
};

window.openViewerFileInBrowser = async function() {
  if (!_viewerState.fileUrl && !_viewerState.targetPath && !_viewerState.jobId) return;
  try {
    if (_viewerState.targetPath) {
      await window.electronAPI.previewJob({
        targetPath: _viewerState.targetPath,
        fileUrl: _viewerState.fileUrl,
        filename: _viewerState.filename,
        jobId: _viewerState.jobId,
        index: _viewerState.index
      });
    } else if (_viewerState.isMerged && _viewerState.localFileUrl) {
      await window.electronAPI.openExternal(_viewerState.localFileUrl);
    } else if (_viewerState.fileUrl && (_viewerState.fileUrl.startsWith('http://') || _viewerState.fileUrl.startsWith('https://'))) {
      await window.electronAPI.openExternal(_viewerState.fileUrl);
    } else {
      const meta = await _getJobDownloadMeta(_viewerState.jobId, true, true);
      const dl = (meta?.files || [])[_viewerState.index] || {};
      await window.electronAPI.previewJob({
        fileUrl: dl.downloadUrl || _viewerState.fileUrl,
        filename: _viewerState.filename,
        jobId: _viewerState.jobId,
        index: _viewerState.index
      });
    }
  } catch (err) {
    showToast(`Could not open externally: ${err.message}`, 'error');
  }
};

window.printCurrentViewerFile = async function() {
  if (_viewerState.isMerged && _viewerState.jobId) {
    await runVendorMergeAction(_viewerState.jobId, 'print');
  } else if (_viewerState.jobId !== null && _viewerState.index !== undefined) {
    await printSingleFileFromJob(_viewerState.jobId, _viewerState.index);
  }
};

const LARGE_PDF_INLINE_LIMIT_BYTES = 10 * 1024 * 1024; // >10 MB PDFs open via SumatraPDF to prevent renderer lag/crash

window.previewSpecificFile = async function(encodedUrl, filename, jobId, index, reviewFiles = null) {
  let fileUrl = decodeURIComponent(encodedUrl || '');
  const safeIndex = index ?? 0;

  const modal = document.getElementById('doc-viewer-modal');
  const titleEl = document.getElementById('doc-viewer-title');
  const badgeEl = document.getElementById('doc-viewer-badge');
  const loadingEl = document.getElementById('doc-viewer-loading');
  const imgEl = document.getElementById('doc-viewer-img');
  const pdfEl = document.getElementById('doc-viewer-pdf');
  const fallbackEl = document.getElementById('doc-viewer-fallback');
  const fbTitleEl = document.getElementById('doc-viewer-fallback-title');
  const fbDescEl = document.getElementById('doc-viewer-fallback-desc');
  const toolbarEl = document.getElementById('doc-viewer-img-toolbar');

  _viewerState = {
    jobId,
    index: safeIndex,
    fileUrl,
    localFileUrl: '',
    targetPath: '',
    filename: filename || 'Document',
    ext: '',
    zoom: 1,
    rotation: 0,
    reviewFiles: Array.isArray(reviewFiles) ? reviewFiles : null
  };
  _applyViewerTransform();

  if (titleEl) titleEl.innerText = filename || 'Document Preview';
  if (loadingEl) loadingEl.style.display = 'block';
  if (imgEl) { imgEl.style.display = 'none'; imgEl.src = ''; imgEl.style.transform = ''; }
  if (pdfEl) { pdfEl.style.display = 'none'; pdfEl.src = 'about:blank'; pdfEl.style.zoom = ''; pdfEl.style.transform = ''; }
  if (fallbackEl) fallbackEl.style.display = 'none';
  if (toolbarEl) toolbarEl.style.display = 'none';
  modal.classList.add('active');

  try {
    // 1. Check local cache first (works even if fileUrl is empty or expired)
    let res = await window.electronAPI.cacheJobFile({ fileUrl, filename, jobId, index: safeIndex });

    // 2. If not cached and URL missing or expired, fetch a fresh presigned URL automatically & retry
    if ((!res || !res.success) && jobId) {
      const meta = await _getJobDownloadMeta(jobId, true, true);
      const freshFile = (meta?.files || [])[safeIndex] || (meta?.files || []).find(d => d.originalFilename === filename) || {};
      if (freshFile.downloadUrl) {
        fileUrl = freshFile.downloadUrl;
        _viewerState.fileUrl = fileUrl;
        res = await window.electronAPI.cacheJobFile({ fileUrl, filename, jobId, index: safeIndex });
      }
    }

    if (!res || !res.success) {
      throw new Error(res?.error || 'Could not load preview');
    }
    _viewerState.localFileUrl = res.localFileUrl;
    _viewerState.targetPath = res.targetPath;
    _viewerState.ext = res.ext || '';

    const ext = (res.ext || '').toLowerCase();
    const fileSize = Number(res.fileSize || 0);
    if (badgeEl) badgeEl.innerText = ext.replace('.', '').toUpperCase() || 'FILE';
    if (loadingEl) loadingEl.style.display = 'none';

    if (/\.(jpe?g|png|webp|bmp|gif|jfif)$/i.test(ext)) {
      imgEl.src = res.localFileUrl;
      imgEl.style.display = 'block';
      toolbarEl.style.display = 'flex';
      _applyViewerTransform();
    } else if (ext === '.pdf') {
      if (fileSize > LARGE_PDF_INLINE_LIMIT_BYTES) {
        // Large PDF (>10 MB): open safely in lightweight SumatraPDF so Electron never freezes or crashes
        if (fbTitleEl) fbTitleEl.innerText = `Large PDF (${formatSize(fileSize)}) — Opened in Fast Reader`;
        if (fbDescEl) fbDescEl.innerText = 'Opened externally in SumatraPDF to keep the print queue smooth and prevent memory spikes.';
        fallbackEl.style.display = 'block';
        window.electronAPI.previewJob({ targetPath: res.targetPath, filename, jobId, index: safeIndex }).catch(() => {});
      } else {
        pdfEl.src = `${res.localFileUrl}#toolbar=1&navpanes=0&view=FitH`;
        pdfEl.style.display = 'block';
        pdfEl.style.width = '100%';
        pdfEl.style.height = '100%';
        toolbarEl.style.display = 'flex';
        _applyViewerTransform();
      }
    } else {
      if (fbTitleEl) fbTitleEl.innerText = 'Preview not available inline for this format';
      if (fbDescEl) fbDescEl.innerText = 'Click Open in Browser / Reader below to view this document safely.';
      fallbackEl.style.display = 'block';
    }
  } catch (err) {
    if (loadingEl) loadingEl.style.display = 'none';
    if (fbTitleEl) fbTitleEl.innerText = 'Document could not be previewed inline';
    if (fbDescEl) fbDescEl.innerText = err.message || 'Try printing or opening externally.';
    if (fallbackEl) fallbackEl.style.display = 'block';
    showToast(`Preview notice: ${err.message}`, 'error');
  }
};

window.closeJobModal = function() {
  document.getElementById('job-modal').classList.remove('active');
  currentJobModalId = null;
};

function printOptTag(label, value) {
  return `<div style="background:#ffffff;border:1px solid var(--border);border-radius:6px;padding:6px 10px;">
    <div style="font-size:10px;color:var(--text-dim);margin-bottom:2px;">${label}</div>
    <div style="font-size:12.5px;font-weight:700;color:#0f172a;">${value}</div>
  </div>`;
}

function sideName(mode) {
  if (mode === 'duplexlong')  return '2-Sided (Long)';
  if (mode === 'duplexshort') return '2-Sided (Short)';
  return 'Single-Sided';
}

function formatSize(bytes) {
  if (!bytes) return '?';
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

//  Reject Modal 
window.openRejectModal = function(jobId) {
  currentRejectJobId = jobId;
  document.getElementById('reject-reason-input').value = '';
  document.getElementById('reject-modal').classList.add('active');
};

window.closeRejectModal = function() {
  document.getElementById('reject-modal').classList.remove('active');
  currentRejectJobId = null;
};

async function confirmReject() {
  if (!currentRejectJobId) return;
  const reason = document.getElementById('reject-reason-input').value.trim() || 'Rejected by vendor';
  const btn = document.getElementById('confirm-reject-btn');
  btn.disabled = true;
  btn.innerText = 'Rejecting...';

  try {
    const res = await fetch(`${config.serverUrl}/api/vendor/jobs/${currentRejectJobId}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${config.agentToken}` },
      body: JSON.stringify({ reason })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Server error');

    closeRejectModal();
    showToast(`[REJECTED] Job #${currentRejectJobId.substring(0, 8)} rejected.`, 'error');
    logPrinterActivity(`Job #${currentRejectJobId.substring(0, 8)} rejected`, 'orange');
    invalidateCache('jobs', 'dashboard');
    refreshDashboard(true);
    const jobPage = document.getElementById('page-jobs');
    if (jobPage && jobPage.classList.contains('active')) loadAllJobs();
  } catch (err) {
    alert(`Reject failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.innerText = 'Confirm Reject';
  }
}

//  All Jobs Page 
async function loadAllJobs() {
  if (!config || !config.agentToken) return;
  const statusFilter = document.getElementById('jobs-status-filter').value;
  const cacheKey = `jobs${statusFilter ? '_' + statusFilter : ''}`;
  const hdr = { 'Authorization': `Bearer ${config.agentToken}` };
  let url = `${config.serverUrl}/api/vendor/jobs?limit=50`;
  if (statusFilter) url += `&status=${statusFilter}`;

  const tbody = document.getElementById('all-jobs-tbody');

  //  Show cached data instantly, then refresh in background 
  const cached = _apiCache.get(cacheKey) || (statusFilter ? null : _apiCache.get('jobs'));
  if (cached) {
    _renderJobsTable(tbody, cached.data.jobs || []);
  } else {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:28px;color:var(--text-dim);">Loading...</td></tr>`;
  }

  try {
    const data = await apiFetch(cacheKey, url, { headers: hdr }, CACHE_TTL.jobs);
    // Also update the shared 'jobs' key if no filter is active so openJobModal can use it
    if (!statusFilter) _apiCache.set('jobs', { data, ts: Date.now() });
    allFetchedJobs = data.jobs || [];
    updatePillCounts();
    _renderJobsTable(tbody, allFetchedJobs);
  } catch (err) {
    if (!cached) tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--red);padding:28px;">Failed: ${err.message}</td></tr>`;
  }
}

function _renderJobsTable(tbody, jobs) {
  if (!jobs || jobs.length === 0) {
    tbody.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--text-dim);padding:40px;">
      <div style="font-size:24px;margin-bottom:8px;"></div>No print jobs found</td></tr>`;
    return;
  }
  tbody.innerHTML = jobs.map(j => {
    const o   = j.order || {};
    const pickupCode = o.pickupCode || j.pickupCode || (j.orderId ? '#' + j.orderId.slice(-4).toUpperCase() : (j.jobId ? '#' + j.jobId.slice(-4).toUpperCase() : '-'));
    const jid = j.jobId ? j.jobId.substring(0, 8) : '-';
    const customerDisplay = buildCustomerDisplay(o);
    const documentName    = buildDocumentDisplay(o);
    const optsDisplay     = buildOptsDisplay(o);
    const amt  = o.amountRupees ? `${o.amountRupees}` : '-';
    const time = j.createdAt ? new Date(j.createdAt).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' }) : '-';
    const st   = (j.status || '').toLowerCase();
    const canAct = !['completed', 'rejected', 'cancelled'].includes(st);

    return `<tr>
      <td style="width:75px;"><span class="pickup-badge">${escHtml(pickupCode)}</span></td>
      <td>${customerDisplay}</td>
      <td><code style="font-size:11px;">${jid}</code></td>
      <td>${documentName}</td>
      <td>${optsDisplay}</td>
      <td>${amt}</td>
      <td>${statusBadgeHtml(j.status)}</td>
      <td style="font-size:11.5px;color:var(--text-dim);">${time}</td>
      <td style="text-align:right;white-space:nowrap;">
        <button class="btn btn-secondary btn-xs" onclick="openJobModal('${j.jobId}')">View</button>
        <button class="btn btn-secondary btn-xs" onclick="printJobRow('${j.jobId}')">Reprint</button>
        ${canAct ? `<button class="btn btn-danger btn-xs" onclick="openRejectModal('${j.jobId}')">Reject</button>` : ''}
      </td>
    </tr>`;
  }).join('');
}

//  Row Actions 
window.jobOverrides = window.jobOverrides || {};
window.fileOverrides = window.fileOverrides || {};

window.setJobPrinter = function(jobId, printerName) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  window.jobOverrides[jobId].printerName = String(printerName || '');
};

window.setJobPaperSize = function(jobId, paperSize) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  window.jobOverrides[jobId].paperSize = String(paperSize || 'A4');
};

window.setJobFitMode = function(jobId, fitMode) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  window.jobOverrides[jobId].fitMode = String(fitMode || 'fit');
};

window.toggleJobAutoEnhance = function(jobId) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  const cur = window.jobOverrides[jobId].autoEnhance !== false;
  const next = !cur;
  window.jobOverrides[jobId].autoEnhance = next;
  const btn = document.getElementById(`override-enhance-${jobId}`);
  if (btn) {
    btn.className = `btn btn-xs ${next ? 'btn-primary' : 'btn-secondary'}`;
    btn.innerText = next ? 'Enhance ON' : 'Raw Photo';
  }
};

window.applyGlobalColorToJob = function(jobId, mode, fileCount) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  window.jobOverrides[jobId].colorMode = mode;
  window.fileOverrides[jobId] = window.fileOverrides[jobId] || {};
  for (let idx = 0; idx < (fileCount || 0); idx++) {
    window.fileOverrides[jobId][idx] = window.fileOverrides[jobId][idx] || {};
    window.fileOverrides[jobId][idx].colorMode = mode;
    const btn = document.getElementById(`file-color-${jobId}-${idx}`);
    if (btn) {
      btn.className = `btn btn-xs ${mode === 'color' ? 'btn-primary' : 'btn-secondary'}`;
      btn.innerText = mode === 'color' ? 'Full Color' : 'B&W';
    }
  }
};

window.adjustJobGlobalCopies = function(jobId, delta, fileCount) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  const cur = Number(window.jobOverrides[jobId].globalCopies) || 1;
  const next = Math.max(1, Math.min(50, cur + delta));
  window.jobOverrides[jobId].globalCopies = next;
  const lbl = document.getElementById(`override-global-copies-${jobId}`);
  if (lbl) lbl.innerText = String(next);
  window.fileOverrides[jobId] = window.fileOverrides[jobId] || {};
  for (let idx = 0; idx < (fileCount || 0); idx++) {
    window.fileOverrides[jobId][idx] = window.fileOverrides[jobId][idx] || {};
    window.fileOverrides[jobId][idx].copies = next;
    const el = document.getElementById(`file-copies-${jobId}-${idx}`);
    if (el) el.innerText = `${next} ${next === 1 ? 'copy' : 'copies'}`;
  }
};

window.toggleJobDuplex = function(jobId) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  let cur = window.jobOverrides[jobId].duplexMode;
  if (!cur) {
    const btn = document.getElementById(`override-duplex-${jobId}`);
    cur = btn && btn.innerText.includes('Both') ? 'duplexlong' : 'simplex';
  }
  const next = cur === 'duplexlong' ? 'simplex' : 'duplexlong';
  window.jobOverrides[jobId].duplexMode = next;
  const btn = document.getElementById(`override-duplex-${jobId}`);
  if (btn) {
    btn.className = `btn btn-xs ${next === 'duplexlong' ? 'btn-primary' : 'btn-secondary'}`;
    btn.innerText = next === 'duplexlong' ? 'Both Sides' : 'Single Side';
  }
};

window.setJobOrientation = function(jobId, orientation) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  window.jobOverrides[jobId].orientation = orientation === 'landscape' ? 'landscape' : 'portrait';
};

window.setJobPagesPerSheet = function(jobId, value) {
  const next = normalizePagesPerSheet(value);
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  window.jobOverrides[jobId].pagesPerSheet = next;

  const jobSel = document.getElementById(`override-layout-${jobId}`);
  if (jobSel) jobSel.value = String(next);

  window.fileOverrides[jobId] = window.fileOverrides[jobId] || {};
  const job = allFetchedJobs.find(j => j.jobId === jobId);
  const orderFiles = job?.order?.files || [];
  document.querySelectorAll(`#job-modal-content select[id^="file-pages-${jobId}-"]`).forEach(sel => {
    const idx = Number(sel.dataset.fileIdx);
    if (!Number.isInteger(idx)) return;
    const fileLayout = next > 1 ? next : normalizePagesPerSheet(orderFiles[idx]?.pagesPerSheet || 1);
    window.fileOverrides[jobId][idx] = window.fileOverrides[jobId][idx] || {};
    window.fileOverrides[jobId][idx].pagesPerSheet = fileLayout;
    sel.value = String(fileLayout);
    sel.disabled = next > 1;
    sel.title = next > 1 ? 'Job Pages / Sheet is active' : '';
  });
};

window.toggleJobLayout = function(jobId) {
  const cur = normalizePagesPerSheet((window.jobOverrides[jobId] || {}).pagesPerSheet);
  window.setJobPagesPerSheet(jobId, cur > 1 ? 1 : 2);
};

window.toggleJobStamp = function(jobId) {
  window.jobOverrides[jobId] = window.jobOverrides[jobId] || {};
  let cur = window.jobOverrides[jobId].stampPaperMode;
  if (cur === undefined) {
    const btn = document.getElementById(`override-stamp-${jobId}`);
    cur = btn ? btn.innerText.includes('Stamp') : false;
  }
  const next = !cur;
  window.jobOverrides[jobId].stampPaperMode = next;
  const btn = document.getElementById(`override-stamp-${jobId}`);
  if (btn) {
    btn.className = `btn btn-xs ${next ? 'btn-primary' : 'btn-secondary'}`;
    btn.innerText = next ? 'Stamp (3.5")' : 'Standard';
  }
};

window.toggleFileOverrideColor = function(jobId, idx) {
  window.fileOverrides[jobId] = window.fileOverrides[jobId] || {};
  window.fileOverrides[jobId][idx] = window.fileOverrides[jobId][idx] || {};
  let cur = window.fileOverrides[jobId][idx].colorMode;
  if (!cur) {
    const btn = document.getElementById(`file-color-${jobId}-${idx}`);
    cur = btn && btn.innerText.includes('Color') ? 'color' : 'monochrome';
  }
  const next = cur === 'color' ? 'monochrome' : 'color';
  window.fileOverrides[jobId][idx].colorMode = next;
  const btn = document.getElementById(`file-color-${jobId}-${idx}`);
  if (btn) {
    btn.className = `btn btn-xs ${next === 'color' ? 'btn-primary' : 'btn-secondary'}`;
    btn.innerText = next === 'color' ? 'Full Color' : 'B&W';
  }
};

window.adjustFileOverrideCopies = function(jobId, idx, delta) {
  window.fileOverrides[jobId] = window.fileOverrides[jobId] || {};
  window.fileOverrides[jobId][idx] = window.fileOverrides[jobId][idx] || {};
  let cur = window.fileOverrides[jobId][idx].copies;
  if (cur === undefined) {
    const el = document.getElementById(`file-copies-${jobId}-${idx}`);
    cur = el ? parseInt(el.innerText, 10) || 1 : 1;
  }
  const next = Math.max(1, Math.min(50, cur + delta));
  window.fileOverrides[jobId][idx].copies = next;
  const el = document.getElementById(`file-copies-${jobId}-${idx}`);
  if (el) el.innerText = `${next} ${next === 1 ? 'copy' : 'copies'}`;
};

window.setFileOverridePagesPerSheet = function(jobId, idx, value) {
  window.fileOverrides[jobId] = window.fileOverrides[jobId] || {};
  window.fileOverrides[jobId][idx] = window.fileOverrides[jobId][idx] || {};
  const next = normalizePagesPerSheet(value);
  window.fileOverrides[jobId][idx].pagesPerSheet = next;
  const sel = document.getElementById(`file-pages-${jobId}-${idx}`);
  if (sel) sel.value = String(next);
};

window.toggleFileOverride2on1 = function(jobId, idx) {
  const cur = normalizePagesPerSheet(((window.fileOverrides[jobId] || {})[idx] || {}).pagesPerSheet);
  window.setFileOverridePagesPerSheet(jobId, idx, cur > 1 ? 1 : 2);
};

window.setFileOverrideRange = function(jobId, idx, val) {
  window.fileOverrides[jobId] = window.fileOverrides[jobId] || {};
  window.fileOverrides[jobId][idx] = window.fileOverrides[jobId][idx] || {};
  window.fileOverrides[jobId][idx].pageRange = String(val || '').trim();
};

function _getSelectedMergeIndices(jobId) {
  const checks = Array.from(document.querySelectorAll(`.merge-pick-cb-${jobId}:checked`));
  return checks.map(c => parseInt(c.dataset.idx, 10)).filter(n => !isNaN(n));
}

window.updateVendorMergeBar = function(jobId) {
  const picked = _getSelectedMergeIndices(jobId);
  const label = document.getElementById(`merge-count-label-${jobId}`);
  if (label) {
    label.innerText = picked.length >= 2
      ? `${picked.length} documents selected — ready to merge 2-on-1`
      : `Checked ${picked.length} — select at least 2 files above`;
  }
};

window.selectAllMergeFiles = function(jobId) {
  const checks = Array.from(document.querySelectorAll(`.merge-pick-cb-${jobId}`));
  const allChecked = checks.length > 0 && checks.every(c => c.checked);
  checks.forEach(c => { c.checked = !allChecked; });
  window.updateVendorMergeBar(jobId);
};

window.toggleVendorMergeOption = function(jobId, field) {
  window.vendorMergeOpts = window.vendorMergeOpts || {};
  const opts = window.vendorMergeOpts[jobId] = window.vendorMergeOpts[jobId] || { orientation: 'portrait', marginPt: 20, drawBorder: false };
  if (field === 'orientation') {
    opts.orientation = opts.orientation === 'landscape' ? 'portrait' : 'landscape';
    const btn = document.getElementById(`vmo-orient-${jobId}`);
    if (btn) btn.innerText = opts.orientation === 'landscape' ? 'Side by Side' : 'Top & Bottom';
  } else if (field === 'marginPt') {
    opts.marginPt = opts.marginPt === 20 ? 8 : (opts.marginPt === 8 ? 0 : 20);
    const btn = document.getElementById(`vmo-margin-${jobId}`);
    if (btn) btn.innerText = opts.marginPt === 0 ? 'Borderless (0)' : (opts.marginPt <= 8 ? 'Tight (8pt)' : 'Normal (20pt)');
  } else if (field === 'drawBorder') {
    opts.drawBorder = !opts.drawBorder;
    const btn = document.getElementById(`vmo-border-${jobId}`);
    if (btn) {
      btn.className = `btn btn-xs ${opts.drawBorder ? 'btn-primary' : 'btn-secondary'}`;
      btn.innerText = opts.drawBorder ? 'Border On' : 'Border Off';
    }
  }
};

window.runVendorMergeAction = async function(jobId, action) {
  let picked = _getSelectedMergeIndices(jobId);
  if (picked.length < 2) {
    const checks = Array.from(document.querySelectorAll(`.merge-pick-cb-${jobId}`));
    if (checks.length === 2) {
      checks.forEach(c => { c.checked = true; });
      window.updateVendorMergeBar(jobId);
      picked = _getSelectedMergeIndices(jobId);
    } else {
      showToast('Select at least 2 files to merge onto 1 sheet', 'error');
      return;
    }
  }
  const btn = document.getElementById(`btn-merge-${action}-${jobId}`);
  const origText = btn ? btn.innerText : '';
  if (btn) { btn.disabled = true; btn.innerText = action === 'preview' ? 'Merging...' : 'Printing...'; }
  try {
    const meta = await _getJobDownloadMeta(jobId);
    const allFiles = _applyFileOverrides(jobId, meta.files);
    const selectedFiles = picked.map(i => ({ ...allFiles[i], origIdx: i })).filter(Boolean);
    const vmo = (window.vendorMergeOpts && window.vendorMergeOpts[jobId]) || {};
    const jobOv = (window.jobOverrides && window.jobOverrides[jobId]) || {};
    const effectivePrintOptions = Object.assign({}, meta.printOptions, jobOv, {
      pagesPerSheet: 2,
      mergeSelected: true,
      orientation: vmo.orientation || 'portrait',
      marginPt: vmo.marginPt !== undefined ? vmo.marginPt : 20,
      drawBorder: Boolean(vmo.drawBorder)
    });

    if (action === 'preview') {
      const r = await window.electronAPI.mergeJobPreview({
        jobId,
        downloadUrls: selectedFiles,
        printOptions: effectivePrintOptions
      });
      if (r && r.success && r.localFileUrl) {
        _viewerState = {
          jobId,
          index: picked[0],
          isMerged: true,
          fileUrl: selectedFiles[0].url,
          localFileUrl: r.localFileUrl,
          targetPath: r.targetPath,
          filename: `Merged_${selectedFiles.length}_Docs_2on1.pdf`,
          ext: '.pdf',
          zoom: 1,
          rotation: 0,
          reviewFiles: null
        };
        document.getElementById('doc-viewer-title').innerText = _viewerState.filename;
        document.getElementById('doc-viewer-loading').style.display = 'none';
        document.getElementById('doc-viewer-img').style.display = 'none';
        document.getElementById('doc-viewer-fallback').style.display = 'none';
        const pdfEl = document.getElementById('doc-viewer-pdf');
        pdfEl.src = r.localFileUrl + '#toolbar=1&navpanes=0';
        pdfEl.style.display = 'block';
        pdfEl.style.zoom = '';
        pdfEl.style.transform = '';
        document.getElementById('doc-viewer-img-toolbar').style.display = 'flex';
        _applyViewerTransform();
        document.getElementById('doc-viewer-modal').classList.add('active');
      } else {
        showToast(`Merge preview failed: ${r?.error || 'error'}`, 'error');
      }
    } else {
      const r = await window.electronAPI.printJob({
        jobId,
        downloadUrls: selectedFiles,
        printOptions: effectivePrintOptions,
        skipServerComplete: selectedFiles.length < allFiles.length
      });
      if (r && r.success) {
        showToast(`Printed merged sheet (${selectedFiles.length} docs)`, 'success');
        logPrinterActivity(`Printed merged 2-on-1 (${selectedFiles.length} docs) for job #${jobId.substring(0, 8)}`, 'blue');
      } else {
        alert(`Merge print error: ${r?.error || 'Failed to print merged sheet'}`);
      }
    }
  } catch (err) {
    showToast(`Merge error: ${err.message}`, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = origText; }
  }
};

/** Shared helper: get cached download-url metadata for a job (or fetch fresh if stale/forced) */
async function _getJobDownloadMeta(jobId, force = false, prefetchOnly = false) {
  const hdr = { 'Authorization': `Bearer ${config.agentToken}` };
  const suffix = prefetchOnly ? '?prefetch=1' : '';
  return apiFetch(`dlurl:${jobId}`, `${config.serverUrl}/api/agent/jobs/${jobId}/download-url${suffix}`, { headers: hdr }, CACHE_TTL.dlurl, force);
}

function _applyFileOverrides(jobId, files) {
  const fOverrides = (window.fileOverrides && window.fileOverrides[jobId]) || {};
  return (files || []).map((f, idx) => {
    const ov = fOverrides[idx] || {};
    return {
      origIdx: idx,
      url: f.downloadUrl,
      filename: f.originalFilename,
      pageRange: ov.pageRange !== undefined ? ov.pageRange : f.pageRange,
      copies: ov.copies !== undefined ? ov.copies : f.copies,
      colorMode: ov.colorMode !== undefined ? ov.colorMode : f.colorMode,
      pagesPerSheet: normalizePagesPerSheet(ov.pagesPerSheet !== undefined ? ov.pagesPerSheet : f.pagesPerSheet)
    };
  });
}

window.printSingleFileFromJob = async function(jobId, idx) {
  const btn = typeof event !== 'undefined' && event && event.target && event.target.closest ? event.target.closest('button') : null;
  if (btn) { btn.disabled = true; btn.innerText = 'Printing...'; }
  try {
    let meta = await _getJobDownloadMeta(jobId);
    let allFiles = _applyFileOverrides(jobId, meta.files);
    let singleFile = allFiles[idx];
    if (!singleFile) {
      meta = await _getJobDownloadMeta(jobId, true);
      allFiles = _applyFileOverrides(jobId, meta.files);
      singleFile = allFiles[idx];
    }
    if (!singleFile) {
      showToast('File not found in job', 'error');
      return;
    }
    const overrides = (window.jobOverrides && window.jobOverrides[jobId]) || {};
    const effectivePrintOptions = Object.assign({}, meta.printOptions, overrides, {
      colorMode: singleFile.colorMode || meta.printOptions?.colorMode
    });
    let r = await window.electronAPI.printJob({
      jobId,
      downloadUrls: [singleFile],
      printOptions: effectivePrintOptions,
      skipServerComplete: true
    });
    if (!r.success && /HTTP 40[34]/i.test(r.error || '')) {
      meta = await _getJobDownloadMeta(jobId, true);
      allFiles = _applyFileOverrides(jobId, meta.files);
      singleFile = allFiles[idx];
      if (singleFile) {
        r = await window.electronAPI.printJob({
          jobId,
          downloadUrls: [singleFile],
          printOptions: effectivePrintOptions,
          skipServerComplete: true
        });
      }
    }
    if (r.success) {
      showToast(`Sent ${singleFile.filename || 'document'} to printer`, 'success');
      logPrinterActivity(`Printed single file ${singleFile.filename || `#${idx + 1}`} for job #${jobId.substring(0, 8)}`, 'blue');
    } else {
      alert(`Print error: ${r.error || 'Failed to send file to printer.'}`);
    }
  } catch (err) {
    alert(`Print error: ${err.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = 'Print File'; }
  }
};

window.printJobRow = async function(jobId) {
  const btn = typeof event !== 'undefined' && event && event.target && event.target.closest ? event.target.closest('button') : null;
  if (btn) { btn.disabled = true; btn.innerText = 'Printing...'; }

  try {
    let meta = await _getJobDownloadMeta(jobId);
    let downloadUrls = _applyFileOverrides(jobId, meta.files);
    const overrides = (window.jobOverrides && window.jobOverrides[jobId]) || {};
    const effectivePrintOptions = Object.assign({}, meta.printOptions, overrides);
    let r = await window.electronAPI.printJob({ jobId, downloadUrls, printOptions: effectivePrintOptions });
    if (!r.success && /HTTP 40[34]/i.test(r.error || '')) {
      meta = await _getJobDownloadMeta(jobId, true);
      downloadUrls = _applyFileOverrides(jobId, meta.files);
      r = await window.electronAPI.printJob({ jobId, downloadUrls, printOptions: effectivePrintOptions });
    }
    if (r.success) {
      showToast(`[PRINT] Job #${jobId.substring(0, 8)} sent to printer!`, 'success');
      logPrinterActivity(`Job #${jobId.substring(0, 8)} sent to printer`, 'blue');
      // Guarantee server marks job & linked order as COMPLETED so customer side updates immediately
      try {
        await apiFetch(`complete:${jobId}`, `${config.serverUrl}/api/vendor/jobs/${jobId}/complete`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${config.agentToken}`, 'Content-Type': 'application/json' }
        }, 0);
      } catch (_) {}
      invalidateCache('jobs', 'dashboard'); // force fresh stats after print
      refreshDashboard(true);
    } else {
      alert(`Print error: ${r.error || 'Failed to send to printer.'}`);
    }
  } catch (err) {
    alert(`Print error: ${err.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = 'Print'; }
  }
};

window.completeJobRow = async function(jobId) {
  try {
    await apiFetch(`complete:${jobId}`, `${config.serverUrl}/api/vendor/jobs/${jobId}/complete`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${config.agentToken}`, 'Content-Type': 'application/json' }
    }, 0);
    showToast(`Job #${jobId.substring(0, 8)} marked Completed!`, 'success');
    logPrinterActivity(`Job #${jobId.substring(0, 8)} marked Completed`, 'green');
    invalidateCache('jobs', 'dashboard');
    refreshDashboard(true);
  } catch (err) {
    showToast(`Failed to mark complete: ${err.message}`, 'error');
  }
};

window.previewJobRow = async function(jobId) {
  try {
    await window.openJobReview(jobId);
  } catch (err) {
    showToast(`Preview error: ${err.message}`, 'error');
  }
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const viewer = document.getElementById('doc-viewer-modal');
    if (viewer && viewer.classList.contains('active')) {
      window.closeDocViewer && window.closeDocViewer();
    }
  }
});

//  QR Page 
let _cachedQrData = null;
let _cachedCustomerAppQr = null;
async function loadQR() {
  if (!config || !config.shopSlug) return;

  const img = document.getElementById('qr-image');
  const fallbackUrl = `${config.serverUrl}/shop/${config.shopSlug}`;
  const usernameEl = document.getElementById('qr-username-input');
  if (usernameEl) usernameEl.value = '@' + (config.shopSlug || 'default');

  // Instant render from memory cache if available for this shop
  if (_cachedQrData && _cachedQrData.shopSlug === config.shopSlug) {
    document.getElementById('qr-link-input').value = _cachedQrData.shopUrl || fallbackUrl;
    img.src = _cachedQrData.qrDataUrl;
    img.style.opacity = '1';
    img.alt = 'Store QR';
    return;
  }

  img.style.opacity = '0.4'; img.alt = 'Loading...';

  try {
    const res = await fetch(`${config.serverUrl}/api/shops/${config.shopSlug}/qr`);
    if (res.ok) {
      const data = await res.json();
      _cachedQrData = { ...data, shopSlug: config.shopSlug };
      document.getElementById('qr-link-input').value = data.shopUrl || fallbackUrl;
      if (data.qrDataUrl) {
        img.src = data.qrDataUrl;
        img.style.opacity = '1';
        img.alt = 'Store QR';
      }
    } else {
      document.getElementById('qr-link-input').value = fallbackUrl;
      img.alt = `QR error (${res.status})`;
      img.style.opacity = '1';
    }
  } catch (err) {
    document.getElementById('qr-link-input').value = fallbackUrl;
    img.alt = 'Server unreachable';
    img.style.opacity = '1';
  }
}

function printCounterPoster() {
  const qrSrc = document.getElementById('qr-image').src;
  const link  = document.getElementById('qr-link-input').value;
  const shop  = config.shopName || 'QrPrintDesk Counter';
  const slugHandle = '@' + (config.shopSlug || 'default');
  const win   = window.open('about:blank', '_blank', 'width=820,height=1000');
  if (!win) { window.electronAPI.openExternal(link); return; }
  win.document.write(`<!DOCTYPE html><html><head><title>${escHtml(shop)}</title>
<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,sans-serif;background:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:32px}.poster{border:3px solid #1e293b;border-radius:24px;padding:44px 36px;max-width:560px;width:100%;text-align:center}h1{font-size:32px;font-weight:800;color:#0f172a;margin-bottom:6px}h2{font-size:15px;font-weight:500;color:#2563eb;margin-bottom:14px}.handle{display:inline-block;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;padding:6px 16px;border-radius:999px;font-size:15px;font-weight:800;margin-bottom:22px;font-family:monospace}img.qr{width:280px;height:280px;border:2px solid #e2e8f0;border-radius:12px;padding:8px}.steps{margin:24px 0;text-align:left}.step{display:flex;align-items:center;gap:12px;padding:8px 0;font-size:15px;color:#334155;border-bottom:1px solid #f1f5f9}.step-num{background:#2563eb;color:#fff;border-radius:50%;width:28px;height:28px;display:flex;align-items:center;justify-content:center;font-weight:700;flex-shrink:0}.url{font-size:12px;color:#64748b;font-family:monospace;margin-top:20px;word-break:break-all}@media print{body{padding:0}}</style>
</head><body><div class="poster">
<h1>${escHtml(shop)}</h1><h2>Instant Counter Self-Service Printing</h2>
<div class="handle">Store Username: ${escHtml(slugHandle)}</div>
<div><img class="qr" src="${qrSrc}" /></div>
<div class="steps">
  <div class="step"><span class="step-num">1</span>Scan QR with phone camera or QrPrintDesk Share App</div>
  <div class="step"><span class="step-num">2</span>Choose PDF, Photos or ID Card to print</div>
  <div class="step"><span class="step-num">3</span>Pick B&amp;W / Color, copies &amp; get Pickup Code</div>
  <div class="step"><span class="step-num">4</span>Collect fresh prints &amp; pay at counter!</div>
</div>
<div class="url">${escHtml(link)}</div>
</div><script>window.onload=function(){window.print()}<\/script></body></html>`);
}

function downloadCounterPoster() {
  const qrImg = document.getElementById('qr-image');
  if (!qrImg || !qrImg.src || !qrImg.complete) {
    showToast('Wait for QR image to load before downloading poster.', 'error');
    return;
  }
  const shop = config.shopName || 'QrPrintDesk Counter';
  const slug = config.shopSlug || 'default';
  const slugHandle = '@' + slug;
  const link = document.getElementById('qr-link-input')?.value || `${config.serverUrl}/shop/${slug}`;

  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 1640;
  const ctx = canvas.getContext('2d');

  // White background & rounded outer poster card
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.roundRect(56, 56, 1088, 1528, 44);
  ctx.fill();
  ctx.stroke();

  // Blue top header band
  ctx.fillStyle = '#1d4ed8';
  ctx.beginPath();
  ctx.roundRect(56, 56, 1088, 250, [44, 44, 0, 0]);
  ctx.fill();

  // Shop name & subtitle
  ctx.textAlign = 'center';
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 54px "Segoe UI", Arial, sans-serif';
  ctx.fillText(shop.slice(0, 28), 600, 165);
  ctx.fillStyle = '#dbeafe';
  ctx.font = '600 28px "Segoe UI", Arial, sans-serif';
  ctx.fillText('Instant Self-Service Counter Printing', 600, 228);

  // @slug badge
  ctx.fillStyle = '#eff6ff';
  ctx.strokeStyle = '#93c5fd';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(350, 340, 500, 66, 33);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#1e40af';
  ctx.font = 'bold 30px Consolas, monospace';
  ctx.fillText(`Username: ${slugHandle}`, 600, 383);

  // QR Frame & QR Image
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(330, 440, 540, 540, 28);
  ctx.fill();
  ctx.stroke();
  ctx.drawImage(qrImg, 360, 470, 480, 480);

  // 4 Simple Steps
  const steps = [
    '1. Scan QR with Phone Camera or Android Share App',
    '2. Pick PDFs, Photos or ID Cards straight from WhatsApp',
    '3. Select B&W / Color, Copies & get your Pickup Code',
    '4. Collect your fresh prints & pay directly at counter'
  ];
  ctx.textAlign = 'left';
  let sy = 1075;
  steps.forEach((step) => {
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(120, sy - 44, 960, 72, 16);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#0f172a';
    ctx.font = '600 27px "Segoe UI", Arial, sans-serif';
    ctx.fillText(step, 152, sy + 2);
    sy += 92;
  });

  // Store URL Footer
  ctx.textAlign = 'center';
  ctx.fillStyle = '#64748b';
  ctx.font = '600 24px Consolas, monospace';
  ctx.fillText(link, 600, 1510);

  const a = document.createElement('a');
  a.href = canvas.toDataURL('image/png');
  a.download = `QrPrintDesk_Poster_${slug}.png`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  showToast(`Poster downloaded: QrPrintDesk_Poster_${slug}.png`, 'success');
}

async function loadCustomerAppQR() {
  if (!config || !config.serverUrl) return;
  const img = document.getElementById('customer-app-qr-image');
  const linkInput = document.getElementById('customer-app-link-input');
  const fallbackUrl = `${config.serverUrl}/downloads/QrPrintDesk_Customer.apk`;
  if (!img || !linkInput) return;

  if (_cachedCustomerAppQr) {
    linkInput.value = _cachedCustomerAppQr.apkUrl || fallbackUrl;
    img.src = _cachedCustomerAppQr.qrDataUrl;
    img.style.opacity = '1';
    img.alt = 'Customer App QR';
    return;
  }

  img.style.opacity = '0.4'; img.alt = 'Loading...';
  try {
    const res = await fetch(`${config.serverUrl}/api/customer-app/qr`);
    if (res.ok) {
      const data = await res.json();
      _cachedCustomerAppQr = data;
      linkInput.value = data.apkUrl || fallbackUrl;
      if (data.qrDataUrl) {
        img.src = data.qrDataUrl;
        img.style.opacity = '1';
        img.alt = 'Customer App QR';
      } else {
        img.alt = 'QR unavailable';
        img.style.opacity = '1';
      }
    } else {
      linkInput.value = fallbackUrl;
      img.alt = `QR error (${res.status})`;
      img.style.opacity = '1';
    }
  } catch (err) {
    linkInput.value = fallbackUrl;
    img.alt = 'Server unreachable';
    img.style.opacity = '1';
  }
}

function downloadCustomerApp() {
  const url = document.getElementById('customer-app-link-input')?.value || _cachedCustomerAppQr?.apkUrl;
  if (!url) {
    showToast('Customer app link is not ready yet.', 'error');
    return;
  }
  if (window.electronAPI && window.electronAPI.openExternal) {
    window.electronAPI.openExternal(url);
  } else {
    window.open(url, '_blank');
  }
  showToast('Opening APK download...', 'success');
}

function printCustomerAppPoster() {
  const qrImg = document.getElementById('customer-app-qr-image');
  const qrSrc = qrImg && qrImg.src ? qrImg.src : '';
  const link = document.getElementById('customer-app-link-input')?.value || _cachedCustomerAppQr?.apkUrl || '';
  const shop = config.shopName || 'QrPrintDesk Counter';
  const slugHandle = '@' + (config.shopSlug || 'default');
  if (!qrSrc || qrSrc === '') {
    showToast('Wait for customer app QR to load before printing.', 'error');
    return;
  }
  const win = window.open('about:blank', '_blank', 'width=820,height=1000');
  if (!win) { if (link) window.electronAPI.openExternal(link); return; }
  win.document.write(`<!DOCTYPE html><html><head><title>Customer App QR</title>
<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,sans-serif;background:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:32px}.poster{border:3px solid #1e293b;border-radius:24px;padding:44px 36px;max-width:560px;width:100%;text-align:center}h1{font-size:30px;font-weight:800;color:#0f172a;margin-bottom:6px}h2{font-size:15px;font-weight:500;color:#2563eb;margin-bottom:14px}.handle{display:inline-block;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;padding:6px 16px;border-radius:999px;font-size:15px;font-weight:800;margin-bottom:22px;font-family:monospace}img.qr{width:280px;height:280px;border:2px solid #e2e8f0;border-radius:12px;padding:8px}.steps{margin:24px 0;text-align:left}.step{display:flex;align-items:center;gap:12px;padding:8px 0;font-size:15px;color:#334155;border-bottom:1px solid #f1f5f9}.step-num{background:#2563eb;color:#fff;border-radius:50%;width:28px;height:28px;display:flex;align-items:center;justify-content:center;font-weight:700;flex-shrink:0}.url{font-size:12px;color:#64748b;font-family:monospace;margin-top:20px;word-break:break-all}@media print{body{padding:0}}</style>
</head><body><div class="poster">
<h1>${escHtml(shop)}</h1><h2>Customer Android Share App</h2>
<div class="handle">Store Username: ${escHtml(slugHandle)}</div>
<div><img class="qr" src="${qrSrc}" /></div>
<div class="steps">
  <div class="step"><span class="step-num">1</span>Install the QrPrintDesk Customer APK</div>
  <div class="step"><span class="step-num">2</span>Open app &amp; enter store username or scan shop QR</div>
  <div class="step"><span class="step-num">3</span>Share PDF, photos or ID from Gallery/WhatsApp</div>
  <div class="step"><span class="step-num">4</span>Collect pickup code &amp; pay at counter</div>
</div>
<div class="url">${escHtml(link)}</div>
</div><script>window.onload=function(){window.print()}<\/script></body></html>`);
}

function downloadCustomerAppPoster() {
  const appQrImg = document.getElementById('customer-app-qr-image');
  const link = document.getElementById('customer-app-link-input')?.value || _cachedCustomerAppQr?.apkUrl || `${config.serverUrl}/downloads/QrPrintDesk_Customer.apk`;
  const shop = config.shopName || 'QrPrintDesk Counter';
  const slug = config.shopSlug || 'default';
  const slugHandle = '@' + slug;
  if (!appQrImg || !appQrImg.src || !appQrImg.complete || !appQrImg.naturalWidth) {
    showToast('Wait for customer app QR image to load before downloading poster.', 'error');
    return;
  }

  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 1640;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#1e293b';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.roundRect(56, 56, 1088, 1528, 44);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#1d4ed8';
  ctx.beginPath();
  ctx.roundRect(56, 56, 1088, 250, [44, 44, 0, 0]);
  ctx.fill();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 54px "Segoe UI", Arial, sans-serif';
  ctx.fillText(shop.slice(0, 28), 600, 165);
  ctx.fillStyle = '#dbeafe';
  ctx.font = '600 28px "Segoe UI", Arial, sans-serif';
  ctx.fillText('Customer Android Share App', 600, 228);

  ctx.fillStyle = '#eff6ff';
  ctx.strokeStyle = '#93c5fd';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(350, 340, 500, 66, 33);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#1e40af';
  ctx.font = 'bold 30px Consolas, monospace';
  ctx.fillText(`Username: ${slugHandle}`, 600, 383);

  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.roundRect(330, 440, 540, 540, 28);
  ctx.fill();
  ctx.stroke();
  ctx.drawImage(appQrImg, 360, 470, 480, 480);

  const steps = [
    '1. Install QrPrintDesk Customer APK from QR',
    '2. Open app & enter store username or scan shop QR',
    '3. Share PDFs, Photos or ID Cards from Gallery/WhatsApp',
    '4. Collect pickup code & pay directly at counter'
  ];
  ctx.textAlign = 'left';
  let sy = 1075;
  steps.forEach((step) => {
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(120, sy - 44, 960, 72, 16);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#0f172a';
    ctx.font = '600 27px "Segoe UI", Arial, sans-serif';
    ctx.fillText(step, 152, sy + 2);
    sy += 92;
  });

  ctx.textAlign = 'center';
  ctx.fillStyle = '#64748b';
  ctx.font = '600 24px Consolas, monospace';
  ctx.fillText(link, 600, 1510);

  const a = document.createElement('a');
  a.href = canvas.toDataURL('image/png');
  a.download = `QrPrintDesk_Customer_App_${slug}.png`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  showToast(`Customer app poster downloaded: QrPrintDesk_Customer_App_${slug}.png`, 'success');
}

//  Printers 
async function loadPrinters() {
  try {
    const printers = await window.electronAPI.getPrinters();
    window._cachedPrintersList = Array.isArray(printers) ? printers : [];
    const selectSettings = document.getElementById('settings-printer-select');
    const selectSide     = document.getElementById('right-panel-printer-select');

    const currentSelected = config?.printerName || selectSide?.value || '';

    if (selectSettings) selectSettings.innerHTML = '<option value="">(Windows Default Printer)</option>';
    if (selectSide) selectSide.innerHTML = '<option value="">(Windows Default)</option>';

    let activePrinterStatus = 'Ready';
    let activeQueueCount = 0;

    printers.forEach(p => {
      const statusSuffix = p.status ? ` (${p.status})` : '';
      const label = `${p.displayName || p.name}${statusSuffix}${p.isDefault ? ' [Default]' : ''}`;
      const isThisSelected = currentSelected ? (p.name === currentSelected) : p.isDefault;

      if (selectSettings) {
        const opt1 = document.createElement('option');
        opt1.value = p.name;
        opt1.innerText = label;
        if (isThisSelected) {
          opt1.selected = true;
          activePrinterStatus = p.status || 'Ready';
          activeQueueCount = p.queueCount || 0;
        }
        selectSettings.appendChild(opt1);
      }

      if (selectSide) {
        const opt2 = document.createElement('option');
        opt2.value = p.name;
        opt2.innerText = `${p.displayName || p.name}${statusSuffix}`;
        if (isThisSelected) {
          opt2.selected = true;
          activePrinterStatus = p.status || 'Ready';
          activeQueueCount = p.queueCount || 0;
        }
        selectSide.appendChild(opt2);
      }
    });

    updatePrinterStatusBadge(activePrinterStatus, activeQueueCount);

    if (selectSettings) {
      selectSettings.onchange = () => {
        config.printerName = selectSettings.value;
        if (selectSide) selectSide.value = selectSettings.value;
        const match = printers.find(pr => pr.name === selectSettings.value);
        updatePrinterStatusBadge(match ? match.status : 'Ready', match ? match.queueCount : 0);
      };
    }

    if (selectSide) {
      selectSide.onchange = async () => {
        config.printerName = selectSide.value;
        if (selectSettings) selectSettings.value = selectSide.value;
        await window.electronAPI.saveConfig(config);
        const match = printers.find(pr => pr.name === selectSide.value);
        updatePrinterStatusBadge(match ? match.status : 'Ready', match ? match.queueCount : 0);
        showToast(`Printer set to: ${selectSide.value || 'Default'}`, 'info');
        logPrinterActivity(`Printer changed to: ${selectSide.value || 'Default'}`, 'blue');
      };
    }
  } catch (err) { console.error('Printers load failed:', err); }
}

function updatePrinterStatusBadge(status, queueCount = 0) {
  const settingsPill = document.getElementById('settings-printer-status-pill');
  const banner       = document.getElementById('right-printer-banner');
  const bannerText   = document.getElementById('right-printer-status-text');
  const bannerCheck  = document.getElementById('right-printer-check-icon');
  const bannerDesc   = document.getElementById('right-printer-desc');
  const specQueue    = document.getElementById('spec-queue-status');

  const clean = (status || 'Ready').toLowerCase();

  // ── Determine state ──────────────────────────────────────────────────────
  const isOffline   = clean.includes('offline');
  const isPaperOut  = clean.includes('paper') || clean.includes('tray');
  const isError     = clean.includes('error') || clean.includes('jam');
  const isBusy      = queueCount > 0 || clean.includes('printing') || clean.includes('queue');
  const isReady     = !isOffline && !isPaperOut && !isError;

  // ── Dot color & text for each state ─────────────────────────────────────
  const STATE = isOffline
    ? { dot: '#dc2626', dotPulse: true,  bg: '#fee2e2', textColor: '#b91c1c', label: 'Offline',          desc: `Printer offline — ${_printQueue.length + (_isPrinting ? 1 : 0)} job(s) safely held.` }
    : isPaperOut
    ? { dot: '#f97316', dotPulse: true,  bg: '#fff7ed', textColor: '#c2410c', label: 'Paper Empty',      desc: 'Add paper to resume printing automatically.' }
    : isError
    ? { dot: '#dc2626', dotPulse: true,  bg: '#fee2e2', textColor: '#b91c1c', label: 'Printer Error',    desc: 'Check printer screen for details.' }
    : isBusy
    ? { dot: '#3b82f6', dotPulse: true,  bg: '#eff6ff', textColor: '#1d4ed8', label: `Printing (${queueCount} in spool)`, desc: `Spooling ${queueCount} document(s) — ${_printQueue.length} more in app queue.` }
    : { dot: '#16a34a', dotPulse: false, bg: '#dcfce7', textColor: '#15803d', label: 'Ready',             desc: 'Printer is online and ready to print.' };

  // ── Settings pill ────────────────────────────────────────────────────────
  if (settingsPill) {
    settingsPill.innerHTML =
      `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${STATE.dot};margin-right:5px;vertical-align:middle;${STATE.dotPulse ? 'animation:dotPulse 1.8s infinite;' : ''}"></span>` +
      (isOffline ? 'Offline' : isBusy ? `Printing (${queueCount})` : isPaperOut ? 'Paper Empty' : isError ? 'Error' : 'Ready');
    settingsPill.style.background  = STATE.bg;
    settingsPill.style.color       = STATE.textColor;
  }

  // ── Spooler queue pill ───────────────────────────────────────────────────
  if (specQueue) {
    if (queueCount > 0) {
      specQueue.className = 'spec-badge-ok blue';
      specQueue.innerHTML = `<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:#3b82f6;margin-right:4px;animation:dotPulse 1.8s infinite;vertical-align:middle;"></span> ${queueCount} Printing`;
    } else {
      specQueue.className = 'spec-badge-ok';
      specQueue.innerHTML = `<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:#16a34a;margin-right:4px;vertical-align:middle;"></span> Ready`;
    }
  }

  // ── Right-panel banner ───────────────────────────────────────────────────
  if (banner) {
    banner.style.background    = STATE.bg;
    bannerText.innerText       = STATE.label;
    bannerText.style.color     = STATE.textColor;
    bannerCheck.style.background = STATE.dot;
    if (bannerDesc) bannerDesc.innerText = STATE.desc;
  }
}

//  Settings 
let _settingsStorePhotoDataUrl = '';
let _settingsGpsCoords = null;
let _regStorePhotoDataUrl = '';
let _regGpsCoords = null;

function _compressStorePhotoFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/')) {
      reject(new Error('Please select a valid image file.'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image format.'));
      img.onload = () => {
        const maxDim = 840;
        let w = img.width || 800;
        let h = img.height || 600;
        if (w > maxDim || h > maxDim) {
          if (w >= h) { h = Math.round((h * maxDim) / w); w = maxDim; }
          else        { w = Math.round((w * maxDim) / h); h = maxDim; }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.76);
        resolve(dataUrl);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function _setPhotoPreviewUI(prefix, dataUrl) {
  const preview = document.getElementById(`${prefix}-store-photo-preview`);
  const placeholder = document.getElementById(`${prefix}-store-photo-placeholder`);
  const clearBtn = document.getElementById(`${prefix}-clear-photo-btn`) || document.getElementById('clear-store-photo-btn');
  if (preview) {
    if (dataUrl) {
      preview.src = dataUrl;
      preview.style.display = 'block';
    } else {
      preview.src = '';
      preview.style.display = 'none';
    }
  }
  if (placeholder) placeholder.style.display = dataUrl ? 'none' : 'block';
  if (prefix === 'settings') {
    const sClear = document.getElementById('clear-store-photo-btn');
    if (sClear) sClear.style.display = dataUrl ? 'inline-flex' : 'none';
  } else if (clearBtn) {
    clearBtn.style.display = dataUrl ? 'inline-flex' : 'none';
  }
}

function _captureGpsLocation(prefix) {
  const statusEl = document.getElementById(`${prefix}-location-status`);
  const mapsInput = document.getElementById(`${prefix}-maps-url`);
  if (!navigator.geolocation) {
    if (statusEl) statusEl.innerText = 'GPS unavailable on this device. Paste a Google Maps link instead.';
    return;
  }
  if (statusEl) statusEl.innerText = 'Capturing GPS coordinates...';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const lat = Number(pos.coords.latitude.toFixed(6));
      const lng = Number(pos.coords.longitude.toFixed(6));
      const url = `https://www.google.com/maps?q=${lat},${lng}`;
      if (prefix === 'settings') _settingsGpsCoords = { lat, lng };
      else _regGpsCoords = { lat, lng };
      if (mapsInput) mapsInput.value = url;
      if (statusEl) statusEl.innerText = `GPS captured: ${lat}, ${lng}`;
      const clearLocBtn = document.getElementById('clear-location-btn');
      if (prefix === 'settings' && clearLocBtn) clearLocBtn.style.display = 'inline-flex';
    },
    () => {
      if (statusEl) statusEl.innerText = 'GPS unavailable offline/in desktop shell — paste a Google Maps share link above.';
    },
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
  );
}

function _buildLocationPayload(prefix, coords) {
  const mapsUrl = (document.getElementById(`${prefix}-maps-url`)?.value || '').trim();
  const address = (document.getElementById(`${prefix}-store-address`)?.value || '').trim();
  let lat = coords?.lat;
  let lng = coords?.lng;
  if ((lat === undefined || lng === undefined) && mapsUrl) {
    const m = mapsUrl.match(/(?:@|[?&]q=)([-+]?\d+(?:\.\d+)?),([-+]?\d+(?:\.\d+)?)/);
    if (m) {
      lat = parseFloat(m[1]);
      lng = parseFloat(m[2]);
    }
  }
  const hasAny = Boolean(mapsUrl || address || (Number.isFinite(lat) && Number.isFinite(lng)));
  if (!hasAny) return undefined;
  return {
    ...(Number.isFinite(lat) ? { lat } : {}),
    ...(Number.isFinite(lng) ? { lng } : {}),
    ...(mapsUrl ? { mapsUrl } : {}),
    ...(address ? { address } : {})
  };
}

function _wireOptionalStoreProfileHandlers() {
  const sPhotoIn = document.getElementById('settings-store-photo-input');
  if (sPhotoIn) {
    sPhotoIn.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        _settingsStorePhotoDataUrl = await _compressStorePhotoFile(f);
        _setPhotoPreviewUI('settings', _settingsStorePhotoDataUrl);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
  const sClearPhoto = document.getElementById('clear-store-photo-btn');
  if (sClearPhoto) {
    sClearPhoto.addEventListener('click', () => {
      _settingsStorePhotoDataUrl = '';
      if (sPhotoIn) sPhotoIn.value = '';
      _setPhotoPreviewUI('settings', '');
    });
  }
  const sCapGps = document.getElementById('capture-gps-btn');
  if (sCapGps) sCapGps.addEventListener('click', () => _captureGpsLocation('settings'));
  const sClearLoc = document.getElementById('clear-location-btn');
  if (sClearLoc) {
    sClearLoc.addEventListener('click', () => {
      _settingsGpsCoords = null;
      const mEl = document.getElementById('settings-maps-url');
      const aEl = document.getElementById('settings-store-address');
      const stEl = document.getElementById('settings-location-status');
      if (mEl) mEl.value = '';
      if (aEl) aEl.value = '';
      if (stEl) stEl.innerText = 'Paste a Google Maps share link or capture current GPS coordinates.';
      sClearLoc.style.display = 'none';
    });
  }

  const rPhotoIn = document.getElementById('reg-store-photo-input');
  if (rPhotoIn) {
    rPhotoIn.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      try {
        _regStorePhotoDataUrl = await _compressStorePhotoFile(f);
        _setPhotoPreviewUI('reg', _regStorePhotoDataUrl);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
  const rClearPhoto = document.getElementById('reg-clear-photo-btn');
  if (rClearPhoto) {
    rClearPhoto.addEventListener('click', () => {
      _regStorePhotoDataUrl = '';
      if (rPhotoIn) rPhotoIn.value = '';
      _setPhotoPreviewUI('reg', '');
    });
  }
  const rCapGps = document.getElementById('reg-capture-gps-btn');
  if (rCapGps) rCapGps.addEventListener('click', () => _captureGpsLocation('reg'));
}

async function loadSettingsFromServer(force = false) {
  if (!config || !config.agentToken) return;
  try {
    const hdr = { 'Authorization': `Bearer ${config.agentToken}` };
    const data = await apiFetch('dashboard', `${config.serverUrl}/api/vendor/dashboard`, { headers: hdr }, CACHE_TTL.settings, force);

    if (data.shop) {
      if (document.getElementById('settings-shop-name')) document.getElementById('settings-shop-name').value = data.shop.name || config.shopName || '';
      if (document.getElementById('settings-owner-email')) document.getElementById('settings-owner-email').value = data.shop.ownerEmail || config.ownerEmail || '';
      if (document.getElementById('settings-shop-slug')) document.getElementById('settings-shop-slug').value = data.shop.slug || config.shopSlug || '';

      // Optional Storefront Details
      if (document.getElementById('settings-contact-phone')) {
        document.getElementById('settings-contact-phone').value = data.shop.contactPhone || '';
      }
      const loc = data.shop.location || null;
      if (document.getElementById('settings-store-address')) {
        document.getElementById('settings-store-address').value = loc?.address || '';
      }
      if (document.getElementById('settings-maps-url')) {
        document.getElementById('settings-maps-url').value = loc?.mapsUrl || (Number.isFinite(loc?.lat) && Number.isFinite(loc?.lng) ? `https://www.google.com/maps?q=${loc.lat},${loc.lng}` : '');
      }
      _settingsGpsCoords = (Number.isFinite(loc?.lat) && Number.isFinite(loc?.lng)) ? { lat: loc.lat, lng: loc.lng } : null;
      const locStatus = document.getElementById('settings-location-status');
      const clearLocBtn = document.getElementById('clear-location-btn');
      if (locStatus) {
        locStatus.innerText = _settingsGpsCoords
          ? `Saved coordinates: ${_settingsGpsCoords.lat}, ${_settingsGpsCoords.lng}`
          : (loc?.mapsUrl ? 'Google Maps link saved.' : 'Paste a Google Maps share link or capture current GPS coordinates.');
      }
      if (clearLocBtn) clearLocBtn.style.display = (loc?.mapsUrl || loc?.address || _settingsGpsCoords) ? 'inline-flex' : 'none';

      _settingsStorePhotoDataUrl = data.shop.storePhotoDataUrl || '';
      _setPhotoPreviewUI('settings', _settingsStorePhotoDataUrl);

      if (data.shop.pricing) {
        const p = data.shop.pricing;
        document.getElementById('settings-bw-price').value        = ((p.bwPerPagePaise ?? 150) / 100).toFixed(2);
        document.getElementById('settings-color-price').value     = ((p.colorPerPagePaise ?? 500) / 100).toFixed(2);
        document.getElementById('settings-duplex-discount').value = ((p.duplexDiscountPaise ?? 0) / 100).toFixed(2);
      }

      if (document.getElementById('settings-require-name')) {
        document.getElementById('settings-require-name').checked = data.shop.requireCustomerName === true;
      }
      if (document.getElementById('settings-pay-counter')) {
        document.getElementById('settings-pay-counter').checked = data.shop.payAtCounter !== false;
      }
      if (document.getElementById('settings-pac-autoprint')) {
        document.getElementById('settings-pac-autoprint').checked = config.pacAutoPrint === true;
      }

      if (data.shop.printOptions) {
        const po = data.shop.printOptions;
        setCheck('opt-allow-bw',            po.allowBW);
        setCheck('opt-allow-color',         po.allowColor);
        setCheck('opt-allow-simplex',       po.allowSimplex);
        setCheck('opt-allow-duplex-long',   po.allowDuplexLong);
        setCheck('opt-allow-2on1',          po.allow2on1);
        setSelectVal('opt-default-color',   po.defaultColorMode);
        setSelectVal('opt-default-duplex',  po.defaultDuplex);
        if (po.maxCopies && document.getElementById('settings-max-copies')) {
          document.getElementById('settings-max-copies').value = po.maxCopies;
        }
      }
    }
  } catch (e) { console.error('Load settings failed:', e); }
  const cacheSel = document.getElementById('settings-doc-cache-hours');
  if (cacheSel) cacheSel.value = String(config.docCacheHours ?? 24);
  refreshDocCacheStats();
  loadPrinters();
}

async function refreshDocCacheStats() {
  const lbl = document.getElementById('cache-stats-label');
  if (!lbl || !window.electronAPI?.getDocCacheStats) return;
  try {
    const st = await window.electronAPI.getDocCacheStats();
    const mb = ((st?.totalBytes || 0) / (1024 * 1024)).toFixed(1);
    lbl.innerText = `${st?.fileCount || 0} file(s) · ${mb} MB used`;
  } catch (_) {}
}

window.clearLocalDocCacheNow = async function() {
  if (!window.electronAPI?.clearDocCache) return;
  const btn = document.getElementById('clear-cache-btn');
  if (btn) btn.disabled = true;
  try {
    const res = await window.electronAPI.clearDocCache();
    const mb = ((res?.freedBytes || 0) / (1024 * 1024)).toFixed(1);
    showToast(`Cleared ${res?.deletedCount || 0} cached file(s) (${mb} MB freed)`, 'success');
    await refreshDocCacheStats();
  } catch (e) {
    showToast(`Cache clear failed: ${e.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
};

function setCheck(id, val) {
  const el = document.getElementById(id);
  if (el) el.checked = val !== false;
}

function setSelectVal(id, val) {
  const el = document.getElementById(id);
  if (el && val) el.value = val;
}

async function saveSettings() {
  const btn = document.getElementById('save-settings-btn');
  btn.disabled = true; btn.innerText = 'Saving...';

  config.printerName = document.getElementById('settings-printer-select')?.value || '';
  config.serverUrl   = config.serverUrl || 'https://print.qrprintdesk.in';
  config.autoEnhance = document.getElementById('settings-auto-enhance')?.checked !== false;
  config.soundAlert  = document.getElementById('settings-sound-alert')?.checked !== false;
  const cacheHoursEl = document.getElementById('settings-doc-cache-hours');
  if (cacheHoursEl) config.docCacheHours = Number(cacheHoursEl.value) || 24;

  const payCounterEl = document.getElementById('settings-pay-counter');
  const pacAutoEl    = document.getElementById('settings-pac-autoprint');
  if (payCounterEl) config.payAtCounter = payCounterEl.checked;
  if (pacAutoEl)    config.pacAutoPrint = pacAutoEl.checked;

  const rawBw       = parseFloat(document.getElementById('settings-bw-price')?.value);
  const rawColor    = parseFloat(document.getElementById('settings-color-price')?.value);
  const rawDuplex   = parseFloat(document.getElementById('settings-duplex-discount')?.value);
  const rawMaxCop   = parseInt(document.getElementById('settings-max-copies')?.value, 10);

  const bwPrice     = (Number.isFinite(rawBw) && rawBw >= 0) ? rawBw : 1.5;
  const colorPrice  = (Number.isFinite(rawColor) && rawColor >= 0) ? rawColor : 5.0;
  const duplexDisc  = (Number.isFinite(rawDuplex) && rawDuplex >= 0) ? rawDuplex : 0;
  const maxCopies   = (Number.isFinite(rawMaxCop) && rawMaxCop >= 1) ? rawMaxCop : 10;
  const requireName = document.getElementById('settings-require-name')?.checked === true;

  const allowBW         = document.getElementById('opt-allow-bw')?.checked !== false;
  const allowColor      = document.getElementById('opt-allow-color')?.checked !== false;
  const allowSimplex    = document.getElementById('opt-allow-simplex')?.checked !== false;
  const allowDuplexLong = document.getElementById('opt-allow-duplex-long')?.checked !== false;
  const allow2on1       = document.getElementById('opt-allow-2on1')?.checked !== false;

  const printOptions = {
    allowBW,
    allowColor,
    allowSimplex,
    allowDuplexLong,
    allowDuplexShort:   false,
    allowPortrait:      true,
    allowLandscape:     true,
    allow2on1,
    defaultColorMode:   document.getElementById('opt-default-color')?.value || 'monochrome',
    defaultDuplex:      document.getElementById('opt-default-duplex')?.value || 'simplex',
    defaultOrientation: 'portrait',
    defaultPagesPerSheet: 1,
    maxCopies,
  };

  if (!printOptions.allowBW && !printOptions.allowColor) {
    alert('At least one color mode (B&W or Color) must be enabled.');
    btn.disabled = false; btn.innerText = 'Save All Settings'; return;
  }
  if (!printOptions.allowSimplex && !printOptions.allowDuplexLong) {
    alert('At least one sides mode (Single Side or Both Sides) must be enabled.');
    btn.disabled = false; btn.innerText = 'Save All Settings'; return;
  }

  const updatedShopName = document.getElementById('settings-shop-name')?.value.trim();
  if (updatedShopName) config.shopName = updatedShopName;

  const updatedSlug = document.getElementById('settings-shop-slug')?.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const contactPhone = (document.getElementById('settings-contact-phone')?.value || '').trim();
  const locationPayload = _buildLocationPayload('settings', _settingsGpsCoords);

  try {
    const res = await fetch(`${config.serverUrl}/api/vendor/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${config.agentToken}` },
      body: JSON.stringify({
        shopName:            updatedShopName || undefined,
        shopSlug:            updatedSlug || undefined,
        contactPhone,
        storePhotoDataUrl:   _settingsStorePhotoDataUrl,
        location:            locationPayload === undefined ? null : locationPayload,
        bwPerPagePaise:      Math.round(bwPrice    * 100),
        colorPerPagePaise:   Math.round(colorPrice * 100),
        duplexDiscountPaise: Math.round(duplexDisc * 100),
        requireCustomerName: requireName,
        payAtCounter:        payCounterEl ? payCounterEl.checked : true,
        enableOnlinePayment: false,
        printOptions
      })
    });
    if (!res.ok) {
      const err = await res.json();
      throw new Error(err.error || 'Server error');
    }
    const resData = await res.json();
    if (resData.shop && resData.shop.slug) {
      config.shopSlug = resData.shop.slug;
    }
    if (resData.shop && resData.shop.name) {
      config.shopName = resData.shop.name;
    }
    await window.electronAPI.saveConfig(config);
    invalidateCache('dashboard');
    await loadSettingsFromServer(true);
    applyConfigUI();
    loadQR();
    showToast('Settings & Pricing updated!', 'success');
    logPrinterActivity('Shop settings & pricing updated', 'green');
  } catch (err) {
    showToast(`[ERROR] Save failed: ${err.message}`, 'error');
  } finally {
    btn.disabled = false; btn.innerText = 'Save All Settings';
  }
}

//  Setup / Auth Gate View 
function showSetupModal(show) {
  const gate = document.getElementById('auth-gate-container');
  const appContainer = document.getElementById('app-container');
  if (show) {
    if (gate) gate.style.display = 'flex';
    if (appContainer) appContainer.style.display = 'none';
  } else {
    if (gate) gate.style.display = 'none';
    if (appContainer) appContainer.style.display = 'flex';
  }
}

async function handleRegister() {
  const shopName     = document.getElementById('reg-shop-name').value.trim();
  const ownerEmail   = document.getElementById('reg-owner-email').value.trim();
  const pin          = document.getElementById('reg-pin').value.trim();
  const stationName  = document.getElementById('reg-station').value.trim();
  const contactPhone = (document.getElementById('reg-contact-phone')?.value || '').trim();
  const location     = _buildLocationPayload('reg', _regGpsCoords);

  if (!shopName || !ownerEmail || !pin || !stationName) { alert('Please fill all required fields.'); return; }
  if (!/^\d{4,8}$/.test(pin)) { alert('PIN must be 4-8 digits only.'); return; }

  const serverUrl = config.serverUrl || 'https://print.qrprintdesk.in';
  const btn = document.getElementById('submit-register-btn');
  btn.disabled = true; btn.innerText = 'Registering...';

  try {
    const res  = await fetch(`${serverUrl}/api/auth/vendor/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shopName,
        ownerEmail,
        pin,
        stationName,
        ...(contactPhone ? { contactPhone } : {}),
        ...(_regStorePhotoDataUrl ? { storePhotoDataUrl: _regStorePhotoDataUrl } : {}),
        ...(location ? { location } : {})
      })
    });
    const data = await res.json();
    if (!res.ok) { alert(`Registration failed: ${data.error || 'Server error'}`); return; }

    config = {
      serverUrl,
      agentToken: data.agentToken,
      agentId: data.agentId,
      shopId: data.shopId,
      shopSlug: data.shopSlug,
      shopName: data.shopName,
      ownerEmail: data.ownerEmail,
      stationName: data.stationName,
      autoPrint: true,
      soundAlert: true,
      autoEnhance: true,
      printerName: ''
    };
    await window.electronAPI.saveConfig(config);
    showSetupModal(false); applyConfigUI(); initWebSocket(); refreshDashboard(); loadPrinters(); loadQR(); startDashboardPolling();
    showToast('[OK] Shop registered! Station is now live.', 'success');
  } catch (err) { alert(`Connection error: ${err.message}\n\nMake sure the server is reachable.`); }
  finally { btn.disabled = false; btn.innerText = 'Create & Activate My Shop'; }
}

async function handleEmailLogin() {
  const email       = document.getElementById('login-email').value.trim();
  const pin         = document.getElementById('login-pin').value.trim();
  const stationName = document.getElementById('login-station').value.trim() || 'Main Station';

  if (!email || !pin) { alert('Please enter your Registered Email and PIN.'); return; }
  if (!/^\d{4,8}$/.test(pin)) { alert('PIN must be 48 digits.'); return; }

  const serverUrl = config.serverUrl || 'https://print.qrprintdesk.in';
  const btn = document.getElementById('submit-login-btn');
  btn.disabled = true; btn.innerText = 'Signing In...';

  try {
    const res = await fetch(`${serverUrl}/api/auth/vendor/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, pin, stationName })
    });
    const data = await res.json();
    if (!res.ok) { alert(data.error || 'Sign in failed. Check credentials.'); return; }

    config = {
      serverUrl,
      agentToken: data.agentToken,
      agentId: data.agentId,
      shopId: data.shopId,
      shopSlug: data.shopSlug,
      shopName: data.shopName,
      ownerEmail: data.ownerEmail,
      stationName: data.stationName,
      autoPrint: true,
      soundAlert: true,
      autoEnhance: true,
      printerName: ''
    };
    await window.electronAPI.saveConfig(config);
    showSetupModal(false); applyConfigUI(); initWebSocket(); refreshDashboard(); loadPrinters(); loadQR(); startDashboardPolling();
    showToast(`Welcome back, ${data.shopName}!`, 'success');
  } catch (err) {
    alert(`Connection error: ${err.message}`);
  } finally {
    btn.disabled = false; btn.innerText = 'Sign In to My Shop';
  }
}

async function handleGoogleDesktopLogin() {
  const statusEl = document.getElementById('google-login-status');
  const btn = document.getElementById('google-login-btn');
  const regBtn = document.getElementById('google-reg-btn');
  if (btn) btn.disabled = true;
  if (regBtn) regBtn.disabled = true;
  if (statusEl) statusEl.style.display = 'block';

  try {
    const serverUrl = config.serverUrl || 'https://print.qrprintdesk.in';
    const res = await window.electronAPI.startGoogleAuth(serverUrl);
    if (res && res.success && res.authData) {
      const data = res.authData;
      config = {
        serverUrl,
        agentToken: data.agentToken,
        agentId: data.agentId,
        shopId: data.shopId,
        shopSlug: data.shopSlug,
        shopName: data.shopName,
        ownerEmail: data.ownerEmail,
        stationName: data.stationName || 'Main Counter',
        autoPrint: true,
        soundAlert: true,
        autoEnhance: true,
        printerName: config.printerName || ''
      };
      await window.electronAPI.saveConfig(config);
      showSetupModal(false);
      applyConfigUI();
      initWebSocket();
      refreshDashboard();
      loadPrinters();
      loadQR();
      startDashboardPolling();
      showToast(`Connected as ${data.shopName}!`, 'success');
    } else if (res && res.error) {
      showToast(res.error, 'error');
    }
  } catch (err) {
    showToast(`Google Sign-In error: ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
    if (regBtn) regBtn.disabled = false;
    if (statusEl) statusEl.style.display = 'none';
  }
}

async function cancelGoogleDesktopLogin() {
  try {
    await window.electronAPI.cancelGoogleAuth();
  } catch (_) {}
  const statusEl = document.getElementById('google-login-status');
  const btn = document.getElementById('google-login-btn');
  const regBtn = document.getElementById('google-reg-btn');
  if (btn) btn.disabled = false;
  if (regBtn) regBtn.disabled = false;
  if (statusEl) statusEl.style.display = 'none';
}

async function handleLogout() {
  if (!confirm('Are you sure you want to sign out this vendor station?')) return;
  if (ws) {
    try { ws.close(); } catch (_) {}
  }
  if (dashboardPollTimer) clearInterval(dashboardPollTimer);
  config = {
    serverUrl: config.serverUrl || 'https://print.qrprintdesk.in',
    agentToken: '',
    shopSlug: '',
    shopName: '',
    autoPrint: true,
    soundAlert: true,
    autoEnhance: true,
    printerName: ''
  };
  await window.electronAPI.saveConfig(config);
  showSetupModal(true);
  showToast('Signed out of station.', 'info');
}

//  Utilities 
function escHtml(str) {
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// 
// SHOP ANALYTICS MODULE
// 
let currentAnalyticsPeriod = 'today';

window.changeAnalyticsPeriod = function(period) {
  currentAnalyticsPeriod = period;
  document.querySelectorAll('.fin-period-btn').forEach(b => {
    b.classList.toggle('active', b.getAttribute('data-period') === period);
  });
  loadAnalytics(period);
};

async function loadAnalytics(period = 'today', force = false) {
  if (!config?.agentToken) return;
  const hdr = { 'Authorization': `Bearer ${config.agentToken}` };

  try {
    const data = await apiFetch(`analytics:${period}`, `${config.serverUrl}/api/vendor/analytics?period=${period}`, { headers: hdr }, 15000, force);
    if (!data) return;

    const s = data.summary || {};
    const v = data.volume || {};

    const elNet = document.getElementById('fin-net-earnings');
    const elGross = document.getElementById('fin-gross-revenue');
    const elOrders = document.getElementById('fin-total-orders');
    const elAvg = document.getElementById('fin-avg-order');
    const elVelocity = document.getElementById('fin-velocity');
    const elRepeat = document.getElementById('fin-repeat-customers');

    if (elNet) elNet.innerText = `Rs.${s.grossRupees || '0.00'}`;
    if (elGross) elGross.innerText = `Rs.${s.grossRupees || '0.00'}`;
    if (elOrders) elOrders.innerText = s.totalOrders || 0;
    if (elAvg) elAvg.innerText = `Rs.${s.avgOrderRupees || '0.00'}`;
    if (elVelocity) elVelocity.innerText = `${data.xeroxMetrics?.pagesPerMinute || '0.00'} (${data.xeroxMetrics?.pagesPerHour || 0} pg/hr)`;
    if (elRepeat) elRepeat.innerText = `${data.customers?.returningRatePercent || 0}% (${data.customers?.returningCustomers || 0} repeat)`;

    // Hourly Rush Hours Multi-Bar Footfall
    const r = data.rushHours || {};
    const rushBadge = document.getElementById('fin-peak-rush-badge');
    if (rushBadge) {
      if (r.busiestHour >= 0 && r.peakOrdersCount > 0) {
        rushBadge.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="2.5" style="vertical-align:-1px;margin-right:4px;"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>Peak Rush: ${r.peakHourLabel} (${r.peakOrdersCount} orders)`;
      } else {
        rushBadge.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#d97706" stroke-width="2.5" style="vertical-align:-1px;margin-right:4px;"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>Steady Footfall';
      }
    }

    const hourlyContainer = document.getElementById('fin-hourly-bars');
    if (hourlyContainer && r.hourlyTrend) {
      const hData = r.hourlyTrend || [];
      const maxO = Math.max(1, ...hData.map(h => h.orders));
      const maxP = Math.max(1, ...hData.map(h => h.pages));

      hourlyContainer.innerHTML = hData.map(h => {
        const isPeak = h.hour === r.busiestHour && h.orders > 0;
        const ordH = Math.max(3, Math.round((h.orders / maxO) * 90));
        const pagH = Math.max(3, Math.round((h.pages / maxP) * 90));
        const barColor = isPeak ? '#f59e0b' : '#3b82f6';
        const pageColor = isPeak ? '#fbbf24' : '#10b981';

        return `
          <div style="flex:1;min-width:24px;height:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;" title="${escHtml(h.label)}: ${h.orders} orders, ${h.pages} pages, Rs.${h.grossRupees}">
            <div style="width:100%;display:flex;gap:2px;align-items:flex-end;justify-content:center;height:100px;">
              <div style="width:7px;background:${barColor};height:${ordH}px;border-radius:2px 2px 0 0;"></div>
              <div style="width:7px;background:${pageColor};height:${pagH}px;border-radius:2px 2px 0 0;"></div>
            </div>
            <div style="font-size:9px;color:${isPeak ? '#d97706' : '#64748b'};font-weight:${isPeak ? '700' : '500'};margin-top:4px;white-space:nowrap;">${h.label.replace(' ', '')}</div>
          </div>
        `;
      }).join('');
    }

    // Volume Distribution
    const totalP = v.totalPages || (v.bwPages + v.colorPages) || 1;
    const bwPercent = Math.round(((v.bwPages || 0) / totalP) * 100);
    const colorPercent = 100 - bwPercent;

    const bwBar = document.getElementById('fin-bw-bar');
    const colorBar = document.getElementById('fin-color-bar');
    const bwTxt = document.getElementById('fin-bw-pages');
    const colorTxt = document.getElementById('fin-color-pages');

    if (bwBar) bwBar.style.width = `${bwPercent}%`;
    if (colorBar) colorBar.style.width = `${colorPercent}%`;
    if (bwTxt) bwTxt.innerText = `${v.bwPages || 0} pages (${bwPercent}%)`;
    if (colorTxt) colorTxt.innerText = `${v.colorPages || 0} pages (${colorPercent}%)`;

    // Duplex vs Simplex & Paper Saved
    const totalSheets = (v.duplexSheets + v.simplexSheets) || 1;
    const dupPercent = Math.round(((v.duplexSheets || 0) / totalSheets) * 100);
    const simpPercent = 100 - dupPercent;

    const dupBar = document.getElementById('fin-duplex-bar');
    const simpBar = document.getElementById('fin-simplex-bar');
    const dupTxt = document.getElementById('fin-duplex-sheets');
    const savedTxt = document.getElementById('fin-saved-sheets');

    if (dupBar) dupBar.style.width = `${dupPercent}%`;
    if (simpBar) simpBar.style.width = `${simpPercent}%`;
    if (dupTxt) dupTxt.innerText = `${v.duplexSheets || 0} sheets (${dupPercent}%)`;
    if (savedTxt) savedTxt.innerText = `${v.paperSheetsSaved || 0} sheets (${data.xeroxMetrics?.duplexSavePercent || 0}%)`;

    // Payment Collection Mode
    const pmt = data.payments || {};
    const totPay = (pmt.counterCashOrders + pmt.onlineUpiOrders) || 1;
    const cashPct = Math.round((pmt.counterCashOrders / totPay) * 100);
    const upiPct = 100 - cashPct;

    const cashBar = document.getElementById('fin-cash-bar');
    const upiBar = document.getElementById('fin-upi-bar');
    const cashTxt = document.getElementById('fin-cash-text');
    const upiTxt = document.getElementById('fin-upi-text');

    if (cashBar) cashBar.style.width = `${cashPct}%`;
    if (upiBar) upiBar.style.width = `${upiPct}%`;
    if (cashTxt) cashTxt.innerText = `Rs.${pmt.counterCashRupees || '0.00'} (${pmt.counterCashOrders || 0})`;
    if (upiTxt) upiTxt.innerText = `Rs.${pmt.onlineUpiRupees || '0.00'} (${pmt.onlineUpiOrders || 0})`;

    // 7-day table (now with pages column)
    const dailyTbody = document.getElementById('fin-daily-tbody');
    if (dailyTbody) {
      const rows = data.dailyTrend || [];
      if (rows.length === 0) {
        dailyTbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--text-dim);padding:20px;">No historical orders yet.</td></tr>';
      } else {
        dailyTbody.innerHTML = rows.map(r => `
          <tr>
            <td style="font-weight:600;">${escHtml(r.date)}</td>
            <td><strong style="color:#0f172a;">${r.orders}</strong> orders</td>
            <td><strong style="color:#6366f1;">${r.totalPages || 0}</strong> pg</td>
            <td>Rs.${r.grossRupees}</td>
            <td style="color:#16a34a;font-weight:700;">Rs.${r.grossRupees}</td>
          </tr>
        `).join('');
      }
    }

    // Fetch and render monthly archive
    try {
      const mdata = await apiFetch('analytics:monthly', `${config.serverUrl}/api/vendor/analytics/monthly`, { headers: hdr }, 15000, force);
      const monthlyTbody = document.getElementById('fin-monthly-tbody');
      if (monthlyTbody && mdata) {
        const months = mdata.months || [];
        if (months.length === 0) {
          monthlyTbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text-dim);padding:20px;">No monthly data yet. Data accumulates as orders are processed.</td></tr>';
        } else {
          monthlyTbody.innerHTML = months.map(m => `
            <tr>
              <td style="font-weight:700;">${escHtml(m.yearMonth)}</td>
              <td>${m.totalOrders}</td>
              <td>${m.totalPages || 0}</td>
              <td style="color:#475569;">${m.bwPages}</td>
              <td style="color:#2563eb;">${m.colorPages}</td>
              <td>Rs.${m.grossRupees}</td>
              <td style="color:#16a34a;font-weight:700;">Rs.${m.grossRupees}</td>
            </tr>
          `).join('');
        }
      }
    } catch (mErr) {
      console.warn('Monthly analytics fetch error:', mErr);
    }
  } catch (err) {
    console.error('loadAnalytics error:', err);
  }
}

// ── Subscription & Billing Quota ──────────────────────────────────────────
let _desktopSubData = null;
let _desktopBillingCycle = 'monthly';
let _desktopCycleInitialized = false;

function renderDesktopPlansGrid() {
  if (!_desktopSubData) return;
  const plans = _desktopSubData.plans || {};
  const policy = _desktopSubData.billingPolicy || { allowedBillingCycles: 'both', defaultBillingCycle: 'monthly' };
  const sub = _desktopSubData.subscription || {};

  if (policy.allowedBillingCycles === 'yearly_only') _desktopBillingCycle = 'yearly';
  else if (policy.allowedBillingCycles === 'monthly_only') _desktopBillingCycle = 'monthly';

  const mBtn = document.getElementById('desktop-btn-cycle-monthly');
  const yBtn = document.getElementById('desktop-btn-cycle-yearly');
  if (mBtn && yBtn) {
    if (policy.allowedBillingCycles === 'yearly_only') {
      mBtn.style.display = 'none';
      yBtn.style.display = 'inline-flex';
      yBtn.className = 'btn btn-primary btn-sm';
      yBtn.textContent = 'Annual Billing Only';
    } else if (policy.allowedBillingCycles === 'monthly_only') {
      mBtn.style.display = 'inline-flex';
      yBtn.style.display = 'none';
      mBtn.className = 'btn btn-primary btn-sm';
      mBtn.textContent = 'Monthly Billing Only';
    } else {
      mBtn.style.display = 'inline-flex';
      yBtn.style.display = 'inline-flex';
      mBtn.className = _desktopBillingCycle === 'monthly' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';
      yBtn.className = _desktopBillingCycle === 'yearly' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm';
      mBtn.textContent = 'Monthly';
      yBtn.textContent = 'Yearly';
    }
  }

  const grid = document.getElementById('sub-tiers-grid');
  if (!grid) return;

  const keys = ['FREE', 'STARTER', 'GROWTH', 'ENTERPRISE'].filter(k => plans[k] && plans[k].enabled !== false);
  grid.innerHTML = keys.map(k => {
    const p = plans[k];
    const isCurrent = sub.plan === k;
    const isFree = k === 'FREE';
    const isYearly = _desktopBillingCycle === 'yearly';

    const regularPrice = isFree ? 0 : (isYearly ? p.yearlyPriceRupees : p.monthlyPriceRupees);
    const effPrice = isFree ? 0 : (isYearly ? p.effectiveYearlyPriceRupees : p.effectiveMonthlyPriceRupees);
    const discPct = isFree ? 0 : (isYearly ? (p.yearlyDiscountPercent || 0) : (p.monthlyDiscountPercent || 0));
    const unitLabel = isFree ? '' : (isYearly ? '/yr' : '/mo');

    const strikeHtml = (!isFree && discPct > 0)
      ? `<span style="font-size:13px;color:var(--text-dim);text-decoration:line-through;margin-right:6px;">Rs. ${regularPrice}</span>`
      : '';
    const offPill = (!isFree && discPct > 0)
      ? `<span style="margin-left:6px;background:#dcfce7;color:#15803d;font-size:10px;font-weight:800;padding:2px 6px;border-radius:10px;">${discPct}% OFF</span>`
      : '';

    let hintHtml = '<div style="font-size:11px;color:var(--text-muted);">Free Starter</div>';
    if (!isFree) {
      if (isYearly && p.annualSavingsVsMonthlyPercent > 0) {
        hintHtml = `<div style="font-size:11px;color:#059669;font-weight:700;">Rs. ${Math.round(effPrice / 12)}/mo effective (${p.annualSavingsVsMonthlyPercent}% off vs monthly)</div>`;
      } else if (!isYearly && policy.allowedBillingCycles === 'both') {
        hintHtml = `<div style="font-size:11px;color:var(--text-muted);">or Rs. ${p.effectiveYearlyPriceRupees} / yr</div>`;
      } else {
        hintHtml = `<div style="font-size:11px;color:var(--text-muted);">${isYearly ? 'Billed annually' : 'Billed monthly'}</div>`;
      }
    }

    const limitLabel = p.monthlyOrderLimit >= 999999 ? 'Unlimited orders / mo' : `Up to ${p.monthlyOrderLimit} orders / mo`;
    const featLines = (Array.isArray(p.features) && p.features.length > 0 ? p.features.slice(0, 4) : [limitLabel])
      .map((f, idx) => `• ${idx === 0 ? `<strong>${escHtml(limitLabel)}</strong>` : escHtml(f)}`).join('<br>');

    const borderStyle = isCurrent ? 'border:2px solid #16a34a;' : (p.popular ? 'border:2px solid #2563eb;' : 'border:1px solid var(--border);');

    return `
      <div style="background:#fff;${borderStyle}border-radius:12px;padding:18px;display:flex;flex-direction:column;justify-content:space-between;position:relative;">
        ${p.popular ? '<span style="position:absolute;top:-10px;right:14px;background:#2563eb;color:#fff;font-size:10px;font-weight:800;padding:2px 8px;border-radius:10px;text-transform:uppercase;">Most Popular</span>' : ''}
        <div>
          <div style="font-size:14px;font-weight:800;color:#0f172a;">${escHtml(p.name)}</div>
          <div style="font-size:20px;font-weight:800;color:${p.popular ? '#2563eb' : '#0f172a'};margin:8px 0 4px 0;">
            ${strikeHtml}Rs. ${effPrice}<span style="font-size:11px;color:var(--text-muted);font-weight:500;"> ${unitLabel}</span>${offPill}
          </div>
          ${hintHtml}
          <div style="font-size:12px;color:#334155;margin-top:12px;line-height:1.5;">${featLines}</div>
        </div>
        ${isFree
          ? `<button class="btn btn-secondary btn-sm" style="margin-top:16px;width:100%;justify-content:center;" disabled>${isCurrent ? 'Current Plan' : 'Baseline Plan'}</button>`
          : `<button class="btn ${p.popular ? 'btn-primary' : 'btn-secondary'} btn-sm" style="margin-top:16px;width:100%;justify-content:center;" onclick="openWebBillingPortal('${k}')">${isCurrent ? 'Renew ' : 'Select '}${escHtml(p.name)}</button>`
        }
      </div>
    `;
  }).join('');
}

window.setDesktopBillingCycle = function(cycle) {
  const pol = _desktopSubData?.billingPolicy?.allowedBillingCycles || 'both';
  if (pol === 'yearly_only') cycle = 'yearly';
  if (pol === 'monthly_only') cycle = 'monthly';
  _desktopBillingCycle = cycle;
  renderDesktopPlansGrid();
};

async function loadSubscriptionFromServer(force = false) {
  if (!config || !config.agentToken) return;
  try {
    const hdr = { 'Authorization': `Bearer ${config.agentToken}` };
    const res = await fetch(`${config.serverUrl}/api/vendor/subscription`, { headers: hdr });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || !data.subscription) return;
    _lastSubscriptionFetch = Date.now();
    _desktopSubData = data;

    if (!_desktopCycleInitialized) {
      _desktopBillingCycle = data.billingPolicy?.defaultBillingCycle || 'monthly';
      _desktopCycleInitialized = true;
    }

    const sub = data.subscription;
    const planConfig = data.planConfig || {};
    const usagePct = Math.min(100, Math.max(0, data.usagePercent || 0));

    // Update Plan Name and Badge
    const planNameEl = document.getElementById('sub-plan-name');
    if (planNameEl) planNameEl.textContent = planConfig.name || sub.plan;

    const badgeTextEl = document.getElementById('sub-plan-badge-text');
    if (badgeTextEl) badgeTextEl.textContent = `Active Plan: ${sub.plan}`;

    const statusTagEl = document.getElementById('sub-status-tag');
    if (statusTagEl) {
      statusTagEl.textContent = sub.status === 'TRIAL' ? 'Active Trial' : 'Active Subscription';
      statusTagEl.style.background = sub.status === 'TRIAL' ? '#dcfce7' : '#eff6ff';
      statusTagEl.style.color = sub.status === 'TRIAL' ? '#166534' : '#1e40af';
      statusTagEl.style.borderColor = sub.status === 'TRIAL' ? '#bbf7d0' : '#bfdbfe';
    }

    // Progress Bar
    const progressBar = document.getElementById('sub-progress-bar');
    if (progressBar) {
      progressBar.style.width = `${usagePct}%`;
      if (usagePct >= 100) progressBar.style.background = '#dc2626';
      else if (usagePct >= 80) progressBar.style.background = '#d97706';
      else progressBar.style.background = '#2563eb';
    }

    const usageTextEl = document.getElementById('sub-usage-text');
    if (usageTextEl) {
      const limitStr = sub.monthlyOrderLimit >= 999999 ? 'Unlimited' : sub.monthlyOrderLimit;
      usageTextEl.textContent = `${sub.ordersThisMonth || 0} / ${limitStr} orders (${usagePct}%)`;
    }

    // 5 Stat Tiles: Used, Remaining, Monthly Limit, Total Billed, Days Left
    const statUsed = document.getElementById('sub-stat-used');
    if (statUsed) statUsed.textContent = `${sub.ordersThisMonth || 0} Orders`;

    const statRemaining = document.getElementById('sub-stat-remaining');
    if (statRemaining) {
      if (sub.monthlyOrderLimit >= 999999) {
        statRemaining.textContent = 'Unlimited';
      } else {
        const remaining = data.remainingOrders !== undefined
          ? data.remainingOrders
          : Math.max(0, sub.monthlyOrderLimit - (sub.ordersThisMonth || 0));
        statRemaining.textContent = `${remaining} Prints`;
      }
    }

    const statLimit = document.getElementById('sub-stat-limit');
    if (statLimit) statLimit.textContent = sub.monthlyOrderLimit >= 999999 ? 'Unlimited' : `${sub.monthlyOrderLimit} Orders`;

    const statTotalBilled = document.getElementById('sub-stat-total-billed');
    if (statTotalBilled) {
      statTotalBilled.textContent = `Rs. ${data.totalBilledRupees ?? 0}`;
    }

    const statDaysLeft = document.getElementById('sub-stat-days-left');
    if (statDaysLeft) {
      const daysLeft = data.daysRemaining !== undefined ? data.daysRemaining : 0;
      statDaysLeft.textContent = `${daysLeft} ${daysLeft === 1 ? 'Day' : 'Days'}`;
    }

    const gracePill = document.getElementById('sub-grace-pill');
    if (gracePill) {
      const grace = sub.graceOrdersAllowed ?? 10;
      gracePill.textContent = `Grace Buffer: +${grace} prints`;
    }

    const renewalNote = document.getElementById('sub-renewal-note');
    if (renewalNote) {
      const expRaw = sub.currentPeriodEnd || sub.expiryDate;
      const expStr = expRaw
        ? new Date(expRaw).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
        : '';
      renewalNote.textContent = expStr
        ? `Current cycle active until ${expStr} · Quota resets on the 1st of every month.`
        : 'Monthly order counter resets automatically on the 1st of every month.';
    }

    // Billing & Plan Purchase History Table
    const billingTbody = document.getElementById('sub-billing-tbody');
    if (billingTbody) {
      const history = Array.isArray(data.billingHistory) ? data.billingHistory : [];
      if (history.length === 0) {
        billingTbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--text-dim);padding:20px;">No billing records yet.</td></tr>';
      } else {
        billingTbody.innerHTML = history.map(h => {
          const dt = h.date ? new Date(h.date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '-';
          const expRaw = h.validUntil || h.expiryDate;
          const exp = expRaw ? new Date(expRaw).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '-';
          const amt = Number(h.amountRupees || 0);
          const statusColor = (h.status || '').toUpperCase() === 'PAID' ? '#16a34a' : '#2563eb';
          return `<tr>
            <td style="font-size:12px;">${escHtml(dt)}</td>
            <td style="font-weight:700;color:#0f172a;">${escHtml(h.planName || h.plan || '-')}</td>
            <td style="text-transform:capitalize;font-size:12px;">${escHtml(h.billingCycle || 'monthly')}</td>
            <td style="font-weight:700;color:#0f172a;">Rs. ${amt}</td>
            <td style="font-size:12px;color:var(--text-muted);">${escHtml(exp)}</td>
            <td><span class="badge" style="background:#f1f5f9;color:${statusColor};font-weight:700;">${escHtml(h.status || 'ACTIVE')}</span></td>
          </tr>`;
        }).join('');
      }
    }

    // Quota alert banner
    const alertBanner = document.getElementById('sub-alert-banner');
    if (alertBanner) {
      if (data.isLimitReached) {
        alertBanner.style.display = 'block';
        alertBanner.style.background = '#fef2f2';
        alertBanner.style.borderColor = '#fecaca';
        alertBanner.style.color = '#991b1b';
        alertBanner.textContent = `Monthly quota reached (${sub.ordersThisMonth}/${sub.monthlyOrderLimit}). Grace buffer prints are active to ensure counter never stops.`;
      } else if (data.isNearLimit) {
        alertBanner.style.display = 'block';
        alertBanner.style.background = '#fffbeb';
        alertBanner.style.borderColor = '#fef3c7';
        alertBanner.style.color = '#92400e';
        alertBanner.textContent = `Notice: You have used ${usagePct}% of your monthly print quota (${sub.ordersThisMonth}/${sub.monthlyOrderLimit}).`;
      } else {
        alertBanner.style.display = 'none';
      }
    }

    // Sidebar quota pill
    const sidebarQuotaText = document.getElementById('sidebar-quota-text');
    if (sidebarQuotaText) {
      const limitStr = sub.monthlyOrderLimit >= 999999 ? 'Unl.' : sub.monthlyOrderLimit;
      sidebarQuotaText.textContent = `${sub.ordersThisMonth || 0} / ${limitStr}`;
      if (usagePct >= 100) sidebarQuotaText.style.color = '#dc2626';
      else if (usagePct >= 80) sidebarQuotaText.style.color = '#d97706';
      else sidebarQuotaText.style.color = '#2563eb';
    }

    // Connected shop slug
    const shopSlugEl = document.getElementById('sub-shop-slug');
    if (shopSlugEl) shopSlugEl.textContent = config.shopSlug || 'default';

    renderDesktopPlansGrid();

  } catch (err) {
    console.error('Failed to load subscription status:', err);
  }
}

function openWebBillingPortal(planId) {
  if (!config || !config.serverUrl) return;
  const baseUrl = config.serverUrl.replace(/\/+$/, '');
  const slug = encodeURIComponent(config.shopSlug || 'default');
  let url = `${baseUrl}/vendor-portal.html?tab=plans&shop=${slug}&cycle=${encodeURIComponent(_desktopBillingCycle || 'monthly')}`;
  if (planId) url += `&upgrade=${encodeURIComponent(planId)}`;
  window.electronAPI.openExternal(url);
}

window.openWebBillingPortal = openWebBillingPortal;
window.loadSubscriptionFromServer = loadSubscriptionFromServer;
