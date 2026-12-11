import 'dotenv/config';

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ChatOpenAI } from '@langchain/openai';
import {
  ConfigManager,
  DEFAULT_SCRIPT_RUNTIME_LIMITS,
  FlowEngine,
  FlowFactory,
  MemoryRuntimeEventSink,
  ModelProvider,
  ProgrammaticToolRegistry,
  QuickJsScriptRuntime,
  readDynamicFlowDefinitionIdentity,
} from '@picoflow/core';
import { ValidateAddress } from '../../src/myflow/basic-flow/validators/address-validator.ts';
import { basicFlowEvalTestOptions, runBasicFlowEval } from './basic-flow.eval.ts';

const fixtureUrl = new URL('./basic-flow.dynamic.json', import.meta.url);

test('basic-flow-dynamic passes the shared BasicFlow evaluation', basicFlowEvalTestOptions, async (context) => {
  const source = JSON.parse(await readFile(fixtureUrl, 'utf8'));
  const configManager = new ConfigManager({
    values: process.env.USE_ENV === '1' ? {} : {
      SESSION_STORE: 'SQLITE',
      SQLITE_PATH: 'test/.tmp/basic-flow-dynamic-session.sqlite',
    },
  });
  const apiKey = configManager.get('OPENAI_API_KEY');
  const model = new ChatOpenAI({
    apiKey,
    model: source.flow.defaultModel.name,
    temperature: source.flow.defaultModel.params.temperature,
    maxRetries: 0,
  });
  const capabilities = new ProgrammaticToolRegistry([
    {
      name: 'validate_address',
      async invoke(address) {
        return ValidateAddress(address);
      },
    },
    {
      name: 'profile_follow_ups',
      async invoke(_input, { signal }) {
        // Resolve the follow-ups within the same turn so runEval captures the committed result.
        const [confirmation, secondReply] = await Promise.all(['ConcurStep3', 'ConcurStep2'].map(async (step) => {
          const reply = await model.invoke([
            ['system', `Reply with one short sentence confirming the ${step} follow-up task is complete.`],
            ['human', `Run the ${step} follow-up task.`],
          ], { signal });
          return reply.text;
        }));
        return { completion: { completed: true }, confirmation, secondReply };
      },
    },
  ]);
  const factory = new FlowFactory();
  const compiled = factory.compile(source);
  const events = new MemoryRuntimeEventSink();
  const runtime = new QuickJsScriptRuntime(
    compiled.scripts, events, { ...DEFAULT_SCRIPT_RUNTIME_LIMITS, maxWallTimeMs: 30_000 },
    capabilities,
  );
  context.after(() => runtime.dispose());
  const DynamicBasicFlow = factory.createConstructor(compiled, { scripts: runtime });
  const engine = await FlowEngine.create({
    configManager,
    flows: [DynamicBasicFlow],
    providers: ModelProvider.createBuiltinAdapters({ openai: { apiKey } }),
  });
  context.after(() => engine.close());

  const report = await runBasicFlowEval(engine, context, DynamicBasicFlow.id);
  assert.ok(report.sessionId);
  const session = await engine.getFlowSession().fetchAll(report.sessionId);
  assert.ok(session);
  assert.equal(session.flow.name, 'basic-flow-dynamic');
  assert.deepEqual(readDynamicFlowDefinitionIdentity(session.flow.extensions), DynamicBasicFlow.definitionIdentity);
  assert.ok(
    events.events.some((event) => event.type === 'script_finished' && event.scriptId.startsWith('weather-')),
    'Expected QuickJS weather script execution',
  );
});
