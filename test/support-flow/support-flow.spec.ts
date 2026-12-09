import "dotenv/config";

import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { defineEvalEvaluator, FlowEngine, ModelProvider, runEval } from "@picoflow/core";
import { z } from "zod";
import { OrderBook } from "../../src/myflow/support-flow/backend/order-book.js";
import { PolicyEngine } from "../../src/myflow/support-flow/backend/policy-engine.js";
import { GenReceipt } from "../../src/myflow/support-flow/gen-receipt.js";
import { SupportFlow } from "../../src/myflow/support-flow/support-flow.js";

process.env.SUPPORT_FLOW_CURRENT_DATE ??= "2027-07-15T00:00:00.000Z";

const sqlitePath = join(
  process.cwd(),
  "test",
  ".tmp",
  "support-flow-session.sqlite",
);
const useEnvSessionStore = process.env.USE_ENV === "1";
if (!useEnvSessionStore) {
  process.env.SESSION_STORE =
    process.env.SUPPORT_FLOW_TEST_SESSION_STORE ?? "SQLITE";
  process.env.SQLITE_PATH =
    process.env.SUPPORT_FLOW_TEST_SQLITE_PATH ?? sqlitePath;
  process.env.OPENAI_API_KEY ??= "unused-in-support-flow-test";
  process.env.MONGODB_NAME ??= "unused-in-support-flow-test";
  process.env.MONGODB_COLLECTION ??= "unused-in-support-flow-test";
  process.env.MONGODB_URL ??= "mongodb://unused-in-support-flow-test";
}
if ((process.env.SESSION_STORE ?? "SQLITE").toUpperCase() === "SQLITE") {
  process.env.SQLITE_PATH ??= sqlitePath;
  mkdirSync(dirname(process.env.SQLITE_PATH), { recursive: true });
}

describe("SupportFlow deterministic services", () => {
  it("loads the complete PicoFlow definition", () => {
    assert.ok(new SupportFlow() instanceof SupportFlow);
  });
  it("requires confirmation for a refund over the agent authority limit", () => {
    const order = OrderBook.find("NW-100412")!;
    const result = PolicyEngine.adjudicate(order, ["L1"], "too_large");
    assert.equal(result.decision, "review");
    assert.equal(result.quote?.netRefund, 289);
    assert.match(GenReceipt.quoteTable(result.quote!), /\$289\.00/);
  });
  it("auto-approves an eligible refund within authority", () => {
    const order = OrderBook.find("NW-100412")!;
    const result = PolicyEngine.adjudicate(order, ["L2"], "no_longer_needed");
    assert.equal(result.decision, "auto");
    assert.equal(result.quote?.netRefund, 136);
  });
  it("denies an out-of-window return and derives duplicate charge totals from the ledger", () => {
    const expired = PolicyEngine.adjudicate(OrderBook.find("NW-100236")!, ["L1"], "no_longer_needed");
    assert.equal(expired.decision, "deny");
    assert.match(expired.reasons[0]!, /60-day apparel return window/);
    const duplicateOrder = OrderBook.find("NW-100517")!;
    assert.deepEqual(OrderBook.duplicateCharges(duplicateOrder).map((charge) => charge.chargeId), ["CH-88422", "CH-88423"]);
    assert.equal(duplicateOrder.charges.reduce((total, charge) => total + charge.amount, 0), 858);
  });
});

const missingLiveConfig = ["OPENAI_API_KEY", "PICOFLOW_KEY"].filter(
  (key) => !process.env[key]?.trim(),
);
const runLive = missingLiveConfig.length === 0;
const liveSkipReason = `Missing live SupportFlow config: ${missingLiveConfig.join(", ")}`;
const testTimeoutMs = Number(
  process.env.SUPPORT_FLOW_TEST_TIMEOUT_MS ?? 900_000,
);

const fixture = z.object({
  flowName: z.literal("SupportFlow"),
  turns: z.array(z.object({
    label: z.string().min(1),
    input: z.string(),
    expectedResponse: z.string().min(1),
    completed: z.boolean(),
  })).length(9),
}).parse(JSON.parse(readFileSync(new URL("./support-flow.scenario.json", import.meta.url), "utf8")));

const nonEmptyReply = defineEvalEvaluator({
  id: "non-empty-reply",
  version: 1,
  inputSchema: z.object({ reply: z.string(), index: z.number().int().min(0).max(fixture.turns.length - 1) }),
  prepare: ({ reply, reference }) => ({ reply, index: reference }),
  evaluate({ reply, index }) {
    const turn = fixture.turns[index]!;
    console.log(`[SupportFlow E2E] turn ${index + 1}/${fixture.turns.length}: ${turn.label}`);
    console.log(`[SupportFlow E2E] input: ${turn.input}`);
    console.log(`[SupportFlow E2E] response: ${reply}`);
    return reply.trim()
      ? { status: "pass", reason: "The turn returned a reply." }
      : { status: "fail", reason: "Expected a non-empty reply." };
  },
});

const scenario = {
  schemaVersion: 1,
  id: "support-flow",
  flowName: fixture.flowName,
  turns: fixture.turns.map((turn, index) => ({
    ...turn,
    evaluations: [{ id: nonEmptyReply.id, version: nonEmptyReply.version, reference: index }],
  })),
};

it(
  "runs the full SupportFlow turn-by-turn scenario",
  {
    timeout: testTimeoutMs,
    skip: runLive ? false : liveSkipReason,
  },
  async (context) => {
    const engine = await FlowEngine.create({
      flows: [SupportFlow],
      providers: ModelProvider.createBuiltinAdapters({
        openai: { apiKey: process.env.OPENAI_API_KEY },
      }),
    });
    try {
      const report = await runEval({
        engine, scenario, signal: context.signal, includeEvidence: true, evaluators: [nonEmptyReply],
      });
      assert.equal(report.status, "pass", JSON.stringify(
        report.turns.filter(({ status }) => status === "fail" || status === "error")
          .map(({ label, checks }) => ({ label, checks: checks.filter(({ status }) => status !== "pass") })),
        null, 2,
      ));
      assert.ok(report.sessionId, "Expected the committed SupportFlow session ID");

      const completed = await engine.getFlowSession().fetchAll(report.sessionId);
      assert.equal(completed?.runStatus, "completed");
      assert.equal(completed?.flow.currentStep, "TerminateSessionStep");
      const triage = completed?.flow.steps.find((step) => step.name === "TriageStep");
      const returns = completed?.flow.steps.find((step) => step.name === "ReturnsStep");
      const billing = completed?.flow.steps.find((step) => step.name === "BillingStep");
      assert.equal((triage?.state as any)?.order?.orderId, "NW-100412");
      assert.equal((triage?.state as any)?.refunds?.length, 1);
      assert.equal((triage?.state as any)?.refunds?.[0]?.netRefund, 136);
      assert.match((triage?.state as any)?.refunds?.[0]?.rma ?? "", /^RMA-\d{6}$/);
      assert.deepEqual((returns?.state as any)?.returnedLineIds, ["L2"]);
      assert.equal((billing?.state as any)?.dispute?.amountInDispute, 439.95);
      const tickets = (triage?.state as any)?.tickets ?? [];
      assert.equal(tickets.length, 1);
      assert.match(tickets[0]?.ticketId ?? "", /^ESC-\d{5}$/);
      assert.equal(tickets[0]?.amountInDispute, 439.95);
    } finally {
      await engine.close();
    }
  },
);
