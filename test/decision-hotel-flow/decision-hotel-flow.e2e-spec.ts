import dotenv from 'dotenv';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { ChatOpenAI } from '@langchain/openai';
import { Test } from '@nestjs/testing';
import { defineEvalEvaluator, FlowEngine, runEval, type EvalScenario, type EvalTurnEvidence } from '@picoflow/core';
import { z } from 'zod';
import { AppModule } from '../../src/app.module.js';
import { CriteriaHelper } from '../../src/myflow/decision-hotel-flow/criteria-helper.js';

dotenv.config({ override: true, quiet: true });

process.env.HOTEL_FLOW_CURRENT_DATE = '2027-07-15T00:00:00.000Z';
process.env.SESSION_STORE ??= 'MEMORY';
process.env.ANTHROPIC_API_KEY ??= 'unused-in-decision-hotel-flow-test';

const artifactDirectory = join(process.cwd(), 'test', '.tmp', 'decision-hotel-flow');
const failureArtifactPath = join(artifactDirectory, 'semantic-failure.json');
const successArtifactPath = join(artifactDirectory, 'live.json');
const scoreSchema = z.number().min(0).max(1);
const fixture = z.object({
  flowName: z.literal('DecisionHotelFlow'),
  judgeModel: z.string().optional(),
  judgeMinScore: scoreSchema.optional(),
  turns: z.array(z.object({
    label: z.string().min(1),
    input: z.string().min(1),
    expectedResponse: z.string().min(1),
    activeStep: z.string().min(1),
    completed: z.boolean(),
    minScore: scoreSchema.optional(),
  })).min(1),
}).parse(JSON.parse(readFileSync(
  new URL('./decision-hotel-flow.scenario.json', import.meta.url), 'utf8',
)));

const judgeModel = process.env.DECISION_HOTEL_FLOW_JUDGE_MODEL ?? fixture.judgeModel ?? 'gpt-4o';
const defaultMinScore = fixture.judgeMinScore ?? 0.75;
const judgeVerdict = z.strictObject({
  pass: z.boolean(),
  score: scoreSchema,
  reason: z.string().min(1).max(1000),
  missing: z.array(z.string()),
  contradictions: z.array(z.string()),
});
type TranscriptTurn = (typeof fixture.turns)[number] & {
  actualResponse: string;
  judge?: z.infer<typeof judgeVerdict>;
};

function capturedState(evidence: EvalTurnEvidence, step: string, path: readonly string[]) {
  const observed = evidence.turn?.state.find(({ selection }) =>
    selection.step === step && isDeepStrictEqual(selection.path, path),
  )?.value;
  return observed?.status === 'present' ? observed.value : undefined;
}

const presentation = defineEvalEvaluator({
  id: 'grounded-presentation',
  version: 1,
  capture: { state: [
    { step: 'PresentStep', path: ['hotelFound'] },
    { step: 'PresentStep', path: ['draft'] },
    { step: 'PresentationJudgeStep', path: ['accepted'] },
  ] },
  inputSchema: z.object({
    reply: z.string(),
    hotels: z.array(z.object({ hotelName: z.string(), total: z.number(), prices: z.array(z.number()) })).optional(),
    draft: z.string().optional(),
    accepted: z.boolean().optional(),
  }),
  prepare({ reply, evidence }) {
    return {
      reply,
      hotels: capturedState(evidence, 'PresentStep', ['hotelFound']),
      draft: capturedState(evidence, 'PresentStep', ['draft']),
      accepted: capturedState(evidence, 'PresentationJudgeStep', ['accepted']),
    };
  },
  evaluate({ reply, hotels, draft, accepted }) {
    if (!hotels?.length) return { status: 'fail', reason: 'Expected hotel search results in committed state.' };
    const expected = accepted === true ? draft : CriteriaHelper.renderHotelResults(hotels);
    return reply === expected
      ? { status: 'pass', reason: 'Reply matches the approved draft or deterministic fallback.' }
      : { status: 'fail', reason: accepted === true
        ? 'Reply differs from the approved draft.'
        : 'Reply differs from the deterministic rendering of the saved results.' };
  },
});

const correctedDates = { answered: true, start: '2027-08-03', end: '2027-08-09' };
type TurnChecks = Pick<EvalScenario['turns'][number], 'expectedState' | 'evaluations'>;
const presentationCheck = { id: presentation.id, version: presentation.version };
const turnChecks: Partial<Record<string, TurnChecks>> = {
  'cross-step date correction': {
    expectedState: Object.entries(correctedDates).map(([key, value]) => ({
      step: 'DateRangeStep', path: [key], value,
    })),
  },
  'first grounded hotel search': { evaluations: [presentationCheck] },
  'second grounded hotel search': { evaluations: [presentationCheck] },
};
const scenario = {
  schemaVersion: 1,
  id: 'decision-hotel-flow',
  flowName: fixture.flowName,
  turns: fixture.turns.map(({ label, input, expectedResponse, activeStep, completed }, index) => {
    const { evaluations = [], ...checks } = turnChecks[label] ?? {};
    return {
      label, input, expectedResponse, expectedActiveStep: activeStep, completed,
      ...checks,
      evaluations: [...evaluations, { id: 'reply-behavior', version: 1, reference: index }],
    };
  }),
};

const judgeInstructions = [
  'You are a strict but fair evaluator for a live AI hotel booking flow test.',
  'Compare the actual assistant response with the expected semantic behavior.',
  'Ignore harmless wording, formatting, ordering, and politeness differences.',
  'The flow searches Hilton hotels in the Portland, Oregon metropolitan area.',
  'The test conversation date is July 15, 2027.',
  'August 1 through August 8, 2027 is a valid future stay range; on that turn, a budget question alone is correct and must not be judged as a failure to correct dates.',
  'Accept concise responses that ask for the correct next criterion without acknowledging or repeating the prior answer; persisted state is checked separately, so omission of an acknowledgement is never a failure by itself.',
  'On the opening turn, a question that explicitly invites the user to provide check-in and checkout dates satisfies date collection.',
  'When one supplied date is impossible, accept either asking only for that date to be corrected or asking the user to provide the valid date pair again, as long as date collection remains active.',
  'On the date-correction turn, the visible response only needs to continue by asking for amenities; the test separately verifies that August 3 through August 9, 2027 was already saved, so never require the response to acknowledge or repeat those dates.',
  'A criteria summary may use normalized tool values such as freeWiFi and freeParking.',
  'Hotel result responses must use actual search results, include hotel names and total prices, and explain booking or revision.',
  'The flow intentionally has no hotel-comparison behavior.',
  'Fail responses that ask for the wrong criterion, contradict a saved correction, invent a result or booking, omit a required correction, or claim completion before booking.',
  'Return only JSON with: pass boolean, score number from 0 to 1, reason string, missing string array, contradictions string array.',
].join(' ');

const testTimeoutMs = Number(process.env.DECISION_HOTEL_FLOW_TEST_TIMEOUT_MS ?? 900_000);
const missingLiveConfig = ['OPENAI_API_KEY', 'PICOFLOW_KEY'].filter((key) => !process.env[key]?.trim());

test(
  'DecisionHotelFlow completes a live routed, judged, revised hotel booking',
  {
    timeout: testTimeoutMs,
    skip: missingLiveConfig.length ? 'Missing live DecisionHotelFlow config: ' + missingLiveConfig.join(', ') : false,
  },
  async (context) => {
    const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const transcript: TranscriptTurn[] = [];
    try {
      await app.init();
      const engine = app.get(FlowEngine);
      const judge = new ChatOpenAI({
        model: judgeModel, temperature: 0, maxRetries: 0, maxTokens: 512,
      }).withStructuredOutput(judgeVerdict, {
        name: 'decision_hotel_reply_verdict', method: 'jsonSchema', strict: true,
      });
      const report = await runEval({
        engine,
        scenario,
        signal: context.signal,
        includeEvidence: true,
        evaluatorTimeoutMs: 60_000,
        evaluators: [presentation],
        judge: {
          model: judgeModel,
          async judge({ expectedBehavior, reply, reference }, { signal }) {
            const index = z.number().int().min(0).max(fixture.turns.length - 1).parse(reference);
            const turn = fixture.turns[index]!;
            const entry: TranscriptTurn = { ...turn, actualResponse: reply };
            transcript.push(entry);
            logProgress('turn ' + (index + 1) + '/' + fixture.turns.length + ' ' + turn.label);
            logProgress('input: ' + turn.input);
            logProgress('response: ' + reply);
            const message = reply.replace(/\s+/g, ' ').trim();
            assert.ok(message, turn.label + ' expected a non-empty reply');

            const verdict = judgeVerdict.parse(await judge.invoke([
              ['system', judgeInstructions],
              ['human', JSON.stringify({
                turnLabel: turn.label,
                userInput: turn.input,
                expectedSemanticBehavior: expectedBehavior,
                actualAssistantResponse: message,
              })],
            ], { signal }));
            entry.judge = verdict;
            const minScore = turn.minScore ?? defaultMinScore;
            const status = verdict.pass && verdict.score >= minScore ? 'pass' : 'fail';
            logProgress('judge: ' + status + ' score=' + verdict.score + ' reason=' + verdict.reason);
            if (status === 'fail') {
              mkdirSync(dirname(failureArtifactPath), { recursive: true });
              writeFileSync(failureArtifactPath, JSON.stringify({
                failedTurn: turn.label, judgeModel, minScore, transcript,
              }, null, 2), 'utf8');
            }
            return { status, score: verdict.score, reason: verdict.reason };
          },
        },
      });
      assert.equal(report.status, 'pass', JSON.stringify(
        report.turns.filter(({ status }) => status === 'fail' || status === 'error')
          .map(({ label, checks }) => ({
            label,
            checks: checks.filter(({ status }) => status === 'fail' || status === 'error' || status === 'unevaluable'),
          })), null, 2,
      ));
      assert.equal(transcript.filter(({ judge }) => judge !== undefined).length, fixture.turns.length);
      assert.ok(report.sessionId, 'Expected the committed DecisionHotelFlow session ID');
      logProgress('checking final session state');
      const sessionDoc = await expectSessionState(engine, report.sessionId);
      logProgress('final session state ok');

      mkdirSync(artifactDirectory, { recursive: true });
      writeFileSync(successArtifactPath, JSON.stringify({
        transcript,
        decisionUsage: sessionDoc.decisionUsage,
        llmUsage: sessionDoc.tokens,
      }, null, 2), 'utf8');
      logProgress('saved successful transcript: ' + successArtifactPath);
    } finally {
      await app.close();
    }
  },
);

async function expectSessionState(
  engine: FlowEngine,
  sessionId: string,
) {
  const sessionDoc = await engine.getFlowSession().fetchAll(sessionId);
  assert.ok(sessionDoc, 'Expected DecisionHotelFlow session document');
  assert.equal(sessionDoc.flow.name, 'DecisionHotelFlow');
  assert.equal(sessionDoc.runStatus, 'completed');
  assert.equal(sessionDoc.flow.currentStep, 'PresentStep');

  assert.deepEqual(businessState(sessionDoc.flow, 'DateRangeStep'), correctedDates);
  assert.deepEqual(businessState(sessionDoc.flow, 'BudgetStep'), {
    answered: true,
    min: null,
    max: 750,
  });
  assert.deepEqual(businessState(sessionDoc.flow, 'RoomTypeStep'), {
    answered: true,
    roomType: 'suite',
  });
  assert.deepEqual(businessState(sessionDoc.flow, 'AmenityStep'), {
    answered: true,
    amenities: ['freeWiFi', 'freeParking'],
  });
  assert.deepEqual(businessState(sessionDoc.flow, 'DistanceStep'), {
    answered: true,
    airport: null,
    cityCenter: null,
  });

  assert.equal(
    businessState(sessionDoc.flow, 'CriteriaReadinessJudgeStep').accepted,
    true,
  );

  const present = businessState(sessionDoc.flow, 'PresentStep');
  const hotelFound = present.hotelFound as Array<{ hotelName: string }>;
  assert.ok(Array.isArray(hotelFound) && hotelFound.length > 0);
  assert.equal(typeof present.selectedHotel, 'string');
  assert.ok(
    hotelFound.some((hotel) => hotel.hotelName === present.selectedHotel),
    'Booked hotel must come from the current search result set',
  );
  assert.match(String(present.confirmationNumber), /^\d{6}$/);
  assert.ok(sessionDoc.decisionUsage.calls >= 10);
  assert.ok(sessionDoc.tokens.totalTokens > 0);
  assert.equal(
    sessionDoc.flow.steps.some((step) => step.name === 'CompareStep'),
    false,
  );

  return sessionDoc;
}

function businessState(
  flow: { steps: Array<{ name: string; state: object }> },
  stepName: string,
): Record<string, unknown> {
  const step = flow.steps.find((candidate) => candidate.name === stepName);
  assert.ok(step, `Expected ${stepName} in DecisionHotelFlow session`);
  const state: Record<string, unknown> = { ...step.state };
  delete state._saveOn;
  return state;
}

function logProgress(message: string): void {
  if (process.env.DECISION_HOTEL_FLOW_TEST_LOG !== '0') console.log('[DecisionHotelFlow live] ' + message);
}
