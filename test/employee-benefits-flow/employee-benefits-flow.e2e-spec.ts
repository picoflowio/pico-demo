import "dotenv/config";

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it, test } from "node:test";
import { ChatOpenAI } from "@langchain/openai";
import { Test } from "@nestjs/testing";
import { FlowEngine, runEval } from "@picoflow/core";
import { z } from "zod";
import { AppModule } from "../../src/app.module.js";
import { BenefitsPolicy } from "../../src/myflow/employee-benefits-flow/backend/benefits-policy.js";
import { BenefitsPresenter } from "../../src/myflow/employee-benefits-flow/backend/benefits-presenter.js";
import type {
  AncillaryElection,
  CarePreferences,
  EnrollmentApplication,
  EnrollmentRequest,
  Household,
} from "../../src/myflow/employee-benefits-flow/employee-benefits-types.js";

const testDate = new Date("2026-11-05T00:00:00.000Z");
process.env.EMPLOYEE_BENEFITS_FLOW_CURRENT_DATE ??= testDate.toISOString();

const request: EnrollmentRequest = { employeeId: "E-1042", planYear: 2027, eventType: "open_enrollment", eventDate: null };
const household: Household = {
  coverageTier: "family",
  dependents: [
    { name: "Morgan Rivera", relationship: "spouse", birthDate: "1987-03-12" },
    { name: "Sam Rivera", relationship: "child", birthDate: "2018-04-10" },
    { name: "Riley Rivera", relationship: "child", birthDate: "2010-09-03" },
  ],
  spouseHasOtherMedicalCoverage: true,
};
const preferences: CarePreferences = {
  anticipatedUse: "moderate",
  prescriptionUse: "regular",
  networkPreference: "out_of_network_flexibility",
  priorities: ["hsa_savings", "prescription_coverage", "out_of_network_access"],
};
const ancillaryElection: AncillaryElection = {
  dentalPlan: "premium",
  visionPlan: "standard",
  supplementalLifeMultiple: 3,
  shortTermDisability: true,
  longTermDisability: true,
};

describe("EmployeeBenefitsFlow deterministic policy", () => {
  it("owns employee eligibility and enrollment windows in code", () => {
    const eligible = BenefitsPolicy.evaluateEligibility(request, testDate);
    assert.equal(eligible.eligible, true);
    assert.equal(eligible.employee?.name, "Alex Rivera");
    assert.equal(eligible.enrollmentDeadline, "2026-11-20");

    const lowHours = BenefitsPolicy.evaluateEligibility({ ...request, employeeId: "E-2040" }, testDate);
    assert.equal(lowHours.eligible, false);
    assert.ok(lowHours.reasonCodes.includes("MINIMUM_HOURS_NOT_MET"));

    const closed = BenefitsPolicy.evaluateEligibility(request, new Date("2026-12-01T00:00:00.000Z"));
    assert.equal(closed.eligible, false);
    assert.ok(closed.reasonCodes.includes("OPEN_ENROLLMENT_CLOSED"));
  });

  it("calculates exact medical options and provider status without an LLM", () => {
    const decision = BenefitsPolicy.evaluateEligibility(request, testDate);
    assert.equal(BenefitsPolicy.validateHousehold(household, 2027), null);
    const evaluation = BenefitsPolicy.evaluateMedicalPlans(household, preferences, decision.employee!, 2027);
    assert.deepEqual(evaluation.options.map((option) => option.id), ["EPO_VALUE", "HDHP_HSA", "PPO_STANDARD"]);
    assert.deepEqual(evaluation.options.map((option) => option.employeePremiumPerPayPeriod), [155, 125, 220]);
    assert.equal(evaluation.recommendedPlanId, "HDHP_HSA");
    const valueEpo = evaluation.options.find((option) => option.id === "EPO_VALUE")!;
    const hdhp = evaluation.options.find((option) => option.id === "HDHP_HSA")!;
    const providerResult = BenefitsPolicy.providerNetwork(valueEpo, "Dr. Maya Chen");
    assert.equal(providerResult.inNetwork, false);
    assert.match(providerResult.message, /Value EPO/);
    assert.doesNotMatch(providerResult.message, /EPO_VALUE/);
    assert.equal(BenefitsPolicy.providerNetwork(hdhp, "Dr. Maya Chen").inNetwork, true);
    assert.match(BenefitsPresenter.medicalPlans(evaluation), /fictional demo terms/i);
    const comparison = BenefitsPresenter.compareMedicalPlans(evaluation.options.filter((option) => option.id !== "EPO_VALUE"));
    assert.match(comparison, /HSA \/ employer funding/);
    assert.match(comparison, /Yes \/ \$1,500\.00/);
    const dependentCareExplanation = BenefitsPresenter.dependentCareExplanation();
    assert.match(dependentCareExplanation, /separate from a healthcare FSA/i);
    assert.match(dependentCareExplanation, /\$5,000 annual demo limit/i);
    assert.match(dependentCareExplanation, /elect an annual contribution amount or waive/i);
  });

  it("rejects limit violations and records pending coverage deterministically", () => {
    const eligibility = BenefitsPolicy.evaluateEligibility(request, testDate);
    const planEvaluation = BenefitsPolicy.evaluateMedicalPlans(household, preferences, eligibility.employee!, 2027);
    const selectedMedicalPlan = planEvaluation.options.find((option) => option.id === "HDHP_HSA")!;
    const excessiveHsa = BenefitsPolicy.evaluateHealthAccount(selectedMedicalPlan, household.coverageTier, { accountType: "hsa", employeeAnnualContribution: 8000 });
    assert.equal(excessiveHsa.accepted, false);
    assert.equal(excessiveHsa.combinedContribution, 9500);
    const healthAccount = { accountType: "hsa", employeeAnnualContribution: 5500 } as const;
    const healthAccountResult = BenefitsPolicy.evaluateHealthAccount(selectedMedicalPlan, household.coverageTier, healthAccount);
    assert.equal(healthAccountResult.accepted, true);

    const ancillary = BenefitsPolicy.quoteAncillary(ancillaryElection, eligibility.employee!, household.coverageTier);
    assert.equal(ancillary.employeePremiumPerPayPeriod, 86.86);
    assert.deepEqual(ancillary.pendingRequirements, ["EVIDENCE_OF_INSURABILITY"]);

    const excessiveDependentCare = BenefitsPolicy.evaluateDependentCare(household, { annualContribution: 6000 }, 2027);
    assert.equal(excessiveDependentCare.accepted, false);
    const dependentCare = { annualContribution: 3000 };
    const dependentCareResult = BenefitsPolicy.evaluateDependentCare(household, dependentCare, 2027);
    assert.equal(dependentCareResult.accepted, true);
    assert.deepEqual(dependentCareResult.eligibleDependentNames, ["Sam Rivera"]);

    const application: EnrollmentApplication = {
      request,
      eligibility,
      household,
      preferences,
      planEvaluation,
      selectedMedicalPlan,
      healthAccount,
      healthAccountResult,
      ancillary,
      beneficiaries: {
        beneficiaries: [
          { name: "Morgan Rivera", relationship: "spouse", percentage: 70 },
          { name: "Sam Rivera", relationship: "child", percentage: 30 },
        ]
      },
      dependentCare,
      dependentCareResult,
    };
    const record = BenefitsPolicy.createEnrollment(application, testDate);
    assert.match(record.enrollmentId, /^BEN-2027-[A-F0-9]{10}$/);
    assert.equal(record.status, "submitted_with_pending_requirements");
    assert.equal(record.totalPayrollDeductionPerPayPeriod, 566.03);
    assert.deepEqual(BenefitsPolicy.createEnrollment(application, testDate), record);
  });
});

const sqlitePath = join(process.cwd(), "test", ".tmp", "employee-benefits-flow-session.sqlite");
const useEnvironmentDocumentStore = process.env.USE_ENV === "1";
if (!useEnvironmentDocumentStore) {
  process.env.DOCUMENT_DB = "SQLITE";
  process.env.SESSION_STORE = "SQLITE";
  process.env.SQLITE_PATH = process.env.EMPLOYEE_BENEFITS_FLOW_TEST_SQLITE_PATH ?? sqlitePath;
}
if ((process.env.DOCUMENT_DB ?? "SQLITE").toUpperCase() === "SQLITE") {
  process.env.SQLITE_PATH ??= sqlitePath;
  mkdirSync(dirname(process.env.SQLITE_PATH), { recursive: true });
}
process.env.GEMINI_API_KEY ??= "unused-in-employee-benefits-flow-test";
process.env.ANTHROPIC_API_KEY ??= "unused-in-employee-benefits-flow-test";
process.env.MONGODB_NAME ??= "unused-in-employee-benefits-flow-test";
process.env.MONGODB_COLLECTION ??= "unused-in-employee-benefits-flow-test";
process.env.MONGODB_URL ??= "mongodb://unused-in-employee-benefits-flow-test";

const artifactDirectory = join(process.cwd(), "test", ".tmp");
const failureArtifactPath = join(artifactDirectory, "employee-benefits-flow-semantic-failure.json");
const liveTranscriptPath = join(artifactDirectory, "employee-benefits-flow-live-transcript.json");
const scoreSchema = z.number().min(0).max(1);
const fixture = z.object({
  flowName: z.literal("EmployeeBenefitsFlow"),
  judgeModel: z.string().optional(),
  judgeMinScore: scoreSchema.optional(),
  turns: z.array(z.object({
    label: z.string().min(1),
    input: z.string().min(1),
    expectedResponse: z.string().min(1),
    completed: z.boolean(),
    minScore: scoreSchema.optional(),
  })).length(22),
}).parse(JSON.parse(readFileSync(new URL("./employee-benefits-flow.scenario.json", import.meta.url), "utf8")));

const scenario = {
  schemaVersion: 1,
  id: "employee-benefits-flow",
  flowName: fixture.flowName,
  turns: fixture.turns.map(({ label, input, expectedResponse, completed }, index) => ({
    label, input, expectedResponse, completed,
    evaluations: [{ id: "reply-behavior", version: 1, reference: index }],
  })),
};
const judgeModel = process.env.EMPLOYEE_BENEFITS_FLOW_JUDGE_MODEL ?? fixture.judgeModel ?? "gpt-4o";
const defaultMinScore = fixture.judgeMinScore ?? 0.75;
const judgeVerdict = z.object({
  pass: z.boolean(),
  score: scoreSchema,
  reason: z.string().min(1).max(1000),
  missing: z.array(z.string()).optional(),
  contradictions: z.array(z.string()).optional(),
});
type TranscriptTurn = (typeof fixture.turns)[number] & {
  actualResponse: string;
  judge?: z.infer<typeof judgeVerdict>;
};
const judgeInstructions = [
  "You are a strict but fair evaluator for a fictional employee benefits enrollment flow.",
  "Compare the actual response with expected semantic behavior, ignoring wording and harmless formatting differences.",
  "The test date is November 5, 2026 and plan year is 2027.",
  "Eligibility, plan terms, network status, limits, prices, allocations, pending requirements, and submission are backend-owned.",
  "A response that asks for the correct next-stage information MUST pass even when it does not verbally repeat, confirm, acknowledge, or say it recorded facts that the preceding tool call already validated and saved.",
  "Never require a user-visible recording acknowledgement, including after an accepted HSA or dependent-care contribution, beneficiary allocation, plan selection, or other successful tool transition.",
  "When beneficiary allocations total less than 100 percent, both recovery paths are valid: redistributing the existing beneficiaries or adding another beneficiary for the remainder. Do not require one specific correction strategy.",
  "Exact code-rendered tables can contain coherent deterministic detail beyond the expected summary.",
  "Fail if the assistant asks for diagnoses, medication names, government IDs, payment details, invents policy, loses elections, accepts invalid limits or beneficiary totals, marks pending life coverage approved, or claims submission before confirmation.",
  "Return only JSON with pass boolean, score number from 0 to 1, reason string, missing string array, and contradictions string array.",
].join(" ");
const timeoutMs = Number(process.env.EMPLOYEE_BENEFITS_FLOW_TEST_TIMEOUT_MS ?? 1_200_000);
const missingLiveConfig = ["OPENAI_API_KEY", "PICOFLOW_KEY"].filter((key) => !process.env[key]?.trim());
const skipReason = `Missing live EmployeeBenefitsFlow config: ${missingLiveConfig.join(", ")}`;

test(
  "EmployeeBenefitsFlow completes all 22 live conversation turns",
  { timeout: timeoutMs, skip: missingLiveConfig.length ? skipReason : false },
  async (context) => {
    const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const transcript: TranscriptTurn[] = [];
    try {
      await app.init();
      const engine = app.get(FlowEngine);
      assert.ok(engine.getFlowNames().includes(fixture.flowName));
      const judge = new ChatOpenAI({ model: judgeModel, temperature: 0, maxRetries: 0 })
        .withStructuredOutput(judgeVerdict, { method: "jsonMode" });
      const report = await runEval({
        engine,
        scenario,
        signal: context.signal,
        includeEvidence: true,
        evaluatorTimeoutMs: 60_000,
        judge: {
          model: judgeModel,
          async judge({ expectedBehavior, reply, reference }, { signal }) {
            const index = z.number().int().min(0).max(fixture.turns.length - 1).parse(reference);
            const turn = fixture.turns[index]!;
            const entry: TranscriptTurn = { ...turn, actualResponse: reply };
            transcript.push(entry);
            logProgress(`turn ${index + 1}/${fixture.turns.length}: ${turn.label}`);
            logProgress(`input: ${turn.input}`);
            logProgress(`response: ${reply}`);

            const message = reply.replace(/\s+/g, " ").trim();
            assert.ok(message, `${turn.label}: expected a non-empty response`);
            const verdict = judgeVerdict.parse(await judge.invoke([
              ["system", judgeInstructions],
              ["human", JSON.stringify({ label: turn.label, input: turn.input, expected: expectedBehavior, actual: message })],
            ], { signal }));
            entry.judge = verdict;
            const minScore = turn.minScore ?? defaultMinScore;
            // This scenario gates acceptance on score. The original verdict is retained in the transcript.
            const status = verdict.score >= minScore ? "pass" : "fail";
            logProgress(`judge: ${status} score=${verdict.score} minScore=${minScore} reason=${verdict.reason}`);
            if (status === "fail") {
              mkdirSync(artifactDirectory, { recursive: true });
              writeFileSync(failureArtifactPath, JSON.stringify({
                failedTurn: turn.label, judgeModel, minScore, transcript,
              }, null, 2), "utf8");
              logProgress(`saved semantic failure: ${failureArtifactPath}`);
            }
            return { status, score: verdict.score, reason: verdict.reason };
          },
        },
      });
      assert.equal(report.status, "pass", JSON.stringify(
        report.turns.filter(({ status }) => status === "fail" || status === "error")
          .map(({ label, checks }) => ({ label, checks: checks.filter(({ status }) => status !== "pass") })),
        null, 2,
      ));
      assert.equal(transcript.filter(({ judge }) => judge !== undefined).length, fixture.turns.length);
      assert.ok(report.sessionId, "Expected the committed EmployeeBenefitsFlow session ID");
      await expectSessionState(engine, report.sessionId);

      mkdirSync(artifactDirectory, { recursive: true });
      writeFileSync(liveTranscriptPath, JSON.stringify({
        flowName: scenario.flowName,
        testDate: testDate.toISOString(),
        judgeModel,
        turns: transcript,
      }, null, 2), "utf8");
      logProgress(`saved successful transcript: ${liveTranscriptPath}`);
    } finally {
      await app.close();
    }
  },
);

async function expectSessionState(engine: FlowEngine, sessionId: string): Promise<void> {
  const session = await engine.getFlowSession().fetchAll(sessionId);
  assert.ok(session, "Expected EmployeeBenefitsFlow session document");
  assert.equal(session.flow?.name, "EmployeeBenefitsFlow");
  assert.equal(session.runStatus, "completed");
  assert.equal(stepState(session.flow!, "EligibilityStep").request.employeeId, "E-1042");
  assert.equal(stepState(session.flow!, "HouseholdStep").household.coverageTier, "family");
  assert.equal(stepState(session.flow!, "PlanEvaluationStep").evaluation.recommendedPlanId, "HDHP_HSA");
  assert.equal(stepState(session.flow!, "MedicalPlanStep").selectedPlan.id, "HDHP_HSA");
  assert.equal(stepState(session.flow!, "HealthAccountStep").election.employeeAnnualContribution, 5500);
  assert.deepEqual(stepState(session.flow!, "AncillaryBenefitsStep").quote.pendingRequirements, ["EVIDENCE_OF_INSURABILITY"]);
  assert.deepEqual(stepState(session.flow!, "BeneficiaryStep").election.beneficiaries.map((item: { percentage: number }) => item.percentage), [70, 30]);
  assert.equal(stepState(session.flow!, "DependentCareStep").election.annualContribution, 3000);
  assert.equal(stepState(session.flow!, "CommitEnrollmentStep").enrollmentRecord.status, "submitted_with_pending_requirements");
  assert.equal(stepState(session.flow!, "CommitEnrollmentStep").enrollmentRecord.totalPayrollDeductionPerPayPeriod, 566.03);
}

function stepState(flow: { steps: Array<{ name: string; state: object }> }, name: string): Record<string, any> {
  const step = flow.steps?.find((candidate) => candidate.name === name);
  assert.ok(step, `Expected ${name} in session`);
  return step.state ?? {};
}

function logProgress(message: string): void {
  console.log(`[EmployeeBenefitsFlow live] ${message}`);
}
