"use server";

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
  ruleProblems,
  sameDetails,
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
): Promise<ActionAck> {
  const store = await currentStore();
  const denied = await actionDenied("addRecognitionBonusAction");
  if (denied) return denied;
  try {
    const by = await operatorEmail();
    const amountCents = Math.round(amountDollars * 100);
    await addRecognitionBonus(store, payPeriod, employee, amountCents, reason, by);
    revalidatePath("/payroll");
    return okAck({ message: "Recognition bonus added." });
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
      rateCents: Math.round(Number(details.rateCents)),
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
      if (current && sameDetails(current, clean)) {
        return okAck({ data: { ruleId: current.ruleId, recomputed: [] }, message: "No changes." });
      }
    }
    const id = current?.ruleId ?? randomUUID();
    const written = intent === "delete" ? current! : clean;
    await addPremiumPayRule({ store, ruleId: id, ...written, by, deleted: intent === "delete" });
    const dates = datesToRecompute(current ? [current, clean] : [clean], today);
    const { started, blockedReason } = dates.length
      ? await triggerModelRecompute(dates)
      : { started: false, blockedReason: undefined };
    revalidatePath("/payroll");
    const verb = intent === "create" ? "added" : intent === "delete" ? "deleted" : "saved";
    return okAck({
      data: { ruleId: id, recomputed: started ? dates : [] },
      queued: started ? ["model-recompute"] : undefined,
      message: !dates.length
        ? `Rule ${verb}. It applies from the nightly on its first date.`
        : started
          ? `Rule ${verb}; pay for ${dates[0]}…${dates[dates.length - 1]} is being recalculated.`
          : blockedReason === "already-running"
            ? `Rule ${verb}. A refresh is already running — save again once it finishes to recalculate past dates.`
            : `Rule ${verb}.`,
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
