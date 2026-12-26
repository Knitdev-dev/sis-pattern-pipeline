import { simulate } from "./brioche-simulator";
import { task, logger, wait, metadata } from "@trigger.dev/sdk";
import { Resend } from "resend";

// ── Types ────────────────────────────────────────────────────────────

// TDCR payload uses the same Tally-extractor field format as SIS
// (Bust_cm, Gauge_st, Gauge_row, etc.). Translation to the lowercase
// names the TDCR calculator expects happens inside the task.
interface TdcrPayload {
  email?: string;
  Bust_cm: number;
  Gauge_st: number;
  Gauge_row: number;
  Ease_preference: string;
  Length_preference: string;
  Sleeve_length_cm: number;
  construction_method?: string;
  Raglan_style?: string;   // "Classic raglan" | "Arches" (optional, added 26 Dec 2026)

  // ── Resume mode (optional) ──
  // Present only when a knitter has stopped at the mid-yoke checkpoint,
  // measured, and come back outside tolerance. The first four are required
  // together; Resume_inc_rounds is an optional cross-check on the other two.
  // Absent on a normal order, in which case the calculator behaves exactly as
  // before — one code path serves both.
  Resume_rounds_worked?: number;
  Resume_sts_on_needle?: number;
  Resume_circ_cm?: number;
  Resume_depth_cm?: number;
  Resume_inc_rounds?: number;
}

// TDCR Kids (product No 4, 2026-12-01). Comes only from the kids' Tally
// form (formId Qo52p1); fields are the child's measurements. Bust_cm is set
// to the chest so the shared helpers (file name, auto-send guards) work.
interface TdcrKidsPayload {
  email?: string;
  product: "tdcr_kids";
  Kids_age: number;
  Kids_chest_cm: number;
  Kids_neck_cm: number;
  Kids_head_cm: number;
  Kids_upper_arm_cm: number;
  Kids_wrist_cm: number;
  Kids_armhole_cm: number;
  Kids_body_length_cm: number;
  Sleeve_length_cm: number;
  Kids_ease_cm: number;
  Kids_room_to_grow: string;   // "yes" | "no"
  Kids_raglan_style?: string;  // "Classic raglan" | "Arches" (optional; older orders have none)
  Gauge_st: number;
  Gauge_row: number;
  Bust_cm: number;
  __holdReasons?: string[];
  // Resume (kids' correction form WJ5JaJ), same meaning as on TdcrPayload.
  Resume_rounds_worked?: number;
  Resume_sts_on_needle?: number;
  Resume_circ_cm?: number;
  Resume_depth_cm?: number;
  Resume_inc_rounds?: number;
}

interface SisPayload {
  email?: string;
  Bust_cm: number;
  Gauge_st: number;
  Gauge_row: number;
  Ease_preference: string;
  Length_preference: string;
  Front_neck_depth_for_V_cm: number;
  Sleeve_length_cm: number;
  Upper_arm_cm?: number;   // V2 sleeve (Jul '26): optional, customer-measured
  construction_method?: string;
  special_details?: string;
  Variant?: string;
}

// Cardigan reuses every SIS input. Variant must be "cardigan".
// No new fields in V1; future versions may add Front_band_width_cm.
interface CardiganPayload extends SisPayload {
  garment_type?: string;
}

interface TallyWebhookPayload {
  data: {
    fields: Array<{
      label: string;
      type: string;
      value: any;
    }>;
  };
}

// ── TDCR routing rule ────────────────────────────────────────────────
// Shared by tallyWebhookTask and extractTallyFields so the two can never
// disagree. TDCR is selected EITHER by the construction answer OR by the
// garment option itself (any option containing "raglan"). The garment
// check matters because Construction_method is a hidden question filled
// only by the website link — a knitter who opens Tally directly would
// otherwise send an empty construction answer and fall through to SIS.
export function isTdcrOrder(f: any, isBrioche: boolean): boolean {
  if (isBrioche) return false;
  if (f.construction_method === 'knitted in one piece, from the top down (seamless)') return true;
  return typeof f.garment_type === 'string' && f.garment_type.includes('raglan');
}

// ── SIS pipeline task ────────────────────────────────────────────────

export const sisPipelineTask = task({
  id: "sis-pipeline",
  maxDuration: 1800,
  retry: { maxAttempts: 2 },

  run: async (payload: SisPayload, { ctx }) => {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const adminEmail = process.env.ADMIN_EMAIL!;
    const fromEmail = process.env.FROM_EMAIL!;
    const appUrl = process.env.APP_URL!;

    logger.log("SIS pipeline started", {
      bust: payload.Bust_cm,
      email: payload.email,
      runId: ctx.run.id,
    });

    // ── Steps 1 & 2: Calculator + Validator (with retry) ──────────
    let calcJson: any;
    let validation: any;

    for (let attempt = 1; attempt <= 3; attempt++) {
      logger.log(`Calculator attempt ${attempt}...`);
      const calcResult = await callWorker(
        process.env.CALCULATOR_URL!,
        process.env.CALCULATOR_API_KEY!,
        payload
      );

      if (calcResult.error || calcResult.data?.error) {
        const msg = calcResult.error || calcResult.data?.error;
        const incompatibility = calcResult.data?.incompatibility;

        logger.error(`Calculator attempt ${attempt} failed`, { msg, incompatibility });

        // ── User-input error: V-neck too shallow for gauge ─────────
        // Deterministic — retrying won't change the answer. Send the
        // customer a friendly resubmit email and exit cleanly.
        if (incompatibility === "v_neck_too_shallow") {
          if (payload.email) {
            await resend.emails.send({
              from: fromEmail,
              to: [payload.email],
              subject: "Pattern generation failed — V-neck depth too shallow for your gauge",
              html: `
                <p>Hi,</p>
                <p>Unfortunately we were unable to generate your pattern. Your V-neck depth of <strong>${payload.Front_neck_depth_for_V_cm} cm</strong> is too shallow for your gauge (<strong>${payload.Gauge_st} sts / ${payload.Gauge_row} rows per 10 cm</strong>): the neck shaping would need to start before the armhole shaping has finished, which produces an invalid shaping schedule.</p>
                <p>Please re-submit with a V-neck depth of at least <strong>18 cm</strong>. If you are unsure, a depth of 18–22 cm works reliably across all sizes and gauges.</p>
                <p>We have not charged you for this submission.</p>
                <p><a href="${process.env.TALLY_FORM_URL || appUrl}">Re-submit your measurements →</a></p>
                <p>If you have any questions, simply reply to this email.</p>
              `,
            });
            logger.log("V-neck-too-shallow resubmit email sent to customer", { to: payload.email });
          }
          // Quiet admin notice — not a system alert, just a record.
          await resend.emails.send({
            from: fromEmail,
            to: [adminEmail],
            subject: `ℹ️ SIS user-input error — V-neck too shallow — ${payload.email || "no email"}`,
            html: `
              <p>Customer hit the V-neck-too-shallow guard. Friendly resubmit email sent automatically.</p>
              <p><strong>Inputs:</strong> Bust ${payload.Bust_cm}cm · V ${payload.Front_neck_depth_for_V_cm}cm · Gauge ${payload.Gauge_st}/${payload.Gauge_row} · ${payload.Ease_preference}</p>
              <p><strong>Run ID:</strong> ${ctx.run.id}</p>
            `,
          });
          return { status: "user_input_error", reason: "v_neck_too_shallow" };
        }
// ── Developer-only alerts: flag to admin, no customer email ──
        // YY ≥ 2 and sleeve-too-short are deterministic — retrying won't
        // help. Send a clear admin alert and exit cleanly. Customer
        // gets nothing automated; admin emails them manually.
        if (incompatibility === "v_neck_too_deep_for_fit" || incompatibility === "sleeve_too_short") {
          await resend.emails.send({
            from: fromEmail,
            to: [adminEmail],
            subject: `⚠️ SIS calculator user-input error — ${incompatibility} — ${payload.email || "no email"}`,
            html: `
              <h3>Customer hit a calculator guard — manual response needed</h3>
              <p><strong>Incompatibility:</strong> ${incompatibility}</p>
              <p><strong>Calculator message:</strong> ${msg}</p>
              <p><strong>Customer email:</strong> ${payload.email || "(none)"}</p>
              <p><strong>Inputs:</strong></p>
              <ul>
                <li>Bust: ${payload.Bust_cm} cm</li>
                <li>Gauge: ${payload.Gauge_st} sts / ${payload.Gauge_row} rows per 10 cm</li>
                <li>Ease: ${payload.Ease_preference}</li>
                <li>V-neck depth: ${payload.Front_neck_depth_for_V_cm} cm</li>
                <li>Sleeve length: ${payload.Sleeve_length_cm} cm</li>
              </ul>
              <p><strong>Run ID:</strong> ${ctx.run.id}</p>
            `,
          });
          logger.log("Developer-alert sent for user-input error", { incompatibility });
          return { status: "user_input_error", reason: incompatibility };
        }
        if (attempt === 3) {
          await sendAlert(resend, fromEmail, adminEmail, "Calculator error", msg, payload);
          throw new Error(`Calculator failed after 3 attempts: ${msg}`);
        }
        continue;
      }
      calcJson = calcResult.data;
      logger.log(`Calculator attempt ${attempt} complete`, {
        nodes_active: calcJson.decision_path?.nodes_active,
        flags: calcJson.decision_path?.flags,
      });

      logger.log(`Validator attempt ${attempt}...`);
      const validatorResult = await callWorker(
        process.env.VALIDATOR_URL!,
        process.env.VALIDATOR_API_KEY!,
        calcJson
      );

      if (validatorResult.error) {
        await sendAlert(resend, fromEmail, adminEmail, "Validator error", validatorResult.error, payload);
        throw new Error(`Validator failed: ${validatorResult.error}`);
      }

      validation = validatorResult.data;
      logger.log(`Validator attempt ${attempt} complete`, {
        pass: validation.pass,
        failed: validation.failed,
      });

      if (validation.pass) {
        logger.log(`Validation passed on attempt ${attempt}`);
        if (validation.data) {
          calcJson = validation.data;
        }
        break;
      }

      logger.warn(`Validation failed on attempt ${attempt}`, { failed: validation.failed });

      if (attempt === 3) {
        await sendAlert(
          resend, fromEmail, adminEmail,
          "Validation failed after 3 attempts",
          `Failed checks:\n${JSON.stringify(validation.failed, null, 2)}`,
          payload
        );
        if (payload.email) {
          await resend.emails.send({
            from: fromEmail,
            to: [payload.email],
            subject: "Your knitting pattern — we're checking something",
            html: `<p>Thank you for your order. We noticed a small issue with the calculations and our team will review and send your pattern shortly.</p>`,
          });
        }
        return { status: "validation_failed", failed: validation.failed };
      }
    }

    // ── Step 3: Formatter — Pattern HTML ──────────────────────────
    logger.log("Calling formatter /output1...");
    const output1Result = await callWorker(
      process.env.FORMATTER_URL! + "/output1",
      process.env.FORMATTER_API_KEY!,
      calcJson
    );

    if (output1Result.error || !output1Result.data?.output1) {
      const msg = output1Result.error || "No output1 returned";
      await sendAlert(resend, fromEmail, adminEmail, "Formatter output1 error", msg, payload);
      throw new Error(`Formatter output1 failed: ${msg}`);
    }

    const patternHtml = output1Result.data.output1;
    logger.log("Pattern HTML generated", {
      chars: patternHtml.length,
      doctypeCount: output1Result.data._debug_doctype_count,
      htmlTagCount: output1Result.data._debug_html_tag_count,
      start: output1Result.data._debug_start,
      end: output1Result.data._debug_end,
    });

    // ── Step 3b: Store interactive web version (non-fatal) ────────
    const patternUrl = await storePatternHtml(resend, fromEmail, adminEmail, patternHtml, payload);

    // ── Step 4: Formatter — Check Sheet + Log ─────────────────────
    logger.log("Calling formatter /output23...");
    const output23Result = await callWorker(
      process.env.FORMATTER_URL! + "/output23",
      process.env.FORMATTER_API_KEY!,
      calcJson
    );

    const checkSheetHtml = output23Result.data?.output2 || null;
    let calcLog = output23Result.data?.output3 || null;

    // ── Fallback: log-only regeneration if OUTPUT 3 was dropped ────
    // /output23 asks one generation for check sheet + log; when the check
    // sheet is long the model can run out of budget and omit the log. If
    // that happened, call /output3 (log-only) so the log gets a fresh
    // token budget and 100s window. Check sheet is kept from /output23.
    if (!calcLog) {
      logger.warn("SIS log missing from /output23 — retrying via /output3");
      const logOnlyResult = await callWorker(
        process.env.FORMATTER_URL! + "/output3",
        process.env.FORMATTER_API_KEY!,
        calcJson
      );
      calcLog = logOnlyResult.data?.output3 || null;
      if (!calcLog) {
        logger.warn("SIS log still missing after /output3", { error: logOnlyResult.error });
        await sendAlert(resend, fromEmail, adminEmail, "SIS calc log missing", logOnlyResult.error || "No output3 from /output3", payload);
      }
    }

    if (!checkSheetHtml) {
      logger.warn("Check sheet not generated", { error: output23Result.error });
      await sendAlert(resend, fromEmail, adminEmail, "Check sheet warning", output23Result.error || "No output2", payload);
      (payload as any).__holdReasons = [...((payload as any).__holdReasons || []), "check sheet warning"];
    }

    // ── Step 5: Convert pattern HTML → PDF ────────────────────────
    logger.log("Converting pattern to PDF...");
    let pdfBuffer: ArrayBuffer;
    try {
      pdfBuffer = await htmlToPdf(patternHtml);
    } catch (e: any) {
      await sendAlert(resend, fromEmail, adminEmail, "PDF generation failed", e.message, payload);
      throw e;
    }
    logger.log("PDF generated", { bytes: pdfBuffer.byteLength });

    const pdfBase64 = bufferToBase64(pdfBuffer);

    // ── Step 6/7: Approval gate — email Yulia, block until approved ──
    const approved = await waitForApproval(resend, fromEmail, pdfBase64, "SIS", payload, ctx.run.id, calcLog);
    if (!approved) {
      logger.log("SIS pattern rejected — not sending to customer");
      return { status: "rejected", runId: ctx.run.id };
    }

    // ── Step 8: Send pattern PDF to customer ──────────────────────
    if (payload.email) {
      await resend.emails.send({
        from: fromEmail,
        to: [payload.email],
        subject: "Your personalised knitting pattern is ready 🧶",
        html: `
          <p>Hello,</p>
          <p>Thank you for your order. Your personalised set-in sleeve sweater pattern is attached as a PDF.</p>
          <p>If you have any questions, simply reply to this email.</p>
          <p>Happy knitting!</p>
        `,
        attachments: [
          {
            filename: patternFileName("SIS", payload),
            content: pdfBase64,
          },
        ],
      });
      logger.log("Pattern PDF sent to customer", { to: payload.email });
    }

    // ── Step 9: Send admin confirmation copy ──────────────────────
    // Auto-sent orders already produced the "✅ AUTO-SENT" copy (with PDF) — skip this duplicate.
    if (metadata.get("outcome") !== "auto-sent") await resend.emails.send({
      from: fromEmail,
      to: [adminEmail],
      subject: `✅ Pattern SENT — ${payload.email || "no email"} — Bust ${payload.Bust_cm}cm`,
      html: `
        <h2>Pattern sent successfully</h2>
        <p><strong>Run ID:</strong> ${ctx.run.id}</p>
        <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
        <p><strong>Inputs:</strong> Bust ${payload.Bust_cm}cm · Gauge ${payload.Gauge_st}st/${payload.Gauge_row}row · ${payload.Ease_preference}${payload.Length_preference ? " · " + payload.Length_preference : ""}</p>
        <p><strong>Nodes active:</strong> ${JSON.stringify(calcJson.decision_path?.nodes_active)}</p>
        <p><strong>Validation warnings:</strong> ${JSON.stringify(validation.warnings || [])}</p>
      `,
      attachments: [
        {
          filename: patternFileName("SIS", payload),
          content: pdfBase64,
        },
      ],
    });

    logger.log("Pipeline complete ✅");
    return { status: "success", runId: ctx.run.id };
  },
});

// ── SIS Cardigan pipeline task ──────────────────────────────────────

export const sisCardiganPipelineTask = task({
  id: "sis-cardigan-pipeline",
  maxDuration: 1800,
  retry: { maxAttempts: 2 },

  run: async (payload: SisPayload /* CardiganPayload */, { ctx }) => {
    // Defensive: ensure Variant is set. tallyWebhookTask should have set
    // it already, but if this task is triggered directly (e.g. from a
    // manual retry), guarantee correctness here.
    payload.Variant = "cardigan";

    const resend = new Resend(process.env.RESEND_API_KEY);
    const adminEmail = process.env.ADMIN_EMAIL!;
    const fromEmail = process.env.FROM_EMAIL!;
    const appUrl = process.env.APP_URL!;

    logger.log("SIS-Cardigan pipeline started", {
      bust: payload.Bust_cm,
      email: payload.email,
      runId: ctx.run.id,
    });

    // ── Steps 1 & 2: Calculator + Validator (with retry) ──────────
    let calcJson: any;
    let validation: any;

    for (let attempt = 1; attempt <= 3; attempt++) {
      logger.log(`Cardigan Calculator attempt ${attempt}...`);
      const calcResult = await callWorker(
        process.env.CALCULATOR_URL!,
        process.env.CALCULATOR_API_KEY!,
        payload
      );

      if (calcResult.error || calcResult.data?.error) {
        const msg = calcResult.error || calcResult.data?.error;
        const incompatibility = calcResult.data?.incompatibility;

        logger.error(`Cardigan Calculator attempt ${attempt} failed`, { msg, incompatibility });

        // ── User-input error: V-neck too shallow for gauge ─────────
        if (incompatibility === "v_neck_too_shallow") {
          if (payload.email) {
            await resend.emails.send({
              from: fromEmail,
              to: [payload.email],
              subject: "Pattern generation failed — V-neck depth too shallow for your gauge",
              html: `
                <p>Hi,</p>
                <p>Unfortunately we were unable to generate your cardigan pattern. Your V-neck depth of <strong>${payload.Front_neck_depth_for_V_cm} cm</strong> is too shallow for your gauge (<strong>${payload.Gauge_st} sts / ${payload.Gauge_row} rows per 10 cm</strong>): the neck shaping would need to start before the armhole shaping has finished, which produces an invalid shaping schedule.</p>
                <p>Please re-submit with a V-neck depth of at least <strong>18 cm</strong>. If you are unsure, a depth of 18–22 cm works reliably across all sizes and gauges.</p>
                <p>We have not charged you for this submission.</p>
                <p><a href="${process.env.TALLY_FORM_URL || appUrl}">Re-submit your measurements →</a></p>
                <p>If you have any questions, simply reply to this email.</p>
              `,
            });
            logger.log("Cardigan V-neck-too-shallow resubmit email sent to customer", { to: payload.email });
          }
          await resend.emails.send({
            from: fromEmail,
            to: [adminEmail],
            subject: `ℹ️ Cardigan user-input error — V-neck too shallow — ${payload.email || "no email"}`,
            html: `
              <p>Customer hit the V-neck-too-shallow guard. Friendly resubmit email sent automatically.</p>
              <p><strong>Inputs:</strong> Bust ${payload.Bust_cm}cm · V ${payload.Front_neck_depth_for_V_cm}cm · Gauge ${payload.Gauge_st}/${payload.Gauge_row} · ${payload.Ease_preference}</p>
              <p><strong>Run ID:</strong> ${ctx.run.id}</p>
            `,
          });
          return { status: "user_input_error", reason: "v_neck_too_shallow" };
        }

        // ── User-input error: Node A path not supported (cardigan v1) ──
        // Deep V-neck where V-split would happen before underarm bind-off.
        // Friendly customer email + admin notice. Deterministic — won't
        // retry.
        if (incompatibility === "cardigan_node_a_unsupported") {
          if (payload.email) {
            await resend.emails.send({
              from: fromEmail,
              to: [payload.email],
              subject: "Pattern generation failed — V-neck depth too deep for cardigan",
              html: `
                <p>Hi,</p>
                <p>Unfortunately we were unable to generate your cardigan pattern. Your V-neck depth of <strong>${payload.Front_neck_depth_for_V_cm} cm</strong> is too deep for your finished length: the V split would need to happen before the armhole shaping starts, which our cardigan pattern generator doesn't yet support.</p>
                <p>Please re-submit with a V-neck depth of <strong>22 cm or less</strong>, or increase the finished length.</p>
                <p>We have not charged you for this submission.</p>
                <p><a href="${process.env.TALLY_FORM_URL || appUrl}">Re-submit your measurements →</a></p>
              `,
            });
            logger.log("Cardigan deep-V resubmit email sent", { to: payload.email });
          }
          await resend.emails.send({
            from: fromEmail,
            to: [adminEmail],
            subject: `ℹ️ Cardigan user-input error — Node A unsupported — ${payload.email || "no email"}`,
            html: `<p>Cardigan rejected for Node A path. Resubmit email sent.</p><p>Run ID: ${ctx.run.id}</p>`,
          });
          return { status: "user_input_error", reason: "cardigan_node_a_unsupported" };
        }

        // ── Developer-only alerts: flag to admin, no customer email ──
        if (incompatibility === "v_neck_too_deep_for_fit" || incompatibility === "sleeve_too_short" || incompatibility === "cardigan_band_too_narrow") {
          await resend.emails.send({
            from: fromEmail,
            to: [adminEmail],
            subject: `⚠️ Cardigan calculator user-input error — ${incompatibility} — ${payload.email || "no email"}`,
            html: `
              <h3>Customer hit a calculator guard — manual response needed</h3>
              <p><strong>Incompatibility:</strong> ${incompatibility}</p>
              <p><strong>Calculator message:</strong> ${msg}</p>
              <p><strong>Customer email:</strong> ${payload.email || "(none)"}</p>
              <p><strong>Inputs:</strong></p>
              <ul>
                <li>Bust: ${payload.Bust_cm} cm</li>
                <li>Gauge: ${payload.Gauge_st} sts / ${payload.Gauge_row} rows per 10 cm</li>
                <li>Ease: ${payload.Ease_preference}</li>
                <li>V-neck depth: ${payload.Front_neck_depth_for_V_cm} cm</li>
                <li>Sleeve length: ${payload.Sleeve_length_cm} cm</li>
              </ul>
              <p><strong>Run ID:</strong> ${ctx.run.id}</p>
            `,
          });
          logger.log("Developer-alert sent for cardigan user-input error", { incompatibility });
          return { status: "user_input_error", reason: incompatibility };
        }

        if (attempt === 3) {
          await sendAlert(resend, fromEmail, adminEmail, "Cardigan Calculator error", msg, payload);
          throw new Error(`Cardigan Calculator failed after 3 attempts: ${msg}`);
        }
        continue;
      }

      calcJson = calcResult.data;
      logger.log(`Cardigan Calculator attempt ${attempt} complete`, {
        nodes_active: calcJson.decision_path?.nodes_active,
        flags: calcJson.decision_path?.flags,
        cardigan_present: !!calcJson.cardigan,
      });

      logger.log(`Cardigan Validator attempt ${attempt}...`);
      const validatorResult = await callWorker(
        process.env.VALIDATOR_URL!,
        process.env.VALIDATOR_API_KEY!,
        calcJson
      );

      if (validatorResult.error) {
        await sendAlert(resend, fromEmail, adminEmail, "Cardigan Validator error", validatorResult.error, payload);
        throw new Error(`Cardigan Validator failed: ${validatorResult.error}`);
      }

      validation = validatorResult.data;
      logger.log(`Cardigan Validator attempt ${attempt} complete`, {
        pass: validation.pass,
        failed: validation.failed,
      });

      if (validation.pass) {
        logger.log(`Cardigan Validation passed on attempt ${attempt}`);
        if (validation.data) {
          calcJson = validation.data;
        }
        break;
      }

      logger.warn(`Cardigan Validation failed on attempt ${attempt}`, { failed: validation.failed });

      if (attempt === 3) {
        await sendAlert(
          resend, fromEmail, adminEmail,
          "Cardigan Validation failed after 3 attempts",
          `Failed checks:\n${JSON.stringify(validation.failed, null, 2)}`,
          payload
        );
        if (payload.email) {
          await resend.emails.send({
            from: fromEmail,
            to: [payload.email],
            subject: "Your knitting pattern — we're checking something",
            html: `<p>Thank you for your order. We noticed a small issue with the calculations and our team will review and send your pattern shortly.</p>`,
          });
        }
        return { status: "validation_failed", failed: validation.failed };
      }
    }

    // ── Step 3: Formatter — Pattern HTML ──────────────────────────
    // The shared formatter worker reads body.inputs.Variant to route to
    // cardigan_pattern_template + cardigan_formatter_prompt KV keys.
    logger.log("Calling cardigan formatter /output1...");
    const output1Result = await callWorker(
      process.env.FORMATTER_URL! + "/output1",
      process.env.FORMATTER_API_KEY!,
      calcJson
    );

    if (output1Result.error || !output1Result.data?.output1) {
      const msg = output1Result.error || "No output1 returned";
      await sendAlert(resend, fromEmail, adminEmail, "Cardigan Formatter output1 error", msg, payload);
      throw new Error(`Cardigan Formatter output1 failed: ${msg}`);
    }

    const patternHtml = output1Result.data.output1;
    logger.log("Cardigan Pattern HTML generated", { chars: patternHtml.length });

    // ── Step 3b: Store interactive web version (non-fatal) ────────
    const patternUrl = await storePatternHtml(resend, fromEmail, adminEmail, patternHtml, payload);

    // ── Step 4: Formatter — Check Sheet + Log ─────────────────────
    logger.log("Calling cardigan formatter /output23...");
    const output23Result = await callWorker(
      process.env.FORMATTER_URL! + "/output23",
      process.env.FORMATTER_API_KEY!,
      calcJson
    );

    const checkSheetHtml = output23Result.data?.output2 || null;
    let calcLog = output23Result.data?.output3 || null;

    // ── Fallback: log-only regeneration if OUTPUT 3 was dropped ────
    // /output23 asks one generation for check sheet + log; when the check
    // sheet is long the model can run out of budget and omit the log. If
    // that happened, call /output3 (log-only) so the log gets a fresh
    // token budget and 100s window. Check sheet is kept from /output23.
    if (!calcLog) {
      logger.warn("Cardigan log missing from /output23 — retrying via /output3");
      const logOnlyResult = await callWorker(
        process.env.FORMATTER_URL! + "/output3",
        process.env.FORMATTER_API_KEY!,
        calcJson
      );
      calcLog = logOnlyResult.data?.output3 || null;
      if (!calcLog) {
        logger.warn("Cardigan log still missing after /output3", { error: logOnlyResult.error });
        await sendAlert(resend, fromEmail, adminEmail, "Cardigan calc log missing", logOnlyResult.error || "No output3 from /output3", payload);
      }
    }

    if (!checkSheetHtml) {
      logger.warn("Cardigan Check sheet not generated", { error: output23Result.error });
      await sendAlert(resend, fromEmail, adminEmail, "Cardigan Check sheet warning", output23Result.error || "No output2", payload);
      (payload as any).__holdReasons = [...((payload as any).__holdReasons || []), "cardigan check sheet warning"];
    }

    // ── Step 5: Convert pattern HTML → PDF ────────────────────────
    logger.log("Converting cardigan pattern to PDF...");
    let pdfBuffer: ArrayBuffer;
    try {
      pdfBuffer = await htmlToPdf(patternHtml);
    } catch (e: any) {
      await sendAlert(resend, fromEmail, adminEmail, "Cardigan PDF generation failed", e.message, payload);
      throw e;
    }
    logger.log("Cardigan PDF generated", { bytes: pdfBuffer.byteLength });

    const pdfBase64 = bufferToBase64(pdfBuffer);

    // ── Step 6/7: Approval gate — email Yulia, block until approved ──
    const approved = await waitForApproval(resend, fromEmail, pdfBase64, "Cardigan", payload, ctx.run.id, calcLog);
    if (!approved) {
      logger.log("Cardigan pattern rejected — not sending to customer");
      return { status: "rejected", runId: ctx.run.id };
    }

    // ── Step 8: Send pattern PDF to customer ──────────────────────
    if (payload.email) {
      await resend.emails.send({
        from: fromEmail,
        to: [payload.email],
        subject: "Your personalised cardigan pattern is ready 🧶",
        html: `
          <p>Hello,</p>
          <p>Thank you for your order. Your personalised set-in sleeve cardigan pattern is attached as a PDF.</p>
          <p>If you have any questions, simply reply to this email.</p>
          <p>Happy knitting!</p>
        `,
        attachments: [
          {
            filename: patternFileName("Cardigan", payload),
            content: pdfBase64,
          },
        ],
      });
      logger.log("Cardigan Pattern PDF sent to customer", { to: payload.email });
    }

    // ── Step 9: Send admin confirmation copy ──────────────────────
    // Auto-sent orders already produced the "✅ AUTO-SENT" copy (with PDF) — skip this duplicate.
    if (metadata.get("outcome") !== "auto-sent") await resend.emails.send({
      from: fromEmail,
      to: [adminEmail],
      subject: `✅ Cardigan Pattern SENT — ${payload.email || "no email"} — Bust ${payload.Bust_cm}cm`,
      html: `
        <h2>Cardigan Pattern sent successfully</h2>
        <p><strong>Run ID:</strong> ${ctx.run.id}</p>
        <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
        <p><strong>Inputs:</strong> Bust ${payload.Bust_cm}cm · Gauge ${payload.Gauge_st}st/${payload.Gauge_row}row · ${payload.Ease_preference}${payload.Length_preference ? " · " + payload.Length_preference : ""}</p>
        <p><strong>Nodes active:</strong> ${JSON.stringify(calcJson.decision_path?.nodes_active)}</p>
        <p><strong>Cardigan info:</strong> ${JSON.stringify({
          front_sts: calcJson.cardigan?.Cardigan_front_sts,
          band_sts: calcJson.cardigan?.Front_band_sts_total,
          buttons: calcJson.cardigan?.Button_count,
        })}</p>
        <p><strong>Validation warnings:</strong> ${JSON.stringify(validation.warnings || [])}</p>
      `,
      attachments: [
        {
          filename: patternFileName("Cardigan", payload),
          content: pdfBase64,
        },
      ],
    });

    logger.log("Cardigan Pipeline complete ✅");
    return { status: "success", runId: ctx.run.id };
  },
});

// ── TDCR pipeline task ───────────────────────────────────────────────

export const tdcrPipelineTask = task({
  id: "tdcr-pipeline",
  maxDuration: 1800,
  retry: { maxAttempts: 2 },

  run: async (payload: TdcrPayload, { ctx }) => {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const adminEmail = process.env.ADMIN_EMAIL!;
    const fromEmail = process.env.FROM_EMAIL!;
    const appUrl = process.env.APP_URL!;

    logger.log("TDCR pipeline started", {
      bust: payload.Bust_cm,
      email: payload.email,
      runId: ctx.run.id,
    });

    // Translate Tally-format payload to TDCR calculator format
    // (calculator expects lowercase keys + plural gauge_sts / gauge_rows)
    const calcInput: any = {
      bust_cm: payload.Bust_cm,
      gauge_sts: payload.Gauge_st,
      gauge_rows: payload.Gauge_row,
      ease_preference: payload.Ease_preference,
      length_preference: payload.Length_preference,
      sleeve_length_cm: payload.Sleeve_length_cm,
      // Arches variation (26 Dec 2026). Empty / anything without "arch" = classic.
      raglan_style: payload.Raglan_style || "",
    };
    // New variation: every adult ARCHES order is held for manual approval
    // until it has been test-knitted / reviewed (same rule as kids).
    if (String(payload.Raglan_style || "").toLowerCase().includes("arch")) {
      (payload as any).__holdReasons = [...((payload as any).__holdReasons || []), "adult arches raglan (new variation, always reviewed)"];
    }

    // ── Resume mode ──
    // All four measurement fields must be present together — a partial set is
    // a broken submission, not a resume, and is better caught here with a
    // clear message than passed through as a silently-normal order.
    const resumeFields = [
      payload.Resume_rounds_worked,
      payload.Resume_sts_on_needle,
      payload.Resume_circ_cm,
      payload.Resume_depth_cm,
    ];
    const resumeCount = resumeFields.filter((v) => v !== undefined && v !== null && v !== ("" as any)).length;
    const isResume = resumeCount === 4;

    if (resumeCount > 0 && !isResume) {
      const msg = `Resume submission is incomplete: ${resumeCount} of 4 measurement fields supplied `
        + `(rounds_worked=${payload.Resume_rounds_worked}, sts_on_needle=${payload.Resume_sts_on_needle}, `
        + `circ=${payload.Resume_circ_cm}, depth=${payload.Resume_depth_cm}). Not processed.`;
      logger.error("TDCR resume incomplete", { msg });
      await sendAlert(resend, fromEmail, adminEmail, "TDCR resume submission incomplete", msg, payload);
      return { status: "resume_incomplete", runId: ctx.run.id };
    }

    if (isResume) {
      calcInput.resume = {
        rounds_worked:    payload.Resume_rounds_worked,
        sts_on_needle:    payload.Resume_sts_on_needle,
        measured_circ_cm: payload.Resume_circ_cm,
        measured_depth_cm: payload.Resume_depth_cm,
      };
      if (payload.Resume_inc_rounds !== undefined && payload.Resume_inc_rounds !== null) {
        calcInput.resume.inc_rounds_worked = payload.Resume_inc_rounds;
      }
      logger.log("TDCR resume request", { resume: calcInput.resume });
    }

    // ── Steps 1 & 2: Calculator + Validator (with retry) ──────────
    let calcJson: any;
    let validation: any;

    for (let attempt = 1; attempt <= 3; attempt++) {
      logger.log(`TDCR Calculator attempt ${attempt}...`);
      const calcResult = await callWorker(
        process.env.TDCR_CALCULATOR_URL!,
        process.env.TDCR_CALCULATOR_API_KEY!,
        calcInput
      );

      if (calcResult.error || calcResult.data?.error) {
        const msg = calcResult.error || calcResult.data?.error;
        logger.error(`TDCR Calculator attempt ${attempt} failed`, { msg });
        if (attempt === 3) {
          await sendAlert(resend, fromEmail, adminEmail, "TDCR Calculator error", msg, payload);
          throw new Error(`TDCR Calculator failed after 3 attempts: ${msg}`);
        }
        continue;
      }

      calcJson = calcResult.data;
      logger.log(`TDCR Calculator attempt ${attempt} complete`, {
        checks: calcJson.checks,
        calculation_error: calcJson.calculation_error || false,
      });

      logger.log(`TDCR Validator attempt ${attempt}...`);
      const validatorResult = await callWorker(
        process.env.TDCR_VALIDATOR_URL!,
        process.env.TDCR_VALIDATOR_API_KEY!,
        calcJson
      );

      if (validatorResult.error) {
        await sendAlert(resend, fromEmail, adminEmail, "TDCR Validator error", validatorResult.error, payload);
        throw new Error(`TDCR Validator failed: ${validatorResult.error}`);
      }

      validation = validatorResult.data;
      logger.log(`TDCR Validator attempt ${attempt} complete`, {
        pass: validation.pass,
        failed: validation.failed,
      });

      if (validation.pass) {
        logger.log(`TDCR Validation passed on attempt ${attempt}`);
        break;
      }

      logger.warn(`TDCR Validation failed on attempt ${attempt}`, { failed: validation.failed });

      // TDCR calculator is deterministic — retrying after a validation
      // failure won't change the output. Fail fast on the first attempt.
      await sendAlert(
        resend, fromEmail, adminEmail,
        "TDCR Validation failed",
        `Failed checks:\n${JSON.stringify(validation.failed, null, 2)}`,
        payload
      );
      if (payload.email) {
        await resend.emails.send({
          from: fromEmail,
          to: [payload.email],
          subject: "Your knitting pattern — we're checking something",
          html: `<p>Thank you for your order. We noticed a small issue with the calculations and our team will review and send your pattern shortly.</p>`,
        });
      }
      return { status: "validation_failed", failed: validation.failed };
    }

    // ── Resume review gate ────────────────────────────────────────
    // A resume that could not be solved must NEVER reach the formatter. The
    // calculator has already decided the remaining yoke cannot reach the
    // target — rendering it anyway would send the knitter a pattern that
    // silently does not fit, which is worse than sending nothing. Route to
    // Yulia with the reason in words that can be forwarded to the knitter.
    if (calcJson.resume_review_required === 1) {
      logger.warn("TDCR resume needs manual review", {
        reason: calcJson.resume_reason,
        detail: calcJson.resume_detail,
      });
      await resend.emails.send({
        from: fromEmail,
        to: [adminEmail],
        subject: `⚠️ TDCR resume needs review — ${payload.email || "no email"} — ${calcJson.resume_reason}`,
        html: `
          <h2>Resume could not be solved automatically</h2>
          <p><strong>Run ID:</strong> ${ctx.run.id}</p>
          <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
          <p><strong>Reason code:</strong> ${calcJson.resume_reason}</p>
          <p><strong>What happened:</strong><br/>${calcJson.resume_detail}</p>
          <h3>What the knitter reported</h3>
          <ul>
            <li>Rounds worked: ${payload.Resume_rounds_worked}</li>
            <li>Sts on needle: ${payload.Resume_sts_on_needle}</li>
            <li>Circumference: ${payload.Resume_circ_cm} cm</li>
            <li>Depth: ${payload.Resume_depth_cm} cm</li>
            <li>Increase rounds (their count): ${payload.Resume_inc_rounds ?? "not given"}</li>
          </ul>
          <h3>Their original order</h3>
          <p>Bust ${payload.Bust_cm}cm · Gauge ${payload.Gauge_st}st/${payload.Gauge_row}row
             · ${payload.Ease_preference}${payload.Length_preference ? " · " + payload.Length_preference : ""}
             · Sleeve ${payload.Sleeve_length_cm}cm</p>
          <p><strong>Measured gauge:</strong> ${calcJson.resume_gs} sts × ${calcJson.resume_gr} rows / 10 cm
             (ordered at ${payload.Gauge_st} × ${payload.Gauge_row})</p>
          <p>No pattern was generated and nothing was sent to the customer.</p>
        `,
      });
      return { status: "resume_review", reason: calcJson.resume_reason, runId: ctx.run.id };
    }

    // ── Step 3: Formatter — Pattern HTML ──────────────────────────
    // 2026-10-20: deterministic formatter (no AI writing step -- Ravelry
    // no-AI rule). Reuses the brioche-formatter Worker, which is generic:
    // [field] substitution + <!--TDCR_IF--> blocks, template read from
    // SIS_TEMPLATES KV by key. Missing fields are a hard error.
    logger.log("Calling deterministic formatter for TDCR...");
    const formatResult = await callWorker(
      process.env.BRIOCHE_FORMATTER_URL!,
      process.env.BRIOCHE_FORMATTER_API_KEY!,
      { calcJson, template_key: "tdcr_pattern_template" }
    );

    if (formatResult.error || !formatResult.data?.ok) {
      const msg = formatResult.error || formatResult.data?.error || "Formatter returned ok:false";
      await sendAlert(resend, fromEmail, adminEmail, "TDCR Formatter error", msg, payload);
      throw new Error(`TDCR Formatter failed: ${msg}`);
    }

    const patternHtml = formatResult.data.html;
    logger.log("TDCR Pattern HTML generated", { chars: patternHtml.length });

    // ── Step 3b: Store interactive web version (non-fatal) ────────
    const patternUrl = await storePatternHtml(resend, fromEmail, adminEmail, patternHtml, payload);

    // ── Step 4: Calculation log, built straight from calcJson ─────
    // (replaces the LLM /output23 call; same approach as brioche)
    const calcLog = [
      `Inputs: bust ${calcJson.bust_cm} cm, ease ${calcJson.ease_preference} (${calcJson.Ease_} cm), length ${calcJson.length_preference}, gauge ${calcJson.Gauge_sts} x ${calcJson.Gauge_rows}, sleeve ${calcJson.sleeve_length_cm} cm`,
      `Chest ${calcJson.C_cm} cm, neck ${calcJson.neck_cm} cm, cast-on ${calcJson.N_sts} sts`,
      `Y1 ${calcJson.Y1_rb}/${calcJson.Y1_slv}/${calcJson.Y1_f}/${calcJson.Y1_lb}; Y2 total ${calcJson.Y2_total}; Y4 total ${calcJson.Y4_total}`,
      `Schedule: scenario ${calcJson.scenario}, raglan_pairs ${calcJson.raglan_pairs}, body-only ${calcJson.bop_rounds}, armhole ${calcJson.armhole_depth_cm} cm (${calcJson.armhole_depth_rows} rows)`,
      `Divide: UA ${calcJson.UA}, body ${calcJson.B_sts} sts, sleeve ${calcJson.SL_sts} sts`,
      `Sleeve: dec every ${calcJson.dec_every_nth_ordinal} x ${calcJson.dec_rounds}, cuff ${calcJson.CU_sts} sts (${calcJson.cuff_cm} cm)`,
      `Finished: chest ${calcJson.finished_chest_cm} cm, upper arm ${calcJson.finished_upper_arm_cm} cm, body ${calcJson.body_length_cm} cm`,
      `Checks: ${JSON.stringify(calcJson.checks || {})}`,
      `Incompatibility: ${calcJson.incompatibility ?? "none"}${calcJson.error_detail ? " -- " + calcJson.error_detail : ""}`,
    ].join("\n");

    // ── Step 5: Convert pattern HTML → PDF ────────────────────────
    logger.log("Converting TDCR pattern to PDF...");
    let pdfBuffer: ArrayBuffer;
    try {
      pdfBuffer = await htmlToPdf(patternHtml);
    } catch (e: any) {
      await sendAlert(resend, fromEmail, adminEmail, "TDCR PDF generation failed", e.message, payload);
      throw e;
    }
    logger.log("TDCR PDF generated", { bytes: pdfBuffer.byteLength });

    const pdfBase64 = bufferToBase64(pdfBuffer);

    // ── Step 6/7: Approval gate — email Yulia, block until approved ──
    const approved = await waitForApproval(resend, fromEmail, pdfBase64, "TDCR", payload, ctx.run.id, calcLog);
    if (!approved) {
      logger.log("TDCR pattern rejected — not sending to customer");
      return { status: "rejected", runId: ctx.run.id };
    }

    // ── Step 8: Send pattern PDF to customer ──────────────────────
    // A resume is a follow-up to a pattern the knitter already has, so the
    // wording must make clear this replaces the yoke instructions rather than
    // arriving as a fresh order they did not place.
    const isResumeOut = calcJson.resume_ok === 1;
    if (payload.email) {
      await resend.emails.send({
        from: fromEmail,
        to: [payload.email],
        subject: isResumeOut
          ? "Your revised knitting pattern 🧶"
          : "Your personalised knitting pattern is ready 🧶",
        html: isResumeOut
          ? `
          <p>Hello,</p>
          <p>Thank you for sending your measurements. Your revised pattern is attached.</p>
          <p>It picks up from where you are — the yoke increase instructions replace
             the ones in your original pattern from this point on, and the sleeve
             section has been adjusted too. Everything you have already knitted stays
             as it is.</p>
          <p>Keep knitting at the same tension you have been using: the revised
             numbers are built around it.</p>
          <p>If anything is unclear, simply reply to this email.</p>
          <p>Happy knitting!</p>
        `
          : `
          <p>Hello,</p>
          <p>Thank you for your order. Your personalised top-down raglan sweater pattern is attached as a PDF.</p>
          <p>If you have any questions, simply reply to this email.</p>
          <p>Happy knitting!</p>
        `,
        attachments: [
          {
            filename: patternFileName("TDCR", payload, isResumeOut),
            content: pdfBase64,
          },
        ],
      });
      logger.log("TDCR Pattern PDF sent to customer", { to: payload.email, resume: isResumeOut });
    }

    // ── Step 9: Send admin confirmation copy ──────────────────────
    // Auto-sent orders already produced the "✅ AUTO-SENT" copy (with PDF) — skip this duplicate.
    if (metadata.get("outcome") !== "auto-sent") await resend.emails.send({
      from: fromEmail,
      to: [adminEmail],
      subject: `✅ TDCR Pattern SENT — ${payload.email || "no email"} — Bust ${payload.Bust_cm}cm`,
      html: `
        <h2>TDCR Pattern sent successfully</h2>
        <p><strong>Run ID:</strong> ${ctx.run.id}</p>
        <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
        <p><strong>Inputs:</strong> Bust ${payload.Bust_cm}cm · Gauge ${payload.Gauge_st}st/${payload.Gauge_row}row · ${payload.Ease_preference}${payload.Length_preference ? " · " + payload.Length_preference : ""}</p>
        <p><strong>Calculator checks:</strong> ${JSON.stringify(calcJson.checks)}</p>
        <p><strong>Validation warnings:</strong> ${JSON.stringify(validation.warnings || [])}</p>
      `,
      attachments: [
        {
          filename: patternFileName("TDCR", payload, calcJson.resume_ok === 1),
          content: pdfBase64,
        },
      ],
    });

    logger.log("TDCR Pipeline complete ✅");
    return { status: "success", runId: ctx.run.id };
  },
});

// ── TDCR Kids pipeline (product No 4, 2026-12-01) ─────────────────────
// Same shape as tdcrPipelineTask: calculator → checks → deterministic
// formatter (template tdcr_kids_pattern_template) → PDF → approval/auto-send
// → email. Differences:
//   - inputs are the child's measurements (spec: claude/tdcr_kids_spec.md);
//   - there is no kids validator yet (spec step 5), so the calculator's own
//     closure checks are the gate, and EVERY kids pattern is held for manual
//     approval (__holdReasons) until the validator exists;
//   - resume mode via the kids' correction form (Tally WJ5JaJ).
// Env: TDCR_KIDS_CALCULATOR_URL, TDCR_KIDS_CALCULATOR_API_KEY.
export const tdcrKidsPipelineTask = task({
  id: "tdcr-kids-pipeline",
  maxDuration: 1800,
  retry: { maxAttempts: 2 },

  run: async (payload: TdcrKidsPayload, { ctx }) => {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const adminEmail = process.env.ADMIN_EMAIL!;
    const fromEmail = process.env.FROM_EMAIL!;

    logger.log("TDCR Kids pipeline started", {
      chest: payload.Kids_chest_cm,
      age: payload.Kids_age,
      email: payload.email,
      runId: ctx.run.id,
    });

    const calcInput: any = {
      age: payload.Kids_age,
      chest_cm: payload.Kids_chest_cm,
      neck_cm: payload.Kids_neck_cm,
      head_cm: payload.Kids_head_cm,
      upper_arm_cm: payload.Kids_upper_arm_cm,
      wrist_cm: payload.Kids_wrist_cm,
      armhole_cm: payload.Kids_armhole_cm,
      body_length_cm: payload.Kids_body_length_cm,
      sleeve_length_cm: payload.Sleeve_length_cm,
      ease_cm: payload.Kids_ease_cm,
      room_to_grow: payload.Kids_room_to_grow,
      raglan_style: payload.Kids_raglan_style || "",
      gauge_sts: payload.Gauge_st,
      gauge_rows: payload.Gauge_row,
    };

    // ── Resume (kids' correction form) ──
    const resumeFields = [
      payload.Resume_rounds_worked, payload.Resume_sts_on_needle,
      payload.Resume_circ_cm, payload.Resume_depth_cm,
    ];
    const resumeCount = resumeFields.filter((v) => v !== undefined && v !== null).length;
    const isResume = resumeCount === 4;
    if (resumeCount > 0 && !isResume) {
      const msg = `Kids resume submission is incomplete: ${resumeCount} of 4 measurement fields supplied. Not processed.`;
      await sendAlert(resend, fromEmail, adminEmail, "TDCR Kids resume submission incomplete", msg, payload);
      return { status: "resume_incomplete", runId: ctx.run.id };
    }
    if (isResume) {
      calcInput.resume = {
        rounds_worked: payload.Resume_rounds_worked,
        sts_on_needle: payload.Resume_sts_on_needle,
        measured_circ_cm: payload.Resume_circ_cm,
        measured_depth_cm: payload.Resume_depth_cm,
      };
      if (payload.Resume_inc_rounds !== undefined && payload.Resume_inc_rounds !== null) {
        calcInput.resume.inc_rounds_worked = payload.Resume_inc_rounds;
      }
      logger.log("TDCR Kids resume request", { resume: calcInput.resume });
    }

    // ── Step 1: Calculator ────────────────────────────────────────
    // Deterministic: an error response is a real input problem, not a blip,
    // but a network failure is worth one more try.
    let calcJson: any;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const calcResult = await callWorker(
        process.env.TDCR_KIDS_CALCULATOR_URL!,
        process.env.TDCR_KIDS_CALCULATOR_API_KEY!,
        calcInput
      );
      const msg = calcResult.error || calcResult.data?.error;
      if (msg) {
        logger.error(`TDCR Kids Calculator attempt ${attempt} failed`, { msg });
        if (attempt === 2) {
          await sendAlert(resend, fromEmail, adminEmail, "TDCR Kids Calculator error", msg, payload);
          throw new Error(`TDCR Kids Calculator failed: ${msg}`);
        }
        continue;
      }
      calcJson = calcResult.data;
      break;
    }

    // ── Step 2: Calculator's own checks (kids validator still to come) ──
    if (calcJson.calculation_error) {
      await sendAlert(
        resend, fromEmail, adminEmail,
        "TDCR Kids calculation failed",
        `${calcJson.error_detail || "calculation_error"} (incompatibility: ${calcJson.incompatibility ?? "none"})`,
        payload
      );
      if (payload.email) {
        await resend.emails.send({
          from: fromEmail,
          to: [payload.email],
          subject: "Your knitting pattern — we're checking something",
          html: `<p>Thank you for your order. We noticed a small issue with the calculations and our team will review and send your pattern shortly.</p>`,
        });
      }
      return { status: "calculation_failed", detail: calcJson.error_detail, runId: ctx.run.id };
    }

    // ── Resume review gate (same rule as adult TDCR) ──────────────
    if (calcJson.resume_review_required === 1) {
      await resend.emails.send({
        from: fromEmail,
        to: [adminEmail],
        subject: `⚠️ TDCR Kids resume needs review — ${payload.email || "no email"} — ${calcJson.resume_reason}`,
        html: `
          <h2>Kids resume could not be solved automatically</h2>
          <p><strong>Run ID:</strong> ${ctx.run.id}</p>
          <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
          <p><strong>Reason code:</strong> ${calcJson.resume_reason}</p>
          <p><strong>What happened:</strong><br/>${calcJson.resume_detail}</p>
          <p>Reported: rounds ${payload.Resume_rounds_worked}, sts ${payload.Resume_sts_on_needle}, circumference ${payload.Resume_circ_cm} cm, depth ${payload.Resume_depth_cm} cm, increase rounds ${payload.Resume_inc_rounds ?? "not given"}</p>
          <p>No pattern was generated and nothing was sent to the customer.</p>
        `,
      });
      return { status: "resume_review", reason: calcJson.resume_reason, runId: ctx.run.id };
    }

    // ── Step 3: Formatter — deterministic, kids template ─────────
    const formatResult = await callWorker(
      process.env.BRIOCHE_FORMATTER_URL!,
      process.env.BRIOCHE_FORMATTER_API_KEY!,
      { calcJson, template_key: "tdcr_kids_pattern_template" }
    );
    if (formatResult.error || !formatResult.data?.ok) {
      const msg = formatResult.error || formatResult.data?.error || "Formatter returned ok:false";
      await sendAlert(resend, fromEmail, adminEmail, "TDCR Kids Formatter error", msg, payload);
      throw new Error(`TDCR Kids Formatter failed: ${msg}`);
    }
    const patternHtml = formatResult.data.html;
    logger.log("TDCR Kids Pattern HTML generated", { chars: patternHtml.length });

    // ── Step 3b: interactive web version (non-fatal) ──────────────
    await storePatternHtml(resend, fromEmail, adminEmail, patternHtml, payload);

    // ── Step 4: Calculation log ───────────────────────────────────
    const calcLog = [
      `Inputs: age ${calcJson.age}, chest ${calcJson.chest_cm} cm + ease ${calcJson.ease_cm} cm, neck ${calcJson.neck_in_cm}, head ${calcJson.head_cm}, upper arm ${calcJson.upper_arm_body_cm}, wrist ${calcJson.wrist_cm}, armhole ${calcJson.armhole_in_cm}, body ${calcJson.body_length_in_cm}, sleeve ${calcJson.sleeve_length_cm}, room to grow ${calcJson.room_to_grow ? "yes" : "no"}, gauge ${calcJson.Gauge_sts} x ${calcJson.Gauge_rows}`,
      `Neckband: cast-on ${calcJson.N_sts} sts (from neck ${calcJson.CO_from_neck}${calcJson.co_raised_for_head ? ", raised for head" : ""}), stretches to ${calcJson.neck_stretched_cm} cm (needs ${calcJson.head_needed_cm}); after increase ${calcJson.Y1_sts} sts`,
      `Short rows ${calcJson.sr_rows}; schedule ${calcJson.scenario}, raglan_pairs ${calcJson.raglan_pairs}, armhole ${calcJson.armhole_depth_cm} cm`,
      `Divide: UA ${calcJson.UA}, body ${calcJson.B_sts} sts, sleeve ${calcJson.SL_sts} sts`,
      `Sleeve: dec every ${calcJson.dec_every_nth_ordinal} x ${calcJson.dec_rounds}, cuff ${calcJson.CU_sts} sts (${calcJson.cuff_cm} cm), cuff rib ${calcJson.cuff_rib_total_cm} cm`,
      `Finished: chest ${calcJson.finished_chest_cm} cm, upper arm ${calcJson.finished_upper_arm_cm} cm, body ${calcJson.body_length_cm} cm, sleeve ${calcJson.sleeve_total_cm} cm`,
      `Checks: ${JSON.stringify(calcJson.checks || {})}`,
    ].join("\n");

    // ── Step 5: PDF ───────────────────────────────────────────────
    let pdfBuffer: ArrayBuffer;
    try {
      pdfBuffer = await htmlToPdf(patternHtml);
    } catch (e: any) {
      await sendAlert(resend, fromEmail, adminEmail, "TDCR Kids PDF generation failed", e.message, payload);
      throw e;
    }
    const pdfBase64 = bufferToBase64(pdfBuffer);

    // ── Step 6: Approval — always manual until the kids validator exists ──
    payload.__holdReasons = [
      ...(payload.__holdReasons || []),
      "TDCR Kids beta: no kids validator yet — every kids pattern is approved by hand",
    ];
    const approved = await waitForApproval(resend, fromEmail, pdfBase64, "TDCR_Kids", payload, ctx.run.id, calcLog);
    if (!approved) {
      logger.log("TDCR Kids pattern rejected — not sending to customer");
      return { status: "rejected", runId: ctx.run.id };
    }

    // ── Step 7: Send to customer ──────────────────────────────────
    const isResumeOut = calcJson.resume_ok === 1;
    if (payload.email) {
      await resend.emails.send({
        from: fromEmail,
        to: [payload.email],
        subject: isResumeOut
          ? "Your revised kids' knitting pattern 🧶"
          : "Your personalised kids' knitting pattern is ready 🧶",
        html: isResumeOut
          ? `
          <p>Hello,</p>
          <p>Thank you for sending your measurements. Your revised pattern is attached.</p>
          <p>It picks up from where you are — the yoke increase instructions replace
             the ones in your original pattern from this point on, and the sleeve
             section has been adjusted too. Everything you have already knitted stays
             as it is.</p>
          <p>Keep knitting at the same tension you have been using: the revised
             numbers are built around it.</p>
          <p>If anything is unclear, simply reply to this email.</p>
          <p>Happy knitting!</p>
        `
          : `
          <p>Hello,</p>
          <p>Thank you for your order. Your personalised kids' top-down raglan sweater pattern is attached as a PDF.</p>
          <p>If you have any questions, simply reply to this email.</p>
          <p>Happy knitting!</p>
        `,
        attachments: [{ filename: patternFileName("TDCR_Kids", payload, isResumeOut), content: pdfBase64 }],
      });
      logger.log("TDCR Kids Pattern PDF sent to customer", { to: payload.email });
    }

    // ── Step 8: Admin copy ────────────────────────────────────────
    if (metadata.get("outcome") !== "auto-sent") await resend.emails.send({
      from: fromEmail,
      to: [adminEmail],
      subject: `✅ TDCR Kids Pattern SENT — ${payload.email || "no email"} — Chest ${payload.Kids_chest_cm}cm, age ${payload.Kids_age}`,
      html: `
        <h2>TDCR Kids pattern sent</h2>
        <p><strong>Run ID:</strong> ${ctx.run.id}</p>
        <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
        <pre style="background:#f5f5f5;padding:12px">${calcLog}</pre>
      `,
      attachments: [{ filename: patternFileName("TDCR_Kids", payload, isResumeOut), content: pdfBase64 }],
    });

    logger.log("TDCR Kids Pipeline complete ✅");
    return { status: "success", runId: ctx.run.id };
  },
});

// briochePipelineTask -- add this to sis-pipeline-v5.ts, alongside
// sisPipelineTask / sisCardiganPipelineTask / tdcrPipelineTask.
//
// This is a corrected rewrite: an earlier draft guessed at helper-function
// signatures (waitForApproval, callWorker's return shape) that turned out
// to be wrong once I could see tdcrPipelineTask's actual code. This version
// matches it line-for-line in structure, adapted only where brioche
// genuinely differs. Nothing here redefines callWorker / htmlToPdf /
// waitForApproval / storePatternHtml / sendAlert / bufferToBase64 -- all
// reused exactly as they already exist in this file.
//
// Three genuine differences from tdcrPipelineTask:
//   1. neck_cm is fixed at 56cm -- not a Tally field, per the product
//      decision (funnel neck sized to head circumference / stretch, not
//      scaled to bust).
//   2. The formatter call is NOT /output1 on the shared LLM-based
//      FORMATTER_URL. It's a direct POST to our own brioche-formatter
//      Worker (plain deterministic substitution, no LLM), payload shape
//      { calcJson, template_key }, response shape { ok, html } or
//      { ok: false, error, missing }.
//   3. No /output23 calc-log call exists (that's the LLM formatter's
//      job, and brioche's formatter is deterministic substitution only).
//      calcLog is built inline instead, directly from calcJson -- a short,
//      guaranteed-accurate summary rather than an LLM-generated one, and
//      it costs no extra worker call.
//
// Known gap, stated plainly: sleeve_length_cm / body_length_cm don't exist
// in the calculator yet (the sections below the underarm divide aren't
// built). This task produces the yoke only -- neck through divide. Whether
// a yoke-only PDF is shippable now or should wait is a product decision,
// not something this code resolves either way.

const BRIOCHE_NECK_CM = 56; // fixed -- see product decision, not from Tally

export const briochePipelineTask = task({
  id: "brioche-pipeline",
  maxDuration: 1800,
  retry: { maxAttempts: 2 },

  run: async (payload: any, { ctx }) => {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const adminEmail = process.env.ADMIN_EMAIL!;
    const fromEmail = process.env.FROM_EMAIL!;

    logger.log("Brioche pipeline started", {
      bust: payload.Bust_cm,
      email: payload.email,
      runId: ctx.run.id,
    });

    // Translate Tally-format payload to brioche calculator format.
    const calcInput = {
      bust_cm: payload.Bust_cm,
      upper_arm_cm: payload.Upper_arm_cm,
      neck_cm: BRIOCHE_NECK_CM,
      armhole_cm: payload.Armhole_cm,
      body_length_cm: payload.Body_length_cm,
      sleeve_length_cm: payload.Sleeve_length_cm,
      gauge_sts: payload.Gauge_st,
      gauge_rows: payload.Gauge_row,
      fit: String(payload.Ease_preference ?? "").trim().toLowerCase(),
      // 2026-11-01: only used to prefill the checkpoint box's resume-form link.
      email: payload.email ?? "",
    };

    // ── Steps 1 & 2: Calculator + Validator (with retry) ──────────
    let calcJson: any;
    let validation: any;

    for (let attempt = 1; attempt <= 3; attempt++) {
      logger.log(`Brioche Calculator attempt ${attempt}...`);
      const calcResult = await callWorker(
        process.env.BRIOCHE_CALCULATOR_URL!,
        process.env.BRIOCHE_CALCULATOR_API_KEY!,
        calcInput
      );

      if (calcResult.error || calcResult.data?.error) {
        const msg = calcResult.error || calcResult.data?.error;
        logger.error(`Brioche Calculator attempt ${attempt} failed`, { msg });
        if (attempt === 3) {
          await sendAlert(resend, fromEmail, adminEmail, "Brioche Calculator error", msg, payload);
          throw new Error(`Brioche Calculator failed after 3 attempts: ${msg}`);
        }
        continue;
      }

      calcJson = calcResult.data;
      logger.log(`Brioche Calculator attempt ${attempt} complete`, {
        closure_checks: calcJson.closure_checks,
      });

      logger.log(`Brioche Validator attempt ${attempt}...`);
      const validatorResult = await callWorker(
        process.env.BRIOCHE_VALIDATOR_URL!,
        process.env.BRIOCHE_VALIDATOR_API_KEY!,
        calcJson
      );

      if (validatorResult.error) {
        await sendAlert(resend, fromEmail, adminEmail, "Brioche Validator error", validatorResult.error, payload);
        throw new Error(`Brioche Validator failed: ${validatorResult.error}`);
      }

      validation = validatorResult.data;
      logger.log(`Brioche Validator attempt ${attempt} complete`, {
        pass: validation.pass,
        failed: validation.failed,
      });

      if (validation.pass) {
        logger.log(`Brioche Validation passed on attempt ${attempt}`);
        break;
      }

      logger.warn(`Brioche Validation failed on attempt ${attempt}`, { failed: validation.failed });

      // Brioche calculator is deterministic -- retrying after a validation
      // failure won't change the output. Fail fast, same as TDCR.
      await sendAlert(
        resend, fromEmail, adminEmail,
        "Brioche Validation failed",
        `Failed checks:\n${JSON.stringify(validation.failed, null, 2)}`,
        payload
      );
      if (payload.email) {
        await resend.emails.send({
          from: fromEmail,
          to: [payload.email],
          subject: "Your knitting pattern — we're checking something",
          html: `<p>Thank you for your order. We noticed a small issue with the calculations and our team will review and send your pattern shortly.</p>`,
        });
      }
      return { status: "validation_failed", failed: validation.failed };
    }

    // ── Step 2b: Alert -- one-time increase on a marked sleeve rib ──
    // For some sizes a sleeve's one-time increase lands ON the rib that
    // carries M1/M2/M3/M4. The pattern still prints (template wording
    // adapts), but where the marker should sit afterwards isn't decided
    // yet -- so flag it to Yulia, non-blocking, before she approves.
    // 2026-11-09: cases 1 and 2 are now explained in the template ("Moving the
    // markers" box), so they no longer alert or hold. Anything else (case 3,
    // or an older calculator without onetime_marker_case) still does.
    if (calcJson.onetime_inc_on_marked_rib === 1 && ![1, 2].includes(Number(calcJson.onetime_marker_case))) {
      await sendAlert(
        resend, fromEmail, adminEmail,
        "Brioche: one-time increase on a marked sleeve rib",
        `Marker placement after the one-time increase needs checking before approval. ${calcJson.onetime_marked_rib_detail || ""}`,
        payload
      );
      // 2026-11-09: also hold this order for approval (auto-send guard).
      payload.__holdReasons = [...(payload.__holdReasons || []), "one-time increase on a marked sleeve rib (check marker placement)"];
    }

    // ── Step 3: Formatter — Pattern HTML ──────────────────────────
    // Direct call to our own deterministic formatter, not the shared
    // LLM-based FORMATTER_URL /output1. template_key must match whatever
    // key the brioche pattern template is actually stored under in
    // SIS_TEMPLATES KV -- adjust if it differs. Requires SIS_TEMPLATES
    // bound to the brioche-formatter Worker (Settings -> Bindings), a
    // separate manual step this code doesn't create.
    logger.log("Calling brioche-formatter...");
    const formatResult = await callWorker(
      process.env.BRIOCHE_FORMATTER_URL!,
      process.env.BRIOCHE_FORMATTER_API_KEY!,
      { calcJson, template_key: "brioche_pattern_template" }
    );

    if (formatResult.error || !formatResult.data?.ok) {
      // A MISSING VALUE error here means a template placeholder has no
      // matching calculator field -- a real bug, not a one-off input
      // problem, so it's alerted distinctly from a generic error.
      const msg = formatResult.error || formatResult.data?.error || "Formatter returned ok:false";
      await sendAlert(resend, fromEmail, adminEmail, "Brioche Formatter error", msg, payload);
      throw new Error(`Brioche Formatter failed: ${msg}`);
    }

    const patternHtml = formatResult.data.html;
    logger.log("Brioche Pattern HTML generated", { chars: patternHtml.length });

    // ── Step 3b: Store interactive web version (non-fatal) ────────
    const patternUrl = await storePatternHtml(resend, fromEmail, adminEmail, patternHtml, payload);

    // ── Step 4: Calculation log ────────────────────────────────────
    // No LLM formatter step exists to generate this (brioche's formatter
    // is plain substitution, not a model call), so it's built directly
    // from calcJson instead -- short, and guaranteed to match the actual
    // numbers since it's reading them, not summarising them.
    const calcLog = [
      `Cast-on: ${calcJson.total0_sts} sts (${calcJson.total0_ribs} ribs)`,
      `Neck: ${calcJson.total1_sts} sts (${calcJson.total1_ribs} ribs)`,
      `Blocks: ${calcJson.blocks_full} full + ${calcJson.blocks_light} light × ${calcJson.blocks_rows_each} rows`,
      `Chevron starts at block ${calcJson.chevron_start_block}, ${calcJson.chevron_repeats} repeats`,
      `Body-only cycles: ${calcJson.bodyonly_cycles}`,
      `Finished bust: ${calcJson.finished_bust_cm} cm (target ${calcJson.bust_cm + calcJson.ease_cm} cm)`,
      `Finished sleeve: ${calcJson.finished_sleeve_cm} cm`,
      `Closure checks: ${JSON.stringify(calcJson.closure_checks)}`,
      `Validation warnings: ${JSON.stringify(validation.warnings || [])}`,
      ...(calcJson.onetime_inc_on_marked_rib === 1 ? [`⚠ One-time increase on a marked sleeve rib -- check marker placement. ${calcJson.onetime_marked_rib_detail || ""}`] : []),
    ].join("\n");

    // ── Step 4b: Knitting simulator (2026-10-21) ─────────────────
    // Knits the finished pattern TEXT round by round (no access to the
    // calculator) and compares every stitch count / round number it can
    // re-derive with the printed one. Result goes into the approval email;
    // it never blocks the order on its own -- Yulia decides.
    let simLog = "";
    try {
      const sim = simulate(patternHtml);
      const bad = sim.failed.map((c: any) => `❌ ${c.what}: ${c.detail}`);
      const warn = sim.warnings.map((c: any) => `⚠ ${c.what}: ${c.detail}`);
      const nu = sim.notUnderstood.map((x: string) => `❓ not understood: ${x}`);
      simLog = sim.ok && warn.length === 0
        ? `Knitting simulator: ✅ all ${sim.checks.length} checks passed`
        : ["Knitting simulator: " + (sim.ok ? "✅ passed with warnings" : "❌ PROBLEMS FOUND"), ...bad, ...warn, ...nu].join("\n");
    } catch (e: any) {
      simLog = `Knitting simulator: ❓ crashed (${e.message}) -- check the PDF by hand`;
    }
    const calcLogWithSim = `${simLog}\n\n${calcLog}`;

    // ── Step 5: Convert pattern HTML → PDF ────────────────────────
    logger.log("Converting Brioche pattern to PDF...");
    let pdfBuffer: ArrayBuffer;
    try {
      pdfBuffer = await htmlToPdf(patternHtml);
    } catch (e: any) {
      await sendAlert(resend, fromEmail, adminEmail, "Brioche PDF generation failed", e.message, payload);
      throw e;
    }
    logger.log("Brioche PDF generated", { bytes: pdfBuffer.byteLength });

    const pdfBase64 = bufferToBase64(pdfBuffer);

    // ── Step 6/7: Approval gate — email Yulia, block until approved ──
    const approved = await waitForApproval(resend, fromEmail, pdfBase64, "Brioche", payload, ctx.run.id, calcLogWithSim);
    if (!approved) {
      logger.log("Brioche pattern rejected — not sending to customer");
      return { status: "rejected", runId: ctx.run.id };
    }

    // ── Step 8: Send pattern PDF to customer ──────────────────────
    if (payload.email) {
      await resend.emails.send({
        from: fromEmail,
        to: [payload.email],
        subject: "Your personalised knitting pattern is ready 🧶",
        html: `
          <p>Hello,</p>
          <p>Thank you for your order. Your personalised brioche pullover pattern is attached as a PDF.</p>
          <p>If you have any questions, simply reply to this email.</p>
          <p>Happy knitting!</p>
        `,
        attachments: [
          {
            filename: patternFileName("Brioche", payload),
            content: pdfBase64,
          },
        ],
      });
      logger.log("Brioche Pattern PDF sent to customer", { to: payload.email });
    }

    // ── Step 9: Send admin confirmation copy ──────────────────────
    // Auto-sent orders already produced the "✅ AUTO-SENT" copy (with PDF) — skip this duplicate.
    if (metadata.get("outcome") !== "auto-sent") await resend.emails.send({
      from: fromEmail,
      to: [adminEmail],
      subject: `✅ Brioche Pattern SENT — ${payload.email || "no email"} — Bust ${payload.Bust_cm}cm`,
      html: `
        <h2>Brioche Pattern sent successfully</h2>
        <p><strong>Run ID:</strong> ${ctx.run.id}</p>
        <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
        <p><strong>Inputs:</strong> Bust ${payload.Bust_cm}cm · Upper arm ${payload.Upper_arm_cm}cm · Armhole ${payload.Armhole_cm}cm · Gauge ${payload.Gauge_st}st/${payload.Gauge_row}row · ${payload.Ease_preference}</p>
        <p><strong>Closure checks:</strong> ${JSON.stringify(calcJson.closure_checks)}</p>
        <p><strong>Validation warnings:</strong> ${JSON.stringify(validation.warnings || [])}</p>
      `,
      attachments: [
        {
          filename: patternFileName("Brioche", payload),
          content: pdfBase64,
        },
      ],
    });

    logger.log("Brioche Pipeline complete ✅");
    return { status: "success", runId: ctx.run.id };
  },
});

// ── Tally webhook handler task ───────────────────────────────────────

export const tallyWebhookTask = task({
  id: "tally-webhook-handler",
  maxDuration: 30,

  run: async (payload: any) => {
    const tallyData = payload.payload || payload;
    logger.log("Raw fields", { f: JSON.stringify(tallyData.data?.fields?.map((f:any) => f.label)) });
    const fields = extractTallyFields(tallyData);

    if ("error" in fields) {
      logger.error("Failed to parse Tally payload", { error: fields.error });
      throw new Error(fields.error);
    }

    logger.log("Tally fields extracted", {
      bust: fields.Bust_cm || fields.bust_cm,
      ease: fields.Ease_preference || fields.ease_preference,
      construction: fields.construction_method,
      garment: fields.garment_type,
    });

    const isBrioche  = typeof fields.garment_type === 'string' && fields.garment_type.includes('brioche');
    const isTdcr     = isTdcrOrder(fields, isBrioche);
    const isCardigan = typeof fields.garment_type === 'string' && fields.garment_type.includes('cardigan');
    const isSacasis  = !isTdcr && !isCardigan && typeof fields.special_details === 'string' && fields.special_details.includes('sand cable');
    // Variant precedence: cardigan > sacasis > sis. Cardigan and sacasis
    // are mutually exclusive in V1 (no sand-cable cardigan yet).
    if (isCardigan) {
      fields.Variant = 'cardigan';
    } else if (isSacasis) {
      fields.Variant = 'sacasis';
    }

    // Routing: TDCR is its own pipeline (different construction).
    // Cardigan is its own pipeline (different shape, different formatter
    // template) but shares calculator + validator workers via Variant.
    // SIS pullover is the default.
    if (fields.product === 'tdcr_kids') {
      const handle = await tdcrKidsPipelineTask.trigger(fields);
      logger.log("TDCR Kids pipeline triggered", { runId: handle.id });
      return { status: "triggered", pipeline: "tdcr-kids", runId: handle.id };
    } else if (isBrioche) {
    const handle = await briochePipelineTask.trigger(fields);
    logger.log("Brioche pipeline triggered", { runId: handle.id });
    return { status: "triggered", pipeline: "brioche", runId: handle.id };
    } else if (isTdcr) {
      const handle = await tdcrPipelineTask.trigger(fields);
      logger.log("TDCR pipeline triggered", { runId: handle.id });
      return { status: "triggered", pipeline: "tdcr", runId: handle.id };
    } else if (isCardigan) {
      const handle = await sisCardiganPipelineTask.trigger(fields);
      logger.log("SIS-Cardigan pipeline triggered", { runId: handle.id });
      return { status: "triggered", pipeline: "sis-cardigan", runId: handle.id };
    } else {
      const handle = await sisPipelineTask.trigger(fields);
      logger.log("SIS pipeline triggered", { runId: handle.id });
      return { status: "triggered", pipeline: "sis", runId: handle.id };
    }
  },
});

// ── PDF file names (2026-11-09) ───────────────────────────────────────
// One descriptive name for both the approval preview and the customer copy,
// e.g. Knitpage_BriocheRaglan_92cm_20x45_relaxed.pdf, so orders with the same
// bust can be told apart at a glance.
const PDF_KIND: Record<string, string> = {
  SIS: "SetInSweater", Cardigan: "Cardigan", TDCR: "RoundNeckRaglan", Brioche: "BriocheRaglan",
  TDCR_Kids: "KidsRoundNeckRaglan",
};
function patternFileName(label: string, payload: any, revised = false): string {
  const clean = (v: any) => String(v ?? "").trim().replace(/[^A-Za-z0-9.]+/g, "");
  const parts = ["Knitpage", PDF_KIND[label] || clean(label)];
  if (clean(payload?.Bust_cm)) parts.push(`${clean(payload.Bust_cm)}cm`);
  if (clean(payload?.Gauge_st) || clean(payload?.Gauge_row)) parts.push(`${clean(payload?.Gauge_st)}x${clean(payload?.Gauge_row)}`);
  if (clean(payload?.Ease_preference)) parts.push(clean(payload.Ease_preference).toLowerCase());
  if (label === "TDCR" && clean(payload?.Length_preference)) parts.push(clean(payload.Length_preference).toLowerCase());
  if (revised) parts.push("revised");
  return parts.join("_") + ".pdf";
}

// ── Approval gate ─────────────────────────────────────────────────────
// Emails a preview PDF to Yulia with Approve / Reject buttons, then blocks
// the run until she clicks one (via the sis-approval worker completing the
// waitpoint token). Returns true if approved, false if rejected/timed out.

// ── Auto-send guards (2026-11-09) ────────────────────────────────────
// Patterns go to the customer automatically unless a guard trips; then
// the old approval email is used. Every auto-sent pattern is copied to
// Yulia (subject "✅ AUTO-SENT") for the daily review.
// Kill switch: set env AUTO_SEND=off in Trigger.dev to require approval
// for every order again.
async function emailDomainAcceptsMail(email: string): Promise<boolean> {
  const m = /^[^\s@]+@([^\s@]+\.[a-z]{2,})$/i.exec(String(email || "").trim());
  if (!m) return false;
  const domain = m[1].toLowerCase();
  try {
    const { resolveMx, resolve4 } = await import("node:dns/promises");
    const mx = await resolveMx(domain).catch(() => []);
    if (mx.length > 0) return true;
    const a = await resolve4(domain).catch(() => []);
    return a.length > 0;
  } catch {
    return false;
  }
}

async function autoSendHoldReasons(label: string, payload: any, calcLog: string | null): Promise<string[]> {
  const reasons: string[] = [...(Array.isArray(payload.__holdReasons) ? payload.__holdReasons : [])];
  const n = (x: any) => Number(x);
  if (!(await emailDomainAcceptsMail(payload.email))) reasons.push(`email looks invalid (${payload.email || "none"})`);
  const st = n(payload.Gauge_st), rw = n(payload.Gauge_row);
  if (label === "Brioche") {
    if (rw < 2 * st) reasons.push(`brioche rows ${rw} < 2 × sts ${st} (probably not doubled)`);
    const bust = n(payload.Bust_cm), ua = n(payload.Upper_arm_cm);
    if (bust && ua && ua / bust > 0.45) reasons.push(`upper arm ${ua} cm is large for bust ${bust} cm`);
    if (!String(calcLog || "").startsWith("Knitting simulator: ✅ all")) reasons.push("knitting simulator not all green");
  } else if (st && rw && rw < st) {
    reasons.push(`row gauge ${rw} < stitch gauge ${st}`);
  }
  if (n(payload.Sleeve_length_cm) > 52) reasons.push(`sleeve ${payload.Sleeve_length_cm} cm is long`);
  if (n(payload.Bust_cm) >= 150) reasons.push(`bust ${payload.Bust_cm} cm at the form maximum`);
  return reasons;
}

async function waitForApproval(
  resend: Resend,
  fromEmail: string,
  pdfBase64: string,
  label: string,
  payload: any,
  runId: string,
  calcLog: string | null
): Promise<boolean> {
  const autoSendOn = String(process.env.AUTO_SEND || "on").toLowerCase() !== "off";
  let reasons: string[] = [];
  try {
    reasons = await autoSendHoldReasons(label, payload, calcLog);
  } catch (e: any) {
    reasons = [`guard check crashed: ${e.message}`];
  }

  if (autoSendOn && reasons.length === 0) {
    try {
      await resend.emails.send({
        from: fromEmail,
        to: ["yulia@knitpage.com"],
        subject: `✅ AUTO-SENT — ${label} — ${payload.email || "no email"} — Bust ${payload.Bust_cm}cm`,
        html: `
          <h2>Pattern sent automatically (all guards passed)</h2>
          <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
          <p><strong>Inputs:</strong> Bust ${payload.Bust_cm}cm · Gauge ${payload.Gauge_st}st/${payload.Gauge_row}row · ${payload.Ease_preference}${payload.Length_preference ? " · " + payload.Length_preference : ""}</p>
          <p><strong>Run ID:</strong> ${runId}</p>
          <hr>
          <pre style="font-size:11px;background:#f5f5f5;padding:12px;white-space:pre-wrap">${calcLog || "not generated"}</pre>
        `,
        attachments: [{ filename: patternFileName(label, payload), content: pdfBase64 }],
      });
    } catch (e: any) {
      logger.warn("Auto-send review copy failed (non-fatal)", { err: e.message });
    }
    try { metadata.set("outcome", "auto-sent"); } catch {}
    logger.log("Auto-send: guards passed, sending without approval", { label, runId });
    return true;
  }
  logger.log("Auto-send: holding for approval", { autoSendOn, reasons });
  try { metadata.set("holdReasons", reasons.length ? reasons : ["auto-send is switched off"]); } catch {}

  const token = await wait.createToken({ timeout: "7d" });
  const base = process.env.APPROVAL_URL!;
  const approveUrl = `${base}/approve?tokenId=${token.id}&action=approve`;
  const rejectUrl = `${base}/approve?tokenId=${token.id}&action=reject`;

  await resend.emails.send({
    from: fromEmail,
    to: ["yulia@knitpage.com"],
    subject: `🔍 APPROVAL NEEDED — ${label} — ${payload.email || "no email"} — Bust ${payload.Bust_cm}cm`,
    html: `
      <h2>Pattern ready for approval</h2>
      <p style="background:#fff7ed;padding:8px"><strong>Held because:</strong> ${reasons.length ? reasons.join("; ") : "auto-send is switched off (AUTO_SEND=off)"}</p>
      <p><strong>Customer:</strong> ${payload.email || "no email"}</p>
      <p><strong>Inputs:</strong> Bust ${payload.Bust_cm}cm · Gauge ${payload.Gauge_st}st/${payload.Gauge_row}row · ${payload.Ease_preference}${payload.Length_preference ? " · " + payload.Length_preference : ""}</p>
      <p><strong>Run ID:</strong> ${runId}</p>
      <hr>
      <h3>Calculation Log</h3>
      <pre style="font-size:11px;background:#f5f5f5;padding:12px;white-space:pre-wrap">${calcLog || "not generated"}</pre>
      <p style="margin-top:24px">
        <a href="${approveUrl}" style="background:#16a34a;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;font-family:sans-serif">✅ Approve &amp; send to customer</a>
        &nbsp;&nbsp;
        <a href="${rejectUrl}" style="background:#dc2626;color:#fff;padding:12px 24px;text-decoration:none;border-radius:6px;font-family:sans-serif">✕ Reject</a>
      </p>
    `,
    attachments: [{ filename: patternFileName(label, payload), content: pdfBase64 }],
  });
  logger.log("Approval email sent", { to: "yulia@knitpage.com", tokenId: token.id });

  const result = await wait.forToken<{ action: string }>(token);
  const approved = result.ok && result.output?.action === "approve";
  logger.log("Approval resolved", { approved, tokenId: token.id });
  return approved;
}

// ── Interactive pattern store (Phase 1, Jul '26) ─────────────────────
// Stores pattern HTML in PREVIEW_KV via preview-api POST /api/pattern so
// it can be served at GET /p/{token}. NON-FATAL: on any failure we log,
// alert admin, return null, and the PDF/email flow continues unchanged.
// Env: PREVIEW_API_URL, PATTERN_WRITE_KEY (must match preview-api secret).

async function storePatternHtml(
  resend: Resend,
  fromEmail: string,
  adminEmail: string,
  patternHtml: string,
  payload: any
): Promise<string | null> {
  const token = crypto.randomUUID();
  try {
    const resp = await fetch(process.env.PREVIEW_API_URL! + "/api/pattern", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.PATTERN_WRITE_KEY!}`,
      },
      body: JSON.stringify({ token, html: patternHtml }),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`preview-api ${resp.status}: ${text.slice(0, 300)}`);
    }
    const url = process.env.PREVIEW_API_URL! + "/p/" + token;
    logger.log("Interactive pattern stored", { url });
    return url;
  } catch (e: any) {
    // No email any more (2026-11-14): known, harmless — the PDF is still sent.
    logger.warn("Pattern store failed (non-fatal)", { err: e.message });
    return null;
  }
}

// ── HTML → PDF ────────────────────────────────────────────────────────

async function htmlToPdf(html: string): Promise<ArrayBuffer> {
  const pdfWorkerUrl = process.env.PDF_WORKER_URL;
  const pdfApiKey   = process.env.PDF_WORKER_API_KEY || "";

  if (!pdfWorkerUrl) {
    throw new Error("PDF_WORKER_URL env var is not set");
  }

  // Client-side hard cap. Without this, a hung sis-pdf worker / Cloudflare
  // Browser Rendering call leaves this fetch() pending indefinitely — no
  // error, no timeout, the Trigger.dev run just sits there forever.
  // 120s gives headroom above the worker's own 60s/90s internal timeouts.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 120_000);

  let response: Response;
  try {
    response = await fetch(pdfWorkerUrl, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "X-API-Key": pdfApiKey,
      },
      body: html,
      signal: controller.signal,
    });
  } catch (e: any) {
    if (e.name === "AbortError") {
      throw new Error("PDF worker request timed out after 120s (client-side abort)");
    }
    throw new Error(`PDF worker request failed: ${e.message}`);
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`PDF worker failed: HTTP ${response.status}: ${err.slice(0, 300)}`);
  }

  return response.arrayBuffer();
}

// ── ArrayBuffer → base64 ──────────────────────────────────────────────

function bufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// ── Field extraction ──────────────────────────────────────────────────

// ── TDCR Kids form (2026-12-01) ──────────────────────────────────────
// Recognised by the Tally form id: the kids form has no garment question.
// Labels matched by keyword, like the resume questions below, so wording
// edits on the form don't silently break it.
export const KIDS_FORM_ID = "Qo52p1";

function extractKidsFields(payload: any): any {
  const fields: any[] = payload.data?.fields || [];
  const find = (...words: string[]) => fields.find((f) => {
    const l = String(f?.label || "").toLowerCase();
    return words.every((w) => l.includes(w));
  });
  const num = (...words: string[]) => {
    const f = find(...words);
    const v = f ? parseFloat(f.value) : NaN;
    return Number.isFinite(v) ? v : undefined;
  };
  const choice = (...words: string[]) => {
    const f = find(...words);
    if (!f) return undefined;
    const v = Array.isArray(f.value) ? f.value[0] : f.value;
    const opt = (f.options || []).find((o: any) => o.id === v);
    return opt ? String(opt.text).trim().toLowerCase() : undefined;
  };
  const emailField = fields.find((f) => f.type === "INPUT_EMAIL" || String(f.label || "").toLowerCase().includes("email"));
  const r: any = {
    product: "tdcr_kids",
    email: emailField?.value,
    Kids_age: num("age"),
    Kids_chest_cm: num("chest"),
    Kids_neck_cm: num("neck"),
    Kids_head_cm: num("head"),
    Kids_upper_arm_cm: num("upper arm"),
    Kids_wrist_cm: num("wrist"),
    Kids_armhole_cm: num("armhole"),
    Kids_body_length_cm: num("body length"),
    Sleeve_length_cm: num("sleeve length"),
    Kids_ease_cm: num("ease"),
    Kids_room_to_grow: choice("room to grow"),
    Gauge_st: num("stitches", "10 cm"),
    Gauge_row: num("rows", "10 cm"),
  };
  r.Bust_cm = r.Kids_chest_cm;
  for (const k of Object.keys(r)) {
    if (k === "email") continue;
    if (r[k] === undefined || r[k] === null || r[k] === "") {
      return { error: `Missing required kids field: ${k}` };
    }
  }
  // Optional (added 2 Dec 2026): raglan style — "Arches" switches on the arches variation.
  r.Kids_raglan_style = choice("raglan style") || "";
  return r;
}

// Kids' correction form (mid-yoke checkpoint, 2026-12-01). The original
// kids order arrives as HIDDEN fields named exactly as the prefilled link's
// query parameters (set by correctionFormUrl in tdcr-kids-calculator.js) —
// matched by exact name, not keyword: "neck" would also match "neckband" and
// "ease" would match "increase" in the measurement questions.
export const KIDS_CORRECTION_FORM_ID = "WJ5JaJ";

function extractKidsCorrectionFields(payload: any): any {
  const fields: any[] = payload.data?.fields || [];
  const byName = (name: string) => fields.find((f) => String(f?.label || "").trim().toLowerCase() === name);
  const num = (name: string) => { const f = byName(name); const v = f ? parseFloat(f.value) : NaN; return Number.isFinite(v) ? v : undefined; };
  const str = (name: string) => { const f = byName(name); return f && f.value != null ? String(f.value).trim().toLowerCase() : undefined; };
  const emailField = fields.find((f) => f.type === "INPUT_EMAIL" || String(f.label || "").toLowerCase().includes("email"));
  const r: any = {
    product: "tdcr_kids",
    email: emailField?.value,
    Kids_age: num("age"),
    Kids_chest_cm: num("chest"),
    Kids_neck_cm: num("neck"),
    Kids_head_cm: num("head"),
    Kids_upper_arm_cm: num("upper_arm"),
    Kids_wrist_cm: num("wrist"),
    Kids_armhole_cm: num("armhole"),
    Kids_body_length_cm: num("body_len"),
    Sleeve_length_cm: num("sleeve_len"),
    Kids_ease_cm: num("ease_cm"),
    Kids_room_to_grow: str("grow"),
    Gauge_st: num("gauge_st"),
    Gauge_row: num("gauge_row"),
  };
  r.Bust_cm = r.Kids_chest_cm;
  for (const k of Object.keys(r)) {
    if (k === "email") continue;
    if (r[k] === undefined || r[k] === null || r[k] === "") {
      return { error: `Kids correction: missing hidden field for ${k} (prefilled link incomplete?)` };
    }
  }
  // Optional hidden field (added 2 Dec 2026); older links have none.
  r.Kids_raglan_style = str("raglan_style") || "";
  // Same keyword rules as the adult resume questions (identical wording).
  const resumeRules: Array<{ key: string; needles: string[] }> = [
    { key: "Resume_inc_rounds",    needles: ["increase", "round"] },
    { key: "Resume_rounds_worked", needles: ["round", "worked"] },
    { key: "Resume_sts_on_needle", needles: ["stitch", "needle"] },
    { key: "Resume_circ_cm",       needles: ["circumference"] },
    { key: "Resume_depth_cm",      needles: ["depth"] },
  ];
  for (const field of fields) {
    const label = String(field.label || "").toLowerCase();
    if (!label) continue;
    for (const rule of resumeRules) {
      if (r[rule.key] !== undefined) continue;
      if (!rule.needles.every((n) => label.includes(n))) continue;
      const v = parseFloat(field.value);
      if (Number.isFinite(v)) r[rule.key] = v;
      break;
    }
  }
  return r;
}

export function extractTallyFields(payload: TallyWebhookPayload): any {
  if ((payload as any)?.data?.formId === KIDS_FORM_ID) return extractKidsFields(payload);
  if ((payload as any)?.data?.formId === KIDS_CORRECTION_FORM_ID) return extractKidsCorrectionFields(payload);
  try {
    const result: any = {};

    const emailField = payload.data?.fields?.find(
      (f) => f.type === "INPUT_EMAIL" || f.label?.toLowerCase().includes("email")
    );
    if (emailField) result.email = emailField.value;

    const fieldMap: Record<string, string> = {
      "Bust/chest measurement (cm)": "Bust_cm",
      "Stitches per 10 cm": "Gauge_st",
      "Rows per 10 cm": "Gauge_row",
      "Ease/fit preference": "Ease_preference",
      "Length preference": "Length_preference",
      "Front_neck_depth_for_V_cm": "Front_neck_depth_for_V_cm",
      "Sleeve_length_cm": "Sleeve_length_cm",
      "Body length (cm)": "Body_length_cm",
      "Body_length_cm": "Body_length_cm",
      "Upper_arm_cm": "Upper_arm_cm",
      "Armhole depth (cm)": "Armhole_cm",
      "Construction_method": "construction_method",
      "Special details": "special_details",
      "Garment_type": "garment_type",
      // ── Resume mode ──
      // On the resume form the order details (bust, gauge, ease, length,
      // sleeve, construction) arrive as HIDDEN fields, pre-filled from the
      // link Yulia sends the knitter. The knitter only answers the five
      // measurement questions below. This matters because the calculator is
      // stateless — it re-derives the original pattern from the original
      // inputs every time — so a mistyped gauge would silently produce a
      // revision of the wrong sweater.
      // Hidden fields on the resume form carry the original order. Their
      // names are the URL query parameters in the prefilled link.
      "bust": "Bust_cm",
      "gauge_st": "Gauge_st",
      "gauge_row": "Gauge_row",
      "ease": "Ease_preference",
      "length_pref": "Length_preference",
      "sleeve_len": "Sleeve_length_cm",
      "construction": "construction_method",
      // Arches variation (26 Dec 2026): order-form question + correction-form hidden field.
      "Raglan style": "Raglan_style",
      "raglan_style": "Raglan_style",
    };

    const numericFields = new Set([
      "Bust_cm", "Gauge_st", "Gauge_row",
      "Front_neck_depth_for_V_cm", "Sleeve_length_cm", "Upper_arm_cm", "Armhole_cm", "Body_length_cm",
      // Resume measurements must be numbers: the completeness check in
      // tdcrPipelineTask counts non-empty fields, and a stray string would
      // pass that count but fail inside the calculator.
      "Resume_rounds_worked", "Resume_sts_on_needle",
      "Resume_circ_cm", "Resume_depth_cm", "Resume_inc_rounds",
    ]);

    for (const field of payload.data?.fields || []) {
      const key = fieldMap[field.label];
      if (!key) continue;
      let val = field.value;
      if (Array.isArray(val) && field.options) {
        const matched = field.options.find((o: any) => o.id === val[0]);
        val = matched ? matched.text : val[0];
      }
      if (typeof val === "string") val = val.trim().toLowerCase();
      if (numericFields.has(key)) val = parseFloat(val);
      result[key] = val;
    }

    // ── Resume questions: keyword matching ──
    // These five are matched on distinctive keywords rather than the exact
    // question text. The wording is knitter-facing and will get edited for
    // clarity; an exact-string map would break silently every time it is,
    // and the failure would look like "the resume form stopped working"
    // rather than "someone fixed a typo". Order matters: the first rule
    // whose keywords all appear wins, so the more specific rules come first.
    const resumeRules: Array<{ key: string; needles: string[] }> = [
      { key: "Resume_inc_rounds",    needles: ["increase", "round"] },
      { key: "Resume_rounds_worked", needles: ["round", "worked"] },
      { key: "Resume_sts_on_needle", needles: ["stitch", "needle"] },
      { key: "Resume_circ_cm",       needles: ["circumference"] },
      { key: "Resume_depth_cm",      needles: ["depth"] },
    ];
    for (const field of payload.data?.fields || []) {
      const label = (field.label || "").toLowerCase();
      if (!label) continue;
      for (const rule of resumeRules) {
        if (result[rule.key] !== undefined) continue;   // already matched
        if (!rule.needles.every((n) => label.includes(n))) continue;
        const num = parseFloat(field.value);
        if (Number.isFinite(num)) result[rule.key] = num;
        break;
      }
    }

    const isBrioche = typeof result.garment_type === 'string' && result.garment_type.includes('brioche');
    const isTdcr = isTdcrOrder(result, isBrioche);

    const required = isBrioche
      ? ["Bust_cm", "Gauge_st", "Gauge_row", "Ease_preference", "Upper_arm_cm", "Armhole_cm", "Body_length_cm", "Sleeve_length_cm"]
      : isTdcr
      ? ["Bust_cm", "Gauge_st", "Gauge_row", "Ease_preference", "Length_preference",
         "Sleeve_length_cm"]
      : ["Bust_cm", "Gauge_st", "Gauge_row", "Ease_preference", "Length_preference",
         "Front_neck_depth_for_V_cm", "Sleeve_length_cm"];

    for (const r of required) {
      if (result[r] === undefined || result[r] === null || result[r] === "" || Number.isNaN(result[r])) {
        return { error: `Missing required field: ${r}` };
      }
    }

    return result;
  } catch (e: any) {
    return { error: `Field extraction failed: ${e.message}` };
  }
}

// ── Worker caller ─────────────────────────────────────────────────────

async function callWorker(url: string, apiKey: string, body: object) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "X-API-Key": apiKey,
      },
      body: JSON.stringify(body),
    });

    const text = await response.text();

    if (!response.ok) {
      return { error: `HTTP ${response.status}: ${text.slice(0, 500)}` };
    }

    try {
      return { data: JSON.parse(text) };
    } catch {
      return { data: { output1: text } };
    }
  } catch (e: any) {
    return { error: e.message };
  }
}

// ── Admin alert ───────────────────────────────────────────────────────

async function sendAlert(
  resend: Resend,
  from: string,
  to: string,
  title: string,
  detail: string,
  inputs: object
) {
  try { metadata.append("alerts", title); } catch {}
  await resend.emails.send({
    from,
    to: [to],
    subject: `Pipeline Alert: ${title}`,
    html: `
      <h2>Pipeline Alert: ${title}</h2>
      <p><strong>Detail:</strong> ${detail}</p>
      <h3>Inputs</h3>
      <pre style="background:#f5f5f5;padding:12px">${JSON.stringify(inputs, null, 2)}</pre>
    `,
  });
}
