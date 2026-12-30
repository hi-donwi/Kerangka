/**
 * Agent Missions Pack — Domain Templates (Playbook, Campaign Brief, Experiment)
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import type { StdEntityTemplate } from "./types.js";

const DOMAIN_ROLES = {
  researchRole: { default: "research-agent", description: "read-only research agent role" },
  executorRole: { default: "agent-executor", description: "read-only execution agent role" },
  operatorRole: { default: "operator", description: "human operator role" },
  reviewerRole: { default: "reviewer", description: "human reviewer/approver role" },
  auditorRole: { default: "auditor", description: "read-only auditor role" },
  adminRole: { default: "admin", description: "administrative role" },
};
const READ_ROLES = ["${researchRole}", "${executorRole}", "${operatorRole}", "${reviewerRole}", "${auditorRole}", "${adminRole}"];
const BASE_PERMISSIONS = { read: READ_ROLES, create: ["${operatorRole}", "${adminRole}"], update: ["${operatorRole}", "${adminRole}"], delete: [] };

export const MISSION_DOMAIN_TEMPLATES: Record<string, StdEntityTemplate> = {
  playbook: {
    template: "playbook",
    type: "entity",
    description: "Versioned operational playbook; promotion to active is restricted to human reviewers or admins",
    params: DOMAIN_ROLES,
    traits: ["std:auditable"],
    fields: {
      playbookKey: "string! >= 1 <= 120",
      version: "int! >= 1 = 1",
      title: "string! >= 1 <= 160",
      summary: "string",
      contentHash: "string! >= 32 <= 128",
      status: "enum(draft, review, active, retired) = draft",
      promotedBy: "string",
      promotedAt: "datetime",
    },
    invariants: [{
      id: "playbook-active-requires-promotion",
      assert: "status != 'active' || (isSet(promotedBy) && isSet(promotedAt))",
      message: "An active playbook must record promotedBy and promotedAt",
    }],
    permissions: BASE_PERMISSIONS,
    workflow: {
      field: "status",
      initial: "draft",
      transitions: {
        submitForReview: { from: "draft", to: "review", roles: ["${operatorRole}", "${adminRole}"] },
        promote: { from: "review", to: "active", roles: ["${reviewerRole}", "${adminRole}"], then: [{ set: { promotedBy: "actor.id", promotedAt: "now()" } }] },
        returnToDraft: { from: "review", to: "draft", roles: ["${operatorRole}", "${adminRole}"] },
        retire: { from: "active", to: "retired", roles: ["${reviewerRole}", "${adminRole}"] },
      },
    },
  },
  campaignBrief: {
    template: "campaignBrief",
    type: "entity",
    description: "Governed campaign brief linked optionally to a mission and playbook",
    params: {
      mission: { default: "AgentMission", description: "optional source mission entity" },
      playbook: { default: "Playbook", description: "optional playbook entity" },
      ...DOMAIN_ROLES,
    },
    traits: ["std:auditable"],
    fields: {
      briefKey: "string! unique",
      title: "string! >= 1 <= 160",
      objective: "string! >= 1 <= 500",
      targetAudience: "string! >= 1 <= 200",
      channel: "enum(email, social, web, search, content, partner)!",
      budgetMinor: "int >= 0 = 0",
      currency: "string! = USD",
      mission: "ref(${mission})",
      playbook: "ref(${playbook})",
      status: "enum(draft, review, approved, launched, archived) = draft",
      approvedBy: "string",
      approvedAt: "datetime",
    },
    invariants: [
      { id: "campaign-currency-iso", assert: "len(currency) == 3", message: "Campaign currency must be a 3-letter ISO 4217 code" },
      {
        id: "campaign-approved-requires-approver",
        assert: "(status != 'approved' && status != 'launched') || (isSet(approvedBy) && isSet(approvedAt))",
        message: "An approved or launched campaign brief must record approvedBy and approvedAt",
      },
    ],
    permissions: BASE_PERMISSIONS,
    workflow: {
      field: "status",
      initial: "draft",
      transitions: {
        submitForReview: { from: "draft", to: "review", roles: ["${operatorRole}", "${adminRole}"] },
        approve: { from: "review", to: "approved", roles: ["${reviewerRole}", "${adminRole}"], then: [{ set: { approvedBy: "actor.id", approvedAt: "now()" } }] },
        launch: { from: "approved", to: "launched", roles: ["${operatorRole}", "${reviewerRole}", "${adminRole}"] },
        archive: { from: ["draft", "review", "approved", "launched"], to: "archived", roles: ["${operatorRole}", "${reviewerRole}", "${adminRole}"] },
      },
    },
  },
  experimentRecord: {
    template: "experimentRecord",
    type: "entity",
    description: "Hypothesis-driven experiment tracking metric, outcome, and lifecycle status",
    params: {
      mission: { default: "AgentMission", description: "optional source mission entity" },
      campaignBrief: { default: "CampaignBrief", description: "optional campaign brief entity" },
      ...DOMAIN_ROLES,
    },
    traits: ["std:auditable"],
    fields: {
      experimentKey: "string! unique",
      title: "string! >= 1 <= 160",
      hypothesis: "string! >= 1 <= 500",
      metric: "string! >= 1 <= 120",
      baselineValue: "decimal(14,4)",
      targetValue: "decimal(14,4)",
      actualValue: "decimal(14,4)",
      outcome: "enum(pending, positive, negative, inconclusive) = pending",
      status: "enum(draft, running, evaluated, closed) = draft",
      mission: "ref(${mission})",
      campaignBrief: "ref(${campaignBrief})",
      conclusion: "string",
    },
    invariants: [{
      id: "experiment-evaluated-requires-outcome",
      assert: "(status != 'evaluated' && status != 'closed') || outcome != 'pending'",
      message: "An evaluated or closed experiment must record a non-pending outcome",
    }],
    permissions: BASE_PERMISSIONS,
    workflow: {
      field: "status",
      initial: "draft",
      transitions: {
        start: { from: "draft", to: "running", roles: ["${operatorRole}", "${adminRole}"] },
        evaluate: { from: "running", to: "evaluated", roles: ["${operatorRole}", "${reviewerRole}", "${adminRole}"], when: "outcome != 'pending'" },
        close: { from: "evaluated", to: "closed", roles: ["${reviewerRole}", "${adminRole}"] },
      },
    },
  },
};
