// Database setup for the DSL stack: run by the migration job before the migrations, on EVERY start
// (only when DATABASE_SUPERUSER_PASSWORD is set). Idempotent: creates what is missing and sets the
// passwords from the environment, so a failed earlier attempt or a password changed in the vault is
// fixed by simply starting the stack again. tut_db is the unchanged official postgres image.
//
// Result is the same as db/bootstrap/bootstrap.sql (local container and tests): keep both in sync.
//   tut_authenticated   NOLOGIN group  - the app switches to it per request (SET LOCAL ROLE); RLS applies
//   tut_backend         NOLOGIN group  - server-side jobs (login, exports, admin account handling)
//   <owner login>       LOGIN          - owns the database and every object; used ONLY by the migration job
//   <app login>         LOGIN NOINHERIT- the web app; no rights of its own, only SET ROLE tut_authenticated
//   <service login>     LOGIN          - the web app's server-side service connection, member of tut_backend
// Login and database names come from DATABASE_OWNER_URL, DATABASE_URL and DATABASE_SERVICE_URL.
import pg from "pg";
import { CONNECT_TIMEOUT_MS, pgSsl, urls } from "./env.mjs";

const BASE = "NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS";

export async function setupDatabase() {
  const owner = new URL(urls.owner);
  const app = new URL(urls.app);
  const service = new URL(urls.service);
  const db = decodeURIComponent(owner.pathname.slice(1));
  for (const u of [app, service]) {
    if (u.host !== owner.host || decodeURIComponent(u.pathname.slice(1)) !== db) {
      throw new Error("DATABASE_OWNER_URL, DATABASE_URL and DATABASE_SERVICE_URL must point to the same database");
    }
  }
  const login = (u, passwordVar) => {
    const password = process.env[passwordVar];
    if (!password) throw new Error(`${passwordVar} is empty`);
    return { name: decodeURIComponent(u.username), password };
  };
  const roles = {
    owner: login(owner, "DATABASE_OWNER_PASSWORD"),
    app: login(app, "DATABASE_PASSWORD"),
    service: login(service, "DATABASE_SERVICE_PASSWORD"),
  };

  // the superuser of the official image, on the same server
  const connect = async (database) => {
    const u = new URL(urls.owner);
    u.username = "postgres";
    u.password = encodeURIComponent(process.env.DATABASE_SUPERUSER_PASSWORD);
    u.pathname = `/${encodeURIComponent(database)}`;
    const client = new pg.Client({ connectionString: u.toString(), ssl: pgSsl(), connectionTimeoutMillis: CONNECT_TIMEOUT_MS, application_name: "tut-setup" });
    try {
      await client.connect();
    } catch (e) {
      // the official image takes POSTGRES_PASSWORD only when it creates the volume
      if (e.code === "28P01") {
        throw new Error(
          "the superuser password does not match the one the database volume was created with. " +
            "If the volume holds no data yet: docker compose down -v, then docker compose up -d",
        );
      }
      throw e;
    }
    return client;
  };

  const server = await connect("postgres");
  try {
    const id = (s) => server.escapeIdentifier(s);
    const lit = (s) => server.escapeLiteral(s);
    const exists = async (sql, value) => (await server.query(sql, [value])).rowCount > 0;
    const hasRole = (name) => exists("SELECT 1 FROM pg_roles WHERE rolname = $1", name);

    // shared groups (role names are cluster-wide)
    if (!(await hasRole("tut_authenticated"))) await server.query("CREATE ROLE tut_authenticated NOLOGIN NOINHERIT");
    if (!(await hasRole("tut_backend"))) await server.query("CREATE ROLE tut_backend NOLOGIN");

    // logins: created if missing, attributes and password set on every run
    const ensureLogin = async ({ name, password }, attrs) => {
      const verb = (await hasRole(name)) ? "ALTER" : "CREATE";
      await server.query(`${verb} ROLE ${id(name)} ${attrs} ${BASE} PASSWORD ${lit(password)}`);
    };
    await ensureLogin(roles.owner, "LOGIN INHERIT CONNECTION LIMIT -1");
    await ensureLogin(roles.app, "LOGIN NOINHERIT CONNECTION LIMIT 40");
    await ensureLogin(roles.service, "LOGIN INHERIT CONNECTION LIMIT 15");
    await server.query(`GRANT tut_authenticated TO ${id(roles.app.name)}`); // NOINHERIT: rights only after SET ROLE
    await server.query(`GRANT tut_backend TO ${id(roles.service.name)}`); // INHERIT: always acts with backend rights

    // ICU en-US collation, the same as the original database, so the sort order of existing data stays identical
    if (!(await exists("SELECT 1 FROM pg_database WHERE datname = $1", db))) {
      await server.query(
        `CREATE DATABASE ${id(db)} OWNER ${id(roles.owner.name)} TEMPLATE template0 ENCODING 'UTF8' ` +
          "LOCALE_PROVIDER icu ICU_LOCALE 'en-US' LOCALE 'en_US.UTF-8'",
      );
    }
    await server.query(`REVOKE ALL ON DATABASE ${id(db)} FROM PUBLIC`); // no CONNECT/TEMP for other roles
    await server.query(`GRANT CONNECT ON DATABASE ${id(db)} TO ${id(roles.app.name)}, ${id(roles.service.name)}`);
    await server.query(`ALTER DATABASE ${id(db)} SET timezone TO 'UTC'`);
    await server.query(`ALTER ROLE ${id(roles.app.name)} IN DATABASE ${id(db)} SET statement_timeout = '30s'`);
    await server.query(`ALTER ROLE ${id(roles.app.name)} IN DATABASE ${id(db)} SET idle_in_transaction_session_timeout = '60s'`);
    await server.query(`ALTER ROLE ${id(roles.service.name)} IN DATABASE ${id(db)} SET statement_timeout = '180s'`); // research exports
  } finally {
    await server.end();
  }

  const inDb = await connect(db);
  try {
    await inDb.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
    await inDb.query(`ALTER SCHEMA public OWNER TO ${inDb.escapeIdentifier(roles.owner.name)}`);
  } finally {
    await inDb.end();
  }
  console.log(`database setup ok (${db})`);
}
