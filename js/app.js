/**
 * MediLens Main Application Controller (app.js)
 * 3-Screen Flow:
 *   Screen 1 (upload):   Upload or capture prescription photo (+ cancellable scanning transition)
 *   Screen 2 (review):   Verify & edit extracted prescription details, dose quantities, and schedules
 *   Screen 3 (schedule): Clean Daily Timeline, Day-by-Day Plan, Fridge Chart, Calendar & Print
 */

import {
  DEFAULT_ROUTINE,
  MEAL_LABELS,
  getLocalIsoDate,
  getDoseUnitLabel,
  formatSlotDose,
  slotsToDashCode,
  describeSlots,
  buildDailyTimeline,
  buildFridgeChartData,
  buildMultiDayPlan,
  countScheduledIcsEvents,
  generateICS,
  generatePlainTextSchedule,
} from './scheduler.js?v=17';
import { analyzePrescriptionPhoto, createPersistedPreview, DEFAULT_DISCLAIMER } from './visionApi.js?v=18';
import { CameraCaptureModal } from './cameraCapture.js?v=17';

const STORAGE_STATE_KEY = 'rxplan_state_v4';
const STORAGE_PHOTO_KEY = 'rxplan_photo_session_v1';
const STORAGE_CONTRAST_KEY = 'rxplan_high_contrast_v1';

const SLOT_ICONS = {
  sunrise: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 18a5 5 0 0 0-10 0"/><line x1="12" y1="2" x2="12" y2="9"/><line x1="4.22" y1="10.22" x2="5.64" y2="11.64"/><line x1="1" y1="18" x2="3" y2="18"/><line x1="21" y1="18" x2="23" y2="18"/><line x1="18.36" y1="11.64" x2="19.78" y2="10.22"/><line x1="23" y1="22" x2="1" y2="22"/><polyline points="8 6 12 2 16 6"/></svg>`,
  sun: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>`,
  'sun-high': `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l1.41-1.41"/></svg>`,
  sunset: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 18a5 5 0 0 0-10 0"/><line x1="12" y1="9" x2="12" y2="2"/><line x1="4.22" y1="10.22" x2="5.64" y2="11.64"/><line x1="1" y1="18" x2="3" y2="18"/><line x1="21" y1="18" x2="23" y2="18"/><line x1="18.36" y1="11.64" x2="19.78" y2="10.22"/><line x1="23" y1="22" x2="1" y2="22"/><polyline points="16 5 12 9 8 5"/></svg>`,
  'moon-star': `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
  moon: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`,
  prn: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 20.5 19 12a4.95 4.95 0 1 0-7-7L3.5 13.5a4.95 4.95 0 1 0 7 7Z"/><path d="m8.5 8.5 7 7"/></svg>`,
};

// Application State
const state = {
  screen: 'upload', // 'upload' | 'scanning' | 'review' | 'schedule'
  previousScreenBeforeScan: 'upload',
  hasExtraction: false,
  hasManualEdits: false,
  wasPhotoBacked: false,
  imageDataUrl: null,
  lastFailedImageDataUrl: null,
  imageZoom: 1,
  highContrastPhoto: false,
  mobilePhotoOpen: true,
  metadata: { doctorName: '', patientName: '', date: '', diagnosis: '', symptoms: [] },
  medications: [],
  safetyWarnings: [],
  disclaimer: DEFAULT_DISCLAIMER,
  routine: { ...DEFAULT_ROUTINE },
  startDate: getLocalIsoDate(),
  activeDay: 1,
  activeView: 'timeline',
  takenChecks: {},
  validationErrors: {}, // { medId: "error text" }
};

let activeScanAbortController = null;
let confirmCallback = null;
let toastActionCallback = null;

// DOM References
const els = {
  screenUpload: document.getElementById('screen-upload'),
  screenScanning: document.getElementById('screen-scanning'),
  screenReview: document.getElementById('screen-review'),
  screenSchedule: document.getElementById('screen-schedule'),
  stepButtons: document.querySelectorAll('.step-btn'),
  stepConnectors: document.querySelectorAll('.stepper-connector'),
  scanSteps: document.querySelectorAll('.scan-step'),
  toast: document.getElementById('toast'),
  toastMessage: document.getElementById('toast-message'),
  toastAction: document.getElementById('toast-action'),

  btnNewRx: document.getElementById('btn-new-rx'),
  btnHighContrast: document.getElementById('btn-high-contrast'),
  highContrastLabel: document.getElementById('high-contrast-label'),
  highContrastShort: document.getElementById('high-contrast-short'),

  // Screen 1: Upload
  heroHeading: document.getElementById('hero-heading'),
  uploadErrorBanner: document.getElementById('upload-error-banner'),
  uploadErrorTitle: document.getElementById('upload-error-title'),
  uploadErrorText: document.getElementById('upload-error-text'),
  uploadErrorTips: document.getElementById('upload-error-tips'),
  btnRetryLastPhoto: document.getElementById('btn-retry-last-photo'),
  btnErrorManual: document.getElementById('btn-error-manual'),
  btnDismissUploadError: document.getElementById('btn-dismiss-upload-error'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('file-input'),
  cameraInput: document.getElementById('camera-input'),
  btnChooseFile: document.getElementById('btn-choose-file'),
  btnTakePhoto: document.getElementById('btn-take-photo'),
  btnEnterManual: document.getElementById('btn-enter-manual'),

  // Scanning transition
  scanningThumb: document.getElementById('scanning-thumb'),
  scanStageTitle: document.getElementById('scan-stage-title'),
  scanStageDetail: document.getElementById('scan-stage-detail'),
  scanProgressBar: document.getElementById('scan-progress-bar'),
  scanProgressFill: document.getElementById('scan-progress-fill'),
  btnCancelScan: document.getElementById('btn-cancel-scan'),

  // Screen 2: Review & Edit
  reviewHeading: document.getElementById('review-heading'),
  reviewSubtitle: document.getElementById('review-subtitle'),
  safetyWarningsBanner: document.getElementById('safety-warnings-banner'),
  reviewDisclaimer: document.getElementById('review-disclaimer'),
  reviewErrorBanner: document.getElementById('review-error-banner'),
  reviewErrorTitle: document.getElementById('review-error-title'),
  reviewErrorText: document.getElementById('review-error-text'),
  btnDismissReviewError: document.getElementById('btn-dismiss-review-error'),
  mobilePhotoBar: document.getElementById('mobile-photo-bar'),
  btnToggleMobilePhoto: document.getElementById('btn-toggle-mobile-photo'),
  mobilePhotoToggleLabel: document.getElementById('mobile-photo-toggle-label'),
  photoMissingNotice: document.getElementById('photo-missing-notice'),
  btnReattachPhoto: document.getElementById('btn-reattach-photo'),
  btnReviewBackBottom: document.getElementById('btn-review-back-bottom'),
  btnToScheduleBottom: document.getElementById('btn-to-schedule-bottom'),
  metaPatient: document.getElementById('meta-patient'),
  metaDoctor: document.getElementById('meta-doctor'),
  metaDate: document.getElementById('meta-date'),
  metaDiagnosis: document.getElementById('meta-diagnosis'),
  reviewGrid: document.getElementById('review-grid'),
  photoInspectorCard: document.getElementById('photo-inspector-card'),
  inspectorStage: document.getElementById('inspector-stage'),
  inspectorImage: document.getElementById('inspector-image'),
  zoomLabel: document.getElementById('zoom-label'),
  btnZoomOut: document.getElementById('btn-zoom-out'),
  btnZoomIn: document.getElementById('btn-zoom-in'),
  btnRotate: document.getElementById('btn-rotate'),
  btnContrast: document.getElementById('btn-contrast'),
  btnRescan: document.getElementById('btn-rescan'),
  medCount: document.getElementById('med-count'),
  medEditorList: document.getElementById('med-editor-list'),
  btnAddMed: document.getElementById('btn-add-med'),

  // Screen 3: Schedule
  rxSummaryTitle: document.getElementById('rx-summary-title'),
  rxMetaChips: document.getElementById('rx-meta-chips'),
  scheduleWarningsBanner: document.getElementById('schedule-warnings-banner'),
  scheduleDisclaimer: document.getElementById('schedule-disclaimer'),
  btnEditDetails: document.getElementById('btn-edit-details'),
  btnCopyText: document.getElementById('btn-copy-text'),
  btnExportIcs: document.getElementById('btn-export-ics'),
  btnPrint: document.getElementById('btn-print'),
  btnPrintFridge: document.getElementById('btn-print-fridge'),

  viewTabs: document.querySelectorAll('.view-tab'),
  viewTimeline: document.getElementById('view-timeline'),
  viewMultiday: document.getElementById('view-multiday'),
  viewFridge: document.getElementById('view-fridge'),
  btnToggleRoutine: document.getElementById('btn-toggle-routine'),
  routineDrawer: document.getElementById('routine-drawer'),
  routineInputs: document.querySelectorAll('[data-routine]'),

  takenCountLabel: document.getElementById('taken-count-label'),
  takenProgressFill: document.getElementById('taken-progress-fill'),
  btnResetChecks: document.getElementById('btn-reset-checks'),
  timelineContainer: document.getElementById('timeline-container'),
  multidayContainer: document.getElementById('multiday-container'),
  fridgeContainer: document.getElementById('fridge-container'),
  printSheet: document.getElementById('print-sheet'),

  // Confirmation Dialog
  confirmDialog: document.getElementById('confirm-dialog'),
  confirmTitle: document.getElementById('confirm-title'),
  confirmMessage: document.getElementById('confirm-message'),
  btnCloseConfirm: document.getElementById('btn-close-confirm'),
  btnConfirmCancel: document.getElementById('btn-confirm-cancel'),
  btnConfirmOk: document.getElementById('btn-confirm-ok'),
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ==========================================================================
   TOAST WITH OPTIONAL UNDO ACTION & CONFIRM DIALOG
   ========================================================================== */
let toastTimer = null;
function showToast(message, { actionLabel = '', onAction = null, duration = 4200 } = {}) {
  els.toastMessage.textContent = message;
  toastActionCallback = onAction;
  if (actionLabel && onAction) {
    els.toastAction.textContent = actionLabel;
    els.toastAction.classList.remove('hidden');
  } else {
    els.toastAction.classList.add('hidden');
  }
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add('hidden');
    toastActionCallback = null;
  }, duration);
}

function showConfirm({ title, message, confirmLabel = 'Continue', onConfirm }) {
  els.confirmTitle.textContent = title;
  els.confirmMessage.textContent = message;
  els.btnConfirmOk.textContent = confirmLabel;
  confirmCallback = onConfirm;
  els.confirmDialog.showModal();
  els.btnConfirmCancel.focus();
}

function showUploadError(title, message, { canRetry = false, tips = [] } = {}) {
  els.uploadErrorTitle.textContent = title;
  els.uploadErrorText.textContent = message;
  if (els.uploadErrorTips) {
    els.uploadErrorTips.replaceChildren();
    if (Array.isArray(tips) && tips.length > 0) {
      tips.forEach((tip) => {
        const li = document.createElement('li');
        li.textContent = tip;
        els.uploadErrorTips.appendChild(li);
      });
      els.uploadErrorTips.classList.remove('hidden');
    } else {
      els.uploadErrorTips.classList.add('hidden');
    }
  }
  els.btnRetryLastPhoto.classList.toggle('hidden', !canRetry);
  els.uploadErrorBanner.classList.remove('hidden');
}

function hideUploadError() {
  els.uploadErrorBanner.classList.add('hidden');
  if (els.uploadErrorTips) {
    els.uploadErrorTips.classList.add('hidden');
    els.uploadErrorTips.replaceChildren();
  }
}

function renderSafetyWarningsInto(el, warnings) {
  if (!el) return;
  const list = Array.isArray(warnings) ? warnings : [];
  if (list.length === 0) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  const typeLabels = {
    duplicate_ingredient: 'Duplicate Ingredient',
    potential_interaction: 'Possible Interaction',
    dosage_alert: 'Dosage Check',
    general_caution: 'Safety Note',
  };
  el.innerHTML = `
    <div class="safety-warnings-head">
      <strong>Safety Check — Confirm with your pharmacist</strong>
      <span class="safety-warnings-count">${list.length} alert${list.length === 1 ? '' : 's'}</span>
    </div>
    <ul class="safety-warnings-list">
      ${list
        .map((w) => {
          const sev = ['high', 'medium', 'low'].includes(w.severity) ? w.severity : 'medium';
          const tag = typeLabels[w.type] || 'Safety Note';
          const meds = Array.isArray(w.medications) && w.medications.length > 0
            ? `<span class="warning-meds">${escapeHtml(w.medications.join(' + '))}</span>`
            : '';
          return `
            <li class="safety-warning-item sev-${sev}">
              <div class="warning-meta">
                <span class="warning-tag">${escapeHtml(tag)}</span>
                ${meds}
              </div>
              <p class="warning-msg">${escapeHtml(w.message)}</p>
            </li>`;
        })
        .join('')}
    </ul>`;
  el.classList.remove('hidden');
}

function showReviewError(title, message) {
  els.reviewErrorTitle.textContent = title;
  els.reviewErrorText.textContent = message;
  els.reviewErrorBanner.classList.remove('hidden');
}

function hideReviewError() {
  els.reviewErrorBanner.classList.add('hidden');
}

/* ==========================================================================
   PERSISTENCE (STATE + SESSION PHOTO + HIGH CONTRAST)
   ========================================================================== */
function saveAppState() {
  try {
    const payload = {
      screen: state.screen === 'scanning' ? 'upload' : state.screen,
      hasExtraction: state.hasExtraction,
      wasPhotoBacked: state.wasPhotoBacked,
      metadata: state.metadata,
      medications: state.medications,
      safetyWarnings: state.safetyWarnings,
      disclaimer: state.disclaimer,
      routine: state.routine,
      startDate: state.startDate,
      activeDay: state.activeDay,
      takenChecks: state.takenChecks,
    };
    localStorage.setItem(STORAGE_STATE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

async function persistPhotoForSession(dataUrl) {
  try {
    const preview = await createPersistedPreview(dataUrl, 900);
    sessionStorage.setItem(STORAGE_PHOTO_KEY, preview);
  } catch {
    // Ignore sessionStorage quota errors
  }
}

function loadPersistedPhoto() {
  try {
    return sessionStorage.getItem(STORAGE_PHOTO_KEY) || null;
  } catch {
    return null;
  }
}

function loadAppState() {
  try {
    const raw = localStorage.getItem(STORAGE_STATE_KEY);
    if (!raw) return false;
    const saved = JSON.parse(raw);
    if (saved.hasExtraction && Array.isArray(saved.medications)) {
      state.hasExtraction = true;
      state.wasPhotoBacked = Boolean(saved.wasPhotoBacked);
      state.metadata = { doctorName: '', patientName: '', date: '', diagnosis: '', symptoms: [], ...(saved.metadata || {}) };
      state.safetyWarnings = Array.isArray(saved.safetyWarnings) ? saved.safetyWarnings : [];
      state.disclaimer = String(saved.disclaimer || DEFAULT_DISCLAIMER);
      state.medications = saved.medications.map((m) => ({
        ...m,
        doseAmount: Number(m.doseAmount) || Object.values(m.slots || {}).find((v) => v > 0) || (m.form === 'Syrup' || m.form === 'Suspension' ? 5 : 1),
      }));
      state.routine = { ...DEFAULT_ROUTINE, ...(saved.routine || {}) };
      state.startDate = saved.startDate || getLocalIsoDate();
      state.activeDay = 1;
      state.takenChecks = saved.takenChecks || {};
      state.screen = ['upload', 'review', 'schedule'].includes(saved.screen) ? saved.screen : 'review';
      state.imageDataUrl = loadPersistedPhoto();
      return true;
    }
  } catch {
    // Ignore malformed storage
  }
  return false;
}

function clearAppState() {
  try {
    localStorage.removeItem(STORAGE_STATE_KEY);
    sessionStorage.removeItem(STORAGE_PHOTO_KEY);
  } catch {
    // Ignore
  }
}

function applyHighContrastMode(enabled) {
  document.body.classList.toggle('high-contrast-mode', enabled);
  if (els.btnHighContrast) {
    els.btnHighContrast.setAttribute('aria-pressed', String(enabled));
  }
  if (els.highContrastLabel) {
    els.highContrastLabel.textContent = enabled ? 'High Contrast: On' : 'High Contrast: Off';
  }
  if (els.highContrastShort) {
    els.highContrastShort.textContent = enabled ? 'Contrast: On' : 'Contrast';
  }
  try {
    localStorage.setItem(STORAGE_CONTRAST_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore
  }
}

function loadHighContrastMode() {
  try {
    return localStorage.getItem(STORAGE_CONTRAST_KEY) === '1';
  } catch {
    return false;
  }
}

/* ==========================================================================
   THREE-SCREEN NAVIGATION & ACCESSIBLE FOCUS MANAGEMENT
   ========================================================================== */
function updateStepperState() {
  const stepOrder = { upload: 1, scanning: 1, review: 2, schedule: 3 };
  const currentNum = stepOrder[state.screen] || 1;
  const canOpenReview = state.hasExtraction;
  const canOpenSchedule = state.hasExtraction && state.medications.length > 0;

  els.stepButtons.forEach((btn) => {
    const stepName = btn.dataset.step;
    const stepNum = stepOrder[stepName];
    const isActive = (state.screen === 'scanning' && stepName === 'upload') || state.screen === stepName;
    const isCompleted = stepNum < currentNum && (stepName === 'upload' || (stepName === 'review' && canOpenReview));

    btn.classList.toggle('active', isActive);
    btn.classList.toggle('completed', isCompleted);

    if (isActive) {
      btn.setAttribute('aria-current', 'step');
    } else {
      btn.removeAttribute('aria-current');
    }

    if (stepName === 'upload') {
      btn.disabled = state.screen === 'scanning';
    } else if (stepName === 'review') {
      btn.disabled = !canOpenReview || state.screen === 'scanning';
    } else if (stepName === 'schedule') {
      btn.disabled = !canOpenSchedule || state.screen === 'scanning';
    }
  });

  // Animate stepper progress connectors smoothly
  els.stepConnectors.forEach((conn) => {
    const idx = Number(conn.dataset.connector);
    conn.classList.toggle('filled', currentNum > idx);
  });
}

const SWIPE_CLASSES = [
  'screen-swipe-out',
  'screen-swipe-in',
  'swipe-in-from-right',
  'swipe-out-to-left',
  'swipe-in-from-left',
  'swipe-out-to-right',
];

let activeSwipeCleanup = null;

function getScreenElement(screenName) {
  if (screenName === 'upload') return els.screenUpload;
  if (screenName === 'scanning') return els.screenScanning;
  if (screenName === 'review') return els.screenReview;
  return els.screenSchedule;
}

function replayAnimationClass(el, className) {
  if (!el) return;
  el.classList.remove('view-enter', 'view-enter-right', 'view-enter-left', 'schedule-reveal');
  void el.offsetWidth;
  if (className) el.classList.add(className);
}

function updateScanStages(pct) {
  const clamped = Math.max(8, Math.min(100, Math.round(pct)));
  els.scanProgressFill.style.transform = `scaleX(${(clamped / 100).toFixed(3)})`;
  els.scanProgressBar.setAttribute('aria-valuenow', String(clamped));

  const activeStage = clamped < 38 ? 1 : clamped < 82 ? 2 : 3;
  els.scanSteps.forEach((li) => {
    const n = Number(li.dataset.scanStep);
    li.classList.toggle('done', n < activeStage || clamped >= 98);
    li.classList.toggle('active', n === activeStage && clamped < 98);
  });
}

function navigateTo(screen, { moveFocus = true, animate = true } = {}) {
  // Finish any in-flight swipe cleanly before starting a new one
  if (activeSwipeCleanup) {
    activeSwipeCleanup();
    activeSwipeCleanup = null;
  }

  const prevScreen = state.screen;
  const orderMap = { upload: 1, scanning: 1.5, review: 2, schedule: 3 };
  const goingForward = (orderMap[screen] || 1) >= (orderMap[prevScreen] || 1);
  const outgoingEl = prevScreen !== screen ? getScreenElement(prevScreen) : null;
  const incomingEl = getScreenElement(screen);
  const shouldSwipe =
    animate &&
    outgoingEl &&
    !outgoingEl.classList.contains('hidden');

  state.screen = screen;

  document.body.classList.toggle('on-schedule-screen', screen === 'schedule');
  els.btnNewRx.classList.toggle('hidden', screen === 'upload' || screen === 'scanning');

  updateStepperState();

  if (screen === 'review') {
    renderReviewScreen();
  } else if (screen === 'schedule') {
    // When swiping into Screen 3, let cards cascade subtly right after the swipe lands
    renderScheduleScreen({ animateCascade: animate });
  }

  const allScreens = [els.screenUpload, els.screenScanning, els.screenReview, els.screenSchedule];

  if (shouldSwipe) {
    // Keep both outgoing and incoming screens visible side-by-side during the horizontal swipe
    allScreens.forEach((el) => {
      el.classList.remove(...SWIPE_CLASSES);
      if (el !== outgoingEl && el !== incomingEl) {
        el.classList.add('hidden');
      }
    });

    incomingEl.classList.remove('hidden');
    // Force layout flush so both keyframes start in exact lockstep on frame 0
    void incomingEl.offsetWidth;

    outgoingEl.classList.add('screen-swipe-out', goingForward ? 'swipe-out-to-left' : 'swipe-out-to-right');
    incomingEl.classList.add('screen-swipe-in', goingForward ? 'swipe-in-from-right' : 'swipe-in-from-left');

    let cleaned = false;
    const onAnimEnd = (e) => {
      if (e.target === incomingEl) finishSwipe();
    };
    const finishSwipe = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(fallbackTimer);
      incomingEl.removeEventListener('animationend', onAnimEnd);
      outgoingEl.classList.remove(...SWIPE_CLASSES);
      outgoingEl.classList.add('hidden');
      incomingEl.classList.remove(...SWIPE_CLASSES);
      activeSwipeCleanup = null;
    };

    const fallbackTimer = setTimeout(finishSwipe, 420);
    incomingEl.addEventListener('animationend', onAnimEnd);
    activeSwipeCleanup = finishSwipe;
  } else {
    allScreens.forEach((el) => {
      el.classList.remove(...SWIPE_CLASSES);
      el.classList.toggle('hidden', el !== incomingEl);
    });
  }

  if (screen !== 'scanning') {
    saveAppState();
  }

  window.scrollTo({ top: 0, behavior: 'smooth' });

  if (moveFocus) {
    const targetHeading =
      screen === 'upload'
        ? els.heroHeading
        : screen === 'scanning'
        ? els.scanStageTitle
        : screen === 'review'
        ? els.reviewHeading
        : els.rxSummaryTitle;
    targetHeading?.focus({ preventScroll: true });
  }
}

/* ==========================================================================
   SCREEN 1 -> CANCELLABLE VISION AI ANALYSIS -> SCREEN 2
   ========================================================================== */
async function processPrescriptionImage(dataUrl) {
  hideUploadError();
  hideReviewError();

  state.previousScreenBeforeScan = state.screen === 'scanning' ? 'upload' : state.screen;
  state.imageDataUrl = dataUrl;
  state.lastFailedImageDataUrl = dataUrl;
  state.imageZoom = 1;
  state.highContrastPhoto = false;

  els.scanningThumb.src = dataUrl;
  els.scanStageTitle.textContent = 'Reading your prescription...';
  els.scanStageDetail.textContent = 'Preparing prescription photo...';
  updateScanStages(14);

  if (activeScanAbortController) {
    activeScanAbortController.abort();
  }
  activeScanAbortController = new AbortController();

  navigateTo('scanning');

  try {
    const result = await analyzePrescriptionPhoto(dataUrl, {
      rotation: 0,
      signal: activeScanAbortController.signal,
      onProgress: ({ stage, progress }) => {
        els.scanStageDetail.textContent = stage;
        updateScanStages(progress);
      },
    });
    updateScanStages(100);

    activeScanAbortController = null;
    state.lastFailedImageDataUrl = null;
    state.hasExtraction = true;
    state.hasManualEdits = false;
    state.wasPhotoBacked = true;
    state.metadata = result.metadata;
    state.medications = result.medications;
    state.safetyWarnings = Array.isArray(result.safetyWarnings) ? result.safetyWarnings : [];
    state.disclaimer = result.disclaimer || DEFAULT_DISCLAIMER;
    state.startDate = getLocalIsoDate();
    state.activeDay = 1;
    state.takenChecks = {};
    state.validationErrors = {};

    await persistPhotoForSession(dataUrl);
    navigateTo('review');

    if (state.medications.length === 0) {
      showReviewError(
        'No medicines were detected in this photo',
        'Try rotating the photo and clicking "Re-read Photo", or add medicines manually below.'
      );
    } else {
      showToast(
        `Extracted ${state.medications.length} medicine${state.medications.length === 1 ? '' : 's'} — verify dosages below.`
      );
    }
  } catch (err) {
    activeScanAbortController = null;
    if (err.name === 'AbortError') {
      navigateTo(state.previousScreenBeforeScan === 'review' && state.hasExtraction ? 'review' : 'upload');
      showToast('Prescription scan cancelled.');
      return;
    }

    console.error(err);
    const returnScreen = state.previousScreenBeforeScan === 'review' && state.hasExtraction ? 'review' : 'upload';
    navigateTo(returnScreen);

    if (returnScreen === 'review') {
      showReviewError('Could not re-read prescription photo', err.message || 'Please try again.');
    } else {
      const errorTitle =
        err.code === 'NOT_PRESCRIPTION'
          ? 'This image does not look like a prescription'
          : err.code === 'BLURRY_IMAGE' || err.code === 'UNREADABLE_IMAGE'
          ? 'Photo is too blurry or hard to read'
          : 'Could not read prescription photo';
      showUploadError(errorTitle, err.message || 'Please try again with a clearer photo.', {
        canRetry: Boolean(state.lastFailedImageDataUrl),
        tips: Array.isArray(err.tips) ? err.tips : [],
      });
    }
  }
}

function handleFileUpload(file, { attachOnly = false } = {}) {
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    showUploadError('Unsupported file format', 'Please choose a JPG, PNG, or WebP photograph of your prescription.');
    return;
  }
  const reader = new FileReader();
  reader.onload = async () => {
    if (attachOnly && state.screen === 'review') {
      state.imageDataUrl = reader.result;
      state.wasPhotoBacked = true;
      state.imageZoom = 1;
      await persistPhotoForSession(reader.result);
      renderReviewScreen();
      showToast('Original prescription photo re-attached.');
      return;
    }
    processPrescriptionImage(reader.result);
  };
  reader.onerror = () => {
    showUploadError('Could not open image', 'The selected image could not be read. Please try choosing it again.');
  };
  reader.readAsDataURL(file);
}

/**
 * Bake 90° clockwise rotation directly into state.imageDataUrl so zoomed scrolling never clips
 */
async function rotateInspectorPhoto() {
  if (!state.imageDataUrl) return;
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = state.imageDataUrl;
  });
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalHeight;
  canvas.height = img.naturalWidth;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  ctx.restore();

  state.imageDataUrl = canvas.toDataURL('image/jpeg', 0.92);
  els.inspectorImage.src = state.imageDataUrl;
  await persistPhotoForSession(state.imageDataUrl);
}

/* ==========================================================================
   SCREEN 2: REVIEW & EDIT RENDERING & VALIDATION
   ========================================================================== */
function renderReviewScreen() {
  els.metaPatient.value = state.metadata.patientName || '';
  els.metaDoctor.value = state.metadata.doctorName || '';
  els.metaDate.value = state.metadata.date || '';
  els.metaDiagnosis.value = state.metadata.diagnosis || '';

  const hasPhoto = Boolean(state.imageDataUrl);
  if (els.reviewSubtitle) {
    els.reviewSubtitle.textContent = hasPhoto
      ? 'Compare side-by-side with your original prescription photo and adjust anything that looks off.'
      : 'Add or edit each medicine below with its dose quantity, meal timing, and duration.';
  }
  if (hasPhoto) {
    els.photoInspectorCard.classList.remove('hidden');
    els.photoMissingNotice.classList.add('hidden');
    els.mobilePhotoBar.classList.remove('hidden');
    els.reviewGrid.classList.remove('single-col');
    els.inspectorImage.src = state.imageDataUrl;
    applyInspectorDisplay();
    syncMobilePhotoToggle();
  } else {
    els.photoInspectorCard.classList.add('hidden');
    els.mobilePhotoBar.classList.add('hidden');
    els.reviewGrid.classList.add('single-col');
    els.photoMissingNotice.classList.toggle('hidden', !state.wasPhotoBacked);
  }

  renderSafetyWarningsInto(els.safetyWarningsBanner, state.safetyWarnings);
  if (els.reviewDisclaimer) {
    els.reviewDisclaimer.textContent = state.disclaimer || DEFAULT_DISCLAIMER;
  }

  renderMedEditors();
}

function applyInspectorDisplay() {
  // Real layout width scaling so every corner of zoomed image is 100% scrollable
  els.inspectorStage.style.width = `${Math.round(state.imageZoom * 100)}%`;
  els.inspectorImage.classList.toggle('high-contrast', state.highContrastPhoto);
  els.zoomLabel.textContent = `${Math.round(state.imageZoom * 100)}%`;
  els.btnContrast.setAttribute('aria-pressed', String(state.highContrastPhoto));
}

function syncMobilePhotoToggle() {
  els.photoInspectorCard.classList.toggle('mobile-collapsed', !state.mobilePhotoOpen);
  els.btnToggleMobilePhoto.setAttribute('aria-expanded', String(state.mobilePhotoOpen));
  els.mobilePhotoToggleLabel.textContent = state.mobilePhotoOpen
    ? 'Hide Prescription Photo'
    : 'Show Prescription Photo';
}

function syncMedDoseFromAmount(med) {
  const amt = Math.max(0.25, Number(med.doseAmount) || 1);
  med.doseAmount = amt;
  const slotKeys = ['morning', 'afternoon', 'evening', 'night', 'bedtime'];
  for (const k of slotKeys) {
    if (Number(med.slots?.[k]) > 0) {
      med.slots[k] = amt;
    }
  }
  med.doseText = formatSlotDose(amt, med);
}

function renderMedEditors() {
  els.medCount.textContent = String(state.medications.length);

  if (state.medications.length === 0) {
    els.medEditorList.innerHTML = `
      <div class="empty-state">
        <p>No medicines yet. Click <strong>+ Add Medicine</strong> above to enter one manually.</p>
      </div>`;
    return;
  }

  const formOptions = ['Tablet', 'Capsule', 'Syrup', 'Suspension', 'Drops', 'Inhaler', 'Injection', 'Cream', 'Ointment', 'Sachet', 'Spray'];

  els.medEditorList.innerHTML = state.medications
    .map((med, idx) => {
      const score = Number.isFinite(Number(med.confidence_score ?? med.confidenceScore))
        ? Math.round(Number(med.confidence_score ?? med.confidenceScore))
        : null;
      const needsReview = Boolean(med.needs_human_review) || med.confidence === 'low' || Boolean(med.durationInferred);
      const fieldUnc = med.fieldUncertainty || {};
      const verifyStatus = med.verification?.status || '';
      const reasoning = String(med.reasoning || med.verification?.matchReason || '').trim();
      const candidates = Array.isArray(med.candidates) ? med.candidates.filter((c) => c?.name) : [];
      const showCandidates =
        candidates.length > 1 && (needsReview || fieldUnc.name || verifyStatus !== 'verified');
      const inlineErr = state.validationErrors[med.id] || '';
      const slots = med.slots || {};
      const doseAmount = Number(med.doseAmount) || Object.values(slots).find((v) => v > 0) || (med.form === 'Syrup' || med.form === 'Suspension' ? 5 : 1);
      const unitLabel = getDoseUnitLabel(med.form, doseAmount);
      const hasNotes = Boolean((med.notes || '').trim());

      const badges = [];
      if (score !== null) {
        const band = score >= 80 ? 'high' : score >= 60 ? 'medium' : 'low';
        badges.push(`<span class="confidence-pill conf-${band}" title="Reading confidence score">${score}% conf</span>`);
      }
      if (verifyStatus === 'verified') {
        const src = String(med.verification_source || med.verification?.source || '').toUpperCase();
        const srcLabel = src.includes('OPENFDA') && src.includes('RXNORM')
          ? 'RxNorm + FDA Verified'
          : src.includes('RXNORM')
          ? 'RxNorm Verified'
          : src.includes('OPENFDA')
          ? 'OpenFDA Verified'
          : 'DB Verified';
        badges.push(`<span class="verify-pill verified">${escapeHtml(srcLabel)}</span>`);
      } else if (verifyStatus === 'unverified') {
        badges.push('<span class="verify-pill unverified">Unverified — check original</span>');
      } else if (verifyStatus === 'unavailable') {
        badges.push('<span class="verify-pill unverified">Drug DB offline</span>');
      }
      if (med.needs_human_review) {
        badges.push('<span class="review-badge">Caregiver review needed</span>');
      } else if (med.confidence === 'low') {
        badges.push('<span class="review-badge">Handwriting uncertain — check photo</span>');
      }
      if (med.durationInferred) badges.push('<span class="review-badge">Duration not written — defaulted to 7d</span>');

      const reviewReasonText = Array.isArray(med.reviewReasons) && med.reviewReasons.length > 0 && needsReview
        ? `<p class="review-reasons-note">${escapeHtml(med.reviewReasons.join(' '))}</p>`
        : '';
      const reasoningHtml = reasoning
        ? `<p class="reasoning-note"><strong>Why this matched:</strong> ${escapeHtml(reasoning)}</p>`
        : '';
      const candidatesHtml = showCandidates
        ? `<div class="candidate-chips-wrap">
             <span class="candidate-chips-label">Other possible matches:</span>
             <div class="candidate-chips">
               ${candidates
                 .map((c) => {
                   const isSelected = String(c.name || '').toLowerCase() === String(med.name || '').toLowerCase();
                   const tag = c.verified ? ' ✓' : '';
                   return `<button type="button" class="candidate-chip ${isSelected ? 'active' : ''} ${c.verified ? 'db-ok' : ''}" data-pick-candidate="${escapeHtml(c.name)}" title="${escapeHtml(c.indicationSnippet || (c.verified ? 'Verified in drug database' : 'Not verified in RxNorm/OpenFDA'))}">${escapeHtml(c.name)}${tag}</button>`;
                 })
                 .join('')}
             </div>
           </div>`
        : '';

      return `
      <div class="med-edit-item ${needsReview ? 'needs-review' : ''} ${inlineErr ? 'has-error' : ''}" data-med-id="${escapeHtml(med.id)}">
        <div class="med-edit-top">
          <h3 class="med-card-heading">
            <span>Medicine #${idx + 1}</span>
            ${badges.join('')}
          </h3>
          <div class="med-top-actions">
            ${
              needsReview
                ? `<button type="button" class="btn-verify-med" data-action="verify">Mark verified ✓</button>`
                : ''
            }
            <button type="button" class="med-delete-btn" data-action="delete" aria-label="Remove ${escapeHtml(med.name || `Medicine #${idx + 1}`)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
              Remove
            </button>
          </div>
        </div>

        ${inlineErr ? `<p class="med-inline-error" role="alert">${escapeHtml(inlineErr)}</p>` : ''}
        ${reviewReasonText}
        ${reasoningHtml}
        ${candidatesHtml}

        <div class="med-field-grid">
          <label class="mini-label ${fieldUnc.name ? 'field-uncertain' : ''}">
            Medicine Name${fieldUnc.name ? ' (check)' : ''}
            <input type="text" class="text-input" data-field="name" value="${escapeHtml(med.name)}" placeholder="e.g. Amoxicillin" />
          </label>
          <label class="mini-label ${fieldUnc.strength ? 'field-uncertain' : ''}">
            Strength${fieldUnc.strength ? ' (check)' : ''}
            <input type="text" class="text-input" data-field="strength" value="${escapeHtml(med.strength)}" placeholder="500 mg" />
          </label>
        </div>

        <div class="med-field-grid-3">
          <label class="mini-label ${fieldUnc.dose ? 'field-uncertain' : ''}">
            Dose each time${fieldUnc.dose ? ' (check)' : ''}
            <div class="dose-input-group">
              <input type="number" min="0.25" max="100" step="0.25" class="text-input" data-field="doseAmount" value="${escapeHtml(doseAmount)}" />
              <span class="dose-unit-suffix" data-unit-label>${escapeHtml(unitLabel)}</span>
            </div>
          </label>
          <label class="mini-label ${fieldUnc.timing ? 'field-uncertain' : ''}">
            Meal Timing${fieldUnc.timing ? ' (check)' : ''}
            <select class="text-input" data-field="mealRelation">
              <option value="empty_stomach" ${med.mealRelation === 'empty_stomach' ? 'selected' : ''}>Empty stomach</option>
              <option value="before_food" ${med.mealRelation === 'before_food' ? 'selected' : ''}>Before food</option>
              <option value="with_food" ${med.mealRelation === 'with_food' ? 'selected' : ''}>With food</option>
              <option value="after_food" ${med.mealRelation === 'after_food' ? 'selected' : ''}>After food</option>
              <option value="any" ${med.mealRelation === 'any' ? 'selected' : ''}>Any time</option>
            </select>
          </label>
          <label class="mini-label ${fieldUnc.duration ? 'field-uncertain' : ''}">
            Days${fieldUnc.duration ? ' (check)' : ''}
            <input type="number" min="1" max="365" class="text-input" data-field="durationDays" value="${escapeHtml(med.durationDays)}" />
          </label>
        </div>

        <div class="mini-label" style="margin-bottom:5px;">When to take</div>
        <div class="slot-pills-row" role="group" aria-label="Schedule times for ${escapeHtml(med.name || `Medicine #${idx + 1}`)}">
          ${[
            ['morning', 'Morning'],
            ['afternoon', 'Afternoon'],
            ['evening', 'Evening'],
            ['night', 'Night (Dinner)'],
            ['bedtime', 'Bedtime (Sleep)'],
          ]
            .map(
              ([key, label]) => `
            <button type="button" class="slot-toggle ${Number(slots[key]) > 0 ? 'active' : ''}" data-toggle-slot="${key}" aria-pressed="${Number(slots[key]) > 0}">
              ${label}
            </button>`
            )
            .join('')}
          <button type="button" class="slot-toggle prn ${med.isPRN ? 'active' : ''}" data-toggle-prn="true" aria-pressed="${Boolean(med.isPRN)}">
            As Needed
          </button>
        </div>

        <details class="med-extra-details" ${hasNotes ? 'open' : ''}>
          <summary class="med-extra-summary">Form &amp; Notes (${escapeHtml(med.form)}${hasNotes ? ' • has note' : ''})</summary>
          <div class="med-extra-grid">
            <label class="mini-label">
              Form
              <select class="text-input" data-field="form">
                ${formOptions
                  .map((f) => `<option value="${f}" ${med.form === f ? 'selected' : ''}>${f}</option>`)
                  .join('')}
              </select>
            </label>
            <label class="mini-label">
              Instructions / Notes
              <input type="text" class="text-input" data-field="notes" value="${escapeHtml(med.notes)}" placeholder="e.g. Complete full course, take with water" />
            </label>
          </div>
        </details>
      </div>`;
    })
    .join('');
}

function validateMedicationsBeforeSchedule() {
  const errors = {};
  let firstInvalidMedId = null;
  let firstInvalidField = null;

  for (const med of state.medications) {
    const cleanName = String(med.name || '').trim();
    const hasAnySlot = ['morning', 'afternoon', 'evening', 'night', 'bedtime'].some(
      (k) => Number(med.slots?.[k]) > 0
    );
    const days = Number(med.durationDays);

    if (!cleanName) {
      errors[med.id] = 'Enter a medicine name before continuing.';
      if (!firstInvalidMedId) {
        firstInvalidMedId = med.id;
        firstInvalidField = 'name';
      }
    } else if (!hasAnySlot && !med.isPRN) {
      errors[med.id] = 'Select at least one time of day (Morning, Night, Bedtime, etc.) or "As Needed".';
      if (!firstInvalidMedId) {
        firstInvalidMedId = med.id;
        firstInvalidField = 'slot';
      }
    } else if (!Number.isFinite(days) || days < 1 || days > 365) {
      errors[med.id] = 'Duration must be between 1 and 365 days.';
      if (!firstInvalidMedId) {
        firstInvalidMedId = med.id;
        firstInvalidField = 'durationDays';
      }
    }
  }

  state.validationErrors = errors;
  const invalidCount = Object.keys(errors).length;

  if (invalidCount > 0) {
    renderMedEditors();
    showReviewError(
      `Please fix ${invalidCount} medicine${invalidCount === 1 ? '' : 's'} before continuing`,
      'Every medicine needs a name, valid duration (1–365 days), and at least one scheduled time or "As Needed".'
    );
    const card = els.medEditorList.querySelector(`[data-med-id="${CSS.escape(firstInvalidMedId)}"]`);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const targetEl =
        firstInvalidField === 'slot'
          ? card.querySelector('.slot-toggle')
          : card.querySelector(`[data-field="${firstInvalidField}"]`);
      targetEl?.focus();
    }
    return false;
  }

  hideReviewError();
  return true;
}

/* ==========================================================================
   SCREEN 3: MEDICATION SCHEDULE RENDERING
   ========================================================================== */
function renderScheduleScreen({ animateCascade = false } = {}) {
  syncRoutineInputs();
  renderSummaryBar();
  renderSafetyWarningsInto(els.scheduleWarningsBanner, state.safetyWarnings);
  if (els.scheduleDisclaimer) {
    els.scheduleDisclaimer.textContent = state.disclaimer || DEFAULT_DISCLAIMER;
  }
  renderTimeline({ animateCascade });
  renderMultiDayPlan();
  renderFridgeChart();
  renderPrintSheet();
}

function syncRoutineInputs() {
  els.routineInputs.forEach((input) => {
    const key = input.dataset.routine;
    if (state.routine[key]) input.value = state.routine[key];
  });
}

function renderSummaryBar() {
  const { doctorName, patientName, date, diagnosis } = state.metadata;
  els.rxSummaryTitle.textContent = patientName
    ? `${patientName}'s Medication Schedule`
    : 'Your Medication Schedule';

  const chips = [];
  if (doctorName) chips.push(`Prescribed by ${doctorName}`);
  if (date) chips.push(`Date: ${date}`);
  if (diagnosis) chips.push(`For: ${diagnosis}`);
  chips.push(`${state.medications.length} medicine${state.medications.length === 1 ? '' : 's'}`);

  const timeline = buildDailyTimeline(state.medications, state.routine, 1);
  chips.push(`${timeline.totalScheduledDoses} scheduled dose${timeline.totalScheduledDoses === 1 ? '' : 's'}/day`);

  els.rxMetaChips.innerHTML = chips
    .map((c) => `<span class="meta-pill">${escapeHtml(c)}</span>`)
    .join('');

  // Visually cue calendar export when there are 0 fixed-time doses
  const icsEvents = countScheduledIcsEvents(state.medications);
  els.btnExportIcs.title =
    icsEvents > 0
      ? 'Download daily calendar reminders (.ics)'
      : 'Calendar reminders require at least one scheduled daily dose';
}

function updateTimelineProgressInPlace() {
  const timeline = buildDailyTimeline(state.medications, state.routine, 1);
  const dayPrefix = 'd1__';
  let takenCount = 0;
  for (const b of timeline.buckets) {
    for (const item of b.items) {
      if (state.takenChecks[dayPrefix + item.checkId]) takenCount++;
    }
  }
  const total = timeline.totalScheduledDoses;
  els.takenCountLabel.textContent = `${takenCount} of ${total} scheduled dose${total === 1 ? '' : 's'} taken`;
  els.takenProgressFill.style.width = total > 0 ? `${Math.round((takenCount / total) * 100)}%` : '0%';
  els.btnResetChecks.classList.toggle('hidden', takenCount === 0);
}

function renderTimeline({ animateCascade = false } = {}) {
  const timeline = buildDailyTimeline(state.medications, state.routine, 1);
  const dayPrefix = 'd1__';

  updateTimelineProgressInPlace();

  if (timeline.buckets.length === 0 && timeline.prnItems.length === 0) {
    els.timelineContainer.innerHTML = `
      <div class="card empty-state">
        <p>No medicines scheduled. Click <strong>← Edit Medicines</strong> to add one.</p>
      </div>`;
    return;
  }

  let html = timeline.buckets
    .map((bucket, idx) => {
      const staggerMs = Math.min(90 + idx * 65, 350);
      const revealCls = animateCascade ? 'bucket-reveal' : '';
      const staggerStyle = animateCascade ? `style="--stagger:${staggerMs}ms"` : '';
      const itemsHtml = bucket.items
        .map((item) => {
          const checkKey = dayPrefix + item.checkId;
          const isTaken = Boolean(state.takenChecks[checkKey]);
          const mealCls = item.med.mealRelation || 'any';
          const courseText = item.med.durationDays === 1 ? '1-day course' : `${item.med.durationDays}-day course`;
          return `
          <div class="dose-row ${isTaken ? 'is-taken' : ''}" data-row-key="${escapeHtml(checkKey)}">
            <input type="checkbox" class="dose-checkbox" id="chk_${escapeHtml(checkKey)}" data-check-key="${escapeHtml(checkKey)}" ${isTaken ? 'checked' : ''} />
            <label class="dose-body" for="chk_${escapeHtml(checkKey)}">
              <div class="dose-top-line">
                <div>
                  <span class="dose-med-name">${escapeHtml(item.med.name)}</span>
                  ${item.med.strength ? `<span class="dose-strength">${escapeHtml(item.med.strength)}</span>` : ''}
                </div>
                <span class="dose-pill">${escapeHtml(item.doseLabel)}</span>
              </div>
              <div class="dose-meta-line">
                <span class="meal-tag ${escapeHtml(mealCls)}">${escapeHtml(item.mealLabel)}</span>
                <span class="duration-tag">${escapeHtml(courseText)}</span>
              </div>
              ${item.med.notes ? `<p class="dose-note">${escapeHtml(item.med.notes)}</p>` : ''}
            </label>
          </div>`;
        })
        .join('');

      return `
      <article class="time-bucket theme-${escapeHtml(bucket.theme)} ${revealCls}" ${staggerStyle}>
        <div class="bucket-header">
          <div class="bucket-title-group">
            <div class="bucket-icon" aria-hidden="true">${SLOT_ICONS[bucket.icon] || SLOT_ICONS.sun}</div>
            <div>
              <h3 class="bucket-name">${escapeHtml(bucket.label)}</h3>
              <p class="bucket-sub">${escapeHtml(bucket.sublabel)}</p>
            </div>
          </div>
          <span class="bucket-clock">${escapeHtml(bucket.time12h)}</span>
        </div>
        <div class="bucket-items">${itemsHtml}</div>
      </article>`;
    })
    .join('');

  if (timeline.prnItems.length > 0) {
    const prnStagger = Math.min(90 + timeline.buckets.length * 65, 390);
    const prnRevealCls = animateCascade ? 'bucket-reveal' : '';
    const prnStyle = animateCascade ? `style="--stagger:${prnStagger}ms"` : '';
    const prnRows = timeline.prnItems
      .map(
        (item) => `
      <div class="dose-row">
        <span class="dose-checkbox-spacer" aria-hidden="true"></span>
        <div class="dose-body dose-body-static">
          <div class="dose-top-line">
            <div>
              <span class="dose-med-name">${escapeHtml(item.med.name)}</span>
              ${item.med.strength ? `<span class="dose-strength">${escapeHtml(item.med.strength)}</span>` : ''}
            </div>
            <span class="dose-pill">${escapeHtml(item.doseLabel)}</span>
          </div>
          <div class="dose-meta-line">
            <span class="meal-tag ${escapeHtml(item.med.mealRelation || 'any')}">${escapeHtml(MEAL_LABELS[item.med.mealRelation] || 'Any time')}</span>
            <span class="duration-tag">Take only when symptoms occur</span>
          </div>
          ${item.med.notes ? `<p class="dose-note">${escapeHtml(item.med.notes)}</p>` : ''}
        </div>
      </div>`
      )
      .join('');

    html += `
    <article class="time-bucket theme-slate ${prnRevealCls}" ${prnStyle}>
      <div class="bucket-header">
        <div class="bucket-title-group">
          <div class="bucket-icon" aria-hidden="true">${SLOT_ICONS.prn}</div>
          <div>
            <h3 class="bucket-name">As Needed</h3>
            <p class="bucket-sub">Take only if symptoms occur — not part of routine daily schedule</p>
          </div>
        </div>
        <span class="bucket-clock">When needed</span>
      </div>
      <div class="bucket-items">${prnRows}</div>
    </article>`;
  }

  els.timelineContainer.innerHTML = html;
}

function renderMultiDayPlan() {
  const plan = buildMultiDayPlan(state.medications, state.startDate);
  if (!plan.rows || plan.rows.length === 0) {
    els.multidayContainer.innerHTML = `<div class="empty-state"><p>Add medicines to view your multi-day plan.</p></div>`;
    return;
  }

  const headerCells = plan.days
    .map(
      (d) =>
        `<th class="center"><div>Day ${d.dayNumber}</div><div style="font-weight:500;text-transform:none;">${escapeHtml(d.shortDate)}</div></th>`
    )
    .join('');

  const bodyRows = plan.rows
    .map((row) => {
      const cells = row.cells
        .map((c) => {
          if (!c.active) return `<td class="center"><span class="day-cell-off">—</span></td>`;
          const cls = row.isPrnOnly ? 'prn' : c.isLastDay ? 'last-day' : '';
          const title = c.isLastDay ? 'Final day of course' : `${c.doseCount} on Day ${c.dayNumber}`;
          return `<td class="center"><span class="day-cell-active ${cls}" title="${escapeHtml(title)}">${escapeHtml(c.doseCount)}</span></td>`;
        })
        .join('');

      return `
      <tr>
        <td>
          <strong>${escapeHtml(row.med.name)}</strong>
          ${row.med.strength ? `<span class="muted" style="font-size:0.8rem;"> ${escapeHtml(row.med.strength)}</span>` : ''}
          <div class="muted" style="font-size:0.76rem;">${row.duration} days • ${escapeHtml(MEAL_LABELS[row.med.mealRelation] || 'Any time')}</div>
        </td>
        ${cells}
      </tr>`;
    })
    .join('');

  els.multidayContainer.innerHTML = `
    <table class="schedule-table multiday-table">
      <thead>
        <tr>
          <th>Medicine</th>
          ${headerCells}
        </tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>
    ${plan.truncated ? `<p class="table-footnote">Showing the first 14 days (longest course is ${plan.maxDays} days).</p>` : ''}
  `;
}

function buildFridgeTableHtml() {
  if (state.medications.length === 0) {
    return `<div class="empty-state"><p>No medicines to display.</p></div>`;
  }

  const { columns, rows } = buildFridgeChartData(state.medications, state.routine);

  const headerCols = columns
    .map(
      (c) => `<th class="center">${escapeHtml(c.label)}<br><small style="font-weight:500;text-transform:none;">${escapeHtml(c.sub)}</small></th>`
    )
    .join('');

  const bodyRows = rows
    .map(({ med, cols }) => {
      const cells = columns
        .map((c) => {
          const entry = cols[c.key];
          if (!entry) return `<td class="center"><span class="fridge-empty">—</span></td>`;
          return `
            <td class="center">
              <div class="fridge-cell-stack">
                <span class="fridge-dose-badge">${escapeHtml(entry.doseLabel)}</span>
                <span class="fridge-time-sub">${escapeHtml(entry.time12h)}</span>
              </div>
            </td>`;
        })
        .join('');

      const mealText = MEAL_LABELS[med.mealRelation] || 'Any time';
      const prnNote = med.isPRN ? '<strong>As Needed</strong>' : '';
      const combinedNotes = [prnNote, mealText, `${med.durationDays} days`, med.notes ? escapeHtml(med.notes) : '']
        .filter(Boolean)
        .join(' • ');

      return `
      <tr>
        <td>
          <strong>${escapeHtml(med.name)}</strong>
          ${med.strength ? `<div class="muted" style="font-size:0.8rem;">${escapeHtml(med.strength)} (${escapeHtml(med.form)})</div>` : ''}
        </td>
        ${cells}
        <td style="font-size:0.82rem;color:var(--text-secondary);">${combinedNotes}</td>
      </tr>`;
    })
    .join('');

  return `
    <table class="schedule-table">
      <thead>
        <tr>
          <th>Medicine</th>
          ${headerCols}
          <th>Food, Duration &amp; Notes</th>
        </tr>
      </thead>
      <tbody>${bodyRows}</tbody>
    </table>
  `;
}

function renderFridgeChart() {
  els.fridgeContainer.innerHTML = buildFridgeTableHtml();
}

function renderPrintSheet() {
  const { patientName, doctorName, date, diagnosis } = state.metadata;
  const timeline = buildDailyTimeline(state.medications, state.routine, 1);

  const metaParts = [];
  if (patientName) metaParts.push(`<strong>Patient:</strong> ${escapeHtml(patientName)}`);
  if (doctorName) metaParts.push(`<strong>Doctor:</strong> ${escapeHtml(doctorName)}`);
  if (date) metaParts.push(`<strong>Prescription Date:</strong> ${escapeHtml(date)}`);
  if (diagnosis) metaParts.push(`<strong>Reason:</strong> ${escapeHtml(diagnosis)}`);

  const timedList = timeline.buckets
    .map(
      (b) => `
      <div style="margin-bottom:8px;">
        <strong>${escapeHtml(b.time12h)} — ${escapeHtml(b.label)} (${escapeHtml(b.sublabel)}):</strong>
        ${b.items
          .map(
            (i) =>
              `${escapeHtml(i.med.name)} ${escapeHtml(i.med.strength)} (${escapeHtml(i.doseLabel)}, ${escapeHtml(i.mealLabel)}, ${i.med.durationDays}d)`
          )
          .join('; ')}
      </div>`
    )
    .join('');

  els.printSheet.innerHTML = `
    <div class="print-header">
      <h1>Daily Medication Schedule</h1>
      <div class="print-meta">${metaParts.join(' &nbsp;|&nbsp; ')}</div>
    </div>
    <h2 class="print-section-title">At-a-Glance Medication Chart</h2>
    ${buildFridgeTableHtml()}
    <div class="print-timeline-section">
      <h2 class="print-section-title">Daily Time-by-Time Guide</h2>
      <div style="font-size:0.88rem;line-height:1.55;">${timedList || '<p>No routine daily doses scheduled.</p>'}</div>
      ${
        timeline.prnItems.length > 0
          ? `<h2 class="print-section-title">As Needed (Only When Symptoms Occur)</h2>
             <ul style="font-size:0.88rem;margin:4px 0 0 18px;">
               ${timeline.prnItems
                 .map(
                   (i) =>
                     `<li><strong>${escapeHtml(i.med.name)} ${escapeHtml(i.med.strength)}</strong> — ${escapeHtml(i.doseLabel)} (${escapeHtml(MEAL_LABELS[i.med.mealRelation] || 'Any time')})${i.med.notes ? ': ' + escapeHtml(i.med.notes) : ''}</li>`
                 )
                 .join('')}
             </ul>`
          : ''
      }
    </div>
    <div class="print-safety-footer">
      <strong>Safety Reminder:</strong> Always verify medicine names, strengths, and dose times against your doctor's original prescription or pharmacist before taking medication.
    </div>
  `;
}

/* ==========================================================================
   NAVIGATION HELPERS & EVENT WIRING
   ========================================================================== */
function goToSchedule() {
  if (state.medications.length === 0) {
    showReviewError('Add at least one medicine', 'Click "+ Add Medicine" to add a medicine before viewing your schedule.');
    return;
  }
  if (!validateMedicationsBeforeSchedule()) return;
  navigateTo('schedule');
}

function startManualEntry() {
  hideUploadError();
  state.hasExtraction = true;
  state.hasManualEdits = true;
  state.wasPhotoBacked = false;
  state.imageDataUrl = null;
  state.metadata = { doctorName: '', patientName: '', date: '', diagnosis: '' };
  state.medications = [
    {
      id: `med_manual_${Date.now()}`,
      name: '',
      strength: '',
      form: 'Tablet',
      doseAmount: 1,
      doseText: '1 tablet',
      slots: { morning: 1, afternoon: 0, evening: 0, night: 0, bedtime: 0 },
      isPRN: false,
      frequencyCode: '1-0-0',
      frequencyLabel: 'Morning',
      mealRelation: 'after_food',
      durationDays: 5,
      durationInferred: false,
      notes: '',
      confidence: 'high',
    },
  ];
  state.startDate = getLocalIsoDate();
  state.takenChecks = {};
  state.validationErrors = {};
  navigateTo('review', { moveFocus: false });
  const firstInput = els.medEditorList.querySelector('[data-field="name"]');
  firstInput?.focus();
}

function resetToUpload() {
  state.hasExtraction = false;
  state.hasManualEdits = false;
  state.wasPhotoBacked = false;
  state.imageDataUrl = null;
  state.lastFailedImageDataUrl = null;
  state.medications = [];
  state.safetyWarnings = [];
  state.disclaimer = DEFAULT_DISCLAIMER;
  state.metadata = { doctorName: '', patientName: '', date: '', diagnosis: '', symptoms: [] };
  state.takenChecks = {};
  state.validationErrors = {};
  hideUploadError();
  hideReviewError();
  clearAppState();
  navigateTo('upload');
}

function setActiveScheduleView(viewName) {
  const order = { timeline: 0, multiday: 1, fridge: 2 };
  const prevIdx = order[state.activeView] ?? 0;
  const nextIdx = order[viewName] ?? 0;
  const goingRight = nextIdx >= prevIdx;

  state.activeView = viewName;
  els.viewTabs.forEach((t) => {
    const active = t.dataset.view === state.activeView;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
    t.setAttribute('tabindex', active ? '0' : '-1');
  });
  els.viewTimeline.classList.toggle('hidden', state.activeView !== 'timeline');
  els.viewMultiday.classList.toggle('hidden', state.activeView !== 'multiday');
  els.viewFridge.classList.toggle('hidden', state.activeView !== 'fridge');

  const activePanel =
    state.activeView === 'timeline'
      ? els.viewTimeline
      : state.activeView === 'multiday'
      ? els.viewMultiday
      : els.viewFridge;
  replayAnimationClass(activePanel, goingRight ? 'view-enter-right' : 'view-enter-left');
}

function initButtonClickRipples() {
  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const target = e.target.closest('.btn, .step-btn, .slot-toggle, .view-tab, .icon-btn');
    if (!target || target.disabled) return;

    const rect = target.getBoundingClientRect();
    const diameter = Math.max(rect.width, rect.height) * 2.1;
    const ripple = document.createElement('span');
    ripple.className = 'btn-ripple';
    ripple.style.width = `${diameter}px`;
    ripple.style.height = `${diameter}px`;
    ripple.style.left = `${e.clientX - rect.left}px`;
    ripple.style.top = `${e.clientY - rect.top}px`;

    target.appendChild(ripple);
    const cleanup = () => ripple.remove();
    ripple.addEventListener('animationend', cleanup, { once: true });
    setTimeout(cleanup, 500);
  });
}

function bindEvents() {
  // Toast Undo / Action button
  els.toastAction.addEventListener('click', () => {
    const cb = toastActionCallback;
    toastActionCallback = null;
    els.toast.classList.add('hidden');
    clearTimeout(toastTimer);
    cb?.();
  });

  // Confirmation Dialog
  const closeConfirm = () => {
    confirmCallback = null;
    if (els.confirmDialog.open) els.confirmDialog.close();
  };
  els.btnCloseConfirm.addEventListener('click', closeConfirm);
  els.btnConfirmCancel.addEventListener('click', closeConfirm);
  els.confirmDialog.addEventListener('cancel', () => {
    confirmCallback = null;
  });
  els.btnConfirmOk.addEventListener('click', () => {
    const cb = confirmCallback;
    closeConfirm();
    cb?.();
  });

  // Stepper navigation
  els.stepButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.step;
      if (target === state.screen) return;
      if (target === 'upload') {
        navigateTo('upload');
      } else if (target === 'review' && state.hasExtraction) {
        navigateTo('review');
      } else if (target === 'schedule') {
        goToSchedule();
      }
    });
  });

  // Header High Contrast Toggle
  els.btnHighContrast?.addEventListener('click', () => {
    const next = !document.body.classList.contains('high-contrast-mode');
    applyHighContrastMode(next);
  });

  // Header New Prescription (with confirmation if data exists)
  els.btnNewRx.addEventListener('click', () => {
    if (state.medications.length > 0 || state.hasExtraction) {
      showConfirm({
        title: 'Start a new prescription?',
        message: 'This will clear the current prescription and any edits you have made.',
        confirmLabel: 'Clear & Start New',
        onConfirm: resetToUpload,
      });
    } else {
      resetToUpload();
    }
  });

  // Screen 1 Upload & Recovery Controls
  els.btnChooseFile.addEventListener('click', () => els.fileInput.click());
  els.btnTakePhoto.addEventListener('click', () => cameraModal.open());
  els.btnEnterManual.addEventListener('click', startManualEntry);
  els.btnErrorManual.addEventListener('click', startManualEntry);
  els.btnDismissUploadError.addEventListener('click', hideUploadError);
  els.btnRetryLastPhoto.addEventListener('click', () => {
    if (state.lastFailedImageDataUrl) {
      processPrescriptionImage(state.lastFailedImageDataUrl);
    }
  });

  let pendingAttachOnly = false;
  els.btnReattachPhoto.addEventListener('click', () => {
    pendingAttachOnly = true;
    els.fileInput.click();
  });

  els.fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    const attach = pendingAttachOnly;
    pendingAttachOnly = false;
    e.target.value = '';
    handleFileUpload(file, { attachOnly: attach });
  });
  els.cameraInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    handleFileUpload(file);
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    els.dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      els.dropzone.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((evt) => {
    els.dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      els.dropzone.classList.remove('drag-over');
    });
  });
  els.dropzone.addEventListener('drop', (e) => {
    handleFileUpload(e.dataTransfer?.files?.[0]);
  });

  // Clipboard paste strictly scoped to Screen 1 (never hijacks inputs on Screen 2/3)
  document.addEventListener('paste', (e) => {
    if (state.screen !== 'upload') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        handleFileUpload(item.getAsFile());
        break;
      }
    }
  });

  // Cancel active Vision AI scan
  els.btnCancelScan.addEventListener('click', () => {
    if (activeScanAbortController) {
      activeScanAbortController.abort();
    }
  });

  // Screen 2 Navigation & Mobile Photo Toggle
  els.btnDismissReviewError.addEventListener('click', hideReviewError);
  els.btnReviewBackBottom.addEventListener('click', () => navigateTo('upload'));
  els.btnToScheduleBottom.addEventListener('click', goToSchedule);
  els.btnToggleMobilePhoto.addEventListener('click', () => {
    state.mobilePhotoOpen = !state.mobilePhotoOpen;
    syncMobilePhotoToggle();
  });

  // Screen 2 Editable Prescription Metadata
  const bindMetaInput = (input, key) => {
    input.addEventListener('input', (e) => {
      state.metadata[key] = e.target.value;
      state.hasManualEdits = true;
      saveAppState();
    });
  };
  bindMetaInput(els.metaPatient, 'patientName');
  bindMetaInput(els.metaDoctor, 'doctorName');
  bindMetaInput(els.metaDate, 'date');
  bindMetaInput(els.metaDiagnosis, 'diagnosis');

  // Screen 2 Photo Inspector Controls
  els.btnZoomIn.addEventListener('click', () => {
    state.imageZoom = Math.min(2.25, +(state.imageZoom + 0.25).toFixed(2));
    applyInspectorDisplay();
  });
  els.btnZoomOut.addEventListener('click', () => {
    state.imageZoom = Math.max(0.75, +(state.imageZoom - 0.25).toFixed(2));
    applyInspectorDisplay();
  });
  els.btnRotate.addEventListener('click', () => {
    rotateInspectorPhoto();
  });
  els.btnContrast.addEventListener('click', () => {
    state.highContrastPhoto = !state.highContrastPhoto;
    applyInspectorDisplay();
  });
  els.btnRescan.addEventListener('click', () => {
    if (!state.imageDataUrl) return;
    if (state.hasManualEdits) {
      showConfirm({
        title: 'Re-read prescription photo?',
        message: 'Re-reading the photo will replace your manual edits on this screen.',
        confirmLabel: 'Re-read Photo',
        onConfirm: () => processPrescriptionImage(state.imageDataUrl),
      });
    } else {
      processPrescriptionImage(state.imageDataUrl);
    }
  });

  // Screen 2 Add Medicine (blank name with placeholder + scroll & focus)
  els.btnAddMed.addEventListener('click', () => {
    const newId = `med_manual_${Date.now()}`;
    state.medications.push({
      id: newId,
      name: '',
      strength: '',
      form: 'Tablet',
      doseAmount: 1,
      doseText: '1 tablet',
      slots: { morning: 1, afternoon: 0, evening: 0, night: 0, bedtime: 0 },
      isPRN: false,
      frequencyCode: '1-0-0',
      frequencyLabel: 'Morning',
      mealRelation: 'after_food',
      durationDays: 5,
      durationInferred: false,
      notes: '',
      confidence: 'high',
    });
    state.hasManualEdits = true;
    saveAppState();
    renderMedEditors();
    updateStepperState();

    const card = els.medEditorList.querySelector(`[data-med-id="${CSS.escape(newId)}"]`);
    if (card) {
      card.classList.add('med-card-enter');
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.querySelector('[data-field="name"]')?.focus();
    }
  });

  // Screen 2 Inline Medicine Editing (preserves focus, validates bounds, updates dose units live)
  els.medEditorList.addEventListener('input', (e) => {
    const card = e.target.closest('.med-edit-item');
    if (!card) return;
    const med = state.medications.find((m) => m.id === card.dataset.medId);
    if (!med) return;
    const field = e.target.dataset.field;
    if (!field) return;

    state.hasManualEdits = true;

    if (field === 'durationDays') {
      const parsed = parseInt(e.target.value, 10);
      med.durationDays = Number.isFinite(parsed) ? Math.min(365, Math.max(1, parsed)) : '';
      med.durationInferred = false;
    } else if (field === 'doseAmount') {
      const parsed = parseFloat(e.target.value);
      if (Number.isFinite(parsed) && parsed > 0) {
        med.doseAmount = parsed;
        syncMedDoseFromAmount(med);
        const suffix = card.querySelector('[data-unit-label]');
        if (suffix) suffix.textContent = getDoseUnitLabel(med.form, parsed);
      }
    } else {
      med[field] = e.target.value;
    }

    if (state.validationErrors[med.id]) {
      delete state.validationErrors[med.id];
      card.classList.remove('has-error');
      card.querySelector('.med-inline-error')?.remove();
    }

    saveAppState();
  });

  els.medEditorList.addEventListener('change', (e) => {
    const card = e.target.closest('.med-edit-item');
    if (!card) return;
    const med = state.medications.find((m) => m.id === card.dataset.medId);
    if (!med) return;
    const field = e.target.dataset.field;
    state.hasManualEdits = true;

    if (field === 'durationDays') {
      const clamped = Math.min(365, Math.max(1, parseInt(e.target.value, 10) || 1));
      med.durationDays = clamped;
      e.target.value = String(clamped);
      saveAppState();
    } else if (field === 'form') {
      med.form = e.target.value;
      syncMedDoseFromAmount(med);
      const suffix = card.querySelector('[data-unit-label]');
      if (suffix) suffix.textContent = getDoseUnitLabel(med.form, med.doseAmount);
      const summary = card.querySelector('.med-extra-summary');
      if (summary) {
        summary.textContent = `Form & Notes (${med.form}${med.notes?.trim() ? ' • has note' : ''})`;
      }
      saveAppState();
    } else if (field === 'mealRelation') {
      med.mealRelation = e.target.value;
      saveAppState();
    }
  });

  // Screen 2 Delegated Clicks (In-place slot toggles preserve keyboard focus; Delete supports Undo!)
  els.medEditorList.addEventListener('click', (e) => {
    const card = e.target.closest('.med-edit-item');
    if (!card) return;
    const medId = card.dataset.medId;
    const medIndex = state.medications.findIndex((m) => m.id === medId);
    if (medIndex === -1) return;
    const med = state.medications[medIndex];

    // Explicit "Mark verified ✓" action
    const verifyBtn = e.target.closest('[data-action="verify"]');
    if (verifyBtn) {
      med.confidence = 'high';
      med.durationInferred = false;
      med.needs_human_review = false;
      med.reviewReasons = [];
      med.fieldUncertainty = { name: false, strength: false, dose: false, timing: false, duration: false };
      state.hasManualEdits = true;
      card.classList.remove('needs-review');
      card.querySelectorAll('.review-badge, .review-reasons-note').forEach((b) => b.remove());
      card.querySelectorAll('.field-uncertain').forEach((el) => el.classList.remove('field-uncertain'));
      verifyBtn.remove();
      saveAppState();
      showToast(`Verified ${med.name || 'medicine'}.`);
      return;
    }

    // One-click candidate selection chip when handwriting was ambiguous
    const candidateBtn = e.target.closest('[data-pick-candidate]');
    if (candidateBtn) {
      const pickedName = candidateBtn.dataset.pickCandidate;
      med.name = pickedName;
      med.confirmed_name = pickedName;
      const matched = (med.candidates || []).find(
        (c) => String(c.name || '').toLowerCase() === pickedName.toLowerCase()
      );
      if (matched) {
        med.verification_source = matched.source || 'none';
        med.verification = {
          ...(med.verification || {}),
          status: matched.verified ? 'verified' : 'unverified',
          rxcui: matched.rxcui || '',
          genericName: matched.genericName || '',
          pharmacologicClass: matched.pharmacologicClass || '',
          indicationSnippet: matched.indicationSnippet || '',
        };
      }
      state.hasManualEdits = true;
      saveAppState();
      renderMedEditors();
      showToast(`Selected "${pickedName}" — double-check against the photo.`);
      return;
    }

    // Remove medicine with 8-second Undo toast
    if (e.target.closest('[data-action="delete"]')) {
      const removedMed = med;
      const removedIndex = medIndex;
      state.medications.splice(medIndex, 1);
      delete state.validationErrors[medId];
      state.hasManualEdits = true;
      saveAppState();
      renderMedEditors();
      updateStepperState();

      showToast(`Removed ${removedMed.name || 'medicine'}.`, {
        actionLabel: 'Undo',
        duration: 8000,
        onAction: () => {
          state.medications.splice(Math.min(removedIndex, state.medications.length), 0, removedMed);
          saveAppState();
          renderMedEditors();
          updateStepperState();
        },
      });
      return;
    }

    // Slot toggle pill — updates DOM in-place so keyboard focus NEVER jumps!
    const slotBtn = e.target.closest('[data-toggle-slot]');
    if (slotBtn) {
      const slotKey = slotBtn.dataset.toggleSlot;
      const amt = Math.max(0.25, Number(med.doseAmount) || 1);
      const isNowActive = !(Number(med.slots[slotKey]) > 0);
      med.slots[slotKey] = isNowActive ? amt : 0;

      // Clear PRN if activating a scheduled time slot (prevents dual-bucket duplication)
      if (isNowActive && med.isPRN) {
        med.isPRN = false;
        const prnBtnEl = card.querySelector('[data-toggle-prn]');
        if (prnBtnEl) {
          prnBtnEl.classList.remove('active');
          prnBtnEl.setAttribute('aria-pressed', 'false');
        }
      }

      med.frequencyCode = slotsToDashCode(med.slots);
      med.frequencyLabel = describeSlots(med.slots);
      state.hasManualEdits = true;

      slotBtn.classList.toggle('active', isNowActive);
      slotBtn.setAttribute('aria-pressed', String(isNowActive));
      slotBtn.classList.remove('just-toggled');
      void slotBtn.offsetWidth;
      slotBtn.classList.add('just-toggled');

      if (state.validationErrors[med.id]) {
        delete state.validationErrors[med.id];
        card.classList.remove('has-error');
        card.querySelector('.med-inline-error')?.remove();
      }
      saveAppState();
      return;
    }

    // As Needed toggle — updates DOM in-place preserving focus
    const prnBtn = e.target.closest('[data-toggle-prn]');
    if (prnBtn) {
      med.isPRN = !med.isPRN;
      if (med.isPRN) {
        med.slots = { morning: 0, afternoon: 0, evening: 0, night: 0, bedtime: 0 };
        med.frequencyCode = 'SOS';
        med.frequencyLabel = 'As needed';
        card.querySelectorAll('[data-toggle-slot]').forEach((b) => {
          b.classList.remove('active');
          b.setAttribute('aria-pressed', 'false');
        });
      }
      prnBtn.classList.toggle('active', med.isPRN);
      prnBtn.setAttribute('aria-pressed', String(med.isPRN));
      state.hasManualEdits = true;

      if (state.validationErrors[med.id]) {
        delete state.validationErrors[med.id];
        card.classList.remove('has-error');
        card.querySelector('.med-inline-error')?.remove();
      }
      saveAppState();
    }
  });

  // Screen 3 Navigation & WAI-ARIA Tablist (click + ArrowLeft/Right/Home/End)
  els.btnEditDetails.addEventListener('click', () => navigateTo('review'));

  const tabList = Array.from(els.viewTabs);
  tabList.forEach((tab, idx) => {
    tab.addEventListener('click', () => setActiveScheduleView(tab.dataset.view));
    tab.addEventListener('keydown', (e) => {
      let nextIdx = null;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabList.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabList.length) % tabList.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabList.length - 1;
      if (nextIdx !== null) {
        e.preventDefault();
        setActiveScheduleView(tabList[nextIdx].dataset.view);
        tabList[nextIdx].focus();
      }
    });
  });

  els.btnToggleRoutine.addEventListener('click', () => {
    const isHidden = els.routineDrawer.classList.toggle('hidden');
    els.btnToggleRoutine.setAttribute('aria-expanded', String(!isHidden));
  });

  els.routineInputs.forEach((input) => {
    input.addEventListener('change', (e) => {
      const key = input.dataset.routine;
      if (e.target.value) {
        state.routine[key] = e.target.value;
        saveAppState();
        renderScheduleScreen();
      }
    });
  });

  // Screen 3 Dose Check-offs — update row & progress IN-PLACE with subtle check-pop!
  els.timelineContainer.addEventListener('change', (e) => {
    const chk = e.target.closest('.dose-checkbox');
    if (!chk) return;
    const key = chk.dataset.checkKey;
    state.takenChecks[key] = chk.checked;
    chk.closest('.dose-row')?.classList.toggle('is-taken', chk.checked);
    chk.classList.remove('check-pop');
    void chk.offsetWidth;
    chk.classList.add('check-pop');
    saveAppState();
    updateTimelineProgressInPlace();
  });

  // Reset daily checks with 8-second Undo toast
  els.btnResetChecks.addEventListener('click', () => {
    const previousChecks = { ...state.takenChecks };
    Object.keys(state.takenChecks).forEach((k) => {
      if (k.startsWith('d1__')) delete state.takenChecks[k];
    });
    saveAppState();
    renderTimeline();

    showToast('Cleared taken doses.', {
      actionLabel: 'Undo',
      duration: 8000,
      onAction: () => {
        state.takenChecks = previousChecks;
        saveAppState();
        renderTimeline();
      },
    });
  });

  // Export Actions
  els.btnCopyText.addEventListener('click', async () => {
    const text = generatePlainTextSchedule(state.medications, state.routine, state.metadata);
    try {
      await navigator.clipboard.writeText(text);
      showToast('Copied clean schedule to clipboard.');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast('Copied clean schedule to clipboard.');
    }
  });

  els.btnExportIcs.addEventListener('click', () => {
    const count = countScheduledIcsEvents(state.medications);
    if (count === 0) {
      showToast('No fixed daily doses to add — as-needed medicines have no scheduled clock times.');
      return;
    }
    const ics = generateICS(state.medications, state.routine, state.startDate, state.metadata);
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `medication-schedule-${state.startDate}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Downloaded ${count} daily calendar reminder${count === 1 ? '' : 's'} (.ics).`);
  });

  els.btnPrint.addEventListener('click', () => {
    document.body.classList.remove('print-fridge-only');
    window.print();
  });

  els.btnPrintFridge.addEventListener('click', () => {
    document.body.classList.add('print-fridge-only');
    window.print();
    setTimeout(() => document.body.classList.remove('print-fridge-only'), 500);
  });
}

/* ==========================================================================
   INITIALIZATION
   ========================================================================== */
let cameraModal = null;

function init() {
  cameraModal = new CameraCaptureModal({
    onCapture: (dataUrl) => {
      processPrescriptionImage(dataUrl);
    },
    onFallbackFilePicker: () => {
      els.cameraInput.click();
    },
    onToast: showToast,
  });

  applyHighContrastMode(loadHighContrastMode());
  initButtonClickRipples();
  bindEvents();

  if (loadAppState()) {
    navigateTo(state.screen, { moveFocus: false, animate: false });
  } else {
    navigateTo('upload', { moveFocus: false, animate: false });
  }
}

init();
