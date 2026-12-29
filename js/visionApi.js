/**
 * Vision AI Prescription Reader (visionApi.js)
 * Sends the prescription photograph to the server-owned POST /api/prescriptions/analyze
 * endpoint (multi-step Gemini Vision + NIH RxNorm/OpenFDA + clinical cross-check).
 * No prompts, schemas, or API keys live in the browser.
 */

import { slotsToDashCode, describeSlots, formatSlotDose } from './scheduler.js?v=17';

export const DEFAULT_DISCLAIMER =
  'MediLens is an organizational aid and does not provide medical advice. Always verify every medicine name, strength, dosage, timing, and potential interaction against your original prescription or with a licensed pharmacist before taking medication.';

export const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    metadata: {
      type: 'OBJECT',
      properties: {
        doctorName: { type: 'STRING' },
        patientName: { type: 'STRING' },
        date: { type: 'STRING' },
        diagnosis: { type: 'STRING' },
      },
    },
    medications: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          strength: { type: 'STRING' },
          form: {
            type: 'STRING',
            enum: [
              'Tablet',
              'Capsule',
              'Syrup',
              'Suspension',
              'Drops',
              'Inhaler',
              'Injection',
              'Ointment',
              'Cream',
              'Sachet',
              'Spray',
            ],
          },
          doseText: { type: 'STRING' },
          slots: {
            type: 'OBJECT',
            properties: {
              morning: { type: 'NUMBER' },
              afternoon: { type: 'NUMBER' },
              evening: { type: 'NUMBER' },
              night: { type: 'NUMBER' },
              bedtime: { type: 'NUMBER' },
            },
            required: ['morning', 'afternoon', 'evening', 'night', 'bedtime'],
          },
          isPRN: { type: 'BOOLEAN' },
          mealRelation: {
            type: 'STRING',
            enum: ['empty_stomach', 'before_food', 'with_food', 'after_food', 'any'],
          },
          durationDays: { type: 'INTEGER' },
          durationInferred: { type: 'BOOLEAN' },
          notes: { type: 'STRING' },
          confidence: {
            type: 'STRING',
            enum: ['high', 'medium', 'low'],
          },
        },
        required: ['name', 'form', 'slots', 'isPRN', 'mealRelation', 'durationDays', 'confidence'],
      },
    },
  },
  required: ['metadata', 'medications'],
};

const VALID_FORMS = new Set([
  'Tablet',
  'Capsule',
  'Syrup',
  'Suspension',
  'Drops',
  'Inhaler',
  'Injection',
  'Ointment',
  'Cream',
  'Sachet',
  'Spray',
]);

const VALID_MEALS = new Set(['empty_stomach', 'before_food', 'with_food', 'after_food', 'any']);

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('We could not read that image file. Try a standard JPG, PNG, or WebP photo.'));
    img.src = src;
  });
}

async function prepareImageForVisionAPI(dataUrl, rotationDeg = 0) {
  const img = await loadImageElement(dataUrl);
  const rad = ((rotationDeg % 360) * Math.PI) / 180;
  const swap = Math.abs(rotationDeg % 180) === 90;
  const srcW = swap ? img.naturalHeight : img.naturalWidth;
  const srcH = swap ? img.naturalWidth : img.naturalHeight;

  const maxDim = 1600;
  const scale = Math.max(srcW, srcH) > maxDim ? maxDim / Math.max(srcW, srcH) : 1;
  const w = Math.round(srcW * scale);
  const h = Math.round(srcH * scale);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.rotate(rad);
  const drawW = swap ? h : w;
  const drawH = swap ? w : h;
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  const jpegUrl = canvas.toDataURL('image/jpeg', 0.92);
  const base64 = jpegUrl.split(',')[1];
  return { mimeType: 'image/jpeg', base64 };
}

/**
 * Create a lightweight compressed JPEG thumbnail suitable for sessionStorage persistence.
 */
export async function createPersistedPreview(dataUrl, maxDim = 900) {
  const img = await loadImageElement(dataUrl);
  const scale =
    Math.max(img.naturalWidth, img.naturalHeight) > maxDim
      ? maxDim / Math.max(img.naturalWidth, img.naturalHeight)
      : 1;
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', 0.78);
}

/**
 * Sanitize doseText so pills never contain long instructions or duplicated meal/PRN copy.
 */
function sanitizeDoseText(rawDoseText, amount, med) {
  const fallback = formatSlotDose(amount, med);
  const candidate = String(rawDoseText || '').trim();
  if (!candidate) return fallback;
  if (
    candidate.length > 22 ||
    /\b(sos|prn|after\s+food|before\s+food|with\s+food|empty\s+stomach|for\s+fever|for\s+pain|max\s+\d|daily|needed)\b/i.test(
      candidate
    )
  ) {
    return fallback;
  }
  return candidate;
}

export function parseJsonFromVisionModel(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1) {
    throw new Error('Could not read a medication list from this photo. Try a clearer photo or enter medicines manually.');
  }
  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
}

export function normalizeVisionResponse(aiJson) {
  const metadata = {
    doctorName: String(aiJson?.metadata?.doctorName || aiJson?.doctorName || '').trim(),
    patientName: String(aiJson?.metadata?.patientName || aiJson?.patientName || '').trim(),
    date: String(aiJson?.metadata?.date || aiJson?.date || '').trim(),
    diagnosis: String(aiJson?.metadata?.diagnosis || aiJson?.diagnosis || '').trim(),
    symptoms: Array.isArray(aiJson?.metadata?.symptoms) ? aiJson.metadata.symptoms : [],
  };

  const rawMeds = Array.isArray(aiJson?.medications) ? aiJson.medications : [];
  const medications = rawMeds.map((m, idx) => {
    const form = VALID_FORMS.has(m?.form) ? m.form : 'Tablet';
    const slots = {
      morning: Math.max(0, Number(m?.slots?.morning) || 0),
      afternoon: Math.max(0, Number(m?.slots?.afternoon) || 0),
      evening: Math.max(0, Number(m?.slots?.evening) || 0),
      night: Math.max(0, Number(m?.slots?.night) || 0),
      bedtime: Math.max(0, Number(m?.slots?.bedtime) || 0),
    };
    const slotVals = Object.values(slots).filter((v) => v > 0);
    const isPRN = slotVals.length > 0 ? false : Boolean(m?.isPRN);
    const mealRelation = VALID_MEALS.has(m?.mealRelation) ? m.mealRelation : 'any';
    const baseDose = slotVals[0] || (form === 'Syrup' || form === 'Suspension' ? 5 : 1);
    const parsedDays = parseInt(m?.durationDays, 10);
    const durationDays = Number.isFinite(parsedDays) ? Math.min(365, Math.max(1, parsedDays)) : 7;
    const durationInferred = Boolean(m?.durationInferred) || !Number.isFinite(parsedDays);

    const scoreRaw = m?.confidence_score ?? m?.confidenceScore;
    const confidenceScore = Number.isFinite(Number(scoreRaw))
      ? Math.max(0, Math.min(100, Math.round(Number(scoreRaw))))
      : null;

    const normalizedMed = {
      id: m?.id || `med_ai_${Date.now()}_${idx}`,
      name: String(m?.confirmed_name || m?.name || '').trim(),
      raw_name: String(m?.raw_name || m?.rawWrittenText || '').trim(),
      rawWrittenText: String(m?.rawWrittenText || m?.raw_name || '').trim(),
      candidate_guesses: Array.isArray(m?.candidate_guesses) ? m.candidate_guesses : [],
      strength: String(m?.strength || '')
        .replace(/(\d)(mg|mcg|ug|µg|gm|g|iu)\b/gi, '$1 $2')
        .replace(/\s+/g, ' ')
        .trim(),
      form,
      doseAmount: Number(m?.doseAmount) || baseDose,
      doseText: '',
      slots,
      isPRN,
      frequencyCode: isPRN ? 'SOS' : slotsToDashCode(slots),
      frequencyLabel: isPRN ? 'As needed' : describeSlots(slots),
      mealRelation,
      durationDays,
      durationInferred,
      notes: String(m?.notes || '').trim(),
      confidence: ['high', 'medium', 'low'].includes(m?.confidence)
        ? m.confidence
        : confidenceScore !== null && confidenceScore < 60
        ? 'low'
        : confidenceScore !== null && confidenceScore < 80
        ? 'medium'
        : 'high',
      confidenceScore,
      confidence_score: confidenceScore,
      needs_human_review: Boolean(m?.needs_human_review),
      reviewReasons: Array.isArray(m?.reviewReasons) ? m.reviewReasons : [],
      fieldUncertainty: m?.fieldUncertainty || {
        name: false,
        strength: false,
        dose: false,
        timing: false,
        duration: durationInferred,
      },
      candidates: Array.isArray(m?.candidates) ? m.candidates : [],
      verification_source: String(m?.verification_source || m?.verification?.source || 'none'),
      reasoning: String(m?.reasoning || m?.verification?.matchReason || '').trim(),
      verification: m?.verification || null,
    };
    normalizedMed.doseText = sanitizeDoseText(m?.doseText, normalizedMed.doseAmount, normalizedMed);
    return normalizedMed;
  });

  return {
    metadata,
    medications,
    safetyWarnings: Array.isArray(aiJson?.safetyWarnings) ? aiJson.safetyWarnings : [],
    disclaimer: String(aiJson?.disclaimer || DEFAULT_DISCLAIMER),
  };
}

/**
 * Send prescription photo to server-owned POST /api/prescriptions/analyze endpoint.
 */
export async function analyzePrescriptionPhoto(dataUrl, options = {}) {
  const { rotation = 0, signal = null, onProgress = null } = options;

  onProgress?.({ stage: 'Preparing prescription photo...', progress: 18 });
  const { mimeType, base64 } = await prepareImageForVisionAPI(dataUrl, rotation);

  if (signal?.aborted) {
    throw new DOMException('Scan cancelled', 'AbortError');
  }

  onProgress?.({ stage: 'Reading handwriting & diagnosis clues...', progress: 38 });

  let tickPct = 38;
  const stages = [
    { at: 50, text: 'Extracting medicines and candidate guesses...' },
    { at: 64, text: 'Cross-checking drug names with RxNorm & OpenFDA...' },
    { at: 78, text: 'Confirming matches against prescription symptoms...' },
    { at: 88, text: 'Checking safety warnings & building your schedule...' },
  ];
  const progressTimer = setInterval(() => {
    if (tickPct < 90) {
      tickPct += 3;
      const match = [...stages].reverse().find((s) => tickPct >= s.at);
      onProgress?.({
        stage: match ? match.text : 'Reading handwriting & diagnosis clues...',
        progress: tickPct,
      });
    }
  }, 1150);

  let res;
  try {
    res = await fetch('/api/prescriptions/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({ mimeType, base64 }),
    });
  } catch (err) {
    clearInterval(progressTimer);
    if (err.name === 'AbortError') throw err;
    throw new Error('Could not reach the MediLens server. Make sure the server is running and try again.');
  }

  clearInterval(progressTimer);

  const responseData = await res.json().catch(() => ({}));

  if (!res.ok) {
    let message = responseData?.error || 'Could not analyze this prescription photo. Try again with a clearer image.';
    if (res.status === 429) {
      message = responseData?.error || 'Too many scans or the reader is busy. Wait a few seconds and click Try Again.';
    } else if (res.status === 503 || res.status === 504) {
      message = 'The prescription reader is temporarily busy. Wait a few seconds and click Try Again.';
    }
    const err = new Error(message);
    err.status = res.status;
    err.code = responseData?.code || 'ANALYZE_ERROR';
    err.tips = Array.isArray(responseData?.tips) ? responseData.tips : [];
    throw err;
  }

  onProgress?.({ stage: 'Organizing verified medicines for review...', progress: 98 });

  const normalized = normalizeVisionResponse(responseData);
  const modelUsed = responseData?.modelUsed || 'Gemini Vision';

  return {
    ...normalized,
    imageQuality: responseData?.imageQuality || 'clear',
    pipelineSummary: responseData?.pipelineSummary || null,
    providerLabel: `Gemini (${modelUsed})`,
  };
}
