import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

// node:sqlite is loaded via require to avoid bundler rewriting of the experimental builtin.
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
const SQL = readFileSync(
  new URL("../../migrations/0001_core.sql", import.meta.url),
  "utf8",
);

let db: InstanceType<typeof DatabaseSync>;
const NOW = "2026-12-17T00:00:00Z";
const run = (sql: string, ...p: (string | number | null)[]) =>
  db.prepare(sql).run(...p);
const get = (sql: string, ...p: (string | number | null)[]) =>
  db.prepare(sql).get(...p) as Record<string, unknown>;

function seedBorrower(n: string) {
  run(
    "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    `u${n}`,
    "BORROWER",
    `+686000${n}`,
    "hash",
    NOW,
    NOW,
  );
  run(
    "INSERT INTO borrowers(id,public_id,user_id,full_name,date_of_birth,phone_normalized,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
    `b${n}`,
    `BRW-${n}`,
    `u${n}`,
    "Fake Person",
    "1990-01-01",
    `+686000${n}`,
    NOW,
    NOW,
  );
}
function seedLoan(n: string, cap = 100_000) {
  if (!db.prepare("SELECT 1 FROM products WHERE id='p1'").get()) {
    run(
      "INSERT INTO products(id,code,name,created_at) VALUES ('p1','SYN','Synthetic',?)",
      NOW,
    );
    run(
      "INSERT INTO product_versions(id,product_id,version,min_cents,max_cents,effective_date,created_at) VALUES ('pv1','p1',1,1000,1000000,'2026-12-17',?)",
      NOW,
    );
  }
  run(
    "INSERT INTO applications(id,borrower_id,product_version_id,requested_cents,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    `a${n}`,
    `b${n}`,
    "pv1",
    cap,
    "APPROVED",
    NOW,
    NOW,
  );
  run(
    "INSERT INTO loans(id,borrower_id,application_id,approved_cap_cents,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    `l${n}`,
    `b${n}`,
    `a${n}`,
    cap,
    NOW,
    NOW,
  );
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(SQL);
});

describe("migration 0001: invariants enforced by the database", () => {
  it("seeds nothing (no candidate rates/fees/products in a fresh database)", () => {
    for (const t of [
      "products",
      "product_versions",
      "rate_bands",
      "users",
    ]) {
      expect(get(`SELECT COUNT(*) c FROM ${t}`).c).toBe(0);
    }
  });

  it("T02: only one open commitment per borrower; releasing it allows a new one", () => {
    seedBorrower("2");
    seedLoan("2");
    run(
      "INSERT INTO applications(id,borrower_id,product_version_id,requested_cents,status,created_at,updated_at) VALUES ('a2b','b2','pv1',5000,'APPROVED',?,?)",
      NOW,
      NOW,
    );
    run(
      "INSERT INTO loans(id,borrower_id,application_id,approved_cap_cents,created_at,updated_at) VALUES ('l2b','b2','a2b',5000,?,?)",
      NOW,
      NOW,
    );
    run(
      "INSERT INTO loan_commitments(id,borrower_id,loan_id,opened_at) VALUES ('c1','b2','l2',?)",
      NOW,
    );
    expect(() =>
      run(
        "INSERT INTO loan_commitments(id,borrower_id,loan_id,opened_at) VALUES ('c2','b2','l2b',?)",
        NOW,
      ),
    ).toThrow(/UNIQUE/);
    run(
      "UPDATE loan_commitments SET released_at=?, release_reason='SETTLED' WHERE id='c1'",
      NOW,
    );
    run(
      "INSERT INTO loan_commitments(id,borrower_id,loan_id,opened_at) VALUES ('c2','b2','l2b',?)",
      NOW,
    );
  });

  it("T05: pending/failed tranche cannot carry principal; verified needs evidence fields", () => {
    seedBorrower("3");
    seedLoan("3");
    expect(() =>
      run(
        "INSERT INTO tranches(id,loan_id,approved_cents,disbursed_cents,status,created_at) VALUES ('t1','l3',50000,50000,'PENDING',?)",
        NOW,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      run(
        "INSERT INTO tranches(id,loan_id,approved_cents,disbursed_cents,status,created_at) VALUES ('t1','l3',50000,50000,'VERIFIED',?)",
        NOW,
      ),
    ).toThrow(/CHECK/);
    run(
      "INSERT INTO tranches(id,loan_id,approved_cents,status,created_at) VALUES ('t1','l3',50000,'PENDING',?)",
      NOW,
    );
  });

  it("T05: cumulative verified disbursement cannot exceed the cap; duplicate transfer identity blocked", () => {
    seedBorrower("4");
    seedLoan("4", 100_000);
    const ins = (id: string, cents: number, ref: string) =>
      run(
        "INSERT INTO tranches(id,loan_id,approved_cents,disbursed_cents,status,actual_transfer_date,provider,normalized_reference,verified_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        id,
        "l4",
        cents,
        cents,
        "VERIFIED",
        "2026-12-17",
        "MWALLET",
        ref,
        NOW,
        NOW,
      );
    ins("t1", 60_000, "REF1");
    expect(() => ins("t2", 40_001, "REF2")).toThrow(/exceeds approved cap/);
    expect(() => ins("t3", 10_000, "REF1")).toThrow(/UNIQUE/);
    ins("t4", 40_000, "REF3");
    // pending tranche later verified past the cap is also blocked
    run(
      "INSERT INTO tranches(id,loan_id,approved_cents,status,created_at) VALUES ('t5','l4',1000,'PENDING',?)",
      NOW,
    );
    expect(() =>
      run(
        "UPDATE tranches SET status='VERIFIED', disbursed_cents=1000, actual_transfer_date='2026-12-18', provider='MWALLET', normalized_reference='REF9', verified_at=? WHERE id='t5'",
        NOW,
      ),
    ).toThrow(/exceeds approved cap/);
  });

  describe("ledger", () => {
    beforeEach(() => {
      run(
        "INSERT INTO chart_accounts(id,code,name,type,normal_side) VALUES ('a1','9000','Cash','ASSET','DEBIT'),('a2','9100','Principal receivable','ASSET','DEBIT')",
      );
      run(
        "INSERT INTO journals(id,source_type,source_id,event_kind,effective_date,posted_at,description) VALUES ('j1','TRANCHE','t1','DISBURSEMENT','2026-12-17',?,'d')",
        NOW,
      );
    });
    const line = (id: string, acct: string, d: number, c: number) =>
      run(
        "INSERT INTO journal_lines(id,journal_id,account_id,debit_cents,credit_cents) VALUES (?,?,?,?,?)",
        id,
        "j1",
        acct,
        d,
        c,
      );

    it("T13/T29: unbalanced journals cannot be posted; balanced ones can and are then frozen", () => {
      line("l1", "a2", 1000, 0);
      line("l2", "a1", 0, 999);
      expect(() =>
        run("UPDATE journals SET status='POSTED' WHERE id='j1'"),
      ).toThrow(/unbalanced/);
      run("DELETE FROM journal_lines WHERE 0"); // no-op sanity
      expect(() => run("DELETE FROM journal_lines WHERE id='l2'")).toThrow(
        /immutable/,
      );
    });

    it("balanced journal posts, then lines/journal are immutable and undeletable", () => {
      line("l1", "a2", 1000, 0);
      line("l2", "a1", 0, 1000);
      run("UPDATE journals SET status='POSTED' WHERE id='j1'");
      expect(() => line("l3", "a1", 5, 0)).toThrow(/not a draft/);
      expect(() =>
        run("UPDATE journals SET description='x' WHERE id='j1'"),
      ).toThrow(/immutable/);
      expect(() => run("DELETE FROM journals WHERE id='j1'")).toThrow(
        /never deleted/,
      );
      expect(() =>
        run("UPDATE journal_lines SET debit_cents=9 WHERE id='l1'"),
      ).toThrow(/immutable/);
    });

    it("lines must have exactly one positive side; source tuple is unique (one posting per source event)", () => {
      expect(() => line("l1", "a1", 5, 5)).toThrow(/CHECK/);
      expect(() => line("l1", "a1", 0, 0)).toThrow(/CHECK/);
      expect(() =>
        run(
          "INSERT INTO journals(id,source_type,source_id,event_kind,effective_date,posted_at,description) VALUES ('j2','TRANCHE','t1','DISBURSEMENT','2026-12-17',?,'dup')",
          NOW,
        ),
      ).toThrow(/UNIQUE/);
    });

    it("a journal with fewer than two lines cannot be posted", () => {
      expect(() =>
        run("UPDATE journals SET status='POSTED' WHERE id='j1'"),
      ).toThrow(/must have lines/);
    });
  });

  it("audit events are append-only", () => {
    run(
      "INSERT INTO audit_events(id,action,resource_type,resource_id,created_at,prev_hash,event_hash) VALUES ('e1','X','loan','l1',?,'0','h1')",
      NOW,
    );
    expect(() => run("UPDATE audit_events SET action='Y'")).toThrow(
      /append-only/,
    );
    expect(() => run("DELETE FROM audit_events")).toThrow(/append-only/);
  });

  it("compliance reviews are immutable; real product versions cannot be active without review", () => {
    run(
      "INSERT INTO products(id,code,name,created_at) VALUES ('p','P','P',?)",
      NOW,
    );
    const insVersion = (active: number, review: string | null, cal: number) =>
      run(
        "INSERT INTO product_versions(id,product_id,version,synthetic,duration_unit,min_cents,max_cents,compliance_review_id,holiday_calendar_reviewed,active,effective_date,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        `v${Math.random()}`,
        "p",
        Math.floor(Math.random() * 1e9),
        0,
        "FORTNIGHT",
        1000,
        5000,
        review,
        cal,
        active,
        "2026-12-17",
        NOW,
      );
    expect(() => insVersion(1, null, 1)).toThrow(/CHECK/);
    expect(() => insVersion(1, null, 0)).toThrow(/CHECK/);
    insVersion(0, null, 0); // inactive drafts are fine
    run(
      "INSERT INTO compliance_reviews(id,scope,jurisdiction,reviewer,review_date,expiry_date,evidence_sha256,decision,created_at) VALUES ('r1','lending','Kiribati','Adviser','2026-12-01','2027-12-01',?, 'APPROVED',?)",
      "a".repeat(64),
      NOW,
    );
    insVersion(1, "r1", 1);
    expect(() =>
      run("UPDATE compliance_reviews SET decision='REJECTED'"),
    ).toThrow(/immutable/);
  });
});
