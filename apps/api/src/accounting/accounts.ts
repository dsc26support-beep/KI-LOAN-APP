import { randomToken } from "../crypto";
import type { Db } from "../db";
import { stmt } from "../db";
import {
  Ctx,
  auditBase,
  notFound,
  requireOwner,
  run,
} from "../lending/commands";
import { AppError } from "../util";
import { bad, text } from "./business";

/*
 * Owner management of bank and mobile-money accounts (the "financial accounts" that loans, payments, refunds, business entries
 * and bank statements point at). The system never moves money and never holds bank credentials: an account is a label, a type
 * and an optional MASKED identifier.
 *   - every account created here gets its OWN ledger account (asset, debit normal, codes 1001-1099), so statements reconcile
 *     on their own; the owner cannot point an account at an arbitrary ledger account
 *   - the masked identifier may show at most four digits in a row (never a full account or card number)
 *   - an account can be renamed; its type and ledger account never change
 *   - closing needs a reason, a zero ledger balance and no open bank statement; a closed account is final and can never be
 *     used for new postings (every command already requires status ACTIVE)
 * Whether the owner wants a different chart code range is not confirmed (engineering default).
 */

export const MAX_ACTIVE_ACCOUNTS = 20;
const FIRST_CODE = 1001;
const LAST_CODE = 1099;
const TYPES = ["BANK", "MOBILE"];
const FIVE_DIGITS = /\d{5}/;

const label = (v: unknown) => {
  const t = text(v, "label", 60, true)!;
  return t;
};
const mask = (v: unknown): string | null => {
  const t = text(v, "maskedIdentifier", 24, false);
  if (t !== null && FIVE_DIGITS.test(t))
    throw bad("maskedIdentifier", "show at most the last four digits");
  return t;
};

export async function createFinancialAccount(
  c: Ctx,
  i: { label: string; accountType: string; maskedIdentifier?: string | null },
) {
  requireOwner(c);
  return run(
    c,
    "financial-account.create",
    i,
    auditBase(c, "financial-account.created", "financial-account", "new"),
    async () => {
      const name = label(i.label);
      if (typeof i.accountType !== "string" || !TYPES.includes(i.accountType))
        throw bad("accountType", "BANK or MOBILE");
      const masked = mask(i.maskedIdentifier ?? null);

      const live = await c.db.all<{ label: string }>(
        "SELECT label FROM financial_accounts WHERE status = 'ACTIVE'",
      );
      if (live.length >= MAX_ACTIVE_ACCOUNTS)
        throw new AppError(
          409,
          "TOO_MANY_ACCOUNTS",
          "Close an account you no longer use first",
        );
      if (live.some((r) => r.label.toLowerCase() === name.toLowerCase()))
        throw new AppError(
          409,
          "DUPLICATE_LABEL",
          "An active account already has that name",
        );

      const used = new Set(
        (
          await c.db.all<{ code: string }>(
            "SELECT code FROM chart_accounts WHERE code >= '1001' AND code <= '1099'",
          )
        ).map((r) => Number(r.code)),
      );
      let code = FIRST_CODE;
      while (code <= LAST_CODE && used.has(code)) code++;
      if (code > LAST_CODE)
        throw new AppError(409, "CHART_FULL", "No free ledger account code");

      const id = `FA-${randomToken(8)}`;
      const ledgerId = `acc-${code}`;
      return {
        statements: [
          stmt(
            "INSERT INTO chart_accounts(id, code, name, type, normal_side) VALUES (?,?,?,'ASSET','DEBIT')",
            ledgerId,
            String(code),
            name,
          ),
          stmt(
            "INSERT INTO financial_accounts(id,label,account_type,masked_identifier,ledger_account_id,created_at) VALUES (?,?,?,?,?,?)",
            id,
            name,
            i.accountType,
            masked,
            ledgerId,
            c.now,
          ),
        ],
        outcome: { accountId: id, ledgerCode: String(code) },
      };
    },
  );
}

export async function updateFinancialAccount(
  c: Ctx,
  i: {
    accountId: string;
    label?: string;
    maskedIdentifier?: string | null;
  },
) {
  requireOwner(c);
  return run(
    c,
    "financial-account.update",
    i,
    auditBase(c, "financial-account.updated", "financial-account", i.accountId),
    async () => {
      const acct = await c.db.first<{
        id: string;
        label: string;
        ledger_account_id: string;
      }>(
        "SELECT id, label, ledger_account_id FROM financial_accounts WHERE id = ? AND status = 'ACTIVE'",
        [i.accountId],
      );
      if (!acct) throw notFound();
      if (i.label === undefined && i.maskedIdentifier === undefined)
        throw bad("label", "nothing to change");
      const name = i.label === undefined ? acct.label : label(i.label);
      if (
        name.toLowerCase() !== acct.label.toLowerCase() &&
        (await c.db.first(
          "SELECT 1 AS x FROM financial_accounts WHERE status = 'ACTIVE' AND lower(label) = lower(?) AND id <> ?",
          [name, acct.id],
        ))
      )
        throw new AppError(
          409,
          "DUPLICATE_LABEL",
          "An active account already has that name",
        );
      const statements = [
        stmt(
          "UPDATE financial_accounts SET label = ? WHERE id = ? AND status = 'ACTIVE'",
          name,
          acct.id,
        ),
      ];
      if (i.maskedIdentifier !== undefined)
        statements.push(
          stmt(
            "UPDATE financial_accounts SET masked_identifier = ? WHERE id = ? AND status = 'ACTIVE'",
            mask(i.maskedIdentifier),
            acct.id,
          ),
        );
      // keep the ledger account name in step, but never rename the shared legacy account 1000
      statements.push(
        stmt(
          `UPDATE chart_accounts SET name = ? WHERE id = ? AND code <> '1000'
             AND (SELECT COUNT(*) FROM financial_accounts f WHERE f.ledger_account_id = chart_accounts.id) = 1`,
          name,
          acct.ledger_account_id,
        ),
      );
      return { statements, outcome: { accountId: acct.id } };
    },
  );
}

export async function closeFinancialAccount(
  c: Ctx,
  i: { accountId: string; reason: string },
) {
  requireOwner(c);
  return run(
    c,
    "financial-account.close",
    i,
    auditBase(
      c,
      "financial-account.closed",
      "financial-account",
      i.accountId,
      typeof i.reason === "string" ? i.reason : undefined,
    ),
    async () => {
      const reason = text(i.reason, "reason", 500, true)!;
      if (reason.length < 10) throw bad("reason", "at least 10 characters");
      const acct = await c.db.first<{
        id: string;
        status: string;
        ledger_account_id: string;
      }>(
        "SELECT id, status, ledger_account_id FROM financial_accounts WHERE id = ?",
        [i.accountId],
      );
      if (!acct) throw notFound();
      if (acct.status !== "ACTIVE")
        throw new AppError(409, "ALREADY_CLOSED", "Account is already closed");
      if (
        await c.db.first(
          "SELECT 1 AS x FROM bank_statements WHERE financial_account_id = ? AND status = 'OPEN' LIMIT 1",
          [acct.id],
        )
      )
        throw new AppError(
          409,
          "STATEMENT_OPEN",
          "Reconcile or finish the open bank statement first",
        );
      const sharing = await c.db.first(
        "SELECT 1 AS x FROM financial_accounts WHERE ledger_account_id = ? AND id <> ? AND status = 'ACTIVE' LIMIT 1",
        [acct.ledger_account_id, acct.id],
      );
      if (!sharing) {
        const bal = await ledgerBalance(c.db, acct.ledger_account_id);
        if (bal !== 0)
          throw new AppError(
            409,
            "BALANCE_NOT_ZERO",
            "Move or record the remaining balance first",
            { balanceCents: String(bal) },
          );
      }
      return {
        statements: [
          stmt(
            "UPDATE financial_accounts SET status = 'CLOSED', closed_at = ?, closed_by = ?, close_reason = ? WHERE id = ? AND status = 'ACTIVE'",
            c.now,
            c.actor.userId,
            reason,
            acct.id,
          ),
          stmt(
            "INSERT INTO command_guards(ok) SELECT NULL WHERE changes() = 0",
          ),
        ],
        outcome: { accountId: acct.id },
      };
    },
  );
}

/* ------------------------------------------------------------------ reads (owner only; the route enforces the role) */

const ledgerBalance = async (db: Db, ledgerAccountId: string) =>
  Number(
    (
      await db.first<{ b: number }>(
        `SELECT COALESCE(SUM(l.debit_cents - l.credit_cents), 0) AS b FROM journal_lines l JOIN journals j ON j.id = l.journal_id
          WHERE l.account_id = ? AND j.status = 'POSTED'`,
        [ledgerAccountId],
      )
    )?.b ?? 0,
  );

export async function listFinancialAccounts(db: Db) {
  const rows = await db.all<{
    id: string;
    label: string;
    account_type: string;
    masked_identifier: string | null;
    ledger_account_id: string;
    code: string;
    status: string;
    created_at: string;
    closed_at: string | null;
    close_reason: string | null;
    sharers: number;
  }>(
    `SELECT f.id, f.label, f.account_type, f.masked_identifier, f.ledger_account_id, a.code, f.status, f.created_at,
            f.closed_at, f.close_reason,
            (SELECT COUNT(*) FROM financial_accounts o WHERE o.ledger_account_id = f.ledger_account_id AND o.status = 'ACTIVE') AS sharers
       FROM financial_accounts f JOIN chart_accounts a ON a.id = f.ledger_account_id
      ORDER BY (f.status = 'ACTIVE') DESC, f.created_at, f.id LIMIT 200`,
  );
  const accounts = [];
  for (const r of rows) {
    // a ledger balance only describes ONE account when nothing else shares its ledger account
    const exclusive = Number(r.sharers) <= 1;
    accounts.push({
      id: r.id,
      label: r.label,
      accountType: r.account_type,
      maskedIdentifier: r.masked_identifier,
      ledgerCode: r.code,
      status: r.status,
      createdAt: r.created_at,
      closedAt: r.closed_at,
      closeReason: r.close_reason,
      sharedLedgerAccount: !exclusive,
      balanceCents: exclusive
        ? await ledgerBalance(db, r.ledger_account_id)
        : null,
    });
  }
  return { accounts };
}
