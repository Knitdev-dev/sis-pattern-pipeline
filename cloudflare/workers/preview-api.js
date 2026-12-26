/**
 * preview-api — LIVE version (Cloudflare Worker `preview-api`)
 *
 * 2026-12-01: TDCR Kids (product No 4). Submissions from the kids' Tally
 * form (formId Qo52p1, "Create your kids' sweater pattern") are parsed by
 * parseKidsFields() — the kids form has its own questions (child's chest,
 * neck, head, upper arm, wrist, sweater armhole/body/sleeve, ease in cm,
 * room to grow, age) and none of the adult dropdowns, so the adult parser
 * would throw and the preview would 500. Kids responses carry
 * inputs.product = "tdcr_kids" and image.construction = "TDCR_KIDS".
 * Adult handling is unchanged.
 * 2026-10-23: TDCR orders whose garment option contains "raglan" no longer
 * need Construction_method (it is hidden in Tally now) — they failed with
 * "Could not load preview" (parse error 500). Same rule as the pipeline.
 * 2026-10-13: this file = the code actually running on Cloudflare, pulled
 * with workers_get_worker_code, plus one change: GET /api/preview now also
 * returns inputs.body_length_cm (Tally "Body length (cm)" / "Body_length_cm")
 * so the preview page can show every measurement the calculators use.
 * NOTE: the project file `preview-api-v5.js` is a DIFFERENT, never-deployed
 * line (adds POST /api/pattern + GET /p/:token for the interactive web
 * pattern, but has no brioche handling). Edit THIS file for the live Worker.
 *
 * Read + write Worker for the preview flow. Adds POST /api/confirm to v1.
 *
 * URL: https://preview-api.yulia-rovchak.workers.dev
 *
 * ── Endpoints ──────────────────────────────────────────────────────
 *   GET  /api/preview?id=<submissionId>
 *     200 { ...summary }   → key found (consumed flag inside)
 *     404 { error: "..." } → key missing or expired
 *     400 → bad query
 *
 *   POST /api/confirm
 *     Body: { "id": "<submissionId>" }
 *     200 { ok: true, consumed: false, triggered: true } → first confirm: pipeline fired
 *     200 { ok: true, consumed: true,  triggered: false } → already confirmed (refresh-safe)
 *     404 → key missing or expired (page should ask customer to re-submit Tally form)
 *     400 → malformed body
 *     502 → Trigger.dev call failed (KV NOT mutated, customer can retry)
 *
 * ── Confirm semantics ──────────────────────────────────────────────
 * State A: key exists, not consumed
 *   1. Fire tally-webhook-handler (POST to api.trigger.dev with full body)
 *   2. If Trigger.dev returned 2xx: re-write KV with body._consumed = true
 *      and extend TTL to 24h (so refresh-after-confirm shows "on its way"
 *      for a useful window, not 10 minutes).
 *   3. Return triggered:true.
 *
 * State B: key exists, already consumed
 *   Return triggered:false. The page treats this as success and shows
 *   the same "your pattern is on its way" message. Safe under refresh,
 *   double-click, tab-reopen.
 *
 * State C: key missing
 *   Return 404. The page surfaces a "session expired" message and
 *   prompts a re-submit. This is also what a malicious id-guess hits.
 *
 * ── Why we mutate KV only after Trigger.dev succeeds ───────────────
 * If we marked the key consumed first and then the Trigger.dev call
 * failed, the customer would be stuck: refresh shows "on its way" but
 * no pattern is ever generated. Order is: fire pipeline first, mark
 * consumed second. On Trigger.dev failure, the key stays non-consumed
 * and the customer can hit Confirm again (which is the right behaviour
 * — they want their pattern, and the pipeline is idempotent at the
 * Trigger.dev level: each call creates a new run).
 *
 * Trade-off: if Trigger.dev returns 2xx but our KV write THEN fails,
 * a refresh would re-fire the pipeline and the customer would get
 * two patterns. We accept this rare double-send as the lesser evil
 * vs the "stuck consumed" failure mode above.
 *
 * ── Bindings / env ─────────────────────────────────────────────────
 *   - PREVIEW_KV     : KV namespace (same one tally-receiver writes to)
 *   - TRIGGER_API_KEY : secret, same value as on tally-receiver before
 *                       it was stripped — must be added to this Worker.
 */

// ── Config ───────────────────────────────────────────────────────────

const ALLOWED_ORIGINS = [
  "https://preview-knitpage.pages.dev",
  "https://preview.knitpage.com",
  // Dev-only — remove before going to production:
  "http://localhost:3000",
  "http://localhost:5173",
];

const TRIGGER_URL =
  "https://api.trigger.dev/api/v1/tasks/tally-webhook-handler/trigger";

const CONSUMED_TTL_SECONDS = 60 * 60 * 24; // 24h after confirm

// Tally form ids. Kids orders come only from this form.
const KIDS_FORM_ID = "Qo52p1";

// ── Worker entry ─────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const corsHeaders = buildCorsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, "");

    // ── Route ──────────────────────────────────────────────────
    if (path === "/api/preview" && request.method === "GET") {
      return handlePreview(request, env, corsHeaders);
    }

    if (path === "/api/confirm" && request.method === "POST") {
      return handleConfirm(request, env, corsHeaders);
    }

    if (path === "/api/preview" || path === "/api/confirm") {
      return json({ error: "Method not allowed" }, 405, corsHeaders);
    }

    return json({ error: "Not found" }, 404, corsHeaders);
  },
};

// ── /api/preview ─────────────────────────────────────────────────────

async function handlePreview(request, env, corsHeaders) {
  const url = new URL(request.url);
  const submissionId = url.searchParams.get("id");

  if (!submissionId || !/^[A-Za-z0-9_-]{1,64}$/.test(submissionId)) {
    return json({ error: "Missing or malformed id" }, 400, corsHeaders);
  }

  const stored = await readSubmission(env, submissionId);
  if (stored.kind === "kv_error") {
    return json({ error: "Storage error" }, 500, corsHeaders);
  }
  if (stored.kind === "missing") {
    return json({ error: "Submission not found" }, 404, corsHeaders);
  }
  if (stored.kind === "corrupt") {
    return json({ error: "Storage corruption" }, 500, corsHeaders);
  }

  // ── TDCR Kids: own form, own parser ─────────────────────────
  if (isKidsSubmission(stored.body)) {
    let k;
    try {
      k = parseKidsFields(stored.body);
    } catch (err) {
      console.error("preview-api: kids parse failed", {
        submissionId,
        err: String(err),
      });
      return json({ error: "Could not parse submission" }, 500, corsHeaders);
    }
    return json(
      {
        submissionId,
        consumed: stored.body._consumed === true,
        inputs: {
          product: "tdcr_kids",
          garment_type: "kids' top-down raglan sweater",
          age: k.age,
          chest_cm: k.chest_cm,
          neck_cm: k.neck_cm,
          head_cm: k.head_cm,
          upper_arm_cm: k.upper_arm_cm,
          wrist_cm: k.wrist_cm,
          armhole_cm: k.armhole_cm,
          body_length_cm: k.body_length_cm,
          sleeve_length_cm: k.sleeve_length_cm,
          ease_cm: k.ease_cm,
          room_to_grow: k.room_to_grow,
          raglan_style: k.raglan_style,
          gauge_st: k.gauge_st,
          gauge_row: k.gauge_row,
        },
        image: {
          construction: "TDCR_KIDS",
          variant: "plain",
          size: null,
          ease: null,
          length: null,
        },
      },
      200,
      corsHeaders
    );
  }

  // stored.kind === "ok"
  let parsed;
  try {
    parsed = parseTallyFields(stored.body);
  } catch (err) {
    console.error("preview-api: parse failed", {
      submissionId,
      err: String(err),
    });
    return json({ error: "Could not parse submission" }, 500, corsHeaders);
  }

  // Precedence: cardigan > tdcr > sacasis > plain SIS.
  // Cardigan is detected from garment_type (the "What would you like to
  // make?" dropdown). It overrides construction because cardigan
  // submissions may have no Construction_method (Tally hides it).
  // Null-safe access on parsed.construction — cardigan submissions
  // legitimately have it as null.
  const isCardigan =
    typeof parsed.garment_type === "string"
    && parsed.garment_type.includes("cardigan");
  const isBrioche = !isCardigan
    && typeof parsed.garment_type === "string"
    && parsed.garment_type.includes("brioche");
  // TDCR = construction answer OR garment option containing "raglan"
  // (same rule as isTdcrOrder in sis-pipeline.ts; 2026-10-23 — the Tally
  // garment question now offers "top-down raglan sweater" and
  // Construction_method is hidden, so it arrives empty).
  const isTdcr = !isCardigan && !isBrioche
    && ((typeof parsed.construction === "string"
         && parsed.construction.toLowerCase().includes("top down"))
        || (typeof parsed.garment_type === "string"
            && parsed.garment_type.includes("raglan")));
  const isSacasis = !isCardigan && !isBrioche && !isTdcr
    && typeof parsed.special_details === "string"
    && parsed.special_details.includes("sand cable");

  return json(
    {
      submissionId,
      consumed: stored.body._consumed === true,
      inputs: {
        bust_cm: parsed.bust_cm,
        gauge_st: parsed.gauge_st,
        gauge_row: parsed.gauge_row,
        sleeve_length_cm: parsed.sleeve_length_cm,
        upper_arm_cm: parsed.upper_arm_cm,
        armhole_cm: parsed.armhole_cm,
        body_length_cm: parsed.body_length_cm,
        v_neck_depth_cm: parsed.v_neck_depth_cm,
        ease: parsed.ease,
        length: parsed.length,
        construction: parsed.construction,
        garment_type: parsed.garment_type,
        raglan_style: parsed.raglan_style || null,
      },
      image: {
        construction: isCardigan
          ? "CARDIGAN"
          : isBrioche
            ? "BRIOCHE"
            : isTdcr
              ? "TDCR"
              : isSacasis
                ? "SACASIS"
                : "SIS",
        variant: isSacasis ? "sacasis" : "plain",
        size: bustToSizeBracket(parsed.bust_cm),
        ease: parsed.ease,
        length: isBrioche ? null : parsed.length,
      },
    },
    200,
    corsHeaders
  );
}

// ── /api/confirm ─────────────────────────────────────────────────────

async function handleConfirm(request, env, corsHeaders) {
  let reqBody;
  try {
    reqBody = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400, corsHeaders);
  }

  const submissionId = reqBody?.id;
  if (
    typeof submissionId !== "string" ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(submissionId)
  ) {
    return json({ error: "Missing or malformed id" }, 400, corsHeaders);
  }

  const stored = await readSubmission(env, submissionId);
  if (stored.kind === "kv_error") {
    return json({ error: "Storage error" }, 500, corsHeaders);
  }
  if (stored.kind === "missing") {
    return json(
      { error: "Submission not found or expired" },
      404,
      corsHeaders
    );
  }
  if (stored.kind === "corrupt") {
    return json({ error: "Storage corruption" }, 500, corsHeaders);
  }

  const body = stored.body;

  // ── State B: already consumed → idempotent success ─────────
  if (body._consumed === true) {
    console.log("preview-api: confirm idempotent (already consumed)", {
      submissionId,
    });
    return json(
      { ok: true, consumed: true, triggered: false },
      200,
      corsHeaders
    );
  }

  // ── State A: fresh confirm → fire Trigger.dev ──────────────
  // Pass the original body shape v1 receiver sent: { payload: <full body> }.
  // tally-webhook-handler in Trigger.dev expects this exact wrapper.
  let triggerOk = false;
  let triggerStatus = 0;
  try {
    const resp = await fetch(TRIGGER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.TRIGGER_API_KEY}`,
      },
      body: JSON.stringify({ payload: stripConsumedFlag(body) }),
    });
    triggerStatus = resp.status;
    triggerOk = resp.ok; // 2xx
    if (!triggerOk) {
      const text = await resp.text().catch(() => "");
      console.error("preview-api: Trigger.dev non-2xx", {
        submissionId,
        status: resp.status,
        body: text.slice(0, 500),
      });
    }
  } catch (err) {
    console.error("preview-api: Trigger.dev fetch threw", {
      submissionId,
      err: String(err),
    });
  }

  if (!triggerOk) {
    // KV intentionally NOT mutated. Customer can hit Confirm again.
    return json(
      {
        error: "Pipeline trigger failed, please retry",
        upstream_status: triggerStatus || null,
      },
      502,
      corsHeaders
    );
  }

  // ── Mark consumed in KV ────────────────────────────────────
  // Re-write the same body with _consumed flag added, fresh 24h TTL.
  // If THIS write fails (rare), customer who refreshes might re-fire
  // pipeline once. Documented trade-off (see top-of-file comment).
  const consumedBody = { ...body, _consumed: true, _consumedAt: new Date().toISOString() };
  try {
    await env.PREVIEW_KV.put(
      `submission:${submissionId}`,
      JSON.stringify(consumedBody),
      { expirationTtl: CONSUMED_TTL_SECONDS }
    );
  } catch (err) {
    console.error("preview-api: post-trigger KV mark failed", {
      submissionId,
      err: String(err),
    });
    // Pipeline already fired. Returning success because customer's
    // pattern IS on its way; the only downside is refresh might
    // double-fire. Logged loudly so you can spot it in Worker logs.
  }

  console.log("preview-api: confirm fired pipeline", { submissionId });
  return json(
    { ok: true, consumed: false, triggered: true },
    200,
    corsHeaders
  );
}

// ── KV helpers ───────────────────────────────────────────────────────

async function readSubmission(env, submissionId) {
  const key = `submission:${submissionId}`;
  let raw;
  try {
    raw = await env.PREVIEW_KV.get(key);
  } catch (err) {
    console.error("preview-api: KV get failed", { key, err: String(err) });
    return { kind: "kv_error" };
  }
  if (raw === null) return { kind: "missing" };
  try {
    return { kind: "ok", body: JSON.parse(raw) };
  } catch {
    console.error("preview-api: KV value not JSON", { key });
    return { kind: "corrupt" };
  }
}

function stripConsumedFlag(body) {
  // Trigger.dev / tally-webhook-handler shouldn't see our internal
  // bookkeeping fields. Strip before forwarding.
  const { _consumed, _consumedAt, ...rest } = body;
  return rest;
}

// ── Bracketing ───────────────────────────────────────────────────────

function bustToSizeBracket(bust_cm) {
  if (bust_cm <= 94)  return "M";
  if (bust_cm <= 119) return "L";
  return "3XL";
}

// ── TDCR Kids parsing (2026-12-01) ──────────────────────────────────
// Kids orders are recognised by the Tally form id, not by an answer: the
// kids form has no garment question. Labels are matched by keyword (like
// extractTallyFields), so small wording edits on the form don't break it.

function isKidsSubmission(body) {
  return body?.data?.formId === KIDS_FORM_ID;
}

function parseKidsFields(body) {
  const fields = body?.data?.fields;
  if (!Array.isArray(fields)) {
    throw new Error("body.data.fields missing or not an array");
  }
  const find = (...words) => fields.find((f) => {
    const l = String(f?.label || "").toLowerCase();
    return words.every((w) => l.includes(w));
  });
  const num = (...words) => {
    const f = find(...words);
    return f && typeof f.value === "number" ? f.value : null;
  };
  const choice = (...words) => {
    const f = find(...words);
    if (!f) return null;
    const v = Array.isArray(f.value) ? f.value[0] : f.value;
    const opt = (f.options || []).find((o) => o.id === v);
    return opt ? opt.text.toLowerCase().trim() : null;
  };

  const k = {
    age:              num("age"),
    chest_cm:         num("chest"),
    neck_cm:          num("neck"),
    head_cm:          num("head"),
    upper_arm_cm:     num("upper arm"),
    wrist_cm:         num("wrist"),
    armhole_cm:       num("armhole"),
    body_length_cm:   num("body length"),
    sleeve_length_cm: num("sleeve length"),
    ease_cm:          num("ease"),
    gauge_st:         num("stitches", "10 cm"),
    gauge_row:        num("rows", "10 cm"),
    room_to_grow:     choice("room to grow"),
  };
  const missing = Object.entries(k)
    .filter(([key, v]) => v === null || v === undefined)
    .map(([key]) => key);
  if (missing.length) {
    throw new Error("Missing kids field(s): " + missing.join(", "));
  }
  k.raglan_style = choice("raglan style") || null;   // optional (2 Dec 2026)
  return k;
}

// ── Tally field parsing ─────────────────────────────────────────────
// Mirror of extractTallyFields (sis-pipeline.ts), trimmed to preview's needs.

function parseTallyFields(body) {
  const fields = body?.data?.fields;
  if (!Array.isArray(fields)) {
    throw new Error("body.data.fields missing or not an array");
  }

  const byLabel = {};
  for (const f of fields) {
    byLabel[f.label] = f;
  }

  const num = (label) => {
    const f = byLabel[label];
    if (!f) return null;
    return typeof f.value === "number" ? f.value : null;
  };

  const dropdown = (label) => {
    const f = byLabel[label];
    if (!f) return null;
    const value = Array.isArray(f.value) ? f.value[0] : f.value;
    const opt = (f.options || []).find((o) => o.id === value);
    return opt ? opt.text.toLowerCase().trim() : null;
  };

  const bust_cm   = num("Bust/chest measurement (cm)");
  const gauge_st  = num("Stitches per 10 cm");
  const gauge_row = num("Rows per 10 cm");
  const sleeve_length_cm = num("Sleeve_length_cm");
  const upper_arm_cm     = num("Upper_arm_cm");
  const armhole_cm       = num("Armhole depth (cm)");
  // Same two labels sis-pipeline.ts extractTallyFields accepts (2026-10-13)
  const body_length_cm   = num("Body length (cm)") ?? num("Body_length_cm");
  const v_neck_depth_cm  = num("Front_neck_depth_for_V_cm");

  const ease   = dropdown("Ease/fit preference");
  const length = dropdown("Length preference");
  // Arches variation for the adult raglan (26 Dec 2026), optional.
  const raglan_style = dropdown("Raglan style");

  const constructionField = byLabel["Construction_method"];
  let construction = null;
  if (constructionField) {
    const value = Array.isArray(constructionField.value)
      ? constructionField.value[0]
      : constructionField.value;
    const opt = (constructionField.options || []).find((o) => o.id === value);
    construction = opt ? opt.text : null;
  }
// Special details — optional, used to detect SaCaSIS variant
  const specialDetailsField = byLabel["Special details"];
  let special_details = null;
  if (specialDetailsField) {
    const v = Array.isArray(specialDetailsField.value)
      ? specialDetailsField.value[0]
      : specialDetailsField.value;
    const opt = (specialDetailsField.options || []).find((o) => o.id === v);
    special_details = opt ? opt.text.toLowerCase() : null;
  }
  // ── Garment type ─────────────────────────────────────────────────
  // Tally label is "What would you like to make?" with options like
  // "sweater" and "cardigan (set-in sleeve, V-neck)". Cardigan
  // submissions don't require Construction_method — the construction is
  // implied by the garment_type. Try both label variants for robustness
  // against Tally form renames.
  const garmentTypeField =
    byLabel["What would you like to make?"] || byLabel["Garment_type"];
  let garment_type = null;
  if (garmentTypeField) {
    const v = Array.isArray(garmentTypeField.value)
      ? garmentTypeField.value[0]
      : garmentTypeField.value;
    const opt = (garmentTypeField.options || []).find((o) => o.id === v);
    garment_type = opt ? opt.text.toLowerCase() : null;
  }
  const isCardiganSubmission =
    typeof garment_type === "string" && garment_type.includes("cardigan");
  const isBriocheSubmission =
    typeof garment_type === "string" && garment_type.includes("brioche");
  const isRaglanSubmission =
    typeof garment_type === "string" && garment_type.includes("raglan");

  if (
    bust_cm === null || gauge_st === null || gauge_row === null ||
    !ease ||
    (!isBriocheSubmission && !length) ||
    (!isBriocheSubmission && !construction && !isCardiganSubmission && !isRaglanSubmission)
  ) {
    throw new Error(
      `Missing required field(s): bust=${bust_cm} gauge_st=${gauge_st} ` +
      `gauge_row=${gauge_row} ease=${ease} length=${length} ` +
      `construction=${construction} garment_type=${garment_type}`
    );
  }

  return {
    bust_cm, gauge_st, gauge_row,
    sleeve_length_cm, upper_arm_cm, armhole_cm, body_length_cm,
    v_neck_depth_cm,
    ease, length, construction,
    special_details,
    garment_type,
    raglan_style,
  };
}

// ── HTTP helpers ─────────────────────────────────────────────────────

function buildCorsHeaders(origin) {
  const allowed = origin && ALLOWED_ORIGINS.includes(origin) ? origin : "";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders,
    },
  });
}
