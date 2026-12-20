import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// Independent oracle: hash actual checked-in public bytes, in declared order.
export async function assertPinnedArtifacts(bundle) {
  const aggregate = createHash('sha256');
  for (const artifact of bundle.artifacts) {
    const bytes = await readFile(artifact.path);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256, artifact.path);
    aggregate.update(artifact.path).update('\0').update(bytes);
  }
  assert.equal(aggregate.digest('hex'), bundle.bundleDigest);
}
