#!/usr/bin/env node
// OFFLINE ONLY: bundled fixtures, no external files, DB, URL, credentials or env selection.
import { runStandalone, SnapshotStandaloneStore } from './standalone-companion.mjs';
import { CLOCK, makeRequest, preparedStandalone, standaloneProof } from './standalone-fixture.mjs';
const allowed = new Set(['--fixture', '--transfer', '--delist-w', '--inverse', '--simulate', '--crash-at', '--help']);
const valued = new Set(['--fixture', '--transfer', '--inverse', '--crash-at']);
const crashPoints = new Set(['prepare:before', 'prepare:after', 'verify:before', 'verify:after', 'release:before', 'release:after', ...Array.from({ length: 3 }, (_, index) => ['intent', 'leg', 'ack'].flatMap(kind => [`${kind}-${index}:before`, `${kind}-${index}:after`])).flat()]);
async function main() {
  const args = process.argv.slice(2); const options = {};
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (!allowed.has(key) || Object.hasOwn(options, key)) throw new Error('OFFLINE_ARGUMENT_REJECTED');
    if (valued.has(key)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('OFFLINE_ARGUMENT_REJECTED');
      options[key] = value;
    } else options[key] = true;
  }
  if (options['--help']) {
    if (args.length !== 1) throw new Error('OFFLINE_ARGUMENT_REJECTED');
    console.log('Synthetic snapshot/restartable companion ONLY. No production execution path.\nnode ops/r55-transfer/standalone-cli.mjs --fixture baseline --transfer DIC-410\nExactly one: --transfer CODE | --delist-w | --inverse SYNTHETIC_RECEIPT\nDefault: detached dry run. --simulate permits ephemeral fixture writes.\nOptional --crash-at leg-0:after (requires --simulate) serializes and restarts the same fake.\nNo external input/output file, DB, URI, credential, provider, environment or network adapter.');
    return;
  }
  if (['--transfer', '--delist-w', '--inverse'].filter(key => key in options).length !== 1 || !options['--fixture']) throw new Error('OFFLINE_EXACTLY_ONE_OPERATION');
  if (options['--transfer'] && !['DIC-410', 'DIC-413', 'WAS-061'].includes(options['--transfer'])) throw new Error('OFFLINE_ARGUMENT_REJECTED');
  if (options['--inverse'] && !/^synthetic-standalone-[0-3]$/.test(options['--inverse'])) throw new Error('OFFLINE_ARGUMENT_REJECTED');
  if (options['--crash-at'] && (!options['--simulate'] || !crashPoints.has(options['--crash-at']))) throw new Error('OFFLINE_ARGUMENT_REJECTED');
  const { store, issuers } = await preparedStandalone(options['--fixture']);
  const request = options['--transfer'] ? makeRequest(store.state(), 'transfer', options['--transfer'], 'synthetic-cli-transfer') : options['--delist-w'] ? makeRequest(store.state(), 'delist', null, 'synthetic-cli-delist') : makeRequest(store.state(), 'inverse', options['--inverse'], 'synthetic-cli-inverse');
  const proof = await standaloneProof(store, request, issuers);
  const clock = { proof, trust: issuers.trust, now: CLOCK };
  // Default also exercises the actual machine, but only on a detached copy.
  let working = options['--simulate'] ? store : new SnapshotStandaloneStore(store.snapshot());
  let interrupted = false;
  let result;
  try {
    result = await runStandalone(working, request, { ...clock, checkpoint: name => { if (name === options['--crash-at']) { interrupted = true; throw new Error('SYNTHETIC_CRASH'); } } });
  } catch (error) {
    if (error.message !== 'SYNTHETIC_CRASH') throw error;
    working = new SnapshotStandaloneStore(JSON.parse(JSON.stringify(working.snapshot())));
    result = await runStandalone(working, request, clock);
  }
  if (options['--crash-at'] && !interrupted) throw new Error('OFFLINE_CRASH_POINT_NOT_REACHED');
  console.log(JSON.stringify({ ...result, dryRun: !options['--simulate'], restartedSnapshotFake: interrupted, productionFenceProven: false, productionExecutionPermitted: false }));
}
main().catch(error => { console.error(error.code ?? error.message); process.exitCode = 1; });
