/*
- Copyright (c) 2026 picoflow.io
- This software is proprietary and confidential. Unauthorized copying, distribution
- or modification of this file, via any medium, is strictly prohibited.
 */
import 'dotenv/config';

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import { FlowEngine } from '@picoflow/core';
import { AppModule } from '../../src/app.module.js';
import { hotelFlowEvalTestOptions, runHotelFlowEval } from './hotel-flow.eval.js';

const sqlitePath = join(process.cwd(), 'test', '.tmp', 'hotel-flow-session.sqlite');

const useEnvDocumentDb = process.env.USE_ENV === '1';
if (!useEnvDocumentDb) {
  process.env.DOCUMENT_DB = process.env.HOTEL_FLOW_TEST_DOCUMENT_DB ?? 'SQLITE';
  process.env.SESSION_STORE =
    process.env.HOTEL_FLOW_TEST_SESSION_STORE ?? 'SQLITE';
  process.env.SQLITE_PATH =
    process.env.HOTEL_FLOW_TEST_SQLITE_PATH ?? sqlitePath;
  process.env.GEMINI_API_KEY =
    process.env.GEMINI_API_KEY ?? 'unused-in-hotel-flow-test';
  process.env.ANTHROPIC_API_KEY =
    process.env.ANTHROPIC_API_KEY ?? 'unused-in-hotel-flow-test';
  process.env.MONGODB_NAME =
    process.env.MONGODB_NAME ?? 'unused-in-hotel-flow-test';
  process.env.MONGODB_COLLECTION =
    process.env.MONGODB_COLLECTION ?? 'unused-in-hotel-flow-test';
  process.env.MONGODB_URL =
    process.env.MONGODB_URL ?? 'mongodb://unused-in-hotel-flow-test';
}

process.env.HOTEL_FLOW_CURRENT_DATE =
  process.env.HOTEL_FLOW_CURRENT_DATE ?? '2027-07-15T00:00:00.000Z';

if ((process.env.DOCUMENT_DB ?? 'SQLITE').toUpperCase() === 'SQLITE') {
  process.env.SQLITE_PATH ??= sqlitePath;
  mkdirSync(dirname(process.env.SQLITE_PATH), { recursive: true });
}

test(
  'HotelFlow completes the live booking scenario and passes the LLM judge',
  hotelFlowEvalTestOptions,
  async (context) => {
    const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    try {
      await app.init();
      await runHotelFlowEval(app.get(FlowEngine), context);
    } finally {
      await app.close();
    }
  },
);
