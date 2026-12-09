import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
test('independent POC corpus reaches the shipped HTTP adapter and registered client', () => {
  const env = {...process.env};
  for (const key of Object.keys(env)) if (key.startsWith('URIM_CONFORMANCE_')) delete env[key];
  execFileSync(process.execPath,[fileURLToPath(new URL('../../conformance/node.mjs',import.meta.url))],{env,stdio:'pipe'});
});
