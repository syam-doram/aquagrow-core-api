/**
 * @deprecated Duplicate paise-based Invoice schema removed in Phase 1 to eliminate
 * Mongoose model registration conflict with the active Invoice schema in db.ts.
 * Canonical runtime model remains db.ts `Invoice` (rupee amounts) until Phase 2
 * dual-field integer paise migration is approved and executed.
 */
export { Invoice } from '../db.js';
