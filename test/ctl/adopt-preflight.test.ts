import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "./helpers/assert.ts";
import { DEFAULT_CONFIG_PATH } from "../../src/ctl/core/config.ts";
import { OPERATOR_SECRETS_PATH } from "../../src/ctl/core/secrets.ts";
import { STATE_PATH } from "../../src/ctl/core/state.ts";
import { npmVersionUrl } from "../../src/ctl/modules/system.ts";
import {
  adoptHost,
  MEASURED,
  NODESOURCE_OWN,
  type AdoptHost,
  adoptYaml,
  CTL_UNIT,
  ctl,
  type HostOptions,
  KEY,
  PW,
  SECRETS,
} from "./helpers/adopt-host.ts";

/** What each host is, how it differs from one that fits, and what the one refusal says. */
type Case = [string, HostOptions, ((h: AdoptHost) => void) | null, string[]];

const yaml = (edit: (raw: Record<string, any>) => void): HostOptions => ({ yaml: adoptYaml(edit) });
const secretsFile = (h: AdoptHost, text: string) => h.files.set(OPERATOR_SECRETS_PATH, text);

const CASES: Case[] = [
  ["not root", {}, (h) => h.on("id -u", { stdout: "1000\n" }), ["adopt must run as root (use sudo)"]],
  ["another system", {}, (h) => h.files.set("/etc/os-release", "ID=debian\nVERSION_ID=12\n"), ["unsupported system"]],
  ["no n8n", {}, (h) => h.on("ps -eo pid=,args=", { stdout: "1 /sbin/init\n" }), ["no running n8n was found", "start it"]],
  ["ps gives nothing", {}, (h) => h.on("ps -eo pid=,args=", { code: 1 }), ["`ps` gave no answer"]],
  ["two n8n", {}, (h) => h.psExtra = "    900 n8n start\n", ["2 n8n processes run here (pids 812, 900)"]],
  ["a container", {}, (h) => h.on("readlink /proc/812/ns/pid", { stdout: "pid:[1]\n" }), ["runs in a container"]],
  ["queue mode", { env: { EXECUTIONS_MODE: "queue" } }, null, ["queue mode", "EXECUTIONS_MODE is queue"]],
  ["a worker", {}, (h) => h.psExtra = "    901 n8n worker\n", ["queue mode", "worker or webhook processes"]],
  ["no unit", {}, (h) => h.files.set("/proc/812/cgroup", "0::/user.slice/session-3.scope\n"), ["a systemd unit runs"]],
  ["a user's own unit", {}, (h) => h.files.set("/proc/812/cgroup", "0::/user.slice/user-1.slice/user@1.service/app.slice/mine.service\n"), ["mine.service", "a user's own systemd"]],
  ["pm2", {}, (h) => {
    h.on(/^systemctl show n8n-hand.service --property=LoadState,ActiveState,MainPID/, { stdout: "LoadState=loaded\nMainPID=700\nFragmentPath=/etc/systemd/system/n8n-hand.service\n" });
    h.psExtra = "    700 PM2 v5: God Daemon\n";
  }, ["n8n-hand.service", "starts another program", "pid 700"]],
  ["a unit name for no shell line", {}, (h) => h.files.set("/proc/812/cgroup", "0::/system.slice/a\\x2db.service\n"), ["unit name"]],
  ["a unit file that is a link", {}, (h) => h.on("readlink /etc/systemd/system/n8n-hand.service", { stdout: "/opt/n8n/u.service\n" }), ["symbolic link", "/opt/n8n/u.service"]],
  ["no unit file", {}, (h) => h.files.delete("/etc/systemd/system/n8n-hand.service"), ["n8n-hand.service", "not a unit"]],
  ["a second n8n.service", {}, (h) => h.files.set(CTL_UNIT, "[Service]\n"), ["/etc/systemd/system/n8n.service", "is there already"]],
  ["drop-ins for n8n.service", {}, (h) => h.files.set(`${CTL_UNIT}.d/a.conf`, ""), ["n8n.service.d", "is there already"]],
  ["a runtime drop-in", { unit: "n8n.service" }, (h) => h.on(/^systemctl show n8n.service --property=LoadState,ActiveState,MainPID/, { stdout: `LoadState=loaded\nMainPID=812\nFragmentPath=${CTL_UNIT}\nDropInPaths=/run/systemd/system/n8n.service.d/x.conf\n` }), ["/run/systemd/system/n8n.service.d/x.conf"]],
  [".env not read", {}, (h) => h.kinds.set("/srv/n8n/.env", "symlink"), ["/srv/n8n/.env", "could not be read"]],
  ["no environment", {}, (h) => h.files.delete("/proc/812/environ"), ["environment", "could not be read"]],
  ["a _FILE variable", { env: { DB_POSTGRESDB_PASSWORD_FILE: "/run/x" } }, null, ["DB_POSTGRESDB_PASSWORD_FILE"]],
  ["config files", { env: { N8N_CONFIG_FILES: "/etc/x.json" } }, null, ["N8N_CONFIG_FILES"]],
  ["sqlite", { env: { DB_TYPE: undefined } }, null, ["sqlite", "Postgres"]],
  ["another database host", { env: { DB_POSTGRESDB_HOST: "192.0.2.9" } }, null, ['"192.0.2.9"', "this host", "set DB_POSTGRESDB_HOST to 127.0.0.1", "restart n8n"]],
  ["the socket of Postgres", { env: { DB_POSTGRESDB_HOST: "/var/run/postgresql" } }, null, ['"/var/run/postgresql", a socket of this host', "at 127.0.0.1 with a password", "Set DB_POSTGRESDB_HOST to 127.0.0.1", "a password if it has none"]],
  ["another database port", { env: { DB_POSTGRESDB_PORT: "6432" } }, null, ['"6432"', "5432"]],
  ["another database", { env: { DB_POSTGRESDB_DATABASE: "flows" } }, null, ["database is flows", "postgres.database", "n8n"]],
  ["another role", { env: { DB_POSTGRESDB_USER: undefined } }, null, ["user is postgres", "postgres.user", "n8n_user", "of its own"]],
  ["no Ubuntu Postgres", {}, (h) => h.installed = [], ["postgresql is not installed from Ubuntu packages"]],
  ["contrib that brings another Postgres", {}, (h) => {
    h.installed = ["postgresql"];
    h.on("apt-get install -s postgresql-contrib", { stdout: "Inst postgresql-18 (18)\nInst postgresql-contrib (18)\n" });
  }, ["postgresql-contrib is not installed", "apt would change more on this host (postgresql-18)"]],
  ["contrib that apt does not know", {}, (h) => {
    h.installed = ["postgresql"];
    h.on("apt-get install -s postgresql-contrib", { code: 100, stderr: "E: Unable to locate package" });
  }, ["Unable to locate package", "sudo apt-get update"]],
  ["only a versioned Postgres package", {}, (h) => h.installed = ["postgresql-16"], ["only postgresql-16", "second cluster"]],
  ["an n8n older than 2.49.0", {}, (h) => h.files.set(`${h.pkg}/package.json`, '{"name":"n8n","version":"2.48.8"}'), [
    "n8n 2.48.8 runs here, and n8c ctl supports n8n 2.49.0 and later; upgrade this n8n to 2.49.0 or a later version, the way it was installed, and run adopt again",
  ]],
  ["a setting into the old folder", { yaml: adoptYaml((r) => r.n8n.env.N8N_BINARY_DATA_STORAGE_PATH = "/home/node/.n8n/binaryData") }, null, [
    "N8N_BINARY_DATA_STORAGE_PATH in n8n.env",
    "/home/node/.n8n",
    "/var/lib/n8n/.n8n",
  ]],
  ["a secret setting into the old folder, in a list", {}, (h) => secretsFile(h, 'n8nEnv:\n  N8N_CUSTOM_EXTENSIONS: "/srv/a;/home/node//.n8n/x"\n'), ["N8N_CUSTOM_EXTENSIONS", "old folder"]],
  ["a schema that is the superuser's only", {
    env: { DB_POSTGRESDB_SCHEMA: "flows" },
    yaml: adoptYaml((r) => r.n8n.env.DB_POSTGRESDB_SCHEMA = "flows"),
  }, (h) => {
    h.role.superuser = 1;
    h.schemaUsable = false;
  }, ["the schema flows only because it is a superuser", 'ALTER SCHEMA "flows" OWNER TO n8n_user']],
  ["a settings file that is gone since the start", { envFile: "/etc/default/n8n" }, (h) => h.files.delete("/etc/default/n8n"), [
    "/etc/default/n8n, from which n8n-hand.service reads n8n's settings, is gone",
    "no way back",
  ]],
  ["a setting with the old folder inside a longer value", { yaml: adoptYaml((r) => r.n8n.env.NODE_OPTIONS = "--max-old-space-size=2048 --require=/home/node/.n8n/x.js") }, null, ["NODE_OPTIONS in n8n.env", "old folder"]],
  ["a quoted list with the old folder", { yaml: adoptYaml((r) => r.n8n.env.MY_LIST = '["/srv/a","/home/node/.n8n"]') }, null, ["MY_LIST in n8n.env"]],
  ["an address with the old folder", {}, (h) => secretsFile(h, "n8nEnv:\n  MY_FILE: 'file:///home/node/.n8n/key'\n"), ["MY_FILE", "old folder"]],
  ["a link to the old folder inside a longer value", { yaml: adoptYaml((r) => r.n8n.env.NODE_OPTIONS = "--require=/srv/n8nlink/x.js") }, (h) =>
    h.on("readlink -f /srv/n8nlink/x.js", { stdout: "/home/node/.n8n/x.js\n" }), ["NODE_OPTIONS in n8n.env"]],
  ["a unit wanted by another target than the one of its link", {}, (h) => {
    h.shows.set("WantedBy", "multi-user.target graphical.target");
    h.files.set("/etc/systemd/system/other.target.wants/n8n-hand.service", "a link");
  }, ["graphical.target would start"]],
  ["a unit that is enabled until the next reboot only", {}, (h) => h.shows.set("UnitFileState", "enabled-runtime"), ["enabled-runtime", "systemctl disable --runtime n8n-hand.service", "systemctl enable n8n-hand.service"]],
  ["a unit that is linked until the next reboot only", {}, (h) => h.shows.set("UnitFileState", "linked-runtime"), ["linked-runtime", "systemctl disable --runtime n8n-hand.service", "systemctl enable n8n-hand.service"]],
  ["a unit that may take for ever to stop", {}, (h) => h.shows.set("TimeoutStopUSec", "infinity"), ["TimeoutStopSec=", "n8n-hand.service", "infinity"]],
  ["a transient unit", {}, (h) => h.shows.set("FragmentPath", "/run/systemd/transient/n8n-hand.service"), ["/run/systemd/transient/n8n-hand.service", "deletes"]],
  ["a unit that wants the old one", {}, (h) => h.shows.set("WantedBy", "multi-user.target app.service"), ["app.service would start n8n-hand.service again"]],
  ["no answer about what would start the unit", {}, (h) =>
    h.on(/^systemctl show n8n-hand.service --property=TriggeredBy/, { code: 1, stderr: "Failed to connect to bus\n" }), [
    "cannot ask systemd what would start n8n-hand.service again",
    "Failed to connect to bus",
  ]],
  ["a target that wants it by itself", {}, (h) => h.shows.set("WantedBy", "multi-user.target site.target"), ["site.target would start"]],
  ["a unit that binds to it, and a timer", {}, (h) => {
    h.shows.set("BoundBy", "app.service");
    h.shows.set("TriggeredBy", "n8n-hand.timer");
  }, ["n8n-hand.timer, app.service would start"]],
  ["a socket of n8n.service", { unit: "n8n.service" }, (h) => h.shows.set("TriggeredBy", "n8n.socket"), ["n8n.socket would start n8n.service"]],
  ["a foreign NodeSource source, no node", { pkg: "/opt/nvm/lib/node_modules/n8n", nodeSource: true }, (h) => h.node = null, [NODESOURCE_OWN, "remove that file"]],
  ["a foreign NodeSource source, an old release", { nodeSource: true }, (h) =>
    void h.responses.set(npmVersionUrl("2.49.9"), { status: 200, body: '{"engines":{"node":">=24.2.0"}}' }), [NODESOURCE_OWN, "apt-get install nodejs"]],
  ["a database name the config does not take", { env: { DB_POSTGRESDB_DATABASE: "n8n-prod" } }, null, [
    "n8n's database is n8n-prod",
    "only names of lower-case letters, digits and _",
    'ALTER DATABASE "n8n-prod" RENAME TO n8n_prod;',
    "DB_POSTGRESDB_DATABASE",
  ]],
  ["a role name the config does not take", { env: { DB_POSTGRESDB_USER: "8N-user" } }, null, [
    'ALTER ROLE "8N-user" RENAME TO _8n_user;',
    "\\password _8n_user",
  ]],
  ["Postgres is down", {}, (h) => h.on("pg_isready -q", { code: 2 }), ["does not accept connections"]],
  ["another cluster", {}, (h) => h.on(/^psql .*SHOW port/, { stdout: "5433\n" }), ["port 5433"]],
  ["Postgres answers no admin", {}, (h) => h.on(/^psql .*SHOW port/, { code: 2, stderr: "FATAL: x" }), ["cannot ask Postgres", "FATAL: x"]],
  ["no such database", {}, (h) => h.dbOwner = "", ["the database n8n does not exist"]],
  ["no such role", {}, (h) => h.role.verifier = "", ["the role n8n_user does not exist"]],
  ["another password in Postgres", {}, (h) => h.role.verifier = "md50000", ["not the one n8n uses", "\\password n8n_user"]],
  ["no login over TCP", {}, (h) => h.on(/^psql .*-h 127.0.0.1/, { code: 2, stderr: `no pg_hba entry ${PW}` }), ["cannot log in", "no pg_hba entry ***"]],
  ["a superuser with others' tables", {}, (h) => {
    h.role.superuser = 1;
    h.foreignTables = "public.user_entity (postgres)";
  }, ["superuser", "public.user_entity (postgres)", "OWNER TO"]],
  ["a role in use elsewhere", {}, (h) => {
    h.role.superuser = 1;
    h.otherSessions = "crm";
  }, ["crm", "n8n_user"]],
  ["no password", { env: { DB_POSTGRESDB_PASSWORD: undefined } }, null, ["password", "not set", "letters and digits"]],
  ...["with space", "back\\slash", "it's", '"quoted', "ümlaut"].map((p): Case => [
    `the password ${p}`, { env: { DB_POSTGRESDB_PASSWORD: p } }, null, ["would not reach n8n unchanged", "letters and digits", "restart n8n"],
  ]),
  ["another version", yaml((r) => r.n8n.version = "2.50.16"), null, ["n8n 2.49.9 runs here", "2.50.16", "never changes the version"]],
  ["no version", {}, (h) => h.files.delete("/usr/lib/node_modules/n8n/package.json"), ["the version of the running n8n (pid 812) could not be read", "no package of n8n", "/usr/lib/node_modules/n8n"]],
  ["an unused n8n beside node, not the one that runs", { pkg: "/usr/local/lib/node_modules/n8n", exe: "/usr/bin/node" }, (h) => {
    h.files.set("/usr/lib/node_modules/n8n/package.json", '{"name":"n8n","version":"2.50.16"}');
    h.files.set("/usr/bin/n8n", "link");
  }, ["n8n 2.50.16 is installed in /usr/lib/node_modules/n8n", "beside the one that runs (/usr/local/lib/node_modules/n8n)"]],
  ["two n8n, and nothing shows which one runs", { pkg: "/usr/local/lib/node_modules/n8n", exe: "/usr/bin/node" }, (h) => {
    h.files.set("/usr/lib/node_modules/n8n/package.json", '{"name":"n8n","version":"2.50.16"}');
    h.on(/^systemctl show n8n-hand.service --property=ExecStart$/, { stdout: "ExecStart={ path=/opt/run ; argv[]=/opt/run ; ignore_errors=no }\n" });
  }, ["2.50.16 in /usr/lib/node_modules/n8n", "2.49.9 in /usr/local/lib/node_modules/n8n", "nothing names the script that n8n (pid 812) runs", "ExecStart="]],
  ...["/bin/sh /opt/n8n/start.sh", "/usr/bin/env n8n start", "/usr/bin/npx n8n start"].map((execStart): Case => [
    `an unused n8n is the only one found, and the unit has ${execStart}`,
    { pkg: "/home/node/.npm-global/lib/node_modules/n8n", exe: "/usr/bin/node", execStart, yaml: adoptYaml((r) => r.n8n.version = "2.50.16") },
    (h) => {
      h.files.set("/usr/lib/node_modules/n8n/package.json", '{"name":"n8n","version":"2.50.16"}');
      h.files.set("/usr/bin/n8n", "link");
      h.responses.set(npmVersionUrl("2.50.16"), h.responses.get(npmVersionUrl("2.49.9"))!);
    },
    ["nothing names the script that n8n (pid 812) runs", "found here: 2.50.16 in /usr/lib/node_modules/n8n;", "give its unit an ExecStart= with the full path of n8n"],
  ]),
  ["another port", yaml((r) => r.n8n.port = 5679), null, ["port 5678", "5679"]],
  ["all interfaces", {}, (h) => h.listen = "*", ["listens on *", "127.0.0.1"]],
  ["an address nobody saw", {}, (h) => h.on("ss -Htlnp", { stdout: "" }), ["could not see"]],
  ["another domain", { env: { WEBHOOK_URL: "https://flows.example.test/" } }, null, ["https://flows.example.test/", "https://n8n.example.com/"]],
  ["no public address", { env: { WEBHOOK_URL: undefined, N8N_PROTOCOL: "https" } }, null, ["https://n8n.example.com:5678/", "https://n8n.example.com/"]],
  ["another editor address", { env: { N8N_EDITOR_BASE_URL: "https://edit.example.test" } }, null, ["editor", "https://edit.example.test/"]],
  ["an address that is none", { env: { WEBHOOK_URL: "n8n" } }, null, ["n8n's webhook address is not an http:// or https:// address (WEBHOOK_URL)"]],
  ["an address with a password", { env: { WEBHOOK_URL: `https://u:${PW}@flows.example.test/` } }, null, ["an address with a user or password"]],
  ["a path prefix", { env: { N8N_PATH: "/n8n/" } }, null, ["N8N_PATH", '"/n8n/"']],
  ["TLS in n8n", { env: { N8N_PROTOCOL: "https", N8N_SSL_KEY: "/k", N8N_SSL_CERT: "/c" } }, null, ["serves TLS itself"]],
  ["another schema", { env: { DB_POSTGRESDB_SCHEMA: "flows" } }, null, ["DB_POSTGRESDB_SCHEMA", '"flows"', '"public"', "n8n.env"]],
  ["another table prefix", yaml((r) => r.n8n.env.DB_TABLE_PREFIX = "x_"), null, ["DB_TABLE_PREFIX", '"x_"']],
  ["no key", { env: { N8N_ENCRYPTION_KEY: undefined } }, (h) => h.files.set("/home/node/.n8n/config", "{}"), ["encryption key was not found"]],
  ["two keys", {}, (h) => h.files.set("/home/node/.n8n/config", '{"encryptionKey":"other"}'), ["N8N_ENCRYPTION_KEY", "/home/node/.n8n/config", "differ"]],
  ["a broken n8n config", {}, (h) => h.files.set("/home/node/.n8n/config", "{"), ["/home/node/.n8n/config", "could not be read"]],
  ["a key systemd changes", { env: { N8N_ENCRYPTION_KEY: "a\\b" } }, (h) => h.files.set("/home/node/.n8n/config", '{"encryptionKey":"a\\\\b"}'), ["a backslash", "systemd would change"]],
  ["a key with a space", { env: { N8N_ENCRYPTION_KEY: "ab " } }, (h) => h.files.set("/home/node/.n8n/config", '{"encryptionKey":"ab "}'), ["a space at its start or end"]],
  ["another key in ctl's place", {}, (h) => h.files.set("/etc/n8n/encryption-key", "other\n"), ["/etc/n8n/encryption-key", "another key"]],
  ["no HOME and a leftover folder in the home of root", { user: "root", home: "/root", cwd: "/", noHome: true }, (h) => {
    h.files.set("/root/.n8n/config", '{"encryptionKey":"stale"}');
    h.files.delete("/.n8n/config");
    h.files.delete("/.n8n/binaryData/1");
  }, ["n8n's folder /.n8n does not exist", "neither N8N_USER_FOLDER nor HOME"]],
  ["no HOME and no working folder to read", { user: "root", home: "/root", cwd: "/", noHome: true }, (h) => {
    h.files.set("/root/.n8n/config", '{"encryptionKey":"stale"}');
    h.on("readlink /proc/812/cwd", { code: 1 });
  }, ["neither N8N_USER_FOLDER nor HOME", "working folder", "could not be read"]],
  ["no folder", {}, (h) => {
    h.files.delete("/home/node/.n8n/config");
    h.files.delete("/home/node/.n8n/binaryData/1");
  }, ["/home/node/.n8n", "does not exist"]],
  ["a relative user folder", { env: { N8N_USER_FOLDER: "data" } }, null, ['"data"', "absolute"]],
  ["a user that cannot be read", {}, (h) => h.files.delete("/proc/812/status"), ["the user that n8n runs as could not be read"]],
  ["n8n's own config behind a link", {}, (h) => {
    const read = h.readRegularFile.bind(h);
    h.readRegularFile = (p, ...rest) =>
      p === "/home/node/.n8n/config" ? Promise.resolve({ kind: "too big" } as never) : read(p, ...rest);
  }, ["/home/node/.n8n/config", "could not be read"]],
  ["ctl's env file", {}, (h) => h.files.set("/etc/n8n/n8n.env", "A=1\n"), ["/etc/n8n/n8n.env", "EnvironmentFile="]],
  ["ctl's folder in use", {}, (h) => h.files.set("/var/lib/n8n/notes", "x"), ["/var/lib/n8n", "not empty"]],
  ["ctl's folder is a file", {}, (h) => h.files.set("/var/lib/n8n", "x"), ["/var/lib/n8n", "not a folder"]],
  ["ctl's folder, another user", { env: { N8N_USER_FOLDER: "/var/lib/n8n" } }, null, ["/var/lib/n8n", "user node", "User=n8n"]],
  ["a busy user n8n", { user: "n8n" }, (h) => {
    h.psExtra = "    950 -bash\n";
    h.files.set("/proc/950/cgroup", "0::/user.slice/session-1.scope\n");
  }, ["user n8n", "pids 950", "home"]],
  ["a user n8n from elsewhere", { user: "n8n" }, (h) => h.files.set("/etc/passwd", "root:x:0:0::/root:/bin/sh"), ["/etc/passwd"]],
  ["another Node.js", {}, (h) => h.node = "v20.1.0", ["Node.js v20.1.0 is installed, but n8n 2.49.9 needs Node.js 24"]],
  ["another npm prefix", {}, (h) => h.npmPrefix = "/usr/local", ["npm's global prefix is /usr/local"]],
  ["no npm", {}, (h) => h.npmPrefix = null, ["npm not found"]],
  ["an n8n of another version in ctl's place", { pkg: "/usr/local/lib/node_modules/n8n" }, (h) => h.files.set("/usr/lib/node_modules/n8n/package.json", '{"version":"1.0.0"}'), ["n8n 1.0.0", "/usr/lib/node_modules/n8n", "remove it"]],
  ["ctl's n8n without its command", {}, (h) => h.files.delete("/usr/bin/n8n"), ["/usr/bin/n8n is missing"]],
  ["no disk", {}, (h) => h.on(/^df -Pk /, { stdout: "x\n/dev/a 1 1 100 9% /\n" }), ["not enough free disk on / for adopt"]],
  ["a foreign qdrant", yaml((r) => r.qdrant = { version: "1.18.1", sha256: "a".repeat(64), httpPort: 6333, grpcPort: 6334 }), (h) => h.files.set("/usr/local/bin/qdrant", "x"), ["qdrant is already on this host"]],
  ["a foreign nginx", yaml((r) => r.nginx = { certificate: "/c", certificateKey: "/k" }), (h) => {
    h.files.set("/usr/sbin/nginx", "x");
    h.files.set("/c", "x");
    h.files.set("/k", "x");
  }, ["nginx is already on this host"]],
  ["no SMTP secret", yaml((r) => r.n8n.smtp = { host: "smtp.example.com", port: 587, user: "u", sender: "n8n@example.com", ssl: false }), null, ["has no smtpPassword"]],
  ["a broken secrets file", {}, (h) => secretsFile(h, "nope: 1\n"), ["unknown key nope"]],
  ["the backup folder", {}, (h) => h.dirs.set("/var/backups/n8n", { mode: 0o755, owner: "root:root" }), ["/var/backups/n8n exists, is root:root 755"]],
  ["a foreign swap file", yaml((r) => r.system.swapSize = "4G"), (h) => h.files.set("/swapfile", "x"), ["/swapfile exists but was not created by n8c"]],
  ["a bad schedule", {}, (h) => h.on(/^systemd-analyze /, { code: 1, stderr: "bad" }), ["backup.schedule is not a valid"]],
];

test("an n8n older than 2.49.0 is not told to put its version into the config", async () => {
  const h = await adoptHost({});
  h.files.set(`${h.pkg}/package.json`, '{"name":"n8n","version":"2.48.8"}');
  const { lines } = await ctl(h, ["adopt"]);
  assert(!lines.some((l) => l.includes("set n8n.version to 2.48.8")), lines.join("\n"));
});

for (const [name, host, setup, says] of CASES) {
  test(`adopt refuses, before any change: ${name}`, async () => {
    const h = await adoptHost(host);
    setup?.(h);
    const files = new Map(h.files);
    const { code, lines } = await ctl(h, ["adopt"]);
    assertEquals(code, 1, lines.join("\n"));
    const problems = lines.filter((l) => l.startsWith("ERROR preflight: "));
    assert(problems.some((p) => says.every((s) => p.includes(s))), `${says}\nnot in\n${lines.join("\n")}`);
    assertEquals(lines.at(-1), "ERROR adopt stopped before changing anything");
    assertEquals(h.changes, []);
    assertEquals(h.files, files);
    for (const s of SECRETS) assert(!lines.join("\n").includes(s), `shows ${s}`);
    assertEquals(new Set(problems).size, problems.length, "a problem is printed twice");
    assertEquals((await ctl(h, ["adopt", "--dry-run"])).code, 1);
  });
}

test("one difference gives one refusal; several are all printed", async () => {
  const h = await adoptHost({
    env: { DB_POSTGRESDB_PASSWORD: "it's", N8N_PATH: "/x/" },
    yaml: adoptYaml((r) => r.n8n.version = "2.50.16"),
  });
  const { lines } = await ctl(h, ["adopt", "--dry-run"]);
  assert(lines.filter((l) => l.startsWith("ERROR preflight: ")).length >= 3, lines.join("\n"));
  const one = await adoptHost({ yaml: adoptYaml((r) => r.n8n.port = 5679) });
  const said = (await ctl(one, ["adopt", "--dry-run"])).lines;
  assertEquals(said.length, 2, said.join("\n"));
});

test("a config that is not valid is a config error, as for install", async () => {
  const h = await adoptHost();
  h.files.set(DEFAULT_CONFIG_PATH, "n8n: 1\n");
  const { code, lines } = await ctl(h, ["adopt"]);
  assertEquals(code, 2);
  assert(lines.every((l) => l.startsWith("config: ")));
});

test("a host that n8c manages has nothing to adopt: exit 0, whichever of the two is recorded", async () => {
  for (const c of ["n8n", "postgres"]) {
    const h = await adoptHost();
    h.files.set(STATE_PATH, JSON.stringify({ components: { [c]: { installedAt: "x" } } }));
    const { code, lines } = await ctl(h, ["adopt"]);
    assertEquals(code, 0);
    assertStringIncludes(lines.at(-1)!, "already managed by n8c ctl");
    assertStringIncludes(lines.at(-1)!, c);
    assertEquals(h.changes, []);
  }
  const h = await adoptHost();
  h.files.set(STATE_PATH, "{");
  const broken = await ctl(h, ["adopt"]);
  assertEquals(broken.code, 1);
  assertStringIncludes(broken.lines[0], "not valid JSON");
});

test("hosts that differ in ways adopt accepts pass the preflight", async () => {
  const ok: [string, HostOptions, ((h: AdoptHost) => void)?][] = [
    ["the key only in n8n's own config", { env: { N8N_ENCRYPTION_KEY: undefined } }],
    ["the key only in the environment", {}, (h) => h.files.delete("/home/node/.n8n/config")],
    ["the settings in .env", { dotenv: true }],
    ["::1", { env: { DB_POSTGRESDB_HOST: "::1" } }],
    ["no database host", { env: { DB_POSTGRESDB_HOST: undefined, DB_POSTGRESDB_PORT: "5432" } }],
    ["all interfaces in both", { yaml: adoptYaml((r) => r.n8n.listenAddress = "0.0.0.0") }, (h) => h.listen = "*"],
    ["the same schema in the config", {
      env: { DB_POSTGRESDB_SCHEMA: "flows" },
      yaml: adoptYaml((r) => r.n8n.env.DB_POSTGRESDB_SCHEMA = "flows"),
    }],
    ["an MD5 password", {}, (h) => h.role.verifier = h.md5()],
    ["n8n started through a shell", {}, (h) => {
      h.on(/^systemctl show n8n-hand.service --property=LoadState,ActiveState,MainPID/, {
        stdout: "LoadState=loaded\nMainPID=700\nUnitFileState=enabled\nFragmentPath=/etc/systemd/system/n8n-hand.service\n",
      });
      h.psExtra = "    700 /bin/bash -c . nvm.sh && n8n start\n";
    }],
    ["no Node.js in root's PATH", { pkg: "/home/node/.nvm/v24/lib/node_modules/n8n" }, (h) => h.node = null],
    ["the key in ctl's place already", {}, (h) => h.files.set("/etc/n8n/encryption-key", `${KEY}\n`)],
    ["an empty /var/lib/n8n", {}, (h) => h.dirs.set("/var/lib/n8n", { mode: 0o700, owner: "root:root" })],
    ["ctl's folder as the user n8n", { user: "n8n", home: "/var/lib/n8n" }],
  ];
  ok.push(
    ["the measured host", { ...MEASURED, yaml: adoptYaml((r) => r.n8n.listenAddress = "0.0.0.0") }, (h) => h.listen = "*"],
    ["another unit that wants n8n.service, which becomes ctl's", { unit: "n8n.service" }, (h) => h.shows.set("WantedBy", "multi-user.target app.service")],
    ["a unit wanted by default.target, which systemd reports as graphical.target", {}, (h) => {
      h.files.delete("/etc/systemd/system/multi-user.target.wants/n8n-hand.service");
      h.files.set("/etc/systemd/system/default.target.wants/n8n-hand.service", "a link");
      h.shows.set("WantedBy", "graphical.target");
    }],
    ["settings with paths that only look like the old folder", {
      yaml: adoptYaml((r) => {
        r.n8n.env.NODE_OPTIONS = "--require=/home/node/.n8n-tools/x.js";
        r.n8n.env.OTHER = "/mnt/home/node/.n8n/x /home/node/.n8n.bak";
      }),
    }, () => {}],
    ["a superuser that may use its schema", {
      env: { DB_POSTGRESDB_SCHEMA: "flows" },
      yaml: adoptYaml((r) => r.n8n.env.DB_POSTGRESDB_SCHEMA = "flows"),
    }, (h) => h.role.superuser = 1],
    ["an endpoint that looks like a path", { yaml: adoptYaml((r) => r.n8n.env.N8N_ENDPOINT_REST = "/home/node/.n8n") }],
  );
  for (const [name, host, setup] of ok) {
    const h = await adoptHost(host);
    setup?.(h);
    const { code, lines } = await ctl(h, ["adopt", "--dry-run"]);
    assertEquals(code, 0, `${name}\n${lines.join("\n")}`);
    assertEquals(h.changes, [], name);
    for (const s of SECRETS) assert(!lines.join("\n").includes(s), `${name} shows ${s}`);
  }
});

/** The plan of a dry run that passes. */
async function planOf(host: HostOptions, setup: (h: AdoptHost) => void = () => {}): Promise<string> {
  const h = await adoptHost(host);
  setup(h);
  const { code, lines } = await ctl(h, ["adopt", "--dry-run"]);
  assertEquals(code, 0, lines.join("\n"));
  for (const s of SECRETS) assert(!lines.join("\n").includes(s), `shows ${s}`);
  return lines.join("\n");
}

test("without User= in the unit, n8n's files are in its working folder, not in root's home", async () => {
  const root = { user: "root", home: "/root", noHome: true, env: { N8N_ENCRYPTION_KEY: undefined } };
  const stale = (h: AdoptHost) => void h.files.set("/root/.n8n/config", '{"encryptionKey":"stale"}');
  const plan = await planOf({ ...root, cwd: "/" }, stale);
  assertStringIncludes(plan, "found n8n's files in /.n8n (");
  assertStringIncludes(plan, 'N8N_USER_FOLDER: "/" -> "/var/lib/n8n"');
  assertStringIncludes(await planOf({ ...root, cwd: "/srv/n8n" }, stale), "found n8n's files in /srv/n8n/.n8n (");
  // The whole run: the host counts an n8n that starts without its data or with another key.
  const h = await adoptHost({ ...root, cwd: "/" });
  stale(h);
  const { lines } = await ctl(h, ["adopt"]);
  assert(lines.some((l) => l.startsWith("adopt complete")), lines.join("\n"));
  assertEquals(h.violations, []);
  assertEquals(h.files.get("/etc/n8n/encryption-key"), `${KEY}\n`);
  // An empty variable is set for n8n, which then takes the working folder too.
  const empty = { ...root, cwd: "/srv/n8n", env: { ...root.env, N8N_USER_FOLDER: "" } };
  assertStringIncludes(await planOf(empty, (x) => {
    stale(x);
    x.files.set("/srv/n8n/.n8n/config", JSON.stringify({ encryptionKey: KEY }));
  }), "found n8n's files in /srv/n8n/.n8n (");
});

test("the n8n that runs is the one its unit names, wherever node is", async () => {
  const pkg = "/home/node/.npm-global/lib/node_modules/n8n";
  const plan = await planOf({ pkg, exe: "/usr/bin/node" }, (h) => {
    h.files.set("/etc/systemd/system/n8n-hand.service", h.oldUnitText().replace(`${pkg}/bin`, "/home/node/.npm-global/bin"));
    h.on("readlink -f /home/node/.npm-global/bin/n8n", { stdout: `${pkg}/bin/n8n\n` });
  });
  assertStringIncludes(plan, `from ${pkg}`);
});

test("an n8n that env finds in the PATH is the one in the plan, not the first folder that has one", async () => {
  const plan = await planOf({
    pkg: "/usr/local/lib/node_modules/n8n",
    exe: "/usr/bin/node",
    execStart: "/usr/bin/env n8n start",
    env: { PATH: "/usr/local/bin:/usr/bin" },
  }, (h) => {
    h.files.set("/usr/lib/node_modules/n8n/package.json", '{"name":"n8n","version":"2.49.9"}');
    for (const p of ["/usr/bin/n8n", "/usr/local/bin/n8n"]) {
      h.files.set(p, "link");
      h.fileOptions.set(p, { mode: 0o755 });
    }
    h.files.set("/usr/local/lib/node_modules/n8n/bin/n8n", "x");
    h.on("readlink -f /usr/local/bin/n8n", { stdout: "/usr/local/lib/node_modules/n8n/bin/n8n\n" });
  });
  assertStringIncludes(plan, "from /usr/local/lib/node_modules/n8n");
});

test("the plan names files of n8n's file nodes that stay behind, and what ~ means afterwards", async () => {
  const files = (h: AdoptHost) => void h.files.set("/home/node/.n8n-files/a.csv", "x");
  const line = "/home/node/.n8n-files, which n8n's file nodes may use: not carried";
  assertStringIncludes(await planOf({}, files), `  ${line} -> they may use /var/lib/n8n/.n8n-files`);
  assert(!(await planOf({})).includes(".n8n-files"));
  assert(!(await planOf({}, (h) => void h.files.set("/home/node/.n8n-files", "a file"))).includes(".n8n-files"));
  assert(!(await planOf({ user: "n8n", home: "/var/lib/n8n" }, (h) => void h.files.set("/var/lib/n8n/.n8n-files/a", "x"))).includes(".n8n-files"));

  const carried = (value: string): HostOptions => ({
    env: { N8N_RESTRICT_FILE_ACCESS_TO: value },
    yaml: adoptYaml((r) => r.n8n.env.N8N_RESTRICT_FILE_ACCESS_TO = value),
  });
  const home = await planOf(carried("/data; ~/mine"), files);
  assertStringIncludes(home, '  N8N_RESTRICT_FILE_ACCESS_TO: ~ in it is "/home/node" -> "/var/lib/n8n"');
  // The old n8n had its default, and the config gives the new one another list.
  assertStringIncludes(await planOf({ yaml: carried("/data; ~/mine").yaml }, files), `${line} -> they may use /data; /var/lib/n8n/mine`);
  // The old folder itself is named, so n8n goes on with it.
  assert(!(await planOf(carried("/home/node/.n8n-files"), files)).includes("not carried"));
  assertStringIncludes(await planOf(carried(""), files), `${line} -> they may use any folder`);
  // The old n8n could not use the folder, so nothing is lost.
  assert(!(await planOf(carried("/data/files"), files)).includes(".n8n-files"));
  const old = (value: string): HostOptions => ({ env: { N8N_RESTRICT_FILE_ACCESS_TO: value } });
  assert(!(await planOf(old("/data/files/"), files)).includes(".n8n-files, which"));
  for (const value of ["", "/", "/home/node/", "/data; ~/.n8n-files/in", ' "~/.n8n-files" ']) {
    assertStringIncludes(await planOf(old(value), files), `${line} -> they may use /var/lib/n8n/.n8n-files`);
  }
  // A value of the secrets file is never shown.
  const secret = await planOf({}, (h) => {
    files(h);
    h.files.set(OPERATOR_SECRETS_PATH, 'n8nEnv:\n  N8N_RESTRICT_FILE_ACCESS_TO: "/marker"\n');
  });
  assertStringIncludes(secret, `${line} -> they may use what N8N_RESTRICT_FILE_ACCESS_TO names`);
  assert(!secret.includes("/marker"));
});

test("the plan names a carried setting with a relative path", async () => {
  const value = "--require ./tracing.js";
  const env = { NODE_OPTIONS: value };
  const plan = await planOf({ env, yaml: adoptYaml((r) => r.n8n.env.NODE_OPTIONS = value) });
  assertStringIncludes(plan, "  NODE_OPTIONS holds a path: the user n8n must be able to read it there");
  assertStringIncludes(plan, '  NODE_OPTIONS: its relative path counts from "/srv/n8n" -> "/var/lib/n8n"');
  // A new setting never counted from the old folder.
  const added = await planOf({ yaml: adoptYaml((r) => r.n8n.env.NODE_OPTIONS = "--require=../x.js") });
  assertStringIncludes(added, "NODE_OPTIONS holds a path");
  assert(!added.includes("counts from"));
  assert(!(await planOf({})).includes("holds a path"));
});

test("a PATH of its own and npm's settings are among what n8n loses", async () => {
  const loses = async (env: Record<string, string>) =>
    /settings that n8n has now and loses: (.*)/.exec(await planOf({ env }))![1];
  const always = "MY_SERVICE_TOKEN, N8N_METRICS";
  assertEquals(await loses({ PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin" }), always);
  assertEquals(await loses({ PATH: "/opt/tools/bin:/usr/bin" }), `${always}, PATH`);
  assertEquals(await loses({ npm_config_registry: "https://npm.example.com/", npm_config_cache: "/x" }), `${always}, npm_config_cache, npm_config_registry`);
  // npm gives these to every program it starts itself.
  assertEquals(
    await loses({ npm_execpath: "/x", npm_config_cache: "/x", npm_config_user_agent: "npm", npm_config_registry: "https://npm.example.com/" }),
    `${always}, npm_config_registry`,
  );
});

test("an address without a scheme shows no part of itself", async () => {
  for (const name of ["WEBHOOK_URL", "N8N_EDITOR_BASE_URL"]) {
    const h = await adoptHost({ env: { [name]: "bob:hunter2@n8n.example.com/" } });
    const { code, lines } = await ctl(h, ["adopt", "--dry-run"]);
    assertEquals(code, 1);
    assert(!/bob|hunter2/.test(lines.join("\n")), lines.join("\n"));
    assertStringIncludes(lines.join("\n"), `is not an http:// or https:// address (${name})`);
  }
});

test("a comment after an empty table prefix in .env is no prefix", async () => {
  await planOf({ dotenv: true }, (h) =>
    void h.files.set("/srv/n8n/.env", `${h.files.get("/srv/n8n/.env")}DB_TABLE_PREFIX= # none\n`));
});
