// brioche-calculator.js — Cloudflare Worker — v2.0
//
// Gauge-driven calculator for a top-down circular brioche raglan sweater
// (funnel neck, chevron front, motif sleeve). Sister project to the TDCR
// pipeline; same architecture (this file owns all calculation + rendering).
//
// All counts are in RIBS (1 rib = 2 sts); all parity is rib-parity.
//
// v2.0 solves the yoke as an explicit stage chain (neck -> one-time increase
// -> full blocks -> light block -> body-only increase -> raglan-rib
// reclassification -> underarm cast-on / final), with front/sleeve balance
// computed per-garment from its own bust/sleeve targets (desired_gap) rather
// than a fixed proportion borrowed from one sample. UA is chosen for sleeve
// fit only; body-only increases (stage 5, mid-panel, pre-divide) absorb
// whatever bust residual is left over. Known trade-off: the No2 anchor's
// rib-level match loosened (preraglan/Y4 now ~3 ribs off vs ~2 in v1) in
// exchange for a large accuracy gain on off-center gauges/proportions
// (see HARNESS cases B, C). Accepted.
//
// 2026-11-01: MID-YOKE CHECKPOINT (step 2 of the brioche revised-pattern
// project). After chk_block = round(blocks_full / 2) full raglan increases
// the knitter stops (last round of that block, a BRP round), blocks, and
// measures circumference + depth (from the one-time increase round). New
// fields: has_checkpoint, chk_block, chk_block_round, chk_rounds_from_onetime,
// chk_ribs, chk_sts, chk_circ_cm, chk_depth_cm, chk_in_chevron,
// checkpoint_html, chk_resume_link, prechevronK_checkpoint,
// chevronrowN_checkpoint. No checkpoint when blocks_full < CHK_MIN_BLOCKS.
// The box links to a Tally resume form prefilled (hidden fields) with this
// order's inputs + email; until BRIOCHE_RESUME_FORM_URL is set it falls back
// to "email yulia@knitpage.com". New optional input: email.
// 2026-10-15: new field plain_raglan_label ("Raglan Increase 1" /
// "Raglan Increases 1 – N") for the template heading + table divider
// (was "Raglan Increases 1 – 1" when only one plain raglan increase).
// 2026-10-13 (b): Rib Counts table -- Body-Only Increases row now carries
// the rib counts after that round (was blank). Only valid while
// bodyonly_cycles <= 1 -- see WARNING at the rib-count loop.
// 2026-10-13: neck plain rounds now run to onetime_rows (no phantom marker
// round), so the one-time increase lands exactly FUNNEL/ONETIME depth (8 cm) from CO.
// 2026-10-12: body_length_cm is now read as MID-BACK below the funnel neck
// -> end of hem (as asked in Tally); the knitted yoke depth is subtracted
// before sizing the body. New output body_below_underarm_cm. New closure
// check body_length_fits. Alert flag onetime_inc_on_marked_rib (+ _detail).
// 2026-09-27: Chevron Repeats table extended -- new RAGLAN column
// (chevronrowN_raglan) and muted pre-chevron rows (prechevronK_active /
// prechevronK_section, K=1..6) so the table covers every raglan round.
// 2026-09-29: sleeve model fixed -- (1) removed the +2 raglan-rib
// reclassification (double count); (2) sleeve's own cast-on = UA, not a
// fixed 8 sts; (3) front/sleeve split f1 now searched, score adds bust error.
// 2026-09-27 (c): closure checks armhole_depth_in_tolerance (+-1.5 cm) and
// chevron_table_rows_fit (<= 32 rows, the template's fixed row count).
// 2026-09-27 (b): section divider rows (chevronrowN_divider /
// chevronrowN_divider_label, prechevronK_divider / _divider_label);
// RAGLAN cell blank ("&nbsp;") on transition/body rows.
//
// Stage naming convention: f/rb/lb/s + stage number (1=neck, 2=one-time
// incr, 3=full blocks, 4=light block, 5=body-only, 6=raglan->sleeve
// reclass); "final" = post-UA. *add<N> = the increment applied AT stage N.

// ---- constants ----
const EASE = { close: 2.5, relaxed: 10.0 };
const SLEEVE_EASE_CM = 7;
const FUNNEL_DEPTH_CM = 8;
const PRENECK_MARGIN_RIBS = 3;
const PRENECK_DEPTH_CM = 2.5;
const ONETIME_DEPTH_CM = 8;
const CHEVRON_START_DEPTH_CM = 14; // measured from CO, not from start of raglan blocks
const BODYONLY_CYCLE_ROWS = 4; // fixed: relocate-out round + plain + reposition round + plain, one cycle = +2 front/+2 back
const NECK_RELAX_FACTOR = 1.10;
const ONE_TIME_PCT = [0.18, 0.30];
const BLOCK_ROWS = [6, 14];
const UA_MIN_CM = 2;
const UA_MIN_RIBS = 2; // 2026-10-21 (Yulia): underarm cast-on at least 4 sts -- a 2-st cast-on leaves no picked-up st right of the right corner (sleeve set-up round B)
const BLOCK_HEIGHT_TARGET_CM = 2.75;
const FULL_RATE = { front: 2, back: 2, sleeve: 2 }; // per full block

// One-time increase round + its BRP round, then (5b) the 2-round "Chevron
// Before Dividing" -- the minimum fixed rounds around the blocks.
const ONETIME_ROUNDS = 2;
const CHEVRON_BEFORE_DIVIDING_ROUNDS = 2;
const YOKE_FIXED_ROUNDS_EST = ONETIME_ROUNDS + CHEVRON_BEFORE_DIVIDING_ROUNDS;
function yokeRoundsToDivide(nb, brow, body_only_rows) {
  return ONETIME_ROUNDS + nb * brow + (body_only_rows > 0 ? body_only_rows : CHEVRON_BEFORE_DIVIDING_ROUNDS);
}
const ARMHOLE_TOL_CM = 1.5; // max |actual - requested| armhole (yoke) depth before the calculator refuses
const CHEVRON_TABLE_MAX_ROWS = 48; // 2026-11-30: was 32 (long bodies at high row gauge failed). template carries chevronrow1..48 -- raise BOTH together

// ── Mid-yoke checkpoint (2026-11-01) ──
// Below CHK_MIN_BLOCKS full raglan blocks there is too little yoke left after
// the midpoint to correct anything, so no checkpoint box (same cut-off as TDCR).
const CHK_MIN_BLOCKS = 4;
// Tally resume form (step 3). Empty = form not built yet -> the box asks the
// knitter to email SUPPORT_CONTACT instead of showing a link. Paste the form's
// share URL here (e.g. "https://tally.so/r/xxxxxx") once it exists.
const BRIOCHE_RESUME_FORM_URL = "https://tally.so/r/Arz4WN"; // 2026-11-02: "Brioche checkpoint — measurements check" (NOT connected to the pipeline; Tally emails Yulia)
const SUPPORT_CONTACT = "yulia@knitpage.com";
const CHK_TOLERANCE_PCT = 5;

// ── Hem decrease (2026-11-04, Yulia) ──
// Honeycomb brioche spreads ~11% wider than the body at the same rib count
// (sample No 3, before blocking: body half 44 cm, hem half 49 cm). So the
// body's ribs are reduced by ~12-15% on one BRK round just before the hem.
// Every decrease turns 2 ribs into 1 (4 sts -> 2 sts). The count is always
// even, placed mirror-symmetrically about the BOR (centre back) and centre
// front; right-leaning on the first half of the round, left-leaning on the
// second. Re-check HEM_DEC_PCT once No 3 is blocked.
const HEM_DEC_PCT = 0.135;
const HEM_DEC_PCT_BAND = [0.12, 0.15];
const HEM_DEC_ROUNDS = 2; // decrease round (BRK) + BRP round, then the hem starts

const GAUGE_STS_MIN = 8;
const GAUGE_STS_MAX = 20; // 2026-11-01 Yulia: was 16. At 17-20 sts some 140 cm busts need >32 Rib Counts rows -> validation fails (order held for review) until the table is extended.

function UA_max_cm(bust) {
  return bust < 100 ? 8 : bust < 120 ? 11 : 14;
}
function toOdd(n) { return n % 2 ? n : n + 1; }
function toEven(n) { return n % 2 ? n + 1 : n; }
function round(n) { return Math.round(n); }
function splitHalves(n) { const rb = Math.floor(n / 2); return { rb, lb: n - rb }; }

// Plan the hem decrease round for a body of B ribs (B even).
// Returns { D, segs } where the round is: segs[0] plain ribs, decrease,
// segs[1], decrease, ..., decrease, segs[D] plain ribs (to the end of round).
// Mirror rule: segs[i] === segs[D - i]; segs[0] + segs[D] = the gap across
// centre back (BOR), segs[D/2] = the gap across centre front.
function hemDecPlan(B) {
  if (!(B > 0) || B % 2) return { D: 0, segs: [B], error: "body ribs not even" };
  // even D nearest HEM_DEC_PCT*B; if two are equally near prefer the one inside the band
  const ideal = B * HEM_DEC_PCT;
  let cands = [2 * Math.floor(ideal / 2), 2 * Math.ceil(ideal / 2)];
  const inBand = (d) => d / B >= HEM_DEC_PCT_BAND[0] - 1e-9 && d / B <= HEM_DEC_PCT_BAND[1] + 1e-9;
  cands.sort((x, y) => (inBand(y) - inBand(x)) || (Math.abs(x - ideal) - Math.abs(y - ideal)));
  let D = Math.max(0, cands[0]);
  while (D > 0 && B - 2 * D < D) D -= 2; // need >= 1 plain rib per gap
  if (D === 0) return { D: 0, segs: [B] };
  const P = B - 2 * D; // plain ribs, spread into D gaps around the round
  const G = P / D;
  const q = (D - 2) / 2; // mirrored gap pairs between the centre-back and centre-front gaps
  // Search: centre-back gap cb (even: split either side of the BOR), centre-front
  // gap cf, pairs as equal as possible (extras nearest centre front). Pick the
  // most even set of gaps, then the one closest to the mean.
  let best = null;
  for (let cb = 2; cb <= P; cb += 2) for (let cf = 1; cf <= P - cb; cf++) {
    const rest = P - cb - cf;
    if (q === 0 ? rest !== 0 : (rest % 2 || rest / 2 < q)) continue;
    const pairSum = q ? rest / 2 : 0;
    const base = q ? Math.floor(pairSum / q) : 0;
    const pairs = Array.from({ length: q }, (_, k) => base + (k >= q - (pairSum - base * q) ? 1 : 0));
    const gaps = [cb, ...pairs, cf, ...pairs.slice().reverse()];
    const spread = Math.max(...gaps) - Math.min(...gaps);
    const dev = gaps.reduce((a, g) => a + Math.abs(g - G), 0);
    if (!best || spread < best.spread || (spread === best.spread && dev < best.dev - 1e-9)) best = { spread, dev, gaps };
  }
  const gaps = best.gaps;
  const segs = [gaps[0] / 2, ...gaps.slice(1), gaps[0] / 2];
  return { D, segs };
}

// 2026-11-09 (Yulia): the hem decreases are single p2tog decreases worked on
// honeycomb Round 1 (purl), not brioche decreases on a separate round.
// plan units are STITCHES here: segs = plain purls, each decrease = p2tog.
function hemDecSequence({ D, segs }) {
  if (!D) return "";
  const units = [];
  for (let i = 1; i <= D; i++) units.push({ n: segs[i], last: i === D });
  const unitTxt = (u) => `p2tog, p${u.n}`;
  const parts = [`p${segs[0]}`];
  for (let i = 0; i < units.length; ) {
    // best repeating group starting at i (period 1..4, at least 2 repeats); the last unit stays on its own
    let best = { k: 1, times: 1 };
    for (let k = 1; k <= 4; k++) {
      let times = 1;
      while (i + (times + 1) * k <= units.length - 1 &&
        units.slice(i + times * k, i + (times + 1) * k).every((u, x) => u.n === units[i + x].n)) times++;
      if (times >= 2 && times * k > best.times * best.k) best = { k, times };
    }
    if (best.times >= 2) {
      const grp = units.slice(i, i + best.k).map(unitTxt).join(", ");
      parts.push(`(${grp}) ${best.times} times`);
      i += best.k * best.times;
    } else { parts.push(unitTxt(units[i])); i += 1; }
  }
  return parts.join(", ");
}

/**
 * Solve the yoke (neck -> underarm divide) for one set of body-measurement
 * inputs. Returns { ok: true, ...result } or { ok: false, error }.
 */
function solve({ bust_cm, upper_arm_cm, neck_cm, armhole_cm, body_length_cm, sleeve_length_cm, gauge_sts, gauge_rows, fit, email = "" }) {
  const bust = bust_cm, gs = gauge_sts, gr = gauge_rows;
  const cmToRibs = (cm) => round((cm * gs) / 10 / 2);

  const fin_bust = bust + EASE[fit];
  const fin_arm = upper_arm_cm + SLEEVE_EASE_CM;

  const body_total = cmToRibs(fin_bust);     // target front+back+underarm total, in ribs
  const sleeve_total = cmToRibs(fin_arm);    // target one-sleeve total, in ribs
  const desired_gap = body_total / 2 - sleeve_total; // target (front - sleeve) at Y4, per-garment

  const gap1 = toEven(round((2 * gs) / 20)); // ~2cm worth of ribs, rounded UP to even so badd2 splits across Lback/Rback

  const ua_lo = Math.max(UA_MIN_RIBS, round((UA_MIN_CM * gs) / 20));
  const ua_hi = Math.max(ua_lo, Math.floor((UA_max_cm(bust) * gs) / 20));

  const neck_ideal = round((neck_cm / NECK_RELAX_FACTOR) * gs / 20);
  const rows_target = (armhole_cm * gr) / 10;

  let best = null;

  for (let neck = Math.max(7, neck_ideal - 4); neck < neck_ideal + 5; neck++) {
    if ((neck + gap1) % 2 !== 0) continue; // s1 must be an integer

    // ---- Stage 1: neck (after reduction round) ----
    // neck = f1 + b1 + 2*s1, with b1 = f1 - gap1 (back's stage-1 deficit,
    // closed by badd2 below) and f1/s1 split by desired_gap.
    // f1 is SEARCHED over odd values (front odd = hard rule), not fixed by a
    // closed-form split. The old closed form (desired_gap/2 + (neck+gap1)/4)
    // ignored the light block (+2 front, 0 sleeve), the one-time sleeve
    // increase (sadd2) and odd-rounding, so on coarse gauges the Y4
    // front/sleeve balance was off by several ribs (harness B: 25 cm sleeve
    // vs 33 cm target). The score now judges the real Y4 sleeve and bust.
    for (let f1 = 3; f1 <= neck; f1 += 2) {
    const s1 = (neck + gap1) / 2 - f1;
    if (s1 < 1) continue;
    const b1 = f1 - gap1;
    if (b1 < 2) continue;

    // ---- Stage 2: one-time increase ----
    // fadd2=0 (front untouched); badd2=gap1 (back catches up to front exactly);
    // sadd2 = remainder of inc, split to sleeve.
    const incLo = Math.ceil(neck * ONE_TIME_PCT[0]);
    const incHi = Math.floor(neck * ONE_TIME_PCT[1]);
    for (let inc = incLo; inc <= incHi; inc++) {
      if ((inc - gap1) % 2 !== 0) continue;
      const sadd2 = (inc - gap1) / 2;
      if (sadd2 < 1) continue;
      if (sadd2 > s1) continue; // can't place more increases than the sleeve has ribs to work with
      const f2 = f1;
      const b2 = b1 + gap1; // == f1 == f2
      const s2 = s1 + sadd2;

      // ---- Stage 3: full blocks (xnfull), Stage 4: light block (x1, always) ----
      // brow must be even: each block starts on a BRK round and ends on a
      // BRP round (global round parity never resets), which only holds if
      // the block spans an even number of rounds.
      for (let brow = BLOCK_ROWS[0]; brow <= BLOCK_ROWS[1]; brow += 2) {
        // 2026-10-21: armhole depth is measured from the one-time increase
        // round (Yulia). Rounds actually knitted from there to the divide:
        // one-time round + its BRP round (2) + nb blocks + the transition
        // (body-only cycles x 4, or the 2-round "Chevron Before Dividing").
        // Was nb*brow + body-only rows only (missed 2-4 rounds).
        const nb0 = round((rows_target - YOKE_FIXED_ROUNDS_EST) / brow);
        for (const nb of [nb0 - 1, nb0, nb0 + 1]) {
        if (nb < 1) continue;
        const nfull = nb - 1; // one light block, always
        if (nfull < 1) continue;

        const f3 = f2 + nfull * FULL_RATE.front;
        const b3 = b2 + nfull * FULL_RATE.back;
        const s3 = s2 + nfull * FULL_RATE.sleeve;

        const f4 = f3 + 2; // light block: fadd4=2, badd4=2, sadd4=0 (raglan rib rr stays at 1)
        const b4 = b3 + 2;
        const s4 = s3;

        if (f4 % 2 !== 1) continue; // structural safety check (always true by construction)

        const row_err = Math.abs(nb - rows_target / brow);
        const block_height_err = Math.abs((brow * 10) / gr - BLOCK_HEIGHT_TARGET_CM);

        // ---- Stage 6: REMOVED (2026-09-29). The raglan ribs are the sleeve's
        // own first/last ribs (markers sit ON them) and are already in s4 --
        // adding +2 here double-counted them. Kept as an alias so the stage
        // chain reads the same. ----
        const s6 = s4;

        // ---- UA: chosen for sleeve fit ONLY (decoupled from bust; see stage 5) ----
        // Available plain rows for body-only increases: every row that isn't
        // a raglan-increase row (nb blocks, each with 1 incr row + (brow-1)
        // plain rows). Min spacing = 1 row between body-only increase rounds
        // -> max usable slots = ceil(available/2).
        for (let UA = ua_lo; UA <= ua_hi; UA++) {
          const sf = s6 + UA;
          if (sf % 2 !== 0) continue; // sleeve_post_even
          const fin_sleeve_cm = (sf * 2) / gs * 10;
          const sleeve_err = Math.abs(fin_sleeve_cm - fin_arm);

          // body-only increases are appended AFTER the block sequence (min 1
          // row gap between rounds), adding real height -> penalize the
          // resulting armhole-depth overshoot instead of hard-filtering it.
          const fadd5_candidate = 2 * round((body_total - f4 - b4 - 2 * UA) / 4);
          if (fadd5_candidate < 0) continue;
          const body_only_rows = fadd5_candidate > 0 ? (fadd5_candidate / 2) * BODYONLY_CYCLE_ROWS : 0;
          const total_rows = yokeRoundsToDivide(nb, brow, body_only_rows);
          const total_row_err_cm = Math.abs((total_rows - rows_target) * 10 / gr);

          const fin_bust_cand_cm = ((f4 + fadd5_candidate + UA) * 2 * 2) / gs * 10;
          const bust_err = Math.abs(fin_bust_cand_cm - fin_bust);
          const score =
            bust_err * 0.5 +
            block_height_err * 1.0 +
            Math.abs(neck - neck_ideal) * 1.5 +
            sleeve_err * 0.5 +
            row_err * 0.3 +
            total_row_err_cm * 0.5 +
            // 2026-10-21: hard preferences (penalty, not filter, so a
            // solution is still returned and the closure checks flag it):
            // only 0 or 1 body-only cycle is supported by the template, and
            // the yoke must stay within the armhole tolerance.
            (fadd5_candidate / 2 > 1 ? 100 : 0) +
            (total_row_err_cm > ARMHOLE_TOL_CM ? 100 : 0);

          if (best === null || score < best.score) {
            best = {
              score, neck, inc, sadd2, f1, s1, b1, f2, s2, b2,
              nfull, nlight: 1, brow, nb,
              f3, b3, s3, f4, b4, s4, s6,
              UA, sf, fin_sleeve_cm,
              body_only_rows, total_rows,
            };
          }
        }
        } // nb candidates
      }
    }
    } // f1 search
  }

  if (best === null) {
    return { ok: false, error: "no_solution", inputs: { bust_cm, upper_arm_cm, neck_cm, armhole_cm, body_length_cm, sleeve_length_cm, gauge_sts, gauge_rows, fit } };
  }

  const b = best;

  // ---- Stage 5: body-only increase (residual, solved AFTER UA is fixed) ----
  // Appended after the block sequence (min 1-row spacing), pre-divide;
  // absorbs whatever bust gap UA (sleeve-optimized) left behind.
  const fadd5 = 2 * round((body_total - b.f4 - b.b4 - 2 * b.UA) / 4); // rounded to nearest EVEN: each action adds 2 ribs, so total must be a multiple of 2
  const bodyonly_cycles = fadd5 / 2;
  const chevron_restart_threshold = (b.f4 - 1) / 2; // f4 is always odd; single chevron leg restarts once its growing gap reaches this

  const badd5 = fadd5;
  const f5 = b.f4 + fadd5;
  const b5 = b.b4 + badd5;
  const s5 = b.s4; // sadd5 = 0 (body-only doesn't touch sleeve) -- alias, unchanged

  // ---- Final (post-divide): UA split 1:1 front/back (each underarm bridges
  // front and back symmetrically); sleeve already includes stage-6 reclass. ----
  const ff = f5 + b.UA;
  const bf = b5 + b.UA;
  const sf = b.sf;

  // ── Sleeve (below the underarm, worked from held sts) ──
  // Sleeve's own underarm cast-on ALWAYS equals the body's (UA): the two
  // cast-on edges are seamed together afterwards. (Was a fixed 8 sts -- wrong.)
  const SLEEVE_CO_STS = b.UA * 2;
  const SLEEVE_MOTIF_SPAN_RIBS = 8; // fixed motif width (16 sts), centered on the round
  // Sleeve length (2026-09-29): rounds numbered from the sleeve join.
  //   rounds 1-2  : join BRK round + BRP round
  //   motif       : 40 rounds x R repeats (R = 1..3, as many as fit)
  //   plain       : P rounds (even) to reach the requested sleeve length
  //   decreases   : 3 + 4*extra rounds after the motif (see below)
  //   cuff        : honeycomb brioche, SLEEVE_CUFF_CM, even round count
  const SLEEVE_SETUP_ROUNDS = 2;
  // Sleeve decreases (2026-09-30): one fixed -2 st round (single decrease
  // just after BOR, just before the cuff) plus k "double" rounds of -4 sts
  // each, k chosen so the TOTAL reduction is closest to 15% of the sleeve
  // (target band 10-20%), then capped at k <= R (R = motif repeats; was R + 1 before 2026-10-31).
  // Placement: the -4 rounds are spread through the sleeve -- one on round 39
  // (BRK) of each of the LAST min(k, R) motif repeats; at most one extra -4
  // round (k = R + 1) goes after the motif, before the -2 round.
  // Post-motif decrease block: 2 plain, [extra -4 round + 3 plain], -2 round,
  //   + 1 BRP round (2026-10-21: the cuff's first round must follow a BRP
  //   round) => 4 + 4*extra rounds. Every decrease lands on an odd (BRK) round.
  // The -2 round's decrease sits on the MIDDLE 2 ribs of the round (top of
  // the arm, opposite the underarm) -- Yulia 2026-10-21.
  const SLEEVE_DEC_PCT_TARGET = 0.15;
  const SLEEVE_MOTIF_DEC_ROUND = 39; // within each 40-round motif repeat
  const sleeve_start_sts_tmp = (b.sf) * 2;
  let sleeve_dec_k_ideal = 0;
  for (let k = 1; k <= 3; k++) {
    const pct = (4 * k + 2) / sleeve_start_sts_tmp;
    const bestPct = (4 * sleeve_dec_k_ideal + 2) / sleeve_start_sts_tmp;
    if (Math.abs(pct - SLEEVE_DEC_PCT_TARGET) < Math.abs(bestPct - SLEEVE_DEC_PCT_TARGET)) sleeve_dec_k_ideal = k;
  }
  // Cuff (2026-12-27, Yulia): normally 9 cm. If one full 40-round motif does
  // not fit, shorten the cuff (down to 5 cm) until it does; if even a 5 cm
  // cuff leaves no room for a motif, the sleeve has NO motif (plain brioche)
  // and the cuff goes back up to as long as fits (max 9 cm). The pattern
  // then carries a note explaining why there is no motif.
  const SLEEVE_CUFF_CM_MAX = 9, SLEEVE_CUFF_CM_MIN = 5;
  const sleeve_rounds_target = round((sleeve_length_cm * gr) / 10);
  const cuffMaxRounds = toEven(round((SLEEVE_CUFF_CM_MAX * gr) / 10));
  const cuffMinRounds = toEven(round((SLEEVE_CUFF_CM_MIN * gr) / 10));
  const evenDown = (n) => n - (((n % 2) + 2) % 2);
  const sleeveRoomForCuffAndMotif = sleeve_rounds_target - SLEEVE_SETUP_ROUNDS - 4; // 4 = final-decrease block
  let sleeve_cuff_rounds;
  if (sleeveRoomForCuffAndMotif - cuffMaxRounds >= 40) sleeve_cuff_rounds = cuffMaxRounds;
  else if (sleeveRoomForCuffAndMotif - cuffMinRounds >= 40) sleeve_cuff_rounds = evenDown(sleeveRoomForCuffAndMotif - 40);
  else sleeve_cuff_rounds = Math.min(cuffMaxRounds, Math.max(cuffMinRounds, evenDown(sleeveRoomForCuffAndMotif)));
  const sleeve_cuff_shortened = sleeve_cuff_rounds < cuffMaxRounds ? 1 : 0;
  const SLEEVE_CUFF_CM = sleeve_cuff_shortened ? Math.round((sleeve_cuff_rounds * 10 / gr) * 2) / 2 : SLEEVE_CUFF_CM_MAX;
  // R and the post-motif block depend on each other -> iterate to a fixed point.
  let SLEEVE_MOTIF_REPEATS = 1, sleeve_dec_double_rounds = 0, sleeve_dec_extra = 0, SLEEVE_DEC_ROUNDS = 4, sleeve_avail_rounds = 0;
  for (let it = 0; it < 4; it++) {
    sleeve_avail_rounds = sleeve_rounds_target - SLEEVE_SETUP_ROUNDS - SLEEVE_DEC_ROUNDS - sleeve_cuff_rounds;
    SLEEVE_MOTIF_REPEATS = Math.max(0, Math.min(3, Math.floor(sleeve_avail_rounds / 40))); // 0 = no motif (short sleeve at low row gauge, 2026-12-27)
    sleeve_dec_double_rounds = Math.min(sleeve_dec_k_ideal, SLEEVE_MOTIF_REPEATS); // 2026-10-31 Yulia: only ONE final decrease -> no extra -4 round after the motif (extra always 0)
    sleeve_dec_extra = Math.max(0, sleeve_dec_double_rounds - SLEEVE_MOTIF_REPEATS);
    SLEEVE_DEC_ROUNDS = 4 + 4 * sleeve_dec_extra;
  }
  sleeve_avail_rounds = sleeve_rounds_target - SLEEVE_SETUP_ROUNDS - SLEEVE_DEC_ROUNDS - sleeve_cuff_rounds;
  const sleeve_motif_dec_count = sleeve_dec_double_rounds - sleeve_dec_extra; // -4 rounds inside motifs
  const sleeve_motif_dec_from = SLEEVE_MOTIF_REPEATS - sleeve_motif_dec_count + 1; // first motif repeat that decreases
  const sleeve_dec_total_sts = 4 * sleeve_dec_double_rounds + 2;
  const sleeve_dec_pct = round((sleeve_dec_total_sts / sleeve_start_sts_tmp) * 1000) / 10;
  let sleeve_plain_rounds = sleeve_avail_rounds - 40 * SLEEVE_MOTIF_REPEATS;
  sleeve_plain_rounds = Math.max(0, sleeve_plain_rounds - (sleeve_plain_rounds % 2)); // even keeps BRK/BRP parity
  const sleeve_start_ribs = sf; // held sleeve (s4) + sleeve's own UA cast-on == sf
  const sleeve_start_sts = sleeve_start_ribs * 2;
  // Motif centered on the full round: for an even total, an 8-rib block
  // centered at the midpoint spans (mid-3) to (mid+4) -- verified against
  // the confirmed draft (28 ribs -> 11 to 18).
  const sleeve_motif_M5_rib = sleeve_start_ribs / 2 - (SLEEVE_MOTIF_SPAN_RIBS / 2 - 1);
  const sleeve_motif_M6_rib = sleeve_start_ribs / 2 + SLEEVE_MOTIF_SPAN_RIBS / 2;
  const sleeve_motif_rounds_per_repeat = 40; // fixed, per the confirmed draft: 1+5+1+13+1+5+1+13
  const sleeve_motif_total_rounds = sleeve_motif_rounds_per_repeat * SLEEVE_MOTIF_REPEATS;
  const fin_bust_cm = round((((ff + bf) * 2) / gs) * 10 * 10) / 10;
  const fin_sleeve_cm = round(b.fin_sleeve_cm * 10) / 10;

  const CO = b.neck + PRENECK_MARGIN_RIBS;
  const funnel_rows = toEven(round((FUNNEL_DEPTH_CM * gr) / 10));
  const preneck_rows = toEven(round((PRENECK_DEPTH_CM * gr) / 10));
  const onetime_rows = toEven(round((ONETIME_DEPTH_CM * gr) / 10)); // total rounds from CO to one-time-increase round, incl. setup rounds

  // Chevron start: first raglan repeat whose cumulative height (measured
  // from CO, i.e. including everything through the one-time increase
  // round) reaches CHEVRON_START_DEPTH_CM.
  const preRaglanRows = onetime_rows + 1; // through the one-time-increase round itself (its following BRP round not counted -- counting it would move the chevron start one block earlier for borderline sizes, e.g. No2; left as is, 2026-10-13)
  const preRaglanCm = (preRaglanRows * 10) / gr;
  const blockHeightCm = (b.brow * 10) / gr;
  let chevron_start_block = 1;
  while (preRaglanCm + chevron_start_block * blockHeightCm < CHEVRON_START_DEPTH_CM && chevron_start_block < b.nfull) chevron_start_block++;
  const chevron_start_reaches_target = preRaglanCm + chevron_start_block * blockHeightCm >= CHEVRON_START_DEPTH_CM;
  // Front's rib count going INTO the chevron-start round (before that
  // round's raglan increase happens). Always odd (f2 is always odd, every
  // block adds an even +2), so an exact center rib always exists.
  const chevron_front_before_ribs = b.f2 + (chevron_start_block - 1) * 2;
  const chevron_mc_offset_ribs = (chevron_front_before_ribs - 1) / 2; // ribs on each side of MC -- Reading A/B still open, using A for now
  const chevron_repeats = b.nfull - (chevron_start_block - 1);

  // ── Transition from yoke to body (scenario 5a / 5b) ──
  // The light block's own chevron round always coincides with body-only
  // cycle 1's round when cycles exist (structural guarantee: both sit
  // exactly blocks_rows_each rows after the yoke's last real chevron
  // tick). That merged/inserted round itself consumes one chevron
  // gap-step, so body's own first chevron starts one step further than
  // the yoke's last value, not a plain continuation of it.
  //
  // 5a (bodyonly_cycles === 1, the only tested case): merged round + 3
  //     rows finishing cycle 1 + 1 divide round = 5 rows; the divide
  //     round's own BRP pairing is body's own opening row, not part of
  //     the transition.
  // 5b (bodyonly_cycles === 0): a new chevron round + its BRP pairing +
  //     1 divide round = 3 rows, inserted where no body-only round
  //     existed to merge with.
  // bodyonly_cycles >= 2 is NOT handled -- the (cycles-1)*4 extension for
  // additional cycles was never verified against a real case, so this
  // flags rather than silently guessing.
  let body_lead_in_rows;
  let body_transition_scenario;
  let body_transition_is_5a; // numeric (1/0) sibling of body_transition_scenario -- TDCR_IF only supports numeric comparisons
  if (bodyonly_cycles >= 2) {
    body_lead_in_rows = null;
    body_transition_scenario = "unsupported_cycles_ge_2";
    body_transition_is_5a = 0;
  } else if (bodyonly_cycles === 1) {
    // 2026-10-21 fix: was brow-5 (always odd -> first body chevron on a BRP
    // round, gap one round too long). Template order: body-only round +
    // rounds 2-4 (4) + divide BRK + BRP (2) + lead-in = brow.
    body_lead_in_rows = b.brow - 6;
    body_transition_scenario = "5a";
    body_transition_is_5a = 1;
  } else {
    // 2026-10-21 fix: was brow-3. Template order: Chevron Before Dividing
    // round 1 + round 2 (2) + divide BRK + BRP (2) + lead-in = brow.
    body_lead_in_rows = b.brow - 4;
    body_transition_scenario = "5b";
    body_transition_is_5a = 0;
  }

  // ── Body section (below the underarm divide) ──
  // body_length_cm (Tally input) is measured at the MID-BACK, from just
  // below the funnel neck down to the end of the hem (2026-10-12; was
  // wrongly treated as underarm -> hem, which made every body too long by
  // the whole yoke depth). So the part below the underarm is the input
  // minus the yoke actually knitted (raglan blocks + body-only rows, i.e.
  // armhole depth measured from below the funnel), minus the hem.
  // Hem is a fixed 9cm for now, at the same row gauge as everything else
  // (body_hem_gauge_rows is its own field so a future hem-specific gauge
  // doesn't require restructuring anything downstream).
  const BODY_HEM_CM = 9;
  // 2026-10-31: honeycomb hem is a 4-round repeat ending with Round 4 -> multiple of 4 (min 4).
  const toMult4 = (x) => Math.max(4, Math.round(x / 4) * 4);
  const BODY_CHEVRON_MIN_CM = 5; // below-underarm chevron section must be at least this long
  const body_hem_gauge_rows = gauge_rows; // same gauge for now, deliberately separate field
  const yoke_knitted_cm = (b.total_rows * 10) / gr; // same basis as armhole_actual_cm
  const body_below_underarm_cm = round((body_length_cm - yoke_knitted_cm) * 10) / 10;
  const body_chevron_cm = round((body_below_underarm_cm - BODY_HEM_CM) * 10) / 10;
  const body_hem_rows = round((BODY_HEM_CM * body_hem_gauge_rows) / 10);
  const body_chevron_rows_target = (body_chevron_cm * gauge_rows) / 10;
  // body_lead_in_rows are real rows within the body's own length budget
  // (they physically occur between the divide and body's first chevron),
  // so they're subtracted here rather than added on top of the target.
  // The divide round and its BRP round (2) are body rows too (2026-10-21).
  const BODY_DIVIDE_ROUNDS = 2;
  const hemDec = hemDecPlan(2 * (ff + bf)); // stitches (2026-11-09: p2tog on honeycomb Round 1)
  const hem_dec_rounds = 0; // decreases sit on hem Round 1, no extra rounds
  const body_n_blocks = body_lead_in_rows === null ? null : Math.max(0, round((body_chevron_rows_target - BODY_DIVIDE_ROUNDS - body_lead_in_rows - hem_dec_rounds) / b.brow));

  // Chevron continues below the divide at the SAME cadence as the yoke --
  // one chevron round per block (blocks_rows_each rows), no raglan shaping
  // alongside it anymore (front's rib count is now fixed post-divide). The
  // gap CONTINUES from the yoke's own last value (chevron_repeats_plus1)
  // PLUS the two gap-steps the light block and the transition round each
  // consume in turn (see scenario 5a/5b above) -- not a fresh restart at
  // 2. It keeps growing until it reaches chevron_restart_threshold, then
  // resets to 2 and repeats -- a genuine repeating sawtooth from then on.
  // ── Chevron restart: ONE restart in the MIDDLE of all chevrons (2026-10-13,
  // Yulia). N = total chevron rounds (yoke + light + transition + body).
  // Restart row = ceil(N/2)+1 (20 chevrons -> 11th restarts; 21 -> 12th).
  // Before it X grows 2,3,4...; from it X starts again at 2. Row n of the
  // continuous sequence: yoke rows 1..chevron_repeats, light row
  // chevron_repeats+1, transition chevron_repeats+2, body from chevron_repeats+3.
  // Safety: X must never exceed chevron_restart_threshold (front width);
  // if the mid-point rule would, the old threshold reset also applies and
  // chevron_mid_restart_fits = 0 (closure check fails -> alert).
  const chevronTotalActiveRows = chevron_repeats + 1 /*light*/ + 1 /*transition*/ + body_n_blocks;
  const chevron_restart_row = Math.ceil(chevronTotalActiveRows / 2) + 1;
  const chevron_max_gap = Math.max(2, chevron_restart_row); // X on the row just before the restart
  const chevron_mid_restart_fits = chevron_max_gap <= chevron_restart_threshold ? 1 : 0;
  const chevronGapAtRow = (n) => {
    let g = n < chevron_restart_row ? n + 1 : n - chevron_restart_row + 2;
    if (!chevron_mid_restart_fits) {
      // fallback: old sawtooth on top (should not happen; flagged)
      const span = chevron_restart_threshold - 1; // values 2..threshold
      g = 2 + ((g - 2) % span);
    }
    return g;
  };
  const light_block_chevron_gap_before = chevronGapAtRow(chevron_repeats + 1);
  const light_block_chevron_gap_after = light_block_chevron_gap_before - 2;
  const body_transition_gap_before = chevronGapAtRow(chevron_repeats + 2);
  const body_transition_gap_after = body_transition_gap_before - 2;
  const bodyBeforeSeq = [];
  const bodyAfterSeq = [];
  for (let i = 0; i < body_n_blocks; i++) {
    const g = chevronGapAtRow(chevron_repeats + 3 + i);
    bodyBeforeSeq.push(g);
    bodyAfterSeq.push(g - 2);
  }
  const body_chevron_before_sequence = bodyBeforeSeq.join(" / ");
  const body_chevron_after_sequence = bodyAfterSeq.join(" / ");
  const body_restarts = bodyBeforeSeq.filter((v) => v === 2).length; // restarts falling in the body (mid-point rule: 0 or 1)

  // Unified chevron table: ONE continuous sequence spanning yoke (blocks
  // chevron_start_block..blocks_full) + light block + transition round +
  // body, replacing the separate raglan-chevron and body-chevron tables.
  // Same growth/reset logic as everywhere else (starts at 2, +1 per row,
  // resets to 2 past chevron_restart_threshold) -- the yoke portion never
  // actually reaches the threshold (confirmed across the whole harness),
  // so running one continuous loop from row 1 reproduces the same values
  // the separate pieces already compute individually.
  // Row-number references for prose ("see row N below") -- these shift per
  // garment since chevron_repeats varies, so the template can't hardcode them.
  const chevron_yoke_last_row = chevron_repeats;       // last row belonging to yoke raglan blocks
  const chevron_light_row = chevron_repeats + 1;        // the light block's own row
  const chevron_transition_row = chevron_repeats + 2;   // the transition round's own row
  const chevron_body_first_row = chevron_repeats + 3;   // body's first own row
  const chevronTableFields = {};
  for (let n = 1; n <= CHEVRON_TABLE_MAX_ROWS; n++) {
    const chevronTableGap = chevronGapAtRow(n);
    chevronTableFields[`chevronrow${n}_A_ribs`] = chevronTableGap;
    chevronTableFields[`chevronrow${n}_B_ribs`] = chevronTableGap - 2;
    chevronTableFields[`chevronrow${n}_active`] = n <= chevronTotalActiveRows ? 1 : 0;
    // Literal string label -- plain substitution, no TDCR_IF needed since
    // it's not conditional inclusion, just a per-row computed value.
    chevronTableFields[`chevronrow${n}_section`] =
      n <= chevron_yoke_last_row ? `Raglan Increases ${chevron_start_block} onward — with chevron` :
      n === chevron_light_row ? "Light Raglan Round" :
      n === chevron_transition_row ? (body_transition_scenario === "5a" ? "Body-Only Increases" : "Chevron Before Dividing") :
      "Body — Chevron Repeats";
    // RAGLAN column: absolute raglan round number for yoke rows, "Light"
    // for the light round, blank below. Blank is "&nbsp;" (never "" --
    // the formatter may treat an empty string as a missing value).
    chevronTableFields[`chevronrow${n}_raglan`] =
      n <= chevron_yoke_last_row ? String(chevron_start_block + n - 1) :
      n === chevron_light_row ? "Light" :
      "&nbsp;";
    // Section divider row: printed once, above the first row of each
    // section, carrying that section's header text verbatim. Label is
    // always emitted (non-empty) even when divider=0, so the formatter
    // never sees a missing value.
    const isSectionStart =
      n === 1 || n === chevron_light_row || n === chevron_transition_row || n === chevron_body_first_row;
    chevronTableFields[`chevronrow${n}_divider`] = isSectionStart ? 1 : 0;
    chevronTableFields[`chevronrow${n}_divider_label`] = chevronTableFields[`chevronrow${n}_section`];
    // Sawtooth restart marker: A has just reset to 2 (not the very first row)
    chevronTableFields[`chevronrow${n}_restart`] = n > 1 && chevronTableGap === 2 ? 1 : 0;
  }

  // Pre-chevron raglan rounds (worked before the chevron starts), shown as
  // muted rows at the top of the Chevron Repeats table. Template carries a
  // fixed 6 rows, each wrapped in TDCR_IF prechevronK_active=1.
  const PRECHEVRON_MAX_ROWS = 6;
  const prechevronFields = {};
  // Heading for the raglan increases worked before the chevron (2026-10-15):
  // "Raglan Increase 1" when there is only one (was "Raglan Increases 1 – 1"),
  // "Raglan Increases 1 – N" otherwise. Used by the template heading and the
  // Rib Counts table divider. (When the chevron starts at raglan 1 the whole
  // section is hidden by TDCR_IF plain_raglan_repeats>0.)
  const plain_raglan_label = chevron_start_block - 1 === 1
    ? "Raglan Increase 1"
    : `Raglan Increases 1 – ${chevron_start_block - 1}`;
  for (let k = 1; k <= PRECHEVRON_MAX_ROWS; k++) {
    prechevronFields[`prechevron${k}_active`] = k < chevron_start_block ? 1 : 0;
    prechevronFields[`prechevron${k}_section`] = plain_raglan_label;
    prechevronFields[`prechevron${k}_divider`] = k === 1 ? 1 : 0;
    prechevronFields[`prechevron${k}_divider_label`] = `${plain_raglan_label} (no chevron)`;
  }
  const prechevron_rows_fit = chevron_start_block - 1 <= PRECHEVRON_MAX_ROWS;

  // Pre-formatted sequences for the chevron round text (formatter can't
  // loop/enumerate, so the calculator builds these as literal strings).
  const range = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i).join(" / ");
  const chevron_before_sequence = range(2, chevron_repeats + 1); // "2 / 3 / ... / chevron_repeats+1"
  const chevron_after_sequence = range(0, chevron_repeats - 1);  // "0 / 1 / ... / chevron_repeats-1"
  const chevron_block_labels = range(chevron_start_block, chevron_start_block + chevron_repeats - 1); // matches raglan table's absolute block numbers

  const plain_after_reduction_first = preneck_rows + 2; // xx: next round after reduction round
  const plain_after_reduction_last = onetime_rows;      // yy: plain rounds run right up to the one-time increase round (round onetime_rows+1). 2026-10-13: was onetime_rows-2, which assumed a separate knitted 'marker round' + BRP round that the template never had -> increase came 2 rounds (~0.5 cm) early

  const { rb: rb1, lb: lb1 } = splitHalves(b.b1);
  const { rb: rb2, lb: lb2 } = splitHalves(b.b2);
  const rback4 = rb2 + b.nfull + 1;
  const lback4 = lb2 + b.nfull + 1;
  const rback5 = rback4 + bodyonly_cycles; // each cycle's M1 adds +1 to Rback specifically
  const lback5 = lback4 + bodyonly_cycles; // each cycle's M4 adds +1 to Lback specifically
  const rsleeve4 = b.s4;
  const lsleeve4 = b.s4;
  // Body-only round marker positions (M1=Rback last rib, M2=Front first,
  // M3=Front last, M4=Lback first), computed directly since the formatter
  // can't do arithmetic on placeholders.
  const bodyonly_M1_ribs = rback4;
  const bodyonly_M2_ribs = rback4 + rsleeve4 + 1;
  const bodyonly_M3_ribs = rback4 + rsleeve4 + b.f4;
  const bodyonly_M4_ribs = rback4 + rsleeve4 + b.f4 + lsleeve4 + 1;

  // General per-repeat raglan growth (ribs), reusable for any repeat A:
  // Rback/Lback +1 each per repeat, Rsleeve/Front/Lsleeve +2 each per
  // repeat (this is the L/R-split breakdown of the same aggregate
  // front3/back3/sleeve3 growth already computed above -- back's +2/block
  // splits as +1 to each half; front/sleeve already grow +2/block each).
  const raglanCountsAtRepeat = (A) => ({
    rback: rb2 + A * 1,
    rsleeve: b.s2 + A * 2,
    front: b.f2 + A * 2,
    lsleeve: b.s2 + A * 2,
    lback: lb2 + A * 1,
  });
  // Checkpoint at the end of the plain section (right before chevron
  // starts) -- the natural place a stitch-count line would go.
  const chevronStartCounts = raglanCountsAtRepeat(chevron_start_block - 1);

  // Full raglan-count table, ribs only, fixed at 20 rows (generous ceiling
  // over realistic blocks_full). Rows beyond blocks_full are still
  // computed/output -- the template hides them via
  // TDCR_IF raglanN_active=1 (raglanN_active = 1 when N<=blocks_full).
  const RAGLAN_TABLE_MAX_ROWS = 20;
  const raglanTableFields = {};
  for (let A = 1; A <= RAGLAN_TABLE_MAX_ROWS; A++) {
    const c = raglanCountsAtRepeat(A);
    const total = c.rback + c.rsleeve + c.front + c.lsleeve + c.lback;
    raglanTableFields[`raglan${A}_rback_ribs`] = c.rback;
    raglanTableFields[`raglan${A}_rsleeve_ribs`] = c.rsleeve;
    raglanTableFields[`raglan${A}_front_ribs`] = c.front;
    raglanTableFields[`raglan${A}_lsleeve_ribs`] = c.lsleeve;
    raglanTableFields[`raglan${A}_lback_ribs`] = c.lback;
    raglanTableFields[`raglan${A}_total_ribs`] = total;
    raglanTableFields[`raglan${A}_active`] = A <= b.nfull ? 1 : 0;
  }

  // Combined Chevron Repeats + Rib Counts table (2026-10-13): each chevron
  // row also carries the rib counts after that round -- yoke rows = counts
  // after raglan round (chevron_start_block+n-1), Light row = stage-4
  // counts, body rows blank ("&nbsp;", never ""). The chevron itself is
  // rib-neutral (2 decreases + brk4st), so these equal the raglan table.
  // Pre-chevron rows use raglanK_* directly (row k = raglan round k).
  for (let n = 1; n <= CHEVRON_TABLE_MAX_ROWS; n++) {
    let c = null;
    if (n <= chevron_yoke_last_row) c = raglanCountsAtRepeat(chevron_start_block + n - 1);
    else if (n === chevron_light_row) c = { rback: rback4, rsleeve: rsleeve4, front: b.f4, lsleeve: lsleeve4, lback: lback4 };
    // Body-Only Increases row (2026-10-13): counts after the body-only round
    // (Rback +1, Front +2, Lback +1, sleeves unchanged). The template points
    // the knitter to THIS row instead of a stitch-count line.
    // ⚠ WARNING: valid ONLY because bodyonly_cycles is at most 1 (2+ fails
    // closure check body_transition_supported). If more than 1 body-only
    // cycle is ever allowed, the extra cycles are NOT chevron rounds, have no
    // row of their own in this table, and this row would show the counts
    // after ALL cycles, not after this round -- redesign the row(s) and the
    // template wording before lifting that limit.
    else if (n === chevron_transition_row && bodyonly_cycles === 1) c = { rback: rback5, rsleeve: rsleeve4, front: f5, lsleeve: lsleeve4, lback: lback5 };
    const v = (x) => (c ? x : "&nbsp;");
    chevronTableFields[`chevronrow${n}_rback_ribs`] = v(c && c.rback);
    chevronTableFields[`chevronrow${n}_rsleeve_ribs`] = v(c && c.rsleeve);
    chevronTableFields[`chevronrow${n}_front_ribs`] = v(c && c.front);
    chevronTableFields[`chevronrow${n}_lsleeve_ribs`] = v(c && c.lsleeve);
    chevronTableFields[`chevronrow${n}_lback_ribs`] = v(c && c.lback);
    chevronTableFields[`chevronrow${n}_total_ribs`] = v(c && c.rback + c.rsleeve + c.front + c.lsleeve + c.lback);
  }

  // pre-neck (before reduction round): front/sleeve +1 each (reduction removes 1 each); back unchanged
  const f_preneck = b.f1 + 1;
  const s_preneck = b.s1 + 1;

  // Round order (corrected): BOR, Rback, Rsleeve, Front, Lsleeve, Lback, BOR.
  // Pre-neck reduction round: 3 decreases (Rsleeve, Front, Lsleeve — Back
  // untouched), each consuming 2 ribs -> 1 output rib. Placement within each
  // section: split the un-consumed ribs (section_preneck - 2) before/after
  // the decrease. Front always splits evenly (f_preneck is always even,
  // since f1 is always odd). Sleeves split evenly when remaining is even;
  // when odd, the extra rib goes on the front-adjacent side (Rsleeve's
  // *after*-side neighbor is Front, so extra -> before; Lsleeve's *before*-
  // side neighbor is Front, so extra -> after).
  const front_dec_before = (f_preneck - 2) / 2;
  const front_dec_after = front_dec_before;

  const sleeveRemaining = s_preneck - 2;
  const sleeveHalf = Math.floor(sleeveRemaining / 2);
  const sleeveOdd = sleeveRemaining % 2 !== 0;
  const rsleeve_dec_before = sleeveOdd ? sleeveHalf + 1 : sleeveHalf;
  const rsleeve_dec_after = sleeveRemaining - rsleeve_dec_before;
  const lsleeve_dec_after = sleeveOdd ? sleeveHalf + 1 : sleeveHalf;
  const lsleeve_dec_before = sleeveRemaining - lsleeve_dec_after;

  // seg1a-d: plain ribs actually worked between BOR and each successive
  // decrease, in round order (Rsleeve's decrease, then Front's, then Lsleeve's).
  const seg1a = rb1 + rsleeve_dec_before;
  const seg1b = rsleeve_dec_after + front_dec_before;
  const seg1c = front_dec_after + lsleeve_dec_before;
  const seg1d = lsleeve_dec_after + lb1;

  // One-time increase, sleeve placement (i-iv combo): each increase action
  // consumes 1 existing rib -> produces 2 (except the sadd2==2 special case,
  // which is worked as a single brk4st action: 1 rib consumed -> 3 produced).
  // Un-consumed remainder splits before/after the cluster, same
  // front-adjacent-gets-the-extra-rib convention as the decrease placement.
  const sleeveIncIsK2Special = b.sadd2 === 2 && b.s1 % 2 === 1; // combo ii: sleeve ribs odd AND increase count == 2
  const sleeveIncConsumed = sleeveIncIsK2Special ? 1 : b.sadd2;
  const sleeveIncRemaining = b.s1 - sleeveIncConsumed;
  const sleeveIncHalf = Math.floor(sleeveIncRemaining / 2);
  const sleeveIncOdd = sleeveIncRemaining % 2 !== 0;
  const rsleeve_inc_before = sleeveIncOdd ? sleeveIncHalf + 1 : sleeveIncHalf;
  const rsleeve_inc_after = sleeveIncRemaining - rsleeve_inc_before;
  const lsleeve_inc_after = sleeveIncOdd ? sleeveIncHalf + 1 : sleeveIncHalf;
  const lsleeve_inc_before = sleeveIncRemaining - lsleeve_inc_after;

  // One-time increase, back placement: badd2 splits evenly across Lback/Rback
  // (badd2 forced even for exactly this). Each half's increase consumes 1
  // rib -> produces 2, placed as centrally as possible within that half
  // (tie-break: extra rib on the after side when remaining is odd). Rback is
  // first from BOR now, so it's the master: Lback is then mirrored so
  // ribs-from-Rback's-increase-to-BOR == ribs-from-BOR-to-Lback's-increase
  // (symmetry).
  const backIncPerHalf = gap1 / 2;
  const rbackRemaining = rb1 - backIncPerHalf;
  const rback_inc_before = Math.floor(rbackRemaining / 2);
  const rback_inc_after = rbackRemaining - rback_inc_before;
  const lback_inc_before = rback_inc_after; // symmetry
  const lbackRemaining = lb1 - backIncPerHalf;
  const lback_inc_after = lbackRemaining - lback_inc_before;

  // Marker rib-positions (M1-M4), counted in ribs from BOR: each sits ON a
  // specific rib (not on the needle between ribs) -- Rsleeve's first/last
  // rib and Lsleeve's first/last rib. Not slipped (nothing on the needle to
  // slip); they visually mark that rib. Whenever a sleeve's own increase
  // "root rib" (see stitch guide) IS that sleeve's first rib (before==0),
  // the marker and the root coincide on the same rib -- no separate plain
  // rib exists for the marker, so the post-marker remaining-before count
  // doesn't reduce further (max(before-1, 0), not before-1 unconditionally).
  const marker_M1_ribs = rb1 + 1;
  const marker_M2_ribs = rb1 + b.s1;
  const marker_M3_ribs = rb1 + b.s1 + b.f1 + 1;
  const marker_M4_ribs = rb1 + b.s1 + b.f1 + b.s1;
  const onetime_rsleeve_afterM1_ribs = Math.max(rsleeve_inc_before - 1, 0);
  const onetime_lsleeve_afterM3_ribs = Math.max(lsleeve_inc_before - 1, 0);

  const preraglan_ribs = b.f2 + b.b2 + 2 * b.s2;
  const Y4_ribs = f5 + b5 + 2 * s5;                          // pre-divide total: post body-only, pre-reclass, pre-UA

  // Armhole (yoke) depth actually produced: raglan blocks + light block +
  // any body-only cycles, i.e. rows from the first raglan round to the
  // divide, at the customer's own row gauge.
  const armhole_actual_cm = round((b.total_rows * 10 / gr) * 10) / 10;
  const armhole_err_cm = round((armhole_actual_cm - armhole_cm) * 10) / 10;

  // ── Round list (2026-10-21): every round from cast-on to the end of the
  // hem, and every sleeve round, built from the SAME steps the template
  // text gives the knitter (not from the solver's own sums). Closure checks
  // below test it: events on BRK (odd) rounds, chevron rounds exactly one
  // block apart, armhole depth from the one-time increase round to the
  // divide, body length, sleeve length.
  const roundList = (() => {
    const ev = []; // { n, what }
    const add = (n, what) => ev.push({ n, what });
    const brow = b.brow;
    add(1, "setup A"); add(2, "setup B");
    add(preneck_rows + 1, "reduction");
    const onetime = onetime_rows + 1;
    add(onetime, "one-time increase");
    const blocksStart = onetime + 2; // after the one-time round's BRP round
    const chevrons = [];
    for (let k = 1; k <= b.nfull; k++) {
      const r = blocksStart + (k - 1) * brow;
      add(r, "raglan increase");
      if (k >= chevron_start_block) chevrons.push(r);
    }
    const light = blocksStart + b.nfull * brow;
    add(light, "light raglan"); chevrons.push(light);
    const transition = light + brow;
    add(transition, bodyonly_cycles === 1 ? "body-only increase" : "chevron before dividing"); chevrons.push(transition);
    const transitionRounds = bodyonly_cycles === 1 ? BODYONLY_CYCLE_ROWS : CHEVRON_BEFORE_DIVIDING_ROUNDS;
    const divide = transition + transitionRounds;
    add(divide, "divide");
    const bodyStart = divide + BODY_DIVIDE_ROUNDS + (body_lead_in_rows ?? 0);
    for (let k = 1; k <= (body_n_blocks ?? 0); k++) { const r = bodyStart + (k - 1) * brow; add(r, "body chevron"); chevrons.push(r); }
    const hemDecRound = bodyStart + (body_n_blocks ?? 0) * brow;
    if (hemDec.D) add(hemDecRound, "hem round 1 (purl, decreases)");
    const hemStart = hemDecRound + hem_dec_rounds;
    const hemEnd = hemStart + toMult4(body_hem_rows) - 1;
    // sleeve (own numbering from set-up round A = 1)
    const sl = [];
    for (let m = 1; m <= SLEEVE_MOTIF_REPEATS; m++) {
      const base = SLEEVE_SETUP_ROUNDS + (m - 1) * 40;
      for (const r of [1, 7, 21, 27]) sl.push({ n: base + r, what: `motif ${m} round ${r}` });
      if (m >= sleeve_motif_dec_from) sl.push({ n: base + SLEEVE_MOTIF_DEC_ROUND, what: `motif ${m} decrease` });
    }
    const decBlock = SLEEVE_SETUP_ROUNDS + 40 * SLEEVE_MOTIF_REPEATS + sleeve_plain_rounds;
    if (sleeve_dec_extra > 0) sl.push({ n: decBlock + 3, what: "extra decrease" });
    const dec2 = decBlock + SLEEVE_DEC_ROUNDS - 1;
    sl.push({ n: dec2, what: "final decrease" });
    const cuffFirst = decBlock + SLEEVE_DEC_ROUNDS + 1;
    const sleeveLast = cuffFirst + sleeve_cuff_rounds - 1;
    return { ev, chevrons, onetime, blocksStart, divide, bodyStart, hemDecRound, hemEnd, sl, dec2, cuffFirst, sleeveLast, brow };
  })();
  const rl = roundList;
  const rl_events_on_brk = rl.ev.filter((e) => e.n > 2).every((e) => e.n % 2 === 1)
    && rl.sl.every((e) => e.n % 2 === 1) && rl.cuffFirst % 2 === 1;
  const rl_chevron_gaps_ok = rl.chevrons.every((r, i) => i === 0 || r - rl.chevrons[i - 1] === rl.brow);
  const rl_lead_in_ok = body_lead_in_rows !== null && body_lead_in_rows >= 0 && body_lead_in_rows % 2 === 0;
  const rl_yoke_rounds = rl.divide - rl.onetime; // one-time round .. round before the divide
  const rl_armhole_cm = round((rl_yoke_rounds * 10 / gr) * 10) / 10;
  const rl_body_rounds = rl.hemEnd - rl.onetime + 1; // one-time round .. last hem round
  const rl_body_length_cm = round((rl_body_rounds * 10 / gr) * 10) / 10;
  const rl_below_underarm_cm = round(((rl.hemEnd - rl.divide + 1) * 10 / gr) * 10) / 10;
  const rl_sleeve_length_cm = round((rl.sleeveLast * 10 / gr) * 10) / 10;

  // ── Mid-yoke checkpoint (2026-11-01) ──
  // The knitter stops after chk_block full raglan increases -- on the last
  // round (round brow, a BRP round) of that raglan block, so the next round
  // she would knit is raglan increase chk_block+1. The pattern numbers rounds
  // per block ("rounds 2–brow"), not continuously, so the stop is expressed
  // as a raglan-increase number she can read off the Rib Counts table, and
  // the rounds inside the measured depth are derived here, not reported.
  //
  // Depth is measured from the one-time increase round (inclusive) to the
  // base of the stitches: one-time round + its BRP round (2) + chk_block
  // blocks of brow rounds. Same origin as armhole depth.
  //
  // chk_circ_cm is the whole yoke tube incl. both sleeves -- NOT the bust.
  const has_checkpoint = b.nfull >= CHK_MIN_BLOCKS ? 1 : 0;
  const chk_block = has_checkpoint ? Math.round(b.nfull / 2) : 0;
  const chkCounts = has_checkpoint ? raglanCountsAtRepeat(chk_block) : null;
  const chk_ribs = chkCounts ? chkCounts.rback + chkCounts.rsleeve + chkCounts.front + chkCounts.lsleeve + chkCounts.lback : 0;
  const chk_sts = chk_ribs * 2;
  const chk_rounds_from_onetime = has_checkpoint ? ONETIME_ROUNDS + chk_block * b.brow : 0;
  const chk_circ_cm = has_checkpoint ? round((chk_sts / gs) * 10 * 10) / 10 : 0;
  const chk_depth_cm = has_checkpoint ? round((chk_rounds_from_onetime * 10 / gr) * 10) / 10 : 0;
  // Absolute round number of the stop (round list numbering, from CO) --
  // internal cross-check only, never printed (the pattern doesn't number
  // rounds continuously here).
  const chk_abs_round = has_checkpoint ? rl.blocksStart + chk_block * b.brow - 1 : 0;
  // Which raglan section the stop falls in: 0 = plain raglan increases
  // (before the chevron), 1 = raglan increases with chevron.
  const chk_in_chevron = has_checkpoint && chk_block >= chevron_start_block ? 1 : 0;
  // Rib Counts table marker line ("◆ Checkpoint") under the row of raglan
  // increase chk_block -- in the pre-chevron rows or the chevron rows.
  for (let k = 1; k <= PRECHEVRON_MAX_ROWS; k++) {
    prechevronFields[`prechevron${k}_checkpoint`] = has_checkpoint && !chk_in_chevron && k === chk_block ? 1 : 0;
  }
  for (let n = 1; n <= CHEVRON_TABLE_MAX_ROWS; n++) {
    chevronTableFields[`chevronrow${n}_checkpoint`] =
      has_checkpoint && chk_in_chevron && n <= chevron_yoke_last_row && chevron_start_block + n - 1 === chk_block ? 1 : 0;
  }
  const chk_marked_rows =
    Object.keys(prechevronFields).filter((k) => k.endsWith("_checkpoint") && prechevronFields[k] === 1).length +
    Object.keys(chevronTableFields).filter((k) => k.endsWith("_checkpoint") && chevronTableFields[k] === 1).length;
  // Prefilled Tally resume link: the order's own inputs as hidden-field URL
  // parameters, so the resume run re-derives exactly this pattern. Field
  // names = calculator input names (the resume form's hidden fields must use
  // the same names).
  const chk_resume_link = (has_checkpoint && BRIOCHE_RESUME_FORM_URL)
    ? BRIOCHE_RESUME_FORM_URL + "?" + new URLSearchParams({
        email: String(email || ""),
        bust_cm: String(bust_cm), upper_arm_cm: String(upper_arm_cm), neck_cm: String(neck_cm),
        armhole_cm: String(armhole_cm), body_length_cm: String(body_length_cm),
        sleeve_length_cm: String(sleeve_length_cm), gauge_sts: String(gauge_sts),
        gauge_rows: String(gauge_rows), fit: String(fit),
      }).toString()
    : "";
  const checkpoint_html = has_checkpoint
    ? renderCheckpointHTML({ chk_block, brow: b.brow, chk_ribs, chk_sts, chk_circ_cm, chk_depth_cm, link: chk_resume_link })
    : "";

  const closure_checks = {
    // body length (mid-back, below funnel -> hem) must leave a real body
    // section below the underarm after the yoke and the hem
    body_length_fits: body_chevron_cm >= BODY_CHEVRON_MIN_CM,
    stage1_front_odd: b.f1 % 2 === 1,
    stage4_front_odd: b.f4 % 2 === 1,
    stage4_back_equals_front: b.b4 === b.f4, // structural, always true in v2.0
    sleeve_post_even: sf % 2 === 0,
    body_only_non_negative: fadd5 >= 0,
    chevron_start_reaches_target,
    body_transition_supported: body_transition_scenario !== "unsupported_cycles_ge_2",
    // pattern template hardcodes a single BrInc per back half (not "N
    // times") -- only valid while this is exactly 1. Re-verify template
    // wording if this ever fails (e.g. GAUGE_STS_MAX raised).
    onetime_back_incr_is_single: backIncPerHalf === 1,
    // template carries exactly PRECHEVRON_MAX_ROWS pre-chevron table rows
    prechevron_rows_fit,
    // requested sleeve length reachable (even 1 motif repeat not too long) within 1.5 cm
    sleeve_length_fits: Math.abs((SLEEVE_SETUP_ROUNDS + 40 * SLEEVE_MOTIF_REPEATS + sleeve_plain_rounds + SLEEVE_DEC_ROUNDS + sleeve_cuff_rounds) * 10 / gr - sleeve_length_cm) <= 1.5,
    // yoke depth within ARMHOLE_TOL_CM of the requested armhole depth
    armhole_depth_in_tolerance: Math.abs(armhole_err_cm) <= ARMHOLE_TOL_CM,
    // Chevron Repeats table must not need more rows than the template has
    // (rows past the max would silently vanish from the PDF)
    chevron_table_rows_fit: chevronTotalActiveRows <= CHEVRON_TABLE_MAX_ROWS,
    // Mid-point chevron restart must keep X within the front width
    chevron_mid_restart_fits: chevron_mid_restart_fits === 1,
    // ── round list checks (2026-10-21) ──
    // every increase / decrease / chevron / divide round is a BRK (odd) round
    round_events_on_brk: rl_events_on_brk,
    // chevron rounds exactly one block apart, yoke -> transition -> body
    round_chevron_gaps_equal: rl_chevron_gaps_ok,
    // "Work [x] more rounds" before the body chevrons: even, >= 0
    round_body_lead_in_even: rl_lead_in_ok,
    // armhole depth counted on the round list (one-time increase round ->
    // divide) within tolerance, and equal to the solver's own count
    round_armhole_in_tolerance: Math.abs(rl_armhole_cm - armhole_cm) <= ARMHOLE_TOL_CM,
    round_armhole_matches_solver: rl_yoke_rounds === b.total_rows,
    // sleeve length counted on the round list equals the printed length
    // hem decrease (2026-11-04): even count, >=1 plain rib in every gap,
    // ribs add up, mirror-symmetric about centre back / centre front
    hem_decrease_consistent: (() => {
      const { D, segs } = hemDec;
      if (D === 0) return true;
      const sum = segs.reduce((a, x) => a + x, 0) + 2 * D;
      const mirror = segs.every((x, i) => x === segs[D - i]);
      const gapsOk = segs.slice(1, D).every((x) => x >= 1) && segs[0] + segs[D] >= 1;
      return D % 2 === 0 && sum === 2 * (ff + bf) && mirror && gapsOk && (2 * (ff + bf) - D) % 2 === 0;
    })(),
    round_sleeve_matches_printed: rl.sleeveLast === SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + sleeve_plain_rounds + SLEEVE_DEC_ROUNDS + sleeve_cuff_rounds,
    // ── checkpoint checks (2026-11-01) ──
    // stop lands on a BRP (even) round, strictly inside the full raglan
    // blocks, with exactly one Rib Counts row marked; depth basis matches
    // the round list (stop round - one-time round + 1)
    checkpoint_consistent: !has_checkpoint || (
      chk_abs_round % 2 === 0 &&
      chk_block >= 1 && chk_block < b.nfull &&
      chk_marked_rows === 1 &&
      chk_rounds_from_onetime === chk_abs_round - rl.onetime + 1
    ),
  };

  // Every ribs quantity gets a matching _sts sibling (ribs*2), flat field
  // names, stage-numbered (0=pre-neck/CO, 1=neck, 2=pre-raglan, 5=Y4,
  // F=final) per the naming convention.
  const pair = (name, ribs) => ({ [`${name}_ribs`]: ribs, [`${name}_sts`]: ribs * 2 });
  const cm = (ribs) => round((ribs * 2 / gs) * 10 * 10) / 10;

  return {
    ok: true,
    ...pair("total0", CO), total0_cm: cm(CO),
    ...pair("rback0", rb1), ...pair("rsleeve0", s_preneck), ...pair("front0", f_preneck),
    ...pair("lsleeve0", s_preneck), ...pair("lback0", lb1),

    ...pair("total1", b.neck), total1_cm: cm(b.neck), total1_cm_stretched: round(cm(b.neck) * NECK_RELAX_FACTOR * 10) / 10,
    ...pair("rback1", rb1), ...pair("rsleeve1", b.s1), ...pair("front1", b.f1),
    ...pair("lsleeve1", b.s1), ...pair("lback1", lb1),

    ...pair("reduction_front_before", front_dec_before), ...pair("reduction_front_after", front_dec_after),
    ...pair("reduction_lsleeve_before", lsleeve_dec_before), ...pair("reduction_lsleeve_after", lsleeve_dec_after),
    ...pair("reduction_rsleeve_before", rsleeve_dec_before), ...pair("reduction_rsleeve_after", rsleeve_dec_after),
    ...pair("reduction_seg1a", seg1a), ...pair("reduction_seg1b", seg1b),
    ...pair("reduction_seg1c", seg1c), ...pair("reduction_seg1d", seg1d),

    ...pair("total2", preraglan_ribs),
    ...pair("rback2", rb2), ...pair("rsleeve2", b.s2), ...pair("front2", b.f2),
    ...pair("lsleeve2", b.s2), ...pair("lback2", lb2),

    ...pair("onetime_inc", b.inc), ...pair("onetime_back", gap1), ...pair("onetime_sleeve_each", b.sadd2),
    onetime_sleeve_k2_special: sleeveIncIsK2Special,
    ...pair("onetime_back_incr", backIncPerHalf),
    ...pair("onetime_lback_before", lback_inc_before), ...pair("onetime_lback_after", lback_inc_after),
    ...pair("onetime_rback_before", rback_inc_before), ...pair("onetime_rback_after", rback_inc_after),
    ...pair("onetime_lsleeve_before", lsleeve_inc_before), ...pair("onetime_lsleeve_after", lsleeve_inc_after),
    ...pair("onetime_rsleeve_before", rsleeve_inc_before), ...pair("onetime_rsleeve_after", rsleeve_inc_after),

    ...pair("marker_M1", marker_M1_ribs), ...pair("marker_M2", marker_M2_ribs),
    ...pair("marker_M3", marker_M3_ribs), ...pair("marker_M4", marker_M4_ribs),
    ...pair("onetime_rsleeve_afterM1", onetime_rsleeve_afterM1_ribs),
    ...pair("onetime_lsleeve_afterM3", onetime_lsleeve_afterM3_ribs),
    // ALERT flag (2026-10-12): a sleeve's one-time increase lands ON a
    // marked rib (M1..M4). Pattern still prints; the pipeline emails Yulia
    // so she can check where the marker should go (rule not decided yet).
    onetime_inc_on_marked_rib: (rsleeve_inc_before < 1 || rsleeve_inc_after < 1 || lsleeve_inc_before < 1 || lsleeve_inc_after < 1) ? 1 : 0,
    // 2026-11-09: rule decided (Yulia): markers stay on the first and last
    // ribs of each sleeve. Case 1 = all four marked ribs increased (A,C -> first
    // of their two ribs; B,D -> second). Case 2 = only B and C (front side)
    // increased. 0 = no marked rib increased; 3 = any other combination
    // (not expected; template prints nothing, pipeline holds for approval).
    onetime_marker_case:
      (rsleeve_inc_before >= 1 && rsleeve_inc_after >= 1 && lsleeve_inc_before >= 1 && lsleeve_inc_after >= 1) ? 0
      : (rsleeve_inc_before === 0 && rsleeve_inc_after === 0 && lsleeve_inc_before === 0 && lsleeve_inc_after === 0) ? 1
      : (rsleeve_inc_before >= 1 && rsleeve_inc_after === 0 && lsleeve_inc_before === 0 && lsleeve_inc_after >= 1) ? 2
      : 3,
    onetime_marked_rib_detail: `Right sleeve: ${rsleeve_inc_before} plain rib(s) before / ${rsleeve_inc_after} after the increases; left sleeve: ${lsleeve_inc_before} before / ${lsleeve_inc_after} after (0 = increase on the marked rib).`,

    blocks_full: b.nfull, blocks_light: b.nlight, blocks_rows_each: b.brow, blocks_n_blocks: b.nb,
    funnel_rows, preneck_rows, onetime_rows, chevron_start_block,
    chevron_front_before_ribs, chevron_mc_offset_ribs, plain_raglan_repeats: chevron_start_block - 1, plain_raglan_label,
    chevron_repeats, chevron_repeats_plus1: chevron_repeats + 1, chevron_repeats_minus1: chevron_repeats - 1,
    chevron_before_sequence, chevron_after_sequence, chevron_block_labels,
    chevron_restart_threshold,
    ...pair("sleeve_start", sleeve_start_ribs), ...pair("sleeve_motif_M5", sleeve_motif_M5_rib), ...pair("sleeve_motif_M6", sleeve_motif_M6_rib),
    sleeve_motif_rounds_per_repeat, sleeve_motif_total_rounds, sleeve_motif_repeats: SLEEVE_MOTIF_REPEATS, sleeve_length_cm_target: sleeve_length_cm,
    sleeve_co_sts: SLEEVE_CO_STS,
    // Sleeve pick-up (2026-09-29): underarm sts picked up from the body's
    // cast-on edge, starting at the centre. First section gets the extra rib
    // when UA ribs are odd, so both sections are whole ribs.
    ua_pick_first_sts: 2 * Math.ceil(b.UA / 2),
    ua_pick_last_sts: 2 * Math.floor(b.UA / 2),
    ua_pick_first_minus1_sts: 2 * Math.ceil(b.UA / 2) - 1,
    // set-up round B (2026-10-21): *sl1yo, p1* over these, then the corner decreases
    ua_pick_first_minus2_sts: 2 * Math.ceil(b.UA / 2) - 2,
    ua_pick_last_minus2_sts: Math.max(0, 2 * Math.floor(b.UA / 2) - 2),
    sleeve_round1_sts: b.s4 * 2 + b.UA * 2 + 2, // held + UA + 2 corner sts
    // Post-motif sleeve decreases, at the underarm around the BOR (positions
    // are worded in the template, no counts needed): round 1 = two decreases
    // (-2 ribs / -4 sts), round 2 = one decrease just after BOR (-1 rib / -2 sts).
    // Motif-embedded -4 rounds (round 39 of motif repeats [from]..R)
    sleeve_motif_dec_count, // TDCR_IF sleeve_motif_dec_count>0
    sleeve_motif_dec_from, sleeve_motif_dec_round: SLEEVE_MOTIF_DEC_ROUND,
    // Human-readable motif-number lists for the template ("2 and 3", "1").
    sleeve_motif_dec_list: (() => { const l = []; for (let j = sleeve_motif_dec_from; j <= SLEEVE_MOTIF_REPEATS; j++) l.push(j); return l.length ? (l.length === 1 ? String(l[0]) : l.slice(0, -1).join(", ") + " and " + l[l.length - 1]) : "—"; })(),
    sleeve_motif_nodec_list: (() => { const l = []; for (let j = 1; j < sleeve_motif_dec_from; j++) l.push(j); return l.length ? (l.length === 1 ? String(l[0]) : l.slice(0, -1).join(", ") + " and " + l[l.length - 1]) : "—"; })(),
    sleeve_motif_dec_all: sleeve_motif_dec_count === SLEEVE_MOTIF_REPEATS ? 1 : 0, // 1 = every repeat decreases
    ...pair("sleeve_after_motifs", sleeve_start_ribs - 2 * sleeve_motif_dec_count),
    // dec1 = after ALL -4 rounds (motif + extra); dec2 = after the final -2 round
    ...pair("sleeve_dec1", sleeve_start_ribs - 2 * sleeve_dec_double_rounds),
    ...pair("sleeve_dec2", sleeve_start_ribs - 2 * sleeve_dec_double_rounds - 1),
    sleeve_dec_double_rounds, sleeve_dec_extra, // TDCR_IF sleeve_dec_extra>0
    sleeve_dec_total_sts, sleeve_dec_pct,
    sleeve_motif_repeats_more: SLEEVE_MOTIF_REPEATS - 1, // "repeat rounds 1-40 N more times" (TDCR_IF >0)
    sleeve_motif_end_round: SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds,
    sleeve_plain_rounds, // TDCR_IF sleeve_plain_rounds>0
    sleeve_plain_first_round: SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + 1,
    sleeve_plain_last_round: SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + sleeve_plain_rounds,
    sleeve_dec_extra_round: SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + sleeve_plain_rounds + 3, // extra -4 round (only if sleeve_dec_extra=1)
    sleeve_dec2_round: SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + sleeve_plain_rounds + SLEEVE_DEC_ROUNDS - 1, // the BRP round after it is the block's last round (2026-10-21)
    sleeve_dec2_brp_round: SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + sleeve_plain_rounds + SLEEVE_DEC_ROUNDS,
    // Section-relative numbering (2026-10-27, option C): each sleeve section after the
    // motifs counts its rounds from 1. Final-decreases section = 2 brioche [+ extra -4 round
    // + 3 brioche] + final decrease (BRK) + BRP round.
    sleeve_decsec_final_round: SLEEVE_DEC_ROUNDS - 1,
    sleeve_decsec_brp_round: SLEEVE_DEC_ROUNDS,
    // ribs worked before the final decrease: it sits on the middle 2 ribs (always an even count before it)
    ...pair("sleeve_dec2_before", (sleeve_start_ribs - 2 * sleeve_dec_double_rounds) / 2 - 1),
    sleeve_cuff_first_round: SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + sleeve_plain_rounds + SLEEVE_DEC_ROUNDS + 1,
    sleeve_cuff_rounds, sleeve_cuff_cm: SLEEVE_CUFF_CM, sleeve_cuff_shortened, // TDCR_IF sleeve_cuff_shortened=1
    sleeve_no_motif: SLEEVE_MOTIF_REPEATS === 0 ? 1 : 0, // TDCR_IF sleeve_no_motif=1 (template uses sleeve_motif_repeats=0)
    sleeve_last_round: SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + sleeve_plain_rounds + SLEEVE_DEC_ROUNDS + sleeve_cuff_rounds,
    // round list (2026-10-21): counted from the template's own steps
    round_onetime: rl.onetime, round_divide: rl.divide, round_body_first_chevron: rl.bodyStart,
    round_hem_end: rl.hemEnd, round_chevrons: rl.chevrons.join(" / "),
    // body below the underarm actually knitted after the chevron repeats (divide round .. last body chevron block), for "The body should now measure approximately …" (was the target body_chevron_cm)
    body_after_chevrons_cm: round(((rl.bodyStart + (body_n_blocks ?? 0) * b.brow - rl.divide) * 10 / gr) * 10) / 10,
    // measurement b on the Finished measurements page: KNITTED body length (one-time increase round -> end of hem), like all other finished measurements (2026-10-22, Yulia)
    finished_body_length_cm: rl_body_length_cm,
    round_armhole_cm: rl_armhole_cm, round_body_length_cm: rl_body_length_cm,
    round_below_underarm_cm: rl_below_underarm_cm, round_sleeve_length_cm: rl_sleeve_length_cm,
    sleeve_actual_length_cm: round(((SLEEVE_SETUP_ROUNDS + sleeve_motif_total_rounds + sleeve_plain_rounds + SLEEVE_DEC_ROUNDS + sleeve_cuff_rounds) * 10 / gr) * 10) / 10,
    ...pair("body_hem", body_hem_rows), ...pair("body_chevron_rows_target", body_chevron_rows_target),
    // Correctly named hem fields (body_hem_ribs/_sts above are legacy and
    // misnamed: they hold ROUNDS, not ribs). Round count kept even so the
    // hem ends on a BRP round.
    body_hem_rounds: toMult4(body_hem_rows), body_hem_cm: BODY_HEM_CM,
    // 2026-11-09: first 4-round repeat written out (with decreases), then "work these 4 rounds N times"
    hem_following_repeats: toMult4(body_hem_rows) / 4 - 1,
    body_n_blocks, body_chevron_before_sequence, body_chevron_after_sequence, body_restarts,
    body_lead_in_rows, body_transition_scenario, body_transition_is_5a,
    body_transition_gap_before, body_transition_gap_after,
    light_block_chevron_gap_before, light_block_chevron_gap_after,
    body_length_cm, body_chevron_cm, body_below_underarm_cm, ...chevronTableFields, chevronTotalActiveRows, chevron_restart_row, chevron_max_gap,
    ...prechevronFields,
    chevron_yoke_last_row, chevron_light_row, chevron_transition_row, chevron_body_first_row,
    ...raglanTableFields,
    ...pair("plainend_rback", chevronStartCounts.rback), ...pair("plainend_rsleeve", chevronStartCounts.rsleeve),
    ...pair("plainend_front", chevronStartCounts.front), ...pair("plainend_lsleeve", chevronStartCounts.lsleeve),
    ...pair("plainend_lback", chevronStartCounts.lback),
    ...pair("plainend_total", chevronStartCounts.rback + chevronStartCounts.rsleeve + chevronStartCounts.front + chevronStartCounts.lsleeve + chevronStartCounts.lback),
    reduction_plain_round_first: plain_after_reduction_first,
    reduction_plain_round_last: plain_after_reduction_last,
    preneck_pairs: preneck_rows / 2 - 1, // minus 2 setup rounds (A+B)

    ...pair("total5", Y4_ribs),
    ...pair("front5", f5), ...pair("back5", b5), ...pair("sleeve5", s5),
    ...pair("rback5", rback5), ...pair("lback5", lback5),
    ...pair("front4", b.f4), ...pair("back4", b.b4),
    ...pair("rback4", rback4), ...pair("lback4", lback4),
    ...pair("rsleeve4", rsleeve4), ...pair("lsleeve4", lsleeve4), ...pair("sleeve4", rsleeve4),
    // after the light raglan round -- "Light" row of the Rib Counts table (2026-10-13)
    ...pair("total4", rback4 + rsleeve4 + b.f4 + lsleeve4 + lback4),
    ...pair("bodyonly_M1", bodyonly_M1_ribs), ...pair("bodyonly_M2", bodyonly_M2_ribs),
    ...pair("bodyonly_M3", bodyonly_M3_ribs), ...pair("bodyonly_M4", bodyonly_M4_ribs),

    ...pair("bodyonly_fadd5", fadd5), ...pair("bodyonly_badd5", badd5),
    bodyonly_extra_rows: b.body_only_rows, bodyonly_total_rows: b.total_rows,
    bodyonly_cycles,
    bodyonly_rows_target: Math.round(rows_target * 10) / 10,

    ...pair("frontF", ff), ...pair("backF", bf), ...pair("sleeveF", sf), ...pair("UA", b.UA),
    ...pair("total_body", ff + bf),
    // hem decrease round (2026-11-04)
    hem_dec_active: hemDec.D > 0 ? 1 : 0,
    hem_dec_count_sts: hemDec.D,
    hem_start_sts: 2 * (ff + bf) - hemDec.D,
    hem_dec_pct: Math.round((hemDec.D / (2 * (ff + bf))) * 1000) / 10,
    hem_dec_sequence: hemDecSequence(hemDec),
    round_hem_dec: rl.hemDecRound,
    finished_bust_cm: fin_bust_cm, finished_sleeve_cm: fin_sleeve_cm,

    // ── Mid-yoke checkpoint (2026-11-01) ──
    has_checkpoint, chk_block, chk_block_round: has_checkpoint ? b.brow : 0,
    chk_rounds_from_onetime, chk_abs_round,
    chk_ribs, chk_sts, chk_circ_cm, chk_depth_cm, chk_in_chevron,
    chk_tolerance_pct: CHK_TOLERANCE_PCT,
    chk_resume_link, checkpoint_html,

    // Inputs echoed back -- matches TDCR's convention (needed by the
    // formatter's cover/measurements pages and by the validator).
    bust_cm, upper_arm_cm, neck_cm, armhole_cm, body_length_cm, sleeve_length_cm, gauge_sts, gauge_rows, fit,
    yoke_depth_cm: armhole_cm,
    armhole_actual_cm, armhole_err_cm, armhole_tol_cm: ARMHOLE_TOL_CM,
    chevron_table_max_rows: CHEVRON_TABLE_MAX_ROWS,
    ease_cm: EASE[fit],

    closure_checks,
  };
}

// ---- checkpoint box (2026-11-01) ----
// Knitter-facing box, finished HTML substituted verbatim by the formatter
// (calculator owns rendering). Inline styles match the template's Tip boxes
// (the brioche template has no stylesheet classes).
function renderCheckpointHTML({ chk_block, brow, chk_ribs, chk_sts, chk_circ_cm, chk_depth_cm, link }) {
  const P = 'style="margin:0 0 8px; font-size:12.5px; line-height:1.55;"';
  const LBL = "font-family:'Space Mono',monospace; font-size:9.5px; letter-spacing:0.16em; text-transform:uppercase; color:oklch(0.55 0.12 42);";
  const report = link
    ? `<a href="${escapeHtml(link)}"><b>fill in this short form&nbsp;→</b></a>. It already knows your order; you only enter your measurements.`
    : `email your two measurements, your rib count and the number of raglan increases you have worked to <a href="mailto:${SUPPORT_CONTACT}">${SUPPORT_CONTACT}</a>.`;
  return `<div style="break-inside:avoid; border:1px solid oklch(0.86 0.02 80); background:oklch(0.955 0.012 84); padding:16px 18px;">` +
    `<div style="${LBL} margin-bottom:8px;">Checkpoint</div>` +
    `<p style="margin:0 0 10px; font-family:'Cormorant Garamond',serif; font-weight:600; font-size:22px; line-height:1.15; color:oklch(0.28 0.018 55);">Optional — but worth it: check your measurements</p>` +
    `<p ${P}>Knitting rarely comes out exactly as the swatch promised. If your work is running wider or tighter than this pattern expects, now is the moment to find out, while there is still enough of the yoke left to correct it. Later, there isn't.</p>` +
    `<p ${P}>Stop after you finish <b>Raglan Increase ${chk_block}</b>, i.e. after round ${brow} of it (a BRP round). You should have <b>${chk_ribs} ribs (${chk_sts} sts)</b> on the needle, matching the Raglan Increase ${chk_block} row of the Rib Counts table (marked ◆).</p>` +
    `<div style="margin:10px 0; padding:10px 12px; border-left:2px solid oklch(0.55 0.12 42); background:oklch(0.968 0.012 85);">` +
    `<div style="${LBL} margin-bottom:6px;">Expected at this point</div>` +
    `<p style="margin:0 0 4px; font-size:12.5px; line-height:1.5;">Circumference, all the way around the yoke including both sleeves: <b>${chk_circ_cm} cm</b></p>` +
    `<p style="margin:0; font-size:12.5px; line-height:1.5;">Depth at centre back, from the one-time increase round to the base of the stitches: <b>${chk_depth_cm} cm</b></p>` +
    `</div>` +
    `<p ${P}><b>Block your work first and let it dry completely.</b> You can block with the stitches on the needle cable and knit on from it afterwards; check the cable is long enough that no stitches slip off.</p>` +
    `<p ${P}>To measure, slide the stitches along the cable and let them relax; don't pull the fabric taut. Measure the circumference just above the needle.</p>` +
    `<p ${P}><b>Within ±${CHK_TOLERANCE_PCT}% on both?</b> Carry on, you're on track.</p>` +
    `<p style="margin:0; font-size:12.5px; line-height:1.55;"><b>Outside that on either?</b> ${report} We'll send a revised pattern that picks up from where you are. If the difference is large, we'll review it by hand and tell you your options.</p>` +
    `</div>`;
}

// ---- validation harness ----
const HARNESS = {
  No1: { bust_cm: 80,  upper_arm_cm: 28, neck_cm: 50, armhole_cm: 25,   body_length_cm: 57, sleeve_length_cm: 40, gauge_sts: 10,   gauge_rows: 30, fit: "close" },
  No2: { bust_cm: 97,  upper_arm_cm: 33, neck_cm: 56, armhole_cm: 25.5, body_length_cm: 60, sleeve_length_cm: 44, gauge_sts: 13,   gauge_rows: 37, fit: "relaxed" },
  No3: { bust_cm: 97,  upper_arm_cm: 35, neck_cm: 56, armhole_cm: 25.5, body_length_cm: 60, sleeve_length_cm: 44, gauge_sts: 12.5, gauge_rows: 43, fit: "relaxed" },
  B:   { bust_cm: 76,  upper_arm_cm: 26, neck_cm: 48, armhole_cm: 22,   body_length_cm: 55, sleeve_length_cm: 38, gauge_sts: 8,    gauge_rows: 26, fit: "close" },
  C:   { bust_cm: 122, upper_arm_cm: 42, neck_cm: 60, armhole_cm: 28,   body_length_cm: 65, sleeve_length_cm: 48, gauge_sts: 16,   gauge_rows: 32, fit: "relaxed" },
};

// v2.0: anchor tolerance widened 2->3 ribs; accepted trade-off for
// generalizing to off-center gauges/proportions (see HARNESS B, C).
const NO2_ANCHOR = { total0_ribs: 38, total1_ribs: 35, total2_ribs: 43, onetime_inc_ribs: 8, total5_ribs: 111 };
const NO2_TOLERANCE_RIBS = 3;

// ---- input validation ----
function validateInputs(body) {
  const errors = [];
  const num = (v, name, { min, max } = {}) => {
    const n = parseFloat(v);
    if (!Number.isFinite(n)) { errors.push(`${name} is required and must be a number`); return null; }
    if (min !== undefined && n < min) errors.push(`${name} ${n} is below minimum ${min}`);
    if (max !== undefined && n > max) errors.push(`${name} ${n} is above maximum ${max}`);
    return n;
  };
  const bust_cm = num(body.bust_cm, "bust_cm", { min: 1 });
  const upper_arm_cm = num(body.upper_arm_cm, "upper_arm_cm", { min: 1 });
  const neck_cm = num(body.neck_cm, "neck_cm", { min: 1 });
  const armhole_cm = num(body.armhole_cm, "armhole_cm", { min: 1 });
  const body_length_cm = num(body.body_length_cm, "body_length_cm", { min: 1 });
  const sleeve_length_cm = num(body.sleeve_length_cm, "sleeve_length_cm", { min: 1 }); // not yet used by solve(), but must not be silently dropped
  const gauge_sts = num(body.gauge_sts, "gauge_sts", { min: GAUGE_STS_MIN, max: GAUGE_STS_MAX });
  const gauge_rows = num(body.gauge_rows, "gauge_rows", { min: 1 });
  const fit = String(body.fit ?? "").trim().toLowerCase();
  if (fit !== "close" && fit !== "relaxed") errors.push('fit must be "close" or "relaxed"');
  // 2026-11-01: optional, only used to prefill the checkpoint resume link.
  const email = String(body.email ?? "").trim();
  return { errors, inputs: { bust_cm, upper_arm_cm, neck_cm, armhole_cm, body_length_cm, sleeve_length_cm, gauge_sts, gauge_rows, fit, email } };
}

// ---- HTML rendering ----
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function renderResultHTML(inputs, result) {
  if (!result.ok) {
    return `<section class="result error">
      <h2>No solution found</h2>
      <p>No parity-valid combination was found for these inputs within the search
      space. Try adjusting armhole length, gauge, or fit.</p>
    </section>`;
  }
  const r = result;
  const checks = r.closure_checks;
  const allOk = Object.values(checks).every(Boolean);
  const dist5 = (rb, rs, f, ls, lb) => `Rback ${rb} · Rsleeve ${rs} · Front ${f} · Lsleeve ${ls} · Lback ${lb}`;
  return `<section class="result">
    <h2>Result <span class="badge ${allOk ? "ok" : "fail"}">${allOk ? "closure OK" : "CLOSURE FAILED"}</span></h2>
    <table class="summary">
      <tr><th>Cast-on (pre-neck)</th><td>${r.total0_ribs} ribs (${r.total0_cm} cm) — ${dist5(r.rback0_ribs, r.rsleeve0_ribs, r.front0_ribs, r.lsleeve0_ribs, r.lback0_ribs)}</td></tr>
      <tr><th>Neck (after reduction)</th><td>${r.total1_ribs} ribs (${r.total1_cm} cm flat, ${r.total1_cm_stretched} cm as-worn) — ${dist5(r.rback1_ribs, r.rsleeve1_ribs, r.front1_ribs, r.lsleeve1_ribs, r.lback1_ribs)}</td></tr>
      <tr><th>Funnel rows</th><td>${r.funnel_rows}</td></tr>
      <tr><th>One-time increase</th><td>+${r.onetime_inc_ribs} ribs (back +${r.onetime_back_ribs}, sleeve +${r.onetime_sleeve_each_ribs}/each, front +0)</td></tr>
      <tr><th>Pre-raglan</th><td>${r.total2_ribs} ribs — ${dist5(r.rback2_ribs, r.rsleeve2_ribs, r.front2_ribs, r.lsleeve2_ribs, r.lback2_ribs)}</td></tr>
      <tr><th>Blocks</th><td>${r.blocks_full} full + ${r.blocks_light} light × ${r.blocks_rows_each} rows (${r.blocks_n_blocks} total)</td></tr>
      <tr><th>Checkpoint</th><td>${r.has_checkpoint ? `after raglan increase ${r.chk_block}: ${r.chk_ribs} ribs, ${r.chk_circ_cm} cm around, ${r.chk_depth_cm} cm deep` : "none (fewer than " + CHK_MIN_BLOCKS + " full blocks)"}</td></tr>
      <tr><th>Y4 (pre-divide)</th><td>${r.total5_ribs} ribs — front ${r.front5_ribs}, back ${r.back5_ribs}, sleeve ${r.sleeve5_ribs} each</td></tr>
      <tr><th>Body-only increase</th><td>front +${r.bodyonly_fadd5_ribs}, back +${r.bodyonly_badd5_ribs}, ${r.bodyonly_extra_rows} extra rows appended after blocks (total ${r.bodyonly_total_rows} rows vs ${r.bodyonly_rows_target} target)</td></tr>
      <tr><th>Underarm cast-on</th><td>${r.UA_ribs} ribs (front and back each)</td></tr>
      <tr><th>Finished bust</th><td>${r.frontF_ribs + r.backF_ribs} ribs (${r.finished_bust_cm} cm)</td></tr>
      <tr><th>Finished sleeve</th><td>${r.sleeveF_ribs} ribs (${r.finished_sleeve_cm} cm)</td></tr>
    </table>
    <h3>Closure checks</h3>
    <ul class="checks">
      ${Object.entries(checks).map(([k, v]) => `<li class="${v ? "pass" : "fail"}">${v ? "✓" : "✗"} ${escapeHtml(k)}</li>`).join("\n      ")}
    </ul>
  </section>`;
}

function renderPage({ inputs = {}, result = null, error = null } = {}) {
  const val = (k, d = "") => escapeHtml(inputs[k] ?? d);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Brioche Raglan Calculator</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; color: #222; }
  h1 { font-size: 1.4rem; }
  form { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem 1rem; margin: 1.5rem 0; }
  label { display: flex; flex-direction: column; font-size: 0.85rem; gap: 0.25rem; }
  input, select { padding: 0.4rem; font-size: 1rem; }
  button { grid-column: 1 / -1; padding: 0.6rem; font-size: 1rem; cursor: pointer; }
  table.summary { border-collapse: collapse; width: 100%; margin: 1rem 0; }
  table.summary th, table.summary td { text-align: left; padding: 0.35rem 0.6rem; border-bottom: 1px solid #ddd; }
  table.summary th { width: 40%; color: #555; font-weight: 600; }
  .badge { font-size: 0.75rem; padding: 0.15rem 0.5rem; border-radius: 999px; margin-left: 0.5rem; }
  .badge.ok { background: #d7f5df; color: #16631f; }
  .badge.fail { background: #fbdada; color: #8a1414; }
  ul.checks { list-style: none; padding: 0; }
  ul.checks li.pass { color: #16631f; }
  ul.checks li.fail { color: #8a1414; font-weight: 600; }
  .error { color: #8a1414; }
  .note { font-size: 0.8rem; color: #666; }
</style>
</head>
<body>
  <h1>Brioche Raglan Calculator</h1>
  <p class="note">Solves the yoke, neck through underarm divide. Sleeve below
  divide (motif/decreases), body below divide (chevron/hem), and cuff are not
  yet implemented.</p>
  <form method="POST">
    <label>Bust (cm)<input type="number" step="0.1" name="bust_cm" value="${val("bust_cm", 97)}" required></label>
    <label>Upper arm (cm)<input type="number" step="0.1" name="upper_arm_cm" value="${val("upper_arm_cm", 33)}" required></label>
    <label>Neck (cm)<input type="number" step="0.1" name="neck_cm" value="${val("neck_cm", 56)}" required></label>
    <label>Armhole depth (cm)<input type="number" step="0.1" name="armhole_cm" value="${val("armhole_cm", 25.5)}" required></label>
    <label>Gauge sts/10cm<input type="number" step="0.1" name="gauge_sts" value="${val("gauge_sts", 13)}" required></label>
    <label>Gauge rows/10cm<input type="number" step="0.1" name="gauge_rows" value="${val("gauge_rows", 37)}" required></label>
    <label>Fit
      <select name="fit">
        <option value="relaxed" ${inputs.fit === "relaxed" ? "selected" : ""}>Relaxed</option>
        <option value="close" ${inputs.fit === "close" ? "selected" : ""}>Close</option>
      </select>
    </label>
    <button type="submit">Calculate</button>
  </form>
  ${error ? `<section class="result error"><h2>Error</h2><ul>${error.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul></section>` : ""}
  ${result ? renderResultHTML(inputs, result) : ""}
</body>
</html>`;
}

async function readBody(request) {
  const contentType = request.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return await request.json();
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const form = await request.formData();
    return Object.fromEntries(form.entries());
  }
  try { return await request.json(); } catch { return {}; }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

    // POST always means "machine caller" -- default to JSON regardless of
    // headers, since the pipeline (callWorker) sends neither an Accept
    // header nor ?format=json. HTML is now the opt-in exception, not the
    // default: a POST previously fell back to the full HTML demo page
    // whenever no Accept/format hint was present, which is exactly what
    // callWorker's plain fetch() call always looked like -- silently
    // returning HTML to the pipeline instead of JSON.
    const wantsHtml = url.searchParams.get("format") === "html";

    if (request.method === "GET" && url.pathname === "/harness") {
      const results = {};
      let allOk = true;
      for (const [name, args] of Object.entries(HARNESS)) {
        const r = solve(args);
        results[name] = r;
        if (!r.ok || !Object.values(r.closure_checks).every(Boolean)) allOk = false;
      }
      const no2 = results.No2;
      const anchor = {};
      if (no2.ok) {
        for (const [field, target] of Object.entries(NO2_ANCHOR)) {
          const achieved = no2[field];
          const gap = Math.abs(achieved - target);
          anchor[field] = { target, achieved, gap, ok: gap <= NO2_TOLERANCE_RIBS };
          if (gap > NO2_TOLERANCE_RIBS) allOk = false;
        }
      }
      return new Response(JSON.stringify({ ok: allOk, results, no2_anchor: anchor }, null, 2), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (request.method === "GET") {
      return new Response(renderPage({}), { headers: { ...corsHeaders, "Content-Type": "text/html;charset=UTF-8" } });
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Use GET or POST" }), { status: 405, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Auth (matches tdcr-calculator's convention): required on the POST/API
    // path, which is what the pipeline actually calls. GET (demo form) and
    // GET /harness stay open for convenience -- they run the same pure
    // calculation, no secrets or state changes involved either way.
    const apiKey = request.headers.get("X-API-Key");
    if (!apiKey || apiKey !== env.API_KEY) {
      return new Response(JSON.stringify({ error: "Unauthorised" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let body;
    try {
      body = await readBody(request);
    } catch {
      return new Response(JSON.stringify({ error: "Invalid request body" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const { errors, inputs } = validateInputs(body);
    if (errors.length) {
      if (!wantsHtml) {
        return new Response(JSON.stringify({ error: errors }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      return new Response(renderPage({ inputs: body, error: errors }), { status: 400, headers: { ...corsHeaders, "Content-Type": "text/html;charset=UTF-8" } });
    }

    const result = solve(inputs);

    if (result.ok && !Object.values(result.closure_checks).every(Boolean)) {
      const failed = Object.entries(result.closure_checks).filter(([, v]) => !v).map(([k]) => k);
      const payload = { error: "closure_check_failed", failed, result };
      if (!wantsHtml) {
        return new Response(JSON.stringify(payload), { status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      return new Response(renderPage({ inputs, error: [`Closure check(s) failed: ${failed.join(", ")}`], result }), { status: 422, headers: { ...corsHeaders, "Content-Type": "text/html;charset=UTF-8" } });
    }

    if (!wantsHtml) {
      return new Response(JSON.stringify(result, null, 2), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    return new Response(renderPage({ inputs, result }), { headers: { ...corsHeaders, "Content-Type": "text/html;charset=UTF-8" } });
  },
};

export { solve, HARNESS, NO2_ANCHOR, NO2_TOLERANCE_RIBS, validateInputs, renderCheckpointHTML };