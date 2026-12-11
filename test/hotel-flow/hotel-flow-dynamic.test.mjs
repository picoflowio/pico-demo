import 'dotenv/config';

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  ConfigManager,
  DEFAULT_SCRIPT_RUNTIME_LIMITS,
  FlowEngine,
  FlowFactory,
  MemoryRuntimeEventSink,
  ModelProvider,
  QuickJsScriptRuntime,
  readDynamicFlowDefinitionIdentity,
} from '@picoflow/core';
import { closeHotelPricingMcpClient } from '../../src/tools/hotel-pricing-mcp-client.ts';
import { createHotelCapabilities } from './hotel-flow.capabilities.mjs';
import { hotelFlowEvalTestOptions, runHotelFlowEval } from './hotel-flow.eval.ts';

const fixtureUrl = new URL('./hotel-flow.dynamic.json', import.meta.url);

test('hotel-flow-dynamic passes the shared HotelFlow evaluation', hotelFlowEvalTestOptions, async (t) => {
  const definition = JSON.parse(await readFile(fixtureUrl, 'utf8'));
  const configManager = new ConfigManager({
    values: process.env.USE_ENV === '1' ? {} : {
      SESSION_STORE: 'SQLITE',
      SQLITE_PATH: 'test/.tmp/hotel-flow-dynamic-session.sqlite',
    },
  });
  const apiKey = configManager.get('OPENAI_API_KEY');
  const factory = new FlowFactory();
  const compiled = factory.compile(definition);
  const events = new MemoryRuntimeEventSink();
  const runtime = new QuickJsScriptRuntime(
    compiled.scripts, events, { ...DEFAULT_SCRIPT_RUNTIME_LIMITS, maxWallTimeMs: 15_000 },
    createHotelCapabilities(),
  );
  t.after(() => runtime.dispose());
  t.after(closeHotelPricingMcpClient);
  const DynamicHotelFlow = factory.createConstructor(compiled, { scripts: runtime });
  const engine = await FlowEngine.create({
    configManager,
    flows: [DynamicHotelFlow],
    providers: ModelProvider.createBuiltinAdapters({ openai: { apiKey } }),
  });
  t.after(() => engine.close());

  const report = await runHotelFlowEval(engine, t, DynamicHotelFlow.id);
  assert.ok(report.sessionId);
  const session = await engine.getFlowSession().fetchAll(report.sessionId);
  assert.ok(session);
  assert.equal(session.flow.name, 'hotel-flow-dynamic');
  assert.deepEqual(readDynamicFlowDefinitionIdentity(session.flow.extensions), DynamicHotelFlow.definitionIdentity);
  for (const scriptId of ['capture_choices', 'generate_comparison', 'resume_booking', 'chosen_hotel']) {
    assert.ok(events.events.some((event) =>
      event.type === 'script_finished' && event.scriptId === scriptId,
    ), `Expected QuickJS execution of ${scriptId}`);
  }
});
