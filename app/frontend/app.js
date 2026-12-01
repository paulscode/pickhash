'use strict';
/*
 * Dashboard front-end.
 *
 * We ship the Content-Security-Policy build of Alpine, which evaluates directives
 * with a restricted parser (no eval). So all logic lives here in the registered
 * component and the HTML templates reference only plain data properties, method
 * calls, x-model, and x-text — never inline expressions with operators.
 */

/*
 * Header converter math (pure; exported for tests at the bottom of this file).
 *
 * Three fields: SHA256 sats ('sha'), BLAKE2b sats ('b2'), fiat ('fiat'). Whichever the
 * user last typed in is the ANCHOR: its value is kept exactly as typed, and the other
 * two are derived from it, so a rate refresh never rewrites what the user entered.
 * Sats convert to each other through fiat, the same way the backend prices them, so
 * the three always agree.
 */
const FX_MAX = 1e21;   // past this a number stops being an amount anyone means

/**
 * A typed amount -> number, or null if it isn't one. Accepts 1,000,000 / 1 000 / 2.5k / 3m /
 * 1e6 / $10, and a decimal comma where it can't be grouping: 1,5 and 1.000,50 read as
 * one and a half and a thousand and a half (a 100x misreading otherwise), while 1,000 stays
 * a thousand, matching how the converter itself writes numbers.
 */
function fxParse(text) {
  let t = String(text == null ? '' : text).trim().toLowerCase().replace(/[\s_']/g, '').replace(/^[$€£¥₹₩₽₺₿]+/, '');
  if (!t) return null;
  const lastComma = t.lastIndexOf(',');
  const lastDot = t.lastIndexOf('.');
  // Grouping is only accepted in groups of three, so a typo like 1,2,3 is refused rather
  // than silently read as 123.
  const grouped = (s, sep) => s.split(sep).every((g, i) => (i === 0 ? /^\d{1,3}$/ : /^\d{3}$/).test(g));
  if (lastComma >= 0 && lastDot >= 0) {
    // Both present: whichever comes last is the decimal mark, the other is grouping.
    const [dec, grp] = lastComma > lastDot ? [',', '.'] : ['.', ','];
    const whole = t.slice(0, t.lastIndexOf(dec));
    if (!grouped(whole, grp)) return null;
    t = whole.split(grp).join('') + '.' + t.slice(t.lastIndexOf(dec) + 1);
  } else if (lastComma >= 0) {
    const commas = t.split(',').length - 1;
    const after = t.slice(lastComma + 1).replace(/[km]$/, '');
    if (commas === 1 && after.length !== 3) t = t.replace(',', '.');
    else {
      const body = t.replace(/[km]$/, '');
      if (!grouped(body, ',')) return null;
      t = t.replace(/,/g, '');
    }
  } else if (lastDot >= 0 && t.split('.').length > 2) {
    // 1.000.000: with more than one dot they can only be grouping.
    if (!grouped(t.replace(/[km]$/, ''), '.')) return null;
    t = t.replace(/\./g, '');
  }
  let mult = 1;
  if (t.endsWith('k')) { mult = 1e3; t = t.slice(0, -1); } else if (t.endsWith('m')) { mult = 1e6; t = t.slice(0, -1); }
  if (!/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(t)) return null;
  const n = Number(t) * mult;
  return Number.isFinite(n) && n >= 0 && n <= FX_MAX ? n : null;
}

/** Decimal places a currency is normally written with (JPY 0, KWD 3, most 2). */
function fxMinorDigits(code) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: String(code).toUpperCase() }).resolvedOptions().maximumFractionDigits;
  } catch { return 2; }
}

/**
 * A derived amount for display. Whole sats and normal currency precision for ordinary
 * amounts; three significant digits below 1, where rounding would show a misleading 0
 * (one SHA256 sat is a fraction of a cent; one BLAKE2b sat is a fraction of a SHA256 sat).
 */
function fxFormat(v, digits) {
  if (v == null || !Number.isFinite(v)) return '';
  if (v === 0) return '0';
  if (v < 1) return v.toLocaleString('en-US', { maximumSignificantDigits: 3 });
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * All three amounts from the anchor's. `row` is the selected currency's prices
 * ({ btc, btcb2 }: one coin in that fiat); a field whose price is missing comes out null.
 */
function fxConvert(anchor, value, row) {
  const out = { sha: null, b2: null, fiat: null };
  if (value == null || !row) return out;
  out[anchor] = value;
  let fiat = null;
  if (anchor === 'fiat') fiat = value;
  else if (anchor === 'sha' && row.btc != null) fiat = (value / 1e8) * row.btc;
  else if (anchor === 'b2' && row.btcb2 != null) fiat = (value / 1e8) * row.btcb2;
  if (fiat == null) return out;
  if (anchor !== 'fiat') out.fiat = fiat;
  if (anchor !== 'sha' && row.btc != null) out.sha = (fiat / row.btc) * 1e8;
  if (anchor !== 'b2' && row.btcb2 != null) out.b2 = (fiat / row.btcb2) * 1e8;
  return out;
}

/** "just now" / "40s ago" / "3 min ago" / "2 h ago". */
function fxAgeText(sec) {
  if (sec == null || !Number.isFinite(sec)) return '';
  if (sec < 10) return 'just now';
  if (sec < 60) return `${Math.floor(sec)}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  return `${Math.floor(sec / 3600)} h ago`;
}

const FX_REASON = {
  unreachable: 'unreachable', rate_limited: 'rate-limited', bad_response: 'unexpected response', no_price: 'no recent trades',
};

if (typeof document !== 'undefined') document.addEventListener('alpine:init', () => {
  Alpine.data('app', () => ({
    // Views (bare booleans so templates never need operators).
    onStyleguide: false,
    showApp: false,
    showWizard: false,
    showLogin: false,
    loginPassword: '',

    // Wizard step visibility (0=password, 1=keys, 2=pool, 3=fund).
    s0: false, s1: false, s2: false, s3: false,
    stepLabel: '',

    // Auth.
    passwordEnabled: false, pwManaged: false, pwManagedHint: '',
    csrf: null,

    // Form fields.
    password: '',
    mrrKey: '', mrrSecret: '',
    poolHost: '', poolPort: '', poolUser: '',
    mrrPools: [], mrrPoolPick: '', seMrrPoolPick: '',

    // Status / results.
    busy: false,
    error: '',
    keyPermsText: '',
    withdrawWarn: false,
    poolReport: null,
    poolReportText: '',
    poolWarning: '',
    poolOk: false,
    poolFailed: false,
    bareIp: false,            // tested setup endpoint is a raw IP -> offer DuckDNS
    // DuckDNS (give a raw-IP endpoint a stable name; shared by setup Step 2 + Settings endpoint card)
    duckdnsWant: true, duckdnsSub: '', duckdnsToken: '', duckdnsBusy: false,
    duckdnsReport: '', duckdnsReportClass: '', duckdnsEnabled: false, duckdnsName: '', seIsIp: false,
    // Derived gate flags kept as plain booleans (the CSP Alpine build has no precedent for method
    // calls in x-show); recomputed wherever their inputs change.
    showDuckdns: false, seShowDuckdns: false,
    depositAddr: '',
    depositConfirmed: 0,

    // --- Quote card ---
    unit: 'ph',                 // hashrate display unit: 'ph' | 'th'
    // Whether the saved unit has been adopted yet. Cleared on an algorithm switch so
    // the new algorithm's choice is picked up instead of the old one persisting.
    unitKnown: false,
    compute: 'duration',        // which field is solved for: 'spend' | 'hashrate' | 'duration'
    isSpendOut: false, isHashOut: false, isDurationOut: true,
    notSpendOut: true, notHashOut: true, notDurationOut: false,
    inSpend: '1000000',         // sats (empty-state default: 1M sats / 3 PH/s ≈ ~1 week)
    inHash: '3',                // in the current unit
    inDays: '7',                // days
    quote: null,                // latest server quote
    quoting: false,
    quoteError: '',
    breakdownOpen: false,
    _quoteTimer: null,
    _apCeilTimer: null,
    // Ceiling feed (issue #16): its status line, and whether it holds the preview's ceiling.
    ceilingSourceText: '', ceilingSourceClass: 'text-gray-500', ceilingSourceHalt: false, apFeedCapped: false, apCeilLocked: false, apCeilLockText: '', apRateCeilStanding: false,
    _refreshTimer: null,

    // Derived display (plain props so CSP templates bind bare refs, not expressions).
    unitLabelText: 'PH/s',
    qHasQuote: false,
    qHeadline: '', qFeeLine: '', qPoolLine: '', qBalance: '', qTotal: '—',
    qDurationOut: '—', qHashOut: '—', qSpendOut: '—',
    qInsufficient: false, qShortfall: false, qShortfallText: '', qCapped: false,
    qMaxCapped: false, qMaxCappedText: '', qExceedsGuard: false, qDiffEdge: false,
    qCanRent: false, qCannotRent: true, qTight: false, qRigs: [],
    // Inline cues on a COMPUTED field when its value is clamped and more input won't move it:
    //  - Duration: pinned to the rigs' max rental length (more spend can't buy more time).
    //  - Hashrate: bought the whole eligible market at this duration (more spend can't add TH).
    // Each points the eye at the field's (i) for the reason.
    durComputedPlain: true, durComputedCapped: false, durBoxClass: 'bg-navy-800/50 border-navy-600',
    hashComputedPlain: false, hashComputedCapped: false, hashBoxClass: 'bg-navy-800/50 border-navy-600',
    qMarketCapped: false, qMarketCappedText: '', qBudgetTooLow: false, qInfeasibleDuration: false,
    // Active/inactive class strings for the segmented controls (CSP-safe :class binding).
    lockSpendClass: '', lockHashClass: '', lockDurClass: '',
    unitPhClass: '', unitThClass: '',

    // Quick vs Autopilot mode (of the Rent Hashrate card). Autopilot is the default.
    rentMode: 'autopilot', modeQuick: false, modeAutopilot: true,
    mqClass: 'text-gray-500 hover:text-white', maClass: 'bg-neon-ember/15 text-neon-ember',
    apTarget: '3', apDays: '7', apBudget: '1000000',
    apBusy: false, apBusyText: '', apMaxBusy: false, apError: '', apHasEstimate: false, apShortfall: false, apPriceLimitText: '',
    apRigsText: '', apRateText: '', apBurnText: '', apRunwayText: '', apShortfallText: '', apSpendText: '', apRateCeil: '', apRateCeilTouched: false, apRateCeilAuto: true,
    apStarted: false, apStartedText: '',
    // Header converter. fxSaved is the remembered currency; fxSel mirrors the select (which
    // shows the saved one, or a stand-in while the feed can't price it). fxAnchor/fxAnchorVal
    // are the field the user last typed in and its exact value.
    fxReady: false, fxOpen: false, fxLoaded: false, fxFailed: false, fxSavedKnown: false,
    fxRates: [], fxSources: null, fxSaved: 'usd', fxSel: 'usd',
    fxServerNow: 0, fxFetchedAtMs: 0, fxNowMs: 0,
    fxAnchor: null, fxAnchorVal: null, fxBad: '', fxFlash: false,
    fxShaText: '', fxB2Text: '', fxFiatText: '',
    // Settings > Connection cards (API credentials + stratum endpoint).
    skKey: '', skSecret: '', skBusy: false, skReport: '', skReportClass: '', skUser: '',
    seHost: '', sePort: '', seWorker: '', seBusy: false, seReport: '', seReportClass: '', seWarning: '',
    seHashggAvail: false, seCurrent: '',

    // Review modal + session result.
    showReview: false, reviewBusy: false, reviewError: '',
    showMsgModal: false, msgRentalId: null, msgRigName: '', msgThread: [], msgThreadEmpty: false, msgInput: '', msgError: '', msgBusy: false,
    reviewBadge: 'DRY-RUN', reviewBadgeClass: '', sessionMode: 'dry-run',
    reconfirm: false, reconfirmText: '',
    showRehearsal: false, rehearsalBanner: '', rehearsalRows: [],
    hasSession: false, sessionSummary: '', rentals: [], hasRentals: false, emptyRentalsNote: '', stopNote: '',
    apRehearsal: false, apRehearsalBanner: '', apRehearsalRows: [],   // DRY-RUN: latest would-rent plan (plain bool for the CSP build)
    sessionState: '', sessionWinding: false, stopConfirm: false, stopBusy: false, stopBtnShow: true,
    // Browser tab: Idle / Autopilot / Quick Rent + live hashrate text.
    sessionRunLabel: 'Idle', tabHashText: '0.00 PH/s',
    // Run-mode switch (DRY-RUN <-> LIVE).
    modeIsLive: false, showModeModal: false, modeBusy: false, modeError: '', modeTyped: '', modeNeedsTyped: false,

    // --- Dashboard hero + charts + alerts ---
    chartRange: 'all', hasMetrics: false,
    cls6h: '', cls24h: '', cls7d: '', clsAll: '',
    // hero tiles
    heroActive: false, heroDelivered: '0.00', heroUnit: 'PH/s', heroTarget: '',
    heroPct: '0%', heroPctClass: '', heroSpent: '', heroBudget: '', heroChip: 'DRY-RUN', heroChipClass: '',
    // delivered chart (flattened server model -> bare props; NO x-for inside <svg>)
    dLine: '', dArea: '', dTargetPath: '', dTargetLabel: '', dGridPath: '', dYMaxLabel: '', dXLabels: [], dUnit: '', dPoints: [],
    // stacked per-rental bands (top-5 + others) — fixed 6 slots so the SVG needs no x-for
    hasBands: false, showSingleArea: true, deliveredLegend: [],
    band0: '', band1: '', band2: '', band3: '', band4: '', band5: '',
    fill0: 'transparent', fill1: 'transparent', fill2: 'transparent', fill3: 'transparent', fill4: 'transparent', fill5: 'transparent',
    // spend chart
    sLine: '', sArea: '', sCeilPath: '', sCeilLabel: '', sGridPath: '', sYMaxLabel: '', sXLabels: [],
    // market chart
    mLowest: '', mLast10: '', mGridPath: '', mYMaxLabel: '', mXLabels: [], mUnit: '', mHasData: false,
    mPayLine: '', mCheapVal: '—', mLast10Val: '—', mPayShow: false, mPayVal: '—', mPayLabel: 'you',
    // Hash Value comparison (your pay-rate vs market rate)
    hvAvail: false, hvShowHint: false, hvBadge: '', hvBadgeClass: 'text-gray-500 border-navy-600', hvPay: '—', hvMarket: '—', hvEff: '—',
    phPayLine: '', phCheapVal: '—', phLast10Val: '—', phPayShow: false, phPayVal: '—', phPayLabel: 'you',
    // crosshair
    crossShow: false, crossX: 0, tipX: 0, tipTextX: 0, tipText: '',
    // alerts strip
    alertsList: [], hasAlerts: false,
    // history view
    showHistory: false, historySessions: [], historyEmpty: false, appReady: false,
    showSettings: false, settingsGroups: [], diagText: { mrr: '', mode: '', tick: '', hashgg: '', fallback: '' },
    fallbackEnabled: true,
    rerouteDeadRigs: true,   // sub-option of the fallback pool (surfaced beside it, not in the generic list)
    // Whether the ACTIVE algorithm has a fallback pool at all, which is a different
    // question from whether the user wants one. Defaults true so the card does not
    // flash its "unavailable" state on first paint before /api/diag answers.
    fallbackAvailable: true,
    fallbackPoolName: 'the fallback pool',
    // Nothing about the fallback is shown until /api/diag has answered, so neither the
    // switch nor the "unavailable" notice can flash the wrong state on first paint.
    fallbackKnown: false,
    fallbackReason: '',
    algoShort: '',
    showMarket: false, marketEmpty: false, hasMarket: false, mktSummary: '', cheapText: '', cheapSub: '', cheapClass: '', marketRegions: [], regionsEmpty: false,
    // The active algorithm's price unit, from the API. Every "sats/<unit>·day" label
    // reads from this rather than hardcoding PH, which is only right for sha256ab.
    priceUnit: 'ph',
    // The active algorithm. `algoKnown` gates the header badge so it never paints one
    // algorithm's name before the first status call answers: a badge that is briefly
    // wrong is worse than one briefly absent, since its whole job is to be trusted at
    // a glance.
    algoKnown: false,
    algoSlug: '',
    algoShort: '',
    algoDisplay: '',
    algoChoices: [],
    algoPick: '',
    algoBusy: false,
    algoNote: '',
    algoNoteClass: 'text-gray-500',
    detectNote: '',
    // Which HashGG the endpoint is read from. Offered in the wizard as well as in
    // Settings, because Settings is behind the setup gate and cannot be reached until
    // setup finishes.
    hashggSource: '',
    hashggSources: [],
    // Distinct colours, not shades: the point is that a screenshot taken from one
    // mode cannot be mistaken for the other.
    get algoBadgeClass() {
      return this.algoSlug === 'sha256ab'
        ? 'text-neon-ember border-neon-ember/40 bg-neon-ember/10'
        : 'text-neon-green border-neon-green/40 bg-neon-green/10';
    },
    impactUnit: 'TH·days',
    get rateUnit() { return `sats/${this.priceUnit.toUpperCase()}·day`; },
    // TH in one price unit: 1000 for an algorithm quoted per PH, 1 for one quoted per TH.
    get thPerPriceUnit() { return this.priceUnit === 'ph' ? 1000 : 1; },
    impactHasData: false, impactTotal: '0 TH·days', impactLine: '', impactArea: '', impactGridPath: '', impactXLabels: [], impactYMaxLabel: '', impactPoints: [],
    impCrossShow: false, impCrossX: 0, impTipX: 0, impTipTextX: 0, impTipText: '',
    phLowest: '', phLast10: '', phGridPath: '', phYMaxLabel: '', phXLabels: [], phHasData: false,
    navDashClass: 'tab-active pb-1', navHistClass: 'hover:text-white pb-1', navSetClass: 'hover:text-white pb-1', navMktClass: 'hover:text-white pb-1',

    // Balance + deposit + info popovers.
    balanceBig: '—', hasUnconfirmed: false, balanceUnconfText: '',
    showDeposit: false, depositAddr2: '',
    // Inline info tips: one open at a time. Bare booleans + a bare text prop so the CSP
    // templates bind plain refs (x-show="tipSpend", x-text="infoTipText"), never expressions.
    infoOpen: '', infoTipText: '',
    tipSpend: false, tipHashrate: false, tipDuration: false, tipLock: false,
    tipBlended: false, tipMarket: false, tipBalance: false,
    qHasBlocking: false, qHasNotes: false,

    // Plain-language explainers for the (i) icons.
    // Plain-language explainers for the (i) icons. A getter, because two of them name a
    // unit and the unit is the algorithm's: a tooltip reading "sats per PH per day"
    // beside a per-TH number is worse than no tooltip, since it is what the user
    // consults when they are unsure.
    get INFO() {
      return {
        spend: 'How many sats you want to spend — the 3% MiningRigRentals fee is already included. Pickhash packs the cheapest reliable rigs to fit.',
        hashrate: `The total mining power to rent, shown in ${this.unitLabelText} (1 PH/s = 1,000 TH/s). Use the PH/s ⇄ TH/s toggle to switch.`,
        duration: 'How long the rented rigs run. MRR rentals are a fixed length and paid up front — this is the actual length Pickhash will buy.',
        lock: 'Choose which field to solve for. Fill the other two and Pickhash computes this one from the live order book.',
        blended: `The average price across the packed rigs, in ${this.rateUnit} — what you are effectively paying for hashrate.`,
        market: 'How your blended price compares to the last 10 rentals on the market — a quick read on whether hashrate is cheap right now.',
        balance: 'Your confirmed MiningRigRentals balance — what you can spend now. Deposits need 3 confirmations before they clear.',
      };
    },

    async init() {
      this.onStyleguide = window.location.pathname === '/styleguide';
      if (!this.onStyleguide) await this.refresh();
      this.updateDocTitle();
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },

    // Browser tab title + meta description: page · mode · hashrate.
    updateDocTitle() {
      let page = 'Pickhash';
      if (this.showLogin) page = 'Login';
      else if (this.showWizard) page = 'Setup';
      else if (this.showMarket) page = 'Market';
      else if (this.showHistory) page = 'History';
      else if (this.showSettings) page = 'Settings';
      else if (this.showApp || this.appReady) page = 'Dashboard';
      const mode = this.sessionRunLabel || 'Idle';
      const hash = this.tabHashText || this.fmtHashTh(0);
      const title = `${page} · ${mode} · ${hash} · Pickhash`;
      if (document.title !== title) document.title = title;
      const meta = document.querySelector('meta[name="description"]');
      if (meta) {
        const desc = `Pickhash ${page}: ${mode}, ${hash}.`;
        if (meta.getAttribute('content') !== desc) meta.setAttribute('content', desc);
      }
    },

    async refresh() {
      this.showLogin = false; this.showWizard = false; this.showApp = false; this.showHistory = false; this.showSettings = false; this.showMarket = false; this.appReady = false;
      const auth = await this.getJson('/api/auth/state');
      this.passwordEnabled = !!auth.password_enabled;
      this.pwManaged = !!auth.managed;
      this.pwManagedHint = auth.managed_path
        ? `Your dashboard password is set by your platform. ${auth.managed_path}`
        : 'Your dashboard password is managed by your platform configuration.';
      this.csrf = auth.csrf || null;
      // Password set but no valid session -> show the login screen.
      if (this.passwordEnabled && !auth.authed) { this.showLogin = true; this.updateDocTitle(); return; }
      this.fxStart();   // the header converter works from here on, wizard included
      const setup = await this.getJson('/api/setup/state');
      if (setup.completed) { this.appReady = true; this.showApp = true; this.initApp(); this.updateDocTitle(); return; }
      this.showWizard = true;
      // The wizard offers the algorithm choice, and cannot reach the routes the app uses.
      await this.loadAlgorithm();
      // Resume at the first incomplete step: if the MRR key is already stored, skip
      // the password/keys steps and land on the pool step.
      if (setup.configured) this.goStep(2);
      else this.goStep(this.passwordEnabled ? 1 : 0);
      this.updateDocTitle();
    },

    async login() {
      this.error = ''; this.busy = true;
      const r = await this.send('POST', '/api/auth/login', { password: this.loginPassword });
      this.busy = false;
      if (!r.ok) { this.error = r.status === 429 ? 'Too many attempts — wait a moment and try again.' : 'Wrong password.'; return; }
      this.csrf = r.json.csrf; this.loginPassword = '';
      await this.refresh();
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },

    goStep(n) {
      this.s0 = n === 0; this.s1 = n === 1; this.s2 = n === 2; this.s3 = n === 3;
      this.stepLabel = ['Password', 'Connect', 'Pool', 'Fund'][n] || '';
      this.error = '';
      if (n === 2) this.loadMrrPools();   // offer the account's saved pools as a prefill
    },

    // The session expired mid-use (a gated call returned 401/403). Drop to the login screen and
    // stop the app — its polling is gated on showApp — instead of silently spamming 401s and
    // leaving a stale page up. A manual refresh should not be the only way back to login.
    handleAuthLost() {
      if (this.showLogin) return;   // already there (e.g. a wrong-password login attempt)
      this.fxStop();
      this.showApp = false; this.showHistory = false; this.showSettings = false; this.showMarket = false; this.appReady = false;
      this.passwordEnabled = true; this.showLogin = true;
      this.updateDocTitle();
    },

    // --- API helpers ---
    async getJson(path) {
      try {
        const res = await fetch(path);
        if (res.status === 401 || res.status === 403) { this.handleAuthLost(); return {}; }
        return await res.json();
      } catch { return {}; }
    },
    async send(method, path, body) {
      const headers = { 'content-type': 'application/json' };
      if (this.csrf) headers['x-csrf-token'] = this.csrf;
      try {
        const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
        if (res.status === 401 || res.status === 403) { this.handleAuthLost(); return { ok: false, status: res.status, json: {} }; }
        let json = {};
        try { json = await res.json(); } catch { /* empty body */ }
        return { ok: res.ok, status: res.status, json };
      } catch {
        // Network drop / abort — never throw, so callers reliably reset `busy`.
        return { ok: false, status: 0, json: {} };
      }
    },

    // --- Step 0: password ---
    async submitPassword() {
      this.error = ''; this.busy = true;
      const r = await this.send('POST', '/api/auth/set-password', { password: this.password });
      this.busy = false;
      if (!r.ok) { this.error = r.json.error === 'password_too_short' ? 'Choose a password of at least 8 characters.' : 'Could not set the password.'; return; }
      this.csrf = r.json.csrf; this.passwordEnabled = true; this.password = '';
      this.goStep(1);
    },

    // --- Step 1: MRR keys ---
    async submitKeys() {
      this.error = ''; this.busy = true;
      const r = await this.send('POST', '/api/setup/mrr-keys', { key: this.mrrKey, secret: this.mrrSecret });
      this.busy = false;
      if (!r.ok) {
        if (r.json.error === 'rent_permission_required') this.error = 'This key is missing the Rental (rent) permission.';
        else if (r.json.error === 'auth_failed') this.error = 'Could not authenticate — check the key and secret.';
        else this.error = 'Could not validate the key.';
        return;
      }
      const perms = r.json.permissions || {};
      this.keyPermsText = `rent: ${perms.rent} · withdraw: ${perms.withdraw} · rigs: ${perms.rigs}`;
      this.withdrawWarn = !!r.json.withdraw_capable;
      this.mrrSecret = '';
      this.goStep(2);
    },

    // --- Step 2: pool ---
    // Split a pasted "host:port" or "stratum+tcp://host:port" into the two fields, so
    // the user can see what will be used (mirrors the server-side normalization).
    normalizeHost() {
      let host = String(this.poolHost || '').trim();
      let port = String(this.poolPort || '').trim() !== '' ? Number(this.poolPort) : null;
      host = host.replace(/^\w+(\+\w+)?:\/\//i, '').replace(/[/?#].*$/, '').trim();
      const v6 = host.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (v6) { host = v6[1]; if (v6[2]) port = Number(v6[2]); }
      else { const hp = host.match(/^([^:]+):(\d+)$/); if (hp) { host = hp[1]; port = Number(hp[2]); } }
      this.poolHost = host;
      if (port) this.poolPort = String(port);
    },

    // --- Saved MRR pools: prefill the endpoint from one already on the account ---
    // A convenience only. Picking one fills host, port and worker; Test endpoint still
    // runs, because that is where the rental-worker check and the raw-IP/DuckDNS offer
    // live, and the per-rental username is derived from the address either way.
    async loadMrrPools() {
      let r = null;
      try { r = await this.getJson('/api/setup/mrr-pools'); } catch { r = null; }
      // Not awaited by Settings, and re-run on an algorithm switch: a slower reply for the algorithm
      // switched away from must not land last and offer the other market's pools.
      if (r && r.algo && this.algoSlug && r.algo !== this.algoSlug) return;
      const pools = r && Array.isArray(r.pools) ? r.pools : [];
      // Keep the option text short: a native <select> list sizes itself to its longest option and
      // spills past the card otherwise. The address is abbreviated (the full worker lands in the
      // field anyway), host:port is not repeated when the pool's name already carries it (the
      // pools this app creates are named that way), and a raw IP is called out so an endpoint
      // and the name later given to it read as two different things, which on MRR they are.
      const brief = (u) => (u.length > 22 ? `${u.slice(0, 10)}…${u.slice(-8)}` : u);
      const isIp = (h) => /^[0-9.]+$/.test(h) || h.includes(':');
      this.mrrPools = pools.map((pl) => {
        const hp = `${pl.host}:${pl.port}`;
        const head = /^pickhash:/.test(pl.name) ? `${hp} (Pickhash's own)` : `${(pl.name || pl.id).slice(0, 24)} · ${hp}${isIp(pl.host) ? ' (raw IP)' : ''}`;
        return { ...pl, label: `${head} · ${brief(pl.user)}` };
      });
      // The <select>s bind to these; reset them only once the new options are rendered.
      this.$nextTick(() => { this.mrrPoolPick = ''; this.seMrrPoolPick = ''; });
    },
    pickMrrPool(target) {
      const id = target === 'settings' ? this.seMrrPoolPick : this.mrrPoolPick;
      const pl = this.mrrPools.find((x) => x.id === id);
      if (!pl) return;
      if (target === 'settings') {
        this.seHost = pl.host; this.sePort = String(pl.port || ''); this.seWorker = pl.user;
        this.seReport = ''; this.seWarning = '';
      } else {
        this.poolHost = pl.host; this.poolPort = String(pl.port || ''); this.poolUser = pl.user;
        this.poolReport = null; this.poolOk = false; this.poolFailed = false; this.poolWarning = '';
        this.detectNote = `Filled from your saved MRR pool “${pl.name || pl.id}”. Test it before continuing.`;
      }
    },

    async detect() {
      this.busy = true;
      // Pass the chosen source explicitly. The wizard cannot store one yet, and the
      // endpoint has to come from the HashGG the user picked, not a stored default.
      const q = this.hashggSource ? `?source=${encodeURIComponent(this.hashggSource)}` : '';
      const r = await this.getJson('/api/setup/hashgg-detect' + q);
      this.busy = false;
      const label = (r.candidates || []).find((c) => c.source === r.source);
      if (r.reachable && r.publicEndpoint) {
        this.poolHost = r.publicEndpoint.host;
        this.poolPort = String(r.publicEndpoint.port);
        // Name the source. Two HashGGs can be installed, they expose different Datum
        // Gateways, and the endpoint they hand back looks identical either way — so
        // which one it came from is the only thing distinguishing a working setup from
        // hashrate pointed at the wrong chain.
        this.detectNote = `Endpoint from ${label ? label.label : 'HashGG'}, for ${this.algoDisplay}.`;
      } else {
        this.detectNote = '';
        const other = (r.candidates || []).find((c) => c.source !== r.source && c.reachable);
        this.error = other
          ? `${label ? label.label : 'HashGG'} was not detected, but ${other.label} is running. If that is the one serving your gateway, pick it next to Auto-detect and try again.`
          : 'HashGG was not detected — enter your endpoint manually.';
      }
    },
    async testPool() {
      this.error = ''; this.busy = true; this.poolReport = null;
      const r = await this.send('POST', '/api/setup/pool-test', { host: this.poolHost, port: this.poolPort, user: this.poolUser });
      this.busy = false;
      if (!r.ok) { this.error = this.poolTestErr(r.json && r.json.error); return; }
      this.poolReport = r.json;
      this.poolOk = !!r.json.ok;
      this.poolFailed = !r.json.ok;
      this.poolWarning = [r.json.warning, this.gatewayNote(r.json.gateway)].filter(Boolean).join(' ');
      this.bareIp = !!r.json.bare_ip;   // a raw IP -> surface the DuckDNS naming option
      this.duckdnsReport = '';
      this.showDuckdns = this.poolOk && this.bareIp && !this.duckdnsEnabled;
      if (this.showDuckdns && !this.duckdnsSub) this.suggestDuckdnsSub();   // offer a name before the user has to think of one
      const pr = r.json.probe || {};
      // Distinguish the two failures. A username that works as typed but not in the form
      // rentals send reads as a working endpoint otherwise, and costs money later rather
      // than here.
      this.poolReportText = this.poolOk
        ? `Endpoint serves work (subscribe ${pr.msToSubscribe}ms, first work ${pr.msToFirstWork}ms, difficulty ${pr.difficulty}).${this.diffSupportNote(r.json.supports_password_diff)}`
        : (r.json.probe && r.json.probe.gotWork && r.json.rental_worker_ok === false)
          ? `The endpoint serves work for that username, but not for the one rentals send (${r.json.rental_worker}). Each rental connects as your-address.r<rental-id>, so this pool has to accept a worker name after the address. Check the address is right for this pool.`
          : `Endpoint reachable: ${pr.reachable}, but no work received (${pr.error || 'no work'}). Check that Datum is running.`;
    },
    /*
     * What this endpoint does with a per-rental difficulty request, as a sentence to
     * append to a successful test.
     *
     * Rentals ask for a difficulty suited to each rig, in the Stratum password, because
     * that is the only field a marketplace rental passes through to the pool. A gateway
     * that ignores the request runs every rig at one difficulty instead, and since MRR
     * reads delivered hashrate from accepted shares, a rig far from its own difficulty
     * reads noisily. So "not supported" is worth saying: it is not a failure, but it is
     * the difference between an accurate delivery reading and a disputed refund.
     *
     * null means the test did not get far enough to establish it, and says nothing.
     */
    /*
     * What the endpoint's Datum Gateway means for rented rigs, as a warning sentence, or ''
     * when there is nothing to say (it is ready, or nothing is known). See backend gateway.js.
     */
    gatewayNote(g) {
      if (!g || (g.status !== 'outdated' && g.status !== 'disabled')) return '';
      const store = g.store || {};
      const where = `${store.name || 'PaulsCode store'}${store.url ? ` (${store.url}${store.how ? `; ${store.how}` : ''})` : ''}`;
      if (g.status === 'disabled') {
        return 'Your Datum Gateway can give each rented rig its own difficulty, but that is switched off. Turn on \u201cServe miners below the pool\u2019s minimum difficulty\u201d in its settings, otherwise a busy gateway pushes every rented rig to the pool\u2019s minimum difficulty.';
      }
      return `If this endpoint is a Datum Gateway, it can\u2019t give rented rigs their own difficulty. A pool that sizes its minimum difficulty to your gateway\u2019s total hashrate then pushes every rented rig far above what it suits: rig owners see a \u201cHigh Worker Difficulty\u201d warning, MRR\u2019s delivery readings turn choppy, and rigs reconnect every few minutes. Install ${g.app || 'Datum Gateway'} from the ${where} to fix this.`;
    },
    diffSupportNote(supports) {
      if (supports === true) return ' Each rental will run at a difficulty suited to its own rig.';
      if (supports === false) return ' This endpoint ignores per-rental difficulty requests, so every rental runs at that difficulty. A gateway that accepts them lets each rig run at one suited to its size, which gives MRR a more reliable delivery reading.';
      return '';
    },
    poolTestErr(e) {
      return e === 'endpoint_not_allowed' ? 'That address can’t be used as a stratum endpoint (link-local/metadata ranges are blocked).'
        : e === 'host_unresolvable' ? 'That host couldn’t be resolved — check the spelling.'
        : e === 'rate_limited' ? 'Slow down a moment and try again.'
        : e === 'invalid_address' ? 'That payout address fails its checksum, so it has a typo in it. Rentals would be credited to an address nobody holds. Copy it again from your wallet. Not saved.'
        : 'Enter a valid host, port, and worker username.';
    },
    async toFund() {
      this.error = ''; this.busy = true;
      const b = await this.send('POST', '/api/setup/bootstrap');
      if (!b.ok) {
        this.busy = false;
        this.error = 'Could not set up the MRR pool/profile — check your endpoint and try again.';
        return;
      }
      const d = await this.getJson('/api/setup/deposit');
      this.busy = false;
      this.depositAddr = d.address || '';
      this.depositConfirmed = d.confirmed_sats || 0;
      this.goStep(3);
      this.$nextTick(() => this.renderQr());
    },
    renderQr() {
      try {
        const el = document.getElementById('depositQr');
        if (el && this.depositAddr && window.QRCode && window.QRCode.toCanvas) {
          el.innerHTML = '';
          const c = document.createElement('canvas');
          el.appendChild(c);
          window.QRCode.toCanvas(c, this.depositAddr, { width: 168 });
        }
      } catch { /* QR is a nice-to-have */ }
    },

    // --- Quote card ---
    initApp() {
      // Start once: land on the empty-state default and price it, then live-refresh.
      if (this._refreshTimer) return;
      this.setComputeFlags();
      this.setUnitClasses();
      this.setRangeClasses();
      this.refreshStatus();
      this.refreshBalance();
      this.refreshMetrics();
      if (this.modeQuick) this.scheduleQuote(0);   // Autopilot is default; only price Quick on load
      // Live re-price every 30s — but NOT while the review modal is open, or a background
      // reprice would swap the quote id out from under the user mid-confirm.
      this._refreshTimer = setInterval(() => {
        // Background re-price: quick mode only (never re-price behind the autopilot form),
        // never over an open review, and silent so it doesn't flash "Pricing…" when idle.
        if (this.showApp && this.modeQuick && !this.quoting && !this.showReview && !this.hasSelection()) this.runQuote({ silent: true });
      }, 30000);
      // Charts + status refresh on a gentler cadence. Paused while the user has an active
      // text selection so a refresh can't clobber a copy in progress (e.g. dispute evidence).
      this._metricsTimer = setInterval(() => {
        if (this.hasSelection()) return;
        if (this.showApp) { this.refreshStatus(); this.refreshMetrics(); }
        else if (this.showHistory) { this.loadHistory(); }   // keep History (incl. dispute countdowns) current while viewing
        // Keep diagnostics (tick freshness) live, and the ceiling feed's status under its URL.
        else if (this.showSettings) { this.loadDiag(); this.refreshStatus(); }
        else if (this.showMarket) { this.loadMarket(); }     // keep market depth/price current
      }, 15000);
    },

    // --- Charts / metrics ---
    setRangeClasses() {
      const on = 'text-neon-ember bg-neon-ember/10 border-neon-ember/40';
      const off = 'text-gray-500 border-navy-600 hover:text-white';
      this.cls6h = this.chartRange === '6h' ? on : off;
      this.cls24h = this.chartRange === '24h' ? on : off;
      this.cls7d = this.chartRange === '7d' ? on : off;
      this.clsAll = this.chartRange === 'all' ? on : off;
    },
    setRange(r) { this.chartRange = r; this.setRangeClasses(); this.refreshMetrics(); },
    async refreshMetrics() {
      const m = await this.getJson('/api/metrics?range=' + this.chartRange);
      if (!m || !m.delivered) return;
      this.applyChart(m);
    },
    applyChart(m) {
      const d = m.delivered;
      this.hasMetrics = (d.series[0].points || []).length > 0;
      // Prefer the stacked per-rental bands; fall back to the single delivered area when
      // there are no per-rental samples yet.
      const st = m.delivered_stacked;
      const bands = (st && st.bands) || [];
      this.hasBands = bands.length > 0;
      this.showSingleArea = !this.hasBands;
      for (let i = 0; i < 6; i += 1) {
        this['band' + i] = bands[i] ? bands[i].path : '';
        this['fill' + i] = bands[i] ? bands[i].fill : 'transparent';
      }
      this.deliveredLegend = bands.map((b, i) => ({ key: `lg${i}`, label: b.label, style: `background:${b.fill}` }));
      if (this.hasBands) {
        this.dArea = ''; this.dLine = st.totalLine; this.dPoints = st.totalPoints;
        this.dTargetPath = st.target.path; this.dUnit = st.y.unit; this.dGridPath = st.gridPath;
        this.dYMaxLabel = st.yMaxLabel; this.dXLabels = st.x.map((t) => t.label);
      } else {
        this.dLine = d.series[0].line; this.dArea = d.series[0].area; this.dPoints = d.series[0].points;
        this.dTargetPath = d.target ? d.target.path : ''; this.dUnit = d.y.unit;
        this.dGridPath = d.gridPath; this.dYMaxLabel = d.yMaxLabel; this.dXLabels = d.x.map((t) => t.label);
      }
      const s = m.spend;
      this.sLine = s.series[0].line; this.sArea = s.series[0].area;
      this.sCeilPath = s.ceiling ? s.ceiling.path : ''; this.sCeilLabel = s.ceiling ? `budget ${this.fmtSats(s.ceiling.sats)}` : '';
      this.sGridPath = s.gridPath; this.sYMaxLabel = s.yMaxLabel; this.sXLabels = s.x.map((t) => t.label);
      const mk = m.market;
      this.mHasData = (mk.series[0].points || []).length > 0;
      this.mLowest = mk.series[0].line; this.mLast10 = mk.series[1].line; this.mUnit = mk.y.unit;
      this.mGridPath = mk.gridPath; this.mYMaxLabel = mk.yMaxLabel; this.mXLabels = mk.x.map((t) => t.label);
      this.mPayLine = mk.pay_line || '';
      const mv = this.mktLegendVals(mk);
      this.mCheapVal = mv.cheap; this.mLast10Val = mv.last10; this.mPayShow = mv.payShow; this.mPayVal = mv.pay; this.mPayLabel = mv.payLabel;
      // Hero: latest delivered vs target — read from the SAME series the chart shows
      // (stacked total when bands are up, else the aggregate) so the numeral, %, axis
      // label and crosshair never disagree.
      const heroSeries = this.hasBands ? { points: st.totalPoints, unit: st.y.unit, targetTh: st.target.th } : { points: d.series[0].points, unit: d.y.unit, targetTh: d.target ? d.target.th : 0 };
      const pts = heroSeries.points;
      if (pts.length) {
        const last = pts[pts.length - 1].vy;
        const target = heroSeries.targetTh;
        const div = heroSeries.unit === 'PH/s' ? 1000 : 1;
        const dp = heroSeries.unit === 'PH/s' ? 2 : 0;
        this.heroActive = true;
        this.heroUnit = heroSeries.unit;
        // Only while a session runs: after one ends the charts still hold its history, and the tab
        // would otherwise keep showing its last hashrate next to "Idle".
        if (this.hasSession) this.tabHashText = `${(last / div).toFixed(dp)} ${heroSeries.unit}`;
        this.countUp('heroDeliveredNum', last / div, (v) => { this.heroDelivered = v.toFixed(dp); }, dp);
        this.heroTarget = `of ${(target / div).toFixed(dp)} ${heroSeries.unit} target`;
        const pct = target > 0 ? Math.round((last / target) * 100) : 0;
        this.heroPct = pct + '%';
        this.heroPctClass = pct >= 95 ? 'text-neon-green' : pct >= 90 ? 'text-neon-yellow' : 'text-neon-flame';
      }
      this.updateDocTitle();
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },
    // Lightweight count-up tween for the hero numeral (the "count rather than snap" feel).
    countUp(key, target, setter, dp) {
      const from = this['_' + key] != null ? this['_' + key] : 0;
      const t0 = performance.now();
      const dur = 500;
      const tick = (t) => {
        const k = Math.min(1, (t - t0) / dur);
        const eased = 1 - Math.pow(1 - k, 3);
        setter(from + (target - from) * eased);
        if (k < 1) requestAnimationFrame(tick);
        else this['_' + key] = target;
      };
      requestAnimationFrame(tick);
    },
    onCrosshair(ev) {
      if (!this.dPoints.length) return;
      const svg = ev.currentTarget;
      const rect = svg.getBoundingClientRect();
      const vx = ((ev.clientX - rect.left) / rect.width) * 800;   // viewBox is 800 wide
      let nearest = this.dPoints[0];
      for (const p of this.dPoints) { if (Math.abs(p.x - vx) < Math.abs(nearest.x - vx)) nearest = p; }
      this.crossShow = true; this.crossX = nearest.x;
      this.tipX = Math.min(716, Math.max(4, nearest.x - 42)); this.tipTextX = this.tipX + 42;
      const div = this.dUnit === 'PH/s' ? 1000 : 1;
      const dp = this.dUnit === 'PH/s' ? 2 : 0;
      this.tipText = `${(nearest.vy / div).toFixed(dp)} ${this.dUnit}`;
    },
    hideCrosshair() { this.crossShow = false; },
    onImpactCrosshair(ev) {
      if (!this.impactPoints.length) return;
      const rect = ev.currentTarget.getBoundingClientRect();
      const vx = ((ev.clientX - rect.left) / rect.width) * 800;
      let nearest = this.impactPoints[0];
      for (const p of this.impactPoints) { if (Math.abs(p.x - vx) < Math.abs(nearest.x - vx)) nearest = p; }
      this.impCrossShow = true; this.impCrossX = nearest.x;
      this.impTipX = Math.min(716, Math.max(4, nearest.x - 42)); this.impTipTextX = this.impTipX + 42;
      this.impTipText = `${nearest.vy.toFixed(nearest.vy < 10 ? 2 : 1)} ${this.impactUnit}`;
    },
    hideImpactCrosshair() { this.impCrossShow = false; },
    async ackAlert(id) {
      await this.send('POST', '/api/alerts/ack', { id });
      await this.refreshStatus();
    },
    alertChipClass(sev) {
      return sev === 'critical' ? 'bg-neon-pink/10 text-neon-pink border-neon-pink/30'
        : sev === 'warning' ? 'bg-neon-yellow/10 text-neon-yellow border-neon-yellow/30'
          : 'bg-neon-green/10 text-neon-green border-neon-green/30';
    },
    alertText(a) {
      const c = a.context || {};
      const map = {
        rental_underdelivering: `${c.name || 'A rig'} is under-delivering (${c.percent != null ? Math.round(c.percent) + '%' : 'low'})`,
        rental_offline: `${c.name || 'A rig'} is offline`,
        endpoint_down: `Your stratum endpoint is unreachable — new rentals are paused`,
        gateway_outdated: c.status === 'disabled'
          ? 'Your Datum Gateway can give rented rigs their own difficulty, but it is switched off \u2014 turn on \u201cServe miners below the pool\u2019s minimum difficulty\u201d in its settings'
          : `Your stratum endpoint can\u2019t give rented rigs their own difficulty. If it is a Datum Gateway, install ${c.app || 'Datum Gateway'} from ${(c.store && c.store.url) || 'the PaulsCode store'}`,
        mrr_api_outage: `MiningRigRentals API is unreachable`,
        balance_low: `Low balance — about ${c.runway_hours != null ? c.runway_hours + 'h' : 'little'} of runway left`,
        deposit_seen: `Deposit detected — waiting for confirmations`,
        deposit_cleared: `Deposit cleared`,
        dispute_window: `A rental under-delivered — MRR usually auto-refunds the difference (see History if it doesn’t)`,
        session_ended: `Session ended`,
        refund_received: `Refund received`,
        needs_reconcile: `A rental's outcome was unclear — check MiningRigRentals for an untracked rental${c.name ? ` (${c.name})` : ''}`,
        endpoint_repaired: `Your stratum endpoint moved${c.to ? ` to ${c.to.host}:${c.to.port}` : ''} — active rentals were re-pointed to it`,
        rental_extended: `Auto-extended ${c.name || 'a rig'}${c.hours ? ` by ${c.hours}h` : ''}${c.sats ? ` (${c.sats} sats)` : ''}`,
        rental_adopted: `Recovered an untracked rental${c.mrr_id ? ` (#${c.mrr_id})` : ''} into this session — now monitored and counted`,
        rate_ceiling_hold: c.zero ? 'Autopilot is renting nothing: your blended rate ceiling is 0. Change it in the Autopilot preview or Settings to let it rent again.' : `Holding${c.active_th != null && c.target_th != null ? ` at ${this.fmtHashTh(c.active_th)}/${this.fmtHashTh(c.target_th)}` : ' below target'} — ${c.per_rig && !c.blended
          ? 'the rigs that could fill the rest are priced over your per-rig backstop (Settings, or your ceiling feed). Raise it, or wait for cheaper rigs.'
          : `your blended rate ceiling is reached${c.per_rig ? ', and the rigs left are over your per-rig backstop too' : ''}. Raise it in the Autopilot preview (or Settings, or your ceiling feed), or wait for cheaper rigs.`}`,
        ceiling_source_stale: c.zero
          ? (c.zero_from_settings
            ? 'A ceiling of 0 in your Guardrails holds your ceiling feed at 0, so autopilot and auto-extend are renting and extending nothing. Change it in Settings. Running rentals are not affected.'
            : 'Your ceiling feed says 0, so autopilot and auto-extend are renting and extending nothing until it says otherwise. Running rentals are not affected.')
          : `Your ceiling feed has no fresh reading${c.error ? ` (${c.error})` : ''}${c.age_s != null ? `; its last as_of was ${this.fmtAge(c.age_s)}` : ''}. Autopilot and auto-extend are renting and extending nothing until it does. Running rentals are not affected.`,
        price_limit_hold: `Holding${c.active_th != null && c.target_th != null ? ` at ${this.fmtHashTh(c.active_th)}/${this.fmtHashTh(c.target_th)}` : ' below target'} — the rigs that could fill the rest are priced over your market price limit${c.limit_sats_unit_day != null && c.price_unit ? ` (${this.fmtSats(c.limit_sats_unit_day)} sats/${String(c.price_unit).toUpperCase()}·day, market +${c.over_market_pct}%)` : ''}. Raise “Max price over market” in Settings if paying more is acceptable, or wait for cheaper rigs.`,
        rig_rerouted: `${c.name || 'A rig'} wasn’t mining on your pool — switched it to the fallback pool${c.messaged ? ' and messaged the owner' : ''}`,
        duckdns_update_failed: `Your endpoint's IP changed but the DuckDNS name couldn't be updated${c.name ? ` (${c.name}.duckdns.org)` : ''} — it may point at the old IP. Check your DuckDNS token.`,
        worker_repaired: (c.address_changed || c.host_changed)
          ? `Moved ${c.repaired || 'your'} active rental${c.repaired === 1 ? '' : 's'} to your ${c.address_changed ? `new payout address ${c.address || ''}` : ''}${c.address_changed && c.host_changed ? ' on ' : ''}${c.host_changed ? `saved endpoint ${c.endpoint || ''}` : ''}${c.failed ? ` (${c.failed} still to move; retrying every minute)` : ''}`
          : c.from_shared
            ? `Gave ${c.repaired || 'your'} active rental${c.repaired === 1 ? '' : 's'} ${c.repaired === 1 ? 'its' : 'their'} own worker name${c.failed ? ` (${c.failed} still to do; retrying every minute)` : ''} — ${c.repaired === 1 ? 'it was' : 'they were'} running on the shared one, still paying your address`
          : `Corrected the stratum username on ${c.repaired || 'your'} active rental${c.repaired === 1 ? '' : 's'}${c.sample && c.sample.to ? ` (now ${c.sample.to})` : ''} — some pools couldn't credit the old form, so that hashrate wasn't reaching your address`,
      };
      return map[a.kind] || a.kind;
    },
    setComputeFlags() {
      this.isSpendOut = this.compute === 'spend';
      this.isHashOut = this.compute === 'hashrate';
      this.isDurationOut = this.compute === 'duration';
      this.notSpendOut = !this.isSpendOut;
      this.notHashOut = !this.isHashOut;
      this.notDurationOut = !this.isDurationOut;
      const on = 'text-neon-ember border-neon-ember/40 bg-neon-ember/10';
      const off = 'text-gray-400 border-navy-600 hover:text-white';
      this.lockSpendClass = this.isSpendOut ? on : off;
      this.lockHashClass = this.isHashOut ? on : off;
      this.lockDurClass = this.isDurationOut ? on : off;
      this.syncComputedCue();
    },
    // Derive the computed-field cues from the current compute mode + cap state. A cue only
    // shows when that field is the COMPUTED one and it hit a clamp more input can't move.
    syncComputedCue() {
      this.durComputedPlain = this.isDurationOut && !this.qMaxCapped;
      this.durComputedCapped = this.isDurationOut && this.qMaxCapped;
      this.durBoxClass = this.durComputedCapped ? 'bg-neon-yellow/10 border-neon-yellow/30' : 'bg-navy-800/50 border-navy-600';
      this.hashComputedPlain = this.isHashOut && !this.qMarketCapped;
      this.hashComputedCapped = this.isHashOut && this.qMarketCapped;
      this.hashBoxClass = this.hashComputedCapped ? 'bg-neon-yellow/10 border-neon-yellow/30' : 'bg-navy-800/50 border-navy-600';
    },
    setUnitClasses() {
      const on = 'text-neon-ember bg-neon-ember/10';
      const off = 'text-gray-500 hover:text-white';
      this.unitPhClass = this.unit === 'ph' ? on : off;
      this.unitThClass = this.unit === 'th' ? on : off;
    },
    setCompute(mode) { this.compute = mode; this.setComputeFlags(); this.scheduleQuote(0); },
    // Adopt the saved unit on load and after a switch. Deliberately not setUnit: that
    // converts the hashrate inputs so a typed number keeps meaning the same rate, and
    // nothing here was typed against the old unit — converting would rescale the
    // defaults by a thousand.
    applyHashrateUnit(u) {
      if (u !== 'ph' && u !== 'th') return;
      if (this.unitKnown) return;
      this.unitKnown = true;
      if (u === this.unit) return;
      this.unit = u;
      this.unitLabelText = u === 'ph' ? 'PH/s' : 'TH/s';
      this.setUnitClasses();
    },
    setUnit(u) {
      if (u === this.unit) return;
      // Convert BOTH editable hashrate fields (Quick's inHash and Autopilot's apTarget) so the
      // number the user sees keeps meaning the same rate — otherwise toggling the shared unit
      // silently reinterprets the value by 1000x.
      const conv = (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return v;
        return u === 'th' ? String(Math.round(n * 1000)) : String(n / 1000);
      };
      this.inHash = conv(this.inHash);
      this.apTarget = conv(this.apTarget);
      this.apHasEstimate = false;   // a re-scaled target invalidates any shown estimate
      this.unit = u;
      this.unitLabelText = u === 'ph' ? 'PH/s' : 'TH/s';
      this.setUnitClasses();
      // Persist it: the status poll reads the saved value back, so without this the
      // toggle would snap back on the next tick.
      this.send('POST', '/api/config', { ns: 'ui', patch: { hashrate_unit: u } });
      if (!this.hasSession) {
        this.tabHashText = this.fmtHashTh(0);
        this.updateDocTitle();
      }
      this.scheduleQuote(0);
    },
    preset(sats) { this.inSpend = String(sats); this.scheduleQuote(0); },
    hashToTh() {
      const n = Number(this.inHash);
      if (!Number.isFinite(n)) return null;
      return this.unit === 'ph' ? n * 1000 : n;
    },

    // --- Autopilot ---
    setRentMode(m) {
      this.rentMode = m;
      this.modeQuick = m === 'quick';
      this.modeAutopilot = m === 'autopilot';
      const on = 'bg-neon-ember/15 text-neon-ember';
      const off = 'text-gray-500 hover:text-white';
      this.mqClass = this.modeQuick ? on : off;
      this.maClass = this.modeAutopilot ? on : off;
      this.apError = '';
      this.apRateCeilTouched = false;   // fresh context on a mode switch -> ceiling re-defaults on next Preview
      if (this.modeAutopilot) { this.qHasQuote = false; this.quoteError = ''; }
      else { this.apHasEstimate = false; this.apStarted = false; this.scheduleQuote(0); }
    },
    apPreset(sats) { this.apBudget = String(sats); this.apHasEstimate = false; },
    // The typed ceiling: a number >= 0, null when blank, or NaN when it can't be read. A number
    // input reports "6,630" or "-5" as an empty value with validity.badInput set, so that is checked
    // too: a typo must never quietly become "no cap".
    apCeilValue() {
      const el = this.$refs && this.$refs.apCeilInput;
      if (el && el.validity && el.validity.badInput) return NaN;
      const v = String(this.apRateCeil == null ? '' : this.apRateCeil).trim();
      if (v === '') return null;
      if (!/^(\d+(\.\d*)?|\.\d+)$/.test(v)) return NaN;
      return Number(v);
    },
    apCeilBad() {
      const v = this.apCeilValue();
      if (!Number.isNaN(v)) return false;
      this.apError = 'Enter the rate ceiling as a plain number (no commas or signs), 0 to rent nothing, or leave it blank for no cap.';
      return true;
    },
    apCeilTouched() {
      if (this.apCeilLocked) return;   // the feed holds it; the input is read-only
      this.apRateCeilTouched = true; this.apRateCeilAuto = false; this.apRateCeilStanding = false;   // an edited ceiling is deliberate -> sticky
      // Re-run the shown estimate under the new ceiling once typing pauses, so the rigs, rate and
      // burn above it are what LIVE would rent with that ceiling (issue #15).
      if (this._apCeilTimer) clearTimeout(this._apCeilTimer);
      if (this.apHasEstimate) this._apCeilTimer = setTimeout(() => this.apCeilRepreview(), 700);
    },
    // A preview already in flight was sent with the old ceiling, so wait for it and then re-run,
    // rather than dropping the edit and leaving a stale estimate on screen.
    apCeilRepreview() {
      this._apCeilTimer = null;
      if (!this.apHasEstimate) return;
      if (this.apBusy) { this._apCeilTimer = setTimeout(() => this.apCeilRepreview(), 300); return; }
      this.apPreview();
    },
    async apMax() {
      this.apMaxBusy = true;
      try {
        const d = await this.getJson('/api/deposit');
        if (!d || d.confirmed_sats == null) { this.apError = 'Couldn’t read your balance — try again in a moment.'; return; }
        this.apBudget = String(d.confirmed_sats);
        this.apHasEstimate = false; this.apError = '';
      } finally {
        this.apMaxBusy = false;
      }
    },
    apTargetTh() {
      const n = Number(this.apTarget);
      if (!Number.isFinite(n) || n <= 0) return null;
      return this.unit === 'ph' ? n * 1000 : n;
    },
    apParams() {
      return { targetTh: this.apTargetTh(), timeCapHours: Number(this.apDays) * 24, budgetSats: Math.round(Number(this.apBudget)) };
    },
    apValid(p) { return p.targetTh && p.timeCapHours > 0 && p.budgetSats > 0; },
    async apPreview() {
      const p = this.apParams();
      if (!this.apValid(p)) { this.apError = 'Enter a target, time cap, and budget.'; return; }
      this.apBusy = true; this.apBusyText = 'Checking the market…'; this.apError = ''; this.apStarted = false;
      // A ceiling the user has typed is sent (blank = no cap); otherwise the server applies a
      // deliberate standing one, the same value the form pre-fills.
      if (this.apRateCeilTouched && this.apCeilBad()) { this.apBusy = false; return; }
      const ceilQ = this.apRateCeilTouched ? `&blended_ceiling_sats_unit_day=${this.apCeilValue() ?? ''}` : '';
      const r = await this.getJson(`/api/autopilot/estimate?target_th=${p.targetTh}&budget_sats=${p.budgetSats}${ceilQ}`);
      this.apBusy = false;
      if (r && r.error === 'bad_ceiling') { this.apHasEstimate = false; this.apError = 'Enter the rate ceiling as a plain number (no commas or signs), 0 to rent nothing, or leave it blank for no cap.'; return; }
      if (!r || !r.estimate) { this.apHasEstimate = false; this.apError = 'Could not estimate — check your MRR connection and try again.'; return; }
      this.applyEstimate(r.estimate, p, r.current_blended_ceiling_sats_unit_day, r.ceiling_source);
    },
    applyEstimate(est, p, currentCeiling, feed) {
      this.apHasEstimate = true;
      // A ceiling feed sets the ceiling: show its value, read-only, and say where it comes from.
      this.apCeilLocked = !!feed;
      this.apFeedCapped = !!(feed && feed.ok && feed.cappedBlended);
      this.apCeilLockText = !feed ? ''
        : feed.ok ? `Set by your ceiling feed (as of ${this.fmtAge(feed.ageS)}). Change it at the source, or clear the feed URL in Settings.`
          : `Your ceiling feed has no fresh reading (${feed.error || 'stale'}), so autopilot rents nothing until it does.`;
      if (feed && feed.ok && feed.zero) {
        this.apCeilLockText = feed.zeroFromSettings
          ? 'A ceiling of 0 in your own Settings (Guardrails) holds this at 0, whatever the feed says, so autopilot rents nothing. Change it there.'
          : `Your ceiling feed says 0 (as of ${this.fmtAge(feed.ageS)}), so autopilot rents nothing until it says otherwise.`;
      } else if (feed && feed.ok && feed.cappedBlended) {
        this.apCeilLockText = `Capped by your Blended rate ceiling in Settings (the feed says ${this.fmtSats(feed.blended)}). Raise or clear it there to let the feed through.`;
      }
      if (feed) { this.apRateCeil = currentCeiling != null ? String(currentCeiling) : '0'; this.apRateCeilAuto = false; this.apRateCeilTouched = false; }
      this.apRigsText = `${est.rigCount} · ${this.fmtHashTh(est.coveredTh)}`;
      this.apRateText = est.blendedSatsUnitDay != null ? `${this.fmtSats(est.blendedSatsUnitDay)} ${this.rateUnit}` : '—';
      // The line autopilot won't cross for any single rig, and what it's judged against.
      const pl = est.priceLimit;
      this.apPriceLimitText = pl && pl.limitSatsUnitDay != null
        ? `≤ ${this.fmtSats(pl.limitSatsUnitDay)} ${this.rateUnit} · ${pl.refSource === 'last10' ? 'last-10' : 'median listed'} + ${pl.overMarketPct}%${pl.skippedRigs ? ` · ${pl.skippedRigs} skipped` : ''}`
        : '';
      // Pre-fill the blended rate ceiling. A deliberate standing setting wins (the API returns it only
      // when it was NOT an auto-suggestion); otherwise the suggested cap (estimated blend + headroom,
      // so the fill isn't strangled hugging the estimate), falling back to the bare blend. apRateCeilAuto
      // tracks whether the pre-filled value is an auto-suggestion — sent on start so an accepted
      // suggestion doesn't get persisted as a sticky ceiling that masks future suggestions. Don't
      // clobber a value the user has already typed this session.
      if (!this.apRateCeilTouched && !feed) {
        // A standing deliberate ceiling, untouched, is not sent back at start: the stored one stays
        // in charge, even if it changed after this preview (an external writer, issue #16).
        this.apRateCeilStanding = currentCeiling != null;
        if (currentCeiling != null) { this.apRateCeil = String(currentCeiling); this.apRateCeilAuto = false; }
        else {
          this.apRateCeil = est.suggestedCeilingSatsUnitDay != null ? String(est.suggestedCeilingSatsUnitDay)
            : (est.blendedSatsUnitDay != null ? String(est.blendedSatsUnitDay) : '');
          this.apRateCeilAuto = true;
        }
      }
      this.apBurnText = `${this.fmtSats(est.burnSatsHr)} sats/hr`;
      // Estimated spend through the run: burn × time cap, but never more than the budget cap
      // (whichever cap ends the run first). An estimate only — actual spend tracks live prices.
      const estSpend = est.burnSatsHr != null && p.timeCapHours > 0
        ? Math.min(p.budgetSats, Math.round(est.burnSatsHr * p.timeCapHours))
        : null;
      this.apSpendText = estSpend != null ? `≈ ${this.fmtSats(estSpend)} sats` : '—';
      if (est.runwayHours == null) {
        this.apRunwayText = 'no burn';
      } else {
        // Show the ACTUAL run length — whichever cap hits first — not the raw runway.
        const budgetEndsIt = est.runwayHours < p.timeCapHours;
        const days = Math.min(est.runwayHours, p.timeCapHours) / 24;
        this.apRunwayText = `${days.toFixed(1)} days · ${budgetEndsIt ? 'budget ends it' : 'time cap ends it'}`;
      }
      this.apShortfall = est.shortfallTh > 0;
      this.apShortfallText = est.shortfallTh > 0
        ? this.shortfallReason(est)
        : '';
    },
    async startAutopilot() {
      const p = this.apParams();
      if (!this.apValid(p)) { this.apError = 'Enter a target, time cap, and budget.'; return; }
      if (!this.apCeilLocked && this.apCeilBad()) return;
      this.apBusy = true; this.apBusyText = 'Starting autopilot…'; this.apError = '';
      const ceil = this.apCeilValue();
      // blended_ceiling_auto: true when the ceiling is an accepted auto-suggestion (not user-typed), so
      // the backend won't persist it as a sticky value that masks the next preview's fresh suggestion.
      const startBody = { target_th: p.targetTh, time_cap_hours: p.timeCapHours, budget_sats: p.budgetSats };
      // Send the ceiling only when this preview chose it: not when a feed holds it, and not when it is
      // the untouched standing one (the stored value stays in charge, as it may have moved since).
      // With a feed holding the ceiling, send the value on screen anyway: the server ignores it while
      // the feed is set, and if the feed was cleared since this preview, what the user saw is what
      // applies, rather than nothing (no cap).
      if (this.apCeilLocked) {
        // The feed's value as shown, read directly: it can print with an exponent (1e-7), which the
        // typed-input check would refuse, and NaN would go out as null, meaning no cap.
        const shown = Number(this.apRateCeil);
        startBody.blended_ceiling_sats_unit_day = Number.isFinite(shown) && shown >= 0 ? shown : 0;
        startBody.blended_ceiling_auto = false;
      } else if (!(this.apRateCeilStanding && !this.apRateCeilTouched)) {
        startBody.blended_ceiling_sats_unit_day = ceil;
        startBody.blended_ceiling_auto = this.apRateCeilAuto;
      }
      const r = await this.send('POST', '/api/autopilot/start', startBody);
      this.apBusy = false;
      if (!r.ok) {
        const e = r.json.error;
        this.apError = e === 'session_active' ? 'A session is already running — stop it in the “Active rentals” card above before starting another.'
          : e === 'no_rigs_available' ? 'No eligible rigs on the market right now — try again shortly.'
          : e === 'exceeds_guardrail' ? 'That budget is above the safety ceiling — lower it or raise the limit in Settings.'
          : e === 'no_endpoint' ? 'Finish pool setup before starting autopilot.'
          : (e === 'bad_target' || e === 'bad_time_cap' || e === 'bad_budget') ? 'Check the target, time cap, and budget.'
          : e === 'bad_ceiling' ? 'Enter the rate ceiling as a plain number, 0 to rent nothing, or leave it blank for no cap.'
          : 'Could not start autopilot — try again in a moment.';
        return;
      }
      this.apHasEstimate = false;
      this.apStarted = true;
      this.apRateCeilTouched = false;   // next session's preview re-defaults the ceiling
      const days = Math.round((r.json.time_cap_hours || 0) / 24);
      const live = this.heroChip === 'LIVE';
      this.apStartedText = `Autopilot started — holding ${this.fmtHashTh(r.json.target_th)} until the budget or ${days}-day cap.${live ? '' : ' (DRY-RUN: rehearsing only — switch to LIVE to spend.)'}`;
      await this.refreshStatus();
    },

    scheduleQuote(delay) {
      this.quoteError = '';
      this.showRehearsal = false;   // a fresh quote supersedes any prior rehearsal panel
      if (this._quoteTimer) clearTimeout(this._quoteTimer);
      this._quoteTimer = setTimeout(() => this.runQuote(), delay == null ? 450 : delay);
    },
    // The two editable fields for the current lock must be present and positive.
    inputsReady() {
      const pos = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0; };
      if (this.compute !== 'spend' && !pos(this.inSpend)) return false;
      if (this.compute !== 'hashrate' && !pos(this.inHash)) return false;
      if (this.compute !== 'duration' && !pos(this.inDays)) return false;
      return true;
    },
    // `silent:true` is the 30s background re-price — no "Pricing…" indicator (so it never
    // flashes when idle) and a transient failure keeps the last good quote instead of
    // clearing it. A user-initiated quote (silent:false) shows progress and errors normally.
    async runQuote(opts = {}) {
      const silent = !!opts.silent;
      if (!this.inputsReady()) {
        if (!silent) { this.quote = null; this.applyQuoteDisplay(); this.quoteError = 'Enter the two values above to see a quote.'; }
        return;
      }
      const body = { compute: this.compute };
      if (this.compute !== 'spend') body.spend_sats = Number(this.inSpend);
      if (this.compute !== 'hashrate') body.hashrate_th = this.hashToTh();
      if (this.compute !== 'duration') body.duration_hours = Number(this.inDays) * 24;
      if (!silent) this.quoting = true;
      const r = await this.send('POST', '/api/quote', body);
      if (!silent) this.quoting = false;
      if (!r.ok) {
        if (silent) return;   // keep the last good quote on a transient background failure
        this.quote = null;
        this.quoteError = r.json.error === 'missing_inputs' ? 'Fill in the two fields above to get a quote.'
          : r.json.error === 'no_endpoint' ? 'No stratum endpoint is configured.'
          : 'Could not price a quote right now — try again in a moment.';
        return;
      }
      this.quote = r.json;
      this.applyQuoteDisplay();
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },

    // Fold the quote into the plain display props the (CSP-restricted) templates bind.
    applyQuoteDisplay() {
      const q = this.quote;
      this.qHasQuote = !!q;
      if (!q) { this.qCanRent = false; this.qCannotRent = true; this.qMaxCapped = false; this.qMarketCapped = false; this.syncComputedCue(); return; }
      const mc = q.market_context;
      const badge = mc && mc.label ? ` · ${mc.label}` : '';
      this.qHeadline = `${q.rig_count} rigs · ${this.fmtHashTh(q.target_th)} · ${this.fmtSats(Number(q.blended_btc_unit_day) * 1e8)} ${this.rateUnit} blended`;
      this.qFeeLine = `3% MRR fee included${badge}`;
      this.qPoolLine = `Pool: ${q.endpoint.stratum}`;
      this.qBalance = `Balance: ${this.fmtSats(q.balance_sats)} sats confirmed`;
      if (q.balance_sats != null) this.balanceBig = `${this.fmtSats(q.balance_sats)} sats`;   // keep the balance card in sync
      this.qTotal = `${this.fmtSats(q.total_sats)} sats`;
      this.qDurationOut = this.fmtDurationHours(q.duration_hours);
      this.qHashOut = this.fmtHashTh(q.target_th);
      this.qSpendOut = this.fmtSats(q.total_sats);
      this.qInsufficient = !!q.insufficient_funds;
      this.qShortfall = q.shortfall_th > 0;
      this.qShortfallText = `Only ${this.fmtHashTh(q.target_th)} of your target is available right now — the market can't fill the rest.`;
      this.qCapped = !!(q.warnings && q.warnings.includes('budget_capped'));
      this.qMaxCapped = !!(q.warnings && q.warnings.includes('maxhours_capped'));
      // Framed around DURATION (the cause), not the sats amount — so it doesn't read like a
      // balance statement next to the insufficient-funds message.
      this.qMaxCappedText = `These rigs cap their rental length at ${this.fmtDurationHours(q.duration_hours).replace('≈ ', '')}, so your run is shorter than your budget could fund — you're only charged for the time you actually get.`;
      this.qExceedsGuard = !!(q.warnings && q.warnings.includes('exceeds_guardrail'));
      this.qDiffEdge = !!(q.warnings && q.warnings.includes('diff_edge'));
      this.qMarketCapped = !!(q.warnings && q.warnings.includes('market_capped'));
      this.qMarketCappedText = `You've priced in every rig available at this duration, so more spend can't add hashrate right now — shorten the duration or check back as supply frees up.`;
      // Zero-hashrate reasons (hashrate mode) — surfaced so a "0" result explains itself.
      this.qBudgetTooLow = !!(q.warnings && q.warnings.includes('budget_too_low'));
      this.qInfeasibleDuration = !!(q.warnings && q.warnings.includes('infeasible_duration'));
      this.qCanRent = q.rig_count > 0 && !q.insufficient_funds && !this.qExceedsGuard;
      this.qCannotRent = !this.qCanRent;
      // Group notices: blocking (why you can't rent) vs informational (context).
      this.qHasBlocking = this.qInsufficient || this.qExceedsGuard || this.qBudgetTooLow || this.qInfeasibleDuration;
      this.qHasNotes = this.qShortfall || this.qMaxCapped || this.qMarketCapped || this.qCapped || this.qDiffEdge;
      this.syncComputedCue();
      this.qTight = !!(mc && mc.tight);
      this.qRigs = (q.rigs || []).map((r) => ({
        id: r.id, name: r.name, owner: r.owner, region: r.region,
        rpi: r.rpi != null ? Number(r.rpi).toFixed(0) : '—',
        hash: this.fmtHashRig(r.advertised_th),
        cost: `${this.fmtSats((r.paid_sats || 0) + (r.fee_sats || 0))} sats`,
      }));
    },

    // Formatting (internal — never referenced from templates).
    fmtSats(n) {
      if (n == null || !Number.isFinite(Number(n))) return '—';
      return Math.round(Number(n)).toLocaleString('en-US');
    },

    // ---- Header converter ----
    // Rates are polled once when the app becomes reachable (so the header dot can report a
    // problem), then every minute only while the panel is open, and immediately on opening
    // if what's held is over 30s old. The backend shares one upstream fetch per minute.
    fxStart() {
      if (this.fxReady) return;
      this.fxReady = true;
      this.fxLoad();
      // Slow background poll while closed, so the header dot tracks sources going down or
      // coming back instead of reporting how things stood at page load.
      clearInterval(this._fxIdle);
      this._fxIdle = setInterval(() => { if (!this.fxOpen) this.fxLoad(); }, 5 * 60 * 1000);
    },
    fxStop() {
      this.fxReady = false;
      this.fxClose();
      clearInterval(this._fxIdle); this._fxIdle = null;
    },
    async fxLoad() {
      const r = await this.getJson('/api/fx');
      this.fxLoaded = true;
      if (!r || !r.ok) {
        // Pickhash itself didn't answer. Keep what we had for as long as the server would
        // have (15 min), so a dropped poll doesn't blank amounts someone is reading.
        this.fxFailed = true;
        if (!this.fxFetchedAtMs || Date.now() - this.fxFetchedAtMs > 15 * 60 * 1000) this.fxRates = [];
        this.fxRecompute();
        return;
      }
      const prev = this.fxRow();
      this.fxFailed = false;
      this.fxRates = (r.currencies || []).map((c) => ({ ...c, label: String(c.code).toUpperCase() }));
      this.fxSources = r.sources || null;
      this.fxServerNow = r.server_now || 0;
      this.fxFetchedAtMs = Date.now();
      this.fxNowMs = this.fxFetchedAtMs;
      // The server's saved choice is taken once. After that this page is the authority, so a
      // poll that left before a pick landed can't flip the select back.
      if (!this.fxSavedKnown && r.fiat) { this.fxSaved = r.fiat; this.fxSavedKnown = true; }
      // A pick whose save didn't land is retried, or it would quietly revert on reload.
      if (this._fxUnsaved) this.fxSave(this._fxUnsaved);
      const row = this.fxRow();
      const moved = !!(prev && row && prev.code === row.code && (prev.btc !== row.btc || prev.btcb2 !== row.btcb2));
      this.fxRecompute();
      // A live rate change re-derives the amounts the user didn't type: flash them so the
      // change is noticed rather than silently swapped in.
      if (moved && this.fxAnchor && this.fxAnchorVal != null) {
        this.fxFlash = true;
        setTimeout(() => { this.fxFlash = false; }, 900);
      }
    },
    fxRow() {
      return this.fxRates.find((c) => c.code === this.fxCode) || null;
    },
    // The remembered currency if the feed prices it now; otherwise dollars (BTCB2 needs only
    // NonKYC or CoinCodex for those), otherwise whatever is left. The preference itself is never overwritten.
    get fxCode() {
      const has = (code) => this.fxRates.some((c) => c.code === code);
      if (has(this.fxSaved)) return this.fxSaved;
      if (has('usd')) return 'usd';
      return this.fxRates.length ? this.fxRates[0].code : this.fxSaved;
    },
    fxToggle() { if (this.fxOpen) this.fxClose(); else this.fxOpenPanel(); },
    fxOpenPanel() {
      this.fxOpen = true;
      this.fxNowMs = Date.now();
      if (!this.fxFetchedAtMs || Date.now() - this.fxFetchedAtMs > 30 * 1000) this.fxLoad();
      clearInterval(this._fxPoll); clearInterval(this._fxClock);
      this._fxPoll = setInterval(() => this.fxLoad(), 60 * 1000);
      this._fxClock = setInterval(() => { this.fxNowMs = Date.now(); }, 5 * 1000);   // ticks the "updated …" age
      this.$nextTick(() => {
        if (window.lucide) window.lucide.createIcons();
        // Not on touch screens, where focusing raises a keyboard over the panel just opened.
        const fine = window.matchMedia && window.matchMedia('(pointer: fine)').matches;
        const el = this.$refs.fxSha;
        if (fine && el && !el.disabled && !this.fxHasValue) el.focus();
      });
    },
    fxClose() {
      if (!this.fxOpen) return;
      this.fxOpen = false;
      clearInterval(this._fxPoll); clearInterval(this._fxClock);
      this._fxPoll = null; this._fxClock = null;
    },
    fxText(field) { return field === 'sha' ? this.fxShaText : field === 'b2' ? this.fxB2Text : this.fxFiatText; },
    fxSetText(field, t) {
      if (field === 'sha') this.fxShaText = t; else if (field === 'b2') this.fxB2Text = t; else this.fxFiatText = t;
    },
    fxDigits(field) { return field === 'fiat' ? fxMinorDigits(this.fxCode) : 0; },
    fxInput(field, ev) {
      const text = ev && ev.target ? ev.target.value : '';
      this.fxSetText(field, text);
      this.fxAnchor = field;
      if (text.trim() === '') { this.fxAnchorVal = null; this.fxBad = ''; }
      else {
        const n = fxParse(text);
        this.fxAnchorVal = n;
        this.fxBad = n == null ? field : '';
      }
      this.fxRecompute();
    },
    // Re-derive the two fields the user didn't type from the one they did.
    fxRecompute() {
      const a = this.fxAnchor;
      const v = this.fxBad ? null : this.fxAnchorVal;
      const vals = a ? fxConvert(a, v, this.fxRow()) : { sha: null, b2: null, fiat: null };
      for (const f of ['sha', 'b2', 'fiat']) {
        if (f === a) continue;
        this.fxSetText(f, fxFormat(vals[f], this.fxDigits(f)));
      }
      this._fxVals = vals;
      this.$nextTick(() => { this.fxSel = this.fxCode; });
    },
    // On leaving the typed field, tidy it (1000000 -> 1,000,000) only if that loses nothing.
    fxTidy(field) {
      if (field !== this.fxAnchor || this.fxBad || this.fxAnchorVal == null) return;
      const t = fxFormat(this.fxAnchorVal, this.fxDigits(field));
      if (t && fxParse(t) === this.fxAnchorVal) this.fxSetText(field, t);
    },
    fxPickCurrency() {
      const code = this.fxSel;
      // Compared with the SAVED currency, not the displayed one: while the saved one can't be
      // priced the select shows a stand-in, and picking that stand-in must still be saved.
      if (!code || code === this.fxSaved) return;
      // A currency switch is a change of units, not of amount: if the fiat field was the one
      // typed in, hand the anchor to a sats amount so the value carries across converted.
      const vals = this._fxVals || {};
      if (this.fxAnchor === 'fiat' && !this.fxBad) {
        const keep = vals.sha != null ? 'sha' : vals.b2 != null ? 'b2' : null;
        if (keep) { this.fxAnchor = keep; this.fxAnchorVal = vals[keep]; }
      }
      this.fxSaved = code;
      this.fxSavedKnown = true;
      this.fxRecompute();
      this.fxSave(code);
    },
    async fxSave(code) {
      this._fxUnsaved = code;
      const r = await this.send('POST', '/api/fx/currency', { code });
      if (r.ok && this._fxUnsaved === code) this._fxUnsaved = null;
    },
    fxClear() {
      this.fxAnchor = null; this.fxAnchorVal = null; this.fxBad = '';
      this.fxShaText = ''; this.fxB2Text = ''; this.fxFiatText = '';
      this._fxVals = null;
      this.$nextTick(() => { const el = this.$refs.fxSha; if (el && !el.disabled) el.focus(); });
    },

    // Overall state: loading | ok | stale (a source failed; showing its last good value) |
    // partial (one side has no price; the other still converts) | down (nothing converts).
    get fxState() {
      if (!this.fxLoaded) return 'loading';
      const row = this.fxRow();
      if (!row || (row.btc == null && row.btcb2 == null)) return 'down';
      if (row.btc == null || row.btcb2 == null) return 'partial';
      const s = this.fxSources;
      if (this.fxFailed || (s && ((s.btc && s.btc.stale) || (s.btcb2 && s.btcb2.stale)))) return 'stale';
      return 'ok';
    },
    // Seconds since the OLDER of the two prices in use was fetched, on the server's clock
    // (so a skewed browser clock can't misreport it) plus time elapsed here since.
    get fxAgeSec() {
      const s = this.fxSources;
      if (!s || !this.fxServerNow) return null;
      const ats = [s.btc, s.btcb2].filter((x) => x && x.at && (x.ok || x.stale)).map((x) => x.at);
      if (!ats.length) return null;
      return Math.max(0, this.fxServerNow - Math.min(...ats) + (this.fxNowMs - this.fxFetchedAtMs) / 1000);
    },
    fxWhy(side) {
      const s = this.fxSources && this.fxSources[side];
      if (!s) return 'unreachable';
      return FX_REASON[s.error] || s.error || 'unreachable';
    },
    get fxBanner() {
      const st = this.fxState;
      const row = this.fxRow();
      // A failed BTC side means CoinGecko AND its mempool.space fallback both failed.
      const btcHeld = this.fxSources && this.fxSources.btc ? this.fxSources.btc.source : 'CoinGecko';
      const btcSrc = btcHeld === 'CoinGecko' ? 'CoinGecko/mempool.space' : btcHeld;
      // Likewise a failed BLAKE2b side means NonKYC AND its CoinCodex stand-in both failed.
      const b2Held = this.fxSources && this.fxSources.btcb2 ? this.fxSources.btcb2.source : 'NonKYC';
      const b2Src = b2Held === 'NonKYC' ? 'NonKYC/CoinCodex' : b2Held;
      const retry = ' Retrying every minute.';
      let msg = '';
      if (st === 'down') {
        msg = this.fxFailed && !this.fxRates.length
          ? 'Converter unavailable — Pickhash couldn’t be reached for rates.'
          : `Converter unavailable — no BTC price (${btcSrc}: ${this.fxWhy('btc')}) and no BLAKE2b price (${b2Src}: ${this.fxWhy('btcb2')}).`;
        return msg + retry;
      }
      if (st === 'partial') {
        msg = row.btcb2 == null
          ? `BLAKE2b price unavailable (${b2Src}: ${this.fxWhy('btcb2')}) — SHA256 sats ↔ ${row.label} still works.`
          : `BTC price unavailable (${btcSrc}: ${this.fxWhy('btc')}) — BLAKE2b sats ↔ ${row.label} still works.`;
        msg += retry;
      } else if (st === 'stale') {
        const who = [];
        if (this.fxSources && this.fxSources.btc && this.fxSources.btc.stale) who.push(`${btcSrc} ${this.fxWhy('btc')}`);
        if (this.fxSources && this.fxSources.btcb2 && this.fxSources.btcb2.stale) who.push(`${b2Src} ${this.fxWhy('btcb2')}`);
        if (this.fxFailed) who.push('Pickhash unreachable');
        msg = `Showing rates from ${fxAgeText(this.fxAgeSec) || 'earlier'} — ${who.join(', ')}.` + retry;
      }
      // The remembered currency can't be priced right now; say so rather than silently
      // showing another one. The preference is kept for when it comes back.
      if (this.fxLoaded && this.fxRates.length && this.fxCode !== this.fxSaved) {
        msg = `${this.fxSaved.toUpperCase()} isn’t available right now — showing ${this.fxCode.toUpperCase()}.${msg ? ' ' + msg : ''}`;
      }
      return msg;
    },
    get fxBannerClass() {
      return this.fxState === 'down'
        ? 'bg-neon-pink/10 border border-neon-pink/30 text-neon-pink'
        : 'bg-neon-yellow/10 border border-neon-yellow/30 text-neon-yellow';
    },
    get fxLiveText() {
      const st = this.fxState;
      if (st === 'loading') return 'Loading rates…';
      if (st === 'down') return 'Rates unavailable';
      const age = fxAgeText(this.fxAgeSec);
      if (st === 'stale') return `Stale · ${age}`;
      return age ? `Live · updated ${age}` : 'Live';
    },
    get fxLiveTitle() { return 'Rates refresh every minute while this is open.'; },
    get fxLiveClass() {
      const st = this.fxState;
      return st === 'ok' ? 'text-neon-green' : st === 'down' ? 'text-neon-pink' : st === 'loading' ? 'text-gray-500' : 'text-neon-yellow';
    },
    get fxLiveDotClass() {
      const st = this.fxState;
      return st === 'ok' ? 'bg-neon-green animate-pulse-neon' : st === 'down' ? 'bg-neon-pink' : st === 'loading' ? 'bg-gray-500' : 'bg-neon-yellow';
    },
    get fxDotShow() { return ['down', 'partial', 'stale'].includes(this.fxState); },
    get fxDotClass() { return this.fxState === 'down' ? 'bg-neon-pink' : 'bg-neon-yellow'; },
    get fxBtnClass() { return this.fxOpen ? 'text-neon-ember' : 'hover:text-white'; },
    get fxBtnTitle() {
      const st = this.fxState;
      if (st === 'down') return 'Converter — rates unavailable right now';
      if (st === 'partial' || st === 'stale') return 'Converter — some rates are unavailable or stale';
      return 'Convert between SHA256 sats, BLAKE2b sats and fiat';
    },
    get fxExpanded() { return this.fxOpen ? 'true' : 'false'; },
    get fxHasValue() { return !!(this.fxShaText || this.fxB2Text || this.fxFiatText); },
    get fxNoCurrencies() { return !this.fxRates.length; },
    // With nothing priced the select would be blank; show the remembered currency, disabled.
    get fxOptions() {
      return this.fxRates.length ? this.fxRates : [{ code: this.fxSaved, name: '', label: this.fxSaved.toUpperCase() }];
    },
    get fxShaOff() { const r = this.fxRow(); return !r || r.btc == null; },
    get fxB2Off() { const r = this.fxRow(); return !r || r.btcb2 == null; },
    get fxFiatOff() { const r = this.fxRow(); return !r || (r.btc == null && r.btcb2 == null); },
    get fxShaPh() { return this.fxShaOff ? 'unavailable' : '0'; },
    get fxB2Ph() { return this.fxB2Off ? 'unavailable' : '0'; },
    get fxFiatPh() { return this.fxFiatOff ? 'unavailable' : (0).toFixed(fxMinorDigits(this.fxCode)); },
    get fxFiatAria() { return `Amount in ${this.fxCode.toUpperCase()}`; },
    fxFieldClass(field) {
      if (this.fxBad === field) return 'border-neon-pink/60 text-neon-pink';
      if (this.fxAnchor === field) return 'border-neon-ember/50 text-white';
      return this.fxFlash ? 'border-navy-600 text-neon-yellow' : 'border-navy-600 text-white focus:border-neon-ember/50';
    },
    get fxShaClass() { return this.fxFieldClass('sha'); },
    get fxB2Class() { return this.fxFieldClass('b2'); },
    get fxFiatClass() { return this.fxFieldClass('fiat'); },
    // One shared width so the three columns line up, grown to the longest amount: a sats
    // figure on the BLAKE2b side runs ~200x the SHA256 one, and neither may be cut off.
    get fxWidth() {
      const len = Math.max(this.fxShaText.length, this.fxB2Text.length, this.fxFiatText.length, 11);
      return `width: ${Math.min(len + 3, 34)}ch`;
    },
    fxMoney(v) {
      if (v == null) return '—';
      const code = this.fxCode.toUpperCase();
      const digits = v < 1 ? 6 : fxMinorDigits(code);
      try {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol', maximumFractionDigits: digits, minimumFractionDigits: Math.min(digits, fxMinorDigits(code)) }).format(v);
      } catch { return `${fxFormat(v, 2)} ${code}`; }
    },
    get fxRateLine() {
      const r = this.fxRow();
      if (!r || this.fxState === 'down') return '';
      return `1 BTC = ${this.fxMoney(r.btc)} · 1 BTCB2 = ${this.fxMoney(r.btcb2)}`;
    },
    get fxCrossLine() {
      const r = this.fxRow();
      if (!r || r.btc == null || r.btcb2 == null) return '';
      return `1 BTC ≈ ${(r.btc / r.btcb2).toLocaleString('en-US', { maximumFractionDigits: 2 })} BTCB2`;
    },
    get fxSourceLine() {
      const s = this.fxSources;
      if (!s) return '';
      return `via ${s.btc ? s.btc.source : 'CoinGecko'} · ${s.btcb2 ? s.btcb2.source : 'NonKYC'} ${s.btcb2 ? s.btcb2.pair : 'XBT/USDT'}`;
    },
    get fxSourceTitle() {
      const src = this.fxSources && this.fxSources.btc ? this.fxSources.btc.source : 'CoinGecko';
      return `BTCB2 is priced on NonKYC's XBT/USDT market (XBT is NonKYC's ticker for BTCB2; USDT taken as a dollar), or from CoinCodex while NonKYC can't be read, and carried into other currencies with ${src}'s exchange rates, which also price BTC. The two sats amounts convert through fiat, so all three always agree. Tip: type 2.5k, 3m or 1e6.`;
    },
    fmtDurationHours(h) {
      if (h == null || !(h > 0)) return '—';
      if (h < 24) return `≈ ${(Math.round(h * 10) / 10)} hours`;
      const days = h / 24;
      if (days < 14) return `≈ ${(Math.round(days * 10) / 10)} days`;
      return `≈ ${(Math.round((days / 7) * 10) / 10)} weeks`;
    },
    fmtHashTh(th) {
      if (th == null || !(th >= 0)) return '—';
      if (this.unit === 'ph') return `${(th / 1000).toFixed(2)} PH/s`;
      // Whole TH is fine for a market measured in thousands of them and far too coarse
      // for one measured in tens: on BLAKE2b a rig is 0.5 to 7 TH, so rounding showed
      // 0.5 TH as "1 TH/s", and 4.9 of a 5 TH target as "5 TH/s" — the second reading
      // as though the target had been met. Keep a decimal while it still means
      // something, which is the rule the per-rig formatter already follows.
      if (th > 0 && th < 100) return `${th.toFixed(th < 10 ? 2 : 1)} TH/s`;
      return `${Math.round(th).toLocaleString('en-US')} TH/s`;
    },
    // "45 s ago", "3 min ago", "2 h ago"; 'unknown' without a number.
    fmtAge(sec) {
      const n = Number(sec);
      if (!Number.isFinite(n) || n < 0) return 'unknown';
      if (n < 90) return `${Math.round(n)} s ago`;
      if (n < 5400) return `${Math.round(n / 60)} min ago`;
      return `${Math.round(n / 3600)} h ago`;
    },
    // Per-rig hashrate, auto-scaled to the rig's own magnitude and INDEPENDENT of the quote
    // card's aggregate PH/TH toggle. A single MRR rig is tens of TH/s, so the aggregate PH/s
    // unit would render it as "0.00 PH/s"; here a 4 TH/s rig reads "4.0 TH/s" and a 1.5 PH/s
    // rig reads "1.50 PH/s".
    fmtHashRig(th) {
      if (th == null || !(th >= 0)) return '—';
      const n = Number(th);
      if (n >= 1000) return `${(n / 1000).toFixed(2)} PH/s`;
      return `${n >= 100 ? Math.round(n).toLocaleString('en-US') : n.toFixed(1)} TH/s`;
    },
    toggleBreakdown() { this.breakdownOpen = !this.breakdownOpen; this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); }); },

    // --- Balance + deposit ---
    // True while the user has text selected — periodic refreshes pause so re-rendering a
    // list (which re-sets textContent) can't collapse a selection mid-copy.
    hasSelection() {
      const s = window.getSelection && window.getSelection();
      return !!(s && String(s).length);
    },
    applyBalance(confirmed, unconfirmed) {
      if (confirmed == null) return;
      this.balanceBig = `${this.fmtSats(confirmed)} sats`;
      const unconf = unconfirmed || 0;
      this.hasUnconfirmed = unconf > 0;
      this.balanceUnconfText = unconf > 0 ? `+${this.fmtSats(unconf)} sats pending (3 confirmations)` : '';
    },
    async refreshBalance() {
      const d = await this.getJson('/api/deposit');
      if (d && d.address) this.depositAddr2 = d.address;
      if (d) this.applyBalance(d.confirmed_sats, d.unconfirmed_sats);
    },
    openDeposit() {
      this.showDeposit = true;
      this.$nextTick(() => { this.renderDepositQr(); if (window.lucide) window.lucide.createIcons(); });
    },
    closeDeposit() { this.showDeposit = false; },
    renderDepositQr() {
      try {
        const el = document.getElementById('dashDepositQr');
        if (el && this.depositAddr2 && window.QRCode && window.QRCode.toCanvas) {
          el.innerHTML = '';
          const c = document.createElement('canvas');
          el.appendChild(c);
          window.QRCode.toCanvas(c, this.depositAddr2, { width: 168 });
        }
      } catch { /* QR is a nice-to-have */ }
    },

    // --- Info tips (inline, one open at a time) ---
    toggleInfo(key) {
      const k = this.infoOpen === key ? '' : key;
      this.infoOpen = k;
      this.infoTipText = this.INFO[k] || '';
      // When a computed field is clamped, fold the reason into its tip.
      if (k === 'duration' && this.qMaxCapped) this.infoTipText = `${this.INFO.duration} ${this.qMaxCappedText}`;
      if (k === 'hashrate' && this.qMarketCapped) this.infoTipText = `${this.INFO.hashrate} ${this.qMarketCappedText}`;
      this.tipSpend = k === 'spend';
      this.tipHashrate = k === 'hashrate';
      this.tipDuration = k === 'duration';
      this.tipLock = k === 'lock';
      this.tipBlended = k === 'blended';
      this.tipMarket = k === 'market';
      this.tipBalance = k === 'balance';
    },

    // --- Top-nav views ---
    setNav(view) {
      this.showApp = view === 'dashboard';
      this.showHistory = view === 'history';
      this.showSettings = view === 'settings';
      this.showMarket = view === 'market';
      const on = 'tab-active pb-1';
      const off = 'hover:text-white pb-1';
      this.navDashClass = view === 'dashboard' ? on : off;
      this.navHistClass = view === 'history' ? on : off;
      this.navSetClass = view === 'settings' ? on : off;
      this.navMktClass = view === 'market' ? on : off;
      this.updateDocTitle();
    },
    goDashboard() {
      if (!this.appReady) return;   // nav is inert until authed + setup complete
      this.setNav('dashboard');
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },
    goHistory() {
      if (!this.appReady) return;
      this.setNav('history');
      this.loadHistory();
    },
    async goMarket() {
      if (!this.appReady) return;
      this.setNav('market');
      await this.loadMarket();
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },
    // Populate the Hash Value readout (your pay-rate vs market rate) from an /api/{status,market} block.
    // One place applies the algorithm block, whichever endpoint returned it, so the
    // header, the settings card and the spend confirmations cannot disagree.
    applyAlgorithm(a) {
      if (!a || !a.slug) return;
      this.algoSlug = a.slug;
      this.algoShort = a.short || a.slug;
      this.algoDisplay = a.display || a.slug;
      this.priceUnit = a.price_unit || this.priceUnit;
      if (Array.isArray(a.choices) && a.choices.length) this.algoChoices = a.choices;
      if (Array.isArray(a.hashgg_sources)) this.hashggSources = a.hashgg_sources;
      // Set on the next tick, after x-for has rendered the options.
      //
      // x-model applies its value when the select is created, which is before the
      // options exist. With nothing to match, the browser shows the first option while
      // the model still holds the real value, so the control says HashGG while detect
      // uses Companion. Setting it after the options are there makes the two agree.
      //
      // Follows the algorithm: each has its own answer, and a choice made for one is
      // not a choice for the other.
      if (a.hashgg_source) {
        const want = a.hashgg_source;
        this.$nextTick(() => { this.hashggSource = want; });
      }
      // Same option-ordering problem as the source select above, and the same fix. Only
      // follow the server while the user is not mid-change, so a poll landing between
      // the select and its response cannot snap the dropdown back.
      if (!this.algoBusy) {
        const pick = a.slug;
        this.$nextTick(() => { if (!this.algoBusy) this.algoPick = pick; });
      }
      this.algoKnown = true;
    },
    // The setup wizard runs before /api/status and /api/config will answer, so the
    // choice it offers is seeded from the switch route itself: posting the algorithm
    // that is already active is a no-op that returns the current block.
      /*
       * Why the target could not be covered, in the user's terms.
       *
       * The old wording said only that the market could cover so much, which reads as
       * scarcity. Someone looking at the marketplace listing rigs then concludes the app
       * is broken, and on a young market they are looking at rigs that are really there:
       * autopilot is stricter than a quick rent and passes over anything without a
       * settled delivery history, plus anything offline or over the price cap.
       *
       * So name the biggest reason and the count. If nothing was passed over, the market
       * really is that small and the original wording is the honest one.
       */
      shortfallReason(est) {
        const covered = this.fmtHashTh(est.coveredTh);
        const over = est.passedOver || {};
        const WHY = {
          no_stability_data: 'no delivery history yet',
          unstable: 'delivery too variable',
          pool_offline: 'their pool is offline',
          offline: 'offline',
          rented: 'already rented',
          not_available: 'not available',
          unavailable_status: 'not available',
          low_rpi: 'rated below your minimum',
          btc_disabled: 'not priced in BTC',
          no_price: 'no price set',
          no_hashrate: 'no hashrate advertised',
          blacklisted: 'blacklisted by you',
          diff_mismatch: 'outside your pool difficulty',
          over_rate_ceiling: 'over your per-rig backstop (Settings)',
          overpriced: 'priced too far over the market (Max price over market in Settings)',
        };
        /*
         * Rigs were eligible but none was taken, so the binding constraint is size, not
         * supply: the packer will not buy a rig far bigger than the hole it fills,
         * because that capacity cannot be cancelled. Saying "the market can only cover
         * 0" here is actively wrong, and the fix is one the user can act on.
         */
        // The rate ceiling, not the market, is what stops the fill: say so, since it's the user's to raise.
        if (this.apCeilLocked && est.ceilingSatsUnitDay === 0) {
          return this.apCeilLockText || 'Your ceiling feed holds autopilot at 0 for now, so it rents nothing until the feed gives a fresh, non-zero reading.';
        }
        if (est.ceilingBlocked && est.ceilingSatsUnitDay != null && this.apCeilLocked && this.apFeedCapped) {
          return `Your Blended rate ceiling in Settings, ${this.fmtSats(est.ceilingSatsUnitDay)} ${this.rateUnit}, caps the feed and holds autopilot to ${covered} of your target. Raise or clear it in Settings to let the feed through.`;
        }
        if (est.ceilingBlocked && est.ceilingSatsUnitDay != null && this.apCeilLocked) {
          return `Your ceiling feed's ${this.fmtSats(est.ceilingSatsUnitDay)} ${this.rateUnit} holds autopilot to ${covered} of your target: the rigs that would cover the rest are priced over what it allows. It follows the feed, so it moves when the feed does.`;
        }
        if (est.ceilingBlocked && est.ceilingSatsUnitDay != null) {
          return `Your rate ceiling of ${this.fmtSats(est.ceilingSatsUnitDay)} ${this.rateUnit} holds autopilot to ${covered} of your target: the rigs that would cover the rest are priced over what it allows. Raise the ceiling to cover more.`;
        }
        if (est.coveredTh === 0 && est.eligibleRigs > 0 && est.smallestEligibleTh) {
          const cap = (est.maxOvershootPct != null ? est.maxOvershootPct : 50) / 100;
          const clears = est.smallestEligibleTh / (1 + cap);
          return `Autopilot covered none of your target: the smallest rig it will take is ${this.fmtHashTh(est.smallestEligibleTh)}, and buying that to fill ${this.fmtHashTh(est.targetTh || 0)} is past your ${est.maxOvershootPct}% overshoot limit. Raise the target to about ${this.fmtHashTh(clears)}, or raise Max overshoot in Settings.`;
        }
        const ranked = Object.entries(over).sort((a, b) => b[1] - a[1]);
        if (!ranked.length) {
          return `The market can only cover ${covered} of your target right now — autopilot will hold what it can and keep watching for more.`;
        }
        const [reason, count] = ranked[0];
        const listed = est.listedRigs != null ? est.listedRigs : 0;
        const why = WHY[reason] || reason;
        return `Autopilot can cover ${covered} of your target right now. Of ${listed} rigs listed, ${count} were passed over — mostly ${why}. It will hold what it can and keep watching.`;
      },
      async loadAlgorithm() {
        const r = await this.getJson('/api/algorithm');
        if (r && r.algorithm) this.applyAlgorithm(r.algorithm);
      },
    async switchAlgorithm() {
      const want = this.algoPick;
      if (!want || want === this.algoSlug) return;
      this.algoBusy = true;
      this.algoNote = '';
      const r = await this.send('POST', '/api/algorithm', { algo: want });
      this.algoBusy = false;
      if (!r.ok) {
        // Put the dropdown back: the setting did not change, and a control showing an
        // algorithm that is not active is the exact confusion this feature prevents.
        this.algoPick = this.algoSlug;
        this.algoNoteClass = 'text-neon-pink';
        this.algoNote = r.json && r.json.error === 'session_active'
          ? 'Stop the running session first. Switching under it would leave rentals bought on the other market unmanaged.'
          : 'Could not switch algorithm.';
        return;
      }
      this.applyAlgorithm(r.json.algorithm);
      this.loadMrrPools();      // the saved-pool prefill is per algorithm
      this.unitKnown = false;   // adopt the new algorithm's display unit
      this.algoNoteClass = 'text-neon-green';
      // The wizard cannot reload any of this. Only the algorithm route sits above the
      // setup gate, so /api/config answers 412 there, and refresh() would restart the
      // wizard. Nothing needs reloading anyway: no endpoint has been saved yet and there
      // is no settings page on screen.
      if (!this.appReady) {
        this.algoNote = `Now renting ${this.algoDisplay}. The endpoint you save next belongs to it.`;
        return;
      }
      this.algoNote = `Now renting ${this.algoDisplay}. Guardrails, endpoint and display unit have followed.`;
      // Everything on screen was priced against the other market.
      await this.loadSettings();
      await this.refresh();
    },
    fmtHashValue(hv) {
      hv = hv || {};
      if (hv.price_unit) this.priceUnit = hv.price_unit;
        this.hvMarket = hv.market_sats_unit_day != null ? this.fmtSats(hv.market_sats_unit_day) : '—';
      if (!hv.available) {
        this.hvAvail = false; this.hvBadge = ''; this.hvBadgeClass = 'text-gray-500 border-navy-600';
        this.hvPay = '—'; this.hvEff = '—';
        return;
      }
      this.hvAvail = true;
      this.hvPay = this.fmtSats(hv.your_pay_sats_unit_day);
      this.hvEff = hv.effective_sats_unit_day != null ? this.fmtSats(hv.effective_sats_unit_day) : '—';
      const over = hv.over_market_pct;
      if (over == null) { this.hvBadge = ''; this.hvBadgeClass = 'text-gray-500 border-navy-600'; return; }
      const sign = over > 0 ? `+${over}%` : `${over}%`;
      const under = over <= 0;
      this.hvBadge = over === 0 ? 'at market' : (under ? `${sign} under market` : `${sign} over market`);
      this.hvBadgeClass = under ? 'text-neon-green border-neon-green/40' : 'text-neon-pink border-neon-pink/40';
    },
    // Split each market line's current value out so the legend can show a color swatch per line
    // (fixes "which line is which" / "the 'you' line looks missing").
    mktLegendVals(mk) {
      const cur = (v) => (v != null ? this.fmtSats(v) : '—');
      const s = mk && mk.series ? mk.series : [];
      return {
        cheap: cur(s[0] && s[0].current),
        last10: cur(s[1] && s[1].current),
        payShow: !!(mk && mk.pay_value != null),
        pay: cur(mk && mk.pay_value),
        // "you" while a session is live; "you (last)" when the rate is from a finished session.
        payLabel: mk && mk.pay_live === false ? 'you (last)' : 'you',
      };
    },
    async loadMarket() {
      const d = (await this.getJson('/api/market')) || {};
      this.fmtHashValue(d.hash_value);
      const s = d.summary;
      this.marketEmpty = !s;
      this.hasMarket = !!s;
      this.hvShowHint = this.hasMarket && !this.hvAvail;   // market data but no active session to compare
      this.mktSummary = s ? `${this.fmtSats(s.lowest_sats_unit_day)} ${this.rateUnit} cheapest · ${this.fmtHashTh(s.available_th)} available · ${s.available_rigs} rigs` : '';
      const cn = d.cheap_now || {};
      if (cn.available) {
        this.cheapText = cn.label.toUpperCase();
        const vs = cn.vs_median_pct === 0 ? 'at the median' : (cn.vs_median_pct < 0 ? `${Math.abs(cn.vs_median_pct)}% below median` : `${cn.vs_median_pct}% above median`);
        this.cheapSub = `cheaper than ${100 - cn.percentile}% of the last ${cn.samples} snapshots · ${vs}`;
        this.cheapClass = cn.label === 'cheap' ? 'text-neon-green border-neon-green/40' : cn.label === 'pricey' ? 'text-neon-pink border-neon-pink/40' : 'text-neon-yellow border-neon-yellow/40';
      } else { this.cheapText = '—'; this.cheapSub = 'not enough market history yet'; this.cheapClass = 'text-gray-500 border-navy-600'; }
      const im = d.impact || {};
      this.impactHasData = !im.empty;
      this.impactUnit = im.unit || 'TH·days';
        this.impactTotal = im.total_label || `0 ${this.impactUnit}`;
      this.impactLine = im.line || ''; this.impactArea = im.area || ''; this.impactGridPath = im.gridPath || '';
      this.impactPoints = im.points || [];
      this.impactXLabels = (im.x || []).map((t) => t.label);
      this.impactYMaxLabel = im.y ? `${(im.y.max).toFixed(im.y.max < 10 ? 2 : 1)} ${im.y.unit}` : '';
      const ph = d.price_history || { series: [{}, {}], x: [] };
      this.phHasData = (((ph.series || [])[0] || {}).points || []).length > 0;
      this.phLowest = ((ph.series || [])[0] || {}).line || ''; this.phLast10 = ((ph.series || [])[1] || {}).line || '';
      this.phGridPath = ph.gridPath || ''; this.phYMaxLabel = ph.yMaxLabel || ''; this.phXLabels = (ph.x || []).map((t) => t.label);
      this.phPayLine = ph.pay_line || '';
      const pv = this.mktLegendVals(ph);
      this.phCheapVal = pv.cheap; this.phLast10Val = pv.last10; this.phPayShow = pv.payShow; this.phPayVal = pv.pay; this.phPayLabel = pv.payLabel;
      const regs = d.regions || [];
      const maxTh = regs.reduce((mx, r) => Math.max(mx, r.th), 0) || 1;
      this.regionsEmpty = regs.length === 0;
      this.marketRegions = regs.map((r) => ({ region: r.region, thText: this.fmtHashTh(r.th), rigs: r.rigs, style: `width:${Math.round((r.th / maxTh) * 100)}%` }));
    },
    async goSettings() {
      if (!this.appReady) return;
      this.setNav('settings');
      await this.loadSettings();
      await this.loadDiag();
      await this.loadConnection();
      this.refreshStatus();   // the ceiling feed's status under its URL
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },

    // --- Settings > Connection (API credentials + stratum endpoint) ---
    // Prefill from diagnostics so the current values are visible and editable.
    async loadConnection() {
      const d = (await this.getJson('/api/diag')) || {};
      const m = d.mrr || {};
      this.skUser = m.configured ? `Connected as ${m.username || m.userid}` : 'Not connected';
      this.seHashggAvail = !!d.hashgg_host_set;
      const fb = d.fallback || {};
      this.fallbackAvailable = fb.available !== false;
      this.fallbackPoolName = fb.pool || 'the fallback pool';
      this.fallbackReason = fb.unavailable_reason || '';
      this.fallbackKnown = true;
      this.fallbackEnabled = !!fb.enabled;   // reflect the saved setting on the endpoint card
      this.rerouteDeadRigs = !!fb.reroute_dead_rigs;
      this.seIsIp = !!(d.endpoint && d.endpoint.is_ip);
      this.duckdnsEnabled = !!(d.duckdns && d.duckdns.enabled);
      this.duckdnsName = (d.duckdns && d.duckdns.name) || '';
      if (d.duckdns && d.duckdns.subdomain) this.duckdnsSub = d.duckdns.subdomain;
      this.seShowDuckdns = this.seIsIp && !this.duckdnsEnabled;   // settings gate (plain bool for the CSP build)
      // Not awaited: it calls MRR, and a slow reply must not hold up the rest of Settings.
      this.loadMrrPools();
      if (this.seShowDuckdns && !this.duckdnsSub) this.suggestDuckdnsSub();
      // Derive the bare-IP warning from the CURRENT endpoint state so it reflects reality on every load
      // (and reappears after reverting DuckDNS), not only right after a pool test.
      this.seWarning = this.seShowDuckdns ? 'Bare-IP endpoint — MiningRigRentals won’t refund rentals pointed at an IP. Name it below.' : '';
      const ep = d.endpoint;
      if (ep) {
        this.seCurrent = `${ep.host}:${ep.port} · ${ep.worker}`;
        this.seHost = ep.host; this.sePort = String(ep.port); this.seWorker = ep.worker;
      } else {
        this.seCurrent = 'No endpoint set';
      }
    },
    async updateKeys() {
      if (!this.skKey || !this.skSecret) { this.skReport = 'Enter both the API key and secret.'; this.skReportClass = 'text-neon-pink'; return; }
      this.skBusy = true; this.skReport = '';
      const r = await this.send('POST', '/api/setup/mrr-keys', { key: this.skKey, secret: this.skSecret });
      this.skBusy = false;
      if (!r.ok) {
        this.skReportClass = 'text-neon-pink';
        if (r.json.error === 'rent_permission_required') this.skReport = 'This key is missing the Rental (rent) permission.';
        else if (r.json.error === 'auth_failed') this.skReport = 'Could not authenticate — check the key and secret.';
        else this.skReport = 'Could not validate the key.';
        return;
      }
      this.skKey = ''; this.skSecret = '';
      this.skReportClass = 'text-neon-green';
      this.skReport = `Updated — connected as ${r.json.username || r.json.userid}. Run mode reset to DRY-RUN.`;
      await this.loadConnection();
      await this.loadDiag();
    },
    async seDetect() {
      this.seBusy = true; this.seReport = '';
      const r = await this.getJson('/api/setup/hashgg-detect');
      this.seBusy = false;
      if (r.reachable && r.publicEndpoint) { this.seHost = r.publicEndpoint.host; this.sePort = String(r.publicEndpoint.port); this.seReport = 'HashGG endpoint detected — set your worker and test.'; this.seReportClass = 'text-neon-green'; }
      else { this.seReport = 'HashGG was not detected — enter your endpoint manually.'; this.seReportClass = 'text-neon-pink'; }
    },
    async saveEndpoint() {
      this.seBusy = true; this.seReport = ''; this.seWarning = '';
      const r = await this.send('POST', '/api/setup/pool-test', { host: this.seHost, port: this.sePort, user: this.seWorker });
      if (!r.ok) { this.seBusy = false; this.seReport = this.poolTestErr(r.json && r.json.error); this.seReportClass = 'text-neon-pink'; return; }
      const pr = r.json.probe || {};
      this.seWarning = r.json.warning || '';
      if (!r.json.ok) {
        this.seBusy = false;
        this.seReportClass = 'text-neon-pink';
        this.seReport = (r.json.probe && r.json.probe.gotWork && r.json.rental_worker_ok === false)
          ? `The endpoint serves work for that username, but not for the one rentals send (${r.json.rental_worker}). Each rental connects as your-address.r<rental-id>, so this pool has to accept a worker name after the address. Check the address is right for this pool. Not saved.`
          : `Endpoint reachable: ${pr.reachable}, but no work received (${pr.error || 'no work'}). Not saved.`;
        return;
      }
      // Work confirmed and the endpoint is now active — re-ensure the MRR pool/profile for it.
      const b = await this.send('POST', '/api/setup/bootstrap');
      this.seBusy = false;
      if (!b.ok) { this.seReportClass = 'text-neon-pink'; this.seReport = 'Endpoint saved, but the MRR pool/profile update failed — try again.'; return; }
      this.seReportClass = 'text-neon-green';
      this.seReport = `Saved — serves work (difficulty ${pr.difficulty}). New rentals use this endpoint, and in LIVE mode running rentals move to it on the next tick.${this.diffSupportNote(r.json.supports_password_diff)}`;
      this.seWarning = [this.seWarning, this.gatewayNote(r.json.gateway)].filter(Boolean).join(' ');
      await this.loadConnection();
    },
    async loadSettings() {
      const r = await this.getJson('/api/config');
      this.applyAlgorithm(r && r.algorithm);
      const schema = (r && r.schema) || {};
      const values = (r && r.values) || {};
      const titles = { strategy: 'Strategy', guardrails: 'Guardrails', notifications: 'Notifications', ui: 'Display' };
      this.settingsGroups = Object.keys(schema).map((ns) => ({
        ns, title: titles[ns] || ns, saved: false, error: '',
        // fallback_pool_enabled + its dead_rig_reroute_enabled sub-option are surfaced together on
        // the Stratum endpoint card instead of here.
        fields: Object.keys(schema[ns]).filter((key) => !(ns === 'strategy' && (key === 'fallback_pool_enabled' || key === 'dead_rig_reroute_enabled'))).map((key) => {
          const spec = schema[ns][key];
          const val = values[ns] ? values[ns][key] : undefined;
          const isBool = spec.type === 'bool';
          const isEnum = spec.type === 'enum';
          const isUrl = spec.type === 'urlOrNull';
          const isText = spec.type === 'strlist';
          const isNum = !isBool && !isEnum && !isText && !isUrl;
          const isFeed = ns === 'guardrails' && key === 'ceiling_source_url';
          let value;
          if (isBool) value = !!val;
          else if (isText) value = Array.isArray(val) ? val.join(', ') : (val || '');
          else if (isUrl) value = val || '';
          else value = (val == null ? '' : String(val));
          // A select marks the matching option :selected, so a value that is not among
          // its options would show the first option while holding (and saving) another.
          if (isEnum && Array.isArray(spec.values) && !spec.values.includes(value)) value = spec.values[0];
          // `unavailable` means the active algorithm cannot use this setting at all.
          // The control is disabled rather than hidden: it is on by default for the
          // other algorithm, and a silently missing row reads as a feature that has
          // quietly gone away. The help text carries the reason.
          const unavailable = spec.unavailable === true;
          return {
            key, label: spec.label || key, help: spec.help || '', unit: spec.unit || '',
            isBool, isEnum, isText, isNum, isUrl, isFeed, values: spec.values || [], value, unavailable,
          };
        }),
      }));
    },
    // The Settings rows bind with :value plus @input/@change calling this, not x-model.
    // The page runs Alpine's CSP build, which evaluates expressions without eval and
    // refuses any property assignment (a.b = c): x-model="f.value" read the value for
    // display but dropped every write, so the inputs showed what was typed while
    // saveGroup() posted the values loaded from the server, and "Saved ✓" confirmed
    // a save of the old settings (issues #1, #17). The assignment happens here instead.
    setField(f, value) {
      f.value = value;
    },
    async saveGroup(group) {
      const patch = {};
      // Skip what the active algorithm cannot use, so the browser never writes a
      // setting that would only ever be ignored. The server refuses these too.
      for (const f of group.fields) if (!f.unavailable) patch[f.key] = f.value;
      const r = await this.send('POST', '/api/config', { ns: group.ns, patch });
      if (r.ok) {
        group.saved = true; group.error = ''; setTimeout(() => { group.saved = false; }, 1500);
        // A saved feed URL is read at once server-side; show its reading now, not at the next poll.
        // A shown Autopilot estimate was built on the old guardrails (a feed's lock, a ceiling), so
        // it is dropped: Start needs a fresh Preview.
        if (group.ns === 'guardrails') {
          this.refreshStatus();
          this.apHasEstimate = false; this.apCeilLocked = false; this.apCeilLockText = ''; this.apRateCeilStanding = false;
        }
      }
      else { group.error = r.json && r.json.field ? `${r.json.field}: ${r.json.reason || 'invalid'}` : 'Could not save.'; }
    },
    // The wizard shows these toggles but cannot save them: /api/config is behind the
    // setup gate. Posting anyway returns 412 and the checkbox silently disagrees with
    // the stored setting, so a user who opts out of the fallback during setup gets it
    // anyway. Hold the patch and send it once setup completes.
    pendingStrategy: null,
    async saveStrategy(patch) {
      if (!this.appReady) {
        this.pendingStrategy = { ...(this.pendingStrategy || {}), ...patch };
        return;
      }
      await this.send('POST', '/api/config', { ns: 'strategy', patch });
    },
    async saveFallbackEnabled() {
      // The reroute sub-option only makes sense with the fallback on. Turning the fallback off turns it
      // off too (and hides it); the backend also no-ops it without the fallback, so the two stay in sync.
      const patch = { fallback_pool_enabled: this.fallbackEnabled };
      if (!this.fallbackEnabled && this.rerouteDeadRigs) { this.rerouteDeadRigs = false; patch.dead_rig_reroute_enabled = false; }
      await this.saveStrategy(patch);
    },
    async saveHashggSource() {
      this.detectNote = '';
      this.error = '';
      await this.saveStrategy({ hashgg_source: this.hashggSource });
    },
    async saveRerouteDeadRigs() {
      await this.saveStrategy({ dead_rig_reroute_enabled: this.rerouteDeadRigs });
    },
    // --- DuckDNS: give a raw-IP endpoint a stable name ---
    // A fresh random name to register on duckdns.org. Random on purpose: the name is public
    // (rig owners see it as the pool host, anyone can resolve it), so it should carry nothing
    // about the user. A suggestion only; DuckDNS cannot be asked to create it, so the user
    // still types it into duckdns.org themselves. Ten chars, a letter first, [a-z0-9] after,
    // which the backend's validSubdomain accepts.
    suggestDuckdnsSub() {
      const letters = 'abcdefghijklmnopqrstuvwxyz';
      const all = letters + '0123456789';
      const bytes = new Uint8Array(10);
      crypto.getRandomValues(bytes);
      this.duckdnsSub = letters[bytes[0] % letters.length] + Array.from(bytes.slice(1), (b) => all[b % all.length]).join('');
    },
    async setupDuckdns() {
      if (!this.duckdnsSub || !this.duckdnsToken) { this.duckdnsReport = 'Enter a DuckDNS subdomain and token.'; this.duckdnsReportClass = 'text-neon-pink'; return; }
      this.duckdnsBusy = true; this.duckdnsReport = '';
      const r = await this.send('POST', '/api/duckdns/setup', { subdomain: this.duckdnsSub, token: this.duckdnsToken });
      this.duckdnsBusy = false;
      if (r.ok && r.json && r.json.ok) {
        this.duckdnsEnabled = true; this.duckdnsName = r.json.name; this.duckdnsToken = '';
        // Reflect the name as the endpoint everywhere: settings host/current line AND the setup host
        // field (so a re-test targets the name, not the stale raw IP — which would re-raise the warning).
        this.seHost = r.json.name; this.poolHost = r.json.name;
        // Only refresh the Settings "Current:" line when its fields are populated (i.e. invoked from
        // Settings, not the first-run wizard where sePort/seWorker are empty). loadConnection sets it
        // authoritatively otherwise.
        if (this.sePort) this.seCurrent = `${r.json.name}:${this.sePort} · ${this.seWorker}`;
        // The endpoint is a NAME now, not a bare IP — clear the "MRR won't refund IP pools" warning and
        // the raw-IP gates so the setup/settings panels reflect the fix.
        this.poolWarning = ''; this.seWarning = ''; this.bareIp = false; this.seIsIp = false;
        this.showDuckdns = false; this.seShowDuckdns = false;
        this.duckdnsReport = `Using ${r.json.name} — new rentals point here.`; this.duckdnsReportClass = 'text-neon-green';
      } else {
        this.duckdnsReport = this.duckdnsErr(r.json && r.json.error); this.duckdnsReportClass = 'text-neon-pink';
      }
    },
    duckdnsErr(e) {
      return e === 'invalid_subdomain' ? 'Enter a valid DuckDNS subdomain (letters, numbers, hyphens).'
        : e === 'token_required' ? 'Enter your DuckDNS token.'
        : e === 'duckdns_rejected' ? 'DuckDNS rejected that — double-check the subdomain and token.'
        : e === 'not_resolving' ? 'The name isn’t resolving to your IP yet — DuckDNS can be slow; give it a minute and try again.'
        : e === 'endpoint_not_ip' ? 'The endpoint isn’t a raw IP — no name needed.'
        : e === 'no_endpoint' ? 'Test an endpoint first.'
        : 'Could not set up the DuckDNS name — try again.';
    },
    async disableDuckdns() {
      this.duckdnsBusy = true; this.duckdnsReport = '';
      const r = await this.send('POST', '/api/duckdns/disable', {});
      this.duckdnsBusy = false;
      if (r.ok) { this.duckdnsEnabled = false; this.duckdnsName = ''; await this.loadConnection(); }
      else { this.duckdnsReport = 'Could not revert to the raw IP — try again.'; this.duckdnsReportClass = 'text-neon-pink'; }
    },
    async loadDiag() {
      const d = (await this.getJson('/api/diag')) || {};
      const m = d.mrr || {}; const e = d.engine || {};
      this.diagText = {
        mrr: m.configured ? `connected as ${m.username || m.userid} · withdraw ${m.withdraw_capable ? 'YES' : 'no'}` : 'not configured',
        mode: d.run_mode || '—',
        tick: e.last_tick_age_sec != null ? `${e.last_tick_age_sec}s ago · ${e.ticks_last_hour}/hr` : 'no ticks yet',
        hashgg: d.hashgg_host_set ? 'set' : 'not set (endpoint auto-repair off)',
        fallback: (d.fallback && d.fallback.enabled) ? `${d.fallback.pool} · ${d.fallback.worker || 'your address'}` : (d.fallback && d.fallback.available === false ? 'unavailable for this algorithm' : 'off'),
      };
    },
    async loadHistory() {
      const r = await this.getJson('/api/session/history');
      const sessions = (r && r.sessions) || [];
      const nowSec = Math.floor(Date.now() / 1000);
      this.historySessions = sessions.map((s) => ({
        id: s.id,
        dateText: this.fmtDate(s.ended_at || s.started_at),
        spentText: `${this.fmtSats(s.spent_sats)} sats`,
        effectiveText: s.effective_sats_per_th_day != null ? `${this.fmtSats(Math.round(s.effective_sats_per_th_day * this.thPerPriceUnit))} ${this.rateUnit} delivered` : '—',
        durationText: this.fmtDurationHours(s.duration_hours),
        hasRefund: s.refund_sats > 0,
        refundText: s.refund_sats > 0 ? `${this.fmtSats(s.refund_sats)} sats refunded` : '',
        rigs: (s.rigs || []).map((rg, i) => ({
          key: `${s.id}-${i}`,
          rig_id: rg.rig_id,
          name: rg.name, region: rg.region,
          pctText: rg.avg_percent != null ? `${Math.round(rg.avg_percent)}%` : '—',
          pctClass: rg.avg_percent == null ? 'text-gray-500' : rg.avg_percent >= 93 ? 'text-neon-green' : rg.avg_percent >= 90 ? 'text-neon-yellow' : 'text-neon-flame',
          hash: this.fmtHashRig(rg.advertised_th),
          costText: `${this.fmtSats(rg.cost_sats)} sats`,
          // Learned reliability score (mean delivery across all rentals of this rig) + a manual blacklist toggle.
          scoreText: rg.score_percent != null ? `${rg.score_percent}% · ${rg.score_rentals}×` : '—',
          blacklisted: !!rg.blacklisted,
          blLabel: rg.blacklisted ? 'Blacklisted' : 'Blacklist',
          blClass: rg.blacklisted ? 'border-neon-pink/40 text-neon-pink hover:bg-neon-pink/10' : 'border-navy-600 text-gray-500 hover:text-white',
          disputable: rg.disputable,
          deadlineText: rg.disputable ? this.disputeCountdown(rg.deadline_ts, nowSec) : '',
          disputeUrl: rg.links && /^https:\/\//.test(String(rg.links.rental || '')) ? rg.links.rental : '',
          evidenceText: rg.evidence_text || '',
        })),
      }));
      this.historyEmpty = this.historySessions.length === 0;
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },
    async toggleBlacklist(rg) {
      // Blacklisted rigs are filtered from every quote + autopilot top-up (server-side). Reload
      // history so the flag + button reflect the new state.
      const r = await this.send('POST', '/api/rig/blacklist', { rig_id: rg.rig_id, blacklisted: !rg.blacklisted });
      if (r.ok) this.loadHistory();
    },
    disputeCountdown(deadlineTs, nowSec) {
      const rem = deadlineTs - nowSec;
      if (rem <= 0) return 'dispute window closed';
      const h = Math.floor(rem / 3600);
      const m = Math.floor((rem % 3600) / 60);
      return `${h}h ${m}m left to file a dispute`;
    },
    fmtDate(ts) {
      if (!ts) return '';
      try { return new Date(ts * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
    },
    async copyEvidence(text) {
      try { await navigator.clipboard.writeText(text); } catch { /* clipboard may be blocked */ }
    },

    // --- Review modal + session ---
    setModeBadge(mode) {
      this.sessionMode = mode;
      this.reviewBadge = mode === 'live' ? 'LIVE' : 'DRY-RUN';
      this.reviewBadgeClass = mode === 'live'
        ? 'bg-neon-green/10 text-neon-green border-neon-green/30'
        : 'bg-neon-yellow/10 text-neon-yellow border-neon-yellow/30';
    },
    healthClass(h) {
      const m = {
        healthy: 'bg-neon-green/10 text-neon-green border-neon-green/30',
        ramping: 'bg-neon-yellow/10 text-neon-yellow border-neon-yellow/30',
        degraded: 'bg-neon-flame/10 text-neon-flame border-neon-flame/30',
        offline: 'bg-neon-pink/10 text-neon-pink border-neon-pink/30',
        ended: 'bg-navy-800 text-gray-400 border-navy-600',
      };
      return m[h] || 'bg-navy-800 text-gray-400 border-navy-600';
    },
    // --- Owner messaging. Owner-authored username + message are UNTRUSTED -> x-text only. ---
    async openMessages(row) {
      this.msgRentalId = row.mrr_id; this.msgRigName = row.name || '';
      this.msgInput = ''; this.msgError = ''; this.msgThread = []; this.msgThreadEmpty = false;
      this.showMsgModal = true;
      await this.loadThread();
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },
    async loadThread() {
      if (!this.msgRentalId) return;
      const r = await this.getJson(`/api/rental/messages?mrr_id=${this.msgRentalId}`);
      const msgs = (r && r.messages) || [];
      this.msgThread = msgs.map((m) => ({
        username: m.username, message: m.message, is_support: m.is_support,   // rendered via x-text
        whenText: m.when ? String(m.when) : '',
        nameClass: m.is_support ? 'text-neon-yellow' : (m.is_admin ? 'text-neon-pink' : 'text-gray-400'),
      }));
      this.msgThreadEmpty = this.msgThread.length === 0;
      this.msgError = r && r.error ? this.msgErrText(r.error) : '';
    },
    async sendMessage() {
      const text = (this.msgInput || '').trim();
      if (!text || this.msgBusy) return;
      this.msgBusy = true; this.msgError = '';
      const r = await this.send('POST', '/api/rental/messages', { mrr_id: this.msgRentalId, message: text });
      this.msgBusy = false;
      if (r.ok) { this.msgInput = ''; await this.loadThread(); }
      else { this.msgError = this.msgErrText(r.json && r.json.error); }
    },
    closeMessages() { this.showMsgModal = false; this.msgThread = []; },
    msgErrText(e) {
      return e === 'mrr_not_configured' ? 'Connect your MRR account first.'
        : e === 'mrr_unavailable' ? 'Could not reach MRR — try again in a moment.'
        : e === 'send_failed' ? 'The message didn’t send — try again.'
        : e === 'message_too_long' ? 'Too long (2000 character max).'
        : e === 'empty_message' ? 'Enter a message.'
        : e === 'unknown_rental' ? 'That rental isn’t tracked here.'
        : e ? 'Something went wrong.' : '';
    },
    // Third-party rig strings (name/region) are carried raw and only ever bound via x-text.
    mapRentals(rows) {
      return (rows || []).map((r) => {
        const pct = r.avg_percent != null ? Math.round(r.avg_percent) : null;
        return {
          id: r.mrr_id || r.rig_id, mrr_id: r.mrr_id, canMessage: !!r.mrr_id, name: r.rig_name, region: r.region,
          hash: this.fmtHashRig(r.advertised_th),
          cost: `${this.fmtSats((r.paid_sats || 0) + (r.fee_sats || 0))} sats`,
          health: String(r.health || 'pending').toUpperCase(),
          chipClass: this.healthClass(String(r.health || 'pending').toLowerCase()),
          // Delivery percentage, shown next to the badge and spelled out on hover, so the
          // exact rate is visible beyond the coarse HEALTHY/DEGRADED state.
          pctText: pct != null ? `${pct}%` : '',
          pctClass: pct == null ? 'text-gray-500' : pct >= 93 ? 'text-neon-green' : pct >= 90 ? 'text-neon-yellow' : 'text-neon-flame',
          healthTitle: pct != null ? `Delivering ${pct}% of advertised hashrate` : 'No delivery reading yet',
        };
      });
    },
    async refreshStatus() {
      const s = await this.getJson('/api/status');
      if (!s || !s.ok) return;   // a dropped/failed poll must leave the last good state intact, not blank the card
      // The header badge rides the poll the dashboard already makes.
      this.applyAlgorithm(s.algorithm);
      this.applyHashrateUnit(s.hashrate_unit);
      if (s && s.mode) {
        this.setModeBadge(s.mode);
        this.modeIsLive = s.mode === 'live';
        this.heroChip = s.mode === 'live' ? 'LIVE' : 'DRY-RUN';
        this.heroChipClass = s.mode === 'live' ? 'bg-neon-green/10 text-neon-green border-neon-green/30' : 'bg-neon-yellow/10 text-neon-yellow border-neon-yellow/30';
      }
      if (s && s.balance) this.applyBalance(s.balance.confirmed_sats, s.balance.unconfirmed_sats);   // live balance off the engine's poll
      this.hasSession = !!(s && s.session);
      this.fmtHashValue(s.hash_value);   // "am I paying over/under market?" readout
      this.rentals = this.mapRentals(s && s.rentals);
      this.hasRentals = this.rentals.length > 0;
      // The ceiling feed's status, for Settings (beside its URL) and the dashboard.
      const cs = s && s.ceiling_source;
      const perRig = (v) => `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })} sats/TH/hr`;
      this.ceilingSourceHalt = !!(cs && cs.halted);
      if (!cs) { this.ceilingSourceText = ''; }
      else if (!cs.ok) {
        this.ceilingSourceClass = 'text-neon-pink';
        this.ceilingSourceText = `Ceiling feed has no fresh reading (${cs.error || 'stale'}${cs.ageS != null ? `, last as_of ${this.fmtAge(cs.ageS)}` : ''}). Autopilot and auto-extend rent and extend nothing until it does; running rentals are unaffected.`;
      } else if (cs.zero) {
        this.ceilingSourceClass = 'text-neon-yellow';
        this.ceilingSourceText = cs.zeroFromSettings
          ? `Ceiling feed OK (as of ${this.fmtAge(cs.ageS)}), but a ceiling of 0 in your own Guardrails holds it at 0: autopilot and auto-extend rent and extend nothing. Change it above to let the feed through.`
          : `Ceiling feed says 0 (as of ${this.fmtAge(cs.ageS)}). Autopilot and auto-extend rent and extend nothing until it says otherwise; running rentals are unaffected.`;
      } else {
        const notes = [];
        if (cs.cappedBlended) notes.push(`capped by your Blended rate ceiling; the feed says ${this.fmtSats(cs.blended)}`);
        if (cs.cappedRate) notes.push(`per rig capped by your Per-rig backstop; the feed says ${perRig(cs.rate)}`);
        if (cs.noUpperLimit) notes.push('no Blended rate ceiling of your own caps it, so only the market price limit and your budgets bound what it allows');
        this.ceilingSourceClass = 'text-neon-green';
        this.ceilingSourceText = `Ceiling feed OK, as of ${this.fmtAge(cs.ageS)}: blended ${this.fmtSats(cs.blended_in_force)} ${this.rateUnit}${cs.rate_in_force != null ? `, per rig ${perRig(cs.rate_in_force)}` : ''} in force${notes.length ? ` (${notes.join('; ')})` : ''}.`;
      }
      // A rehearsal's only output is its plan; show the latest one so the session reads as working.
      const rh = s && s.rehearsal;
      this.apRehearsal = !!(rh && rh.rows && rh.rows.length);
      if (this.apRehearsal) {
        // With the date when the plan isn't from today, so a days-old plan doesn't read as current.
        const d = new Date(rh.ts * 1000);
        const at = d.toDateString() === new Date().toDateString()
          ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        this.apRehearsalBanner = `Rehearsal — on its latest plan (${at}) autopilot would have rented ${rh.rows.length} rig${rh.rows.length === 1 ? '' : 's'} for ${this.fmtSats(rh.total_sats)} sats.`;
        this.apRehearsalRows = rh.rows.map((r) => ({
          id: r.rig_id, name: r.rig_name, region: r.region, hash: r.advertised_th != null ? this.fmtHashRig(r.advertised_th) : '', hours: `${r.length_hours}h`, cost: `${this.fmtSats(r.cost_sats)} sats`,
        }));
      } else { this.apRehearsalBanner = ''; this.apRehearsalRows = []; }
      // A rehearsal (DRY-RUN, 0 rentals) reads as "active" but nothing was rented or spent —
      // say so plainly, and reassure it's safe to stop. In LIVE it's just filling in.
      this.emptyRentalsNote = this.heroChip === 'LIVE'
        ? 'No rentals yet — autopilot fills in gradually while this session runs.'
        : 'This is a DRY-RUN rehearsal session with no rentals yet. It’s still counted as running, so it blocks a new one until you press “Stop session” above — nothing was rented or spent, so it’s safe to stop.';
      // What "Stop session" will actually do, depending on whether paid rentals are running.
      this.stopNote = this.hasRentals
        ? 'This does NOT cancel rentals you’ve already paid for — MRR gives renters no refund, so that time keeps running until it expires. It stops autopilot from renting any more; the session then ends once your current rentals finish.'
        : 'Nothing is running yet, so this just ends the session immediately and frees you to start a new one.';
      if (s && s.session) {
        const ss = s.session;
        this.sessionState = ss.state || '';
        this.sessionWinding = ss.state === 'winding_down';
        const n = this.rentals.length;
        const label = ss.mode === 'autopilot' ? 'Autopilot' : 'Quick session';
        this.sessionRunLabel = ss.mode === 'autopilot' ? 'Autopilot' : 'Quick Rent';
        this.sessionSummary = `${label} · ${n} rental${n === 1 ? '' : 's'}`;
        this.heroSpent = `${this.fmtSats(ss.spent_sats)} spent`;
        this.heroBudget = ss.budget_sats ? `of ${this.fmtSats(ss.budget_sats)} budget` : '';
      } else {
        this.sessionState = ''; this.sessionWinding = false; this.stopConfirm = false;
        this.sessionRunLabel = 'Idle';
        this.heroActive = false;
        this.tabHashText = this.fmtHashTh(0);
      }
      this.updateStopBtn();
      this.alertsList = ((s && s.alerts) || []).map((a) => ({
        id: a.id, kind: a.kind, severity: a.severity,
        text: this.alertText(a), chipClass: this.alertChipClass(a.severity),
      }));
      this.hasAlerts = this.alertsList.length > 0;
      this.updateDocTitle();
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },
    openModeModal() { this.modeError = ''; this.modeNeedsTyped = false; this.modeTyped = ''; this.showModeModal = true; },
    closeModeModal() { this.showModeModal = false; },
    async setRunMode(mode) {
      this.modeBusy = true; this.modeError = '';
      const body = { mode };
      if (mode === 'live') body.confirm = this.modeTyped;   // ignored server-side unless a typed confirm is required
      const r = await this.send('POST', '/api/run-mode', body);
      this.modeBusy = false;
      if (r.ok) {
        this.showModeModal = false; this.modeNeedsTyped = false; this.modeTyped = '';
        await this.refreshStatus();
        return;
      }
      const e = r.json.error;
      if (e === 'confirmation_required') {
        // First LIVE attempt with a withdraw-capable key -> reveal the typed confirm; a second
        // failure means what they typed didn't match.
        this.modeError = this.modeNeedsTyped ? 'That didn’t match — type LIVE exactly to confirm.' : '';
        this.modeNeedsTyped = true;
        return;
      }
      this.modeError = e === 'mrr_not_configured' ? 'Finish MRR setup before going live.'
        : e === 'password_required' ? 'Set a dashboard password before going live — it protects the controls that spend Bitcoin.'
        : 'Could not change the run mode — try again.';
    },
    // CSP-safe derived prop: the templates can't evaluate `!a && !b`, so compute it here.
    updateStopBtn() { this.stopBtnShow = !this.stopConfirm && !this.sessionWinding; },
    stopAsk() { this.stopConfirm = true; this.updateStopBtn(); },
    stopCancel() { this.stopConfirm = false; this.updateStopBtn(); },
    async stopSession() {
      this.stopBusy = true;
      await this.send('POST', '/api/session/stop', {});
      this.stopBusy = false; this.stopConfirm = false; this.updateStopBtn();
      await this.refreshStatus();
    },
    reviewRent() {
      if (!this.quote) return;
      this.reviewError = ''; this.reconfirm = false; this.showReview = true;
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },
    closeReview() { this.showReview = false; },
    async confirmRent() {
      if (!this.quote) { this.reviewError = 'This quote is no longer available — close this and get a fresh one.'; return; }
      this.reviewBusy = true; this.reviewError = '';
      const r = await this.send('POST', '/api/session', { quote_id: this.quote.id });
      this.reviewBusy = false;
      if (!r.ok) {
        const e = r.json.error;
        this.reviewError = e === 'insufficient_balance' ? 'Your confirmed balance can’t cover this — deposit more or lower the spend.'
          : (e === 'session_active' || e === 'session_in_progress') ? 'A session is already running — stop it in the “Active rentals” card above before starting another.'
          : e === 'quote_expired' ? 'This quote expired — close this and get a fresh one.'
          : e === 'algorithm_changed' ? 'The algorithm changed while this quote was open — close this and get a fresh one.'
          : e === 'endpoint_down' ? 'Your stratum endpoint is unreachable right now — renting would pay for hashrate that can’t reach it. Wait for the connection to recover, then try again.'
          : 'Could not start the session — try again in a moment.';
        return;
      }
      const j = r.json;
      if (j.needs_reconfirm) {
        this.quote = j.quote; this.applyQuoteDisplay();
        this.reconfirm = true;
        this.reconfirmText = `Prices moved since your quote — the new total is ${this.fmtSats(j.quote.total_sats)} sats. Confirm again to rent at the current price.`;
        return;
      }
      this.showReview = false;
      if (j.dry_run) {
        this.rehearsalBanner = `Rehearsal — nothing was purchased. ${j.planned.length} rentals would have been created for ${this.fmtSats(j.total_sats)} sats.`;
        this.rehearsalRows = (j.planned || []).map((p) => ({
          id: p.rig_id, name: p.rig_name, region: p.region,
          hash: this.fmtHashRig(p.advertised_th), cost: `${this.fmtSats((p.paid_sats || 0) + (p.fee_sats || 0))} sats`,
        }));
        this.showRehearsal = true;
      } else {
        this.showRehearsal = false;
        await this.refreshStatus();
      }
      this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
    },

    // --- Finish ---
    async finish() {
      this.error = ''; this.busy = true;
      const r = await this.send('POST', '/api/setup/complete');
      // Setup is complete, so /api/config answers now. Send what the wizard collected
      // before reloading into the app.
      if (r.ok && this.pendingStrategy) {
        await this.send('POST', '/api/config', { ns: 'strategy', patch: this.pendingStrategy });
        this.pendingStrategy = null;
      }
      this.busy = false;
      if (r.ok) window.location.reload();
      else this.error = 'Could not finish setup.';
    },
  }));
});

if (typeof module === 'object' && module.exports) {
  module.exports = { fxParse, fxFormat, fxConvert, fxMinorDigits, fxAgeText };
}
