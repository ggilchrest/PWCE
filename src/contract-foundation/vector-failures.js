import { integrityValue } from "./contract-foundation.js";
import { validateEnvelope } from "./envelope-validator.js";

export function vectorFailures(vectors) {
  const failures = [];
  for (const vector of vectors) {
    const envelopeErrors = validateEnvelope(vector.record);
    const envelopeValid = envelopeErrors.length === 0;
    const integrityValid = integrityValue(vector.record) === vector.record.integrity.value;
    if (envelopeValid !== vector.expectedEnvelopeValid) failures.push(`${vector.id}: expected envelope ${vector.expectedEnvelopeValid}, got ${envelopeValid} (${envelopeErrors.join("; ")})`);
    if (integrityValid !== vector.expectedIntegrityValid) failures.push(`${vector.id}: expected integrity ${vector.expectedIntegrityValid}, got ${integrityValid}`);
  }
  return failures;
}
