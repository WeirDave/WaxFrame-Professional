// ============================================================
//  WaxFrame — wf-debug.js
// Build: 20261209-001
//
//  Two-layer Troubleshooting + Deep Dive system (v3.28.0+).
//  Pulled out of app.js in v3.43.0 as part of the cross-cutting
//  cleanup pass.
//
//  Layer 1 — Troubleshooting Cards (always on):
//    When a known failure happens, surface a plain-English
//    Troubleshooting Card with title / what it means / what to do.
//    Driven by WF_ERROR_CATALOG (a list of matchers + entries) and
//    rendered by renderTroubleshootingCard().
//
//  Layer 2 — Deep Dive Mode (off by default, dev-toolbar toggle):
//    On every round, capture full technical detail (prompt sent,
//    raw response, status, elapsed ms, parse diagnostics) into a
//    ring buffer of the last 200 rounds for forensic inspection.
//
//  Both layers compose: when both on, a Troubleshooting Card's
//  "Show Technical Details" expand pulls from Deep Dive's richer
//  capture. When only Troubleshooting is on, the expand still
//  exists but pulls from lightweight per-failure context.
//
//  Public surface (referenced 42 times from app.js):
//    WF_DEBUG.deepDiveOn         — boolean state
//    WF_DEBUG.ringBuffer         — array of round captures
//    WF_DEBUG.lastFailure        — latest lightweight failure ctx
//    WF_DEBUG.setDeepDive(on)    — toggle Deep Dive
//    WF_DEBUG.log(msg, type)     — console.log + optional Live Console
//    WF_DEBUG.captureRound(e)    — push round to ring buffer
//    WF_DEBUG.captureFailure(c)  — store lightweight failure ctx
//    WF_DEBUG.classify(err, ctx) — return matching catalog entry
//    WF_DEBUG.showCard(entry, c) — render Troubleshooting Card
//    WF_ERROR_CATALOG            — array of error entries
//    WF_GENERIC_ENTRY            — fallback when no catalog match
//    renderTroubleshootingCard()
//    closeTroubleshootingCard()
//    toggleTcDetails()
//    tcCopyDetails()
//
//  Load order: AFTER version.js (uses APP_VERSION / BUILD at
//  runtime in captureFailure), BEFORE app.js (app.js has 42
//  references to WF_DEBUG, plus HTML onclick handlers reference
//  the render/copy/toggle functions).
//
//  help.html loads this file too, for the scrub methods only
//  (scrubText, scrubDeep, scrubSessionDebug), so that nothing at
//  the top level may depend on app.js.
//
//  External dependencies (live in app.js — wf-debug calls them
//  at runtime after both scripts have loaded):
//    consoleLog          — Live Console output
//    toast               — toast helper
//    copyToClipboard     — clipboard helper
//    _autoFireChainedRound, window._autoMode, window._autoChainDeferred
//                        — Auto-mode chain-resume hook in
//                          closeTroubleshootingCard
//
//  const WF_DEBUG, const WF_ERROR_CATALOG, const WF_GENERIC_ENTRY
//  are top-level const declarations. In classic scripts they create
//  bindings in the global lexical environment — accessible from
//  app.js as bare identifiers (NOT as window.WF_DEBUG). function
//  declarations auto-attach to window via standard hoisting.
// ============================================================

// v3.63.529 — catalog placeholder substitution, shared.
//
// Catalog entries are written with {ai}, {elapsed}, {filename} and friends.
// Until now the only code that filled them in lived inside
// renderTroubleshootingCard(), so any other surface that showed catalog text
// printed the placeholder verbatim. The Import from Model Server screen did
// exactly that, and a user saw "{ai} rejected the API key".
//
// Keep this the ONLY implementation. A second copy is what let the two drift.
// ctx is whatever the caller has; every field is optional and each falls back
// to something that reads as a sentence, so a surface with no AI in scope
// (the import screen has no AI yet) still produces prose rather than a token.
function wfSubstitutePlaceholders(text, ctx) {
  ctx = ctx || {};
  const parseField = (raw, re, path) => {
    if (typeof raw !== 'string' || !raw) return 'unknown';
    const m = raw.match(re);
    if (m) return m[1];
    try {
      const j = JSON.parse(raw);
      const v = path(j);
      if (typeof v === 'string') return v;
    } catch { /* not JSON — fine */ }
    return 'unknown';
  };
  return String(text == null ? '' : text)
    .replace(/\{ai\}/g,       ctx.aiName   != null ? ctx.aiName   : 'The provider')
    .replace(/\{elapsed\}/g,  ctx.elapsed  != null ? ctx.elapsed  : '?')
    .replace(/\{avg\}/g,      ctx.avg      != null ? ctx.avg      : '?')
    .replace(/\{filename\}/g, ctx.filename != null ? ctx.filename : 'this file')
    .replace(/\{warnings\}/g, typeof ctx.warnings === 'string' ? ctx.warnings
                             : Array.isArray(ctx.warnings) ? ctx.warnings.join('; ') : '')
    .replace(/\{blockReason\}/g, parseField(ctx.raw, /"blockReason"\s*:\s*"([^"]+)"/,
      (j) => j && j.promptFeedback && j.promptFeedback.blockReason))
    .replace(/\{refusal\}/g, parseField(ctx.raw, /"refusal"\s*:\s*"([^"]+)"/,
      (j) => {
        const cs = (j && j.choices) || [];
        for (const c of cs) if (c && c.message && typeof c.message.refusal === 'string') return c.message.refusal;
        return null;
      }));
}
window.wfSubstitutePlaceholders = wfSubstitutePlaceholders;

window.WF_DEBUG = {
  // Exposed so any surface showing catalog text fills placeholders the same
  // way. See the note above wfSubstitutePlaceholders.
  substitute: wfSubstitutePlaceholders,

  // ── State ──
  // v3.28.2: Troubleshooting Cards are always-on now. The "toggle" was a
  // mistake — better error messages are strictly better than worse ones,
  // there's no scenario a user wants the old terse-red-line behavior.
  // Deep Dive remains a real toggle since capture has a memory cost and
  // is genuinely a power-user feature.
  deepDiveOn:        localStorage.getItem('waxframe_deepdive') === '1',
  ringBuffer:        [],   // last N round captures when Deep Dive is on
  // v3.36.7 — Bumped from 10 to 200 so a multi-AI 10–20 round session fits
  // entirely in one buffer. At ~4 reviewers + 1 builder per round and 200
  // entries cap, the buffer holds ~40 rounds before rotation, well above
  // any realistic single-session ceiling. Forensic capture is the priority;
  // memory cost is bounded by the per-entry preview caps (500/1000 chars).
  RING_MAX:          200,
  lastFailure:       null, // lightweight context from most recent failure

  // ── Toggles ──
  setDeepDive(on) {
    this.deepDiveOn = !!on;
    localStorage.setItem('waxframe_deepdive', on ? '1' : '0');
    const btn = document.getElementById('wfDeepDiveToggle');
    if (btn) btn.classList.toggle('active', !!on);
    // v3.63.133 — Sync the Settings → Diagnostics checkbox too, so the dev
    // toolbar 🔬 button and the Settings toggle reflect the same state no
    // matter which surface the user flipped it from.
    const settingsToggle = document.getElementById('setDeepDive');
    if (settingsToggle) settingsToggle.checked = !!on;
    if (!on) this.ringBuffer = []; // clear capture when turning off
    if (typeof toast === 'function') toast(on ? '🔬 Deep Dive ON — capturing every round' : '🔬 Deep Dive OFF');
  },

  // ── Logging ──
  // Use for backstage detail that would be noise to normal users.
  // Always writes to console. Writes to Live Console only when Deep Dive is on.
  log(msg, type = 'info') {
    try { console[type === 'error' ? 'error' : type === 'warn' ? 'warn' : 'log']('[WF_DEBUG] ' + msg); } catch(e) {}
    if (this.deepDiveOn && typeof consoleLog === 'function') {
      consoleLog('🔬 ' + msg, type === 'error' ? 'error' : type === 'warn' ? 'warn' : 'info');
    }
  },

  // ── Capture (Deep Dive only) ──
  captureRound(entry) {
    if (!this.deepDiveOn) return;
    const stamped = { ...entry, capturedAt: new Date().toISOString() };
    this.ringBuffer.push(stamped);
    if (this.ringBuffer.length > this.RING_MAX) this.ringBuffer.shift();
  },

  // ── Failure-record scrubbing (v3.63.493) ──────────────────────
  //
  // The failure record is now included in the Scout bundle, so it is an
  // EXPORT surface and gets the same treatment as every other one: audit
  // every field. _redactKeysIn is shaped for the LS_HIVE JSON specifically
  // (obj.keys / obj.customAIConfigs) and does nothing for a flat failure
  // record carrying a provider error `message` and its raw response body.
  // Neither is expected to contain a credential — but "not expected to" is
  // exactly the assumption that puts secrets in exports.
  //
  // A method rather than a closure inside bundleForScout on purpose: a
  // redaction path that cannot be called from a test is a redaction path
  // nobody has verified.
  //
  // v3.63.537 — the cleaning pass is its own method now. It was a closure
  // in here, which meant every OTHER export surface that needed the same
  // definition of "what a secret looks like" either did without one or
  // would have grown a second copy. There is one definition and everything
  // calls it. See scrubSessionDebug directly below for what that bought.
  // Every key the user has actually configured, longest first.
  //
  // v3.63.549 — the shape patterns below cover four of the ten providers in
  // the catalog and miss six. Measured against the real method rather than
  // reasoned about: `sk-` covers Claude, ChatGPT and DeepSeek, `AIza` covers
  // Gemini. Copilot (`ghp_`), Grok (`xai-`) and Perplexity (`pplx-`) have
  // distinctive prefixes that were simply not listed, and those are added
  // below. Mistral, Together and Cohere issue keys with **no distinctive
  // prefix at all** — a bare 32-char alphanumeric, 64 hex, and a bare 40 —
  // and there is no shape rule for those that is not also a rule for a
  // SHA-256 or a build id, of which this repository is full.
  //
  // So shape is the wrong question for half the catalog. The app knows its
  // own keys, so the reliable pass is by VALUE: replace anything that equals
  // a key the user has configured. That covers all ten, and covers the next
  // provider added without anybody remembering to extend a regex.
  //
  // Guards, each earned: a minimum length so a blank or one-character key
  // cannot match every position in the text; longest-first so a key that
  // contains another is replaced before its substring; a regex escape
  // because a key is user-supplied text; and a try/catch because redaction
  // failing must never be the reason a diagnostic is lost.
  _configuredKeys() {
    try {
      const raw = localStorage.getItem(
        (typeof LS_HIVE === 'string') ? LS_HIVE : 'waxframe_v2_hive');
      if (!raw) return [];
      const hive = JSON.parse(raw);
      const out = [];
      if (hive && hive.keys && typeof hive.keys === 'object') {
        for (const v of Object.values(hive.keys)) {
          if (typeof v === 'string' && v.trim().length >= 12) out.push(v.trim());
        }
      }
      return out.sort((a, b) => b.length - a.length);
    } catch (e) {
      return [];
    }
  },

  _scrubKnownKeys(text) {
    try {
      let out = text;
      for (const key of this._configuredKeys()) {
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(escaped, 'g'), '[REDACTED]');
      }
      return out;
    } catch (e) {
      return text;
    }
  },

  scrubText(v) {
    if (typeof v !== 'string') return v;
    const byShape = v
      .replace(/sk-[A-Za-z0-9_\-]{12,}/g, 'sk-[REDACTED]')
      .replace(/AIza[0-9A-Za-z_\-]{30,}/g, 'AIza[REDACTED]')
      // v3.63.549 — the three distinctive prefixes that were missing.
      .replace(/xai-[A-Za-z0-9_\-]{12,}/g, 'xai-[REDACTED]')
      .replace(/pplx-[A-Za-z0-9_\-]{12,}/g, 'pplx-[REDACTED]')
      .replace(/gh[pousr]_[A-Za-z0-9_]{12,}/g, 'gh_[REDACTED]')
      .replace(/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_[REDACTED]')
      .replace(/gsk_[A-Za-z0-9]{20,}/g, 'gsk_[REDACTED]')
      .replace(/hf_[A-Za-z0-9]{20,}/g, 'hf_[REDACTED]')
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._\-~+\/=]{12,}/gi, '$1 [REDACTED]')
      // A JWT with no "Bearer" in front of it.
      .replace(/eyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g, '[REDACTED JWT]')
      // Audit 2026-11 — wider net for the places a credential rides that no
      // prefix describes: a ?token= query, user:pass@ in a URL, and the header
      // the app itself sends to Gemini (x-goog-api-key) in both JSON and
      // "Header: value" line form. Configured keys are also removed by value in
      // _scrubKnownKeys below; this covers keys that are no longer configured.
      .replace(/([?&](?:key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|auth)=)[^&\s"']+/gi, '$1[REDACTED]')
      .replace(/(https?:\/\/)[^\s\/@:"'<>]+:[^\s\/@"'<>]+@/gi, '$1[REDACTED]@')
      .replace(/\b(x-goog-api-key|x-api-key|api-key)(\s*[:=]\s*)[^\s,;"'}]+/gi, '$1$2[REDACTED]')
      // The underscore spellings, and a bare "key=", need a value long enough
      // to be a credential so that "api_key: missing" stays readable.
      .replace(/\b(api_?key|client[_-]?secret|access[_-]?token|refresh[_-]?token)(\s*[:=]\s*)[A-Za-z0-9._\-~+\/=]{12,}/gi, '$1$2[REDACTED]')
      .replace(/\b(key)(\s*=\s*)(?=[A-Za-z._\-~+\/]*\d)[A-Za-z0-9._\-~+\/]{16,}/gi, '$1$2[REDACTED]')
      .replace(/("(?:x-goog-api-key|x-api-key|authorization|api[_-]?key|_key|key|token|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
    // Shape first, then value: a key that matched a prefix rule is already
    // gone, and the value pass catches the six formats no prefix describes.
    return this._scrubKnownKeys(byShape);
  },

  scrubFailureRecord(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const out = {};
    for (const k of Object.keys(rec)) {
      // v3.63.614 — nested values are walked too. A failure context may carry
      // an object or an array, and those were copied through untouched.
      let v = this.scrubDeep(rec[k]);
      // A verbose gateway error should not be able to smuggle a megabyte
      // into the bundle either.
      if (k === 'raw' && typeof v === 'string' && v.length > 4000) {
        v = v.slice(0, 4000) + `
[…truncated ${(rec[k].length - 4000).toLocaleString()} chars for bundle export]`;
      }
      out[k] = v;
    }
    return out;
  },

  // ── Session debug-channel scrubbing (v3.63.537) ───────────────
  //
  // The saved session carries three debug channels that nothing else in
  // the blob does: lastFailure (the provider's error, raw response body
  // included), ringBuffer (Deep Dive per-round prompt/response captures)
  // and consoleHTML (the Live Console as markup, provider error text
  // included). All three are written by capture paths that do NOT scrub —
  // captureFailure and captureRound store what they were handed.
  //
  // v3.63.614 — each failed round's `failDetails` in history is treated the
  // same way. It is provider error text, and rounds saved by older versions
  // hold it unscrubbed.
  //
  // That was fine while the session stayed in IndexedDB. It stopped being
  // fine when two export surfaces started shipping the blob whole:
  // bundleForScout embeds it at checkpoint.IDB_SESSION, and
  // _buildCheckpointEnvelope writes it into every checkpoint. Both already
  // scrubbed their OTHER copies of the same data — the bundle's top-level
  // lastFailure and liveConsole, the hive's API keys — so each file
  // carried a redacted copy and a raw one, and the raw one won.
  //
  // Scope is deliberately the debug channels and nothing else. docText,
  // the documents, notes and AI responses in history and the reference docs
  // are the USER'S CONTENT and a checkpoint has to restore them byte for
  // byte; running a redaction pass over a document that happens to contain a
  // key-shaped string would corrupt the restore. Credentials do not belong
  // in those fields in the first place, and if one is there the user put it
  // there knowingly.
  //
  // Returns a shallow copy with the debug channels cleaned. Never throws:
  // an export path must not be able to fail because a session was an odd
  // shape.
  scrubSessionDebug(session) {
    if (!session || typeof session !== 'object') return session;
    try {
      const out = { ...session };
      if (out.lastFailure && typeof out.lastFailure === 'object') {
        out.lastFailure = this.scrubFailureRecord(out.lastFailure);
      } else if (typeof out.lastFailure === 'string') {
        out.lastFailure = this.scrubText(out.lastFailure);
      }
      if (out.consoleHTML !== undefined) {
        // Anything but text in this channel is not a console transcript.
        out.consoleHTML = typeof out.consoleHTML === 'string' ? this.scrubText(out.consoleHTML) : '';
      }
      if (out.ringBuffer !== undefined) {
        out.ringBuffer = this.scrubRingBuffer(out.ringBuffer);
      }
      if (Array.isArray(out.history)) {
        out.history = out.history.map(h => (h && h.failDetails)
          ? { ...h, failDetails: this.scrubDeep(h.failDetails) }
          : h);
      }
      return out;
    } catch (e) {
      // Cleaning failed on a shape we did not anticipate. Ship the channels
      // EMPTY rather than raw — a bundle missing its ring buffer is a
      // diagnostic inconvenience, a bundle leaking one is not.
      try {
        const out = { ...session, lastFailure: null, ringBuffer: [], consoleHTML: '' };
        if (Array.isArray(out.history)) {
          out.history = out.history.map(h => (h && h.failDetails) ? { ...h, failDetails: '' } : h);
        }
        return out;
      } catch (e2) { return null; }
    }
  },

  // Whether the by-value pass in _scrubKnownKeys has anything to read. A page
  // that cannot read the saved hive cannot match the keys that no shape rule
  // describes, so an export built there has to treat scrubbing as unavailable.
  configuredKeysReadable() {
    try {
      const hive = JSON.parse(localStorage.getItem(
        (typeof LS_HIVE === 'string') ? LS_HIVE : 'waxframe_v2_hive'));
      return !!hive && typeof hive === 'object' &&
        (hive.keys === undefined || (!!hive.keys && typeof hive.keys === 'object'));
    } catch (e) {
      return false;
    }
  },

  // Ring-buffer entries are free-form capture objects, so this walks them
  // to any depth rather than guessing at a field list — the field that
  // carries the secret next release is the one nobody listed.
  scrubRingBuffer(buf) {
    return this.scrubDeep(buf);
  },

  // Every string in a value of any shape, through scrubText.
  scrubDeep(value) {
    const walk = (v, depth) => {
      // Fail closed: a subtree this deep is not walked, so it is not shipped.
      if (depth > 12) return '[TRUNCATED]';
      if (typeof v === 'string') return this.scrubText(v);
      if (Array.isArray(v)) return v.map(x => walk(x, depth + 1));
      if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v)) o[k] = walk(v[k], depth + 1);
        return o;
      }
      return v;
    };
    return walk(value, 0);
  },

  // ── Capture (Troubleshooting always-on lightweight) ──
  captureFailure(ctx) {
    this.lastFailure = {
      ...ctx,
      ts:        new Date().toISOString(),
      version:   (typeof APP_VERSION !== 'undefined' ? APP_VERSION : 'unknown'),
      build:     (typeof BUILD !== 'undefined' ? BUILD : 'unknown'),
      deepDive:  this.deepDiveOn
    };
  },

  // ── Classify any error into a catalog entry ──
  // Single source of truth replacing the prior duplication across
  // callAPI / Test All Keys / Custom AI test / Import Server.
  classify(err, ctx = {}) {
    const msg = (err && err.message ? err.message : String(err || '')).toLowerCase();
    const status = ctx.status || (msg.match(/http (\d{3})/) || [])[1] || null;
    const isCustom = !!ctx.isCustomEndpoint;

    for (const entry of WF_ERROR_CATALOG) {
      try {
        if (entry.matches(err, ctx, msg, status, isCustom)) return entry;
      } catch(e) { /* matcher threw — skip */ }
    }
    return WF_GENERIC_ENTRY;
  },

  // ── Show a Troubleshooting Card ──
  // v3.28.2: always shows (no more troubleshootingOn gate). Better error
  // messages are strictly better than worse ones; there is no scenario a
  // user wants the old terse-red-line behavior, so no toggle is needed.
  showCard(entry, ctx = {}) {
    this.captureFailure({ code: entry.code, ...ctx });
    // v3.63.31 — Self-healing quarantine. If this failure means the model can
    // never run a WaxFrame round (rejects our instruction shape, or needs an
    // endpoint we don't speak), record the failing model id so it is excluded
    // from every future list + recommendation (api.js quarantineModel). The
    // provider usually names the model in the error ("models/<id>"); fall back
    // to the AI's configured model.
    if (entry && (entry.code === 'MODEL_REJECTS_INSTRUCTIONS' || entry.code === 'MODEL_NEEDS_DIFFERENT_ENDPOINT' || entry.code === 'MODEL_DEPRECATED')) {
      let bad = null;
      // v3.63.254 — Match Perplexity-style "'sonar-reasoning' model has been
      // deprecated" (single-quoted model id) in addition to the
      // Gemini-style "models/<id>" path. Either yields a quarantinable id.
      const mm = (ctx.message || '').match(/models\/([^\s"')]+)/i);
      if (mm) bad = mm[1];
      if (!bad) {
        const qm = (ctx.message || '').match(/['"]([^'"]+)['"]\s+(?:model\s+)?has been (?:deprecated|retired|sunset|decommissioned)/i);
        if (qm) bad = qm[1];
      }
      if (!bad && ctx.model) bad = ctx.model;
      if (!bad && typeof API_CONFIGS !== 'undefined' && ctx.provider && API_CONFIGS[ctx.provider]) bad = API_CONFIGS[ctx.provider].model;
      if (bad && typeof quarantineModel === 'function') quarantineModel(bad, entry.code);
      // v3.63.324 — Auto-pick a fresh model after quarantine. Pre-v3.63.324
      // the quarantine flagged the bad model id but cfg.model stayed
      // pointed at it (or at a sibling — e.g. Perplexity's whole
      // sonar-reasoning-* family deprecated overnight while cfg.model =
      // "sonar-reasoning-pro"). Clicking "Re-send {ai}'s prompt only"
      // then re-fired the same dead model and failed identically.
      // David's Chrome cookie round 2 caught this end-to-end. Now we
      // kick off recheckModelForAI in the background; by the time the
      // user reads the card and clicks Re-send (~few seconds), cfg.model
      // is on a working pick. recheckModelForAI's own toast announces
      // the swap so the user sees the model change. Fire-and-forget:
      // a recheck failure surfaces its own toast and leaves cfg.model
      // unchanged (next Re-send will fail with the same error, which is
      // honest — the provider truly has no working model for us).
      if (ctx.aiId && typeof window.recheckModelForAI === 'function') {
        window.recheckModelForAI(ctx.aiId, { keepExpanded: false, skipTiers: true })
          .catch(e => console.warn('[auto-rec after quarantine] failed:', e));
      }
    }
    // v3.63.252 — Bee-fatal card → block the auto-chain-resume hook in
    // closeTroubleshootingCard so dismissing the card alone can't trigger
    // a fresh round. Stays gated on _BEE_FATAL_CODES because for non-fatal
    // failures (transient network, etc.) we DO want the auto-chain hook
    // available if the user explicitly chooses to dismiss and continue.
    if (entry && WF_DEBUG._BEE_FATAL_CODES.has(entry.code)) {
      window._beeFatalCardActive = true;
    }
    // v3.63.311 — Halt the Builder for EVERY reviewer-phase failure, not
    // just bee-fatal ones. David: "we should be interrupting anytime we
    // get an interruption mid round or feedback directly back from a
    // reviewer and we should halt the ability for the builder to go so
    // that we can fix what the reviewer problem is and then try to rerun
    // that reviewer round again not full round but just for that specific
    // AI of course." Pre-v3.63.311 only MODEL_DEPRECATED, AUTH_FAILED,
    // MODEL_REJECTS_INSTRUCTIONS, MODEL_NEEDS_DIFFERENT_ENDPOINT, and
    // CONTENT_FILTERED halted; NETWORK_ERROR, EMPTY_RESPONSE,
    // RATE_LIMITED, CORS_BLOCKED, CREDIT_LOW, PROVIDER_DOWN let the
    // Builder run against a degraded reviewer set — exactly the Together
    // AI round 20 scenario that lost the round's reviewer chair.
    //
    // Warning codes (SLOW_RESPONDER, IMPORT_WARNINGS, MODELS_ENDPOINT_*,
    // LICENSE_*) DO NOT halt — those fire outside the round path or
    // describe a non-blocking condition. The _HALT_EXEMPT_CODES set
    // explicitly enumerates them so adding new failure codes downstream
    // automatically inherits the halt-before-Builder behavior.
    const _isHaltExempt = entry && WF_DEBUG._HALT_EXEMPT_CODES.has(entry.code);
    if (entry && !_isHaltExempt) {
      window._beeFatalInRound = true;   // legacy flag name; semantically now "halt this round"
      if (window._partialRound && ctx.aiId) {
        if (!Array.isArray(window._partialRound.failedAIIds)) {
          window._partialRound.failedAIIds = [];
        }
        if (!window._partialRound.failedAIIds.includes(ctx.aiId)) {
          window._partialRound.failedAIIds.push(ctx.aiId);
        }
      }
      if (window._autoMode) {
        window._autoMode = false;
        window._autoChainDeferred = null;
        window._autoCeilingTarget = null;
        window._autoSatisfiedHist = [];
        window._autoFailureStreak = 0;
        if (typeof updateAutoToggleUI === 'function') updateAutoToggleUI();
        if (typeof consoleLog === 'function') {
          consoleLog(`🤖 Auto Mode cancelled — ${ctx.aiName || 'a bee'} failed mid-round; halt before Builder so you can decide`, 'warn');
        }
        if (typeof toast === 'function') {
          toast(`🤖 Auto Mode off — fix ${ctx.aiName || 'the bee'} and pick a recovery option`, 5000);
        }
      }
    }
    if (typeof renderTroubleshootingCard === 'function') {
      renderTroubleshootingCard(entry, ctx);
    }
  },

  // v3.63.311 — Codes that should NOT trigger the halt-before-Builder
  // behavior. Warnings (slow responder, import warnings) describe a
  // non-blocking condition; license/models-endpoint errors fire outside
  // the round path (Worker Bees screen, hive import flow). Everything
  // else gets the halt by default so the user can fix the failure
  // surgically before the Builder spends money on a degraded reviewer
  // set. See showCard above for the gate.
  _HALT_EXEMPT_CODES: new Set([
    'SLOW_RESPONDER',
    'IMPORT_WARNINGS',
    'MODELS_ENDPOINT_AUTH',
    'MODELS_ENDPOINT_PATH_NOT_FOUND',
    'MODELS_ENDPOINT_SERVER_ERROR',
    'MODELS_ENDPOINT_NO_MODELS',
    'LICENSE_VERIFY_FAILED',
    'LICENSE_INVALID',
    'NO_MODELS'
  ]),

  // v3.63.252 — Codes where the failure is rooted at one specific bee
  // (its model, its key, its content filter) and the round can only succeed
  // by either fixing that bee or finishing without it. Used for model
  // quarantine + _beeFatalCardActive (auto-chain-resume hook in
  // closeTroubleshootingCard). The halt-before-Builder behavior moved off
  // this set in v3.63.311 — see _HALT_EXEMPT_CODES above.
  _BEE_FATAL_CODES: new Set([
    'MODEL_NEEDS_DIFFERENT_ENDPOINT',
    'MODEL_REJECTS_INSTRUCTIONS',
    'MODEL_DEPRECATED',
    'AUTH_FAILED',
    'CREDIT_LOW'
  ]),

  // ════════════════════════════════════════════════════════════
  // v3.63.139 — "Bundle for Scout" replaces the Deep Dive Viewer.
  // ────────────────────────────────────────────────────────────
  // Prior versions exposed a 6-action viewer modal (View Captures:
  // seed sample / copy / save DeepDive / save Checkpoint / clear /
  // refresh + a separate Tiers viewer modal with another 4 actions).
  // David's actual workflow was always: capture → save DeepDive →
  // clear buffer → send the files to Scout for analysis. The viewing
  // surface was friction nobody used.
  //
  // bundleForScout collapses that whole flow into one click that
  // downloads ONE JSON file containing everything Scout needs:
  //   • Deep Dive ring buffer (per-round captures)
  //   • Tier classifications (per-provider cache from the Hive
  //     Profiles classifier)
  //   • Project checkpoint (LS_PROJECT, LS_HIVE, LS_SESSION, the same
  //     state backupSession produces — included inline rather than
  //     pulled from a separate download)
  //   • Version + build metadata
  // Filename: {project}-r{rounds}-{stamp}-ScoutBundle.json
  //
  // clearBundle wipes the ring buffer (per-round captures from the
  // prior project) so the next run starts clean. Tier classifications
  // are deliberately preserved — they're per-provider, not per-
  // project, and a wipe between projects would force a fresh
  // classifier call every run.
  // ════════════════════════════════════════════════════════════
  async bundleForScout() {
    const _ad = new Date();
    const _pad = n => String(n).padStart(2, '0');
    const _stamp = `${_ad.getFullYear()}${_pad(_ad.getMonth()+1)}${_pad(_ad.getDate())}-${_pad(_ad.getHours())}${_pad(_ad.getMinutes())}`;
    const baseName = (typeof buildExportName === 'function')
      ? (buildExportName() || 'WaxFrame')
      : 'WaxFrame';
    const totalRoundsForName = Math.max(0, (typeof round !== 'undefined' ? round : 1) - 1);

    // v3.63.140 — Walk every keyed provider (defaults + customs) for tier
    // cache, not just DEFAULT_AIS. v3.63.139 missed custom AIs entirely
    // because the runner only iterated defaults; this read needs to mirror
    // that fix so a Bundle for Scout captures every classification that
    // exists.
    let tierCache = {};
    try {
      const seen = new Set();
      const collect = (provider) => {
        if (!provider || seen.has(provider)) return;
        seen.add(provider);
        const raw = localStorage.getItem(`waxframe_tiers_${provider}`);
        if (raw) {
          try { tierCache[provider] = JSON.parse(raw); } catch (e) { /* skip malformed */ }
        }
      };
      if (typeof aiList !== 'undefined' && Array.isArray(aiList)) {
        for (const a of aiList) collect(a.provider);
      }
      if (typeof DEFAULT_AIS !== 'undefined' && Array.isArray(DEFAULT_AIS)) {
        for (const a of DEFAULT_AIS) collect(a.provider);
      }
    } catch (e) { /* defensive — tier cache is optional */ }

    // v3.63.140 — Capture the last classification error map so Scout has
    // diagnostic info on providers that failed silently (Mistral and
    // Perplexity in the v3.63.139 test run).
    let tierErrors = null;
    try {
      if (typeof window !== 'undefined' && window._lastTierClassificationErrors) {
        tierErrors = window._lastTierClassificationErrors;
      }
    } catch (e) { /* defensive */ }

    // v3.63.140 — Sanitize the checkpoint snapshot. The prior version
    // dumped LS_HIVE verbatim, which includes the user's plaintext API
    // keys. Strip them before serialization and leave a marker so the
    // analyst can see the keys existed but were redacted.
    const _redactKeysIn = (raw) => {
      if (!raw) return raw;
      try {
        const obj = JSON.parse(raw);
        if (obj && obj.keys && typeof obj.keys === 'object') {
          const n = Object.keys(obj.keys).length;
          obj.keys = `[REDACTED — ${n} key${n === 1 ? '' : 's'} stripped from bundle export]`;
        }
        if (obj && obj.customAIConfigs && typeof obj.customAIConfigs === 'object') {
          for (const id of Object.keys(obj.customAIConfigs)) {
            const cfg = obj.customAIConfigs[id];
            if (cfg && typeof cfg === 'object' && '_key' in cfg) cfg._key = '[REDACTED]';
          }
        }
        return JSON.stringify(obj);
      } catch (e) {
        return '[parse failed — block omitted for safety]';
      }
    };
    // v3.63.286 — LS_SESSION was a stale read of `waxframe_v2_session_mirror`,
    // a key retired in v3.21.12. Every Scout bundle since then shipped an empty
    // session block while the real state sat in IndexedDB. Pull it from IDB
    // (the SoT per storage.js) and rename the field so the schema reflects
    // where it actually comes from.
    let checkpoint = null;
    let idbSession = null;
    try {
      if (typeof idbGet === 'function') idbSession = await idbGet();
    } catch (e) { /* defensive — IDB read failure leaves IDB_SESSION null */ }
    try {
      checkpoint = {
        LS_PROJECT:  localStorage.getItem('waxframe_v2_project'),
        LS_HIVE:     _redactKeysIn(localStorage.getItem('waxframe_v2_hive')),
        // v3.63.537 — was `idbSession` raw. The envelope's own lastFailure
        // and liveConsole are scrubbed below, and this embedded copy of the
        // same session made both of those pointless: one redacted copy and
        // one raw copy in the same file, and the raw one is the one that
        // mattered. LS_HIVE had already been given this treatment in
        // v3.63.140; IDB_SESSION arrived later (v3.63.286) and was never
        // audited against it.
        IDB_SESSION: this.scrubSessionDebug(idbSession)
      };
    } catch (e) { /* defensive */ }

    const envelope = {
      _waxframe_scout_bundle:  true,
      _waxframe_app_version:   typeof APP_VERSION !== 'undefined' ? APP_VERSION : 'unknown',
      _waxframe_build:         typeof BUILD       !== 'undefined' ? BUILD       : 'unknown',
      _waxframe_captured_at:   new Date().toISOString(),
      _waxframe_ring_max:      this.RING_MAX,
      _waxframe_ring_count:    this.ringBuffer.length,
      _waxframe_tier_count:    Object.keys(tierCache).length,
      _waxframe_keys_redacted: true,
      // v3.63.537 — was `this.ringBuffer` raw. captureRound stores whatever
      // it was handed, and what it is handed is a prompt and a provider
      // response, so this is an export surface like any other. Fixing only
      // the embedded copy above would have left this one leaking.
      ringBuffer:              this.scrubRingBuffer(this.ringBuffer),
      // v3.63.493 — the ring buffer is written by captureRound, which only
      // runs AFTER response.json() succeeds. That makes it structurally
      // blind to transport failures: a 504, a dropped connection or a
      // CORS rejection never reaches it, so a bundle could show a hive
      // "working fine" while the user was staring at gateway errors all
      // day. captureFailure is always-on and already holds the last one —
      // it was simply never included here. Now it is, so the next
      // gateway failure arrives with evidence instead of a guess.
      lastFailure:             this.scrubFailureRecord(this.lastFailure),
      // v3.63.521 — the Live Console, as text.
      //
      // This was the single most useful troubleshooting artifact in the app
      // and the bundle did not contain it. On 2026-09-20 a bundle from a
      // failing session could not explain that session; the console could,
      // and had to be copied out of the browser and pasted by hand. It holds
      // what nothing else does: the per-call streaming lines with chunk
      // counts, the retry and fallback lines, the provider's own error text,
      // round banners with timings, and the halt/resume flow.
      //
      // Captured as textContent rather than innerHTML — the markup carries
      // no diagnostic value and innerHTML would drag styling and injected
      // buttons into the file. Scrubbed on the way out for the same reason
      // everything else here is: a bundle is a file, and files travel.
      liveConsole:             (() => {
        try {
          const el = document.getElementById('liveConsole');
          if (!el) return null;
          const text = String(el.textContent || '').trim();
          if (!text) return null;
          // Reuse the shared scrub, then cap. NOT under the key `raw` —
          // scrubFailureRecord length-caps that specific field at 4,000
          // characters for the failure record, which would gut a console
          // transcript. Any other key gets the credential cleaning without
          // the truncation.
          const scrubbed = this.scrubFailureRecord({ consoleText: text });
          const out = (scrubbed && scrubbed.consoleText) || '';
          const LIMIT = 200000;
          return out.length > LIMIT
            ? '[…earlier console trimmed…]\n' + out.slice(-LIMIT)
            : out;
        } catch (e) { return null; }
      })(),
      tierClassifications:     tierCache,
      // Audit 2026-11 — these carry up to 200 chars of a raw provider error body.
      // Scrub them; if scrubbing somehow breaks the JSON, ship nothing rather than raw.
      tierClassificationErrors: (() => {
        if (!tierErrors || typeof tierErrors !== 'object') return tierErrors;
        try { return JSON.parse(this.scrubText(JSON.stringify(tierErrors))); } catch (e) { return null; }
      })(),
      checkpoint:              checkpoint
    };

    const filename = `${baseName}-r${totalRoundsForName}-${_stamp}-ScoutBundle.json`;
    const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 30000);

    const parts = [];
    if (this.ringBuffer.length) parts.push(`${this.ringBuffer.length} round capture${this.ringBuffer.length === 1 ? '' : 's'}`);
    if (Object.keys(tierCache).length) parts.push(`${Object.keys(tierCache).length} tier classification${Object.keys(tierCache).length === 1 ? '' : 's'}`);
    if (checkpoint && checkpoint.LS_PROJECT) parts.push('project checkpoint');
    if (envelope.liveConsole) parts.push('live console');
    const summary = parts.length ? parts.join(' + ') : 'metadata only';
    if (typeof toast === 'function') toast(`📦 Bundle saved — ${summary}`, 5000);
  },
  clearBundle() {
    if (this.ringBuffer.length === 0) {
      if (typeof toast === 'function') toast('Ring buffer is already empty');
      return;
    }
    const n = this.ringBuffer.length;
    this.ringBuffer = [];
    if (typeof toast === 'function') toast(`🗑 Cleared ${n} round capture${n === 1 ? '' : 's'} — tier classifications preserved`, 4000);
  },

  // ── On-demand pricing refresh (v3.63.473) ──
  // Triggers the pricing worker's POST /api/refresh endpoint so David
  // can re-run the weekly Sonar sweep immediately after applying a
  // needs-review proposal or when a provider announces new pricing.
  // The REFRESH_TOKEN is stored in localStorage on first use (prompted
  // via wfConfirm's input variant) — it's a Worker secret, not an API
  // key for a provider, so localStorage is fine.
  // ── Forced truncation (v3.63.489) ──────────────────────────────
  //
  // David's "test method" ask: a repeatable way to reproduce a Builder
  // token-cap cutoff on demand, instead of discovering one mid-project by
  // reading a document that quietly stops.
  //
  // Flipping this on makes every subsequent request ask its provider for a
  // deliberately tiny output budget (64 tokens), which produces a REAL
  // truncation through the real provider round-trip: a real finish_reason
  // on the wire, a real half-written envelope, and the real detection path
  // in runRound / runBuilderOnly. Nothing is simulated or stubbed, which is
  // the point — a mock would only prove the mock works.
  //
  // To use it: flip on, Smoke the Hive, confirm the round is REJECTED with
  // the "Builder output was cut off" card and the document is unchanged,
  // then flip off. Runs offline against a local server just as well as
  // against a cloud provider.
  //
  // Never persisted: a forced-truncation mode that survived a reload would
  // be indistinguishable from the bug it simulates. Resets every page load.
  toggleForceTruncate() {
    window.WF_FORCE_TINY_OUTPUT = !window.WF_FORCE_TINY_OUTPUT;
    const on = !!window.WF_FORCE_TINY_OUTPUT;
    const btn = document.getElementById('wfForceTruncateBtn');
    if (btn) btn.textContent = on ? '✂ Force Truncate: ON' : '✂ Force Truncate';
    if (typeof consoleLog === 'function') {
      consoleLog(on
        ? '✂ Force Truncate ON — every request now asks for a 64-token output budget. Run a round: it MUST be rejected as truncated and leave your document unchanged. Resets on reload.'
        : '✂ Force Truncate OFF — normal output budgets restored.',
        on ? 'warn' : 'info');
    }
    if (typeof toast === 'function') {
      toast(on ? '✂ Force Truncate ON — next round will be cut off on purpose' : '✂ Force Truncate OFF', 4000);
    }
  },

  async refreshPricing() {
    const LS_KEY = 'waxframe_pricing_refresh_token';
    const ENDPOINT = 'https://waxframe-pricing.weirdave.workers.dev/api/refresh';
    let token = localStorage.getItem(LS_KEY);
    if (!token) {
      token = window.prompt('Enter the REFRESH_TOKEN secret from the pricing worker.\nStored locally for future use.');
      if (!token || !token.trim()) return;
      token = token.trim();
      localStorage.setItem(LS_KEY, token);
    }
    if (typeof toast === 'function') toast('Triggering pricing refresh…');
    try {
      const resp = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token }
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data && data.ok) {
        if (typeof toast === 'function') toast('Pricing refresh complete — check email for results', 5000);
      } else {
        const msg = (data && data.error) || ('HTTP ' + resp.status);
        if (resp.status === 403) {
          localStorage.removeItem(LS_KEY);
          if (typeof toast === 'function') toast('Token rejected — cleared. Try again with the correct token.', 5000);
        } else {
          if (typeof toast === 'function') toast('Pricing refresh failed: ' + msg, 5000);
        }
      }
    } catch (e) {
      if (typeof toast === 'function') toast('Pricing refresh network error: ' + (e.message || e), 5000);
    }
  },

  // ── Dev test triggers (v3.28.2) ──
  // testCard cycles through every catalog entry on each click so all
  // 14 card designs can be eyeballed without forcing real errors.
  _testCardIdx: 0,
  testCard() {
    const entry = WF_ERROR_CATALOG[this._testCardIdx % WF_ERROR_CATALOG.length];
    this._testCardIdx++;
    const ctx = {
      aiName:       'ChatGPT',
      provider:     'chatgpt',
      aiConsoleUrl: 'https://platform.openai.com/api-keys',
      isCustomEndpoint: false,
      status:       entry.code === 'AUTH_FAILED' ? 401 :
                    entry.code === 'RATE_LIMITED' ? 429 :
                    entry.code === 'ENDPOINT_NOT_FOUND' ? 404 :
                    entry.code === 'METHOD_NOT_ALLOWED' ? 405 :
                    entry.code === 'PROVIDER_DOWN' ? 503 :
                    entry.code === 'MODEL_NEEDS_DIFFERENT_ENDPOINT' ? 404 : null,
      message:      `Sample ${entry.code} message for preview`,
      raw:          JSON.stringify({ error: { code: entry.code, message: 'Sample preview payload — not a real error' } }, null, 2)
    };
    this.showCard(entry, ctx);
    if (typeof toast === 'function') toast(`Card ${this._testCardIdx} of ${WF_ERROR_CATALOG.length}: ${entry.code}`);
  },

  // v3.63.332 — Removed: testResendFlow (test trigger from v3.63.252 — the
  // dev-toolbar button it was wired to retired in v3.63.330, so the function
  // had no live caller) and classifyTiers (manual one-shot classifier wrapper
  // from v3.63.139 — every recheck now classifies natively, so the manual
  // button was duplicative noise; the dev-toolbar button retired here, the
  // wrapper deleted with it). Convention: every method on WF_DEBUG must be
  // reachable from at least one currently-rendered surface. If you retire
  // the surface, retire the method in the same commit.
};

// ── ERROR CATALOG ──
// Each entry: { code, matches(err, ctx, msgLower, status, isCustom), title, meaning, actions }
// actions are: { label, kind: 'link'|'retry'|'open-modal'|'copy', href?, handler? }
// Order matters — first match wins. Place specific matchers above generic ones.
window.WF_ERROR_CATALOG = [
  {
    code: 'CORS_BLOCKED',
    matches: (err, ctx, msg, status, isCustom) =>
      msg.includes('cors_blocked') ||
      (isCustom && (msg.includes('failed to fetch') || msg.includes('network')) && !status),
    title: '{ai} — Browser blocked the response (CORS)',
    meaning: 'Your custom endpoint did not whitelist this WaxFrame origin. The request reached the server, but the browser refused to read the response as a security measure. Most common with self-hosted endpoints (Open WebUI, Ollama, internal gateways).',
    actions: [
      { label: 'Read CORS troubleshooting', kind: 'link', href: 'api-details.html' },
      // v3.63.310 — Three-option recovery pattern from the bee-fatal cards
      // mirrored onto every non-fatal card too (David: "for basically all
      // these other errors we get we should also give an option to run the
      // round with that same AI again or change the model of that AI and
      // rerun the round … the other choice should be disable the AI for
      // the session"). resend-ai = surgical retry, fix-bee = model swap +
      // surgical retry, disable-ai = take this bee off the hive for the
      // session. Retry round stays as the last "just redo everything"
      // escape hatch.
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    // v3.63.254 — Provider explicitly says the saved model has been
    // deprecated / retired / sunset / decommissioned. The bee will keep
    // failing on every retry until the user picks a live model, so this is
    // bee-fatal — Auto cancels (via _BEE_FATAL_CODES in showCard), the
    // failing model id gets quarantined (via the showCard hook), and the
    // user gets the inline model picker + Resend-only action to recover
    // surgically. Surfaced by David's Perplexity sonar-reasoning run on
    // 2026-06-10 where the legacy classifier dropped this case into the
    // generic "Something went wrong" card with no resend path.
    //
    // Match BEFORE MODEL_NEEDS_DIFFERENT_ENDPOINT and ENDPOINT_NOT_FOUND
    // since some providers return 4xx with the deprecation body — the
    // status-only matchers below would otherwise mislabel.
    code: 'MODEL_DEPRECATED',
    matches: (err, ctx, msg) =>
      (msg.includes('deprecated') && (msg.includes('no longer') || msg.includes('model'))) ||
      msg.includes('has been retired') ||
      msg.includes('has been sunset') ||
      msg.includes('decommissioned') ||
      (msg.includes('no longer available') && msg.includes('model')) ||
      (msg.includes('no longer supported') && msg.includes('model')),
    title: '{ai} — Saved model has been deprecated by the provider',
    meaning: 'The provider says this model is no longer available — it has been deprecated, retired, sunset, or decommissioned. The bee will keep failing on this model on every round until you pick a live one. WaxFrame has automatically removed it from your future recommendations so it will not be suggested again. Pick a replacement from the dropdown (✨ marks the recommended Reviewer model), then click "Re-send {ai}\'s prompt only" to finalize this round without re-billing every other bee.',
    actions: [
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Open provider docs', kind: 'docs-link' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    // v3.28.1 — Must match BEFORE ENDPOINT_NOT_FOUND. OpenAI returns 404 with
    // body "This is not a chat model and thus not supported in the
    // v1/chat/completions endpoint" when a Responses-only model (e.g.
    // gpt-5.5-pro) gets sent to /v1/chat/completions. The status-only 404
    // matcher would otherwise misclassify this as "wrong URL".
    code: 'MODEL_NEEDS_DIFFERENT_ENDPOINT',
    matches: (err, ctx, msg) =>
      msg.includes('not a chat model') ||
      msg.includes('not supported in the v1/chat/completions') ||
      msg.includes('use v1/completions') ||
      msg.includes('use v1/responses') ||
      msg.includes('only supports interactions api') ||
      msg.includes('only supports the interactions api') ||
      msg.includes('cannot access it through generate_content') ||
      msg.includes('cannot access it through generatecontent'),
    title: '{ai} — This model needs a different endpoint',
    meaning: 'The provider rejected this model on the chat-completions endpoint because it requires a different API (e.g. OpenAI\'s pro and reasoning models like gpt-5.5-pro use /v1/responses, not /v1/chat/completions). Pick a different model — the ones WaxFrame can call directly are listed in the dropdown.',
    actions: [
      // v3.60.2 — was { kind: 'link', href: '#' } — a dead placeholder. Now
      // uses fix-bee which the renderer swaps for an inline model dropdown
      // when ctx.aiId/provider are available.
      { label: 'Pick a different model', kind: 'fix-bee' },
      // v3.63.252 — Single-AI retry. When a partial round is available, this
      // re-sends only THIS bee's prompt (instead of re-billing every other
      // bee via "Retry round"). Auto-hides when there's no partial round to
      // splice into. See retrySingleAIInPartialRound in app.js.
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    // v3.63.31 — A model that exists in the provider catalog but rejects
    // WaxFrame's developer/system-instruction shape (e.g. Gemini's
    // antigravity-preview-05-2026 -> "Developer instruction is not enabled
    // for models/..."). The round can never succeed on it, so same fix as
    // MODEL_NEEDS_DIFFERENT_ENDPOINT (pick a different model). showCard also
    // quarantines the failing model so it stops being listed/recommended.
    code: 'MODEL_REJECTS_INSTRUCTIONS',
    matches: (err, ctx, msg) =>
      msg.includes('developer instruction') ||
      msg.includes('instruction is not enabled') ||
      msg.includes('instructions are not enabled') ||
      msg.includes('does not support system instruction') ||
      msg.includes('system instruction is not'),
    title: '{ai} — This model won\'t accept WaxFrame\'s instructions',
    meaning: 'The provider rejected this model because it does not accept the developer/system instructions every WaxFrame prompt relies on (some preview and special-purpose models disable them). A round can never succeed on this model. Pick a different one from the dropdown — WaxFrame has automatically removed this model from your lists and recommendations so it will not be suggested again.',
    actions: [
      { label: 'Pick a different model', kind: 'fix-bee' },
      // v3.63.252 — see comment on MODEL_NEEDS_DIFFERENT_ENDPOINT above.
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    // v3.63.567 — The prompt is bigger than the model's context window, so the
    // provider refuses it outright (HTTP 400, sometimes 413). Issue #19: Groq
    // answered "Please reduce the length of the messages or completion." with
    // code context_length_exceeded after many rounds on a growing document, and
    // it fell through to UNKNOWN_ERROR. The wording differs per provider
    // (OpenAI "maximum context length", Anthropic "prompt is too long", Mistral
    // "too large for model", Gemini "input token count … exceeds"), so match the
    // phrases and also the provider's error code, which lives in ctx.raw rather
    // than the message. Placed BEFORE RATE_LIMITED because that matcher claims
    // anything containing "too many" or "quota". Tokens-per-minute rejections
    // are the opposite case — a rate limit that a retry clears — so they are
    // excluded here and stay with RATE_LIMITED.
    code: 'CONTEXT_TOO_LONG',
    matches: (err, ctx, msg, status) => {
      if (status === '429' || ctx.status === 429) return false;
      const raw = typeof ctx.raw === 'string' ? ctx.raw.toLowerCase() : '';
      const hay = msg + ' ' + raw;
      if (hay.includes('tokens per minute') || hay.includes('rate_limit_exceeded') ||
          hay.includes('requests per minute')) return false;
      return hay.includes('context_length_exceeded') ||
        hay.includes('context length') ||
        hay.includes('context window') ||
        hay.includes('maximum context') ||
        hay.includes('reduce the length of the messages') ||
        hay.includes('prompt is too long') ||
        hay.includes('input is too long') ||
        hay.includes('too large for model') ||
        hay.includes('input token count') ||
        /exceeds? the (?:maximum|max)(?: number of)? (?:input )?tokens/.test(hay);
    },
    title: '{ai} — Prompt is too long for this model',
    meaning: '{ai} refused the request because the prompt (your document, the reviewer notes and WaxFrame\'s instructions together) is larger than this model\'s context window. Retrying the same model will fail the same way, and the prompt grows each round as the document does. Pick a model with a larger context window — on the same provider if it has one, or switch {ai} to another provider — or shorten the document. Re-send {ai}\'s prompt only once the model is changed; the other bees\' answers from this round are kept.',
    actions: [
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Open provider docs', kind: 'docs-link' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'RATE_LIMITED',
    matches: (err, ctx, msg, status) =>
      status === '429' || ctx.status === 429 ||
      msg.includes('rate_limited') || msg.includes('rate limit') ||
      msg.includes('too many') || msg.includes('quota'),
    title: '{ai} — Rate limited by the provider',
    meaning: '{ai} says you are sending too many requests, or you have hit a usage quota. WaxFrame skipped {ai} for the round and continued with the others. The next round usually works after 30–60 seconds. Click Open provider console to check your usage dashboard or upgrade your plan; click Disable this AI for the session if the limit looks exhausted and you would rather keep going without {ai}. The console-link button auto-hides for custom AIs that did not have an API console URL configured at Add Custom AI time.',
    actions: [
      { label: 'Open provider console', kind: 'console-link' },
      { label: 'Open provider docs', kind: 'docs-link' },
      // v3.63.310 — Three-option recovery pattern (see CORS_BLOCKED header).
      // A smaller / cheaper model on the same provider sometimes lands a
      // separate rate-limit bucket, so fix-bee is genuinely useful even
      // though provider == provider.
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    // v3.35.4 — Bug A fix. Provider returned an HTTP 400/402 with a
    // body indicating the account is out of credits / billing has
    // failed / balance is too low. Anthropic's specific error string
    // is "Your credit balance is too low to access the Anthropic
    // API. Please go to Plans & Billing to upgrade or purchase
    // credits." Other providers use similar phrasing — match the
    // common substrings rather than exact text. Placed BEFORE
    // AUTH_FAILED so a 400 with "credit"-flavored body doesn't
    // misclassify as 401 auth (Anthropic returns 400 for billing
    // failures, not 401 — a quirk we have to handle here). The
    // console-link action uses ctx.aiConsoleUrl which routes to the
    // provider's API console (most providers' billing pages live one
    // click away from the API console).
    code: 'CREDIT_LOW',
    matches: (err, ctx, msg, status) => {
      const s = parseInt(status, 10);
      const matchesStatus = s === 400 || s === 402 || ctx.status === 400 || ctx.status === 402;
      const matchesBody =
        msg.includes('credit balance is too low') ||
        msg.includes('insufficient credit') ||
        msg.includes('insufficient balance') ||
        msg.includes('insufficient_quota') ||
        msg.includes('out of credits') ||
        msg.includes('plans & billing') ||
        msg.includes('billing failed') ||
        msg.includes('payment required') ||
        msg.includes('upgrade or purchase credits');
      return matchesStatus && matchesBody;
    },
    title: '{ai} — Account is out of credits',
    meaning: '{ai} rejected the request because your account balance with this provider is too low or billing has failed. WaxFrame skipped {ai} for the round and continued with the others. Click the button below to open the {ai} provider console — most providers put their billing/credit-add page one click away from the API console.',
    actions: [
      { label: 'Open provider console', kind: 'console-link' },
      { label: 'Open provider docs', kind: 'docs-link' },
      // v3.63.310 — Three-option recovery pattern. A cheaper model on the
      // same provider may have less per-token cost and fit under whatever
      // tiny remaining balance is on the account.
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'AUTH_FAILED',
    // v3.63.517 — the wording list was too narrow and Gemini fell straight
    // through it. Google returns HTTP 400 (not 401/403) with "API key not
    // valid. Please pass a valid API key." — which matches neither
    // "invalid api key" nor "incorrect api key", so a rotated Gemini key
    // produced a generic "Something went wrong" card with no route to fixing
    // it. Matched on the phrases providers actually use rather than the two
    // that happened to be seen first.
    matches: (err, ctx, msg, status) =>
      status === '401' || status === '403' || ctx.status === 401 || ctx.status === 403 ||
      msg.includes('unauthorized') || msg.includes('forbidden') ||
      msg.includes('invalid api key') || msg.includes('incorrect api key') ||
      msg.includes('api key not valid') || msg.includes('api_key_invalid') ||
      msg.includes('api key expired') || msg.includes('invalid authentication') ||
      msg.includes('unauthenticated') || msg.includes('invalid_api_key') ||
      msg.includes('authentication_error') || msg.includes('invalid x-api-key'),
    title: '{ai} — API key was rejected',
    meaning: '{ai} rejected the API key. Common causes: the key was deleted or rotated in the {ai} provider console, billing failed and the account is suspended, or the key was copied with extra whitespace. Paste a replacement below — your round is not lost, and you can re-send just this AI once the key is saved.',
    actions: [
      // v3.63.517 — fix-key renders an inline key field on the card. Listed
      // FIRST because replacing the key is the only action that actually
      // resolves this error; everything below it fails again until it is done.
      { label: 'Paste a new API key', kind: 'fix-key' },
      { label: 'Open provider console', kind: 'console-link' },
      { label: 'Open provider docs', kind: 'docs-link' },
      // v3.63.252 — Auth fix is bee-specific (rotate one key, not the whole
      // hive). Resend lets the user fix the key and re-fire just this bee's
      // prompt without re-billing every other bee via Retry round.
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'ENDPOINT_NOT_FOUND',
    matches: (err, ctx, msg, status) =>
      status === '404' || ctx.status === 404 ||
      msg.includes('endpoint not found'),
    title: '{ai} — Endpoint URL not found (404)',
    meaning: 'The server responded with 404 — the path you entered does not exist on this server. For chat: typically ends in /v1/chat/completions or /api/chat/completions. For models: typically /v1/models, /api/models, or /api/tags (Ollama).',
    actions: [
      { label: 'Read API endpoint guide', kind: 'link', href: 'api-details.html' }
    ]
  },
  {
    code: 'METHOD_NOT_ALLOWED',
    matches: (err, ctx, msg, status) =>
      status === '405' || ctx.status === 405,
    title: '{ai} — Method not allowed (405)',
    meaning: 'The server understands the URL but does not accept POST requests on it. Usually means the URL is wrong — you may have entered a docs page, a homepage, or a GET-only endpoint instead of the chat completions URL.',
    actions: [
      { label: 'Read API endpoint guide', kind: 'link', href: 'api-details.html' }
    ]
  },
  {
    // v3.63.493 — Placed BEFORE PROVIDER_DOWN because classify() returns the
    // first match and a 504 is in the 5xx range. PROVIDER_DOWN's advice
    // ("this is on their side... check the provider status page") is wrong
    // for a gateway timeout: on a corporate endpoint "their side" is the
    // user's own IT, there is no public status page, and the model most
    // likely did not fail at all.
    //
    // 504 Gateway Timeout / 524 / 522 / 408 all mean the same thing from
    // here: a proxy gave up waiting for the response. WaxFrame sends
    // NON-STREAMING requests, so a long Builder generation holds a
    // connection open with zero bytes flowing for its entire duration
    // (observed max: 540s). Common proxy read-timeouts are 60s, so a long
    // build can be killed by the proxy while the model is still working
    // perfectly. That also explains an immediate success on retry: the
    // first request often completes upstream after the proxy hung up, and
    // the retry lands on a warm result.
    code: 'GATEWAY_TIMEOUT',
    matches: (err, ctx, msg, status) => {
      const s = parseInt(status, 10) || parseInt(ctx.status, 10);
      return s === 504 || s === 524 || s === 522 || s === 408 ||
             msg.includes('gateway timeout') || msg.includes('gateway time-out');
    },
    title: '{ai} \u2014 the gateway timed out waiting for a response',
    meaning: "A proxy or gateway in front of {ai} gave up waiting and closed the connection. This is a TIMEOUT, not a token limit and not the model refusing \u2014 the model was very likely still generating when the connection was cut, and may even have finished afterwards. That is why re-sending the same prompt sometimes returns almost instantly: the first request completed upstream after the proxy hung up. WaxFrame sends the whole request and waits for the whole answer with nothing flowing in between, so a long Builder round is exactly the shape of request a proxy read-timeout kills. What helps: re-send the prompt (often succeeds immediately); shorten the document or use fewer reviewers so the Builder has less to write; or, if this is a corporate gateway, ask whoever runs it what the proxy read-timeout is \u2014 that is the number that matters here, not a token limit.",
    actions: [
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Retry round', kind: 'retry' },
      { label: 'Pick a different model', kind: 'fix-bee' }
    ]
  },
  {
    code: 'PROVIDER_DOWN',
    matches: (err, ctx, msg, status) => {
      const s = parseInt(status, 10);
      return (s >= 500 && s < 600) || (ctx.status >= 500 && ctx.status < 600) ||
             msg.includes('service unavailable') || msg.includes('bad gateway');
    },
    title: '{ai} — Provider server error',
    meaning: '{ai} returned a 5xx error — this is on their side, not yours. Their API is having issues. WaxFrame skipped {ai} for the round. Check the provider status page if it persists.',
    actions: [
      // v3.63.310 — Three-option recovery pattern. A different model on
      // the same provider may route through a separate backend pool that's
      // still healthy while the failing one recovers.
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    // v3.63.63 — Match BEFORE the generic EMPTY_RESPONSE so users with a real
    // content-filter block get a specific, actionable diagnosis instead of
    // the generic "filter blocked OR truncated" text. Triggers when the empty
    // response is accompanied by a blockReason field in the raw provider
    // payload (Gemini's promptFeedback.blockReason; same shape works for any
    // future provider that surfaces blockReason verbatim).
    code: 'CONTENT_FILTERED',
    matches: (err, ctx, msg) => {
      if (!(msg === 'empty response' || (msg || '').includes('empty response'))) return false;
      try {
        const raw = ctx && ctx.raw;
        return typeof raw === 'string' && raw.includes('blockReason');
      } catch { return false; }
    },
    title: '{ai} — Content filter blocked this prompt ({blockReason})',
    meaning: "{ai}'s safety filter blocked the request (the provider returned 200 OK with no text and a blockReason of {blockReason}). This is often a false positive on words like 'crush', 'kill', 'broken', or 'fail' that appear innocuously in product reviews, technical writing, or troubleshooting docs — Gemini in particular is aggressive here. The simplest fix is to switch Builder to another provider (Claude, ChatGPT, Grok, Mistral); the rest of the hive can still include {ai} as a reviewer if you want. Alternatively, rephrase the reference material to use less filter-prone language.",
    actions: [
      { label: 'Change Builder', kind: 'open-modal', handler: 'openChangeBuilder' },
      // v3.63.310 — Three-option recovery pattern. Different models on
      // the same provider have different filter aggression (Gemini Pro
      // vs Flash, for example), so fix-bee is a real escape hatch here.
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round',    kind: 'retry' }
    ]
  },
  {
    // v3.63.422 — Match BEFORE the generic EMPTY_RESPONSE, same rationale as
    // CONTENT_FILTERED above. OpenAI's Structured Outputs / strict-JSON mode
    // can return message.content: null with the actual reason in
    // message.refusal instead — a different, more specific cause than a
    // generic empty response, and worth telling the user which one happened.
    // Found via the same audit that caught the OpenAI-shape extraction bug
    // in provider-catalog.js/app.js (see firstOpenAIText there). This card's
    // {refusal} text comes from parseRefusal() below, not from that path —
    // it needs to work on ctx.raw (a raw, possibly-non-JSON string), while
    // firstOpenAIText expects an already-parsed response object.
    code: 'PROVIDER_REFUSED',
    matches: (err, ctx, msg) => {
      if (!(msg === 'empty response' || (msg || '').includes('empty response'))) return false;
      try {
        const raw = ctx && ctx.raw;
        return typeof raw === 'string' && /"refusal"\s*:\s*"[^"]+"/.test(raw);
      } catch { return false; }
    },
    title: '{ai} — Provider declined to respond ({refusal})',
    meaning: "{ai} returned success (200 OK) but declined to answer — its own moderation/policy layer flagged the request or the requested output format and explained why: \"{refusal}\". This is different from a content filter block (no output attempted at all): the model saw the request and actively chose not to respond. Try rephrasing the prompt or reference material, or switch Builder to another provider.",
    actions: [
      { label: 'Change Builder', kind: 'open-modal', handler: 'openChangeBuilder' },
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round',    kind: 'retry' }
    ]
  },
  {
    // v3.63.604 — A reasoning model (Mistral Large 4, Gemini with thinking, Claude with
    // extended thinking) can spend its WHOLE output allowance on reasoning and have none
    // left to write an answer. The provider says so itself: a 200 OK, no answer text, and a
    // stop reason of "length" (OpenAI shape, Mistral), "MAX_TOKENS" (Gemini) or "max_tokens"
    // (Anthropic). Before this card that arrived as the generic EMPTY_RESPONSE below, which
    // blames a content filter or "truncation" and tells the user to shorten the document.
    // Placed AFTER CONTENT_FILTERED and PROVIDER_REFUSED so a blocked or refused reply, which
    // carries its own specific reason, is never relabelled as running out of room.
    code: 'REASONING_OUT_OF_OUTPUT',
    matches: (err, ctx, msg) => {
      if (!(msg === 'empty response' || (msg || '').includes('empty response'))) return false;
      try {
        const raw = ctx && ctx.raw;
        if (typeof raw !== 'string' || !raw) return false;
        const j = JSON.parse(raw);
        const choice = j && j.choices && j.choices[0];
        const cand   = j && j.candidates && j.candidates[0];
        const stop = (choice && (choice.finish_reason || choice.finishReason))
                  || (cand && cand.finishReason)
                  || (j && j.stop_reason) || '';
        return /^(length|max_tokens)$/i.test(String(stop));
      } catch { return false; }
    },
    title: '{ai} — Ran out of output room while thinking',
    meaning: "{ai} reported that it stopped at its output limit before it wrote any answer. It spends part of that limit on internal reasoning before it answers, and here the reasoning used all of it, so the reply came back empty. This is not a problem with your key, your connection or the content of your document. YOUR DOCUMENT WAS NOT CHANGED. Sending the same request again will usually end the same way. What helps: switch to a model that does not reason at length, or to a different Builder; shorten the document or split it across projects; or ask for less in one round. The technical details below show the token counts the provider reported.",
    actions: [
      { label: 'Change Builder', kind: 'open-modal', handler: 'openChangeBuilder' },
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'EMPTY_RESPONSE',
    matches: (err, ctx, msg) => msg === 'empty response' || msg.includes('empty response'),
    title: '{ai} — Provider returned an empty response',
    meaning: '{ai} returned success (200 OK) but the response body had no text content. This usually means a content filter blocked the output, or the model output was truncated. Try a different Builder, or shorten the document.',
    actions: [
      // v3.63.310 — Three-option recovery pattern. David's surgical-retry
      // request originated from a Together AI empty-response round: "we
      // should provide an option where we try to run that particular round
      // again for that particular AI … or change the model … or disable
      // the AI for the session."
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'NETWORK_ERROR',
    matches: (err, ctx, msg, status, isCustom) =>
      !status && (msg.includes('failed to fetch') || msg.includes('network') || msg.includes('networkerror')),
    title: '{ai} — Network error',
    meaning: 'WaxFrame could not reach the API. Common causes: no internet, DNS issue, VPN interfering, or the API hostname is unreachable from this network. If you are on an air-gapped or restricted network, you will need a model server (the internal gateway, Ollama, Open WebUI) instead of the public providers.',
    actions: [
      // v3.63.310 — Three-option recovery pattern. Network hiccups are
      // the canonical surgical-retry case: one bee's request didn't
      // complete, every other bee returned text cleanly. Re-firing just
      // the one keeps the round at single-bee cost.
      { label: 'Pick a different model', kind: 'fix-bee' },
      { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
      { label: 'Disable this AI for the session', kind: 'disable-ai' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'NO_MODELS',
    matches: (err, ctx, msg) => msg.includes('no models returned') || msg.includes('no chat-compatible models'),
    title: 'Server returned no usable models',
    meaning: 'The Models Endpoint responded but reported zero models — or only specialty models (embeddings, audio, image generation) that cannot do chat. For Ollama: pull a chat model first (ollama pull llama3.2). For Open WebUI: enable at least one chat model in admin settings.',
    actions: []
  },
  {
    code: 'BUILDER_NO_CONFLICTS_BLOCK',
    matches: (err, ctx) => ctx.kind === 'builder_missing_conflicts',
    title: 'Builder did not return the required formatting',
    meaning: 'The Builder produced output but did not include the %%CONFLICTS_START%% block WaxFrame needs to read the result. Some AIs ignore strict formatting instructions. Try retrying the round (often works the second time), or switch to a different Builder via Change Builder.',
    actions: [
      { label: 'Change Builder', kind: 'open-modal', handler: 'openChangeBuilder' },
      // v3.63.382 — Builder-only retry against cached reviews. Saves the
      // reviewer round-trip when only Builder synthesis was bad.
      { label: 'Retry Builder only', kind: 'retry-builder-cached' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    // v3.63.132 — Distinct from BUILDER_NO_CONFLICTS_BLOCK. Fired when the
    // last Builder API call returned finishReason='length' / 'MAX_TOKENS'
    // AND the response is missing the formatting block. Diagnosis is
    // structural (output cap, not instruction-following), so the suggested
    // fix points at model capacity rather than retrying with the same
    // model. Some families (Jamba 1.5/1.6/1.7 with hard 4096-token output
    // cap) cannot be used as Builder regardless of setting — those are
    // also filtered from Builder recommendations and badged
    // ⚠️ Reviewer-only in the Change Builder model dropdown.
    code: 'BUILDER_TRUNCATED',
    matches: (err, ctx) => ctx.kind === 'builder_truncated',
    title: 'Builder stopped at its output limit',
    meaning: "The provider explicitly reported that it stopped this response at an output limit \u2014 that is its own finish reason, not our inference. YOUR DOCUMENT WAS NOT CHANGED; the round was rejected rather than saving a half-finished document. Retrying with the same model and the same settings will stop in the same place. What helps: switch to a Builder with more output room; shorten the document or split it across projects; or ask for less in one round. If you are on a self-hosted server or a corporate gateway (Ollama, LM Studio, Open WebUI), the limit is usually a setting on THAT server rather than a property of the model \u2014 and note that many gateways apply a default output limit only when the client does not specify one, so this can appear even where nobody deliberately set a cap. AI21's Jamba is capped at 4096 across 1.5 / 1.6 / 1.7 and cannot finish a Builder round at any setting; it works fine as a Reviewer.",
    actions: [
      { label: 'Change Builder', kind: 'open-modal', handler: 'openChangeBuilder' },
      // v3.63.382 — Builder-only retry against cached reviews. Only useful
      // after a Builder swap (same model would just truncate again), but
      // letting the user retry just the Builder costs no reviewer tokens.
      { label: 'Retry Builder only', kind: 'retry-builder-cached' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    // v3.63.493 — Split out of BUILDER_TRUNCATED, which v3.63.489 had made
    // fire on BOTH a provider stop reason AND a merely-unclosed envelope
    // block. The second is not evidence of a token cap: a model that
    // completes normally (finish reason "stop", full usage) but forgets a
    // closing marker would be told it "ran out of output room", which is an
    // assumption dressed as a diagnosis. Worse, that is a claim the user may
    // then take to their IT group, who will correctly say no such limit
    // exists \u2014 leaving them stuck between two contradictory accounts.
    //
    // This card states the observation and names the candidates without
    // picking one. If the provider DID report a stop reason, the
    // BUILDER_TRUNCATED card above fires instead and can say so plainly.
    code: 'BUILDER_INCOMPLETE',
    matches: (err, ctx) => ctx.kind === 'builder_incomplete',
    title: 'Builder response was incomplete \u2014 cause not established',
    meaning: "The Builder opened one of the required %%\u2026_START%% blocks and never closed it, so the response could not be used. YOUR DOCUMENT WAS NOT CHANGED. Importantly, the provider did NOT report running out of output room \u2014 so this is not, on the evidence, a token limit. Three things cause this, and the details below say which facts we actually have: (1) the model did not follow the required output format, which is the most common cause and is usually fixed by retrying or switching Builder; (2) the response was cut short in transit \u2014 a proxy or gateway closing the connection mid-stream looks exactly like this from here; (3) an output limit that the endpoint applied without telling us. If this keeps happening on a corporate or self-hosted gateway, the connection-drop explanation is worth checking before the token one.",
    actions: [
      { label: 'Retry Builder only', kind: 'retry-builder-cached' },
      { label: 'Change Builder', kind: 'open-modal', handler: 'openChangeBuilder' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'BUILDER_BLOAT',
    matches: (err, ctx) => ctx.kind === 'builder_bloat',
    title: 'Builder output exceeded the length limit',
    meaning: 'The Builder produced a document longer than the length cap you set on the Project screen. Your document was not changed and the round was not saved. You can retry (the next attempt may comply), switch to a different Builder, or raise the length cap on the Project screen.',
    actions: [
      { label: 'Change Builder', kind: 'open-modal', handler: 'openChangeBuilder' },
      // v3.63.382 — Builder-only retry against cached reviews. The Builder's
      // output is non-deterministic at typical temperatures, so a fresh
      // attempt against the same input may comply — and it costs no
      // reviewer tokens.
      { label: 'Retry Builder only', kind: 'retry-builder-cached' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'BUILDER_DELIMITERS',
    matches: (err, ctx) => ctx.kind === 'builder_delimiters',
    title: 'Builder formatting was malformed',
    meaning: 'The Builder included the formatting block markers but they did not parse cleanly. The AI may have escaped or modified the markers. Retry the round or switch to a different Builder.',
    actions: [
      { label: 'Change Builder', kind: 'open-modal', handler: 'openChangeBuilder' },
      // v3.63.382 — Builder-only retry against cached reviews. Delimiter
      // mis-formatting is usually a one-off model glitch; a fresh Builder
      // call against the same reviews often parses cleanly. No reviewer
      // tokens are spent.
      { label: 'Retry Builder only', kind: 'retry-builder-cached' },
      { label: 'Retry round', kind: 'retry' }
    ]
  },
  {
    code: 'LICENSE_VERIFY_FAILED',
    matches: (err, ctx) => ctx.kind === 'license_verify_failed',
    title: 'Could not verify license',
    meaning: 'WaxFrame could not reach Gumroad to verify your license key. If you are on a restricted network, you need to be online once to activate. Already-activated keys continue to work offline.',
    actions: []
  },
  {
    code: 'LICENSE_INVALID',
    matches: (err, ctx) => ctx.kind === 'license_invalid',
    title: 'License key not valid',
    meaning: 'Gumroad reported this key is not valid. Common causes: typo, key was for a different product, or the key was disabled. Copy the key directly from your Gumroad receipt to avoid hidden whitespace.',
    actions: []
  },
  // v3.29.0 — manually fired by the post-round timing analyzer when an AI
  // takes >2x the round average AND >avg+15s. Never auto-classified from an
  // error (matches() returns false). Title/meaning support {ai}/{elapsed}/{avg}
  // placeholders templated from ctx.
  {
    code: 'SLOW_RESPONDER',
    matches: () => false,
    title:   'Slow responder: {ai}',
    meaning: '{ai} took {elapsed}s on this round vs the round average of {avg}s. Toggle it off to speed up rounds without losing accuracy — your other AIs already cover the work.',
    actions: [
      { label: 'Toggle off this AI', kind: 'disable-ai' },
      { label: 'Keep it on',         kind: 'dismiss' },
      { label: "Don't alert me this session", kind: 'silence-slow' }
    ]
  },
  // v3.29.1 — Import Server (model list) entries. All gate on
  // ctx.kind === 'models_endpoint' so they never fire from the round flow,
  // Custom AI test, or Test All Keys. Used by fetchImportServerModels to
  // unify HTTP classification (Audit Finding 1, site 3 of 3).
  {
    code: 'MODELS_ENDPOINT_AUTH',
    matches: (err, ctx) => ctx.kind === 'models_endpoint' && (ctx.status === 401 || ctx.status === 403),
    title:   'Models endpoint authentication failed',
    meaning: 'The server rejected the request to list models as unauthenticated or forbidden. Check the API Key field is correct and confirm with your IT team that your key has access to the models endpoint on this server.',
    actions: []
  },
  {
    code: 'MODELS_ENDPOINT_PATH_NOT_FOUND',
    matches: (err, ctx) => ctx.kind === 'models_endpoint' && ctx.status === 404,
    title:   'Models endpoint path not found',
    meaning: 'The Models Endpoint URL returned 404 — the path is probably wrong for this server type. Open WebUI uses /api/models, Ollama uses /api/tags, LM Studio uses /v1/models. Confirm the URL matches your server.',
    actions: []
  },
  {
    code: 'MODELS_ENDPOINT_SERVER_ERROR',
    matches: (err, ctx) => ctx.kind === 'models_endpoint' && ctx.status >= 500 && ctx.status < 600,
    title:   'Server error from models endpoint',
    meaning: 'The server returned a 5xx error. The platform itself is having trouble — try again in a moment, or check server status with whoever runs the server.',
    actions: []
  },
  {
    code: 'MODELS_ENDPOINT_NO_MODELS',
    matches: (err, ctx) => ctx.kind === 'models_endpoint' && ctx.status === 'no_models',
    title:   'No models in response',
    meaning: 'The request succeeded but the response did not contain a recognizable list of models. Make sure the URL points to the models-list endpoint (e.g. /api/models for Open WebUI), not the chat endpoint.',
    actions: []
  },
  // v3.29.2 — manually fired by file import handlers when one or more
  // parse-time warnings were collected during PDF/DOCX/PPTX/XLSX
  // extraction. Never auto-classified. Title supports {filename}, meaning
  // supports {warnings} placeholder which gets rendered as a bulleted list.
  {
    code: 'IMPORT_WARNINGS',
    matches: () => false,
    title:   'Imported with warnings: {filename}',
    meaning: 'The main document text imported normally, but some parts of the file could not be fully parsed:\n\n{warnings}\n\nIf any of those parts contained content you need, re-uploading or saving the file in a different format may help.',
    // v3.59.0 — redundant 'OK' (it only dismissed, same as the built-in
    // Dismiss footer) replaced with a real action: open the side-by-side
    // verify/edit panel so the user can check the import against the original
    // and fix any transcription errors. The built-in Dismiss remains as close.
    actions: [
      { label: '🔍 Verify / edit text', kind: 'open-modal', handler: 'openVerifyPanelFromImport' }
    ]
  }
];

const WF_GENERIC_ENTRY = {
  code: 'UNKNOWN_ERROR',
  title: 'Something went wrong',
  meaning: 'WaxFrame ran into an error it does not have a specific explanation for. The technical details below may help diagnose. Use "Report on GitHub" to send them — it opens a pre-filled issue.',
  actions: [
    // v3.63.254 — Resend slot for unmatched bee errors. Auto-hides via the
    // resend-ai renderer guard when window._partialRound or ctx.aiId is
    // missing, so it stays invisible on non-bee errors and shows up as a
    // real out when a bee-attributable error slips through the matcher
    // grid (e.g. a future provider's not-yet-cataloged deprecation phrase).
    { label: 'Re-send {ai}\'s prompt only', kind: 'resend-ai' },
    { label: 'Retry round', kind: 'retry' },
    { label: '🛠 Fix Worker Bee', kind: 'fix-bee' },
    { label: '🌐 Open provider site', kind: 'console-link' },
    { label: '🐙 Report on GitHub', kind: 'github-issue' }
  ]
};

// ── Render a Troubleshooting Card ──
// Uses the troubleshootingCard modal in index.html.
function renderTroubleshootingCard(entry, ctx) {
  const modal = document.getElementById('troubleshootingCard');
  if (!modal) return;
  const titleEl  = document.getElementById('tcTitle');
  const meaningEl= document.getElementById('tcMeaning');
  const actionsEl= document.getElementById('tcActions');
  const detailsEl= document.getElementById('tcDetails');

  // v3.29.0 — placeholder substitution for ctx-derived fields like {ai},
  // {elapsed}, {avg}. Catalog entries opt in by including the placeholders
  // in their title/meaning strings; entries without placeholders pass through
  // unchanged (replace is a no-op when no match).
  // v3.29.2 — added {filename} and {warnings} for the IMPORT_WARNINGS card.
  // {warnings} expects ctx.warnings as an array of strings; renders as a
  // bulleted list so multi-line meaning content stays readable.
  // v3.63.63 — added {blockReason} for the CONTENT_FILTERED card. Parses
  // Gemini-style promptFeedback.blockReason out of ctx.raw (JSON string)
  // best-effort; falls back to the literal string "unknown" if not found.
  const fmtWarnings = (arr) => Array.isArray(arr) && arr.length
    ? arr.map(w => '• ' + w).join('\n')
    : '';
  const parseBlockReason = (raw) => {
    if (typeof raw !== 'string' || !raw) return 'unknown';
    // Cheap regex first — avoids JSON.parse cost when the field isn't present.
    const m = raw.match(/"blockReason"\s*:\s*"([^"]+)"/);
    if (m) return m[1];
    // Fallback: parse + walk (handles nested structures other providers may use).
    try {
      const j = JSON.parse(raw);
      if (j && j.promptFeedback && typeof j.promptFeedback.blockReason === 'string') {
        return j.promptFeedback.blockReason;
      }
    } catch { /* not JSON — fine */ }
    return 'unknown';
  };
  // v3.63.422 — {refusal} for the PROVIDER_REFUSED card. Mirrors
  // parseBlockReason's regex-first-then-parse approach for OpenAI's
  // choices[N].message.refusal field.
  const parseRefusal = (raw) => {
    if (typeof raw !== 'string' || !raw) return 'unknown';
    const m = raw.match(/"refusal"\s*:\s*"([^"]+)"/);
    if (m) return m[1];
    try {
      const j = JSON.parse(raw);
      const choices = (j && j.choices) || [];
      for (const c of choices) {
        if (c && c.message && typeof c.message.refusal === 'string') return c.message.refusal;
      }
    } catch { /* not JSON — fine */ }
    return 'unknown';
  };
  // v3.63.529 — delegates to the shared implementation so this surface and
  // the import screen cannot drift apart again. parseBlockReason and
  // parseRefusal above are still used by the capture path.
  const subst = (str) => wfSubstitutePlaceholders(str, ctx);

  if (titleEl)   titleEl.textContent   = subst(entry.title) || 'Something went wrong';
  if (meaningEl) meaningEl.textContent = subst(entry.meaning) || '';

  // v3.51.0 — Surface the actual provider error message inline.
  // Was buried in the "Show technical details" expand, which meant users had
  // to discover the real diagnosis (e.g. Gemini's "monthly spending cap
  // exceeded, go to ai.studio/spend to manage your project spend cap") only
  // by clicking expand. Now rendered between meaning and actions, with the
  // RATE_LIMITED:/AUTH_FAILED:/etc. prefix stripped so only the readable
  // provider text appears. URLs are auto-linkified so users can click
  // straight through. Hidden when ctx.message is empty.
  const providerWrap = document.getElementById('tcProviderMessage');
  const providerText = document.getElementById('tcProviderMessageText');
  // v3.63.492 — the label is no longer always true. This block was built for
  // verbatim provider error text ("What the provider actually said"), but
  // the truncation card now puts WaxFrame's OWN diagnosis here — where it
  // belongs, since it is the most prominent slot on the card. Attributing
  // our analysis to the provider would be a lie in the one place the user
  // is looking for a straight answer. ctx.messageLabel overrides it.
  const providerLabel = document.getElementById('tcProviderMessageLabel');
  if (providerLabel) {
    providerLabel.textContent = ctx.messageLabel || 'What the provider actually said:';
  }
  if (providerWrap && providerText) {
    const raw = (ctx.message || '').trim();
    // Strip leading classification prefix like "RATE_LIMITED:" or "AUTH_FAILED:"
    const stripped = raw.replace(/^[A-Z_]+:\s*/, '').trim();
    if (stripped) {
      // v3.63.276 — Full HTML-attribute-safe escape (was `& < >` only). The
      // URL regex below permits `"` inside its match (the [^\s<] character
      // class doesn't exclude quotes), and an attacker-controlled provider
      // error like `see https://x.com" onerror="fetch(...)` would otherwise
      // break out of the href attribute. Escaping `"` and `'` at the source
      // closes that path even if the link-builder regex misbehaves.
      const escaped = stripped
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
      // Linkify URLs so users can click straight to the fix. Trailing
      // sentence punctuation (period, comma, semicolon, etc.) is not
      // part of the URL — split it off so the visible link doesn't end
      // with a stray period when the URL appears at the end of a sentence.
      // After escape, the URL text never contains `"` or `<`, so the regex
      // matches a quote-safe substring and the href interpolation is safe.
      const linkified = escaped.replace(/(https?:\/\/[^\s<"]+)/g, (m) => {
        const tailMatch = m.match(/[.,;!?)]+$/);
        const url       = tailMatch ? m.slice(0, -tailMatch[0].length) : m;
        const tail      = tailMatch ? tailMatch[0] : '';
        return `<a href="${url}" target="_blank" rel="noopener">${url}</a>${tail}`;
      });
      providerText.innerHTML = linkified;
      providerWrap.classList.remove('is-hidden');
    } else {
      providerWrap.classList.add('is-hidden');
    }
  }

  // Actions
  if (actionsEl) {
    actionsEl.innerHTML = '';

    // v3.60.2 — Inline model picker for model-related errors. When the card
    // has a fix-bee action AND we have enough ctx to build a dropdown
    // (aiId + provider + the buildModelSelector helper + a populated
    // API_CONFIGS entry), render the dropdown INSTEAD of the navigate-to-
    // setup "Fix Worker Bee" button. Picking a model saves immediately via
    // saveModelForAI (which toasts confirmation); the user then clicks Retry
    // round from this same card to re-run with the new model. No screen
    // navigation, no second round needed to discover the fix worked. The
    // legacy fix-bee button is suppressed when the dropdown is shown — the
    // dropdown is the surgical replacement. Falls back gracefully to the
    // button when ctx is missing (e.g. cards fired without per-AI context).
    const hasFixBee = (entry.actions || []).some(a => a.kind === 'fix-bee');
    const canShowModelPicker =
      hasFixBee &&
      ctx?.aiId && ctx?.provider &&
      typeof buildModelSelector === 'function' &&
      typeof API_CONFIGS !== 'undefined' &&
      API_CONFIGS[ctx.provider];

    if (canShowModelPicker) {
      // v3.60.4 — Render the picker as a self-contained block we can rebuild
      // in place after a Recommend-Models pass. The Recommend button below
      // is OUR button, not buildModelSelector's built-in one, because the
      // built-in updates by document.getElementById('modelsel-${aiId}') and
      // there's a guaranteed ID collision with the bee card's dropdown on
      // the (hidden) setup screen — getElementById returns the FIRST match,
      // i.e. the offscreen bee dropdown, so the built-in button would
      // silently update the wrong element. Our button calls recheckModelForAI
      // (which updates the recommendation CACHE — the source of truth) and
      // then re-renders this card's picker from cache, sidestepping the DOM
      // collision entirely.
      const renderPicker = () => {
        // Read currentModel FRESH on each render so post-recheck re-renders
        // pick up any saved-model change (and so the dropdown's selected
        // option always reflects the live API_CONFIGS state).
        const currentModel = (API_CONFIGS[ctx.provider] && API_CONFIGS[ctx.provider].model) || '';
        const html = buildModelSelector(ctx.aiId, ctx.provider, currentModel, false);
        if (!html) return;

        // Replace any prior render in place (so a recheck re-render swaps
        // cleanly without duplicating the block).
        const prior = actionsEl.querySelector('.tc-model-picker');
        if (prior) prior.remove();

        const wrap = document.createElement('div');
        wrap.className = 'tc-model-picker';

        const label = document.createElement('div');
        label.className = 'tc-model-picker-label';
        label.textContent = 'Pick a different model for ' + (ctx.aiName || 'this AI') + ':';

        // Tip line — explains what the user is looking at and what the
        // Recommend button below will do. Visible whether or not
        // recommendations already exist; the message adapts.
        const tip = document.createElement('div');
        tip.className = 'tc-model-picker-tip';
        const reviewerCached = (typeof getReviewerRecommendation === 'function')
          ? getReviewerRecommendation(ctx.aiId) : null;
        const builderCached  = (typeof getBuilderRecommendation === 'function')
          ? getBuilderRecommendation(ctx.aiId)  : null;
        const hasAnyRec = !!(reviewerCached?.model || builderCached?.model);
        if (!hasAnyRec) {
          tip.textContent = 'No recommendations cached yet — click Recommend Models below to have ' + (ctx.aiName || 'this AI') + ' mark its best ✨ Reviewer and 🔨 Builder picks in the dropdown.';
        } else {
          tip.textContent = 'Dropdown shows ✨ for the recommended Reviewer model and 🔨 for the recommended Builder model. Re-run Recommend Models if the lineup has changed.';
        }

        const dd = document.createElement('div');
        dd.className = 'tc-model-picker-select';
        dd.innerHTML = html;

        const recBtn = document.createElement('button');
        recBtn.type = 'button';
        recBtn.className = 'tc-model-picker-recommend';
        recBtn.textContent = 'Recommend Models';
        recBtn.onclick = async () => {
          recBtn.disabled = true;
          // v3.63.30 — climbing-seconds counter ("Recommending… 8s"), mirroring
          // the Worker Bees per-AI Recommend Models button. wfBtnElapsed is a
          // global from app.js (loaded after this file, but resolved here at
          // click time). Guarded so a missing helper degrades to the old static
          // label rather than throwing. Stopped in finally before renderPicker
          // rebuilds this button.
          let _stopTick;
          if (typeof wfBtnElapsed === 'function') {
            _stopTick = wfBtnElapsed(recBtn, () => 'Recommending…');
          } else {
            recBtn.textContent = 'Recommending…';
            _stopTick = () => {};
          }
          try {
            if (typeof recheckModelForAI === 'function') {
              await recheckModelForAI(ctx.aiId);
            }
          } catch (e) {
            // Swallow — re-render below will surface whatever state we end
            // up in (markers present or absent), and recheckModelForAI does
            // its own user-facing toasts/console logging on failure.
          } finally {
            _stopTick();
          }
          renderPicker();
        };

        wrap.appendChild(label);
        wrap.appendChild(tip);
        wrap.appendChild(dd);
        wrap.appendChild(recBtn);
        actionsEl.insertBefore(wrap, actionsEl.firstChild);
      };
      renderPicker();
    }

    // v3.63.517 — Inline API-key field for auth failures.
    //
    // Same reasoning as the model picker above, for the other half of the
    // problem. A rejected key was a dead end on this card: it offered the
    // provider console, the docs, a re-send and a retry — every one of which
    // fails again until the key is actually replaced, and replacing it meant
    // leaving the work screen with no indication that the round would
    // survive the trip. It does survive, but nothing said so, so the card
    // read as "your round is over".
    //
    // Saving goes through saveKeyForAI, the same path the Worker Bees row
    // uses, so the key lands in one place and the invalid-key flags clear
    // exactly as they do there. The field is type=password and its value is
    // never logged, never echoed into the card, and never reaches a bundle.
    const hasFixKey = (entry.actions || []).some(a => a.kind === 'fix-key');
    const canShowKeyField =
      hasFixKey && ctx?.aiId &&
      typeof saveKeyForAI === 'function' &&
      typeof aiList !== 'undefined' && aiList.find(a => a.id === ctx.aiId);

    if (canShowKeyField) {
      const wrap = document.createElement('div');
      wrap.className = 'tc-fix-block';

      const label = document.createElement('div');
      label.className = 'tc-fix-label';
      label.textContent = `Paste a new API key for ${ctx.aiName || 'this AI'}:`;

      const row = document.createElement('div');
      row.className = 'tc-fix-row';

      const input = document.createElement('input');
      input.type = 'password';
      input.className = 'tc-fix-key-input';
      input.placeholder = 'Paste key — Enter to save…';
      input.autocomplete = 'off';
      input.spellcheck = false;

      const saveBtn = document.createElement('button');
      saveBtn.className = 'tc-action-btn';
      saveBtn.textContent = 'Save key';

      const eyeBtn = document.createElement('button');
      eyeBtn.className = 'tc-action-btn';
      eyeBtn.textContent = '👁️';
      eyeBtn.title = 'Show/hide key';
      eyeBtn.onclick = () => {
        input.type = input.type === 'password' ? 'text' : 'password';
      };

      const note = document.createElement('div');
      note.className = 'tc-fix-note';
      note.textContent =
        'Your round is not lost. Saving here keeps you on this screen — then use ' +
        'the re-send button below to run just this AI again.';

      const commit = () => {
        const v = input.value.trim();
        if (!v) return;
        saveKeyForAI(ctx.aiId, v, input);
        input.value = '';
        note.textContent = 'Key saved. Now use the re-send button below to run just this AI again.';
      };
      saveBtn.onclick = commit;
      input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } };

      row.appendChild(input);
      row.appendChild(eyeBtn);
      row.appendChild(saveBtn);
      wrap.appendChild(label);
      wrap.appendChild(row);
      wrap.appendChild(note);
      actionsEl.insertBefore(wrap, actionsEl.firstChild);
    }

    (entry.actions || []).forEach(a => {
      // v3.60.2 — fix-bee button is suppressed when the inline dropdown
      // above already covers the same need. Keeps a single, surgical
      // affordance on the card instead of two ways to do the same thing.
      if (a.kind === 'fix-bee' && canShowModelPicker) return;
      // Same idea for fix-key: the inline field above is the affordance, so a
      // button that says the same thing would be a second way to do one job.
      if (a.kind === 'fix-key' && canShowKeyField) return;
      // v3.63.252 — resend-ai only renders when we have a partial round to
      // splice into AND a specific aiId in context. No partial round → the
      // round either never started or already cleanly finished, so a
      // "re-send this bee only" action has nothing to operate on.
      if (a.kind === 'resend-ai' && (!window._partialRound || !ctx?.aiId)) return;
      const btn = document.createElement('button');
      btn.className = 'tc-action-btn';
      // v3.63.252 — action labels honor the same {ai} substitution as title/
      // meaning. Backwards-compatible: actions without placeholders pass through.
      btn.textContent = subst(a.label);
      if (a.kind === 'link' && a.href) {
        // v3.52.8 — noopener feature added (audit follow-up)
        btn.onclick = () => { window.open(a.href, '_blank', 'noopener,noreferrer'); };
      } else if (a.kind === 'console-link') {
        // v3.63.96 — URL split. For RATE_LIMITED cards, prefer the provider's
        // usage/limits page over its API-key page — the user landing here
        // needs to check quotas or upgrade their plan, not rotate a key. Falls
        // back to ctx.aiConsoleUrl when no usage URL is registered for the
        // provider (custom AIs without a known provider mapping, etc.).
        let url = ctx?.aiConsoleUrl || null;
        if (entry?.code === 'RATE_LIMITED' && ctx?.provider && window.API_USAGE_URLS) {
          const usageUrl = window.API_USAGE_URLS[ctx.provider];
          if (usageUrl) url = usageUrl;
        }
        url = _safeTroubleshootingActionUrl(url);
        if (!url) { btn.style.display = 'none'; }
        else      { btn.onclick = () => window.open(url, '_blank', 'noopener,noreferrer'); }
      } else if (a.kind === 'docs-link') {
        // v3.56.6 — provider documentation link; reads ctx.aiDocsUrl
        // (ai.apiDocs). Auto-hides when the AI has no docs URL on file,
        // same graceful behavior as the console-link button.
        const url = _safeTroubleshootingActionUrl(ctx?.aiDocsUrl || null);
        if (!url) { btn.style.display = 'none'; }
        else      { btn.onclick = () => window.open(url, '_blank', 'noopener,noreferrer'); }
      } else if (a.kind === 'retry') {
        // v3.50.0 — Was calling startRound() which doesn't exist (only
        // startRoundTimer exists, which is a UI helper, not a round
        // trigger). The typeof guard silently dropped the click — user
        // clicked Retry Round and nothing happened. Actual round entry
        // is runRound() in app.js.
        btn.onclick = () => { closeTroubleshootingCard(); if (typeof runRound === 'function') runRound(); };
      } else if (a.kind === 'resend-ai') {
        // v3.63.252 — Single-AI surgical retry. Closes the card and hands off
        // to retrySingleAIInPartialRound, which re-fires THIS bee's prompt
        // only, splices the response into the cached reviewer set, and
        // re-enters the Builder phase via runRound's resumedFromPartial path.
        // Saves N-1 reviewer calls (and possibly the prior Builder call) vs
        // the legacy "Retry round" button that re-fires every bee.
        btn.onclick = () => {
          closeTroubleshootingCard();
          if (typeof window.retrySingleAIInPartialRound === 'function') {
            window.retrySingleAIInPartialRound(ctx.aiId);
          } else if (typeof toast === 'function') {
            toast('⚠️ Re-send unavailable — single-AI retry helper not loaded');
          }
        };
      } else if (a.kind === 'retry-builder-cached') {
        // v3.63.382 — Builder-only retry against the round's cached reviewer
        // responses. Wired to the new "Retry Builder only" button on every
        // Builder-failure card (BUILDER_DELIMITERS, BUILDER_NO_CONFLICTS_BLOCK,
        // BUILDER_BLOAT, BUILDER_TRUNCATED). Saves the reviewer round-trip
        // cost when the round only failed because Builder synthesis was bad.
        btn.onclick = () => {
          closeTroubleshootingCard();
          if (typeof window.retryBuilderAgainstCachedReviews === 'function') {
            window.retryBuilderAgainstCachedReviews();
          } else if (typeof toast === 'function') {
            toast('⚠️ Builder retry unavailable — helper not loaded');
          }
        };
      } else if (a.kind === 'open-modal' && a.handler && typeof window[a.handler] === 'function') {
        btn.onclick = () => { closeTroubleshootingCard(); window[a.handler](); };
      } else if (a.kind === 'github-issue') {
        // v3.59.5 — real support path: open a prefilled GitHub issue with the
        // card's technical details, so "share with support" actually goes
        // somewhere. One click takes the user to a New Issue form.
        btn.onclick = () => {
          const dt = document.getElementById('tcDetails');
          const detail = dt ? String(dt.textContent || '').slice(0, 1500) : '';
          const ver = (typeof APP_VERSION !== 'undefined') ? APP_VERSION : '';
          const title = encodeURIComponent(`[Bug] ${entry.code || 'error'}`);
          const body  = encodeURIComponent(
            `**What I was doing when this happened:**\n(describe briefly)\n\n` +
            `**Technical details:**\n\`\`\`\n${detail}\n\`\`\`\n\n— Reported from WaxFrame ${ver}`
          );
          window.open(
            `https://github.com/WeirDave/WaxFrame-Professional/issues/new?title=${title}&body=${body}`,
            '_blank', 'noopener,noreferrer'
          );
        };
      } else if (a.kind === 'fix-bee') {
        // v3.59.6 — jump to the Worker Bees setup screen so the user can
        // re-pick the model for the bee that failed (e.g. a provider retired
        // the saved model from its serverless tier). If ctx carries the
        // failing aiId, scroll its model selector into view and flash it;
        // otherwise just land on the screen (the failed bee shows "FAILED").
        btn.onclick = () => {
          closeTroubleshootingCard();
          if (typeof goToScreen === 'function') goToScreen('screen-bees');
          const aid = ctx?.aiId;
          if (aid) {
            setTimeout(() => {
              const sel = document.getElementById('modelsel-' + aid);
              if (sel) {
                sel.scrollIntoView({ behavior: 'smooth', block: 'center' });
                sel.classList.add('model-select-flash');
                setTimeout(() => sel.classList.remove('model-select-flash'), 2200);
                try { sel.focus(); } catch (e) {}
              }
            }, 250);
          }
        };
      } else if (a.kind === 'disable-ai') {
        // v3.29.0 — toggle off the offending AI for the session via the same
        // mechanism the user has on the bee cards. Requires ctx.aiId.
        // v3.49.0 — toggleSessionBee now returns a boolean: true when the
        // disable completed immediately, false when deferred to the
        // Change Builder modal (because the target AI is the builder).
        // Only fire the success toast when the disable actually completed —
        // the modal flow handles its own toasting in the deferred case.
        btn.onclick = () => {
          closeTroubleshootingCard();
          if (ctx.aiId && typeof toggleSessionBee === 'function') {
            const completed = toggleSessionBee(ctx.aiId, false);
            if (completed && typeof toast === 'function') {
              toast(`✓ ${ctx.aiName || 'AI'} toggled off for this session`);
            }
          }
        };
      } else if (a.kind === 'silence-slow') {
        // v3.56.14 — User opts out of slow-AI alerts for the rest of this
        // tab session. Suppresses both the card and the console line (see the
        // _slowAlertsSilenced gate in the round-end emit). Session-scoped: it
        // resets on a new project or page reload. The footer "Slow alerts"
        // pill remains the persistent (cross-session) control.
        // v3.63.61 — Per-AI suppression. The previous global boolean wiped
        // out all slow-AI alerts when the user clicked "don't alert me this
        // session" on ONE card — too blunt. Now _slowAlertsSilenced is a
        // Set<aiId>; clicking the button only silences alerts for THIS AI
        // for the rest of the session. Other slow AIs still alert normally.
        btn.onclick = () => {
          closeTroubleshootingCard();
          // Initialize as Set if it's still the legacy boolean shape.
          if (!(window._slowAlertsSilenced instanceof Set)) {
            window._slowAlertsSilenced = new Set();
          }
          if (ctx.aiId) window._slowAlertsSilenced.add(ctx.aiId);
          const aiLabel = ctx.aiName || 'this AI';
          if (typeof consoleLog === 'function') {
            consoleLog(`🔕 Slow-AI alerts for ${aiLabel} silenced for this session — other slow AIs will still alert. Use the footer "Slow alerts" pill to disable globally, or start a new project to reset.`, 'info');
          }
          if (typeof toast === 'function') {
            toast(`🔕 ${aiLabel} slow-alerts off for this session`);
          }
        };
      } else if (a.kind === 'dismiss') {
        btn.onclick = closeTroubleshootingCard;
      } else {
        btn.onclick = closeTroubleshootingCard;
      }
      actionsEl.appendChild(btn);
    });
  }

  function _safeTroubleshootingActionUrl(url) {
    try {
      const parsed = new URL(String(url || ''));
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.href : '';
    } catch (_) {
      return '';
    }
  }

  // Technical details (collapsed by default)
  //
  // v3.63.519 — SCRUBBED. This block is an EXPORT SURFACE and was being
  // treated as a display surface. Two buttons on this card publish it:
  // "Report on GitHub" opens a prefilled issue on a PUBLIC repository with
  // up to 1,500 characters of it, and "Copy report" puts it on the
  // clipboard. It was built straight from ctx.message and ctx.raw — the
  // provider's own error text and response body — with no redaction.
  //
  // That is exactly the content scrubFailureRecord exists for. Providers
  // echo credentials in error messages as a matter of course; OpenAI's own
  // wording is "Incorrect API key provided: sk-…". The Scout bundle has
  // applied the scrub since v3.63.493, but this path never did, so the
  // more dangerous of the two — one click to a public issue — was the
  // unprotected one.
  if (detailsEl) {
    const details = WF_DEBUG.scrubFailureRecord({
      code:        entry.code,
      ai:          ctx.aiName || null,
      provider:    ctx.provider || null,
      status:      ctx.status || null,
      message:     ctx.message || null,
      raw:         ctx.raw || null,
      version:     (typeof APP_VERSION !== 'undefined' ? APP_VERSION : 'unknown'),
      build:       (typeof BUILD !== 'undefined' ? BUILD : 'unknown'),
      ts:          new Date().toISOString(),
      deepDiveOn:  WF_DEBUG.deepDiveOn,
      ringBufferLen: WF_DEBUG.ringBuffer.length
    }) || {};
    detailsEl.textContent = JSON.stringify(details, null, 2);
  }

  // Reset expand state
  const wrap = document.getElementById('tcDetailsWrap');
  if (wrap) wrap.classList.remove('expanded');

  modal.classList.add('active');
}

function closeTroubleshootingCard() {
  const modal = document.getElementById('troubleshootingCard');
  if (modal) modal.classList.remove('active');
  // v3.63.252 — Clear the bee-fatal marker the card set on open. The
  // _autoMode flip + _autoChainDeferred wipe in WF_DEBUG.showCard already
  // ensures the resume hook below short-circuits, but the flag is
  // informational for any other listeners that want to know whether the
  // current card requires a bee-specific fix.
  window._beeFatalCardActive = false;
  // v3.35.1 — If Auto deferred a chain because this card was up,
  // resume it now that the user has dismissed the card. The helper
  // re-checks every gate (Auto on, work screen, no in-flight round)
  // so this is safe to call unconditionally — it's a no-op when no
  // chain was deferred. Without this hook, deferred chains stayed
  // deferred forever and Auto silently lost momentum mid-session.
  if (window._autoChainDeferred && window._autoMode) {
    const def = window._autoChainDeferred;
    if (typeof consoleLog === 'function') {
      consoleLog(`🤖 Auto chain resuming after card dismiss (deferred: ${def.label || 'unknown'})`, 'info');
    }
    if (typeof _autoFireChainedRound === 'function') {
      _autoFireChainedRound((def.label || 'card-resume') + '-retry', def.kind || 'round');
    }
  }
}

function toggleTcDetails() {
  const wrap = document.getElementById('tcDetailsWrap');
  if (wrap) wrap.classList.toggle('expanded');
}

function tcCopyDetails() {
  const detailsEl = document.getElementById('tcDetails');
  const titleEl   = document.getElementById('tcTitle');
  const meaningEl = document.getElementById('tcMeaning');
  if (!detailsEl) return;
  const payload =
    'WaxFrame Troubleshooting Report\n' +
    '================================\n' +
    'Title:   ' + (titleEl?.textContent || '') + '\n' +
    'Meaning: ' + (meaningEl?.textContent || '') + '\n\n' +
    'Technical details:\n' + detailsEl.textContent;
  if (typeof copyToClipboard === 'function') {
    copyToClipboard(payload, 'Troubleshooting report');
  } else {
    navigator.clipboard?.writeText(payload).catch(() => {});
  }
}

// Apply persisted Deep Dive toggle to dev-toolbar button once DOM is ready
document.addEventListener('DOMContentLoaded', () => {
  const d = document.getElementById('wfDeepDiveToggle');
  if (d) d.classList.toggle('active', WF_DEBUG.deepDiveOn);
});
