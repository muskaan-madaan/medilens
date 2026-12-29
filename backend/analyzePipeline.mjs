/**
 * Multi-step Prescription Analysis Pipeline.
 *
 * Flow:
 *   1. Validate MIME type, base64 integrity, size limit, and magic bytes.
 *   2. Pass 1 (Gemini Vision): Quality/prescription gate + clinical context
 *      (diagnosis, symptoms) + medications with raw ink text & 1-3 candidates.
 *   3. Reject blurry/unreadable/non-prescription images gracefully (HTTP 422).
 *   4. Cross-check candidate drug names against NIH RxNorm + OpenFDA (parallel,
 *      cached, non-PHI only).
 *   5. Pass 2 (Gemini Text-only, de-identified): Match verified drug indications
 *      to prescription diagnosis/symptoms + screen for duplicate ingredients or
 *      obvious major interactions. Degrades gracefully if Pass 2 fails.
 *   6. Normalize output, compute deterministic confidenceScore (0-100), set
 *      needs_human_review flags, and attach static medical disclaimer.
 */

import { CONFIG, STATIC_DISCLAIMER } from './config.mjs';
import { createHttpError, createRequestId, logEvent } from './httpUtils.mjs';
import { validateAnalyzeRequest } from './validator.mjs';
import { runPass1Extraction, runPass2Confirmation } from './geminiClient.mjs';
import { verifyMedicationCandidates, defaultDrugCache } from './services/drugLookup.mjs';
import { normalizeAnalysisOutput } from './normalizer.mjs';

const QUALITY_TIPS = Object.freeze({
  NOT_PRESCRIPTION: [
    'Upload a photo of a doctor’s handwritten or printed prescription.',
    'Make sure the medicine list and doctor’s notes are visible inside the frame.',
  ],
  BLURRY_IMAGE: [
    'Hold the camera steady and tap the screen to focus on the handwriting.',
    'Place the prescription flat in bright, even lighting without glare or shadows.',
  ],
  UNREADABLE_IMAGE: [
    'Retake the photo closer to the prescription paper so every line is sharp.',
    'Rotate the page upright if it is sideways before scanning again.',
    'If the handwriting is faded, try the Enhance Ink option or enter medicines manually.',
  ],
});

function checkQualityGate(pass1Data) {
  const isPrescription = Boolean(pass1Data?.isPrescription);
  const quality = String(pass1Data?.imageQuality || 'clear').toLowerCase();
  const medCount = Array.isArray(pass1Data?.medications) ? pass1Data.medications.length : 0;
  const modelReason = String(pass1Data?.rejectionReason || '').trim();

  if (!isPrescription) {
    throw createHttpError(
      422,
      modelReason || 'This image does not look like a medical prescription.',
      'NOT_PRESCRIPTION',
      { tips: QUALITY_TIPS.NOT_PRESCRIPTION }
    );
  }

  if (quality === 'unreadable') {
    throw createHttpError(
      422,
      modelReason || 'This prescription photo is too unreadable to safely extract medicines.',
      'UNREADABLE_IMAGE',
      { tips: QUALITY_TIPS.UNREADABLE_IMAGE }
    );
  }

  if (quality === 'blurry' && medCount === 0) {
    throw createHttpError(
      422,
      modelReason || 'This prescription photo is too blurry to safely read the medicine names.',
      'BLURRY_IMAGE',
      { tips: QUALITY_TIPS.BLURRY_IMAGE }
    );
  }
}

/**
 * Build strictly de-identified medication summaries for Pass 2.
 * Never includes patientName, doctorName, or raw image bytes.
 */
function buildPass2Items(rawMeds, dbLookupsByIndex) {
  return rawMeds.map((med, idx) => {
    const dbEntry = dbLookupsByIndex.get(idx) || { records: [], dbUnavailable: false };
    const candidatesWithDbInfo = (dbEntry.records || []).map((rec) => ({
      candidateName: rec.queriedName,
      verifiedInDb: Boolean(rec.verified),
      source: rec.source || 'none',
      rxcui: rec.rxcui || '',
      normalizedName: rec.normalizedName || '',
      genericName: rec.genericName || '',
      pharmacologicClass: rec.pharmacologicClass || '',
      approvedIndications: rec.indicationSnippet || '',
    }));

    return {
      index: idx,
      raw_name: String(med?.raw_name || med?.name || '').trim(),
      rawWrittenText: String(med?.rawWrittenText || '').trim(),
      draftName: String(med?.name || '').trim(),
      strength: String(med?.strength || '').trim(),
      form: String(med?.form || '').trim(),
      draftConfidenceScore: Number(med?.confidence ?? med?.confidenceScore) || 60,
      dbUnavailable: Boolean(dbEntry.dbUnavailable),
      candidates: candidatesWithDbInfo,
    };
  });
}

/**
 * Orchestrate the full multi-step prescription analysis pipeline.
 * Dependencies (`fetchImpl`, `cache`, `pass1Fn`, `pass2Fn`) are injectable for unit testing.
 */
export async function runPrescriptionAnalysisPipeline({
  body,
  config = CONFIG,
  fetchImpl = fetch,
  cache = defaultDrugCache,
  requestId = createRequestId(),
  signal = null,
  pass1Fn = runPass1Extraction,
  pass2Fn = runPass2Confirmation,
}) {
  // Step 1: Validate request & image magic bytes
  const validated = validateAnalyzeRequest(body, { maxImageBytes: config.maxImageBytes });
  if (!validated.ok) {
    throw createHttpError(validated.statusCode, validated.error, validated.code);
  }

  // Step 2: Gemini Vision Pass 1 (quality gate + clinical context + candidates)
  const pass1Result = await pass1Fn({
    mimeType: validated.mimeType,
    base64: validated.base64,
    config,
    fetchImpl,
    signal,
  });
  const pass1Data = pass1Result.data || {};
  const modelUsed = pass1Result.modelUsed || config.defaultModel;

  // Step 3: Graceful rejection for non-prescription / blurry / unreadable images
  checkQualityGate(pass1Data);

  const rawMeds = Array.isArray(pass1Data.medications) ? pass1Data.medications : [];
  if (rawMeds.length === 0) {
    const emptyOutput = normalizeAnalysisOutput({
      pass1Data,
      pass2Data: null,
      dbLookupsByIndex: new Map(),
      reviewThreshold: config.reviewConfidenceThreshold,
    });
    return {
      requestId,
      status: 'ok',
      modelUsed,
      pass2ModelUsed: null,
      imageQuality: String(pass1Data.imageQuality || 'clear'),
      pipelineSummary: {
        medicationCount: 0,
        reviewRequiredCount: 0,
        rxNormLookups: 0,
        openFdaLookups: 0,
        cacheHits: 0,
        dbStatus: 'skipped',
        pass2Executed: false,
      },
      ...emptyOutput,
      disclaimer: STATIC_DISCLAIMER,
    };
  }

  // Step 4: Cross-check candidate drug names against NIH RxNorm + OpenFDA
  const { dbLookupsByIndex, stats } = await verifyMedicationCandidates(rawMeds, {
    config,
    fetchImpl,
    cache,
    signal,
  });

  const dbStatus =
    stats.dbUnavailableCount === 0
      ? 'ok'
      : stats.dbUnavailableCount < stats.uniqueCandidatesChecked
      ? 'partial'
      : 'unavailable';

  // Step 5: De-identified Gemini Pass 2 (indication match + safety warnings)
  let pass2Data = null;
  let pass2ModelUsed = null;
  let pass2Executed = false;

  try {
    const medVerificationItems = buildPass2Items(rawMeds, dbLookupsByIndex);
    const pass2Result = await pass2Fn({
      clinicalContext: {
        diagnosis: pass1Data?.metadata?.diagnosis || '',
        symptoms: pass1Data?.metadata?.symptoms || [],
        specialtyHint: pass1Data?.metadata?.specialtyHint || '',
      },
      medVerificationItems,
      config,
      fetchImpl,
      signal,
    });
    pass2Data = pass2Result.data || null;
    pass2ModelUsed = pass2Result.modelUsed || modelUsed;
    pass2Executed = Boolean(pass2Data);
  } catch (err) {
    // Graceful degradation: never lose extracted meds if secondary check fails
    if (signal?.aborted || err?.code === 'CLIENT_ABORTED') {
      throw err;
    }
    logEvent('warn', 'pass2_degraded', {
      requestId,
      code: err?.code || 'PASS2_ERROR',
      statusCode: err?.statusCode || 500,
    });
  }

  // Step 6: Normalize, score, flag needs_human_review, and attach warnings + disclaimer
  const normalized = normalizeAnalysisOutput({
    pass1Data,
    pass2Data,
    dbLookupsByIndex,
    reviewThreshold: config.reviewConfidenceThreshold,
  });

  const reviewRequiredCount = normalized.medications.filter((m) => m.needs_human_review).length;

  return {
    requestId,
    status: 'ok',
    modelUsed,
    pass2ModelUsed,
    imageQuality: String(pass1Data.imageQuality || 'clear'),
    pipelineSummary: {
      medicationCount: normalized.medications.length,
      reviewRequiredCount,
      rxNormLookups: stats.rxNormLookups,
      openFdaLookups: stats.openFdaLookups,
      cacheHits: stats.cacheHits,
      dbStatus,
      pass2Executed,
    },
    ...normalized,
  };
}
