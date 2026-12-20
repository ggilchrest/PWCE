import { readFile, writeFile } from 'node:fs/promises';

// Existing opt-in generator publication: check by default, write only on --write.
export async function writeOrCheckGenerated(outputs, identity) {
  let matches = true;
  for (const [path, value] of outputs) {
    if (process.argv.includes('--write')) await writeFile(path, value);
    else if (await readFile(path, 'utf8').catch(() => '') !== value) matches = false;
  }
  console.log(JSON.stringify({ ...identity, byteIdentical: matches }));
  if (!matches) process.exitCode = 1;
}
