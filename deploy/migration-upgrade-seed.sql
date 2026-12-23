-- Rows for the migration upgrade test (deploy/ci-migration-upgrade.sh, ADR-0588), written into a
-- database that holds the BASE ref's catalog, before the current `crossengin apply` runs.
--
-- Rows matter because the reconciler plans differently on a populated table: a type change, a
-- NOT NULL tightening and a constraint the existing rows might violate are reported rather than
-- planned there, and a step that is planned has to succeed against rows that exist. An empty
-- database exercises none of that.
--
-- Only tables and columns that have been stable for many increments, so the seed applies to any
-- recent base: tenants, users and their memberships, the document store's records and the audit
-- log. A base whose catalog predates one of these columns fails here by name, which is the right
-- way for this file to go stale. Run as the database owner, so row-level security does not apply.
BEGIN;

INSERT INTO meta.tenants (id, slug, name, schema_name) VALUES
  ('01900000-0000-7000-8000-000000000001', 'upgrade-alpha', 'Upgrade Alpha', 't_upgrade_alpha'),
  ('01900000-0000-7000-8000-000000000002', 'upgrade-beta', 'Upgrade Beta', 't_upgrade_beta');

INSERT INTO meta.users (id, email, display_name) VALUES
  ('01900000-0000-7000-8000-0000000000a1', 'alpha.admin@example.test', 'Alpha Admin'),
  ('01900000-0000-7000-8000-0000000000b1', 'beta.admin@example.test', NULL);

INSERT INTO meta.user_tenant_membership (user_id, tenant_id, primary_role, secondary_roles) VALUES
  ('01900000-0000-7000-8000-0000000000a1', '01900000-0000-7000-8000-000000000001', 'erp_admin', ARRAY['controller']),
  ('01900000-0000-7000-8000-0000000000b1', '01900000-0000-7000-8000-000000000002', 'erp_admin', ARRAY[]::TEXT[]);

INSERT INTO meta.operate_entity_records (tenant_id, entity, record_id, document)
SELECT t.id, e.entity, e.entity || '-' || g::text,
       jsonb_build_object('id', e.entity || '-' || g::text, 'name', 'Seed ' || g::text, 'amount', (g * 10.5)::text)
FROM meta.tenants t
CROSS JOIN (VALUES ('Account'), ('Invoice'), ('Vendor')) AS e(entity)
CROSS JOIN generate_series(1, 25) AS g
WHERE t.slug LIKE 'upgrade-%';

INSERT INTO meta.audit_log (tenant_id, actor, operation, entity, entity_id, after)
SELECT t.id, jsonb_build_object('kind', 'system', 'id', 'migration-upgrade-seed'),
       'create', 'Invoice', 'Invoice-' || g::text, jsonb_build_object('n', g)
FROM meta.tenants t
CROSS JOIN generate_series(1, 10) AS g
WHERE t.slug LIKE 'upgrade-%';

COMMIT;
