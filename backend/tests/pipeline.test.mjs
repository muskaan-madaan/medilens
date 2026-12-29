import test from 'node:test';
import assert from 'node:assert/strict';

import { runPrescriptionAnalysisPipeline } from '../analyzePipeline.mjs';
import { createDrugCache } from '../services/drugLookup.mjs';
import { createAppServer } from '../../server.mjs';

const VALID_JPEG_B64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]).toString('base64');

const BASE_CONFIG = {
  geminiApiKey: 'test-key',
  defaultModel: 'gemini-test',
  fallbackModels: ['gemini-test'],
  maxImageBytes: 10 * 1024 * 1024,
  maxBodyBytes: 15 * 1024 * 1024,
  reviewConfidenceThreshold: 80,
  drugDbTimeoutMs: 2000,
  rxNormBaseUrl: 'https://rxnorm.test/REST',
  openFdaBaseUrl: 'https://openfda.test/drug/label.json',
  rateLimitWindowMs: 60000,
  rateLimitMaxRequests: 20,
};

function makeJsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeDrugFetch() {
  return async (url) => {
    const u = decodeURIComponent(url).toLowerCase();
    if (url.includes('rxnorm.test')) {
      if (u.includes('amoxicillin')) {
        return makeJsonResponse({
          approximateGroup: {
            candidate: [{ rxcui: '723', name: 'amoxicillin', score: '20', rank: '1', source: 'RXNORM' }],
          },
        });
      }
      if (u.includes('acetaminophen') || u.includes('paracetamol') || u.includes('tylenol') || u.includes('dolo')) {
        return makeJsonResponse({
          approximateGroup: {
            candidate: [{ rxcui: '161', name: 'acetaminophen', score: '18', rank: '1', source: 'RXNORM' }],
          },
        });
      }
      return makeJsonResponse({}, 404);
    }
    if (url.includes('openfda.test')) {
      if (u.includes('amoxicillin')) {
        return makeJsonResponse({
          results: [
            {
              openfda: { generic_name: ['AMOXICILLIN'], pharm_class_epc: ['Penicillin-class Antibacterial'] },
              indications_and_usage: ['Treatment of bacterial respiratory infections.'],
            },
          ],
        });
      }
      if (u.includes('acetaminophen') || u.includes('paracetamol') || u.includes('tylenol') || u.includes('dolo')) {
        return makeJsonResponse({
          results: [
            {
              openfda: { generic_name: ['ACETAMINOPHEN'], pharm_class_epc: ['Analgesic'] },
              purpose: ['Pain reliever / fever reducer.'],
            },
          ],
        });
      }
      return makeJsonResponse({}, 404);
    }
    return makeJsonResponse({}, 404);
  };
}

test('pipeline disambiguates messy handwriting, flags <80 confidence & unverified meds, and detects duplicate generic ingredients', async () => {
  let receivedPass2Payload = null;

  const result = await runPrescriptionAnalysisPipeline({
    body: { mimeType: 'image/jpeg', base64: VALID_JPEG_B64 },
    config: BASE_CONFIG,
    cache: createDrugCache({ ttlMs: 60000, maxEntries: 50 }),
    fetchImpl: makeDrugFetch(),
    pass1Fn: async () => ({
      modelUsed: 'gemini-test',
      data: {
        isPrescription: true,
        imageQuality: 'partial',
        metadata: {
          doctorName: 'Dr. Secret Name',
          patientName: 'Private Patient',
          date: '29 Dec 2026',
          diagnosis: 'Bacterial respiratory infection with fever',
          symptoms: ['fever', 'cough'],
          specialtyHint: 'ENT',
        },
        medications: [
          {
            raw_name: 'Amox',
            rawWrittenText: 'Amox 500 1-0-1 x5d',
            name: 'Amox',
            candidate_guesses: ['Amoxicillin', 'Azithromycin'],
            strength: '500mg',
            form: 'Capsule',
            doseText: '1 capsule',
            slots: { morning: 1, afternoon: 0, evening: 0, night: 1, bedtime: 0 },
            isPRN: false,
            mealRelation: 'after_food',
            durationDays: 5,
            durationInferred: false,
            confidence: 70,
            fieldUncertainty: { name: false, strength: false, dose: false, timing: false, duration: false },
          },
          {
            raw_name: 'Dolo',
            name: 'Dolo',
            candidate_guesses: ['Acetaminophen'],
            strength: '650mg',
            form: 'Tablet',
            doseText: '1 tablet',
            slots: { morning: 1, afternoon: 0, evening: 0, night: 1, bedtime: 0 },
            isPRN: false,
            mealRelation: 'after_food',
            durationDays: 3,
            durationInferred: false,
            confidence: 90,
            fieldUncertainty: { name: false, strength: false, dose: false, timing: false, duration: false },
          },
          {
            raw_name: 'Tylenol',
            name: 'Tylenol',
            candidate_guesses: ['Acetaminophen'],
            strength: '500mg',
            form: 'Tablet',
            doseText: '1 tablet',
            slots: { morning: 0, afternoon: 0, evening: 0, night: 0, bedtime: 0 },
            isPRN: true,
            mealRelation: 'after_food',
            durationDays: 5,
            durationInferred: false,
            confidence: 88,
            fieldUncertainty: { name: false, strength: false, dose: false, timing: false, duration: false },
          },
          {
            raw_name: 'MysteryHerb',
            name: 'MysteryHerb',
            candidate_guesses: ['MysteryHerb'],
            strength: '',
            form: 'Tablet',
            doseText: '1 tablet',
            slots: { morning: 1, afternoon: 0, evening: 0, night: 0, bedtime: 0 },
            isPRN: false,
            mealRelation: 'any',
            durationDays: 7,
            durationInferred: true,
            confidence: 85,
            fieldUncertainty: { name: false, strength: false, dose: false, timing: false, duration: true },
          },
        ],
      },
    }),
    pass2Fn: async (args) => {
      receivedPass2Payload = args;
      return {
        modelUsed: 'gemini-test',
        data: {
          confirmations: [
            {
              index: 0,
              confirmed_name: 'Amoxicillin',
              confidence_score: 92,
              reasoning: 'Verified antibiotic matching the respiratory infection diagnosis.',
              uncertainName: false,
              uncertainStrength: false,
              recommendHumanReview: false,
            },
            {
              index: 1,
              confirmed_name: 'Dolo',
              confidence_score: 88,
              reasoning: 'Fever reducer matching fever symptom.',
              uncertainName: false,
              uncertainStrength: false,
              recommendHumanReview: false,
            },
            {
              index: 2,
              confirmed_name: 'Tylenol',
              confidence_score: 85,
              reasoning: 'PRN fever reducer.',
              uncertainName: false,
              uncertainStrength: false,
              recommendHumanReview: false,
            },
            {
              index: 3,
              confirmed_name: 'MysteryHerb',
              confidence_score: 82,
              reasoning: 'Could not verify in RxNorm or OpenFDA.',
              uncertainName: false,
              uncertainStrength: false,
              recommendHumanReview: false,
            },
          ],
          safetyWarnings: [],
        },
      };
    },
  });

  // Pass 2 must be strictly de-identified (no patientName or doctorName)
  const serializedPass2 = JSON.stringify(receivedPass2Payload);
  assert.equal(serializedPass2.includes('Private Patient'), false);
  assert.equal(serializedPass2.includes('Dr. Secret Name'), false);

  const [amox, dolo, tylenol, mystery] = result.medications;
  assert.equal(amox.confirmed_name, 'Amoxicillin');
  assert.equal(amox.verification_source, 'rxnorm+openfda');
  assert.equal(amox.confidence_score, 92);
  assert.equal(amox.needs_human_review, false);
  assert.match(amox.reasoning, /respiratory infection/i);

  // Unverified medication MUST require human review even when confidence_score >= 80
  assert.equal(mystery.verification_source, 'none');
  assert.equal(mystery.needs_human_review, true);

  // Deterministic duplicate active-ingredient warning (both resolve to ACETAMINOPHEN)
  assert.equal(dolo.verification.genericName, 'ACETAMINOPHEN');
  assert.equal(tylenol.verification.genericName, 'ACETAMINOPHEN');
  assert.ok(
    result.safetyWarnings.some((w) => w.type === 'duplicate_ingredient' && w.severity === 'high'),
    'Expected duplicate_ingredient warning for Acetaminophen brands'
  );
  assert.ok(result.disclaimer.length > 20);
});

test('pipeline rejects non-prescription and empty blurry images with 422 and tips', async () => {
  await assert.rejects(
    () =>
      runPrescriptionAnalysisPipeline({
        body: { mimeType: 'image/jpeg', base64: VALID_JPEG_B64 },
        config: BASE_CONFIG,
        pass1Fn: async () => ({
          modelUsed: 'gemini-test',
          data: { isPrescription: false, imageQuality: 'clear', rejectionReason: 'This looks like a grocery receipt.', metadata: {}, medications: [] },
        }),
      }),
    (err) => err.statusCode === 422 && err.code === 'NOT_PRESCRIPTION' && Array.isArray(err.tips) && err.tips.length > 0
  );

  await assert.rejects(
    () =>
      runPrescriptionAnalysisPipeline({
        body: { mimeType: 'image/jpeg', base64: VALID_JPEG_B64 },
        config: BASE_CONFIG,
        pass1Fn: async () => ({
          modelUsed: 'gemini-test',
          data: { isPrescription: true, imageQuality: 'blurry', rejectionReason: '', metadata: {}, medications: [] },
        }),
      }),
    (err) => err.statusCode === 422 && err.code === 'BLURRY_IMAGE' && Array.isArray(err.tips)
  );
});

test('pipeline degrades gracefully if Pass 2 fails', async () => {
  const result = await runPrescriptionAnalysisPipeline({
    body: { mimeType: 'image/jpeg', base64: VALID_JPEG_B64 },
    config: BASE_CONFIG,
    cache: createDrugCache({ ttlMs: 60000, maxEntries: 50 }),
    fetchImpl: makeDrugFetch(),
    pass1Fn: async () => ({
      modelUsed: 'gemini-test',
      data: {
        isPrescription: true,
        imageQuality: 'clear',
        metadata: { doctorName: '', patientName: '', date: '', diagnosis: 'Infection' },
        medications: [
          {
            raw_name: 'Amoxicillin',
            name: 'Amoxicillin',
            candidate_guesses: ['Amoxicillin'],
            strength: '500mg',
            form: 'Capsule',
            slots: { morning: 1, afternoon: 0, evening: 0, night: 1, bedtime: 0 },
            isPRN: false,
            mealRelation: 'after_food',
            durationDays: 5,
            durationInferred: false,
            confidence: 72,
            fieldUncertainty: { name: false, strength: false, dose: false, timing: false, duration: false },
          },
        ],
      },
    }),
    pass2Fn: async () => {
      throw new Error('Pass 2 temporary timeout');
    },
  });

  assert.equal(result.pipelineSummary.pass2Executed, false);
  assert.equal(result.medications.length, 1);
  // Confidence 72 < threshold 80 => needs_human_review MUST be true
  assert.equal(result.medications[0].needs_human_review, true);
});

test('HTTP server exposes /api/health, retires /api/gemini (410), and blocks /backend/.env (403)', async () => {
  const server = createAppServer({ config: BASE_CONFIG });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.reviewConfidenceThreshold, 80);

    const legacy = await fetch(`${baseUrl}/api/gemini`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(legacy.status, 410);

    const envBlocked = await fetch(`${baseUrl}/backend/.env`);
    assert.equal(envBlocked.status, 403);

    const sourceBlocked = await fetch(`${baseUrl}/backend/config.mjs`);
    assert.equal(sourceBlocked.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
