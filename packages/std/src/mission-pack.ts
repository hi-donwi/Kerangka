/**
 * Official Agent Missions Pack (@kerangka/agent-missions)
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * Reference pack for bounded agent missions, read-only research/analysis steps,
 * append-only evidence items, versioned artifacts, human-promoted playbooks,
 * campaign briefs, and experiments. Ships with zero auto-activated policies and
 * closed role-based permissions.
 */

import { MISSION_CORE_TEMPLATES } from "./mission-core-templates.js";
import { MISSION_DOMAIN_TEMPLATES } from "./mission-domain-templates.js";
import { MISSION_EVIDENCE_TEMPLATES } from "./mission-evidence-templates.js";
import type { StdPackageManifest } from "./types.js";

export const AGENT_MISSIONS_PACKAGE: StdPackageManifest = {
  package: "@kerangka/agent-missions",
  version: "0.1.0",
  description:
    "Reusable agent mission pack: missions, read-only research steps, append-only evidence, versioned artifacts, playbooks, campaign briefs, and experiments",
  templates: {
    ...MISSION_CORE_TEMPLATES,
    ...MISSION_EVIDENCE_TEMPLATES,
    ...MISSION_DOMAIN_TEMPLATES,
  },
};
