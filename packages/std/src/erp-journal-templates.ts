/**
 * ERP Core Pack — Double-Entry Journal Templates
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import type { StdEntityTemplate } from "./types.js";

export const ERP_JOURNAL_TEMPLATES: Record<string, StdEntityTemplate> = {
  journalLine: {
    template: "journalLine",
    type: "entity",
    description: "Embedded single-sided double-entry journal line with matching decimal and minor-unit amounts",
    params: {},
    embedded: true,
    fields: {
      accountCode: "string! >= 1 <= 32",
      description: "string",
      debit: "decimal(14,2)! >= 0 = 0",
      credit: "decimal(14,2)! >= 0 = 0",
      debitMinor: "int! >= 0 = 0",
      creditMinor: "int! >= 0 = 0",
    },
    invariants: [
      {
        id: "single-sided-positive-line",
        assert: "(debit > 0 && credit == 0) || (credit > 0 && debit == 0)",
        message: "Each journal line must carry a strictly positive amount on either debit or credit, never both or neither",
      },
      {
        id: "journal-line-minor-unit-match",
        assert: "round(debit * 100, 0) == debitMinor && round(credit * 100, 0) == creditMinor",
        message: "Journal line minor units must exactly match decimal amounts * 100",
      },
    ],
  },
  journalEntry: {
    template: "journalEntry",
    type: "entity",
    description: "Immutable double-entry journal entry rejecting unbalanced, empty, or zero-amount postings",
    params: {
      line: { default: "JournalLine", description: "embedded journal line entity name" },
      accountantRole: { default: "accountant", description: "role allowed to record, post, and reverse journals" },
      auditorRole: { default: "auditor", description: "role allowed to read journals" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    traits: ["std:auditable"],
    fields: {
      entryNumber: "string! unique",
      currency: "string! = USD",
      sourceType: "enum(sales_order, inventory_adjustment, manual, reversal)!",
      sourceRef: "string!",
      description: "string!",
      lines: "list(${line})",
      totalDebit: { type: "decimal(14,2)", compute: "round(sum(lines, debit), 2)" },
      totalCredit: { type: "decimal(14,2)", compute: "round(sum(lines, credit), 2)" },
      totalDebitMinor: { type: "int", compute: "sum(lines, debitMinor)" },
      totalCreditMinor: { type: "int", compute: "sum(lines, creditMinor)" },
      status: "enum(draft, posted, reversed) = draft",
      postedAt: "datetime",
    },
    invariants: [
      {
        id: "journal-balanced",
        assert:
          "count(lines) >= 2 && totalDebit == totalCredit && totalDebit > 0 && totalDebitMinor == totalCreditMinor && totalDebitMinor > 0",
        message: "Journal entry must have at least two lines with equal, strictly positive debit and credit totals",
      },
      {
        id: "journal-currency-iso",
        assert: "len(currency) == 3",
        message: "Journal currency must be a 3-letter ISO 4217 code",
      },
      {
        id: "posted-requires-timestamp",
        assert: "status != 'posted' || isSet(postedAt)",
        message: "A posted journal entry must record postedAt",
      },
    ],
    permissions: {
      read: ["${accountantRole}", "${auditorRole}", "${adminRole}"],
      create: ["${accountantRole}", "${adminRole}"],
      update: [],
      delete: [],
    },
    workflow: {
      field: "status",
      initial: "draft",
      transitions: {
        post: {
          from: "draft",
          to: "posted",
          roles: ["${accountantRole}", "${adminRole}"],
          when: "count(lines) >= 2 && totalDebit == totalCredit && totalDebit > 0 && totalDebitMinor == totalCreditMinor",
          then: [{ set: { postedAt: "now()" } }],
        },
        reverse: {
          from: "posted",
          to: "reversed",
          roles: ["${accountantRole}", "${adminRole}"],
        },
      },
    },
  },
};
