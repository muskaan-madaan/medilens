import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createDrugCache,
  cleanDrugSearchTerm,
  verifyCandidateName,
  verifyMedicationCandidates,
} from '../services/drugLookup.mjs';

const TEST_CONFIG = {
  rxNormBaseUrl: 'https://rxnorm.test/REST',
  openFdaBaseUrl: 'https://openfda.test/drug/label.json',
  drugDbTimeoutMs: 2000,
};

function makeJsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('cleanDrugSearchTerm strips strengths and dosage forms cleanly', () => {
  assert.equal(cleanDrugSearchTerm('Amoxicillin 500 mg capsule'), 'Amoxicillin');
  assert.equal(cleanDrugSearchTerm('Pantoprazole 40mg Tablet'), 'Pantoprazole');
});

test('verifyCandidateName queries RxNorm + OpenFDA and caches verified results', async () => {
  const cache = createDrugCache({ ttlMs: 60000, maxEntries: 50 });
  let calls = 0;

  const mockFetch = async (url) => {
    calls += 1;
    if (url.includes('rxnorm.test')) {
      return makeJsonResponse({
        approximateGroup: {
          candidate: [
            { rxcui: '723', name: 'amoxicillin', score: '18.5', rank: '1', source: 'RXNORM' },
          ],
        },
      });
    }
    if (url.includes('openfda.test')) {
      return makeJsonResponse({
        results: [
          {
            openfda: {
              generic_name: ['AMOXICILLIN'],
              brand_name: ['AMOXIL'],
              pharm_class_epc: ['Penicillin-class Antibacterial'],
            },
            indications_and_usage: ['Indicated for bacterial infections of the respiratory tract.'],
          },
        ],
      });
    }
    return makeJsonResponse({}, 404);
  };

  const first = await verifyCandidateName('Amoxil 500mg', {
    config: TEST_CONFIG,
    fetchImpl: mockFetch,
    cache,
  });
  assert.equal(first.record.verified, true);
  assert.equal(first.record.source, 'rxnorm+openfda');
  assert.equal(first.record.rxcui, '723');
  assert.equal(first.record.genericName, 'AMOXICILLIN');
  assert.equal(first.cacheHit, false);
  assert.equal(calls, 2);

  // Second call hits cache with zero extra network calls
  const second = await verifyCandidateName('Amoxil 500mg', {
    config: TEST_CONFIG,
    fetchImpl: mockFetch,
    cache,
  });
  assert.equal(second.cacheHit, true);
  assert.equal(calls, 2);
});

test('verifyCandidateName treats 404 as miss and network errors as unavailable without caching outages', async () => {
  const cache = createDrugCache({ ttlMs: 60000, maxEntries: 50 });

  const notFoundFetch = async () => makeJsonResponse({ error: { code: 'NOT_FOUND' } }, 404);
  const miss = await verifyCandidateName('NoSuchDrugXYZ', {
    config: TEST_CONFIG,
    fetchImpl: notFoundFetch,
    cache,
  });
  assert.equal(miss.record.verified, false);
  assert.equal(miss.record.source, 'none');
  assert.equal(miss.unavailable, false);
  assert.equal(cache.size(), 1);

  const failingFetch = async () => {
    throw new Error('network down');
  };
  const outage = await verifyCandidateName('TemporaryFailDrug', {
    config: TEST_CONFIG,
    fetchImpl: failingFetch,
    cache,
  });
  assert.equal(outage.record.verified, false);
  assert.equal(outage.unavailable, true);
  // Outage should NOT be cached
  assert.equal(cache.size(), 1);
});

test('verifyMedicationCandidates deduplicates shared guesses across medications', async () => {
  const cache = createDrugCache({ ttlMs: 60000, maxEntries: 50 });
  const queriedUrls = [];

  const mockFetch = async (url) => {
    queriedUrls.push(url);
    return makeJsonResponse({}, 404);
  };

  const { dbLookupsByIndex, stats } = await verifyMedicationCandidates(
    [
      { raw_name: 'Amox', candidate_guesses: ['Amoxicillin', 'Azithromycin'] },
      { raw_name: 'Amoxicillin', candidate_guesses: ['Amoxicillin'] },
    ],
    { config: TEST_CONFIG, fetchImpl: mockFetch, cache }
  );

  assert.equal(stats.uniqueCandidatesChecked, 3);
  assert.equal(dbLookupsByIndex.get(0).records.length, 3);
  assert.equal(dbLookupsByIndex.get(1).records.length, 1);
});
