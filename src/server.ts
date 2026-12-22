// The entry of the n8c server binary (`npm run build:server`): `deno compile` runs this file,
// where the npm entry's check of process.argv[1] against its own path does not hold. Only Deno
// starts the CLI here, so importing the module (test/coverage-all-modules.test.ts) runs nothing.
import { runCli } from './cli.ts';

if ('Deno' in globalThis) await runCli(process.argv);
