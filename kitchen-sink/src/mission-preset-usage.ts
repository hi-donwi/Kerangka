const BASE_DOC = {
  kerangka: "0.1",
  app: "preset-preview",
  packages: { "@kerangka/agent-missions": "^0.1" },
  roles: ["admin", "reviewer", "operator", "agent-executor", "research-agent", "auditor", "system"],
};

const MISSION_ENTITIES = {
  AgentMission: { use: "agent-missions:agentMission" },
  MissionStep: { use: "agent-missions:missionStep" },
};

const MISSION_PREVIEW_MODELS: Record<string, Record<string, unknown>> = {
  "agent-missions:agentMission": {
    ...BASE_DOC,
    entities: {
      Playbook: { use: "agent-missions:playbook" },
      AgentMission: { use: "agent-missions:agentMission" },
    },
  },
  "agent-missions:missionStep": {
    ...BASE_DOC,
    entities: {
      Playbook: { use: "agent-missions:playbook" },
      ...MISSION_ENTITIES,
    },
  },
  "agent-missions:evidenceItem": {
    ...BASE_DOC,
    entities: {
      Playbook: { use: "agent-missions:playbook" },
      ...MISSION_ENTITIES,
      EvidenceItem: { use: "agent-missions:evidenceItem" },
    },
  },
  "agent-missions:artifactVersion": {
    ...BASE_DOC,
    entities: {
      Playbook: { use: "agent-missions:playbook" },
      ...MISSION_ENTITIES,
      ArtifactVersion: { use: "agent-missions:artifactVersion" },
    },
  },
  "agent-missions:playbook": {
    ...BASE_DOC,
    entities: {
      Playbook: { use: "agent-missions:playbook" },
    },
  },
  "agent-missions:campaignBrief": {
    ...BASE_DOC,
    entities: {
      Playbook: { use: "agent-missions:playbook" },
      AgentMission: { use: "agent-missions:agentMission" },
      CampaignBrief: { use: "agent-missions:campaignBrief" },
    },
  },
  "agent-missions:experimentRecord": {
    ...BASE_DOC,
    entities: {
      Playbook: { use: "agent-missions:playbook" },
      AgentMission: { use: "agent-missions:agentMission" },
      CampaignBrief: { use: "agent-missions:campaignBrief" },
      ExperimentRecord: { use: "agent-missions:experimentRecord" },
    },
  },
};

export function agentMissionPresetUsage(id: string): string | undefined {
  const model = MISSION_PREVIEW_MODELS[id];
  return model ? JSON.stringify(model, null, 2) : undefined;
}
