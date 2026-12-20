import { canonicalize } from '../contract-foundation/canonical-json.js';

export function reduceObservationTies(relevant, latestOnly = false) {
  // Resolve the time before canonicalization, avoiding all historical values
  // for the selected path. SQLite has already selected latest-time rows by index.
  const time = latestOnly ? relevant[0]?.eventTime : relevant.reduce((latest, candidate) => candidate.eventTime > latest ? candidate.eventTime : latest, '');
  const groups = new Map();
  let selected;
  for (const candidate of relevant) {
    if (candidate.eventTime !== time) continue;
    selected = candidate;
    groups.set(canonicalize(candidate.payload.value), candidate);
  }
  return { selected, values: groups };
}
