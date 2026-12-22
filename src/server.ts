// The entry of the n8c server binary (`npm run build:server`): `deno compile` runs this file,
// where the npm entry's check of process.argv[1] against its own path does not hold.
import { runCli } from './cli.ts';

await runCli(process.argv);
