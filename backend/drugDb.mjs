/**
 * Compatibility re-export of backend/services/drugLookup.mjs.
 * Keeps a single source of truth for RxNorm + OpenFDA lookup logic.
 */

export {
  createDrugCache,
  defaultDrugCache,
  cleanDrugSearchTerm,
  lookupRxNorm,
  lookupOpenFdaLabel,
  verifyCandidateName,
  verifyMedicationCandidates,
} from './services/drugLookup.mjs';
