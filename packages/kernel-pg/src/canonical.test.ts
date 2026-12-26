import { describe, expect, it } from "vitest";
import {
  META_TABLES,
  tenantDeleteFencedTables,
  type TableDefinition,
} from "@crossengin/kernel/bootstrap";

import {
  APPLIER_OWNED_TABLES,
  COMMAND_TO_POLCMD,
  DEFAULT_ON_DELETE,
  DEFAULT_ON_UPDATE,
  DEFAULT_POLICY_COMMAND,
  DEFAULT_POLICY_PERMISSIVE,
  DEFAULT_POLICY_ROLES,
  PG_NAME_MAX_LENGTH,
  PG_TYPE_ALIASES,
  POLCMD_TO_COMMAND,
  canonicalPgDefault,
  canonicalPgType,
  canonicalPolicyCommand,
  canonicalPolicyRoles,
  declaredCheckConstraints,
  declaredConstraintOnDelete,
  declaredConstraintOnUpdate,
  declaredConstraintTarget,
  declaredForeignKeyConstraints,
  declaredForeignKeys,
  declaredOnDelete,
  declaredPolicyCommand,
  declaredPolicyPermissive,
  declaredPolicyRoles,
  declaredUniqueConstraints,
  expectedCheckConstraintNames,
  expectedIndexNames,
  makeObjectName,
  policyCommandToPolcmd,
  samePolicyRoles,
} from "./canonical.js";

describe("APPLIER_OWNED_TABLES", () => {
  it("names the applier's own bookkeeping table", () => {
    expect(APPLIER_OWNED_TABLES.has("_meta_migrations")).toBe(true);
  });

  it("does not shadow a catalog table", () => {
    for (const name of APPLIER_OWNED_TABLES) {
      expect(META_TABLES.some((t) => t.name === name)).toBe(false);
    }
  });
});

describe("canonicalPgType", () => {
  it("rewrites TIMESTAMPTZ the way format_type prints it", () => {
    // 425 columns in the catalog declare TIMESTAMPTZ; comparing the raw spellings reported every
    // one of them as drifted.
    expect(canonicalPgType("TIMESTAMPTZ")).toBe("timestamp with time zone");
  });

  it("is already canonical for the printed form, so it is idempotent", () => {
    expect(canonicalPgType("timestamp with time zone")).toBe("timestamp with time zone");
    expect(canonicalPgType(canonicalPgType("TIMESTAMPTZ"))).toBe("timestamp with time zone");
  });

  it("expands CHAR and VARCHAR", () => {
    expect(canonicalPgType("CHAR(64)")).toBe("character(64)");
    expect(canonicalPgType("VARCHAR(20)")).toBe("character varying(20)");
  });

  it("strips whitespace inside a precision list", () => {
    expect(canonicalPgType("NUMERIC(12, 6)")).toBe("numeric(12,6)");
    expect(canonicalPgType("numeric(12,6)")).toBe("numeric(12,6)");
  });

  it("maps the integer and float aliases", () => {
    expect(canonicalPgType("INT")).toBe("integer");
    expect(canonicalPgType("INT4")).toBe("integer");
    expect(canonicalPgType("INT8")).toBe("bigint");
    expect(canonicalPgType("INT2")).toBe("smallint");
    expect(canonicalPgType("FLOAT8")).toBe("double precision");
    expect(canonicalPgType("BOOL")).toBe("boolean");
    expect(canonicalPgType("DECIMAL(4,2)")).toBe("numeric(4,2)");
  });

  it("keeps an array suffix and canonicalizes the element type", () => {
    expect(canonicalPgType("TEXT[]")).toBe("text[]");
    expect(canonicalPgType("TIMESTAMPTZ[]")).toBe("timestamp with time zone[]");
    expect(canonicalPgType("TEXT [ ]")).toBe("text[]");
    expect(canonicalPgType("TEXT[][]")).toBe("text[][]");
  });

  it("puts a time precision inside the name, where Postgres puts it", () => {
    expect(canonicalPgType("TIMESTAMPTZ(3)")).toBe("timestamp(3) with time zone");
    expect(canonicalPgType("TIMETZ(0)")).toBe("time(0) with time zone");
  });

  it("distinguishes the two timestamp flavours", () => {
    expect(canonicalPgType("TIMESTAMP")).toBe("timestamp without time zone");
    expect(canonicalPgType("TIMESTAMPTZ")).not.toBe(canonicalPgType("TIMESTAMP"));
  });

  it("leaves a type it has no alias for alone but lowercases it", () => {
    expect(canonicalPgType("JSONB")).toBe("jsonb");
    expect(canonicalPgType("UUID")).toBe("uuid");
    expect(canonicalPgType("TEXT")).toBe("text");
  });

  it("handles an empty string", () => {
    expect(canonicalPgType("")).toBe("");
  });

  it("never maps two distinct declared types onto one canonical form", () => {
    const seen = new Map<string, string>();
    for (const [alias, target] of Object.entries(PG_TYPE_ALIASES)) {
      const prior = seen.get(target);
      // Several aliases legitimately share a target (int/int4 -> integer); what must not happen is
      // an alias mapping onto a *different* alias's declared name.
      if (prior !== undefined) expect(PG_TYPE_ALIASES[prior]).toBe(target);
      seen.set(target, alias);
    }
    expect(seen.size).toBeGreaterThan(0);
  });
});

describe("canonicalPgDefault", () => {
  it("is null for an absent default", () => {
    expect(canonicalPgDefault(null)).toBeNull();
    expect(canonicalPgDefault(undefined)).toBeNull();
    expect(canonicalPgDefault("   ")).toBeNull();
  });

  it("equates a string literal with the cast Postgres adds to it", () => {
    expect(canonicalPgDefault("'active'")).toBe(canonicalPgDefault("'active'::text"));
  });

  it("strips a cast carrying a precision or an array suffix", () => {
    expect(canonicalPgDefault("'{}'::jsonb")).toBe("'{}'");
    expect(canonicalPgDefault("'x'::character varying(20)")).toBe("'x'");
    expect(canonicalPgDefault("'{}'::text[]")).toBe("'{}'");
  });

  it("unwraps the parentheses Postgres adds around a re-rendered default", () => {
    expect(canonicalPgDefault("('{}'::jsonb)")).toBe("'{}'");
  });

  it("leaves a function call alone", () => {
    expect(canonicalPgDefault("uuid_generate_v7()")).toBe("uuid_generate_v7()");
    expect(canonicalPgDefault("now()")).toBe("now()");
  });

  it("does not strip a cast that sits inside a call", () => {
    expect(canonicalPgDefault("nextval('s'::regclass)")).toBe("nextval('s'::regclass)");
  });

  it("normalizes case and whitespace", () => {
    expect(canonicalPgDefault("  NOW()  ")).toBe("now()");
    expect(canonicalPgDefault("FALSE")).toBe("false");
  });

  it("agrees on the literal defaults the catalog actually uses", () => {
    for (const declared of [
      "'active'",
      "'eu'",
      "'small'",
      "'simple'",
      "false",
      "0",
      "'[]'::jsonb",
    ]) {
      const live = declared.includes("::") ? declared : `${declared}::text`;
      expect(canonicalPgDefault(declared)).toBe(canonicalPgDefault(live));
    }
  });
});

const TABLE: TableDefinition = {
  schema: "meta",
  name: "widgets",
  columns: [
    { name: "id", type: "UUID", notNull: true },
    { name: "code", type: "TEXT", notNull: true, unique: { constraintName: "widgets_code_key" } },
    { name: "label", type: "TEXT" },
  ],
  primaryKey: ["id"],
  uniqueConstraints: [{ name: "widgets_label_code_key", columns: ["label", "code"] }],
  indexes: [{ name: "idx_widgets_label", columns: ["label"] }],
};

describe("expectedIndexNames", () => {
  it("separates plain indexes from constraint-backed ones", () => {
    const expected = expectedIndexNames(TABLE);
    expect([...expected.indexes]).toEqual(["idx_widgets_label"]);
    expect([...expected.constraints].sort()).toEqual([
      "widgets_code_key",
      "widgets_label_code_key",
    ]);
  });

  it("derives the Postgres name for an unnamed column UNIQUE", () => {
    const expected = expectedIndexNames({
      ...TABLE,
      uniqueConstraints: undefined,
      columns: [{ name: "slug", type: "TEXT", unique: true }],
    });
    expect([...expected.constraints]).toEqual(["widgets_slug_key"]);
  });

  it("is empty for a table declaring neither", () => {
    const expected = expectedIndexNames({
      schema: "meta",
      name: "bare",
      columns: [{ name: "id", type: "UUID" }],
    });
    expect(expected.indexes.size).toBe(0);
    expect(expected.constraints.size).toBe(0);
  });

  it("accounts for every constraint-backed index in the real catalog", () => {
    // The gap this closes: 117 live indexes were reported as removed because they are created by a
    // UNIQUE constraint and so never appear in `table.indexes`.
    let constraintBacked = 0;
    for (const table of META_TABLES) {
      const expected = expectedIndexNames(table);
      constraintBacked += expected.constraints.size;
      for (const idx of table.indexes ?? []) {
        expect(expected.indexes.has(idx.name)).toBe(true);
      }
    }
    expect(constraintBacked).toBeGreaterThan(100);
  });
});

describe("declaredOnDelete", () => {
  it("is RESTRICT when the reference omits it, because that is what the emitter writes", () => {
    expect(declaredOnDelete({ schema: "meta", table: "users", column: "id" })).toBe("RESTRICT");
    expect(DEFAULT_ON_DELETE).toBe("RESTRICT");
  });

  it("is whatever the reference declares", () => {
    expect(
      declaredOnDelete({ schema: "meta", table: "tenants", column: "id", onDelete: "CASCADE" }),
    ).toBe("CASCADE");
    expect(
      declaredOnDelete({ schema: "meta", table: "tenants", column: "id", onDelete: "SET NULL" }),
    ).toBe("SET NULL");
  });
});

describe("declaredForeignKeys", () => {
  const table: TableDefinition = {
    schema: "meta",
    name: "children",
    columns: [
      { name: "id", type: "UUID", notNull: true },
      {
        name: "tenant_id",
        type: "UUID",
        references: { schema: "meta", table: "tenants", column: "id", onDelete: "CASCADE" },
      },
      { name: "owner_id", type: "UUID", references: { table: "users", column: "id" } },
      { name: "label", type: "TEXT" },
    ],
  };

  it("finds one per column carrying a reference", () => {
    const fks = declaredForeignKeys(table);
    expect(fks.map((f) => f.column)).toEqual(["tenant_id", "owner_id"]);
  });

  it("predicts the name Postgres gives an inline reference", () => {
    expect(declaredForeignKeys(table)[0]?.expectedConstraintName).toBe("children_tenant_id_fkey");
  });

  it("resolves an unqualified target to the table's own schema", () => {
    // An unqualified REFERENCES resolves through the search path, which for the meta-schema is
    // the schema the table lives in.
    expect(declaredForeignKeys(table)[1]?.targetSchema).toBe("meta");
  });

  it("carries the effective onDelete for each", () => {
    const fks = declaredForeignKeys(table);
    expect(fks[0]?.onDelete).toBe("CASCADE");
    expect(fks[1]?.onDelete).toBe("RESTRICT");
  });

  it("is empty for a table with no references", () => {
    expect(declaredForeignKeys({ ...table, columns: [{ name: "id", type: "UUID" }] })).toEqual([]);
  });

  it("finds every reference in the real catalog and names them uniquely per table", () => {
    let total = 0;
    for (const t of META_TABLES) {
      const fks = declaredForeignKeys(t);
      total += fks.length;
      expect(new Set(fks.map((f) => f.expectedConstraintName)).size).toBe(fks.length);
    }
    expect(total).toBeGreaterThan(100);
  });
});

describe("policy command canonicalization", () => {
  it("maps every polcmd character to its command", () => {
    expect(canonicalPolicyCommand("*")).toBe("ALL");
    expect(canonicalPolicyCommand("r")).toBe("SELECT");
    expect(canonicalPolicyCommand("a")).toBe("INSERT");
    expect(canonicalPolicyCommand("w")).toBe("UPDATE");
    expect(canonicalPolicyCommand("d")).toBe("DELETE");
  });

  it("maps every command back to its polcmd character", () => {
    expect(policyCommandToPolcmd("ALL")).toBe("*");
    expect(policyCommandToPolcmd("SELECT")).toBe("r");
    expect(policyCommandToPolcmd("INSERT")).toBe("a");
    expect(policyCommandToPolcmd("UPDATE")).toBe("w");
    expect(policyCommandToPolcmd("DELETE")).toBe("d");
  });

  it("round-trips both ways for every command", () => {
    for (const [char, command] of Object.entries(POLCMD_TO_COMMAND)) {
      expect(policyCommandToPolcmd(command)).toBe(char);
      expect(canonicalPolicyCommand(policyCommandToPolcmd(command))).toBe(command);
    }
    expect(Object.keys(POLCMD_TO_COMMAND)).toHaveLength(5);
    expect(Object.keys(COMMAND_TO_POLCMD)).toHaveLength(5);
  });

  it("tolerates the padding a char column can carry", () => {
    expect(canonicalPolicyCommand(" r ")).toBe("SELECT");
  });

  it("returns null for a character it does not know, rather than guessing ALL", () => {
    // A future Postgres command must not make every policy using it read as drifted back to ALL.
    expect(canonicalPolicyCommand("m")).toBeNull();
    expect(canonicalPolicyCommand("")).toBeNull();
  });

  it("treats an omitted command as ALL, which is what CREATE POLICY does", () => {
    expect(DEFAULT_POLICY_COMMAND).toBe("ALL");
    expect(declaredPolicyCommand({ name: "p", using: "true" })).toBe("ALL");
    expect(declaredPolicyCommand({ name: "p", using: "true", command: "ALL" })).toBe("ALL");
    expect(declaredPolicyCommand({ name: "p", using: "true", command: "DELETE" })).toBe("DELETE");
  });
});

describe("policy role canonicalization", () => {
  it("treats an omitted role list as PUBLIC, which is what CREATE POLICY does", () => {
    expect([...DEFAULT_POLICY_ROLES]).toEqual(["PUBLIC"]);
    expect([...declaredPolicyRoles({ name: "p", using: "true" })]).toEqual(["PUBLIC"]);
  });

  it("treats an empty role list as absent, not as a grant to nobody", () => {
    expect([...declaredPolicyRoles({ name: "p", using: "true", roles: [] })]).toEqual(["PUBLIC"]);
  });

  it("matches an explicitly declared PUBLIC against the default", () => {
    expect(
      samePolicyRoles(declaredPolicyRoles({ name: "p", using: "true", roles: ["PUBLIC"] }), [
        "PUBLIC",
      ]),
    ).toBe(true);
    expect(
      samePolicyRoles(declaredPolicyRoles({ name: "p", using: "true", roles: ["public"] }), [
        "PUBLIC",
      ]),
    ).toBe(true);
  });

  it("sorts, because polroles comes back in oid order and not declaration order", () => {
    expect([...canonicalPolicyRoles(["b", "a", "c"])]).toEqual(["a", "b", "c"]);
    expect(samePolicyRoles(["app_writer", "app_reader"], ["app_reader", "app_writer"])).toBe(true);
  });

  it("leaves a role name's case alone, since Postgres stores a quoted identifier as written", () => {
    expect([...canonicalPolicyRoles(["App_Reader"])]).toEqual(["App_Reader"]);
    expect(samePolicyRoles(["App_Reader"], ["app_reader"])).toBe(false);
  });

  it("sees a narrowed and a widened grant as different", () => {
    expect(samePolicyRoles(["PUBLIC"], ["app_reader"])).toBe(false);
    expect(samePolicyRoles(["app_reader"], ["app_reader", "app_writer"])).toBe(false);
  });

  it("does not mutate the list it was given", () => {
    const roles = ["b", "a"];
    canonicalPolicyRoles(roles);
    expect(roles).toEqual(["b", "a"]);
  });

  /**
   * A policy is scoped to one command **iff its name says so**.
   *
   * This was a hand-maintained list of eight until ADR-0332's 29-table split made it seventy-eight,
   * at which point it became exactly the shape ADR-0288 is the standing lesson about: a fact with
   * two copies, where a policy missing from one copy is invisible. The rule cannot go stale, and it
   * asserts something the list did not — that the catalog's naming convention and its scoping are
   * two statements of the same fact, so a policy *named* `_platform_read` cannot quietly be
   * `ALL`-scope (which is the defect the split exists to close, since on an `ALL` policy the
   * `USING` expression also serves as the `WITH CHECK`).
   *
   * `_platform_audit_read` / `_platform_audit_write` are ADR-0313's and ADR-0331's spelling on
   * `meta.audit_log`, matched by the optional `audit_` group rather than renamed, because the names
   * are what deployments already hold.
   *
   * ADR-0409 generalised that optional group rather than adding an alternative beside it: the
   * segment between `_platform_` and the command word names **which grant** the arm reads, and
   * `audit_` was its first member. It is an explicit alternation and not `[a-z_]+?_`, so each new
   * grant qualifier is a deliberate addition — and `review_` and `activation_` arrived together
   * because a table with two read grants needs two distinct matching names and only `_platform_read`
   * was available under the old form.
   *
   * Note what the group does **not** admit, which decided ADR-0409's shape: a name ending
   * `_tenant_or_platform_review` is not in this vocabulary, because it names the grant and not the
   * command. So the alternative of keeping that name on a `SELECT`-scoped arm — which would have
   * made the surviving name describe its policy exactly — trips the else-branch below, and
   * admitting it would break the biconditional for the `_tenant_or_platform_*` family, whose other
   * member (`audit_integrity_verdicts_tenant_or_platform_audit`) is `ALL`-scope.
   */
  const NARROWED_NAME =
    /(_platform_(audit_|review_|activation_)?(read|write|update)|_no_tenant_delete)$/;

  it("scopes a policy to one command iff its name says so, and never narrows `roles`", () => {
    let narrowed = 0;
    for (const t of META_TABLES) {
      for (const policy of t.rls?.policies ?? []) {
        // No policy anywhere narrows `roles`: a role list is resolved against `pg_authid`, and a
        // catalog naming a role a deployment has not created would read as undetermined.
        expect([...declaredPolicyRoles(policy)]).toEqual(["PUBLIC"]);
        if (NARROWED_NAME.test(policy.name)) {
          narrowed += 1;
          expect([policy.name, declaredPolicyCommand(policy)]).not.toEqual([policy.name, "ALL"]);
          continue;
        }
        expect([policy.name, declaredPolicyCommand(policy)]).toEqual([policy.name, "ALL"]);
      }
    }
    // So the rule cannot pass vacuously on a catalog where nothing is narrowed: 8 from ADR-0313 and
    // ADR-0331, plus 71 from the 29-table split (29 reads, 29 inserts, 13 updates), plus 2 for
    // `meta.audit_integrity_verdicts` — a member of that class, whose single `ALL` policy ORed in
    // the cross-tenant *read* grant and so let an elevated reader forge, flip or delete a verdict
    // at any scope. Append-only, so a read arm and an `INSERT` arm and no `UPDATE`.
    //
    // This sentence called it "the **last** member of that class" until ADR-0409, and the
    // declaration was false: `meta.operate_tenant_manifests` carried the identical shape on the
    // `app.platform_review` grant and survived three increments past it. ADR-0332's sweep matched
    // the `tenant_id IS NULL OR` spelling and that one's OR joined a GUC, so it was outside the
    // sweep's universe — which is why the class is now stated as a *rule* (the biconditional
    // below, over every policy in the catalog) and never again as a membership claim.
    //
    // The 13th `UPDATE` arm is `dr_drill_executions`, which ADR-0332 classified append-only by
    // reading its INSERT-only store rather than its contract — the one place that increment applied
    // its own shape axis the way it said it had not. A drill result is an amendment to an existing
    // record, so the arm is required for the store to be able to complete one.
    //
    // **82 since ADR-0335**: `meta.tenant_lifecycle_events` gains a `SELECT`-scoped
    // `_platform_audit_read` arm, which is ADR-0318's argument in the table it applies to most
    // directly — a lifecycle trail is read *because* the subject no longer exists, so isolation
    // alone served it only for the readers who do not need it. Verified as a non-owner after a real
    // deletion: the isolation-only read answered 0 events and the elevated read answered the record.
    //
    // **98 since ADR-0400**: sixteen `_no_tenant_delete` arms, one per `PLATFORM_RECORD_TABLES`
    // member. They are the first narrowed arms here that **deny** rather than elevate — every one of
    // the 82 above widens what a platform session may do, and these narrow what a tenant session
    // may do — which is why they are the catalog's first restrictive policies and why the name says
    // what it denies rather than which grant it reads.
    //
    // **100 since ADR-0401**: `invoices` and `tenant_credits`, the erasure's *statutory* retention
    // half, which ADR-0400 left exposed while CLAUDE.md claimed the fence covered the whole
    // retention set. Note for anyone comparing this against the register: invariant 3 there said
    // the count "was **78** over the narrower regex until ADR-0400", and 78 is the
    // `%_tenant_isolation` family count borrowed from a different census ~4,400 lines away. This
    // test asserted **82**, which is what the line above says and what `git show 4e66c0e` carries.
    //
    // **102 since ADR-0409**: `operate_tenant_manifests` gains a `_platform_review_read` and a
    // `_platform_activation_read` arm, and its `ALL` policy — the catalog's only one whose `USING`
    // was satisfiable without a tenant match, and the surviving member of the class the
    // `audit_integrity_verdicts` comment above calls closed — narrows to pure tenant isolation.
    // Both new arms are reads on their own grants, so neither is in `PLATFORM_WRITE_GRANTS` and
    // neither pairs with an `INSERT` arm: `platformReadOf` matches by predicate equality against
    // `tenant_id IS NULL`, so a bare-GUC `SELECT` arm is not a platform read arm and the
    // INSERT-pairing rule skips it — the same escape `gdpr_deletion_requests`,
    // `tenant_lifecycle_events` and `tenant_tombstones` already take on a NOT NULL `tenant_id`.
    // **108 since the M-01 slice**: six `_no_tenant_delete` fences on tables the erasure does not
    // retain and a tenant must still not destroy (`tenantUndeletableRecord`). **109 since ADR-0523**:
    // `tenant_industry_packs_platform_activation_read`, the activation poller's read of which pack each
    // company is served, on ADR-0409's grant and with no `INSERT` arm, for the reason above.
    // **110 since ADR-0538**: `einvoice_documents_no_tenant_delete`, the statutory retention fence.
    // **111 since ADR-0577**: `received_einvoices_no_tenant_delete`, the same fence on a received one.
    // **112 since ADR-0595**: `subject_access_requests_no_tenant_delete`, a tenant-undeletable fence.
    // **113 since ADR-0629**: `subject_erasure_retentions_no_tenant_delete`, the same fence on the
    // deletions an erasure promised. **114 since ADR-0638**:
    // `subject_erasure_retention_periods_no_tenant_delete`, the same fence on a company's own periods.
    expect(narrowed).toBe(114);
  });
});

describe("makeObjectName", () => {
  it("joins the parts with underscores when everything fits", () => {
    expect(makeObjectName("widgets", "status", "check")).toBe("widgets_status_check");
    expect(makeObjectName("widgets", null, "check")).toBe("widgets_check");
  });

  it("leaves the label intact and shortens the longer name, not the whole string", () => {
    // The real catalog case: naive truncation at 63 characters drops `_check` altogether, which would
    // report a correct constraint as undeclared.
    expect(
      makeObjectName(
        "access_review_templates",
        "default_remediation_days_from_completion",
        "check",
      ),
    ).toBe("access_review_templates_default_remediation_days_from_com_check");
    expect(
      makeObjectName("access_review_decisions", "attestation_signing_key_fingerprint", "check"),
    ).toBe("access_review_decisions_attestation_signing_key_fingerpri_check");
  });

  it("never exceeds the identifier limit", () => {
    const long = "x".repeat(80);
    expect(makeObjectName(long, long, "check").length).toBe(PG_NAME_MAX_LENGTH);
    expect(makeObjectName(long, null, "fkey").length).toBe(PG_NAME_MAX_LENGTH);
    expect(PG_NAME_MAX_LENGTH).toBe(63);
  });

  it("shortens whichever name is longer, one character at a time", () => {
    const out = makeObjectName("a".repeat(10), "b".repeat(60), "check");
    expect(out.startsWith("aaaaaaaaaa_")).toBe(true);
    expect(out.endsWith("_check")).toBe(true);
    expect(out.length).toBe(PG_NAME_MAX_LENGTH);
  });

  it("agrees with every name the existing index and foreign-key guesses already use", () => {
    // `expectedIndexNames` and `declaredForeignKeys` build `<table>_<column>_key` and `_fkey` by
    // concatenation. That happens to be right for the whole catalog today; this says so, so a longer
    // table or column name later fails here rather than reading as drift.
    for (const t of META_TABLES) {
      for (const col of t.columns) {
        if (col.unique === true) {
          expect(`${t.name}_${col.name}_key`).toBe(makeObjectName(t.name, col.name, "key"));
        }
        if (col.references !== undefined) {
          expect(`${t.name}_${col.name}_fkey`).toBe(makeObjectName(t.name, col.name, "fkey"));
        }
      }
    }
  });
});

describe("expectedCheckConstraintNames", () => {
  const table: TableDefinition = {
    schema: "meta",
    name: "comms",
    columns: [
      { name: "id", type: "UUID", notNull: true },
      { name: "status", type: "TEXT", notNull: true, check: "status IN ('a','b')" },
      { name: "label", type: "TEXT" },
    ],
  };

  it("is empty for a table with no checks at all", () => {
    expect([...expectedCheckConstraintNames({ ...table, columns: [table.columns[0]!] })]).toEqual(
      [],
    );
  });

  it("derives the name Postgres gives a single-column check", () => {
    expect(expectedCheckConstraintNames(table).has("comms_status_check")).toBe(true);
  });

  it("also expects the unqualified name, because a cross-column check gets that one", () => {
    // Which name Postgres picks depends on how many columns the *expression* references, and knowing
    // that means parsing it. `tenant_credits.remaining_cents` in the real catalog declares
    // `remaining_cents <= amount_cents` on a column and so carries `tenant_credits_check`.
    expect(expectedCheckConstraintNames(table).has("comms_check")).toBe(true);
  });

  it("includes a declared table-level check under the name it declares", () => {
    const withTableCheck: TableDefinition = {
      ...table,
      constraints: [
        { kind: "check", name: "comms_window_check", expression: "a <= b" },
        { kind: "unique", name: "comms_pair_key", columns: ["id", "label"] },
      ],
    };
    const names = expectedCheckConstraintNames(withTableCheck);
    expect(names.has("comms_window_check")).toBe(true);
    // A unique constraint is not a CHECK and is accounted for through its backing index instead.
    expect(names.has("comms_pair_key")).toBe(false);
  });

  it("accounts for every check name in the real catalog within the identifier limit", () => {
    // The acceptance test for "a correct schema reports no drift": each generated name has to be one
    // Postgres could actually have stored, which means 63 characters or fewer.
    let checked = 0;
    for (const t of META_TABLES) {
      for (const name of expectedCheckConstraintNames(t)) {
        expect(name.length).toBeLessThanOrEqual(PG_NAME_MAX_LENGTH);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(700);
  });

  it("expects the unqualified name for every catalog table that has any column check", () => {
    for (const t of META_TABLES) {
      if (!t.columns.some((c) => c.check !== undefined)) continue;
      expect(expectedCheckConstraintNames(t).has(makeObjectName(t.name, null, "check"))).toBe(true);
    }
  });
});

describe("table constraints — splitters and defaults", () => {
  const table: TableDefinition = {
    schema: "meta",
    name: "comms",
    columns: [
      { name: "id", type: "UUID", notNull: true },
      { name: "tenant_id", type: "UUID", notNull: true },
    ],
    uniqueConstraints: [{ name: "comms_legacy_key", columns: ["id"] }],
    constraints: [
      { kind: "check", name: "comms_window_check", expression: "a <= b" },
      {
        kind: "foreign_key",
        name: "comms_incident_fkey",
        columns: ["tenant_id", "id"],
        references: { table: "incidents", columns: ["tenant_id", "id"] },
      },
      { kind: "unique", name: "comms_pair_key", columns: ["tenant_id", "id"] },
    ],
  };

  it("splits the union by kind", () => {
    expect(declaredCheckConstraints(table).map((c) => c.name)).toEqual(["comms_window_check"]);
    expect(declaredForeignKeyConstraints(table).map((c) => c.name)).toEqual([
      "comms_incident_fkey",
    ]);
  });

  it("returns nothing for a table declaring none", () => {
    const bare: TableDefinition = { schema: "meta", name: "x", columns: [] };
    expect(declaredCheckConstraints(bare)).toEqual([]);
    expect(declaredForeignKeyConstraints(bare)).toEqual([]);
    expect(declaredUniqueConstraints(bare)).toEqual([]);
  });

  it("merges both spellings of a unique constraint", () => {
    expect(declaredUniqueConstraints(table).map((c) => c.name)).toEqual([
      "comms_legacy_key",
      "comms_pair_key",
    ]);
  });

  it("expects a kind:unique constraint's index, so it is never reported as missing twice", () => {
    const expected = expectedIndexNames(table);
    expect(expected.constraints.has("comms_pair_key")).toBe(true);
    expect(expected.constraints.has("comms_legacy_key")).toBe(true);
    expect(expected.indexes.has("comms_pair_key")).toBe(false);
  });

  it("reads an omitted ON DELETE as RESTRICT and an omitted ON UPDATE as NO ACTION", () => {
    const fk = declaredForeignKeyConstraints(table)[0]!;
    expect(declaredConstraintOnDelete(fk)).toBe("RESTRICT");
    expect(declaredConstraintOnUpdate(fk)).toBe("NO ACTION");
    expect(DEFAULT_ON_DELETE).toBe("RESTRICT");
    expect(DEFAULT_ON_UPDATE).toBe("NO ACTION");
  });

  it("reads a declared action as itself", () => {
    expect(
      declaredConstraintOnDelete({
        kind: "foreign_key",
        name: "f",
        columns: ["a"],
        references: { table: "t", columns: ["id"] },
        onDelete: "CASCADE",
      }),
    ).toBe("CASCADE");
    expect(
      declaredConstraintOnUpdate({
        kind: "foreign_key",
        name: "f",
        columns: ["a"],
        references: { table: "t", columns: ["id"] },
        onUpdate: "SET NULL",
      }),
    ).toBe("SET NULL");
  });

  it("resolves an unqualified target through the table's own schema", () => {
    expect(declaredConstraintTarget(table, declaredForeignKeyConstraints(table)[0]!)).toBe(
      "meta.incidents",
    );
  });

  it("keeps an explicit target schema", () => {
    expect(
      declaredConstraintTarget(table, {
        kind: "foreign_key",
        name: "f",
        columns: ["a"],
        references: { schema: "other", table: "t", columns: ["id"] },
      }),
    ).toBe("other.t");
  });
});

describe("declaredPolicyPermissive", () => {
  it("reads an omitted field as permissive, which is the CREATE POLICY default", () => {
    expect(declaredPolicyPermissive({ name: "p", using: "true" })).toBe(true);
    expect(DEFAULT_POLICY_PERMISSIVE).toBe(true);
  });

  it("reads a declared value as itself", () => {
    expect(declaredPolicyPermissive({ name: "p", using: "true", permissive: true })).toBe(true);
    expect(declaredPolicyPermissive({ name: "p", using: "true", permissive: false })).toBe(false);
  });

  it("answers restrictive for exactly the twenty-eight DELETE fences, permissive for the rest", () => {
    // Until ADR-0400 this read "leaves every policy in the real catalog permissive", and it was a
    // true statement about a mechanism with no producer: `permissive` was declared, emitted,
    // introspected, canonicalised here and diffed, and no table set it — so the only thing the
    // catalog could demonstrate about this function was its default. The fence is the first
    // producer, so the assertion is a partition rather than a flip, and the dangerous direction is
    // a *nineteenth* restrictive policy nobody chose: `.toBe(true)` could not have seen one, and a
    // count would hide which table gained it. Eighteen since ADR-0401, twenty-four since the M-01
    // slice added six declared-undeletable tables, twenty-five since ADR-0538 retained
    // `meta.einvoice_documents`, twenty-six since ADR-0577 retained `meta.received_einvoices`,
    // twenty-seven since ADR-0595 fenced `meta.subject_access_requests` against a tenant delete,
    // twenty-eight since ADR-0629 fenced `meta.subject_erasure_retentions` the same way, twenty-nine
    // since ADR-0638 fenced `meta.subject_erasure_retention_periods`.
    const restrictive: string[] = [];
    for (const t of META_TABLES) {
      for (const policy of t.rls?.policies ?? []) {
        if (declaredPolicyPermissive(policy)) continue;
        restrictive.push(`${t.name}.${policy.name}`);
      }
    }
    expect(restrictive.sort()).toEqual(
      tenantDeleteFencedTables()
        .map((t) => `${t}.${t}_no_tenant_delete`)
        .sort(),
    );
    expect(restrictive).toHaveLength(29);
  });
});
