/**
 * Agent Missions Pack — Core Mission and Step Templates
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 */

import type { StdEntityTemplate } from "./types.js";

const READ_ROLES = [
  "${researchRole}",
  "${executorRole}",
  "${operatorRole}",
  "${reviewerRole}",
  "${auditorRole}",
  "${adminRole}",
];

export const MISSION_CORE_TEMPLATES: Record<string, StdEntityTemplate> = {
  agentMission: {
    template: "agentMission",
    type: "entity",
    description: "Bounded autonomous mission with lifecycle states, human sign-off flag, and closed role access",
    params: {
      playbook: { default: "Playbook", description: "active playbook guiding this mission" },
      researchRole: { default: "research-agent", description: "read-only research agent role" },
      executorRole: { default: "agent-executor", description: "execution worker role" },
      operatorRole: { default: "operator", description: "human operator role" },
      reviewerRole: { default: "reviewer", description: "human reviewer/approver role" },
      auditorRole: { default: "auditor", description: "read-only auditor role" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    traits: ["std:auditable"],
    fields: {
      missionKey: "string! unique",
      title: "string! >= 1 <= 160",
      objective: "string! >= 1 <= 500",
      playbook: "ref(${playbook})",
      requiresHumanApproval: "bool! = true",
      budgetUnitLimit: "int! >= 0 = 0",
      status: "enum(draft, planned, running, waiting_review, completed, cancelled, failed) = draft",
      completedAt: "datetime",
      failureReason: "string",
    },
    invariants: [
      {
        id: "mission-completed-requires-timestamp",
        assert: "status != 'completed' || isSet(completedAt)",
        message: "A completed mission must record completedAt",
      },
    ],
    permissions: {
      read: READ_ROLES,
      create: ["${operatorRole}", "${adminRole}"],
      update: ["${operatorRole}", "${adminRole}"],
      delete: [],
    },
    workflow: {
      field: "status",
      initial: "draft",
      transitions: {
        plan: { from: "draft", to: "planned", roles: ["${operatorRole}", "${adminRole}"] },
        start: { from: "planned", to: "running", roles: ["${executorRole}", "${operatorRole}", "${adminRole}"] },
        requestReview: { from: "running", to: "waiting_review", roles: ["${executorRole}", "${operatorRole}", "${adminRole}"] },
        complete: {
          from: "waiting_review",
          to: "completed",
          roles: ["${reviewerRole}", "${adminRole}"],
          then: [{ set: { completedAt: "now()" } }],
        },
        fail: { from: ["running", "waiting_review"], to: "failed", roles: ["${executorRole}", "${operatorRole}", "${reviewerRole}", "${adminRole}"] },
        cancel: { from: ["draft", "planned", "running", "waiting_review"], to: "cancelled", roles: ["${operatorRole}", "${reviewerRole}", "${adminRole}"] },
      },
    },
  },
  missionStep: {
    template: "missionStep",
    type: "entity",
    description: "Ordered mission step with explicit writeAllowed flag; research and analysis steps must stay read-only",
    params: {
      mission: { default: "AgentMission", description: "parent mission entity" },
      researchRole: { default: "research-agent", description: "read-only research agent role" },
      executorRole: { default: "agent-executor", description: "execution worker role" },
      operatorRole: { default: "operator", description: "human operator role" },
      reviewerRole: { default: "reviewer", description: "human reviewer/approver role" },
      auditorRole: { default: "auditor", description: "read-only auditor role" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    traits: ["std:auditable"],
    fields: {
      mission: "ref(${mission})!",
      stepKey: "string! unique",
      sequence: "int! >= 1",
      title: "string! >= 1 <= 160",
      stepKind: "enum(research, draft, analysis, proposal, action)!",
      writeAllowed: "bool! = false",
      requiresHumanApproval: "bool! = true",
      status: "enum(pending, running, waiting_human, succeeded, failed, skipped) = pending",
      inputSummary: "string",
      outputSummary: "string",
      failureReason: "string",
    },
    invariants: [
      {
        id: "research-analysis-read-only",
        assert: "(stepKind != 'research' && stepKind != 'analysis') || writeAllowed == false",
        message: "Research and analysis steps must enforce writeAllowed == false",
      },
      {
        id: "action-step-requires-human",
        assert: "stepKind != 'action' || requiresHumanApproval == true",
        message: "Action steps must require human approval",
      },
    ],
    permissions: {
      read: READ_ROLES,
      create: ["${operatorRole}", "${adminRole}"],
      update: ["${operatorRole}", "${adminRole}"],
      delete: [],
    },
    workflow: {
      field: "status",
      initial: "pending",
      transitions: {
        start: { from: "pending", to: "running", roles: ["${executorRole}", "${operatorRole}", "${adminRole}"] },
        pauseForHuman: { from: "running", to: "waiting_human", roles: ["${executorRole}", "${operatorRole}", "${adminRole}"] },
        succeed: {
          from: "running",
          to: "succeeded",
          roles: ["${executorRole}", "${operatorRole}", "${adminRole}"],
          when: "stepKind != 'action' && ((stepKind != 'research' && stepKind != 'analysis') || writeAllowed == false)",
        },
        approveAndSucceed: {
          from: "waiting_human",
          to: "succeeded",
          roles: ["${reviewerRole}", "${adminRole}"],
          when: "(stepKind != 'research' && stepKind != 'analysis') || writeAllowed == false",
        },
        fail: { from: ["running", "waiting_human"], to: "failed", roles: ["${executorRole}", "${operatorRole}", "${reviewerRole}", "${adminRole}"] },
        skip: { from: ["pending", "waiting_human"], to: "skipped", roles: ["${operatorRole}", "${reviewerRole}", "${adminRole}"] },
      },
    },
  },
};
