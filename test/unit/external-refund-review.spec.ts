import assert from "node:assert/strict";
import { test } from "node:test";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test } from "@nestjs/testing";
import { ConfigManager, FlowCreator, FlowEngine, MemorySessionStore, type ApprovalTicket } from "@picoflow/core";
import { AiController } from "../../src/controllers/ai-controller.js";
import { AdjudicateStep } from "../../src/myflow/support-flow/adjudicate-step.js";
import { SupportFlow } from "../../src/myflow/support-flow/support-flow.js";
import { TriageStep } from "../../src/myflow/support-flow/triage-step.js";

test("SupportFlow sends a refund ticket and applies a supervisor callback once without credentials", async t => {
  const url = "http://review.test/requests";
  const queued: ApprovalTicket[] = [];
  let now = Date.now();
  t.mock.method(globalThis, "fetch", async (address: string, init: RequestInit) => {
    assert.equal(address, url);
    assert.equal(new Headers(init.headers).has("Authorization"), false);
    queued.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 202 });
  });

  const engine = await FlowEngine.create({
    approvalOptions: { clock: () => now },
    configManager: new ConfigManager({
      ignoreEnvFile: true,
      environment: {},
      values: { PICO_DEMO_APPROVAL_REVIEW_URL: '  ' + url + '  ' },
    }),
    sessionStore: new MemorySessionStore(),
    flows: [SupportFlow],
    providers: [{
      provider: "openai",
      resolve(selection) {
        return {
          provider: selection.provider,
          name: selection.name,
          createInstance() { throw new Error("The refund review is deterministic."); },
          useTools(model) { return model; },
        };
      },
    }],
  });
  t.after(() => engine.close());

  async function startRefund() {
    const seeded = await FlowCreator.create(SupportFlow.id, undefined, engine);
    await seeded.goto(AdjudicateStep);
    seeded.saveStepState(AdjudicateStep, {
      request: { orderId: "NW-100412", lineIds: ["L1"], reason: "too_large" },
    });
    await seeded.saveSession();
    return await engine.run({ flowName: SupportFlow.id, sessionId: seeded.getSessionId(), userMessage: "Please return it." });
  }
  const waiting = await startRefund();
  const sessionId = waiting.session;
  assert.equal(waiting.status, "approval_pending", waiting.message);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.request.netRefund, 289);
  assert.deepEqual(await engine.run({ flowName: SupportFlow.id, sessionId, userMessage: "Any update?" }), waiting);

  const module = await Test.createTestingModule({
    controllers: [AiController],
    providers: [{ provide: FlowEngine, useValue: engine }],
  }).compile();
  const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  t.after(() => app.close());
  await app.init();
  const body = {
    flowName: SupportFlow.id, sessionId,
    approval: { approvalId: queued[0]!.approvalId, decision: { outcome: "approved" } },
  };
  const oldRoute = await app.inject({ method: "POST", url: "/ai/approvals/decision", payload: body });
  assert.equal(oldRoute.statusCode, 404, oldRoute.body);

  const decide = () => app.inject({ method: "POST", url: "/ai/approval", payload: body });
  const response = await decide();
  assert.equal(response.statusCode, 200, response.body);
  const approved = response.json();
  assert.equal(approved.success, true, approved.message);
  assert.match(approved.message, /approved your \$289\.00 refund/);
  assert.deepEqual((await decide()).json(), approved);
  const stored = await engine.getFlowSession().fetchAll(sessionId);
  const triage = stored?.flow.steps.find(step => step.name === TriageStep.id);
  const refunds = (triage?.state as { refunds?: { approvalId: string; netRefund: number }[] })?.refunds;
  assert.equal(refunds?.length, 1);
  assert.equal(refunds?.[0]?.approvalId, queued[0]!.approvalId);
  assert.equal(refunds?.[0]?.netRefund, 289);

  const overdue = await startRefund();
  assert.equal(overdue.status, "approval_pending", overdue.message);
  now = Date.parse(queued[1]!.expiresAt);
  const expired = await app.inject({
    method: "POST", url: "/ai/run", headers: { chat_session_id: overdue.session },
    payload: { flowName: SupportFlow.id, message: "Any update?" },
  });
  assert.equal(expired.statusCode, 200, expired.body);
  assert.equal(expired.json().status, "expired");
  assert.equal(expired.json().completed, true);
  const late = await app.inject({
    method: "POST", url: "/ai/approval",
    payload: { ...body, sessionId: overdue.session, approval: { ...body.approval, approvalId: queued[1]!.approvalId } },
  });
  assert.equal(late.statusCode, 409, late.body);
  assert.equal(late.json().errorCode, "APPROVAL_EXPIRED");
});
