import {
  LogicStep,
  directTo,
  type ApprovalDispatchResult,
  type ApprovalResolution,
  type ApprovalResolutionResponse,
  type ApprovalTicket,
  type ConfigReader,
  type LogicResponseType,
} from "@picoflow/core";
import { z } from "zod";
import { ReturnsStep } from "./returns-step.js";
import type { PendingRefund, RefundRecord } from "./support-types.js";
import { TriageStep } from "./triage-step.js";

const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1_000;
const RefundRequest = z.object({
  orderId: z.string().min(1),
  lineIds: z.array(z.string()).min(1),
  netRefund: z.number().positive(),
  refundTarget: z.string().min(1),
  reasons: z.array(z.string()),
});

export function externalRefundReviewUrl(config: ConfigReader): string | undefined {
  return config.get("PICO_DEMO_APPROVAL_REVIEW_URL")?.trim() || undefined;
}

/** Opt-in supervisor approval for the demo's immutable refund quote. */
export class ExternalRefundReviewStep extends LogicStep {
  override async runLogic(): Promise<LogicResponseType> {
    const pending = this.getState<PendingRefund>("pending");
    if (!pending)
      throw new Error("External refund review requires a refund quote.");
    return this.requestApproval({
      request: RefundRequest.parse({
        orderId: pending.request.orderId,
        lineIds: pending.request.lineIds,
        netRefund: pending.quote.netRefund,
        refundTarget: pending.quote.refundTarget,
        reasons: pending.reasons,
      }),
      expiresAt: new Date(Date.now() + THREE_DAYS_MS).toISOString(),
      waitingMessage: "Your refund is still waiting for supervisor review.",
    });
  }

  protected override approvalSchemas() {
    return { request: RefundRequest };
  }

  protected override async onApprovalRequested(
    ticket: ApprovalTicket,
    signal: AbortSignal,
  ): Promise<ApprovalDispatchResult> {
    const url = externalRefundReviewUrl(this.flow.getFlowEngine().getConfigManager());
    if (!url) throw new Error("The external review worker is not configured.");
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ticket),
      signal,
    });
    await response.body?.cancel();
    if (!response.ok)
      throw new Error(`The review worker returned HTTP ${response.status}.`);
    return { status: "pending" };
  }

  protected override async onApprovalResolved(
    result: ApprovalResolution,
  ): Promise<ApprovalResolutionResponse> {
    this.removeState("pending");
    if (result.outcome !== "approved") {
      let message: string;
      if (result.outcome === "expired") {
        message =
          "Supervisor review expired. You can start a new return request.";
      } else if (result.outcome === "cancelled") {
        message = "The refund request was cancelled.";
      } else {
        message = "The supervisor declined the refund request.";
      }
      return directTo(ReturnsStep, message).withState({ lastDenial: [] });
    }

    const { reasons: _reasons, ...quote } = RefundRequest.parse(result.request);
    const rma = `RMA-${100_000 + (Number.parseInt(result.approvalId.slice(0, 8), 16) % 900_000)}`;
    const refund: RefundRecord = {
      ...quote,
      rma,
      authority: "external_approved",
      approvalId: result.approvalId,
    };
    const refunds =
      this.flow.getStepState<RefundRecord[]>(TriageStep, "refunds") ?? [];
    const returned =
      this.flow.getStepState<string[]>(ReturnsStep, "returnedLineIds") ?? [];
    this.flow.saveStepState(ReturnsStep, {
      returnedLineIds: [...new Set([...returned, ...quote.lineIds])],
    });
    return directTo(
      TriageStep,
      `The supervisor approved your $${quote.netRefund.toFixed(2)} refund to ${quote.refundTarget}. Return reference ${rma}.`,
    ).withState({ refunds: [...refunds, refund] });
  }
}
