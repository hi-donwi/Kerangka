/**
 * Agent Missions Pack — Evidence and Artifact Version Templates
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

export const MISSION_EVIDENCE_TEMPLATES: Record<string, StdEntityTemplate> = {
  evidenceItem: {
    template: "evidenceItem",
    type: "entity",
    description: "Append-only source evidence record with snapshot hash, audience, and revocation marker; never stores secrets",
    params: {
      mission: { default: "AgentMission", description: "mission entity this evidence supports" },
      step: { default: "MissionStep", description: "optional mission step that captured it" },
      researchRole: { default: "research-agent", description: "read-only research agent role" },
      executorRole: { default: "agent-executor", description: "execution role allowed to append" },
      operatorRole: { default: "operator", description: "human operator role" },
      reviewerRole: { default: "reviewer", description: "human reviewer role" },
      auditorRole: { default: "auditor", description: "read-only auditor role" },
      systemRole: { default: "system", description: "automated ingestion role" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    fields: {
      mission: "ref(${mission})!",
      step: "ref(${step})",
      evidenceKey: "string! unique",
      sourceUrl: "string",
      sourceRef: "string! >= 1 <= 240",
      snapshotHash: "string! >= 32 <= 128",
      summary: "string! >= 1 <= 500",
      audience: "enum(internal, tenant, reviewer, public) = internal",
      revoked: "bool! = false",
      revokedReason: "string",
      capturedAt: { type: "datetime!", default: "now()" },
      capturedBy: "string!",
    },
    invariants: [
      {
        id: "revoked-evidence-requires-reason",
        assert: "revoked == false || isSet(revokedReason)",
        message: "A revoked evidence item must record revokedReason",
      },
    ],
    permissions: {
      read: READ_ROLES,
      create: ["${executorRole}", "${operatorRole}", "${systemRole}", "${adminRole}"],
      update: [],
      delete: [],
    },
  },
  artifactVersion: {
    template: "artifactVersion",
    type: "entity",
    description: "Versioned mission output artifact with explicit human review and sign-off audit fields",
    params: {
      mission: { default: "AgentMission", description: "mission entity that owns this artifact" },
      step: { default: "MissionStep", description: "optional mission step that produced it" },
      researchRole: { default: "research-agent", description: "read-only research agent role" },
      executorRole: { default: "agent-executor", description: "execution role allowed to submit drafts" },
      operatorRole: { default: "operator", description: "human operator role" },
      reviewerRole: { default: "reviewer", description: "human approver role" },
      auditorRole: { default: "auditor", description: "read-only auditor role" },
      adminRole: { default: "admin", description: "administrative role" },
    },
    traits: ["std:auditable"],
    fields: {
      mission: "ref(${mission})!",
      step: "ref(${step})",
      artifactKey: "string! >= 1 <= 120",
      version: "int! >= 1 = 1",
      mediaType: "string! = text/markdown",
      contentHash: "string! >= 32 <= 128",
      summary: "string",
      reviewStatus: "enum(draft, in_review, approved, rejected, superseded) = draft",
      approvedBy: "string",
      approvedAt: "datetime",
      reviewNote: "string",
    },
    invariants: [
      {
        id: "artifact-approved-requires-approver",
        assert: "reviewStatus != 'approved' || (isSet(approvedBy) && isSet(approvedAt))",
        message: "An approved artifact version must record approvedBy and approvedAt",
      },
    ],
    permissions: {
      read: READ_ROLES,
      create: ["${executorRole}", "${operatorRole}", "${adminRole}"],
      update: ["${operatorRole}", "${adminRole}"],
      delete: [],
    },
    workflow: {
      field: "reviewStatus",
      initial: "draft",
      transitions: {
        submitForReview: { from: "draft", to: "in_review", roles: ["${executorRole}", "${operatorRole}", "${adminRole}"] },
        approve: {
          from: "in_review",
          to: "approved",
          roles: ["${reviewerRole}", "${adminRole}"],
          then: [{ set: { approvedBy: "actor.id", approvedAt: "now()" } }],
        },
        reject: { from: "in_review", to: "rejected", roles: ["${reviewerRole}", "${adminRole}"] },
        revise: { from: "rejected", to: "draft", roles: ["${operatorRole}", "${adminRole}"] },
        supersede: { from: "approved", to: "superseded", roles: ["${reviewerRole}", "${operatorRole}", "${adminRole}"] },
      },
    },
  },
};
