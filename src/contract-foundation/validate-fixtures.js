import { loadFoundation, verifyManifest, profile } from "./contract-foundation.js";
import { vectorFailures } from "./vector-failures.js";

const { manifest, fixtureSet } = await loadFoundation();
const manifestResults = await verifyManifest(manifest);
const failures = [];
for (const result of manifestResults) if (!result.matches) failures.push(`manifest digest mismatch: ${result.path}`);
failures.push(...vectorFailures(fixtureSet.vectors));
const summary = { tier: profile.firstTier, profile: `${profile.artifactIdentifier}@${profile.version}`, fixtureCount: fixtureSet.vectors.length, manifestChecks: manifestResults.length, failures };
console.log(JSON.stringify(summary, null, 2));
if (failures.length) process.exitCode = 1;
