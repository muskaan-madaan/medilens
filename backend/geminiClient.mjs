/**
 * Server-side Gemini Vision & Clinical Reasoning client.
 *
 * All prompts and JSON schemas live strictly here so clients cannot tamper with
 * extraction instructions or bypass safety gates.
 *
 * Two passes:
 *   Pass 1 (Multimodal Vision): Image quality / prescription gate, metadata,
 *     clinical context (diagnosis/symptoms), medications, raw handwriting text,
 *     2-3 candidate medicine guesses, and per-field uncertainty flags.
 *   Pass 2 (De-identified Text): Cross-checks RxNorm/OpenFDA verified drug
 *     indications against the extracted diagnosis/symptoms (NO image, NO PHI)
 *     to confirm the most likely medicine name and flag duplicate ingredients
 *     or obvious drug interactions.
 */

import { CONFIG } from './config.mjs';
import { createHttpError } from './httpUtils.mjs';

export const PASS1_EXTRACTION_PROMPT = `You are a careful clinical pharmacy assistant helping older adults and caregivers turn a doctor's prescription photograph into a clear medication schedule.

STEP A — IMAGE QUALITY & DOCUMENT CHECK (mandatory first):
- Determine whether the image is actually a medical prescription (handwritten or printed). Set "isPrescription" to false for receipts, ID cards, random objects, memes, blank pages, or non-prescription documents.
- Assess legibility as "imageQuality":
  - "clear": crisp and legible
  - "partial": some areas readable, some cut off or messy
  - "blurry": severely out of focus, dark, or motion-blurred
  - "unreadable": impossible to safely read any medicine line
- If "isPrescription" is false OR "imageQuality" is "unreadable" (or "blurry" with no safely legible medicine), write a brief, helpful "rejectionReason" telling the user what to fix.

STEP B — CONTEXT & MEDICATION EXTRACTION (only if readable prescription):
- Extract prescription metadata: doctorName, patientName, date, diagnosis.
- Also extract de-identified clinical context clues visible on the prescription:
  - "symptoms": short array of symptoms/complaints written (e.g. ["fever", "cough", "chest burning"])
  - "specialtyHint": optional short specialty/clinic hint if visible (e.g. "Cardiology", "ENT", "General Physician")
- For EVERY visible medicine:
  - "raw_name": the medicine name exactly as it reads on the paper (e.g. "Amox", "Pan-D", or your best literal reading of messy ink).
  - "rawWrittenText": transcribe the full messy line literally as closely as possible (e.g. "Amox 500 1-0-1 x5d").
  - "name": your best single reading of the medicine name.
  - "candidate_guesses": ALWAYS provide up to 3 plausible drug name guesses ordered from most to least likely when handwriting is unclear or abbreviated (at least 1).
    * Include visually or phonetically similar REAL medicine names.
    * If the medicine appears to be a regional brand name (e.g. Dolo, Pan, Crocin, Augmentin), include the generic active ingredient name too (e.g. "Paracetamol", "Acetaminophen", "Pantoprazole", "Amoxicillin Clavulanate") so the drug database can verify it.
  - "strength": e.g. "500 mg", "40 mg", "5 ml".
  - "form": exact enum value.
  - "doseText": ONLY a short quantity + unit (e.g. "1 tablet", "2 tablets", "1/2 tablet", "5 ml", "2 puffs"). NEVER put meal instructions, SOS/PRN, or notes inside "doseText".
  - "slots": numeric dose quantities:
    * OD / once daily morning -> morning: 1
    * BD / BID / 1-0-1 -> morning: 1, night: 1
    * TDS / TID / 1-1-1 / q8h -> morning: 1, afternoon: 1, night: 1
    * QID / 1-1-1-1 / q6h -> morning: 1, afternoon: 1, evening: 1, night: 1
    * HS / bedtime / 0-0-1 bedtime -> bedtime: 1
    * SOS / PRN / as needed only -> isPRN: true and all slots: 0
  - "mealRelation": one of "empty_stomach", "before_food", "with_food", "after_food", "any".
  - "durationDays": integer 1-365. If omitted on the prescription, set durationDays to 7 AND durationInferred to true; otherwise durationInferred to false.
  - "confidence": honest integer 0-100 reflecting how clearly this medicine line is readable (be conservative with cursive handwriting).
  - "fieldUncertainty": set each boolean to true if that specific field is ambiguous, smudged, partially cut off, or inferred:
    * name, strength, dose, timing, duration
  - "notes": concise note of what to double-check (do not repeat standard meal labels).

Never invent medicines that are not visible in the photograph.`;

export const PASS1_SCHEMA = {
  type: 'OBJECT',
  properties: {
    isPrescription: { type: 'BOOLEAN' },
    imageQuality: {
      type: 'STRING',
      enum: ['clear', 'partial', 'blurry', 'unreadable'],
    },
    rejectionReason: { type: 'STRING' },
    metadata: {
      type: 'OBJECT',
      properties: {
        doctorName: { type: 'STRING' },
        patientName: { type: 'STRING' },
        date: { type: 'STRING' },
        diagnosis: { type: 'STRING' },
        symptoms: {
          type: 'ARRAY',
          items: { type: 'STRING' },
        },
        specialtyHint: { type: 'STRING' },
      },
      required: ['doctorName', 'patientName', 'date', 'diagnosis'],
    },
    medications: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          raw_name: { type: 'STRING' },
          rawWrittenText: { type: 'STRING' },
          name: { type: 'STRING' },
          candidate_guesses: {
            type: 'ARRAY',
            items: { type: 'STRING' },
          },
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
          confidence: { type: 'INTEGER' },
          fieldUncertainty: {
            type: 'OBJECT',
            properties: {
              name: { type: 'BOOLEAN' },
              strength: { type: 'BOOLEAN' },
              dose: { type: 'BOOLEAN' },
              timing: { type: 'BOOLEAN' },
              duration: { type: 'BOOLEAN' },
            },
            required: ['name', 'strength', 'dose', 'timing', 'duration'],
          },
        },
        required: [
          'raw_name',
          'name',
          'candidate_guesses',
          'form',
          'slots',
          'isPRN',
          'mealRelation',
          'durationDays',
          'confidence',
          'fieldUncertainty',
        ],
      },
    },
  },
  required: ['isPrescription', 'imageQuality', 'metadata', 'medications'],
};

export const PASS2_CONFIRMATION_PROMPT = `You are a clinical pharmacist double-checking messy handwritten prescription readings against verified drug database entries (NIH RxNorm / OpenFDA).

You receive ONLY de-identified clinical context (diagnosis, symptoms, clinic specialty hint) and, for each medication line, the raw handwritten text, strength/form clue, draft name, and candidate drug records with their verified generic names and approved indications.

For each medication item:
1. Pick the SINGLE most likely medicine name as "confirmed_name" (preferring candidates verified in RxNorm/OpenFDA whose approved indications match the prescription's diagnosis, symptoms, strength, and form).
2. If NO candidate is verified OR indications conflict with the diagnosis/symptoms OR two candidates remain equally plausible, DO NOT force certainty: set "recommendHumanReview" to true and keep "confidence_score" conservative (< 80).
3. Write a concise 1-sentence plain-language "reasoning" note explaining why it matched (e.g. "Verified antibiotic matching the written strength and respiratory infection diagnosis.").
4. Set "uncertainName" and "uncertainStrength" honestly.

Then review the final medication list for OBVIOUS safety concerns only:
- "duplicate_ingredient": two items containing the same active ingredient (e.g. two Acetaminophen/Paracetamol brands, or two NSAIDs).
- "potential_interaction": well-known major interactions (e.g. Warfarin + Aspirin/NSAID, duplicate sedatives).
- "dosage_alert": clearly unusual single dose or strength mismatch (e.g. Paracetamol 5000 mg).
Keep every warning concise, non-alarmist, and advise confirming with a pharmacist or doctor.`;

export const PASS2_SCHEMA = {
  type: 'OBJECT',
  properties: {
    confirmations: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          index: { type: 'INTEGER' },
          confirmed_name: { type: 'STRING' },
          confidence_score: { type: 'INTEGER' },
          reasoning: { type: 'STRING' },
          uncertainName: { type: 'BOOLEAN' },
          uncertainStrength: { type: 'BOOLEAN' },
          recommendHumanReview: { type: 'BOOLEAN' },
        },
        required: [
          'index',
          'confirmed_name',
          'confidence_score',
          'reasoning',
          'uncertainName',
          'uncertainStrength',
          'recommendHumanReview',
        ],
      },
    },
    safetyWarnings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          type: {
            type: 'STRING',
            enum: ['duplicate_ingredient', 'potential_interaction', 'dosage_alert', 'general_caution'],
          },
          severity: {
            type: 'STRING',
            enum: ['high', 'medium', 'low'],
          },
          medications: {
            type: 'ARRAY',
            items: { type: 'STRING' },
          },
          message: { type: 'STRING' },
        },
        required: ['type', 'severity', 'medications', 'message'],
      },
    },
  },
  required: ['confirmations', 'safetyWarnings'],
};

/**
 * Strip optional markdown code fences and parse the outer JSON object returned by Gemini.
 */
export function parseJsonFromModelText(text) {
  const cleaned = String(text || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    throw createHttpError(
      502,
      'The prescription reader returned an unexpected format. Please try again.',
      'MODEL_INVALID_JSON'
    );
  }
  try {
    return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  } catch {
    throw createHttpError(
      502,
      'Could not parse the structured reading from the prescription reader. Please try again.',
      'MODEL_JSON_PARSE_ERROR'
    );
  }
}

function buildCombinedSignal(timeoutMs, externalSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal.reason || timeoutSignal.reason);
  timeoutSignal.addEventListener('abort', onAbort, { once: true });
  externalSignal.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

/**
 * Execute a structured-output Gemini generateContent call with model fallback.
 */
export async function callGemini({
  contents,
  responseSchema,
  temperature = 0.1,
  config = CONFIG,
  fetchImpl = fetch,
  signal = null,
}) {
  const apiKey = config.geminiApiKey;
  if (!apiKey) {
    throw createHttpError(
      500,
      'Server GEMINI_API_KEY is not configured. Add it to backend/.env and restart the server.',
      'MISSING_API_KEY'
    );
  }

  const requestBody = JSON.stringify({
    contents,
    generationConfig: {
      temperature,
      responseMimeType: 'application/json',
      ...(responseSchema ? { responseSchema } : {}),
    },
  });

  const modelsToTry = config.fallbackModels;
  let lastStatus = 502;
  let lastMessage = 'Could not reach Gemini API.';
  let lastCode = 'UPSTREAM_GEMINI_ERROR';

  for (const model of modelsToTry) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const upstream = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
        signal: buildCombinedSignal(config.geminiTimeoutMs, signal),
      });

      const rawText = await upstream.text();
      if (upstream.ok) {
        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw createHttpError(502, 'Invalid JSON received from Gemini API.', 'UPSTREAM_INVALID_JSON');
        }
        const text = parsed?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        return { text, modelUsed: model };
      }

      lastStatus = upstream.status;
      try {
        const errJson = JSON.parse(rawText);
        lastMessage = errJson?.error?.message || rawText;
      } catch {
        lastMessage = rawText;
      }

      if (upstream.status === 429) {
        lastCode = 'GEMINI_RATE_LIMITED';
        continue;
      }
      if (upstream.status === 404 || upstream.status === 503) {
        lastCode = 'GEMINI_MODEL_UNAVAILABLE';
        continue;
      }

      throw createHttpError(upstream.status, `Gemini API error: ${lastMessage}`, lastCode);
    } catch (err) {
      if (err?.statusCode) throw err;
      if (signal?.aborted) {
        throw createHttpError(499, 'Analysis request was cancelled by the client.', 'CLIENT_ABORTED');
      }
      if (err?.name === 'TimeoutError') {
        lastStatus = 504;
        lastCode = 'GEMINI_TIMEOUT';
        lastMessage = 'Gemini Vision timed out while reading the prescription.';
        continue;
      }
      lastStatus = 502;
      lastCode = 'UPSTREAM_GEMINI_ERROR';
      lastMessage = err?.message || String(err);
    }
  }

  throw createHttpError(lastStatus, lastMessage, lastCode);
}

/**
 * Pass 1: Multimodal prescription extraction + image quality gate.
 */
export async function runPass1Extraction({ mimeType, base64, config = CONFIG, fetchImpl = fetch, signal = null }) {
  const { text, modelUsed } = await callGemini({
    contents: [
      {
        parts: [
          { text: PASS1_EXTRACTION_PROMPT },
          { inline_data: { mime_type: mimeType, data: base64 } },
        ],
      },
    ],
    responseSchema: PASS1_SCHEMA,
    temperature: 0.1,
    config,
    fetchImpl,
    signal,
  });

  const data = parseJsonFromModelText(text);
  return { data, modelUsed };
}

/**
 * Pass 2: De-identified text-only confirmation against verified RxNorm/OpenFDA data
 * plus duplicate-ingredient / obvious interaction screening.
 */
export async function runPass2Confirmation({
  clinicalContext,
  medVerificationItems,
  config = CONFIG,
  fetchImpl = fetch,
  signal = null,
}) {
  const payload = {
    clinicalContext: {
      diagnosis: String(clinicalContext?.diagnosis || '').trim(),
      symptoms: Array.isArray(clinicalContext?.symptoms) ? clinicalContext.symptoms.slice(0, 12) : [],
      specialtyHint: String(clinicalContext?.specialtyHint || '').trim(),
    },
    medications: medVerificationItems,
  };

  const { text, modelUsed } = await callGemini({
    contents: [
      {
        parts: [
          { text: PASS2_CONFIRMATION_PROMPT },
          { text: `DATA TO REVIEW:\n${JSON.stringify(payload)}` },
        ],
      },
    ],
    responseSchema: PASS2_SCHEMA,
    temperature: 0.0,
    config,
    fetchImpl,
    signal,
  });

  const data = parseJsonFromModelText(text);
  return { data, modelUsed };
}
