/*
- Copyright (c) 2026 picoflow.io
- This software is proprietary and confidential. Unauthorized copying, distribution
- or modification of this file, via any medium, is strictly prohibited.
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { ChatOpenAI } from '@langchain/openai';
import { defineEvalEvaluator, runEval, type EvalScenarioTurn, type FlowEngine } from '@picoflow/core';
import { z } from 'zod';

const scoreSchema = z.number().min(0).max(1);
const fixture = z.object({
  flowName: z.literal('HotelFlow'),
  judgeModel: z.string().optional(),
  judgeMinScore: scoreSchema.optional(),
  turns: z.array(z.object({
    label: z.string().min(1),
    input: z.string().min(1),
    expectedResponse: z.string().min(1),
    completed: z.boolean(),
    minScore: scoreSchema.optional(),
  })).min(1),
}).parse(JSON.parse(readFileSync(new URL('./hotel-flow.scenario.json', import.meta.url), 'utf8')));

const judgeModel = process.env.HOTEL_FLOW_JUDGE_MODEL ?? fixture.judgeModel ?? 'gpt-4o';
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

const foundHotels = { step: 'PresentStep', path: ['hotelFound'] };
const searchResults = defineEvalEvaluator({
  id: 'hotel-search-results',
  version: 1,
  capture: { state: [foundHotels] },
  inputSchema: z.array(z.unknown()).optional(),
  prepare({ evidence }) {
    const observed = evidence.turn?.state.find(({ selection }) =>
      selection.step === foundHotels.step && selection.path.length === 1 &&
      selection.path[0] === foundHotels.path[0],
    )?.value;
    return observed?.status === 'present' && Array.isArray(observed.value) ? observed.value : undefined;
  },
  evaluate(results) {
    return results?.length
      ? { status: 'pass', reason: 'Committed state contains hotel search results.' }
      : { status: 'fail', reason: 'Expected at least one saved hotel search result.' };
  },
});

const expectedBookingState = [
  { step: 'ExploreStep', path: ['json', 'cDate', 'start'], value: '2027-08-01' },
  { step: 'ExploreStep', path: ['json', 'cDate', 'end'], value: '2027-08-08' },
  { step: 'ExploreStep', path: ['json', 'cRoomType'], value: ['two beds'] },
  { step: 'ExploreStep', path: ['json', 'cAmenities'], value: ['freeWiFi', 'freeParking'] },
  { step: 'ExploreStep', path: ['json', 'cPriceRange', 'max'], value: 700 },
  { step: 'PresentStep', path: ['hotel'], value: 'Hampton Inn Sherwood Portland' },
  {
    step: 'CompareStep', path: ['compare_hotel'],
    value: ['Hampton Inn Portland-Airport', 'Hampton Inn Portland/Clackamas'],
  },
] satisfies NonNullable<EvalScenarioTurn['expectedState']>;

const scenario = {
  schemaVersion: 1,
  id: 'hotel-flow',
  flowName: fixture.flowName,
  turns: fixture.turns.map(({ label, input, expectedResponse, completed }, index) => {
    const replyEvaluation = { id: 'reply-behavior', version: 1, reference: index };
    return {
      label, input, expectedResponse, completed,
      ...(label === 'booking confirmation' ? {
        expectedState: expectedBookingState,
        evaluations: [replyEvaluation, { id: searchResults.id, version: searchResults.version }],
      } : { evaluations: [replyEvaluation] }),
    };
  }),
};

const judgeInstructions = [
  'You are a strict but fair evaluator for an AI hotel booking flow test.',
  'Compare the actual assistant response to the expected semantic behavior.',
  'Ignore wording differences, formatting differences, markdown table layout differences, and harmless extra politeness.',
  'This assistant books Hilton hotels only in the Portland, Oregon metropolitan area.',
  'The test conversation date is July 15, 2027. This scenario explicitly selects a stay from August 1 through August 8, 2027. It is required and correct for all subsequent search and comparison dates and prices to use 2027; do not mark 2027 comparison dates as incorrect.',
  'Accept responses that ask for the correct next hotel-search field even if they omit acknowledgement of the prior answer.',
  'Accept hotel lists when they include hotel names and prices, even if the exact order or formatting differs.',
  'Accept comparison responses when they include the requested hotels and feature in a table or other structured form.',
  'In comparison tables, column headers such as Hotel 1, Hotel 2, and Hotel 3 are generic comparison labels; judge the actual hotelName row rather than treating those headers as the original numbered hotel list selection.',
  'For the amenities reuse turn, fail if the assistant asks the user to choose hotels again instead of reusing the prior comparison hotels.',
  'Fail if the response asks for the wrong information, skips a required search or comparison behavior, contradicts the expected behavior, or is too vague to be useful.',
  'Return only JSON with: pass boolean, score number from 0 to 1, reason string, missing string array, contradictions string array.',
].join(' ');

const testTimeoutMs = Number(process.env.HOTEL_FLOW_TEST_TIMEOUT_MS ?? 900_000);
const missingLiveConfig = ['OPENAI_API_KEY', 'PICOFLOW_KEY'].filter(
  (key) => !process.env[key]?.trim(),
);

export const hotelFlowEvalTestOptions = {
  timeout: testTimeoutMs,
  skip: missingLiveConfig.length ? 'Missing live HotelFlow config: ' + missingLiveConfig.join(', ') : false,
};

export async function runHotelFlowEval(
  engine: FlowEngine,
  context: TestContext,
  flowName = fixture.flowName,
) {
  const artifactName = flowName === fixture.flowName ? scenario.id : flowName;
  const failureArtifactPath = join('test', '.tmp', artifactName + '-semantic-failure.json');
  const transcript: TranscriptTurn[] = [];
  const log = (message: string) => {
    if (process.env.HOTEL_FLOW_TEST_LOG !== '0') console.log('[' + flowName + ' Eval] ' + message);
  };
  const judge = new ChatOpenAI({
    model: judgeModel, temperature: 0, maxRetries: 0, maxTokens: 512,
  }).withStructuredOutput(judgeVerdict, {
    name: 'hotel_flow_reply_verdict', method: 'jsonSchema', strict: true,
  });
  const report = await runEval({
    engine,
    scenario: { ...scenario, flowName },
    signal: context.signal,
    includeEvidence: true,
    evaluatorTimeoutMs: 60_000,
    evaluators: [searchResults],
    judge: {
      model: judgeModel,
      async judge({ expectedBehavior, reply, reference }, { signal }) {
        const index = z.number().int().min(0).max(fixture.turns.length - 1).parse(reference);
        const turn = fixture.turns[index]!;
        const entry: TranscriptTurn = { ...turn, actualResponse: reply };
        transcript.push(entry);
        log('turn ' + (index + 1) + '/' + fixture.turns.length + ' ' + turn.label);
        log('input: ' + turn.input);
        log('response: ' + reply);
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
        log('judge: ' + status + ' score=' + verdict.score + ' reason=' + verdict.reason);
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
  log('final session state ok');
  return report;
}
