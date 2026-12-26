// Read screens ship in M1/M2 and stay on; write paths flip on per-milestone
// as their MERGE contracts land (M3/M4). See docs/operator-console/EXECUTION.md §4.
export const FEATURES = {
  sales: true,
  labor: true,
  /** Issue #213 — Forecast stripped from Operator Console (BQ/Grafana pipeline kept). */
  forecast: false,
  orderQuality: true,
  inventory: true,
  payroll: true,
  /**
   * Issue #251 — Playwright ADP RUN Start→Preview; leave draft. Never Approve/Save.
   * Console /payroll button (unpaid periods) + Monday 07:00 CT
   * ``bhaga-payroll-draft`` scheduler. Cloud Run job env stays unset so
   * ``bhaga-nightly`` 21:30 CT never Starts payroll. Operator submits in ADP.
   */
  adpPayrollDraft: true,
  pipeline: true,
  /** Issue #158/#160 — Accounting page (linked bank feed only). */
  accounting: true,
  writeGoals: true,
  /** Legacy single-row training quick-add — superseded by Tip Exemptions editor (Issue #167). */
  writeTraining: false,
  writeTipExemptions: true,
  writeRecognition: true,
  /** Issue #267 — mileage/gym/cert MERGE into employee_perks (period or recurring). */
  writePerks: true,
  /**
   * Issue #623 — wage advances paid outside ADP (Zelle) with proof files. The
   * payroll draft sets each employee's ADP Advance deduction goal from them
   * (kill switch for that ADP write: BHAGA_ADP_ADVANCE_WRITE=0 on the job).
   */
  writeAdvances: true,
  /**
   * Issue #642 — premium pay rules ("anyone working 12-24 earns $18.25") on
   * /payroll. The model and the ADP draft follow them; off = read-only panel.
   */
  writePremiumPay: process.env.CONSOLE_PREMIUM_PAY_WRITE !== "0",
  writeRestock: true,
  /**
   * Issue #194 — per-day force include/exclude on Base usage audit table.
   * Changes avg/day + order reco; flag-off = read-only chips.
   */
  writeInventoryDayOverrides: true,
  /**
   * Issue #356 — "Write to ADP" on the /labor Punches table: fills the approved Out Time
   * of an open ADP timecard entry (+ comment), Save once, read-back verify.
   * Off = Accept/Edit/Dismiss still record decisions; nothing reaches ADP.
   */
  punchFixWriteback: true,
  /** Issue #158 — Plaid Link + sync write path. */
  writePlaidLink: true,
  /**
   * Issue #337 — Labor draft shifts → ADP Team Schedule ("Save to ADP as drafts",
   * then "Publish week" + ClickUp post). Service env, not code, so turning it on
   * or off is a config change; server-evaluated only (undefined in the browser).
   */
  adpScheduleWrite: process.env.CONSOLE_ADP_SCHEDULE_WRITE === "1",
  /**
   * Labor "Approve" on a pending ADP unavailability request (Issue #337): a
   * headless Cloud Run job clicks that card's APPROVE in Team Schedule ›
   * Pending requests. Server-evaluated only.
   */
  adpUnavailabilityApprove: process.env.CONSOLE_ADP_UNAVAIL_APPROVE === "1",
  /**
   * Issue #427 — Labor › Availability "Apply to ADP": approve / deny requests and
   * add / edit / delete entries in ADP in one Cloud Run job. Off = changes can be
   * staged but not applied. Server-evaluated only.
   */
  adpUnavailabilityWrite: process.env.CONSOLE_ADP_UNAVAIL_WRITE === "1",
  /**
   * Issue #369 — Monthly recognition "Approve & issue": creates + activates real
   * Square gift cards and emails them. Off = preview, draft DM and channel post
   * still work; no money moves. Server-evaluated only.
   */
  recognitionGiftCards: process.env.CONSOLE_RECOGNITION_GIFT_CARDS === "1",
} as const;
