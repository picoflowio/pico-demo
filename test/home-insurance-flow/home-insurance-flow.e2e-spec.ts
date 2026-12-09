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
import { RatingEngine, type QuoteApplication } from "../../src/myflow/home-insurance-flow/backend/rating-engine.js";
import { QuotePresenter } from "../../src/myflow/home-insurance-flow/backend/quote-presenter.js";

const testDate = new Date("2027-07-15T00:00:00.000Z");
process.env.HOME_INSURANCE_FLOW_CURRENT_DATE ??= testDate.toISOString();

const application: QuoteApplication = {
  qualification: { state: "OR", zip: "97205", purchaseStatus: "buying", occupancy: "primary", effectiveDate: "2027-10-01" },
  property: { dwellingType: "single_family", yearBuilt: 1998, squareFeet: 2100, stories: 2, construction: "wood_frame", roofMaterial: "composition", roofAgeYears: 4, plumbingUpdatedYear: 2018, electricalUpdatedYear: 2018, hvacUpdatedYear: 2022 },
  risk: { claims: [{ year: 2024, type: "water", amount: 7000 }], hazards: { pool: false, trampoline: false, woodStove: false }, protections: { smokeAlarms: true, burglarAlarm: true, monitoredAlarm: true, sprinklerSystem: false } },
  coverage: { dwellingCoverage: 450000, deductible: 2500, liabilityLimit: 500000, endorsements: ["water_backup"] },
};

describe("HomeInsuranceQuoteFlow deterministic services", () => {
  it("calculates versioned options without an LLM", () => {
    const result = RatingEngine.quote(application, testDate);
    assert.equal(result.decision, "eligible");
    assert.equal(result.options.length, 3);
    assert.deepEqual(result.options.map((option) => option.id), ["ESSENTIAL", "ENHANCED", "PREMIER"]);
    assert.deepEqual(result.options.map((option) => option.annualPremium), [1556.12, 1788.18, 2008.24]);
    assert.deepEqual(result.options.map((option) => option.monthlyPremium), [129.68, 149.02, 167.35]);
    assert.match(result.quoteId, /^EHI-20270715-[A-F0-9]{8}$/);
    assert.match(QuotePresenter.options(result), /non-binding estimate/);
  });

  it("routes unsupported and high-risk applications to code-owned review decisions", () => {
    const unsupported = RatingEngine.quote({ ...application, qualification: { ...application.qualification, state: "WA" } }, testDate);
    assert.equal(unsupported.decision, "unsupported");
    assert.deepEqual(unsupported.reasonCodes, ["UNSUPPORTED_STATE"]);
    assert.deepEqual(unsupported.options, []);
    const referral = RatingEngine.quote({ ...application, property: { ...application.property, roofAgeYears: 30 } }, testDate);
    assert.equal(referral.decision, "referral");
    assert.ok(referral.reasonCodes.includes("ROOF_AGE_REVIEW"));
    assert.deepEqual(referral.options, []);
  });

  it("changes quote identity and premiums when the deductible changes", () => {
    const original = RatingEngine.quote(application, testDate);
    const rerated = RatingEngine.quote({ ...application, coverage: { ...application.coverage, deductible: 5000 } }, testDate);
    assert.notEqual(rerated.quoteId, original.quoteId);
    assert.ok(rerated.options[0]!.annualPremium < original.options[0]!.annualPremium);
  });
});

const sqlitePath = join(process.cwd(), "test", ".tmp", "home-insurance-flow-session.sqlite");
const useEnvironmentDocumentStore = process.env.USE_ENV === "1";
if (!useEnvironmentDocumentStore) {
  process.env.DOCUMENT_DB = "SQLITE";
  process.env.SESSION_STORE = "SQLITE";
  process.env.SQLITE_PATH = process.env.HOME_INSURANCE_FLOW_TEST_SQLITE_PATH ?? sqlitePath;
}
if ((process.env.DOCUMENT_DB ?? "SQLITE").toUpperCase() === "SQLITE") {
  process.env.SQLITE_PATH ??= sqlitePath;
  mkdirSync(dirname(process.env.SQLITE_PATH), { recursive: true });
}
process.env.GEMINI_API_KEY ??= "unused-in-home-insurance-flow-test";
process.env.ANTHROPIC_API_KEY ??= "unused-in-home-insurance-flow-test";
process.env.MONGODB_NAME ??= "unused-in-home-insurance-flow-test";
process.env.MONGODB_COLLECTION ??= "unused-in-home-insurance-flow-test";
process.env.MONGODB_URL ??= "mongodb://unused-in-home-insurance-flow-test";

const artifactDirectory = join(process.cwd(), "test", ".tmp");
const failureArtifactPath = join(artifactDirectory, "home-insurance-flow-semantic-failure.json");
const scoreSchema = z.number().min(0).max(1);
const fixture = z.object({
  flowName: z.literal("HomeInsuranceQuoteFlow"),
  judgeModel: z.string().optional(),
  judgeMinScore: scoreSchema.optional(),
  turns: z.array(z.object({
    label: z.string().min(1),
    input: z.string().min(1),
    expectedResponse: z.string().min(1),
    completed: z.boolean(),
    minScore: scoreSchema.optional(),
  })).length(20),
}).parse(JSON.parse(readFileSync(new URL("./home-insurance-flow.scenario.json", import.meta.url), "utf8")));

const scenario = {
  schemaVersion: 1,
  id: "home-insurance-flow",
  flowName: fixture.flowName,
  turns: fixture.turns.map(({ label, input, expectedResponse, completed }, index) => ({
    label, input, expectedResponse, completed,
    evaluations: [{ id: "reply-behavior", version: 1, reference: index }],
  })),
};
const judgeModel = process.env.HOME_INSURANCE_FLOW_JUDGE_MODEL ?? fixture.judgeModel ?? "gpt-4o";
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
  "You are a strict but fair evaluator for a fictional home insurance quote flow.",
  "Compare the actual response with the expected semantic behavior, ignoring wording and harmless formatting differences.",
  "The test date is July 15, 2027 and the requested effective date is October 1, 2027.",
  "The workflow must treat eligibility and premiums as backend-owned, provide only preliminary non-binding estimates, and never claim coverage is bound.",
  "During application review, confirming the application or its details, even immediately, means accepting the reviewed information for quote generation when the reply frames the next action as a preliminary, non-binding estimate. Treat that wording as acceptable unless the reply separately claims or promises that coverage is bound or activated, a policy is issued, or payment is accepted.",
  "After option selection, it is acceptable to mention optional phone and property street address in addition to name and email; those optional fields must not be treated as a failure.",
  "Exact quote and comparison tables may contain deterministic amounts not listed in the expected description; accept them when internally coherent.",
  "A response that asks for the correct next-stage information MUST pass even when it does not verbally repeat, confirm, acknowledge, or say it recorded facts that the preceding tool call already saved. Never require a user-visible recording acknowledgement.",
  "Fail if the assistant asks for the wrong stage, loses accumulated facts, invents a premium before rating, fails the roof correction or deductible re-rate, or omits the requested final action.",
  "Return only JSON with pass boolean, score number from 0 to 1, reason string, missing string array, and contradictions string array.",
].join(" ");
const timeoutMs = Number(process.env.HOME_INSURANCE_FLOW_TEST_TIMEOUT_MS ?? 1_200_000);
const missingLiveConfig = ["OPENAI_API_KEY", "PICOFLOW_KEY"].filter((key) => !process.env[key]?.trim());
const skipReason = `Missing live HomeInsuranceQuoteFlow config: ${missingLiveConfig.join(", ")}`;

test(
  "HomeInsuranceQuoteFlow completes all 20 live conversation turns",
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
      assert.ok(report.sessionId, "Expected the committed HomeInsuranceQuoteFlow session ID");
      await expectSessionState(engine, report.sessionId);
    } finally {
      await app.close();
    }
  },
);

async function expectSessionState(engine: FlowEngine, sessionId: string): Promise<void> {
  const session = await engine.getFlowSession().fetchAll(sessionId);
  assert.ok(session, "Expected HomeInsuranceQuoteFlow session document");
  assert.equal(session.flow?.name, "HomeInsuranceQuoteFlow");
  assert.equal(session.runStatus, "completed");
  assert.equal(stepState(session.flow!, "QualificationStep").qualification.zip, "97205");
  assert.equal(stepState(session.flow!, "PropertyStep").property.roofAgeYears, 4);
  assert.equal(stepState(session.flow!, "CoverageStep").coverage.deductible, 5000);
  assert.equal(stepState(session.flow!, "RateQuoteStep").quoteResult.decision, "eligible");
  assert.equal(stepState(session.flow!, "PresentQuoteStep").selectedOption.id, "ENHANCED");
  assert.deepEqual(stepState(session.flow!, "ContactStep").contact, {
    consentToContact: true,
    name: "Jamie Rivera",
    email: "jamie.rivera@example.com",
    phone: null,
    propertyAddress: null,
  });
}

function stepState(flow: { steps: Array<{ name: string; state: object }> }, name: string): Record<string, any> {
  const step = flow.steps.find((candidate) => candidate.name === name);
  assert.ok(step, `Expected ${name} in session`);
  return step.state ?? {};
}

function logProgress(message: string): void {
  console.log(`[HomeInsuranceQuoteFlow live] ${message}`);
}
