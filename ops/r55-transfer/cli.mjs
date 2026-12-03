// Deliberately not executable and not connected to package scripts, app routers or startup.
import { pathToFileURL } from 'node:url';
import { runOperation, GuardError } from './core.mjs';
import { CLOCK, preparedFixture, makeRequest, makeGates } from './synthetic-fixture.mjs';

export function parseArgs(args) {
  const allowed = new Set(['--fixture', '--transfer', '--delist-w', '--inverse', '--simulate-commit', '--help']);
  const values = {};
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (!allowed.has(key) || key in values) throw new GuardError('UNKNOWN_OR_REPEATED_OPTION');
    if (['--fixture', '--transfer', '--inverse'].includes(key)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new GuardError('OPTION_VALUE_REQUIRED');
      values[key] = value;
    } else values[key] = true;
  }
  if (values['--help'] && Object.keys(values).length === 1) return { help: true };
  if (!['baseline', 'after-410', 'after-413', 'after-061', 'after-delist'].includes(values['--fixture'])) throw new GuardError('SYNTHETIC_FIXTURE_REQUIRED');
  if (['--transfer', '--delist-w', '--inverse'].filter(key => key in values).length !== 1) throw new GuardError('EXACTLY_ONE_OPERATION');
  if (values['--help']) throw new GuardError('HELP_EXCLUSIVE');
  return values;
}
export async function main(args) {
  try {
    const options = parseArgs(args);
    if (options.help) {
      console.log('Offline synthetic transfer rehearsal only. Default: dry run. No external file, DB, URI, environment or network inputs.\nnode ops/r55-transfer/cli.mjs --fixture baseline --transfer DIC-410\nExclusive operations: --transfer CODE | --delist-w | --inverse SYNTHETIC_RECEIPT_ID\nOptional --simulate-commit changes ephemeral memory only; it exits without persisting anything.');
      return 0;
    }
    const { store, issuers } = await preparedFixture(options['--fixture']);
    const state = store.snapshot();
    const request = options['--transfer'] ? makeRequest(state, 'transfer', options['--transfer']) : options['--delist-w'] ? makeRequest(state, 'delist') : makeRequest(state, 'inverse', options['--inverse']);
    const result = await runOperation(store, request, { trust: issuers.trust, attestations: makeGates(state, request, issuers), now: CLOCK, commit: options['--simulate-commit'] === true });
    console.log(JSON.stringify({ environment: 'synthetic-only', ...result }));
    return 0;
  } catch (error) {
    // No stack, route payload, private key or record dumping on any failure.
    console.error(JSON.stringify({ status: 'refused', code: error instanceof GuardError ? error.code : 'OFFLINE_OPERATION_FAILED' }));
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
