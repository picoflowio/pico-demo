import { Flow, LogicStep, go, type LogicResponseType } from "@picoflow/core";
import { OrderBook } from "./backend/order-book.js";
import { PolicyEngine } from "./backend/policy-engine.js";
import type { RefundRecord, ReturnRequest } from "./support-types.js";
import { ApprovalStep } from "./approval-step.js";
import {
  ExternalRefundReviewStep,
  externalRefundReviewUrl,
} from "./external-refund-review-step.js";
import { ReturnsStep } from "./returns-step.js";
import { TriageStep } from "./triage-step.js";

/** Applies policy and refund arithmetic without an LLM turn. */
export class AdjudicateStep extends LogicStep {
  /**
   * Creates a deterministic adjudication worker attached to the current flow.
   *
   * @param flow - The parent SupportFlow instance.
   */
  constructor(flow: Flow) {
    super(flow);
  }

  /**
   * Evaluates business return policies deterministically against the order book,
   * routing denials back to ReturnsStep, approvals to TriageStep, and flagged requests to ApprovalStep.
   *
   * @returns Navigation response to ReturnsStep, ApprovalStep, or TriageStep.
   */
  override async runLogic(): Promise<LogicResponseType> {
    const request = this.getState<ReturnRequest>("request");
    if (!request) throw new Error("AdjudicateStep requires a return request.");
    const order = OrderBook.find(request.orderId);
    if (!order)
      throw new Error(`AdjudicateStep cannot load order '${request.orderId}'.`);
    const returned =
      this.flow.getStepState<string[]>(ReturnsStep, "returnedLineIds") ?? [];
    const adjudication = PolicyEngine.adjudicate(
      order,
      request.lineIds,
      request.reason,
      returned,
    );
    this.saveState({ decision: adjudication.decision, adjudication });
    if (adjudication.decision === "deny")
      return go(ReturnsStep).withState({ lastDenial: adjudication.reasons });
    if (!adjudication.quote)
      throw new Error("Eligible adjudication requires a refund quote.");
    if (adjudication.decision === "review") {
      const config = this.flow.getFlowEngine().getConfigManager();
      const reviewStep = externalRefundReviewUrl(config)
        ? ExternalRefundReviewStep
        : ApprovalStep;
      return go(reviewStep).withState({
        pending: {
          request,
          quote: adjudication.quote,
          reasons: adjudication.reasons,
        },
      });
    }
    const refund: RefundRecord = {
      rma: generateRma(),
      orderId: order.orderId,
      lineIds: request.lineIds,
      netRefund: adjudication.quote.netRefund,
      refundTarget: adjudication.quote.refundTarget,
      authority: "agent",
    };
    const refunds =
      this.flow.getStepState<RefundRecord[]>(TriageStep, "refunds") ?? [];
    this.flow.saveStepState(ReturnsStep, {
      returnedLineIds: [...returned, ...request.lineIds],
    });
    return go(TriageStep).withState({ refunds: [...refunds, refund] });
  }
}

/**
 * Generates a unique 6-digit RMA (Return Merchandise Authorization) identifier.
 *
 * @returns Formatted RMA string (e.g. 'RMA-123456').
 */
function generateRma(): string {
  return `RMA-${Math.floor(100000 + Math.random() * 900000)}`;
}
