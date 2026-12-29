/**
 * Server-side medication normalizer, confidence scorer, and safety warning aggregator.
 * Mirrors the field shapes expected by js/scheduler.js and js/app.js while enriching
 * every medicine with numeric confidenceScore (0-100), fieldUncertainty, verification
 * status, candidates, and needs_human_review flags.
 */

import { STATIC_DISCLAIMER } from './config.mjs';

export const VALID_FORMS = new Set([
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

export const VALID_MEALS = new Set([
  'empty_stomach',
  'before_food',
  'with_food',
  'after_food',
  'any',
]);

const VALID_WARNING_TYPES = new Set([
  'duplicate_ingredient',
  'potential_interaction',
  'dosage_alert',
  'general_caution',
]);

const VALID_SEVERITIES = new Set(['high', 'medium', 'low']);

export function getDoseUnitLabel(form, amount = 1) {
  const f = (form || 'Tablet').toLowerCase();
  if (f === 'syrup' || f === 'suspension') return 'ml';
  if (f === 'inhaler') return amount === 1 ? 'puff' : 'puffs';
  if (f === 'drops') return amount === 1 ? 'drop' : 'drops';
  return amount === 1 ? f : f.endsWith('s') ? f : `${f}s`;
}

export function formatSlotDose(amount, med) {
  if (!amount) return '';
  const num = Number(amount);
  const unit = getDoseUnitLabel(med?.form, num);
  if (unit === 'ml') return `${num} ml`;
  const numLabel = num === 0.5 ? '½' : num === 0.25 ? '¼' : num === 1.5 ? '1½' : String(num);
  return `${numLabel} ${unit}`;
}

export function slotsToDashCode(slots) {
  if (slots.bedtime && !slots.morning && !slots.afternoon && !slots.evening && !slots.night) {
    return 'HS';
  }
  if (slots.evening) {
    return `${slots.morning || 0}-${slots.afternoon || 0}-${slots.evening || 0}-${slots.night || 0}`;
  }
  return `${slots.morning || 0}-${slots.afternoon || 0}-${slots.night || 0}`;
}

export function describeSlots(slots) {
  const names = [];
  if (slots.morning > 0) names.push('Morning');
  if (slots.afternoon > 0) names.push('Afternoon');
  if (slots.evening > 0) names.push('Evening');
  if (slots.night > 0) names.push('Night');
  if (slots.bedtime > 0) names.push('Bedtime');
  return names.length === 0 ? 'As needed' : names.join(', ');
}

export function sanitizeDoseText(rawDoseText, amount, med) {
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

export function clampScore(value, fallback = 60) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export function classifyConfidenceBand(score) {
  if (score >= 80) return 'high';
  if (score >= 60) return 'medium';
  return 'low';
}

function normalizeStrength(raw) {
  return String(raw || '')
    .replace(/(\d)(mg|mcg|ug|µg|gm|g|iu)\b/gi, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deterministic check: if two medications resolve to the same OpenFDA generic active ingredient,
 * always emit a duplicate_ingredient safety warning (even if Pass 2 didn't mention it).
 */
function detectDeterministicDuplicates(medications) {
  const byGeneric = new Map();
  for (const med of medications) {
    const generic = String(med?.verification?.genericName || '').trim().toUpperCase();
    if (!generic || generic.length < 3) continue;
    if (!byGeneric.has(generic)) {
      byGeneric.set(generic, []);
    }
    byGeneric.get(generic).push(med.name || med.rawWrittenText || 'Unnamed medicine');
  }

  const warnings = [];
  for (const [generic, names] of byGeneric.entries()) {
    if (names.length >= 2) {
      warnings.push({
        type: 'duplicate_ingredient',
        severity: 'high',
        medications: names,
        message: `Possible duplicate active ingredient (${generic}): ${names.join(' and ')}. Confirm with a pharmacist before taking both.`,
      });
    }
  }
  return warnings;
}

function mergeSafetyWarnings(deterministicWarnings, modelWarnings) {
  const merged = [];
  const seen = new Set();

  const pushUnique = (w) => {
    const type = VALID_WARNING_TYPES.has(w?.type) ? w.type : 'general_caution';
    const severity = VALID_SEVERITIES.has(w?.severity) ? w.severity : 'medium';
    const medications = Array.isArray(w?.medications)
      ? w.medications.map((m) => String(m || '').trim()).filter(Boolean)
      : [];
    const message = String(w?.message || '').trim();
    if (!message) return;

    const dedupeKey = `${type}|${medications.map((m) => m.toLowerCase()).sort().join(',')}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    merged.push({ type, severity, medications, message });
  };

  deterministicWarnings.forEach(pushUnique);
  if (Array.isArray(modelWarnings)) {
    modelWarnings.forEach(pushUnique);
  }
  return merged;
}

/**
 * Pick the verified drug record matching a confirmed medication name (case-insensitive).
 */
function findMatchedCandidateRecord(selectedName, candidateRecords = []) {
  const target = String(selectedName || '').trim().toLowerCase();
  if (!target) return null;

  const exact = candidateRecords.find(
    (c) =>
      String(c.queriedName || '').toLowerCase() === target ||
      String(c.normalizedName || '').toLowerCase() === target ||
      String(c.genericName || '').toLowerCase() === target
  );
  if (exact) return exact;

  return candidateRecords.find((c) => {
    const q = String(c.queriedName || '').toLowerCase();
    const n = String(c.normalizedName || '').toLowerCase();
    return (q && (q.includes(target) || target.includes(q))) || (n && (n.includes(target) || target.includes(n)));
  }) || null;
}

/**
 * Combine Pass 1 extraction, drug DB lookup records, and Pass 2 confirmation
 * into the final API response payload.
 */
export function normalizeAnalysisOutput({
  pass1Data,
  pass2Data = null,
  dbLookupsByIndex = new Map(),
  reviewThreshold = 80,
}) {
  const rawMeta = pass1Data?.metadata || {};
  const metadata = {
    doctorName: String(rawMeta.doctorName || '').trim(),
    patientName: String(rawMeta.patientName || '').trim(),
    date: String(rawMeta.date || '').trim(),
    diagnosis: String(rawMeta.diagnosis || '').trim(),
    symptoms: Array.isArray(rawMeta.symptoms)
      ? rawMeta.symptoms.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 12)
      : [],
    specialtyHint: String(rawMeta.specialtyHint || '').trim(),
  };

  const confirmationByIndex = new Map();
  if (Array.isArray(pass2Data?.confirmations)) {
    for (const conf of pass2Data.confirmations) {
      if (Number.isInteger(conf?.index)) {
        confirmationByIndex.set(conf.index, conf);
      }
    }
  }

  const rawMeds = Array.isArray(pass1Data?.medications) ? pass1Data.medications : [];
  const stamp = Date.now();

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
    const parsedDays = Number.parseInt(m?.durationDays, 10);
    const durationDays = Number.isFinite(parsedDays) ? Math.min(365, Math.max(1, parsedDays)) : 7;
    const durationInferred = Boolean(m?.durationInferred) || !Number.isFinite(parsedDays);

    const dbEntry = dbLookupsByIndex.get(idx) || { records: [], dbUnavailable: false };
    const candidateRecords = Array.isArray(dbEntry.records) ? dbEntry.records : [];
    const pass2Conf = confirmationByIndex.get(idx) || null;

    const rawName = String(m?.raw_name || m?.name || '').trim();
    const candidateGuesses = Array.isArray(m?.candidate_guesses)
      ? m.candidate_guesses.map((g) => String(g || '').trim()).filter(Boolean).slice(0, 3)
      : Array.isArray(m?.candidates)
      ? m.candidates.map((g) => String(g || '').trim()).filter(Boolean).slice(0, 3)
      : [];

    const finalName = String(pass2Conf?.confirmed_name || pass2Conf?.selectedName || m?.name || rawName).trim();
    const matchedDb = findMatchedCandidateRecord(finalName, candidateRecords);
    const isVerifiedInDb = Boolean(matchedDb?.verified);

    const pass1Score = clampScore(m?.confidence ?? m?.confidenceScore, 60);
    const confidenceScore = pass2Conf
      ? clampScore(pass2Conf.confidence_score ?? pass2Conf.confidenceScore, pass1Score)
      : pass1Score;

    const reasoningText = String(pass2Conf?.reasoning || pass2Conf?.matchReason || '').trim();
    const verificationSource = matchedDb?.source || 'none';

    const fieldUncertainty = {
      name: Boolean(m?.fieldUncertainty?.name || pass2Conf?.uncertainName),
      strength: Boolean(m?.fieldUncertainty?.strength || pass2Conf?.uncertainStrength),
      dose: Boolean(m?.fieldUncertainty?.dose),
      timing: Boolean(m?.fieldUncertainty?.timing),
      duration: Boolean(m?.fieldUncertainty?.duration || durationInferred),
    };

    // Deterministic human-review policy
    const reviewReasons = [];
    if (confidenceScore < reviewThreshold) {
      reviewReasons.push(`Confidence score (${confidenceScore}%) is below safe auto-review threshold (${reviewThreshold}%).`);
    }
    if (fieldUncertainty.name) reviewReasons.push('Medicine name handwriting is uncertain.');
    if (fieldUncertainty.strength) reviewReasons.push('Strength/dosage value is uncertain.');
    if (fieldUncertainty.timing) reviewReasons.push('Schedule timing is uncertain.');
    if (durationInferred) reviewReasons.push('Duration was not written — defaulted to 7 days.');
    if (dbEntry.dbUnavailable) {
      reviewReasons.push('Drug database was temporarily unavailable for verification.');
    } else if (!isVerifiedInDb) {
      reviewReasons.push('Medicine name could not be verified in RxNorm/OpenFDA.');
    }
    if (pass2Conf?.recommendHumanReview && reviewReasons.length === 0) {
      reviewReasons.push('Clinical context check recommends caregiver or pharmacist confirmation.');
    }

    const needsHumanReview = reviewReasons.length > 0;

    // Shape candidates cleanly for the UI (deduplicated, preserving verified metadata)
    const candidates = candidateRecords.map((c) => ({
      name: c.queriedName,
      normalizedName: c.normalizedName || c.queriedName,
      source: c.source || 'none',
      rxcui: c.rxcui || '',
      genericName: c.genericName || '',
      pharmacologicClass: c.pharmacologicClass || '',
      indicationSnippet: c.indicationSnippet || '',
      verified: Boolean(c.verified),
      matchReason:
        finalName.toLowerCase() === String(c.queriedName || '').toLowerCase() && reasoningText
          ? reasoningText
          : '',
    }));

    const verificationStatus = dbEntry.dbUnavailable
      ? 'unavailable'
      : isVerifiedInDb
      ? 'verified'
      : 'unverified';

    const verification = {
      status: verificationStatus,
      rxcui: matchedDb?.rxcui || '',
      genericName: matchedDb?.genericName || '',
      pharmacologicClass: matchedDb?.pharmacologicClass || '',
      indicationSnippet: matchedDb?.indicationSnippet || '',
      matchReason: reasoningText,
      dbChecked: !dbEntry.dbUnavailable,
    };

    const normalizedMed = {
      id: `med_ai_${stamp}_${idx}`,
      // Frontend-compatible schedule fields
      name: finalName,
      rawWrittenText: String(m?.rawWrittenText || rawName).trim(),
      // Explicit 3-stage verification fields
      raw_name: rawName,
      candidate_guesses: candidateGuesses,
      confirmed_name: finalName,
      verification_source: verificationSource,
      reasoning: reasoningText,
      confidence_score: confidenceScore,
      // Dosage & schedule fields
      strength: normalizeStrength(m?.strength),
      form,
      doseAmount: baseDose,
      doseText: '',
      slots,
      isPRN,
      frequencyCode: isPRN ? 'SOS' : slotsToDashCode(slots),
      frequencyLabel: isPRN ? 'As needed' : describeSlots(slots),
      mealRelation,
      durationDays,
      durationInferred,
      notes: String(m?.notes || '').trim(),
      confidence: needsHumanReview && confidenceScore < 60 ? 'low' : classifyConfidenceBand(confidenceScore),
      confidenceScore,
      needs_human_review: needsHumanReview,
      reviewReasons,
      fieldUncertainty,
      candidates,
      verification,
    };

    normalizedMed.doseText = sanitizeDoseText(m?.doseText, baseDose, normalizedMed);
    return normalizedMed;
  });

  const deterministicWarnings = detectDeterministicDuplicates(medications);
  const safetyWarnings = mergeSafetyWarnings(deterministicWarnings, pass2Data?.safetyWarnings);

  return {
    metadata,
    medications,
    safetyWarnings,
    disclaimer: STATIC_DISCLAIMER,
  };
}
