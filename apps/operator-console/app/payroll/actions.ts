"use server";

import { isAwardMonth } from "@/lib/recognition/month";
import { revalidatePath } from "next/cache";
import { operatorEmail } from "@/lib/auth/identity";
import { currentStore } from "@/lib/config/current-store";
import { FEATURES } from "@/lib/config/features";
import { randomUUID } from "node:crypto";
import {
  addTrainingShift,
  addRecognitionBonus,
  addEmployeePerk,
  addPremiumPayRule,
  applyTipExemptions,
  type TipExemptionDraft,
} from "@/lib/bq/writes";
import { triggerModelRecompute } from "@/lib/bhaga/recompute";
import { failAck, okAck, type ActionAck } from "@/lib/actions/types";
import { listPayPeriodsWithPaidStatus, premiumPayRuleVersions } from "@/lib/bq/queries";
import { chicagoTodayIso } from "@/lib/filters/range";
import {
  currentRules,
  datesToRecompute,
  paidPeriodProblem,
  ruleProblems,
  sameDetails,
  samePay,
  type PremiumPayRuleDetails,
} from "@/lib/payroll/premium-pay";
import {
  pollPayrollDraft,
  startPayrollDraft,
} from "@/lib/bhaga/payroll-draft";
import { actionDenied } from "@/lib/access/server";

export async function addTrainingShiftAction(
  employeeName: string,
  date: string,
  note: string,
): Promise<ActionAck> {
  const store = await currentStore();
  const denied = await actionDenied("addTrainingShiftAction");
  if (denied) return denied;
  try {
    if (!FEATURES.writeTraining) throw new Error("Training quick-add is disabled");
    const by = await operatorEmail();
    await addTrainingShift(store, employeeName, date, by, note);
    revalidatePath("/payroll");
    return okAck({ message: "Training shift added." });
  } catch (e) {
    return failAck(e);
  }
}

/** amountDollars is the drawer's user-facing input; converted to integer cents at the boundary. */
export async function addRecognitionBonusAction(
  payPeriod: string,
  employee: string,
  amountDollars: number,
  reason: string,
  award: string,
  month: string,
  tagOnly: boolean,
): Promise<ActionAck> {
  const store = await currentStore();
  const denied = await actionDenied("addRecognitionBonusAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    const amountCents = Math.round(amountDollars * 100);
    if (!["Other", "MVP", "High Five"].includes(award) || (award !== "Other" && !isAwardMonth(month))) {
      throw new Error("Choose an award and its recognition month.");
    }
    if (!employee.trim() || !Number.isSafeInteger(amountCents) || amountCents <= 0 ||
        !/^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}$/.test(payPeriod)) {
      throw new Error("Check the employee, pay period and amount.");
    }
    await addRecognitionBonus(store, payPeriod, employee, amountCents, reason, by, award, award === "Other" ? "" : month, tagOnly);
    revalidatePath("/automations/monthly-recognition");
    revalidatePath("/payroll");
    return okAck({ message: tagOnly ? "Award updated." : "Recognition bonus saved." });
  } catch (e) {
    return failAck(e);
  }
}

const PERK_IDS = new Set(["mileage", "gym", "food_handler", "other"]);

export async function addEmployeePerkAction(
  employee: string,
  perkId: string,
  amountDollars: number,
  payPeriod: string,
  cadence: "once" | "biweekly",
  note: string,
): Promise<ActionAck> {
  const store = await currentStore();
  const denied = await actionDenied("addEmployeePerkAction");
  if (denied) return denied;
  try {
    if (!FEATURES.writePerks) throw new Error("Reimbursement write path is disabled");
    if (!PERK_IDS.has(perkId)) throw new Error("Unknown reimbursement type");
    const by = await operatorEmail();
    const amountCents = Math.round(amountDollars * 100);
    const storedPeriod = cadence === "biweekly" ? "" : payPeriod;
    if (cadence === "once" && !storedPeriod.trim()) {
      throw new Error("Pay period is required for one-time reimbursements");
    }
    const desc = note.trim() || "Misc reimbursement";
    await addEmployeePerk(
      store,
      employee,
      perkId,
      amountCents,
      storedPeriod,
      cadence,
      desc,
      by,
    );
    revalidatePath("/payroll");
    return okAck({ message: "Reimbursement added." });
  } catch (e) {
    return failAck(e);
  }
}

/** Batch tip-exemption Update (Issue #167) — writes BQ then recomputes touched dates. */
export async function applyTipExemptionsAction(
  drafts: TipExemptionDraft[],
): Promise<ActionAck<{ recomputed: string[] }>> {
  const store = await currentStore();
  const denied = await actionDenied("applyTipExemptionsAction");
  if (denied) return denied;
  try {
    if (!FEATURES.writeTipExemptions) {
      throw new Error("Tip exemptions write path is disabled (FEATURES.writeTipExemptions)");
    }
    if (!drafts.length) return okAck({ data: { recomputed: [] }, message: "No changes." });
    const by = await operatorEmail();
    await applyTipExemptions(store, drafts, by);
    // One FORCE_MODEL job rematerializes tip alloc for all touched dates —
    // do not fire N concurrent jobs (races + Slack tip-pool failure spam).
    const { started, touched, blockedReason } = await triggerModelRecompute(
      drafts.map((d) => d.date),
    );
    revalidatePath("/payroll");
    const blocked = blockedReason === "already-running";
    return okAck({
      data: { recomputed: started ? touched : [] },
      queued: started ? ["model-recompute"] : undefined,
      message: started
        ? `Updated ${drafts.length} exemption(s); model recompute queued for ${touched.join(", ")}.`
        : blocked
          ? `Updated ${drafts.length} exemption(s). Model recompute NOT queued — a refresh is already running. Re-apply once it finishes.`
          : `Updated ${drafts.length} exemption(s).`,
    });
  } catch (e) {
    return failAck(e);
  }
}

/**
 * Create, edit or delete a premium pay rule (Issue #642). Every save is a new
 * version row, so the history of who changed which rate stays on record. Dates
 * already materialized are rebuilt by one model recompute.
 */
export async function savePremiumPayRuleAction(
  intent: "create" | "update" | "delete",
  details: PremiumPayRuleDetails,
  ruleId?: string,
): Promise<ActionAck<{ ruleId: string; recomputed: string[] }>> {
  const store = await currentStore();
  const denied = await actionDenied("savePremiumPayRuleAction");
  if (denied) return denied;
  try {
    if (!FEATURES.writePremiumPay) throw new Error("Premium pay rules are disabled");
    const by = await operatorEmail();
    const today = chicagoTodayIso();
    const clean: PremiumPayRuleDetails = {
      label: details.label.trim(),
      startDate: details.startDate,
      endDate: details.endDate,
      rateCents: Number(details.rateCents),
      note: details.note.trim(),
    };
    const current =
      intent === "create"
        ? null
        : currentRules(await premiumPayRuleVersions(store), today).find((r) => r.ruleId === ruleId);
    if (intent !== "create" && !current) throw new Error("That rule is not on record.");
    if (intent !== "delete") {
      const problems = ruleProblems(clean);
      if (problems.length) throw new Error(problems.join(" "));
    }
    const unchanged = intent !== "delete" && !!current && sameDetails(current, clean);
    const dates = datesToRecompute(current ? [current, clean] : [clean], today);
    if (intent === "delete" || !current || !samePay(current, clean)) {
      const open = (await listPayPeriodsWithPaidStatus(8)).filter((p) => p.unpaid && !p.submitted);
      const problem = paidPeriodProblem(dates, open.map((p) => ({ start: p.period_start, end: p.period_end })));
      if (problem) throw new Error(problem);
    }
    const id = current?.ruleId ?? randomUUID();
    if (!unchanged) {
      const written = intent === "delete" ? current! : clean;
      await addPremiumPayRule({ store, ruleId: id, ...written, by, deleted: intent === "delete" });
      revalidatePath("/payroll");
    }
    const verb = unchanged
      ? "No changes"
      : intent === "create" ? "Rule added" : intent === "delete" ? "Rule deleted" : "Rule saved";
    if (!dates.length) {
      return okAck({
        data: { ruleId: id, recomputed: [] },
        message: unchanged ? `${verb}.` : `${verb}. It applies from the nightly on its first date.`,
      });
    }
    const span = `${dates[0]}…${dates[dates.length - 1]}`;
    let recompute: Awaited<ReturnType<typeof triggerModelRecompute>> | null = null;
    try {
      recompute = await triggerModelRecompute(dates);
    } catch (e) {
      console.error(`BREADCRUMB premium_pay_recompute_failed rule=${id} dates=${span}: ${e}`);
    }
    if (intent === "delete" && !recompute?.started) {
      // A deleted rule cannot be saved again to retry, so keep it until its pay can be rebuilt.
      const { label, startDate, endDate, rateCents, note } = current!;
      await addPremiumPayRule({ store, ruleId: id, label, startDate, endDate, rateCents, note, by, deleted: false });
      revalidatePath("/payroll");
      throw new Error(
        recompute?.blockedReason === "already-running"
          ? `A refresh is running, so the rule is kept. Delete again once it finishes to recalculate ${span}.`
          : `Recalculating pay for ${span} didn't start, so the rule is kept. Try deleting again.`,
      );
    }
    if (!recompute) {
      return okAck({
        data: { ruleId: id, recomputed: [] },
        message: `${verb}, but recalculating pay for ${span} didn't start. Save again to retry.`,
      });
    }
    return okAck({
      data: { ruleId: id, recomputed: recompute.started ? dates : [] },
      queued: recompute.started ? ["model-recompute"] : undefined,
      message: recompute.started
        ? `${verb}; pay for ${span} is being recalculated.`
        : recompute.blockedReason === "already-running"
          ? `${verb}. A refresh is already running — save again once it finishes to recalculate ${span}.`
          : `${verb}.`,
    });
  } catch (e) {
    return failAck(e);
  }
}

/** Start ADP Preview for an unpaid period. Leaves draft; never Approve/Save. */
export async function runPayrollDraftAction(
  periodStart: string,
  periodEnd: string,
): Promise<ActionAck<{ executionName?: string; mode: "local" | "cloud" }>> {
  const store = await currentStore();
  const denied = await actionDenied("runPayrollDraftAction");
  if (denied) return denied;
  try {
    if (!FEATURES.adpPayrollDraft) {
      throw new Error("ADP Preview draft is disabled (FEATURES.adpPayrollDraft)");
    }
    const periods = await listPayPeriodsWithPaidStatus(6);
    const opt = periods.find(
      (p) => p.period_start === periodStart && p.period_end === periodEnd,
    );
    if (!opt) throw new Error("Unknown pay period");
    if (!opt.unpaid || opt.submitted) {
      throw new Error("ADP Preview is only for unpaid periods that are not yet submitted");
    }
    const started = await startPayrollDraft(
      store,
      periodStart,
      periodEnd,
    );
    return okAck({
      data: { executionName: started.executionName, mode: started.mode },
      queued: ["adp-payroll-draft"],
      message: started.message,
    });
  } catch (e) {
    return failAck(e);
  }
}

/** Poll local status file, Cloud Run execution, and BQ Preview totals. */
export async function pollPayrollDraftAction(opts: {
  executionName?: string | null;
  mode?: "local" | "cloud" | null;
  periodStart: string;
  periodEnd: string;
}): Promise<
  ActionAck<{
    done: boolean;
    succeeded: boolean | null;
    failed: boolean;
    message: string | null;
    previewHours?: number | null;
    previewGross?: number | null;
  }>
> {
  const denied = await actionDenied("pollPayrollDraftAction");
  if (denied) return denied;
  try {
    if (!FEATURES.adpPayrollDraft) {
      throw new Error("ADP Preview draft is disabled (FEATURES.adpPayrollDraft)");
    }
    const status = await pollPayrollDraft({
      executionName: opts.executionName,
      mode: opts.mode,
      periodStart: opts.periodStart,
      periodEnd: opts.periodEnd,
    });
    return okAck({ data: status });
  } catch (e) {
    return failAck(e);
  }
}
