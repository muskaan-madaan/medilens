/**
 * Stage 2 Service: Online Drug Database Verification (services/drugLookup.mjs)
 *
 * Queries two free, public, no-API-key medical databases for each medicine's
 * `raw_name` and up to 3 `candidate_guesses` returned by Gemini Vision (Stage 1):
 *   1. NIH RxNorm REST API (approximateTerm) — confirms real active drugs and
 *      resolves their standardized RxCUI.
 *   2. OpenFDA Drug Label API — retrieves the generic active ingredient,
 *      pharmacologic class, and approved medical indications / OTC purpose text.
 *
 * Resilience & Privacy:
 * - Only generic/candidate drug names leave the server (zero PHI, zero images).
 * - HTTP 404 is treated as a normal "no match found" miss, not a crash.
 * - Timeouts / 5xx / network errors degrade gracefully to `unavailable: true`.
 * - Bounded 6-hour in-memory TTL cache stores only public drug records.
 */

import { CONFIG } from '../config.mjs';

const DEFAULT_CONCURRENCY = 4;
const MAX_GUESSES_PER_MED = 3; // raw_name + up to 3 candidate_guesses = max 4 unique checks
const MAX_INDICATION_CHARS = 360;

/**
 * Bounded in-memory TTL cache for public, non-PHI drug lookup records.
 */
export function createDrugCache({
  ttlMs = CONFIG.drugCacheTtlMs,
  maxEntries = CONFIG.drugCacheMaxEntries,
} = {}) {
  const store = new Map();

  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (Date.now() > entry.expiresAt) {
        store.delete(key);
        return undefined;
      }
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    },
    set(key, value) {
      if (store.has(key)) {
        store.delete(key);
      } else if (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) store.delete(oldestKey);
      }
      store.set(key, {
        value,
        expiresAt: Date.now() + ttlMs,
      });
    },
    size() {
      return store.size;
    },
    clear() {
      store.clear();
    },
  };
}

export const defaultDrugCache = createDrugCache();

function buildSignal(timeoutMs, externalSignal) {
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
 * Strip strength/form noise (e.g. "Amoxicillin 500 mg tablet" -> "Amoxicillin")
 * so OpenFDA brand/generic label searches match reliably.
 */
export function cleanDrugSearchTerm(rawTerm) {
  return String(rawTerm || '')
    .replace(/["'\\()[\]{}:;!@#$%^*]/g, ' ')
    .replace(/\b\d+(\.\d+)?\s*(mg|mcg|ug|µg|g|gm|ml|iu|%)\b/gi, ' ')
    .replace(
      /\b(tablet|tablets|tab|capsule|capsules|cap|syrup|suspension|drops|inhaler|injection|inj|cream|ointment|sachet|spray)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(text, maxChars = MAX_INDICATION_CHARS) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastSpace = sliced.lastIndexOf(' ');
  return `${(lastSpace > 80 ? sliced.slice(0, lastSpace) : sliced).trim()}…`;
}

/**
 * Query NIH RxNorm approximateTerm to confirm if a name is a real active drug.
 */
export async function lookupRxNorm(term, { config = CONFIG, fetchImpl = fetch, signal = null } = {}) {
  const query = String(term || '').trim();
  if (!query || query.length < 2) {
    return { ok: true, found: false, unavailable: false, rxcui: '', normalizedName: '', score: 0, rank: null };
  }

  const url = `${config.rxNormBaseUrl}/approximateTerm.json?term=${encodeURIComponent(query)}&maxEntries=4&option=1`;

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: buildSignal(config.drugDbTimeoutMs, signal),
    });

    if (res.status === 404) {
      return { ok: true, found: false, unavailable: false, rxcui: '', normalizedName: '', score: 0, rank: null };
    }
    if (!res.ok) {
      return { ok: false, found: false, unavailable: true, rxcui: '', normalizedName: '', score: 0, rank: null };
    }

    const json = await res.json();
    const candidates = json?.approximateGroup?.candidate;
    const valid = Array.isArray(candidates) ? candidates.filter((c) => c && c.rxcui) : [];
    if (valid.length === 0) {
      return { ok: true, found: false, unavailable: false, rxcui: '', normalizedName: '', score: 0, rank: null };
    }

    const best =
      valid.find((c) => String(c.rank) === '1' && String(c.source || '').toUpperCase() === 'RXNORM') ||
      valid.find((c) => String(c.source || '').toUpperCase() === 'RXNORM') ||
      valid[0];

    const score = Number.parseFloat(best.score);
    return {
      ok: true,
      found: true,
      unavailable: false,
      rxcui: String(best.rxcui),
      normalizedName: String(best.name || query).trim(),
      score: Number.isFinite(score) ? Math.round(score * 100) / 100 : 0,
      rank: best.rank ? Number.parseInt(best.rank, 10) : null,
    };
  } catch {
    return { ok: false, found: false, unavailable: true, rxcui: '', normalizedName: '', score: 0, rank: null };
  }
}

/**
 * Query OpenFDA Drug Label API for generic ingredient, pharmacologic class,
 * and approved medical indications/uses (`indications_and_usage` or OTC `purpose`).
 */
export async function lookupOpenFdaLabel(term, { config = CONFIG, fetchImpl = fetch, signal = null } = {}) {
  const cleaned = cleanDrugSearchTerm(term);
  if (!cleaned || cleaned.length < 2) {
    return {
      ok: true,
      found: false,
      unavailable: false,
      genericName: '',
      brandName: '',
      pharmacologicClass: '',
      indicationSnippet: '',
    };
  }

  const escaped = cleaned.replace(/"/g, '');
  const searchExpr = `openfda.generic_name:"${escaped}"+OR+openfda.brand_name:"${escaped}"`;
  const url = `${config.openFdaBaseUrl}?search=${encodeURIComponent(searchExpr).replace(/%2B/g, '+')}&limit=1`;

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: buildSignal(config.drugDbTimeoutMs, signal),
    });

    if (res.status === 404) {
      return {
        ok: true,
        found: false,
        unavailable: false,
        genericName: '',
        brandName: '',
        pharmacologicClass: '',
        indicationSnippet: '',
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        found: false,
        unavailable: true,
        genericName: '',
        brandName: '',
        pharmacologicClass: '',
        indicationSnippet: '',
      };
    }

    const json = await res.json();
    const record = Array.isArray(json?.results) ? json.results[0] : null;
    if (!record) {
      return {
        ok: true,
        found: false,
        unavailable: false,
        genericName: '',
        brandName: '',
        pharmacologicClass: '',
        indicationSnippet: '',
      };
    }

    const openfda = record.openfda || {};
    const genericName = Array.isArray(openfda.generic_name) ? String(openfda.generic_name[0] || '').trim() : '';
    const brandName = Array.isArray(openfda.brand_name) ? String(openfda.brand_name[0] || '').trim() : '';
    const pharmacologicClass = Array.isArray(openfda.pharm_class_epc)
      ? String(openfda.pharm_class_epc[0] || '').trim()
      : '';
    const rawIndication =
      (Array.isArray(record.indications_and_usage) && record.indications_and_usage[0]) ||
      (Array.isArray(record.purpose) && record.purpose[0]) ||
      '';

    return {
      ok: true,
      found: true,
      unavailable: false,
      genericName,
      brandName,
      pharmacologicClass,
      indicationSnippet: truncateText(rawIndication),
    };
  } catch {
    return {
      ok: false,
      found: false,
      unavailable: true,
      genericName: '',
      brandName: '',
      pharmacologicClass: '',
      indicationSnippet: '',
    };
  }
}

/**
 * Look up a single candidate medicine name against both RxNorm and OpenFDA in parallel.
 */
export async function verifyCandidateName(
  candidateName,
  { config = CONFIG, fetchImpl = fetch, cache = defaultDrugCache, signal = null } = {}
) {
  const queriedName = String(candidateName || '').trim();
  const cacheKey = queriedName.toLowerCase();

  if (!cacheKey) {
    return {
      record: {
        queriedName: '',
        normalizedName: '',
        verified: false,
        source: 'none',
        rxcui: '',
        rxNormScore: 0,
        genericName: '',
        brandName: '',
        pharmacologicClass: '',
        indicationSnippet: '',
      },
      cacheHit: false,
      rxNormLookups: 0,
      openFdaLookups: 0,
      unavailable: false,
    };
  }

  if (cache) {
    const cached = cache.get(cacheKey);
    if (cached) {
      return {
        record: { ...cached, queriedName },
        cacheHit: true,
        rxNormLookups: 0,
        openFdaLookups: 0,
        unavailable: false,
      };
    }
  }

  const [rx, fda] = await Promise.all([
    lookupRxNorm(queriedName, { config, fetchImpl, signal }),
    lookupOpenFdaLabel(queriedName, { config, fetchImpl, signal }),
  ]);

  let fdaResult = fda;
  let openFdaLookups = 1;

  // Follow-up OpenFDA lookup using the RxNorm-normalized name if the raw candidate missed
  if (!fdaResult.found && !fdaResult.unavailable && rx.found && rx.normalizedName) {
    const rxClean = cleanDrugSearchTerm(rx.normalizedName);
    const origClean = cleanDrugSearchTerm(queriedName);
    if (rxClean && rxClean.toLowerCase() !== origClean.toLowerCase()) {
      fdaResult = await lookupOpenFdaLabel(rxClean, { config, fetchImpl, signal });
      openFdaLookups += 1;
    }
  }

  const verified = Boolean(rx.found || fdaResult.found);
  const source =
    rx.found && fdaResult.found
      ? 'rxnorm+openfda'
      : rx.found
      ? 'rxnorm'
      : fdaResult.found
      ? 'openfda'
      : 'none';

  const record = {
    queriedName,
    normalizedName: rx.normalizedName || fdaResult.brandName || fdaResult.genericName || queriedName,
    verified,
    source,
    rxcui: rx.rxcui || '',
    rxNormScore: rx.score || 0,
    genericName: fdaResult.genericName || '',
    brandName: fdaResult.brandName || '',
    pharmacologicClass: fdaResult.pharmacologicClass || '',
    indicationSnippet: fdaResult.indicationSnippet || '',
  };

  const anyUnavailable = rx.unavailable && fdaResult.unavailable;
  const partialUnavailable = rx.unavailable || fdaResult.unavailable;
  if (cache && !partialUnavailable) {
    cache.set(cacheKey, record);
  }

  return {
    record,
    cacheHit: false,
    rxNormLookups: 1,
    openFdaLookups,
    unavailable: anyUnavailable,
  };
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/**
 * Collect `raw_name` + up to 3 `candidate_guesses` per medication (deduplicated).
 */
function collectSearchTermsForMed(med) {
  const seen = new Set();
  const out = [];
  const guesses = Array.isArray(med?.candidate_guesses)
    ? med.candidate_guesses
    : Array.isArray(med?.candidates)
    ? med.candidates
    : [];
  const rawList = [med?.raw_name, med?.name, ...guesses.slice(0, MAX_GUESSES_PER_MED)];

  for (const raw of rawList) {
    const clean = String(raw || '').trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_GUESSES_PER_MED + 1) break;
  }
  return out;
}

/**
 * Main Stage 2 entry point: verifies `raw_name` and `candidate_guesses` for every
 * medication returned by Gemini Vision Stage 1.
 */
export async function verifyMedicationCandidates(
  medications,
  { config = CONFIG, fetchImpl = fetch, cache = defaultDrugCache, signal = null } = {}
) {
  const meds = Array.isArray(medications) ? medications : [];
  const termsByMed = meds.map((m) => collectSearchTermsForMed(m));

  const uniqueNames = [];
  const seenUnique = new Set();
  for (const list of termsByMed) {
    for (const name of list) {
      const key = name.toLowerCase();
      if (!seenUnique.has(key)) {
        seenUnique.add(key);
        uniqueNames.push(name);
      }
    }
  }

  let rxNormLookups = 0;
  let openFdaLookups = 0;
  let cacheHits = 0;
  let unavailableCount = 0;

  const lookupByKey = new Map();
  await mapWithConcurrency(uniqueNames, DEFAULT_CONCURRENCY, async (name) => {
    const outcome = await verifyCandidateName(name, { config, fetchImpl, cache, signal });
    rxNormLookups += outcome.rxNormLookups;
    openFdaLookups += outcome.openFdaLookups;
    if (outcome.cacheHit) cacheHits += 1;
    if (outcome.unavailable) unavailableCount += 1;
    lookupByKey.set(name.toLowerCase(), outcome);
  });

  const dbLookupsByIndex = new Map();
  termsByMed.forEach((list, idx) => {
    const records = [];
    let anyUnavailable = false;
    let anyVerified = false;
    for (const name of list) {
      const outcome = lookupByKey.get(name.toLowerCase());
      if (!outcome) continue;
      records.push(outcome.record);
      if (outcome.unavailable) anyUnavailable = true;
      if (outcome.record.verified) anyVerified = true;
    }
    dbLookupsByIndex.set(idx, {
      records,
      dbUnavailable: anyUnavailable && !anyVerified,
    });
  });

  return {
    dbLookupsByIndex,
    stats: {
      uniqueCandidatesChecked: uniqueNames.length,
      rxNormLookups,
      openFdaLookups,
      cacheHits,
      dbUnavailableCount: unavailableCount,
    },
  };
}
