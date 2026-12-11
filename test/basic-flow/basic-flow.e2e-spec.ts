/*
- Copyright (c) 2026 picoflow.io
- This software is proprietary and confidential. Unauthorized copying, distribution
- or modification of this file, via any medium, is strictly prohibited.
 */
import 'dotenv/config';

import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import { FlowEngine } from '@picoflow/core';
import { AppModule } from '../../src/app.module.js';
import { basicFlowEvalTestOptions, runBasicFlowEval } from './basic-flow.eval.js';

test('BasicFlow passes eight live turns and eight LLM reply evaluations', basicFlowEvalTestOptions, async (context) => {
  if (process.env.USE_ENV !== '1') {
    process.env.SESSION_STORE = 'SQLITE';
    process.env.SQLITE_PATH = 'test/.tmp/basic-flow-eval-session.sqlite';
  }
  const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
  try {
    await app.init();
    await runBasicFlowEval(app.get(FlowEngine), context);
  } finally {
    await app.close();
  }
});
