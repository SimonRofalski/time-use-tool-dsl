// Local rehearsal of the DSL hand-over files: starts deploy/dsl/<test|prod>/compose.yml exactly as
// written, with locally built images and random dummy secrets, and checks the whole stack.
//   npm run test:dsl-stack              (test environment)
//   npm run test:dsl-stack -- prod      (production file)
//   ... -- --no-build                   (reuse the images from the last run)
//   ... -- --keep                       (afterwards restart it with an empty database and leave it
//                                        running, e.g. to try the data import; a later run without
//                                        --keep removes it again)
//
// What changes against the real deployment: the app image name (local build instead of the GitLab
// registry), the secrets (random values with special characters instead of the vault), the data
// directory {{ dsl_apps_data_dir }} (/var/tmp/tut-rehearse-<env> on the Docker host, removed here) and
// the name of the external network "web" (tut-rehearse-web, created and removed here). Nothing is
// published on the host; the dev database (compose.dev.yml) is not touched. Needs Docker.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ENV = process.argv.includes("prod") ? "prod" : "test";
const DB_ENV = ENV === "prod" ? "prod" : "stage";
const PROJECT = `tut-rehearse-${ENV}`;
const NET = "tut-rehearse-web";
const APP_IMAGE = "tut-rehearse-app";
// special characters on purpose (no "$": Compose itself would interpolate it, also in the real file)
const SPECIAL = "@:/?#%&+=!*()~^";
const NODE_IMAGE = "node:24.22.3-slim";
const DOCKER_CLI = "docker:29.10.1-cli";
// stands in for {{ dsl_apps_data_dir }}: a fresh directory on the Docker host, like a new DSL server
const DATA_ROOT = `/var/tmp/${PROJECT}`;
const env = { ...process.env, MSYS_NO_PATHCONV: "1" };

const sh = (cmd, args, { allowFail = false, quiet = false, input } = {}) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: quiet ? "pipe" : "inherit", env, encoding: "utf8", input });
  if (r.status !== 0 && !allowFail) {
    console.error(`\nfailed: ${cmd} ${args.join(" ")}\n${r.stdout ?? ""}${r.stderr ?? ""}`);
    cleanup();
    process.exit(r.status ?? 1);
  }
  return r;
};

// --- render the hand-over file ---
const source = readFileSync(join(ROOT, "deploy", "dsl", ENV, "compose.yml"), "utf8").replace(/\r\n/g, "\n");
const secrets = new Map();
const rendered = source
  .replace(/\{\{\s*secrets\.([\w.]+)\s*\}\}/g, (_, key) => {
    // edu-ID stays unregistered (empty client id/secret), like before the SWITCH registration
    if (/switch_oidc_client_(id|secret)$/.test(key)) return "";
    if (!secrets.has(key)) secrets.set(key, randomBytes(12).toString("hex") + SPECIAL);
    return secrets.get(key);
  })
  .replace(/\{\{\s*dsl_apps_data_dir\s*\}\}/g, DATA_ROOT)
  .replace(/registry\.gitlab\.ti\.bfh\.ch\/\S+\/time-use-tool-app:[\w.-]+/g, APP_IMAGE)
  .replace(/^ {2}web:\n {4}external: true$/m, `  web:\n    external: true\n    name: ${NET}`);
if (/^[^#\n]*registry\.gitlab/m.test(rendered) || !rendered.includes(`name: ${NET}`)) {
  throw new Error("rendering failed (unexpected format of the compose file)");
}
// the DSL renders the file with Jinja2, which also reads comments: no template syntax may remain
// anywhere, and none may be in init.sql (in case it goes through the same renderer)
const TEMPLATE_SYNTAX = /\{\{|\{%|\{#/;
if (TEMPLATE_SYNTAX.test(rendered)) throw new Error("compose file: template syntax outside the known placeholders (also in comments)");
if (TEMPLATE_SYNTAX.test(readFileSync(join(ROOT, "db", "bootstrap", "bootstrap.sql"), "utf8"))) {
  throw new Error("bootstrap.sql contains template syntax ({{, {% or {#)");
}
const dir = join(tmpdir(), PROJECT);
mkdirSync(dir, { recursive: true });
const file = join(dir, "compose.yml");
writeFileSync(file, rendered);
// init.sql next to the compose file, as on the DSL server
const initFile = join(dir, "init.sql");
copyFileSync(join(ROOT, "db", "bootstrap", "bootstrap.sql"), initFile);
const dataDir = rendered.match(/"(\/var\/tmp\/[^":]+):\/var\/lib\/postgresql\/data"/)[1];
const compose = (...args) => sh("docker", ["compose", "-p", PROJECT, "-f", file, ...args]);
// the data directory belongs to the postgres user: remove it from a container, as root
const wipeData = () =>
  spawnSync("docker", ["run", "--rm", "-v", "/var/tmp:/host-tmp", "postgres:17.11-trixie", "rm", "-rf", `/host-tmp/${PROJECT}`], { stdio: "ignore", env });
const cleanup = () => {
  spawnSync("docker", ["compose", "-p", PROJECT, "-f", file, "down", "--remove-orphans"], { stdio: "ignore", env });
  spawnSync("docker", ["network", "rm", NET], { stdio: "ignore", env });
  wipeData();
};

const ok = (msg) => console.log(`ok   ${msg}`);
const origin = rendered.match(/APP_ORIGIN:\s*"([^"]+)"/)[1];
const containerState = (service) => {
  const id = sh("docker", ["compose", "-p", PROJECT, "-f", file, "ps", "-a", "-q", service], { quiet: true }).stdout.trim();
  return JSON.parse(sh("docker", ["inspect", id], { quiet: true }).stdout)[0].State;
};
const waitHealthy = (service, seconds = 180) => {
  for (let i = 0; i < seconds; i++) {
    const s = containerState(service);
    if (s.Health?.Status === "healthy") return;
    if (s.Status === "exited") break;
    spawnSync(process.execPath, ["-e", "setTimeout(()=>{},1000)"]);
  }
  compose("logs", "--no-color", "--tail", "80");
  console.error(`${service} did not become healthy`);
  cleanup();
  process.exit(1);
};
const probe = (code) => sh("docker", ["run", "--rm", "--network", NET, "-e", `ORIGIN=${origin}`, NODE_IMAGE, "node", "-e", code], { quiet: true });
const sql = (query) =>
  sh("docker", ["compose", "-p", PROJECT, "-f", file, "exec", "-T", "tut_db", "psql", "-qtAX", "-U", "postgres", "-d", `tut_${DB_ENV}`, "-c", query], { quiet: true }).stdout.trim();

// --- build ---
cleanup();
if (!process.argv.includes("--no-build")) sh("docker", ["build", "-q", "-t", APP_IMAGE, "."]);

// the app login really works with its vault password (lib/db puts it into the URL the same way)
const appLoginWorks = () => {
  const r = sh("docker", ["compose", "-p", PROJECT, "-f", file, "exec", "-T", "tut_app", "node", "-e", `
    const { Client } = require("pg");
    const u = new URL(process.env.DATABASE_URL); u.password = encodeURIComponent(process.env.DATABASE_PASSWORD);
    const c = new Client({ connectionString: u.toString() });
    c.connect().then(() => c.query("SELECT current_user AS u")).then((r) => { console.log(r.rows[0].u); return c.end(); })
      .catch((e) => { console.error(e.message); process.exit(1); });`], { quiet: true });
  if (r.stdout.trim() !== `tut_${DB_ENV}_app`) throw new Error(`app login: ${r.stdout}${r.stderr}`);
};

const logs = (service) => sh("docker", ["compose", "-p", PROJECT, "-f", file, "logs", "--no-color", service], { quiet: true }).stdout;

// --- a missing value stops init.sql with an error (instead of a database without its logins) ---
const missing = sh("docker", [
  "run", "--rm", "-e", "POSTGRES_PASSWORD=x", "-e", `TUT_ENV=${DB_ENV}`, "-e", "TUT_OWNER_PASSWORD=a", "-e", "TUT_APP_PASSWORD=",
  "-e", "TUT_SERVICE_PASSWORD=c", "--mount", `type=bind,src=${initFile},dst=/docker-entrypoint-initdb.d/init.sql,readonly`, "postgres:17.11-trixie",
], { allowFail: true, quiet: true });
if (missing.status === 0 || !/must be set/.test(missing.stdout + missing.stderr)) {
  throw new Error(`init.sql with an empty password did not fail:\n${missing.stdout}${missing.stderr}`);
}
ok("init.sql stops with an error when a value is missing");

sh("docker", ["network", "create", NET], { quiet: true });

// --- init.sql missing: Compose stops right away instead of mounting an empty directory in its place.
// Checked as on a Linux server (Compose in a container, Linux paths): Docker Desktop handles Windows
// paths differently ---
const noInitDir = `${DATA_ROOT}/no-init`;
const noInit = sh("docker", [
  "run", "--rm", "-i", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${noInitDir}:${noInitDir}`, "-w", noInitDir, DOCKER_CLI, "sh", "-c",
  `cat > compose.yml; docker compose -p ${PROJECT}-noinit up -d tut_db; s=$?; ls -d init.sql 2>/dev/null; docker compose -p ${PROJECT}-noinit down >/dev/null 2>&1; exit $s`,
], { allowFail: true, quiet: true, input: rendered });
wipeData();
if (noInit.status === 0 || /^init\.sql$/m.test(noInit.stdout) || !/bind source path does not exist/.test(noInit.stdout + noInit.stderr)) {
  throw new Error(`up without init.sql:\n${noInit.stdout}${noInit.stderr}`);
}
ok('init.sql missing: docker compose up stops with "bind source path does not exist"');

// --- first start ---
compose("up", "-d");
waitHealthy("tut_app");
const migrate = containerState("tut_migrate");
const migrateLog = logs("tut_migrate");
if (migrate.ExitCode !== 0 || !/migration\(s\) applied/.test(migrateLog)) throw new Error(`migrate: exit ${migrate.ExitCode}\n${migrateLog}`);
if (!logs("tut_db").includes(`bootstrap done for tut_${DB_ENV}`)) throw new Error("init.sql did not run");
ok(`first start: official postgres image runs init.sql (database tut_${DB_ENV}), migrations applied, tut_app healthy`);

// same roles and attributes as db/bootstrap/bootstrap.sql: name:login/inherit/connlimit
const roles = sql(
  "SELECT string_agg(rolname || ':' || rolcanlogin::int || rolinherit::int || '/' || rolconnlimit, ',' ORDER BY rolname) " +
    "FROM pg_roles WHERE rolname LIKE 'tut_%'",
);
const expected = [
  "tut_authenticated:00/-1", "tut_backend:01/-1",
  `tut_${DB_ENV}_app:10/40`, `tut_${DB_ENV}_owner:11/-1`, `tut_${DB_ENV}_service:11/15`,
].sort().join(",");
if (roles !== expected) throw new Error(`roles: ${roles}\nexpected: ${expected}`);
const superusers = sql("SELECT string_agg(rolname, ',') FROM pg_roles WHERE rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb");
if (superusers !== "postgres") throw new Error(`privileged roles: ${superusers}`);
const dbOwner = sql(`SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'tut_${DB_ENV}'`);
if (dbOwner !== `tut_${DB_ENV}_owner`) throw new Error(`database owner: ${dbOwner}`);
appLoginWorks();
ok("setup: three logins + two groups as in bootstrap.sql, no extra privileged role, passwords with special characters work");

// --- through the network "web" (where Traefik sits) ---
probe(`(async () => {
  const h = await fetch("http://tut_app:3000/api/health"); const b = await h.json();
  if (h.status !== 200 || b.status !== "ok") throw new Error("health " + h.status + " " + JSON.stringify(b));
  const page = await fetch("http://tut_app:3000/"); if (page.status !== 200) throw new Error("login page " + page.status);
  let dbVisible = true; try { await require("node:dns").promises.lookup("tut_db"); } catch { dbVisible = false; }
  if (dbVisible) throw new Error("tut_db is reachable from the network web");
})().catch((e) => { console.error(e.message); process.exit(1); })`);
ok("via the network web: /api/health ok, login page 200, tut_db not visible");

// --- first admin of an empty environment ---
const email = "rehearsal-admin@example.invalid";
probe(`(async () => {
  const res = await fetch("http://tut_app:3000/api/auth/signup", { method: "POST",
    headers: { "Content-Type": "application/json", Origin: process.env.ORIGIN },
    body: JSON.stringify({ email: ${JSON.stringify(email)}, password: "Rehearsal-Passwort-1" }) });
  if (!res.ok) throw new Error("signup " + res.status + " " + await res.text());
})().catch((e) => { console.error(e.message); process.exit(1); })`);
const unknown = sh("docker", ["compose", "-p", PROJECT, "-f", file, "run", "--rm", "-T", "-e", "ALLOW_REMOTE_DB=1", "tut_migrate", "node", "db/scripts/set-admin.mjs", "nobody@example.invalid"], { allowFail: true, quiet: true });
if (unknown.status === 0) throw new Error("set-admin accepted an unknown e-mail");
compose("run", "--rm", "-T", "-e", "ALLOW_REMOTE_DB=1", "tut_migrate", "node", "db/scripts/set-admin.mjs", email.toUpperCase());
if (sql(`SELECT p.role FROM public.profiles p JOIN public.app_user a ON a.id = p.id WHERE a.email = '${email}'`) !== "admin") {
  throw new Error("set-admin did not make the account an admin");
}
ok("sign-up through the app, set-admin makes the account an admin (unknown e-mail refused)");

// --- restart: data stays, setup finds everything in place, migrations up to date ---
compose("down");
compose("up", "-d");
waitHealthy("tut_app");
const again = logs("tut_migrate");
if (!/database is up to date/.test(again)) throw new Error(`second start, migrate:\n${again}`);
if (sql(`SELECT count(*) FROM public.app_user WHERE email = '${email}'`) !== "1") throw new Error("data lost after restart");
ok("down + up: data kept (data directory), init.sql not run again, migrate reports up to date, app healthy again");

// --- restore path (DEPLOY.md, Backups): empty data directory, tut_db alone creates database + logins ---
compose("down");
wipeData();
compose("up", "-d", "--wait", "tut_db");
if (sql("SELECT count(*) FROM pg_tables WHERE schemaname = 'public'") !== "0") throw new Error("new database is not empty");
compose("up", "-d");
waitHealthy("tut_app");
ok("empty data directory + tut_db alone: empty database with its logins (ready for pg_restore), then the normal start works");

// --- data directory that existed before init.sql was in place: tut_migrate says what to do ---
compose("down");
wipeData();
const plain = `${PROJECT}-plain`;
sh("docker", ["run", "-d", "--name", plain, "-v", `${dataDir}:/var/lib/postgresql/data`, "-e", "POSTGRES_PASSWORD=x", "postgres:17.11-trixie"], { quiet: true });
for (let i = 0; i < 60 && sh("docker", ["exec", plain, "pg_isready", "-q", "-h", "127.0.0.1"], { allowFail: true, quiet: true }).status !== 0; i++) {
  spawnSync(process.execPath, ["-e", "setTimeout(()=>{},1000)"]);
}
sh("docker", ["rm", "-f", plain], { quiet: true });
sh("docker", ["compose", "-p", PROJECT, "-f", file, "up", "-d"], { allowFail: true, quiet: true });
const hint = logs("tut_migrate");
if (containerState("tut_migrate").ExitCode === 0 || !/only runs when the data directory is empty/.test(hint)) {
  throw new Error(`tut_migrate on a data directory without logins:\n${hint}`);
}
compose("down");
wipeData();
compose("up", "-d");
waitHealthy("tut_app");
ok("data directory without logins: tut_migrate explains it, emptied directory + up -d works");

if (process.argv.includes("--keep")) {
  // fresh, empty database (as before the data import), left running
  compose("down");
  wipeData();
  compose("up", "-d");
  waitHealthy("tut_app");
  console.log(`\nstack left running with an empty database: docker compose -p ${PROJECT} -f ${file} ...`);
} else {
  cleanup();
}
console.log(`\nDSL stack rehearsal (${ENV}) passed`);
