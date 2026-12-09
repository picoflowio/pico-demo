/*
- Copyright (c) 2026 picoflow.io
- This software is proprietary and confidential. Unauthorized copying, distribution
- or modification of this file, via any medium, is strictly prohibited.
 */
import "dotenv/config";

import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Test as NestTest } from "@nestjs/testing";
import {
  FastifyAdapter,
  NestFastifyApplication,
} from "@nestjs/platform-fastify";
import { defineEvalEvaluator, FlowEngine, HttpContentType, runEval } from "@picoflow/core";
import { z } from "zod";
import { AppModule } from "../../src/app.module.js";
import { InvoiceFlow } from "../../src/myflow/invoice-flow/invoice-flow.js";

const invoiceDocument = z.looseObject({
  vendor_name: z.string(),
  bill_number: z.string(),
  currency: z.string(),
  total: z.number(),
  balance_due: z.number(),
  invoice_items: z.array(z.unknown()),
});

const sqlitePath = join(
  process.cwd(),
  "test",
  ".tmp",
  "invoice-flow-session.sqlite",
);
const expectedInvoice = invoiceDocument.parse(JSON.parse(
  readFileSync(
    new URL(
      "../../src/myflow/invoice-flow/prompt/invoice-example.json",
      import.meta.url,
    ),
    "utf8",
  ),
));
const invoiceRequest = "Extract the configured invoice into JSON.";
const invoiceConfig = { fileName: process.env.INVOICE_FLOW_TEST_FILE ?? "data/ACME.png" };
const missingLiveConfig = ["GEMINI_API_KEY", "PICOFLOW_KEY"].filter(
  (key) => !process.env[key]?.trim(),
);

const useEnvDocumentDb = process.env.USE_ENV === "1";
if (!useEnvDocumentDb) {
  process.env.SESSION_STORE =
    process.env.INVOICE_FLOW_TEST_SESSION_STORE ?? "SQLITE";
  process.env.SQLITE_PATH =
    process.env.INVOICE_FLOW_TEST_SQLITE_PATH ?? sqlitePath;
  process.env.OPENAI_API_KEY ??= "unused-in-invoice-flow-test";
  process.env.ANTHROPIC_API_KEY ??= "unused-in-invoice-flow-test";
  process.env.GEMINI_API_KEY ??= "unused-in-invoice-flow-test";
  process.env.PICOFLOW_KEY ??= "unused-in-invoice-flow-test";
  process.env.MONGODB_NAME ??= "unused-in-invoice-flow-test";
  process.env.MONGODB_COLLECTION ??= "unused-in-invoice-flow-test";
  process.env.MONGODB_URL ??= "mongodb://unused-in-invoice-flow-test";
}

if ((process.env.SESSION_STORE ?? "SQLITE").toUpperCase() === "SQLITE") {
  process.env.SQLITE_PATH ??= sqlitePath;
  mkdirSync(dirname(process.env.SQLITE_PATH), { recursive: true });
}

const testTimeoutMs = Number(
  process.env.INVOICE_FLOW_TEST_TIMEOUT_MS ?? 300_000,
);
const shouldRunLiveTest = missingLiveConfig.length === 0;
const skipReason = `Missing live InvoiceFlow config: ${missingLiveConfig.join(", ")}`;

const extractionState = { step: "ExtractInvoiceStep", path: ["json"] };
const invoiceExtraction = defineEvalEvaluator({
  id: "invoice-extraction",
  version: 1,
  capture: { state: [extractionState] },
  inputSchema: z.object({ reply: z.string(), savedInvoice: z.json().optional() }),
  prepare({ reply, evidence }) {
    const saved = evidence.turn?.state[0]?.value;
    return { reply, savedInvoice: saved?.status === "present" ? saved.value : undefined };
  },
  evaluate({ reply, savedInvoice }) {
    let document: unknown;
    try {
      document = JSON.parse(reply);
    } catch {
      return { status: "fail", reason: "The invoice reply is not valid JSON." };
    }
    const parsed = invoiceDocument.safeParse(document);
    if (!parsed.success) {
      return { status: "fail", reason: "The reply is missing one or more required invoice fields." };
    }
    const invoice = parsed.data;
    const fields = ["vendor_name", "bill_number", "currency", "total", "balance_due"] as const;
    const mismatches = fields.filter((field) => invoice[field] !== expectedInvoice[field]);
    if (mismatches.length) {
      return { status: "fail", reason: `Invoice fields differ from the fixture: ${mismatches.join(", ")}.` };
    }
    if (invoice.invoice_items.length !== expectedInvoice.invoice_items.length) {
      return { status: "fail", reason: `Expected ${expectedInvoice.invoice_items.length} invoice items, got ${invoice.invoice_items.length}.` };
    }
    if (!isDeepStrictEqual(document, savedInvoice)) {
      return { status: "fail", reason: "The JSON reply differs from the committed extraction state." };
    }
    return { status: "pass", reason: "The JSON reply matches the invoice contract and committed extraction state." };
  },
});

test("InvoiceFlow usage and fixture remain in the demo project", () => {
  assert.equal(InvoiceFlow.name, "InvoiceFlow");
  assert.equal(expectedInvoice.vendor_name, "ACME Inc");
  assert.equal(expectedInvoice.bill_number, "INV-2025-019");
  assert.ok(Array.isArray(expectedInvoice.invoice_items));
  assert.equal(expectedInvoice.invoice_items.length, 3);

  readFileSync(
    new URL("../../src/myflow/invoice-flow/data/ACME.png", import.meta.url),
  );
});

test("the demo registers InvoiceFlow and forwards raw JSON and its session header", async (context) => {
  const app = await createApp();
  try {
    const server = app.getHttpAdapter().getInstance();
    const health = await server.inject({
      method: "GET",
      url: "/healthcheck",
    });
    assert.equal(health.statusCode, 200, health.payload);
    const engine = app.get(FlowEngine);
    assert.ok(engine.getFlowNames().includes("InvoiceFlow"));

    const session = "invoice-http-fixture";
    context.mock.method(engine, "run", async () => ({
      success: true, completed: true, session,
      message: JSON.stringify(expectedInvoice), contentType: HttpContentType.Json,
    }));
    const response = await server.inject({
      method: "POST",
      url: "/ai/run",
      headers: { "content-type": "application/json" },
      payload: { message: invoiceRequest, flowName: "InvoiceFlow", config: invoiceConfig },
    });
    assert.equal(response.statusCode, 200, response.payload);
    assert.equal(response.headers["content-type"]?.split(";")[0], HttpContentType.Json);
    assert.deepEqual(response.json(), expectedInvoice);
    assert.equal(response.headers.chat_session_id, session);
  } finally {
    await app.close();
  }
});

test(
  "InvoiceFlow extracts and saves the ACME invoice through runEval",
  { timeout: testTimeoutMs, skip: shouldRunLiveTest ? false : skipReason },
  async (context) => {
    const app = await NestTest.createTestingModule({ imports: [AppModule] }).compile();
    try {
      await app.init();
      const engine = app.get(FlowEngine);
      console.log(`[InvoiceFlow live] input: ${invoiceRequest} (${invoiceConfig.fileName})`);
      const report = await runEval({
        engine,
        firstTurnConfig: invoiceConfig,
        signal: context.signal,
        includeEvidence: true,
        evaluators: [invoiceExtraction],
        scenario: {
          schemaVersion: 1,
          id: "invoice-flow",
          flowName: "InvoiceFlow",
          turns: [{
            label: "extract ACME invoice",
            input: invoiceRequest,
            completed: true,
            expectedContentType: HttpContentType.Json,
            evaluations: [{ id: invoiceExtraction.id, version: invoiceExtraction.version }],
          }],
        },
      });
      const turn = report.turns[0];
      assert.equal(report.status, "pass", JSON.stringify(turn?.checks, null, 2));
      assert.ok(report.sessionId, "Expected the committed InvoiceFlow session ID");

      const sessionDoc = await engine.getFlowSession().fetchAll(report.sessionId);
      assert.ok(sessionDoc, "Expected the saved InvoiceFlow session");
      assert.equal(sessionDoc.runStatus, "completed");
      assert.equal(sessionDoc.flow?.name, "InvoiceFlow");
      const extractionStep = sessionDoc.flow.steps.find(
        (step) => step.name === extractionState.step,
      );
      assert.ok(extractionStep?.state && "json" in extractionStep.state, "Expected the saved extraction JSON");
      assert.deepEqual(turn?.evidence?.turn?.state[0]?.value, {
        status: "present", value: extractionStep.state.json,
      });
      console.log(`[InvoiceFlow live] validated and saved ${expectedInvoice.invoice_items.length} invoice items`);
    } finally {
      await app.close();
    }
  },
);

async function createApp(): Promise<NestFastifyApplication> {
  const moduleRef = await NestTest.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter(),
  );
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}
