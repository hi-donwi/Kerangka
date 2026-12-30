import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "@kerangka/engine-ts";
import { OFFICIAL_PACKS } from "@kerangka/std";
import { compile, ModelDiffer, type KIRDocument } from "../src/index.js";

const MODEL_PATH = resolve(import.meta.dirname, "../../../examples/agent-missions.kerangka.json");
const SAMPLE_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const AUDIT = {
  createdAt: "2026-12-30T00:00:00.000Z",
  createdBy: "u-op",
  updatedAt: "2026-12-30T00:00:00.000Z",
  updatedBy: "u-op",
};
const ALL_ENTITIES = [
  "AgentMission",
  "ArtifactVersion",
  "CampaignBrief",
  "EvidenceItem",
  "ExperimentRecord",
  "MissionStep",
  "Playbook",
];

const compileMissions = (): KIRDocument =>
  compile(readFileSync(MODEL_PATH, "utf8"), { sourceFile: "agent-missions.kerangka.json" });

describe("@kerangka/agent-missions official pack (M2-K12)", () => {
  it("registers in OFFICIAL_PACKS with zero auto-activated policies and clean self-diff (U24)", () => {
    expect(OFFICIAL_PACKS["@kerangka/agent-missions"]).toBeDefined();
    const kir = compileMissions();
    expect(Object.keys(kir.entities).sort()).toEqual(ALL_ENTITIES);
    expect(kir.policies ?? []).toEqual([]);

    const selfDiff = ModelDiffer.diff(kir, kir);
    expect(selfDiff.hasBreakingChanges).toBe(false);
    expect(selfDiff.summary.breaking).toBe(0);
    expect(selfDiff.summary.additive).toBe(0);
  });

  it("enforces read-only invariant on research and analysis steps (U63)", () => {
    const engine = new Engine(compileMissions());
    const base = {
      mission: "m-1",
      stepKey: "s-1",
      sequence: 1,
      title: "Analyze market signals",
      requiresHumanApproval: true,
      status: "pending",
      ...AUDIT,
    };

    expect(engine.validate("MissionStep", { ...base, stepKind: "research", writeAllowed: false }).errors).toEqual([]);
    expect(engine.validate("MissionStep", { ...base, stepKind: "analysis", writeAllowed: false }).errors).toEqual([]);
    expect(engine.validate("MissionStep", { ...base, stepKind: "research", writeAllowed: true }).errors.length).toBeGreaterThan(0);
    expect(engine.validate("MissionStep", { ...base, stepKind: "analysis", writeAllowed: true }).errors.length).toBeGreaterThan(0);
    expect(engine.validate("MissionStep", { ...base, stepKind: "action", writeAllowed: true, requiresHumanApproval: false }).errors.length).toBeGreaterThan(0);
  });

  it("runs mission and step lifecycles with human approval for action steps (U24, U63)", () => {
    const engine = new Engine(compileMissions());
    const operator = { id: "u-op", roles: ["operator"] };
    const executor = { id: "u-exec", roles: ["agent-executor"] };
    const reviewer = { id: "u-rev", roles: ["reviewer"] };

    const planned = engine.run("AgentMission", "plan", {
      missionKey: "m-1",
      title: "Q1 Research Mission",
      objective: "Synthesize evidence for campaign brief",
      requiresHumanApproval: true,
      budgetUnitLimit: 1000,
      status: "draft",
    }, {}, operator);
    expect(planned.ok).toBe(true);
    const running = engine.run("AgentMission", "start", planned.record!, {}, executor);
    const waiting = engine.run("AgentMission", "requestReview", running.record!, {}, executor);
    const completed = engine.run("AgentMission", "complete", waiting.record!, {}, reviewer);
    expect(completed.ok).toBe(true);
    expect(completed.record?.status).toBe("completed");
    expect(completed.record?.completedAt).toBeDefined();

    const actionStep = {
      mission: "m-1",
      stepKey: "s-act",
      sequence: 2,
      title: "Send launch brief",
      stepKind: "action",
      writeAllowed: true,
      requiresHumanApproval: true,
      status: "running",
    };
    expect(engine.run("MissionStep", "succeed", actionStep, {}, executor).ok).toBe(false);
    const paused = engine.run("MissionStep", "pauseForHuman", actionStep, {}, executor);
    expect(paused.ok).toBe(true);
    const approved = engine.run("MissionStep", "approveAndSucceed", paused.record!, {}, reviewer);
    expect(approved.ok).toBe(true);
    expect(approved.record?.status).toBe("succeeded");
  });

  it("keeps EvidenceItem append-only and free of secret fields (U71)", () => {
    const kir = compileMissions();
    const engine = new Engine(kir);
    const evidenceEntity = kir.entities.EvidenceItem;
    expect(evidenceEntity).toBeDefined();

    const fieldNames = Object.keys(evidenceEntity!.fields).map((name) => name.toLowerCase());
    for (const forbidden of ["secret", "token", "password", "apikey", "credential"]) {
      expect(fieldNames.some((field) => field.includes(forbidden))).toBe(false);
    }

    expect(engine.canOperate("EvidenceItem", "create", { id: "u-exec", roles: ["agent-executor"] }).allowed).toBe(true);
    expect(engine.canOperate("EvidenceItem", "update", { id: "u-adm", roles: ["admin"] }).allowed).toBe(false);
    expect(engine.canOperate("EvidenceItem", "delete", { id: "u-adm", roles: ["admin"] }).allowed).toBe(false);

    const validEvidence = {
      mission: "m-1",
      evidenceKey: "ev-1",
      sourceRef: "doc:market-q1",
      snapshotHash: SAMPLE_HASH,
      summary: "Verified market report snapshot",
      audience: "internal",
      revoked: false,
      capturedAt: "2026-12-30T00:00:00.000Z",
      capturedBy: "u-exec",
    };
    expect(engine.validate("EvidenceItem", validEvidence).errors).toEqual([]);
    expect(engine.validate("EvidenceItem", { ...validEvidence, revoked: true }).errors.length).toBeGreaterThan(0);
  });

  it("denies guest on all entities, enforces tenant isolation, and blocks research-agent writes (U63, U71)", () => {
    const engine = new Engine(compileMissions());
    const guest = { id: "u-guest", roles: ["guest"], tenantId: "tenant-a" };
    const researcher = { id: "u-res", roles: ["research-agent"], tenantId: "tenant-a" };
    const operator = { id: "u-op", roles: ["operator"], tenantId: "tenant-a" };

    for (const entity of ALL_ENTITIES) {
      expect(engine.canOperate(entity, "read", guest).allowed).toBe(false);
      expect(engine.canOperate(entity, "create", guest).allowed).toBe(false);
      expect(engine.canOperate(entity, "update", guest).allowed).toBe(false);
      expect(engine.canOperate(entity, "delete", guest).allowed).toBe(false);
      expect(engine.canOperate(entity, "read", researcher).allowed).toBe(true);
      expect(engine.canOperate(entity, "create", researcher).allowed).toBe(false);
      expect(engine.canOperate(entity, "update", researcher).allowed).toBe(false);
      expect(engine.canOperate(entity, "delete", researcher).allowed).toBe(false);
      expect(engine.authorizeRead(entity, { id: "u-res", roles: ["research-agent"] }).allowed).toBe(false);
      expect(engine.authorizeRead(entity, researcher)).toEqual({
        allowed: true,
        where: ["==", ["get", "tenantId"], "tenant-a"],
      });
    }

    const crossTenantWrite = engine.newRecord("Playbook", {
      playbookKey: "pb-x",
      version: 1,
      title: "Cross Tenant",
      contentHash: SAMPLE_HASH,
      tenantId: "tenant-b",
    }, { actor: operator, tenantId: "tenant-a" });
    expect(crossTenantWrite).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });

    expect(engine.run("Playbook", "promote", {
      playbookKey: "pb-1", version: 1, title: "PB", contentHash: SAMPLE_HASH, status: "review",
    }, {}, researcher).ok).toBe(false);

    expect(engine.run("ArtifactVersion", "approve", {
      mission: "m-1", artifactKey: "art-1", version: 1, mediaType: "text/markdown", contentHash: SAMPLE_HASH, reviewStatus: "in_review",
    }, {}, researcher).ok).toBe(false);
  });

  it("enforces human promotion on Playbook and outcome on ExperimentRecord (U24)", () => {
    const engine = new Engine(compileMissions());
    const operator = { id: "u-op", roles: ["operator"] };
    const reviewer = { id: "u-rev", roles: ["reviewer"] };

    expect(engine.validate("Playbook", {
      playbookKey: "pb-2", version: 1, title: "Unpromoted Playbook", contentHash: SAMPLE_HASH, status: "active", ...AUDIT,
    }).errors.length).toBeGreaterThan(0);

    const draftExperiment = {
      experimentKey: "exp-1",
      title: "Headline A/B",
      hypothesis: "Clearer value proposition lifts CTR",
      metric: "ctr",
      outcome: "pending",
      status: "running",
    };
    expect(engine.run("ExperimentRecord", "evaluate", draftExperiment, {}, operator).ok).toBe(false);
    const evaluated = engine.run("ExperimentRecord", "evaluate", { ...draftExperiment, outcome: "positive" }, {}, reviewer);
    expect(evaluated.ok).toBe(true);
    expect(evaluated.record?.status).toBe("evaluated");
  });
});
