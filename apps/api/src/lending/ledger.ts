import { randomToken } from "../crypto";
import { Stmt, stmt } from "../db";

/** Account ids seeded by migration 0004. Accountant review of this chart is required before real use. */
export const ACC = {
  PRINCIPAL_RECEIVABLE: "acc-1100",
  INTEREST_RECEIVABLE: "acc-1110",
  EXCESS_PAYABLE: "acc-2100",
  INTEREST_INCOME: "acc-4000",
  FEE_RECEIVABLE: "acc-1120",
  FEE_INCOME: "acc-4100",
  BAD_DEBT_EXPENSE: "acc-5100",
  BAD_DEBT_RECOVERIES: "acc-4200",
} as const;

export interface LineInput {
  accountId: string;
  debit?: number;
  credit?: number;
  loanId?: string;
  trancheId?: string;
}

export interface JournalInput {
  sourceType: string;
  sourceId: string;
  eventKind: string;
  effectiveDate: string;
  postedAt: string;
  description: string;
  lines: LineInput[];
  /** set on reversal journals; points at the journal being mirrored */
  reversedJournalId?: string;
}

/**
 * Statements that create a journal as DRAFT, add its lines and flip it to POSTED, all inside the caller's atomic batch.
 * Balance is checked here (fast failure) and again by the database trigger (authoritative).
 * The (source_type, source_id, event_kind) tuple is UNIQUE, so one source event can never post twice.
 */
export function journalStatements(j: JournalInput): {
  id: string;
  statements: Stmt[];
} {
  const lines = j.lines.filter(
    (l) => (l.debit ?? 0) > 0 || (l.credit ?? 0) > 0,
  );
  const debit = lines.reduce((a, l) => a + (l.debit ?? 0), 0);
  const credit = lines.reduce((a, l) => a + (l.credit ?? 0), 0);
  if (lines.length < 2 || debit !== credit)
    throw new Error(
      `unbalanced journal ${j.eventKind}: debit ${debit} credit ${credit}`,
    );
  const id = `JRN-${randomToken(8)}`;
  return {
    id,
    statements: [
      stmt(
        "INSERT INTO journals(id,source_type,source_id,event_kind,effective_date,posted_at,status,description,reversed_journal_id) VALUES (?,?,?,?,?,?,'DRAFT',?,?)",
        id,
        j.sourceType,
        j.sourceId,
        j.eventKind,
        j.effectiveDate,
        j.postedAt,
        j.description,
        j.reversedJournalId ?? null,
      ),
      ...lines.map((l) =>
        stmt(
          "INSERT INTO journal_lines(id,journal_id,account_id,loan_id,tranche_id,debit_cents,credit_cents) VALUES (?,?,?,?,?,?,?)",
          randomToken(8),
          id,
          l.accountId,
          l.loanId ?? null,
          l.trancheId ?? null,
          l.debit ?? 0,
          l.credit ?? 0,
        ),
      ),
      stmt("UPDATE journals SET status = 'POSTED' WHERE id = ?", id),
    ],
  };
}

/** Asserts a trial balance of zero across all posted journals. Used by tests and the future reconciliation job. */
export const TRIAL_BALANCE_SQL =
  "SELECT COALESCE(SUM(l.debit_cents),0) AS debits, COALESCE(SUM(l.credit_cents),0) AS credits FROM journal_lines l JOIN journals j ON j.id = l.journal_id WHERE j.status = 'POSTED'";
