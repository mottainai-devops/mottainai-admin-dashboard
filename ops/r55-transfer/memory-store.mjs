import { digest, GuardError } from './core.mjs';

/** Synthetic-only store. No driver, URI, environment lookup, network or disk persistence. */
export class OfflineMemoryStore {
  #state;
  #generation = 0;
  #topology;
  constructor(state, { topology = 'replicaSet' } = {}) {
    if (state?.environment !== 'r55-synthetic-only') throw new GuardError('SYNTHETIC_ONLY');
    this.#state = structuredClone(state);
    this.#topology = topology;
  }
  snapshot() { return structuredClone(this.#state); }
  async transaction({ commit = false }, fn) {
    // A future Mongo adapter MUST reject standalone/unknown topology and unavailable transactions.
    if (!['replicaSet', 'sharded'].includes(this.#topology)) throw new GuardError('TRANSACTIONS_REQUIRED');
    const generation = this.#generation;
    const draft = this.snapshot();
    const tx = {
      state: draft,
      casCompany: (id, expectedDigest, mutate) => {
        const company = draft.companies.find(item => item.id === id);
        if (!company || digest(company) !== expectedDigest) throw new GuardError('CAS_CONFLICT');
        mutate(company); // Targeted membership/active mutation, never replace a company document.
        company.version += 1;
      },
    };
    const result = await fn(tx);
    // Global generation is the synthetic uniqueness/scope fence, including phantom inserts.
    // Never retry automatically: fresh attestations and owner approval are required on conflict.
    if (generation !== this.#generation) throw new GuardError('CONCURRENT_STATE_CHANGE');
    if (commit) {
      this.#state = draft;
      this.#generation += 1;
    }
    return result;
  }
}
