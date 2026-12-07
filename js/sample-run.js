// ============================================================
//  WaxFrame — sample-run.js
// Build: 20261207-001
//  Controls for the read-only "See a sample run" walkthrough on
//  the welcome screen. The recorded text, redline included, lives
//  in index.html (#sampleRunModal); this file only opens it,
//  closes it and moves between its four steps.
//
//  Nothing here reads or writes sessions, the trial round
//  counter or license data, and nothing is fetched or logged.
// ============================================================

(function() {
  'use strict';

  var LAST_STEP = 4;
  var NEXT_LABELS = {
    1: 'Next: suggestions →',
    2: 'Next: revised document →',
    3: 'Next: what changed →'
  };
  var step = 1;
  var opener = null;

  function byId(id) { return document.getElementById(id); }

  function isOpen() {
    var modal = byId('sampleRunModal');
    return !!modal && modal.classList.contains('active');
  }

  function showSampleStep(n) {
    var modal = byId('sampleRunModal');
    if (!modal) return;
    step = Math.min(LAST_STEP, Math.max(1, Number(n) || 1));
    var atEnd = step === LAST_STEP;

    modal.querySelectorAll('[data-sample-panel]').forEach(function(panel) {
      panel.classList.toggle('is-hidden', Number(panel.dataset.samplePanel) !== step);
    });
    modal.querySelectorAll('.sample-step-tab').forEach(function(tab) {
      var current = Number(tab.dataset.arg) === step;
      tab.classList.toggle('active', current);
      if (current) tab.setAttribute('aria-current', 'step');
      else tab.removeAttribute('aria-current');
    });

    var next = byId('sampleRunNext');
    var trial = byId('sampleRunTrial');
    byId('sampleRunBack').disabled = step === 1;
    byId('sampleRunPrice').classList.toggle('is-hidden', !atEnd);
    next.classList.toggle('is-hidden', atEnd);
    trial.classList.toggle('is-hidden', !atEnd);
    if (!atEnd) next.textContent = NEXT_LABELS[step];
    byId('sampleRunBody').scrollTop = 0;

    // A button that has just been hidden or disabled drops keyboard focus to
    // the page. Move it to whichever forward button is now showing.
    var active = document.activeElement;
    if (!active || active === document.body || active.disabled || active.classList.contains('is-hidden')) {
      (atEnd ? trial : next).focus();
    }
  }

  function stepSampleRun(delta) {
    showSampleStep(step + Number(delta));
  }

  function openSampleRun() {
    var modal = byId('sampleRunModal');
    if (!modal) return;
    opener = document.activeElement;
    modal.classList.add('active');
    showSampleStep(1);
    byId('sampleRunNext').focus();
  }

  function closeSampleRun() {
    var modal = byId('sampleRunModal');
    if (modal) modal.classList.remove('active');
    if (opener && typeof opener.focus === 'function') opener.focus();
    opener = null;
  }

  // Same destination as "Let's get started".
  function startTrialFromSample() {
    closeSampleRun();
    if (typeof goToScreen === 'function') goToScreen('screen-bees');
  }

  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape' && isOpen()) closeSampleRun();
  });

  window.openSampleRun = openSampleRun;
  window.closeSampleRun = closeSampleRun;
  window.showSampleStep = showSampleStep;
  window.stepSampleRun = stepSampleRun;
  window.startTrialFromSample = startTrialFromSample;
})();
