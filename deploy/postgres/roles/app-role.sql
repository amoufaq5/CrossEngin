-- The role the API connects as: LOGIN, NOSUPERUSER, NOBYPASSRLS, owning nothing, holding DML on
-- the catalog `migrate` created and nothing else.
--
-- Why it exists. The stack used to connect the API as POSTGRES_USER, which the official image makes
-- a superuser that also holds BYPASSRLS and owns every table `migrate` creates — any one of the
-- three makes every row-level-security policy inert for that session. Tenant isolation then rested
-- on the stores' own `tenant_id` predicates alone. They hold, measured; the policies are the second
-- belt, and a second belt that no statement consults is a declaration and not a control.
--
-- Run by the one-shot `app-role` service on EVERY `up`, after `migrate`, as POSTGRES_USER — never
-- from /docker-entrypoint-initdb.d, which runs only on a volume's first initialisation and runs
-- before the `meta` schema exists. Every statement is idempotent, so a re-run converges: the
-- password follows the env var (rotate by changing it and re-running `up`), the attributes are
-- re-asserted, and every table `migrate` added since the last run is granted.
--
-- The name and password come from the environment through \getenv, never from argv (ADR-0301): a
-- compose `command:` is readable by anyone who can run `ps` on the host.
\set ON_ERROR_STOP on

\getenv app_user CROSSENGIN_APP_DB_USER
\getenv app_password CROSSENGIN_APP_DB_PASSWORD
\getenv owner_password PGPASSWORD
\getenv tenant_owner CROSSENGIN_TENANT_SCHEMA_OWNER
\if :{?tenant_owner}
\else
  \set tenant_owner ''
\endif
\if :{?app_user}
\else
  \set app_user ''
\endif
\if :{?app_password}
\else
  \set app_password ''
\endif
\if :{?owner_password}
\else
  \set owner_password ''
\endif
-- The store the API serves (OPERATE_STORE, ADR-0547). On --store pg-columns a company with an industry
-- pack or its own activated design is served from its own schema, and the confined role this step
-- makes holds no CREATE on the database, so without a schema owner every such schema is refused —
-- measured, assigning a pack answered an unclassified 500 (`permission denied for database`). So on
-- that store an unset TENANT_SCHEMA_OWNER means the shipped name rather than none. Not on --store pg,
-- which creates no per-tenant schema: there the role would only give the app a SET ROLE to something
-- holding CREATE on the database, for nothing. The opt-out below (the API on the owner) still provisions
-- nothing, because the owner can create schemas itself. The API adopts the role this provisions only
-- when it carries the marker below, so the two cannot disagree about whether it exists.
\getenv store CROSSENGIN_STORE
\if :{?store}
\else
  \set store ''
\endif
SELECT (:'tenant_owner' = '' AND :'store' = 'pg-columns') AS tenant_owner_defaulted \gset
\if :tenant_owner_defaulted
  \set tenant_owner 'crossengin_tenant_schemas'
\endif

-- Refusals first, before any role is touched. Each raises through \gexec, so a refusal is one
-- named sentence and a non-zero exit, and `api` (which waits on this service) never starts.
SELECT format('DO $r$ BEGIN RAISE EXCEPTION %L; END $r$', refusal)
  FROM (
    SELECT CASE
      WHEN :'app_user' = '' THEN
        'app-role: POSTGRES_APP_USER is empty -- set it in deploy/.env (crossengin_app is the shipped name)'
      -- POSTGRES_APP_USER = POSTGRES_USER is the declared opt-out handled below the refusals, so
      -- none of the password or role checks applies to it.
      WHEN :'app_user' = current_user THEN NULL
      WHEN :'app_password' = '' THEN
        'app-role: POSTGRES_APP_PASSWORD is empty -- an upgraded deployment gains it here; add the line from deploy/.env.example '
        || '(openssl rand -hex 24) and re-run up, or keep the API on the owner as before by setting POSTGRES_APP_USER and '
        || 'POSTGRES_APP_PASSWORD to the POSTGRES_USER and POSTGRES_PASSWORD values (deploy/README.md, "The database roles")'
      -- Compose falls the password back to the owner's when POSTGRES_APP_PASSWORD is unset, which is
      -- right only for the opt-out above. A named app role holding the owner's password would make
      -- one leaked secret open both roles, so a half-configured .env is refused here instead.
      WHEN :'owner_password' <> '' AND :'app_password' = :'owner_password' THEN
        'app-role: POSTGRES_APP_PASSWORD is unset or equal to POSTGRES_PASSWORD, and ' || :'app_user'
        || ' is not the owner; give it its own password (openssl rand -hex 24), or set POSTGRES_APP_USER '
        || 'to POSTGRES_USER to keep the API on the owner (deploy/README.md, "The database roles")'
      WHEN starts_with(:'app_password', 'REPLACE_WITH_') THEN
        'app-role: POSTGRES_APP_PASSWORD still holds the .env.example placeholder, which is published in this repository; '
        || 'replace it (openssl rand -hex 24)'
      WHEN length(:'app_password') < 16 THEN
        'app-role: POSTGRES_APP_PASSWORD is shorter than 16 characters; use openssl rand -hex 24'
      -- A superuser has every role's privileges, and is about to be altered NOSUPERUSER below, so
      -- only a NON-superuser's membership is the defect here.
      WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user' AND NOT rolsuper)
           AND pg_has_role(:'app_user', current_user, 'USAGE') THEN
        'app-role: ' || :'app_user' || ' is a member of ' || current_user
        || ', so it holds the owner''s privileges and bypasses every policy; revoke that membership'
      WHEN EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'meta' AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = :'app_user')
      ) THEN
        'app-role: ' || :'app_user' || ' owns a table in schema meta, and an owner bypasses its policies; '
        || 'ALTER TABLE ... OWNER TO ' || current_user || ' first'
      WHEN to_regnamespace('meta') IS NULL THEN
        'app-role: schema meta does not exist -- this runs after migrate; did migrate succeed?'
    END AS refusal
  ) r
 WHERE refusal IS NOT NULL
\gexec

-- The background workers' two probe functions (ADR-0623; the notification drain reads the first too,
-- ADR-0632): which tenants have queued work due, and a
-- digest per tenant of its workflow definitions. SECURITY DEFINER and owned by this runner, which owns
-- the tables, so they answer across tenants for a role the tenant-isolation policies confine; each
-- returns a tenant id (and a digest) and nothing of the rows. Created before the opt-out below because
-- the owner uses them too, and replaced on every run so a deployment's copy follows the binary.
\ir work-probe.sql

-- The opt-out. Naming the owner keeps the API connecting as it, which is the pre-split behaviour:
-- correct answers, every policy inert. Said here and by the API's own boot line on every start,
-- which is the record that the choice was made; nothing is created or granted.
SELECT (:'app_user' = current_user) AS app_is_owner \gset
\if :app_is_owner
  \echo 'app-role: POSTGRES_APP_USER names POSTGRES_USER, so the API connects as the catalog owner and every row-level-security policy is inert for it; nothing was created. deploy/README.md, "The database roles".'
  \quit
\endif

SELECT format('CREATE ROLE %I LOGIN', :'app_user')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')
\gexec

-- Re-asserted on every run, so a role an operator created by hand is brought to the contract too.
-- An attribute is named only when the role holds it: Postgres refuses NOSUPERUSER / NOREPLICATION
-- (and NOBYPASSRLS) from a runner lacking that attribute even when it changes nothing, and a managed
-- provider's admin role (Supabase's `postgres`) is not a superuser. A role that does hold one then
-- needs a runner entitled to remove it, which is the refusal it should be.
-- %L quotes the password; it reaches this server as a literal in one statement and no log line
-- under the image's default log_statement = none.
SELECT format(
  'ALTER ROLE %I WITH LOGIN NOCREATEDB NOCREATEROLE%s%s%s PASSWORD %L',
  r.rolname,
  CASE WHEN r.rolsuper THEN ' NOSUPERUSER' ELSE '' END,
  CASE WHEN r.rolbypassrls THEN ' NOBYPASSRLS' ELSE '' END,
  CASE WHEN r.rolreplication THEN ' NOREPLICATION' ELSE '' END,
  :'app_password')
  FROM pg_roles r WHERE r.rolname = :'app_user'
\gexec

-- The membership refusal above skips a superuser, because a superuser answers `pg_has_role` true
-- for every role. So a hand-made role that was SUPERUSER *and* a member of the owner reached here,
-- lost the first attribute and kept the second — measured, it then read `row_security_active = f`
-- while this script reported it ready. Asked again now that the answer means membership.
SELECT format('DO $r$ BEGIN RAISE EXCEPTION %L; END $r$',
  'app-role: ' || :'app_user' || ' is a member of ' || current_user
  || ', so it holds the owner''s privileges and bypasses every policy; revoke that membership')
 WHERE pg_has_role(:'app_user', current_user, 'USAGE')
\gexec

SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'app_user') \gexec
SELECT format('GRANT USAGE ON SCHEMA meta, public TO %I', :'app_user') \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA meta TO %I', :'app_user') \gexec
SELECT format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA meta TO %I', :'app_user') \gexec
SELECT format('GRANT EXECUTE ON FUNCTION meta.ce_tenants_with_due_work(text, timestamptz) TO %I', :'app_user') \gexec
SELECT format('GRANT EXECUTE ON FUNCTION meta.ce_workflow_definition_fingerprints() TO %I', :'app_user') \gexec
-- The applier's own bookkeeping is not the API's: a role that could write it could make the next
-- `apply` skip a statement it believes already ran. Not a catalogued table, so the grant above is
-- the only thing that reached it.
SELECT format('REVOKE ALL ON meta._meta_migrations FROM %I', :'app_user')
 WHERE to_regclass('meta._meta_migrations') IS NOT NULL
\gexec

-- For a table the owner creates between two runs of this step (`docker compose run --rm migrate`).
SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA meta GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
  current_user, :'app_user') \gexec
SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA meta GRANT USAGE, SELECT ON SEQUENCES TO %I',
  current_user, :'app_user') \gexec

-- A table the catalog fences against a tenant DELETE (a restrictive `FOR DELETE USING (false)`
-- policy, ADR-0400 and after) answers a fenced DELETE with `DELETE 0` and no error code, which a
-- caller cannot tell from an empty scope. The privilege is taken away as well, so the same statement
-- from this role is refused `42501 permission denied` by name. Derived from the policies themselves
-- rather than listed, so a fence `migrate` adds is followed on the next run, and re-applied after the
-- blanket GRANT above on every run. The owner keeps DELETE, so the Article 17 erasure — which refuses
-- a session RLS confines and so never runs as this role — is untouched.
SELECT format('REVOKE DELETE ON %I.%I FROM %I', n.nspname, c.relname, :'app_user')
  FROM pg_policy p
  JOIN pg_class c ON c.oid = p.polrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'meta' AND p.polcmd = 'd' AND NOT p.polpermissive
   AND pg_get_expr(p.polqual, p.polrelid) = 'false'
\gexec

-- The role per-tenant schemas are created as and owned by (ADR-0491), opt-in through
-- TENANT_SCHEMA_OWNER. Only `--store pg-columns --per-tenant-manifests` creates such schemas
-- (`t_<hex>`, ADR-0314), and without this role it cannot: the confined app role holds no CREATE on
-- the database, so every activated manifest was refused to the JSONB fallback (measured, `42501
-- permission denied for database`). Granting the app CREATE instead made the app own the schema,
-- and then the Article 17 deletion role could DROP it only as a member of the app role — inheriting
-- UPDATE on every meta table beside BYPASSRLS. This role owns the per-tenant schemas and nothing
-- else: NOLOGIN, NOSUPERUSER, NOBYPASSRLS, a member of no role, holding CREATE on the database and
-- USAGE on public. The app may SET ROLE to it (for the one transaction that applies a tenant's DDL)
-- and inherits nothing from it, so row-level security confines the app on the tenant's tables, which
-- it no longer owns; the eraser-role step makes the deletion role a member that inherits and cannot
-- SET ROLE, which is exactly what DROP SCHEMA needs.
\set tenant_marker 'crossengin:tenant-schema-owner'
SELECT (:'tenant_owner' = '') AS tenant_owner_unset \gset
\if :tenant_owner_unset
\else
\if :tenant_owner_defaulted
  \echo 'app-role: --store pg-columns (OPERATE_STORE) and TENANT_SCHEMA_OWNER unset, so per-tenant schemas are owned by crossengin_tenant_schemas (ADR-0547)'
\endif
SELECT format('DO $r$ BEGIN RAISE EXCEPTION %L; END $r$', refusal)
  FROM (
    SELECT CASE
      WHEN :'tenant_owner' !~ '^[a-z_][a-z0-9_]{0,62}$' THEN
        'app-role: TENANT_SCHEMA_OWNER must be a lowercase identifier (crossengin_tenant_schemas is the shipped name)'
      WHEN :'tenant_owner' = :'app_user' OR :'tenant_owner' = current_user THEN
        'app-role: TENANT_SCHEMA_OWNER names ' || :'tenant_owner'
        || '; the per-tenant schema owner must be its own role (crossengin_tenant_schemas is the shipped name)'
      -- An existing role is adopted only if this step made it: a LOGIN role, or one owning anything,
      -- would hand the app and the deletion role whatever it already holds.
      WHEN EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = :'tenant_owner'
                    AND coalesce(shobj_description(r.oid, 'pg_authid'), '') <> :'tenant_marker') THEN
        'app-role: TENANT_SCHEMA_OWNER names ' || :'tenant_owner'
        || ', a role this step did not create; name a new role (crossengin_tenant_schemas is the shipped name)'
      WHEN EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles o ON o.oid = m.member
                    WHERE o.rolname = :'tenant_owner') THEN
        'app-role: ' || :'tenant_owner' || ' is a member of a role, and the app and the deletion role '
        || 'would reach whatever it inherits; REVOKE that membership'
      WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname IN ('meta', 'public')
                      AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = :'tenant_owner')) THEN
        'app-role: ' || :'tenant_owner' || ' owns a table in schema meta or public; '
        || 'ALTER TABLE ... OWNER TO ' || current_user || ' first'
    END AS refusal
  ) r
 WHERE refusal IS NOT NULL
\gexec
SELECT format('CREATE ROLE %I NOLOGIN', :'tenant_owner')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'tenant_owner')
\gexec
SELECT format('COMMENT ON ROLE %I IS %L', :'tenant_owner', :'tenant_marker') \gexec
SELECT format(
  'ALTER ROLE %I WITH NOLOGIN NOCREATEDB NOCREATEROLE%s%s%s',
  r.rolname,
  CASE WHEN r.rolsuper THEN ' NOSUPERUSER' ELSE '' END,
  CASE WHEN r.rolbypassrls THEN ' NOBYPASSRLS' ELSE '' END,
  CASE WHEN r.rolreplication THEN ' NOREPLICATION' ELSE '' END)
  FROM pg_roles r WHERE r.rolname = :'tenant_owner'
\gexec
SELECT format('GRANT CREATE ON DATABASE %I TO %I', current_database(), :'tenant_owner') \gexec
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'tenant_owner') \gexec
-- SET without INHERIT on PG 16 and later, so the app can become the owner for one transaction and
-- holds none of its privileges otherwise. Before 16 a membership always carries SET, and INHERIT is a
-- property of the member, so the app is made NOINHERIT; it holds no other membership (refused above).
SELECT CASE WHEN current_setting('server_version_num')::int >= 160000
         THEN format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', :'tenant_owner', :'app_user')
         ELSE format('GRANT %I TO %I', :'tenant_owner', :'app_user') END \gexec
SELECT format('ALTER ROLE %I NOINHERIT', :'app_user')
 WHERE current_setting('server_version_num')::int < 160000
\gexec
-- A schema the app created and owns (before this role existed, under a hand-granted CREATE) is moved
-- to the owner with every table in it, so one role owns every per-tenant schema and the deletion
-- role's one membership reaches them all. Then the app is (re-)granted what the store issues, on
-- every per-tenant schema the owner holds, so a table added between two runs is covered too.
SELECT stmt
  FROM pg_namespace n
  CROSS JOIN LATERAL unnest(ARRAY[format('ALTER SCHEMA %I OWNER TO %I', n.nspname, :'tenant_owner')]
    || ARRAY(SELECT format('ALTER TABLE %I.%I OWNER TO %I', n.nspname, c.relname, :'tenant_owner')
               FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p')
                AND c.relowner = n.nspowner)) AS stmt
 WHERE n.nspname ~ '^t_[0-9a-f]{32}$'
   AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = :'app_user')
\gexec
SELECT stmt
  FROM pg_namespace n
  CROSS JOIN LATERAL unnest(ARRAY[
    format('GRANT USAGE ON SCHEMA %I TO %I', n.nspname, :'app_user'),
    format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', n.nspname, :'app_user')
  ]) AS stmt
 WHERE n.nspname ~ '^t_[0-9a-f]{32}$'
   AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = :'tenant_owner')
\gexec
SELECT format(
  'app-role: per-tenant schemas are owned by %s -- login=%s superuser=%s bypassrls=%s memberships=%s; owns %s per-tenant schema(s); %s may SET ROLE to it and inherits nothing from it',
  r.rolname, r.rolcanlogin, r.rolsuper, r.rolbypassrls,
  (SELECT count(*) FROM pg_auth_members m WHERE m.member = r.oid),
  (SELECT count(*) FROM pg_namespace n WHERE n.nspowner = r.oid AND n.nspname ~ '^t_[0-9a-f]{32}$'),
  :'app_user') AS tenant_schema_owner
  FROM pg_roles r WHERE r.rolname = :'tenant_owner';
\endif

-- The result, read back from the catalog rather than asserted: what the API's own boot line will say.
SELECT format(
  'app-role: %s is ready -- superuser=%s bypassrls=%s; DML on %s of %s catalog tables in meta (DELETE withheld on %s fenced); owns %s of them',
  r.rolname, r.rolsuper, r.rolbypassrls,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'meta' AND c.relkind IN ('r', 'p') AND c.relname <> '_meta_migrations'
      AND has_table_privilege(r.rolname, c.oid, 'SELECT') AND has_table_privilege(r.rolname, c.oid, 'INSERT')
      AND has_table_privilege(r.rolname, c.oid, 'UPDATE') AND has_table_privilege(r.rolname, c.oid, 'DELETE')),
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'meta' AND c.relkind IN ('r', 'p') AND c.relname <> '_meta_migrations'),
  (SELECT count(DISTINCT c.oid) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'meta' AND p.polcmd = 'd' AND NOT p.polpermissive
      AND has_table_privilege(r.rolname, c.oid, 'SELECT')
      AND NOT has_table_privilege(r.rolname, c.oid, 'DELETE')),
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'meta' AND c.relowner = r.oid)) AS app_role
  FROM pg_roles r WHERE r.rolname = :'app_user';
