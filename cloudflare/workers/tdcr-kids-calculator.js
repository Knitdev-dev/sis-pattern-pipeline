// TDCR KIDS SWEATER CALCULATOR - Cloudflare Worker   (product No 4)
// v1 — 30 Nov 2026. Forked from tdcr-calculator.js v15 (adult TDCR).
// Spec: project doc claude/tdcr_kids_spec.md — every rule below was agreed
// with Yulia step by step on 30 Nov 2026.
//
// What differs from adult TDCR (all from the child's measurements, no
// look-up tables, no CYC reference check):
//   inputs   chest, neck (base), head, upper arm, wrist on the child;
//            armhole depth, body length, sleeve length on a sweater that fits;
//            ease_cm (chest ease, knitter's choice); room_to_grow; age (ref only)
//   neck     neckline = neck + 2 cm at rib gauge; head check: CO/gs x 1.3
//            >= head + 2 cm, else cast-on raised (STEP 3)
//   short rows  fixed 3 cm back raise, nearest multiple of 4 rounds; none
//            under 4 (STEP 6)
//   upper arm   upper arm + max(5 cm, 50% chest ease) (STEP 2)
//   armhole  measured depth as given (STEP 2)
//   cuff     wrist + 3 cm at rib gauge; cuff rib 5 cm (+3 room to grow)
//   body     measured length (+3 room to grow) − yoke − 5 cm hem
//   sleeve   measured length (+3 room to grow, all in the fold-back cuff)
//
// Everything else (raglan solver, scenarios A/B/C, checkpoint, resume mode,
// parity logic) is the adult engine unchanged — see tdcr-calculator.js.
// Engine changes agreed 30 Nov 2026 (spec 3j):
//   cast-on split  start from the adult split, then move sts body -> sleeves
//                  until sleeve raglan rounds <= body rounds (STEP 5)
//   underarm CO    8% of upper arm + 0.6% per cm of ease, max 22% (STEP 2)
// Correction form: kids' Tally WJ5JaJ (1 Dec 2026).

// ── Compound raglan block solver ───────────────────────────────────────
// Replaces the Bresenham plain-pair spread. Bresenham scattered isolated plain
// pairs through the raglan section, so the cadence alternated between every-2nd
// and every-4th round — a visible break in the raglan line, confirmed in test
// knitting. Instead the section is split into three CONTIGUOUS blocks at two
// cadences:
//
//   block 1 (fast, top)    n1 increases every 2nd round   — neck to shoulder
//   block 2 (slow, middle) n2 increases every r2-th round — across upper chest
//   block 3 (fast, bottom) n3 increases every 2nd round   — upper bust to underarm
//
// This is the "S-curve" compound raglan (Winter, Sher): the body widens quickly
// from neck to shoulder, barely widens across the upper chest, then widens again
// toward the bust, so one constant rate cannot follow it. See also Budd,
// The Knitter's Handy Book of Top-Down Sweaters (linear fast->slow, the two-block
// special case of this when n3 = 0).
//
// Closure:  2*n1 + r2*n2 + 2*n3 = 2*R + S   and   n1 + n2 + n3 = R.
// Substituting n1 + n3 = R - n2 collapses both to  n2 * (r2 - 2) = S, so the
// solver has exactly one degree of freedom: which (r2, n2) pair to pick. The
// split of the remaining fast increases between top and bottom does NOT appear
// in the closure and is therefore a free fit choice.
//
//   R = raglan increase rounds required by the sleeve (raglan_pairs)
//   S = surplus rows to absorb  (= 2 * raglan_plain_pairs)
//
// Picks the SMALLEST slow rate r2 >= 3 that divides S exactly and yields a
// slow-block count n2 <= R. Smallest r2 = smallest change of angle at the block
// boundary, i.e. the least visible break in the raglan line.
//
// PARITY INVARIANT: available_rows is rounded even in Step 10, so S is even.
// For any odd r2 the divisor (r2 - 2) is odd, so every factor of 2 in S survives
// into n2 = S/(r2-2); n2 is therefore even whenever r2 is odd, and r2*n2 is even
// in all cases. The section row count 2*n1 + r2*n2 + 2*n3 stays even, so the
// even-row assumptions downstream still hold even though the repeating unit is
// no longer a 2-round pair.
// ── ARCHES INCREASES (variation, agreed 2 Dec 2026; spec: claude/tdcr_kids_spec.md) ──
// Decorative raglan: blocks of k consecutive increase rounds (k 3–6) + p plain
// rounds (p same in every block). Increase j (1-based) on a raglan line sits at
// round floor((j-1)/k)*(k+p) + ((j-1) mod k) + 1. Body and sleeves share k, p;
// sleeves stop after Gs increases, the body goes on to Gb (body-only rounds).
// Last partial block = Gb mod k (leftover stitches). Spare rounds become plain
// rounds before the first block and after the last, half and half (top gets
// the smaller half). Steady rate (agreed 2 Dec 2026).
const ARCH_K_MIN = 3, ARCH_K_MAX = 6, ARCH_P_MAX = 20, ARCH_P_MAX_OUTLIER = 40;
function archPos(j, k, p) { return Math.floor((j - 1) / k) * (k + p) + ((j - 1) % k) + 1; }
function solveArches(Gs, Gb, avail, kMax) {
  const KMAX = Math.max(ARCH_K_MIN, Math.min(ARCH_K_MAX, kMax || ARCH_K_MAX));
  if (!(Gb > 0) || !(avail > 0)) return null;
  const search = (pMax) => {
    let best = null;
    for (let k = ARCH_K_MIN; k <= KMAX; k++) {
      for (let p = 0; p <= pMax; p++) {
        const used = archPos(Gb, k, p);
        if (used > avail) break;               // used grows with p
        const spare = avail - used;
        const score = spare * 10 + Math.abs(k - 4);
        if (!best || score < best.score) best = { k, p, used, spare, score };
      }
    }
    return best;
  };
  let best = search(ARCH_P_MAX), p_extended = 0;
  // Outlier rule: very few increases over many rounds (e.g. 6 over 38) leave a
  // long plain band even at p = 20. Allow longer plain gaps (up to 40) when the
  // spare rounds would otherwise exceed 4.
  if (best && best.spare > 4) {
    const wide = search(ARCH_P_MAX_OUTLIER);
    if (wide && wide.spare < best.spare) { best = wide; p_extended = 1; }
  }
  if (!best) return null;
  const { k, p, used, spare } = best;
  return {
    k, p, used, spare, p_extended,
    block_rounds: k + p,
    body_blocks: Math.floor(Gb / k), body_rem: Gb % k,
    sleeve_blocks: Math.floor(Gs / k), sleeve_rem: Gs % k,
    sleeve_last_round: Gs > 0 ? archPos(Gs, k, p) : 0,
    spare_top: Math.floor(spare / 2), spare_bottom: spare - Math.floor(spare / 2),
  };
}
// Short-row arches: today's short-row schedule is kept; a line with s increases
// gets one arch of s steps (0..s-1), split into equal arches of <= 6 steps.
function shortRowArches(s) {
  if (!(s > 0)) return [];
  const n = Math.ceil(s / ARCH_K_MAX), out = [];
  for (let i = 0; i < n; i++) out.push(Math.floor(s / n) + (i < s % n ? 1 : 0));
  return out;
}

// ── Arches: pattern text (step 3, 2 Dec 2026) ──
// Increase at step st (sts away from the raglan sts), arches lean: M1L before
// the raglan sts, M1R after (WS: M1Rp before, M1Lp after, so each M1Lp sits above an M1L).
function archIncRS(st, R, nextWord) {
  const m = nextWord ? "next marker" : "marker";
  return st === 0
    ? "knit to " + m + ", M1L, SM, k" + R + ", SM, M1R"
    : "knit to " + st + (st === 1 ? " st" : " sts") + " before " + m + ", M1L, k" + st + ", SM, k" + R + ", SM, k" + st + ", M1R";
}
function archIncWS(st, R, nextWord) {
  const m = nextWord ? "next marker" : "marker";
  return st === 0
    ? "purl to " + m + ", M1Rp, SM, p" + R + ", SM, M1Lp"
    : "purl to " + st + (st === 1 ? " st" : " sts") + " before " + m + ", M1Rp, p" + st + ", SM, p" + R + ", SM, p" + st + ", M1Lp";
}
const capFirst = (t) => t.charAt(0).toUpperCase() + t.slice(1);
// Short rows with arches (rule agreed 2 Dec 2026, Sofia-style): same rows and
// turns as the plain short rows, but each raglan line is increased on EVERY
// row that passes it (RS and WS, out and back) until it has its arch:
// back lines sr/2 increases, front lines (sr-4)/2 — the same totals as the
// plain short rows. Right back: rows 1..; left back: from row 2; right front:
// from the first Phase-2 row; left front: one row later. Then plain.
function renderArchShortRowsHTML(o) {
  const { R, Phase1, Phase2, sr_turn_first, backArches, frontArches, backSteps, frontSteps } = o;
  const counters = { rb: 0, lb: 0, rf: 0, lf: 0 };
  const limit = { rb: backSteps, lb: backSteps, rf: frontSteps, lf: frontSteps };
  // Returns the step for this pass, or -1 when the line is done (plain pass).
  const stepOf = (line) => {
    if (counters[line] >= limit[line]) return -1;
    const arches = (line === "rb" || line === "lb") ? backArches : frontArches;
    let i = counters[line]++;
    for (const a of arches) { if (i < a) return i; i -= a; }
    return 0;
  };
  const sts1 = (n) => n + (n === 1 ? " st" : " sts");
  // One pass over a line: "knit to …, M1L, …, M1R" or null when plain.
  const pass = (rs, line) => {
    const st = stepOf(line);
    if (st < 0) return null;
    // WS is worked in the opposite direction: the stitch before the marker on a
    // WS row sits on the side that has M1R on RS rows, so WS gets M1Rp first
    // and M1Lp after — each M1Lp lands right above an M1L (Sofia: same edge =
    // M1R on RS, M1Rp on WS). Corrected 3 Dec 2026.
    const k = rs ? "k" : "p", L = rs ? "M1L" : "M1Rp", Rr = rs ? "M1R" : "M1Lp";
    const to = rs ? "knit to " : "purl to ";
    return st === 0
      ? to + "marker, " + L + ", SM, " + k + R + ", SM, " + Rr
      : to + sts1(st) + " before marker, " + L + ", " + k + st + ", SM, " + k + R + ", SM, " + k + st + ", " + Rr;
  };
  const rows = [];
  let n = 0;
  const totalRows = Phase1 + Phase2;
  for (let r = 1; r <= totalRows; r++) {
    const rs = r % 2 === 1;
    const inPhase2 = r > Phase1;
    // Which lines are reached: fronts only once the turns have passed them.
    const rfReached = r >= Phase1 + 1;            // right front: first on the first Phase-2 RS row
    const lfReached = r >= Phase1 + 2;            // left front: first on the first Phase-2 WS row
    const parts = []; let inc = 0;
    const add = (txt) => { if (txt) { parts.push(txt); inc += 2; } };
    // Segment list in knitting order. RS: (left front back in), left back,
    // BOR, right back, (right front out). WS: mirror.
    const toBOR = rs ? "knit to BOR marker" : "purl to BOR marker";
    const pre = [], post = [];
    if (rs) {
      if (r > 1) {
        if (lfReached && r > Phase1 + 2) pre.push(["lf"]);
        pre.push(["lb"]);
      }
      post.push(["rb"]); if (inPhase2) post.push(["rf"]);
    } else {
      if (rfReached && r > Phase1 + 1) pre.push(["rf"]);
      pre.push(["rb"]);
      post.push(["lb"]); if (inPhase2) post.push(["lf"]);
    }
    const seg = [];
    const nxt = (t) => t.replace(/ marker, /, " next marker, ").replace(/^(knit|purl) to marker/, "$1 to next marker");
    // Plain passes are written out too (agreed 3 Dec 2026), so the knitter
    // sees every raglan line she crosses: "purl to next marker, SM, p3, SM".
    for (const [ln] of pre) {
      const t = pass(rs, ln);
      if (t) { seg.push(nxt(t)); inc += 2; }
      else seg.push((rs ? "knit" : "purl") + " to next marker, SM, " + (rs ? "k" : "p") + R + ", SM");
    }
    if (r > 1) seg.push(toBOR);
    for (const [ln] of post) {
      const t = pass(rs, ln);
      if (t) { seg.push(r === 1 ? t : nxt(t)); inc += 2; }
      else seg.push((rs ? "knit" : "purl") + " to next marker, SM, " + (rs ? "k" : "p") + R + ", SM");
    }
    // Turn.
    let tail;
    if (!inPhase2) { const pr = Math.floor((r - 1) / 2); tail = (rs ? "knit" : "purl") + " to " + sts1(sr_turn_first - 2 * pr) + " before next marker, turn."; }
    else if (r <= Phase1 + 2) tail = (rs ? "k2" : "p2") + ", turn.";
    else tail = (rs ? "knit" : "purl") + " to 2 sts past last turn, turn.";
    // Review #7 (8 Dec 2026): remind at every row that can pass an earlier turn.
    if (r >= 3) tail = tail.replace(/, turn\.$/, " (working the double stitch from the previous short row as one stitch), turn.").replace(/^(k2|p2), turn\.$/, "$1 (working the double stitch from the previous short row as one stitch), turn.");
    let body = seg.join(", ") + ", " + tail;
    body = body.charAt(0).toUpperCase() + body.slice(1);
    n++;
    rows.push('<div class="instr"><strong>Row ' + n + ' (' + (rs ? "RS" : "WS") + '):</strong> ' +
      body + (inc > 0 ? ' <em>(' + inc + ' sts increased this row)</em>' : '') + '</div>');
  }
  // Intro removed 11 Dec 2026: arches are explained in the Abbreviations.
  return rows.join("\n") + "\n" + '<p style="margin-top:3mm">Knit to BOR marker, working each double stitch from the short rows as one stitch. On the next round, work the remaining double stitches the same way.</p>';
}
// Rounds with arches: defines Rounds A1..Ak (all 4 raglan lines) and, if the
// body goes on after the sleeves, Rounds B1..Bk (body side only); then the
// schedule, block by block, with the checkpoint box after a whole block.
function renderArchRoundsHTML(o) {
  const { R, k, p, Gs, Gb, spare_top, spare_bottom, Y2_total, checkpoint, after } = o;
  const used = archPos(Gb, k, p);
  const type = new Array(used + 1).fill("P");
  for (let j = 1; j <= Gb; j++) type[archPos(j, k, p)] = (j <= Gs ? "A" : "B") + (((j - 1) % k) + 1);
  const needB = Gb > Gs;
  // Round definitions depend only on the label (A/B + step) and R, so the same
  // label means the same round in the original and the revised plan.
  // 13 Dec 2026 (review #19): define only the labels actually worked/used.
  const defRound = (lab) => {
    const isA = lab[0] === "A", i = +lab.slice(1), st = i - 1;
    if (isA) {
      const a = st === 0
        ? "*Knit to marker, M1L, SM, k" + R + ", SM, M1R*"
        : "*Knit to " + st + (st === 1 ? " st" : " sts") + " before marker, M1L, k" + st + ", SM, k" + R + ", SM, k" + st + ", M1R*";
      return '<div class="instr"><strong>Round A' + i + ' (inc):</strong> ' + a +
        ' — repeat * to * 3 more times, knit to end of round. <em>(8 sts increased)</em></div>';
    }
    const b = st === 0
      ? "*Knit to marker, M1L, SM, k" + R + ", SM, knit to marker, SM, k" + R + ", SM, M1R*"
      : "*Knit to " + st + (st === 1 ? " st" : " sts") + " before marker, M1L, k" + st + ", SM, k" + R +
        ", SM, knit to marker, SM, k" + R + ", SM, k" + st + ", M1R*";
    return '<div class="instr"><strong>Round B' + i + ' (body-only inc):</strong> ' + b +
      ' — repeat * to * once more, knit to end of round. <em>(4 body sts increased)</em></div>';
  };
  const sortLabs = (set) => [...set].sort((x, y) => x[0] === y[0] ? +x.slice(1) - +y.slice(1) : (x[0] < y[0] ? -1 : 1));
  // Blocks → signatures
  const L = k + p, blocks = [];
  for (let start = 1; start <= used; start += L) {
    const seg = type.slice(start, Math.min(start + L, used + 1));
    const parts = []; let i = 0;
    while (i < seg.length) {
      if (seg[i] === "P") { let c = 0; while (i < seg.length && seg[i] === "P") { c++; i++; } parts.push({ P: c }); }
      else { const L0 = seg[i][0]; const a = seg[i]; let b = a; i++;
        while (i < seg.length && seg[i] !== "P" && seg[i][0] === L0) { b = seg[i]; i++; }
        parts.push({ from: a, to: b }); }
    }
    let incSts = 0; seg.forEach(t => { if (t[0] === "A") incSts += 8; else if (t[0] === "B") incSts += 4; });
    const txt = parts.map(x => x.P !== undefined
      ? "knit " + x.P + (x.P === 1 ? " round" : " rounds")
      : (x.from === x.to ? "work Round " + x.from : "work Rounds " + x.from + "–" + x.to)).join(", then ");
    blocks.push({ txt, rounds: seg.length, incRounds: seg.filter(t => t !== "P").length, incSts, full: seg.length === L });
  }
  // Checkpoint after the whole block nearest the middle of the arch rounds.
  let chkAfter = -1;
  if (checkpoint && blocks.length >= 3) {
    let bestD = 1e9;
    for (let b = 0; b < blocks.length - 1; b++) {
      if (!blocks[b].full) continue;
      const d = Math.abs((b + 1) * L - used / 2);
      if (d < bestD) { bestD = d; chkAfter = b; }
    }
  }
  const labelsAll = new Set(type.filter(t => t !== "P"));
  const labelsBefore = chkAfter >= 0
    ? new Set(type.slice(1, Math.min((chkAfter + 1) * L, used) + 1).filter(t => t !== "P")) : labelsAll;
  const steps = [];
  if (spare_top > 0) steps.push("Knit " + spare_top + (spare_top === 1 ? " round." : " rounds."));
  let chkInfo = null, roundsSoFar = spare_top, incR = 0, sts = Y2_total;
  for (let b = 0; b < blocks.length;) {
    let e = b;
    while (e + 1 < blocks.length && blocks[e + 1].txt === blocks[b].txt &&
           !(chkAfter >= b && chkAfter <= e)) e++;
    const times = e - b + 1, t = capFirst(blocks[b].txt) + ".";
    const rounds = blocks[b].rounds * times;
    steps.push(times === 1 ? t + " <em>(" + rounds + (rounds === 1 ? " round" : " rounds") + ")</em>"
      : "<strong>" + t + "</strong> Work this a total of <strong>" + times + "</strong> times. <em>(" + rounds + " rounds)</em>");
    for (let q = b; q <= e; q++) { roundsSoFar += blocks[q].rounds; incR += blocks[q].incRounds; sts += blocks[q].incSts; }
    if (chkAfter >= b && chkAfter <= e) {
      chkInfo = { inc_rounds: incR, sts_total: sts, plain_band: p, rounds_from_arches: roundsSoFar };
      steps.push("@@CHECKPOINT@@");
    }
    b = e + 1;
  }
  if (spare_bottom > 0) steps.push("Knit " + spare_bottom + (spare_bottom === 1 ? " round." : " rounds."));
  // 13 Dec 2026 (review #19): "one stitch further…" sentence dropped — it is in
  // the Abbreviations ("Arches increases").
  const intro = '<p>The raglan lines are shaped with arches: <strong>' + k + '</strong> increase rounds, ' +
    (p > 0 ? 'then <strong>' + p + '</strong> plain rounds' : 'with no plain rounds between arches') + '.</p>';
  const makeDefs = (labs) => {
    const ls = sortLabs(labs), A = ls.filter(l => l[0] === "A"), B = ls.filter(l => l[0] === "B");
    if (!ls.length) return "";
    return '<p>These rounds are defined here and referred to in the steps below.</p>' + "\n" +
      A.map(defRound).join("\n") + (B.length ? "\n" + '<p>Once the sleeves are wide enough, only the body is increased:</p>' + "\n" + B.map(defRound).join("\n") : "");
  };
  const box = after ? "\n" + '<div class="stitch-box"><span class="label">After the raglan increases</span>' + after + '</div>' : "";
  // opts.defLabels: labels to define (default: all used); opts.noDefs: none.
  return { chkInfo, labelsAll, labelsBefore, render: (chkHtml, opts = {}) => {
    const defs = opts.noDefs ? "" : makeDefs(opts.defLabels || labelsAll);
    return intro + "\n" + (defs ? defs + "\n" : "") +
      steps.map(x => x === "@@CHECKPOINT@@" ? (chkHtml || "") : '<p class="step">' + x + '</p>').join("\n") + box; } };
}

function compoundRaglanBlocks(R, S, resuming) {
  if (!Number.isInteger(R) || !Number.isInteger(S) || R < 0 || S < 0) return null;
  // No surplus: single fast block, constant every-2nd-round (scenario B).
  if (S === 0) return { n1: R, n2: 0, r2: 2, n3: 0 };
  if (R === 0) return null;             // surplus rows but no increases to spread
  let r2 = 0, n2 = 0;
  for (let r = 3; r <= S + 2; r++) {
    const d = r - 2;
    if (S % d !== 0) continue;
    const c = S / d;
    if (c <= R) { r2 = r; n2 = c; break; }
  }
  if (r2 === 0) return null;            // no feasible slow block
  const F  = R - n2;
  // Remaining fast increases split half above the slow block, half below.
  // Nothing in the closure constrains this — it is a pure fit choice. Half and
  // half is the neutral default; the odd one goes to the TOP block, where
  // shoulder coverage needs it more. If this is ever made adjustable, this is
  // the only line to change.
  //
  // RESUMING: the checkpoint sits at the midpoint of the slow block by
  // construction, so a knitter resuming from it is always mid-slow-block. A
  // leading fast block would speed the raglan up for a round or two and then
  // drop it back to the slow rate — a visible kink in the raglan line exactly
  // where it should be smooth. So the remainder is shaped as slow-then-fast:
  // finish the slow block, then the closing fast block.
  const n1 = resuming ? 0 : Math.ceil(F / 2);
  const n3 = F - n1;
  return { n1, n2, r2, n3 };
}

// ordinal: 2 -> "2nd", 3 -> "3rd", 4 -> "4th". Used for the slow-rate wording,
// which is 3 in most sizes but can be 4, 5, ... when the surplus is large.
function ordinal(n) {
  const t = n % 100;
  if (t >= 11 && t <= 13) return n + "th";
  switch (n % 10) {
    case 1:  return n + "st";
    case 2:  return n + "nd";
    case 3:  return n + "rd";
    default: return n + "th";
  }
}

// ── Raglan block wording (2026-11-16) ──
// "once" instead of "1 times"; the slow block names Round 2 instead of "knit 2
// rounds plain", so every instruction uses the two rounds defined at the top.
function timesWord(n) {
  if (n === 1) return "once";
  if (n === 2) return "twice";
  if (n === 3) return "three times";
  return n + " times";
}
// Repeat notation (Yulia, 17 Nov 2026), aligned with the brioche pattern:
//   * to *   = stitches repeated within one round
//   ** to ** = a block of rounds; always "a total of N times" (N includes the
//              first time), never "N more times".
function repBlock(inner, n) {
  if (n === 1) return inner + '.';
  return '**' + inner + '.** Repeat ** to ** a total of <strong>' + n + '</strong> times.';
}
function blockInstr(rate, n) {
  const inner = rate === 2 ? 'Work Round 1, then Round 2'
                           : 'Work Round 1, then Round 2 ' + timesWord(rate - 1);
  return repBlock(inner, n);
}
function roundsNote(r) { return ' <em>(' + r + ' rounds)</em>'; }

// renderCompoundRaglanHTML: turn the solved compound-raglan blocks into finished
// HTML for the template to substitute verbatim (same ownership principle as the
// rest of the pipeline — the calculator decides wording, the formatter only
// substitutes).
//   blocks:      { n1, n2, r2, n3 } from compoundRaglanBlocks()
//   raglan_sts:  the per-line raglan stitch count (for the Round-1 text)
//   body_only_pairs: number of body-only increase pairs appended after the
//     raglan section (0 for none). Rendered as Round 2A (body-only) + Round 2B.
//   y3:          section stitch counts for the after-raglan box (optional)
// startSection: number of sections already printed above this one. On a fresh
// pattern it is 0 and sections number from 1. On a resumed pattern the worked
// prefix has already used up some numbers, so the remainder continues the
// count rather than restarting at 1 — a knitter holding both PDFs must never
// see two different things both called "Section 2".
// omitIntro: suppress the "worked in N sections" preamble when the worked
// prefix has already introduced the section structure.
// chkHtml / chkInc (2026-11-16): when given, the measurement checkpoint box is
// placed INSIDE the section, right after the increase round it belongs to,
// and that section is split into "repeat k times" / box / "repeat the rest
// MORE times". Before this the box sat after the whole yoke, so knitters only
// met it after they had already knitted past the point it describes.
function renderCompoundRaglanHTML(blocks, raglan_sts, body_only_pairs, y3,
                                  startSection, omitIntro, chkHtml, chkInc) {
  if (!blocks) return "";
  const _start = startSection || 0;
  const n1 = blocks.n1, n2 = blocks.n2, r2 = blocks.r2, n3 = blocks.n3;

  // Knitters were reading these two lines as the first instruction to work
  // rather than as definitions the sections below refer back to.
  const roundsIntro =
    '<p><em>Round 1 and Round 2 are defined here and referred to throughout ' +
    'the sections below.</em></p>';
  const round1 =
    '<div class="instr"><strong>Round 1 (raglan inc):</strong> ' +
    '*Knit to marker, M1R, SM, k' + raglan_sts + ', SM, M1L* — repeat * to * 3 more ' +
    'times, knit to end of round. <em>(8 sts increased)</em></div>';
  const round2 =
    '<div class="instr"><strong>Round 2 (plain):</strong> Knit to end.</div>';

  // Stitch-count box after the raglan increases (before body-only), when the
  // caller supplies the Y3 section counts.
  // Only when body-only rounds follow: otherwise it repeats, number for number,
  // the "yoke complete" box that comes straight after it (Yulia, 16 Nov 2026).
  let afterRaglan = "";
  if (y3 && body_only_pairs && body_only_pairs > 0) {
    const total = y3.rb + raglan_sts + y3.slv + raglan_sts + y3.f +
                  raglan_sts + y3.slv + raglan_sts + y3.lb;
    afterRaglan =
      "\n" + '<div class="stitch-box">' +
      "\n" + '<div class="label">AFTER RAGLAN INCREASES</div>' +
      "\n" + '<strong>' + y3.rb + '</strong> sts (right back) · ' + raglan_sts +
      ' raglan sts · <strong>' + y3.slv + '</strong> sts (right sleeve) · ' + raglan_sts +
      ' raglan sts · <strong>' + y3.f + '</strong> sts (front) · ' + raglan_sts +
      ' raglan sts · <strong>' + y3.slv + '</strong> sts (left sleeve) · ' + raglan_sts +
      ' raglan sts · <strong>' + y3.lb + '</strong> sts (left back)' +
      "\n" + '<br/><strong>Total: ' + total + ' sts</strong>' +
      "\n" + '</div>';
  }

  // Optional body-only section. Round 2A grows the body only; Round 2B is plain.
  let bodyOnly = "";
  if (body_only_pairs && body_only_pairs > 0) {
    bodyOnly =
      "\n" + '<hr class="divider"/>' +
      "\n" + '<h2 class="subsection">Body-Only Increases</h2>' +
      "\n" + '<p>These rounds shape the body only; the sleeves wait.</p>' +
      "\n" + '<div class="instr"><strong>Round 3 (body-only inc):</strong> ' +
      '*Knit to marker, M1R, SM, k' + raglan_sts + ', SM, knit to marker, SM, k' +
      raglan_sts + ', SM, M1L* — repeat * to * once more, knit to end of round. ' +
      '<em>(4 body sts increased)</em></div>' +
      "\n" + '<p style="margin-top:3mm">' +
      repBlock('Work Round 3, then Round 2', body_only_pairs) +
      roundsNote(2 * body_only_pairs) + '</p>';
  }
  bodyOnly = afterRaglan + bodyOnly;

  // ── Compound blocks ──
  // Collect only the non-empty blocks, then number them in knitting order so a
  // suppressed block never leaves a gap in the numbering (small sizes routinely
  // have n2 = 0, and n3 = 0 whenever the fast count is 1).
  const present = [];
  if (n1 > 0) present.push({ n: n1, rate: 2,  where: "neck to shoulder" });
  if (n2 > 0) present.push({ n: n2, rate: r2, where: "across the upper chest" });
  if (n3 > 0) present.push({ n: n3, rate: 2,  where: "to the underarm" });

  let out = "";
  if (present.length > 1 && !omitIntro) {
    out += '<p style="margin-top:3mm">The raglan increases are worked in ' +
           '<strong>' + present.length + '</strong> sections at different rates.</p>';
  }
  let cum = 0;
  present.forEach(function (b, i) {
    const sec = 'Section ' + (_start + i + 1);
    const label = (present.length > 1 || _start > 0)
      ? sec + ' (' + b.where + (_start > 0 && i === 0 ? ', from where you are now' : '') + '):'
      : 'Raglan increases:';
    const contLabel = (present.length > 1 || _start > 0)
      ? sec + ', continued:'
      : 'Raglan increases, continued:';
    // On a resumed pattern (_start > 0) the knitter has already worked part of
    // this section, so a bare "10 times" reads as the total rather than what is
    // left to do. "10 MORE times" removes the ambiguity.
    // Checkpoint inside this block? k = repeats to work before stopping.
    const k = (chkHtml && chkInc > cum && chkInc <= cum + b.n) ? chkInc - cum : 0;
    cum += b.n;
    if (k === 0) {
      out += '<p style="margin-top:3mm"><strong>' + label + '</strong> ' +
             blockInstr(b.rate, b.n) + roundsNote(b.rate * b.n) + '</p>';
      return;
    }
    out += '<p style="margin-top:3mm"><strong>' + label + '</strong> ' +
           blockInstr(b.rate, k) + roundsNote(b.rate * k) +
           ' Then stop and check your measurements (box below).</p>';
    out += "\n" + chkHtml + "\n";
    if (b.n - k > 0) {
      out += '<p style="margin-top:3mm"><strong>' + contLabel + '</strong> ' +
             blockInstr(b.rate, b.n - k) + roundsNote(b.rate * (b.n - k)) + '</p>';
    }
  });

  // When a worked prefix precedes this block it has already defined Round 1
  // and Round 2; repeating them mid-section makes the document read as two
  // patterns stapled together.
  const heads = omitIntro ? "" : (roundsIntro + "\n" + round1 + "\n" + round2 + "\n");
  return heads + out + bodyOnly;
}

// ── Mid-yoke checkpoint ────────────────────────────────────────────────
// solveCheckpoint: locate a mid-yoke position where the knitter stops, blocks,
// and measures, so a gauge drift can be caught while the schedule below still
// has enough unworked rounds to absorb a correction.
//
// The knitter measures WHAT IS ON THE NEEDLE — not a band below it. One stitch
// count, one circumference, one place. Measuring below the needle would put two
// different stitch counts in play at once (the count on the needle vs the count
// at the measured band) and invite the knitter to think their count is wrong.
//
// Anchor, scenario A (slow block present):
//   the end of the m-th slow-block repeat, m = round(n2 / 2) — the midpoint of
//   the slow block. Each slow repeat is [inc round, then (r2 - 1) plain rounds],
//   so this lands the checkpoint on a plain band of (r2 - 1) rounds, keeping the
//   top of the fabric clear of the local distortion an increase round creates.
//
// Anchor, scenarios B and C (no slow block):
//   mid fast block, m = 0, plain band of 1 round. In C the promoted Round 2A's
//   sit at the BOTTOM of the raglan section (promotion is bottom-up), so a
//   midpoint checkpoint is above them whenever raglan_with_body_inc <= half the
//   section; the caller passes rag_paired_top to bound this exactly.
//
//   R_inc        total raglan increase rounds in the section (A2_pairs)
//   blocks       { n1, n2, r2, n3 } or null (B/C)
//   rag_paired_top  raglan inc rounds at the top that are plain-paired (C: A2 -
//                   raglan_with_body_inc; A/B: R_inc)
//   sr_rows      short-row rows already worked at centre back
//   Y2_total     stitch count after short rows
// Returns null when the yoke is too short to place a meaningful checkpoint.
function solveCheckpoint(R_inc, blocks, rag_paired_top, sr_rows, Y2_total) {
  if (!Number.isInteger(R_inc) || R_inc < 4) return null;  // too short to be useful
  let inc_rounds, rounds_from_neck, plain_band;
  if (blocks && blocks.n2 > 0) {
    const m = Math.round(blocks.n2 / 2);
    if (m < 1) return null;
    inc_rounds       = blocks.n1 + m;
    rounds_from_neck = sr_rows + 2 * blocks.n1 + blocks.r2 * m;
    plain_band       = blocks.r2 - 1;
  } else {
    inc_rounds       = Math.round(R_inc / 2);
    rounds_from_neck = sr_rows + 2 * inc_rounds;
    plain_band       = 1;
  }
  // Stitch count: every plain-paired raglan inc round adds 8 sts. In scenario C
  // an inc round beyond rag_paired_top carries a Round 2A, adding 4 body sts on
  // top of the 8. Clamped at 0 so A/B (rag_paired_top === R_inc) reduces to 8n.
  const with_body = Math.max(0, inc_rounds - rag_paired_top);
  const sts_total = Y2_total + 8 * inc_rounds + 4 * with_body;
  return { inc_rounds, rounds_from_neck, plain_band, sts_total };
}

// renderCheckpointHTML: the knitter-facing checkpoint box. Finished HTML, so the
// formatter substitutes it verbatim (calculator owns rendering).
//   chk:      solveCheckpoint() result
//   circ_cm, depth_cm: expected measurements at the checkpoint
//   contact:  support address for out-of-tolerance reports
// ── Resume mode (Phase 2) ──────────────────────────────────────────────
// solveResumeSchedule: re-solve the REMAINDER of the yoke for a knitter who
// stopped at the checkpoint, measured, and came back out of tolerance.
//
// The governing decision: resume targets the ORIGINAL FINISHED MEASUREMENTS,
// not the original stitch counts. Re-targeting counts would be a far smaller
// change but would not fix the fit — which is the whole point. So the targets
// (upper arm, chest, armhole depth) are recomputed at the knitter's EFFECTIVE
// gauge, while everything already on the needle is treated as fixed history.
//
// Two things are immovable and must be treated as boundary conditions:
//   - the stitches on the needle (cur_*), which no amount of solving can change
//   - the rounds already worked (rounds_worked), which are spent from the
//     armhole row budget
// Everything below the checkpoint is free. The solver is the same A/B/C
// machinery as a fresh pattern, run on a reduced budget.
//
// Returns { ok: true, ... } or { ok: false, reason } — a false result means the
// remaining schedule cannot reach the target and the case needs manual review.
// That is a legitimate outcome, not a bug: a knitter who checkpoints very late,
// or whose gauge is far off, may simply have too little yoke left.
//
//   cur         { rb, slv, f, lb, total } stitches on the needle now
//   rounds_worked  rows from below the neckband, including short rows
//   gs_e, gr_e  effective gauge, sts and rows per cm, from the measurements
//   t           { upper_arm_cm, C_cm, target_armhole_cm, Rag, Rag4,
//                 ua_fraction } targets carried over from the original order
function solveResumeSchedule(cur, rounds_worked, gs_e, gr_e, t) {
  const round = Math.round, max = Math.max, min = Math.min, ceil = Math.ceil;
  const roundHalfDownEven = (x) => Math.ceil(x / 2 - 0.5) * 2;

  // ── Targets at effective gauge ──
  // Same derivations the fresh path uses (STEP 8/9/10b), only the gauge differs.
  const T = solveTargets(t.upper_arm_cm, t.C_cm, t.target_armhole_cm,
                         t.ua_fraction, gs_e, gr_e);
  const upper_arm_sts = T.upper_arm_sts;
  const UA_base = T.UA_base;
  const slv_raw = upper_arm_sts - UA_base;
  // Sleeve growth is 2 sts per side per raglan round, so the gap from the
  // CURRENT sleeve count must be even — parity is measured against cur.slv,
  // not against the original Y2_slv.
  const slv_target = (slv_raw - cur.slv) % 2 === 0 ? slv_raw : slv_raw + 1;
  const R_rem = (slv_target - cur.slv) / 2;
  if (R_rem < 0) {
    return { ok: false, reason: "sleeve_already_too_wide",
      detail: "The sleeve is already wider than the target at the measured gauge "
        + "(" + cur.slv + " sts on the needle vs " + slv_target + " wanted). "
        + "No schedule can remove stitches — the yoke would need reknitting." };
  }

  // ── Body target at effective gauge ──
  const body_raw = T.body_raw;
  const cur_body = cur.rb + cur.lb + cur.f;
  // Same mod-4 alignment nudge as STEP 10, measured against the CURRENT body
  // count. Rounds up only, so the fix never undersizes the garment.
  const gap4 = (body_raw - cur_body) % 4;
  const body_target = gap4 === 0 ? body_raw : body_raw + (4 - gap4) % 4;
  const body_sts_needed = body_target - t.Rag4 - UA_base * 2 - cur_body;
  if (body_sts_needed < 0) {
    return { ok: false, reason: "body_already_too_wide",
      detail: "The body is already wider than the target at the measured gauge. "
        + "The yoke would need reknitting." };
  }
  if (body_sts_needed % 4 !== 0) {
    return { ok: false, reason: "body_parity",
      detail: "Body stitches needed (" + body_sts_needed + ") is not divisible by 4 "
        + "after the alignment nudge — needs review." };
  }
  const body_pairs_needed = body_sts_needed / 4;

  // ── Row budget ──
  const target_rows = T.target_rows;
  let available_rows = target_rows - rounds_worked;
  // available_rows must be even for the pair cadence to close. rounds_worked is
  // whatever the knitter actually worked and may be odd, so round DOWN to even
  // — overshooting the armhole is worse than finishing 1 row shallow.
  if (available_rows % 2 !== 0) available_rows -= 1;
  if (available_rows <= 0) {
    return { ok: false, reason: "no_rows_left",
      detail: "At the measured row gauge the yoke has already reached its full "
        + "depth (" + rounds_worked + " rounds worked, " + target_rows
        + " wanted). There is no room left to shape." };
  }
  const half_ar = available_rows / 2;

  // Sleeve growth alone cannot outrun the budget: every raglan round needs a
  // partner row, so R_rem pairs is the floor on the section's height.
  if (R_rem > half_ar) {
    return { ok: false, reason: "sleeve_grows_too_fast",
      detail: "The sleeve needs " + R_rem + " more increase rounds but only "
        + half_ar + " pairs of rows remain. The armhole would end up too deep." };
  }

  // ── Same A/B/C solve as a fresh pattern, on the reduced budget ──
  let scenario, A2_pairs = R_rem, A3_pairs = 0, plain_pairs = 0;
  let blocks = null, promote_in_raglan = 0, promote_in_body_only = 0, doubled = 0;
  let raglan_paired_inc = 0, raglan_with_body_inc = 0;
  let body_only_paired_inc = 0, body_only_consecutive_inc = 0, body_only_doubled_inc = 0;

  if (body_pairs_needed <= half_ar) {
    A3_pairs = body_pairs_needed - R_rem;
    if (A3_pairs < 0) {
      return { ok: false, reason: "sleeve_grows_too_fast",
        detail: "The sleeve needs more increase rounds (" + R_rem + ") than the body ("
          + body_pairs_needed + "). With sleeve-only rounds removed, no schedule fits." };
    }
    plain_pairs = half_ar - R_rem - A3_pairs;
    // resuming = true: no leading fast block (see compoundRaglanBlocks).
    blocks = compoundRaglanBlocks(R_rem, 2 * plain_pairs, true);
    if (blocks === null) {
      return { ok: false, reason: "no_block_schedule",
        detail: "No compound raglan block schedule exists for " + R_rem
          + " increases and " + (2 * plain_pairs) + " surplus rows." };
    }
    scenario = plain_pairs > 0 ? "A" : "B";
    raglan_paired_inc = R_rem;
    body_only_paired_inc = A3_pairs;
  } else {
    scenario = "C";
    A3_pairs = half_ar - R_rem;
    let excess = body_pairs_needed - half_ar;
    promote_in_body_only = min(excess, A3_pairs);
    let rest = excess - promote_in_body_only;
    promote_in_raglan = min(rest, R_rem);
    rest -= promote_in_raglan;
    doubled = min(rest, A3_pairs + promote_in_body_only);
    rest -= doubled;
    if (rest > 0) {
      return { ok: false, reason: "compression_insufficient",
        detail: "The body needs " + rest + " more increase events than the remaining "
          + "rows can carry, even with every plain round promoted and the bottom "
          + "rounds doubled. The armhole is too shallow for the width needed." };
    }
    raglan_paired_inc = R_rem - promote_in_raglan;
    raglan_with_body_inc = promote_in_raglan;
    body_only_paired_inc = A3_pairs - promote_in_body_only;
    body_only_consecutive_inc = 2 * promote_in_body_only - doubled;
    body_only_doubled_inc = doubled;
  }

  // ── Final counts ──
  const fin_slv = cur.slv + 2 * R_rem;
  const fin_rb  = cur.rb + R_rem + raglan_with_body_inc + body_only_paired_inc
                + body_only_consecutive_inc + 2 * body_only_doubled_inc;
  const fin_lb  = cur.lb + R_rem + raglan_with_body_inc + body_only_paired_inc
                + body_only_consecutive_inc + 2 * body_only_doubled_inc;
  const fin_f   = cur.f + 2 * (R_rem + raglan_with_body_inc + body_only_paired_inc
                + body_only_consecutive_inc + 2 * body_only_doubled_inc);
  const fin_total = fin_rb + fin_lb + fin_f + 2 * fin_slv + t.Rag4;

  // Closure: rows used must equal the budget, and body events must equal demand.
  const rows_used = blocks
    ? (2 * blocks.n1 + blocks.r2 * blocks.n2 + 2 * blocks.n3) + 2 * A3_pairs
    : 2 * raglan_paired_inc + 2 * raglan_with_body_inc + 2 * body_only_paired_inc
      + body_only_consecutive_inc + body_only_doubled_inc;
  if (rows_used !== available_rows) {
    return { ok: false, reason: "closure_rows",
      detail: "Row closure failed: " + rows_used + " !== " + available_rows + "." };
  }
  const body_events = R_rem + raglan_with_body_inc + body_only_paired_inc
    + body_only_consecutive_inc + 2 * body_only_doubled_inc;
  if (body_events !== body_pairs_needed) {
    return { ok: false, reason: "closure_body",
      detail: "Body-event closure failed: " + body_events + " !== "
        + body_pairs_needed + "." };
  }

  const B_sts = fin_rb + fin_lb + fin_f + t.Rag4 + UA_base * 2;
  const SL_sts = fin_slv + UA_base;
  return {
    ok: true, scenario, R_rem, blocks,
    A3_pairs, plain_pairs, UA_base,
    raglan_paired_inc, raglan_with_body_inc,
    body_only_paired_inc, body_only_consecutive_inc, body_only_doubled_inc,
    rounds_remaining: available_rows,
    total_rows: rounds_worked + available_rows,
    fin_rb, fin_lb, fin_f, fin_slv, fin_total,
    B_sts, SL_sts,
    chest_cm: +(B_sts / gs_e).toFixed(1),
    upper_arm_cm: +(SL_sts / gs_e).toFixed(1),
    yoke_depth_cm: +((rounds_worked + available_rows) / gr_e).toFixed(1),
  };
}

// solveArchResume (13 Dec 2026): mid-yoke correction for an ARCHES order.
// The checkpoint sits at the end of a whole arch (after its plain rounds), so
// the remaining yoke is a fresh arches plan: same targets as the classic
// resume (effective gauge from the garment), then solveArches on the remaining
// increases and rounds. Arch size may change (Yulia 13 Dec); ALL spare rounds
// go after the last arch (Yulia 13 Dec).
function solveArchResume(cur, rounds_worked, gs_e, gr_e, t, kMax) {
  const T = solveTargets(t.upper_arm_cm, t.C_cm, t.target_armhole_cm,
                         t.ua_fraction, gs_e, gr_e);
  const UA_base = T.UA_base;
  const slv_raw = T.upper_arm_sts - UA_base;
  const slv_target = (slv_raw - cur.slv) % 2 === 0 ? slv_raw : slv_raw + 1;
  const Gs = (slv_target - cur.slv) / 2;
  if (Gs < 0) return { ok: false, reason: "sleeve_already_too_wide",
    detail: "The sleeve is already wider than the target at the measured gauge ("
      + cur.slv + " sts vs " + slv_target + "). The yoke would need reknitting." };
  const cur_body = cur.rb + cur.lb + cur.f;
  const gap4 = (T.body_raw - cur_body) % 4;
  const body_target = gap4 === 0 ? T.body_raw : T.body_raw + (4 - gap4) % 4;
  const body_sts_needed = body_target - t.Rag4 - UA_base * 2 - cur_body;
  if (body_sts_needed < 0 || body_sts_needed % 4 !== 0) return { ok: false,
    reason: body_sts_needed < 0 ? "body_already_too_wide" : "body_parity",
    detail: "Body stitches still needed: " + body_sts_needed + " — needs review." };
  const Gb = body_sts_needed / 4;
  if (Gb < Gs) return { ok: false, reason: "sleeve_grows_too_fast",
    detail: "The sleeve needs " + Gs + " more increase rounds but the body only " + Gb
      + ". Arches share one schedule, so no plan fits — needs review." };
  const avail = T.target_rows - rounds_worked;
  if (avail <= 0) return { ok: false, reason: "no_rows_left",
    detail: "At the measured row gauge the yoke has already reached its full depth ("
      + rounds_worked + " rounds worked, " + T.target_rows + " wanted)." };
  const arch = Gb > 0 ? solveArches(Gs, Gb, avail, kMax) : null;
  if (Gb > 0 && !arch) return { ok: false, reason: "arch_no_fit",
    detail: "No arches plan (k 3–6, p 0–40) fits " + Gb + " body / " + Gs
      + " sleeve increases in " + avail + " rounds — needs review." };
  const spare = arch ? arch.spare : avail;
  const fin_rb = cur.rb + Gb, fin_lb = cur.lb + Gb, fin_f = cur.f + 2 * Gb;
  const fin_slv = cur.slv + 2 * Gs;
  const fin_total = fin_rb + fin_lb + fin_f + 2 * fin_slv + t.Rag4;
  if (fin_total !== cur.total + 8 * Gs + 4 * (Gb - Gs)) return { ok: false,
    reason: "closure_arch_resume", detail: "Stitch closure failed (" + fin_total + ")." };
  const B_sts = fin_rb + fin_lb + fin_f + t.Rag4 + UA_base * 2;
  const SL_sts = fin_slv + UA_base;
  return {
    ok: true, scenario: "ARCH", R_rem: Gs, Gb, arch, UA_base,
    spare_top: 0, spare_bottom: spare,
    A3_pairs: Gb - Gs, plain_pairs: 0, blocks: null,
    raglan_paired_inc: Gs, raglan_with_body_inc: 0,
    body_only_paired_inc: Gb - Gs, body_only_consecutive_inc: 0, body_only_doubled_inc: 0,
    rounds_remaining: avail, total_rows: rounds_worked + avail,
    fin_rb, fin_lb, fin_f, fin_slv, fin_total, B_sts, SL_sts,
    chest_cm: +(B_sts / gs_e).toFixed(1),
    upper_arm_cm: +(SL_sts / gs_e).toFixed(1),
    yoke_depth_cm: +((rounds_worked + avail) / gr_e).toFixed(1),
  };
}

// renderResumeHTML: the "you are here" header for a resumed pattern. The
// schedule itself is rendered by renderCompoundRaglanHTML as normal; this block
// tells the knitter what changed and why, so a revised pattern is not silently
// different from the one they started.
function renderResumeHTML(r, cur, rounds_worked, gs_e, gr_e, orig_gs, orig_gr) {
  return '<div class="checkpoint-box">' +
    "\n" + '<span class="checkpoint-title">Revised from your measurements</span>' +
    "\n" + '<p>This pattern picks up from where you are. Everything above this ' +
    'point you have already knitted — the instructions below replace the rest ' +
    'of the yoke.</p>' +
    "\n" + '<div class="checkpoint-figures">' +
    "\n" + '<span class="label">Your measured gauge</span>' +
    "\n" + '<span class="fig"><strong>' + (gs_e * 10).toFixed(1) + '</strong> sts and <strong>' +
    (gr_e * 10).toFixed(1) + '</strong> rows per 10 cm' +
    ' <em>(the original pattern assumed ' + (orig_gs * 10).toFixed(0) + ' × ' +
    (orig_gr * 10).toFixed(0) + ')</em></span>' +
    "\n" + '<span class="fig">You are at <strong>' + cur.total + '</strong> sts, ' +
    '<strong>' + rounds_worked + '</strong> rounds from below the neckband</span>' +
    "\n" + '</div>' +
    "\n" + '<p>Worked as written below, your sweater will finish at a chest of ' +
    '<strong>' + r.chest_cm + ' cm</strong>, an upper sleeve of <strong>' +
    r.upper_arm_cm + ' cm</strong>, and a yoke depth of <strong>' + r.yoke_depth_cm +
    ' cm</strong> — the measurements your original pattern was designed for.</p>' +
    "\n" + '<p>Keep knitting at the tension you have been using. The schedule below ' +
    'is built around it, so changing needle size now would undo the correction.</p>' +
    "\n" + '</div>';
}

// ── Target derivations ─────────────────────────────────────────────────
// solveTargets: the four gauge-dependent targets a yoke is solved against.
//
// Shared between the fresh path (STEP 8/9/10b) and solveResumeSchedule. A
// resume differs from a fresh pattern in exactly one respect — the gauge it
// converts against — so the conversions themselves must not be duplicated. If
// they were, editing the upper-arm formula in one place would leave resumed
// patterns silently targeting a different sweater from fresh ones, and nothing
// downstream would notice: every internal check would still pass, because each
// path would be self-consistent.
//
// Deliberately NOT included: the mod-4 body alignment nudge and the sleeve
// parity bump. Those are measured against different baselines in each path —
// fresh against Y2_slv and the fresh body count, resume against the stitches
// already on the knitter's needle — so they are genuinely different
// calculations, not duplicated ones.
//
//   upper_arm_cm       finished upper-arm circumference (cm)
//   C_cm               finished chest circumference (cm)
//   target_armhole_cm  target yoke depth (cm)
//   ua_fraction        underarm cast-on as a fraction of upper arm
//   gs, gr             stitch and row gauge, per cm
function solveTargets(upper_arm_cm, C_cm, target_armhole_cm, ua_fraction, gs, gr) {
  const round = Math.round, max = Math.max;
  const roundHalfDownEven = (x) => Math.ceil(x / 2 - 0.5) * 2;
  return {
    upper_arm_sts: round(upper_arm_cm * gs / 2) * 2,
    UA_base: round(max(3, upper_arm_cm * ua_fraction) * gs / 2) * 2,
    body_raw: roundHalfDownEven(C_cm * gs),
    // Rounded to nearest even so available_rows stays even (sr_rows is even by
    // construction), which lets the pair cadence close without half-integers.
    target_rows: round(target_armhole_cm * gr / 2) * 2,
  };
}

// ── Sleeve & cuff schedule ─────────────────────────────────────────────
// solveSleeveSchedule: cuff stitch count + decrease distribution for a sleeve.
//
// Extracted so the fresh path (STEP 15/16/16b) and the resumed path (STEP 16c)
// run the SAME code. A resumed sweater has a different sleeve stitch count at a
// different gauge, so its decrease schedule and cuff count both move — and if
// this logic were duplicated, the two paths would drift apart the first time
// either was edited, producing a resumed pattern whose sleeve quietly disagrees
// with a fresh one.
//
//   SL_sts             sleeve sts after the underarm pick-up
//   upper_arm_cm_fin   finished upper-arm circumference (cm)
//   sleeve_length_cm   underarm to cuff edge (cm)
//   gs_rib_            rib gauge, sts per cm
//   gr_                row gauge, rows per cm
// KIDS (spec 3e/3h): cuff as worn = wrist + 3 cm (replaces the adult
// cuff-to-upper-arm ratio). cuff_rib_cm is 5 cm, 8 cm with room to grow; the
// growing room lives entirely in the fold-back cuff.
//   SL_sts            sleeve sts after the underarm pick-up
//   wrist_cm_         child's wrist (cm)
//   sleeve_total_cm   underarm to cuff edge, incl. room to grow (cm)
//   cuff_rib_cm       cuff rib depth (cm)
//   gs_rib_, gr_      rib gauge sts/cm, row gauge rows/cm
const CUFF_WRIST_EASE_CM = 3;
function solveSleeveSchedule(SL_sts, wrist_cm_, sleeve_total_cm, cuff_rib_cm, gs_rib_, gr_) {
  const round = Math.round, max = Math.max, floor = Math.floor;
  const ratio = null;   // adult field kept for output compatibility; unused
  const cuff_target_cm = wrist_cm_ + CUFF_WRIST_EASE_CM;
  const sleeve_length_cm = sleeve_total_cm;

  // Cuff is worked in half-twisted rib, which runs denser than stockinette, so
  // the conversion uses the rib gauge. Rounded even for the k1tbl/p1 repeat.
  const CU_sts = round(cuff_target_cm * gs_rib_ / 2) * 2;
  const dec_rounds = (SL_sts - CU_sts) / 2;

  const sleeve_stockinette_cm = +(sleeve_length_cm - cuff_rib_cm).toFixed(1);
  const sleeve_stockinette_rows = round(sleeve_stockinette_cm * gr_);
  // Bookended distribution: a gap before the first decrease and after the last,
  // with the non-divisible remainder placed on top.
  const budget_rows = sleeve_stockinette_rows;
  const plain_rows_total = budget_rows - dec_rounds;
  const dec_gap = dec_rounds > 0 ? max(1, floor(plain_rows_total / (dec_rounds + 1))) : 0;
  const dec_end_plain = dec_gap;
  const dec_top_plain = budget_rows - dec_rounds * (dec_gap + 1) - dec_end_plain;
  const dec_every_nth = dec_rounds > 0 ? (dec_gap + 1) : 2;

  return {
    CUFF_TO_UPPERARM_RATIO: ratio,
    cuff_target_cm, CU_sts, dec_rounds,
    dec_rounds_integer: Number.isInteger(dec_rounds),
    cuff_rib_cm, sleeve_stockinette_cm, sleeve_stockinette_rows,
    dec_gap, dec_top_plain, dec_end_plain, dec_every_nth,
    dec_section_rows: dec_rounds * dec_every_nth,
    sleeve_plain_rounds: dec_top_plain + dec_end_plain,
    too_short: dec_top_plain < 0 || dec_gap < 1,
  };
}

// ── Worked prefix (resume) ─────────────────────────────────────────────
// splitWorkedBlocks: how many increase rounds of each original block the
// knitter has already worked. The original raglan section is three blocks in a
// fixed order — n1 fast, n2 slow, n3 fast — so worked rounds fill them from
// the top down: as many as the block holds, or as many as remain, whichever is
// fewer.
//
// The result is also a consistency check on the knitter's two reported numbers.
// The rounds those worked increases consume (2 per fast, r2 per slow) must
// equal the rounds they say they have knitted below the neckband. If they do
// not, the stitch count and the round count describe different positions and
// the case cannot be solved from here.
//
// Returns { w1, w2, w3, rounds_consumed } or null if blocks are absent.
function splitWorkedBlocks(blocks, inc_worked) {
  if (!blocks) return null;
  const w1 = Math.min(inc_worked, blocks.n1);
  const w2 = Math.min(inc_worked - w1, blocks.n2);
  const w3 = inc_worked - w1 - w2;
  if (w3 > blocks.n3) return null;             // more worked than the section holds
  return {
    w1, w2, w3,
    rounds_consumed: 2 * w1 + blocks.r2 * w2 + 2 * w3,
  };
}

// renderWorkedPrefixHTML: the already-knitted part of the raglan section, shown
// as reference rather than instruction. Without it the revised pattern jumps
// straight from the short rows to a schedule that begins partway up the yoke,
// with 25 rounds of the knitter's actual work simply absent from the document —
// which reads as though those rounds were never meant to happen.
//
// Sections keep the numbering and names they had in the original pattern, so a
// knitter can lay the two PDFs side by side and see exactly where the join is.
function renderWorkedPrefixHTML(blocks, w, raglan_sts) {
  const parts = [];
  if (blocks.n1 > 0) parts.push({ n: blocks.n1, worked: w.w1, rate: 2, where: "neck to shoulder" });
  if (blocks.n2 > 0) parts.push({ n: blocks.n2, worked: w.w2, rate: blocks.r2, where: "across the upper chest" });
  if (blocks.n3 > 0) parts.push({ n: blocks.n3, worked: w.w3, rate: 2, where: "to the underarm" });

  let out = '<p><em>Round 1 and Round 2 are defined here and referred to ' +
    'throughout the sections below.</em></p>' +
    "\n" + '<div class="instr"><strong>Round 1 (raglan inc):</strong> ' +
    '*Knit to marker, M1R, SM, k' + raglan_sts + ', SM, M1L* — repeat * to * 3 more ' +
    'times, knit to end of round. <em>(8 sts increased)</em></div>' +
    "\n" + '<div class="instr"><strong>Round 2 (plain):</strong> Knit to end.</div>' +
    "\n" + '<p style="margin-top:3mm">The raglan increases are worked in sections at ' +
    'different rates.</p>' +
    "\n" + '<p><em>The sections below you have already knitted. They are shown so you ' +
    'can confirm where you are; there is nothing to do here.</em></p>';

  parts.forEach(function (b, i) {
    if (b.worked <= 0) return;                 // not reached yet — belongs to the remainder
    const label = 'Section ' + (i + 1) + ' (' + b.where + ')';
    const partial = b.worked < b.n;
    let body;
    body = blockInstr(b.rate, b.worked);
    out += "\n" + '<p style="margin-top:3mm"><strong>' + label + ':</strong> ' + body +
      roundsNote(b.rate * b.worked) +
      ' — <strong>already worked' +
      (partial ? ', ' + b.worked + ' of ' + b.n + ' repeats' : ' in full') +
      '</strong></p>';
  });
  return out;
}

// Wording: Yulia, 16 Nov 2026. formUrl = the correction form (Tally Y5X1Eq)
// prefilled with this order, so the knitter only types her email and the five
// numbers; the pipeline then builds the revised pattern (resume mode).
// KIDS (1 Dec 2026): the kids' correction form (Tally WJ5JaJ), prefilled
// with the whole original kids order as hidden fields, so the pipeline can
// re-derive the original pattern before re-solving the rest of the yoke.
const CORRECTION_FORM = "https://tally.so/r/WJ5JaJ";
function correctionFormUrl(o) {
  const q = [
    ["age", o.age], ["chest", o.chest_cm], ["neck", o.neck_cm], ["head", o.head_cm],
    ["upper_arm", o.upper_arm_cm], ["wrist", o.wrist_cm], ["armhole", o.armhole_cm],
    ["body_len", o.body_length_cm], ["sleeve_len", o.sleeve_length_cm],
    ["ease_cm", o.ease_cm], ["grow", o.room_to_grow ? "yes" : "no"],
    ["gauge_st", o.gauge_sts], ["gauge_row", o.gauge_rows],
    ["raglan_style", o.arch_active ? "arches" : "classic"],
  ].concat(o.exp ? [["exp_rounds", o.exp.rounds], ["exp_sts", o.exp.sts], ["exp_inc", o.exp.inc]] : [])
  .map(function (kv) { return kv[0] + "=" + encodeURIComponent(String(kv[1])); });
  return CORRECTION_FORM + "?" + q.join("&");
}

function renderCheckpointHTML(chk, circ_cm, depth_cm, contact, formUrl) {
  if (!chk) return "";
  const band = chk.plain_band;
  return '<div class="checkpoint-box">' +
    "\n" + '<span class="checkpoint-title">Optional — but worth it: check your measurements</span>' +
    "\n" + '<p>At this point you can check if your sweater is turning out to be the right ' +
    'size, or if the gauge has drifted.</p>' +
    "\n" + '<p>You should be at this point after <strong>' + chk.inc_rounds +
    '</strong> raglan increase rounds, with <strong>' + chk.sts_total +
    '</strong> sts on the needle. ' +
    (band === 1 ? 'The last round was plain.</p>' : 'The last <strong>' + band + '</strong> rounds were plain.</p>') +
    "\n" + '<div class="checkpoint-figures">' +
    "\n" + '<span class="label">Expected at this point</span>' +
    "\n" + '<span class="fig">Circumference, all the way around the yoke including both ' +
    'sleeves: <strong>' + circ_cm + ' cm</strong></span>' +
    "\n" + '<span class="fig">Depth at centre back, from below the neckband to the needle: ' +
    '<strong>' + depth_cm + ' cm</strong></span>' +
    "\n" + '</div>' +
    // Review #17 (13 Dec 2026): the 3 numbers the correction form asks for,
    // so the knitter does not have to work them out.
    (chk.rounds_from_neck ? "\n" + '<div class="checkpoint-figures">' +
    "\n" + '<span class="label">Your position (the form asks for these)</span>' +
    "\n" + '<span class="fig">Rounds worked from below the neckband (including short rows): <strong>' + chk.rounds_from_neck + '</strong></span>' +
    "\n" + '<span class="fig">Stitches on the needle: <strong>' + chk.sts_total + '</strong></span>' +
    "\n" + '<span class="fig">Raglan increase rounds worked: <strong>' + chk.inc_rounds + '</strong></span>' +
    "\n" + '</div>' : '') +
    "\n" + '<p>Measure your work after blocking; check the cable is long enough that no ' +
    'stitches slip off or use two cables and try to measure the circumference at the ' +
    'stitches\' natural distribution. Measure the circumference just above the needle. ' +
    'Measure depth from the end of the neckband (not including it) to the base of the ' +
    'stitches, not to the needle.</p>' +
    "\n" + '<div class="checkpoint-verdict">' +
    "\n" + '<p>If your measurements are within <strong>±5%</strong> of the above on both, ' +
    'we suggest you carry on.</p>' +
    "\n" + '<p>If the measurements are off by more than 5% on either, enter both ' +
    'measurements, your stitch count, and the number of raglan increase rounds worked in ' +
    '<a href="' + formUrl + '">this short form</a> (your order details and the numbers above are already filled in), ' +
    'or email them to <a href="mailto:' + contact + '">' + contact + '</a>. ' +
    'We\'ll send a revised pattern that picks up from where you are, and will provide for a ' +
    'transition from the original pattern. If the difference is too large or there is no ' +
    'plausible solution, we will still tell you your options.</p>' +
    "\n" + '</div>' +
    "\n" + '</div>';
}

export default {
  async fetch(request, env) {

    // ── CORS ─────────────────────────────────────────────────
    const corsHeaders = {
      "Access-Control-Allow-Origin":  "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-API-Key",
      "Content-Type": "application/json",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Use POST" }), { status: 405, headers: corsHeaders });
    }

    // ── Auth (sis-parity #1) ─────────────────────────────────
    // Required X-API-Key header matched against env.API_KEY. Failing closed
    // when env.API_KEY is unset is intentional — that's a deployment
    // misconfiguration, not a reason to silently accept open requests.
    const apiKey = request.headers.get("X-API-Key");
    if (!apiKey || apiKey !== env.API_KEY) {
      return new Response(JSON.stringify({ error: "Unauthorised" }), {
        status: 401, headers: corsHeaders,
      });
    }

    // ── Parse body (sis-parity #4: strip markdown fences) ────
    // If a caller wraps the JSON in ```json ... ``` (e.g. when forwarded
    // through an LLM step), strip the fences before JSON.parse.
    let body;
    try {
      const raw = await request.text();
      const cleaned = raw.replace(/```json/g, "").replace(/```/g, "").trim();
      body = JSON.parse(cleaned);
    } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400, headers: corsHeaders });
    }

    // ── INPUTS (TDCR KIDS) ───────────────────────────────────
    // Spec: claude/tdcr_kids_spec.md (agreed 30 Nov 2026). Every finished
    // dimension comes from the child's measurements + ease — no look-up tables.
    //   On the child:  chest, neck (base), head, upper arm, wrist
    //   On a sweater that fits well: armhole depth, body length, sleeve length
    //   ease_cm: chest ease entered by the knitter
    //   room_to_grow: +3 cm body; +3 cm sleeve, all in a fold-back cuff
    //   age: reference only — never used in any calculation
    const chest_cm          = parseFloat(body.chest_cm);
    const neck_in_cm        = parseFloat(body.neck_cm);
    const head_cm           = parseFloat(body.head_cm);
    const upper_arm_body_cm = parseFloat(body.upper_arm_cm);
    const wrist_cm          = parseFloat(body.wrist_cm);
    const armhole_in_cm     = parseFloat(body.armhole_cm);
    const body_length_in_cm = parseFloat(body.body_length_cm);
    const sleeve_length_cm  = parseFloat(body.sleeve_length_cm);
    const ease_cm           = parseFloat(body.ease_cm);
    const age               = body.age === undefined || body.age === null ? "" : String(body.age).trim();
    const _rtg              = String(body.room_to_grow).trim().toLowerCase();
    const room_to_grow      = (_rtg === "yes" || _rtg === "true" || _rtg === "1") ? 1 : 0;
    const _rs               = String(body.raglan_style || "").trim().toLowerCase();
    const arch_active       = _rs.indexOf("arch") >= 0 ? 1 : 0;   // "arches" variation
    const gauge_sts         = parseFloat(body.gauge_sts);
    const gauge_rows        = parseFloat(body.gauge_rows);
    // Adult TDCR code below still reads bust_cm in a few shared places
    // (Y1 sleeve split, UA fraction, resume form). For kids it is the chest.
    const bust_cm           = chest_cm;

    // ── Resume input (Phase 2) ──
    // Optional. Present when a knitter has stopped at the mid-yoke checkpoint,
    // measured, and needs the rest of the yoke re-solved. All four fields are
    // required together: two describe where the knitter is, two describe what
    // their fabric is actually doing. Any one missing and the request is a
    // normal fresh-pattern request.
    let resume_in = null;
    let resume_input_error = null;
    if (body.resume && typeof body.resume === "object") {
      const rw   = parseFloat(body.resume.rounds_worked);
      const sts  = parseFloat(body.resume.sts_on_needle);
      const circ = parseFloat(body.resume.measured_circ_cm);
      const dep  = parseFloat(body.resume.measured_depth_cm);
      const bad = [];
      if (!Number.isFinite(rw)   || rw   <= 0) bad.push("rounds_worked");
      if (!Number.isFinite(sts)  || sts  <= 0) bad.push("sts_on_needle");
      if (!Number.isFinite(circ) || circ <= 0) bad.push("measured_circ_cm");
      if (!Number.isFinite(dep)  || dep  <= 0) bad.push("measured_depth_cm");
      if (!Number.isInteger(sts)) bad.push("sts_on_needle (must be a whole number)");
      if (!Number.isInteger(rw))  bad.push("rounds_worked (must be a whole number)");
      if (bad.length) {
        resume_input_error = "resume requires positive values for: " + bad.join(", ");
      } else {
        resume_in = { rounds_worked: rw, sts_on_needle: sts,
                      measured_circ_cm: circ, measured_depth_cm: dep };
        // The knitter also reports how many raglan increase rounds they have
        // worked. That number is redundant — the stitch count already pins it —
        // which is exactly why it is worth having: two independent statements
        // of the same fact, so a miscount shows up as a disagreement instead of
        // silently producing a schedule built on the wrong starting point.
        // Optional, so existing callers keep working.
        if (body.resume.inc_rounds_worked !== undefined
            && body.resume.inc_rounds_worked !== null
            && body.resume.inc_rounds_worked !== "") {
          const ir = parseFloat(body.resume.inc_rounds_worked);
          if (!Number.isInteger(ir) || ir < 0) {
            resume_input_error = "resume.inc_rounds_worked must be a non-negative whole number";
          } else {
            resume_in.inc_rounds_worked = ir;
          }
        }
      }
    }
    if (resume_input_error) {
      return new Response(JSON.stringify({ error: resume_input_error }), {
        status: 400, headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    // ── Validation (kids) ──
    const _req = { chest_cm, neck_cm: neck_in_cm, head_cm, upper_arm_cm: upper_arm_body_cm,
                   wrist_cm, armhole_cm: armhole_in_cm, body_length_cm: body_length_in_cm,
                   sleeve_length_cm, ease_cm, gauge_sts, gauge_rows };
    const _bad = Object.entries(_req)
      .filter(([k, v]) => !Number.isFinite(v) || (k === "ease_cm" ? v < 0 : v <= 0))
      .map(([k]) => k);
    if (age === "") _bad.push("age");
    if (_bad.length) {
      return new Response(JSON.stringify({
        error: "required, must be positive numbers: " + _bad.join(", "),
      }), { status: 400, headers: corsHeaders });
    }
    // Range on measurements, not age (spec 1e). Provisional 50–80 cm chest.
    const KIDS_CHEST_MIN = 50, KIDS_CHEST_MAX = 80;
    if (chest_cm < KIDS_CHEST_MIN || chest_cm > KIDS_CHEST_MAX) {
      return new Response(JSON.stringify({
        error: `chest_cm ${chest_cm} is out of range (${KIDS_CHEST_MIN}–${KIDS_CHEST_MAX})`,
      }), { status: 400, headers: corsHeaders });
    }

    // ── HELPERS ──────────────────────────────────────────────
    const gs    = gauge_sts  / 10;
    const gr    = gauge_rows / 10;
    const round = (x) => Math.round(x);
    const floor = (x) => Math.floor(x);
    const ceil  = (x) => Math.ceil(x);
    const max   = (a, b) => Math.max(a, b);
    const min   = (a, b) => Math.min(a, b);
    const roundHalfDownEven = (x) => Math.ceil(x / 2 - 0.5) * 2;
    // English ordinal suffix, e.g. 3 -> "3rd", 6 -> "6th", 21 -> "21st".
    // PATCHED (item #15): the template used to hardcode "th" for every
    // dec_every_nth value, which is wrong for 1/2/3 (and 21/22/23 etc).
    function ordinalSuffix(n) {
      const s = ["th", "st", "nd", "rd"];
      const v = n % 100;
      return n + (s[(v - 20) % 10] || s[v] || s[0]);
    }

    // RIB_GAUGE_RATIO = rib sts/10cm ÷ stockinette sts/10cm for the
    // HALF-twisted rib (k1 tbl, p1) used throughout this pattern (collar,
    // cuff, hem).
    // Measured swatch (2026-07): unstretched/tight ratio = 1.64.
    // The working value is deliberately LOWER (1.25): the calculator
    // converts *worn* target circumferences (neck_cm, cuff_target_cm)
    // into rib stitch counts, and rib sits under slight stretch in wear,
    // so the as-worn effective ratio applies, not the relaxed one.
    // Do NOT plug in the unstretched 1.64: CO_sts feeds the Y1 yoke
    // start directly (collar→yoke has no stitch-count change → yoke
    // would flare ~64%), and CU_sts would exceed SL_sts at many sizes
    // (negative dec_rounds → pipeline breaks).
    // Defined here (not just at the cuff, Step 15) because the neck
    // cast-on (Step 3) also needs it — the collar is rib too.
    const RIB_GAUGE_RATIO = 1.25;
    const rib_gauge_sts   = +(gauge_sts * RIB_GAUGE_RATIO).toFixed(1);
    const gs_rib          = rib_gauge_sts / 10;

    // PATCHED (item #37): single-value flag so the template's TDCR_IF can
    // pick exactly one of the two collar round-count branches (9/10/19 vs
    // 6/7/13 rounds) instead of printing both and asking the knitter to
    // choose. Threshold stays on stockinette gauge_sts, matching the
    // original branch design (it's about overall fabric density, not the
    // rib stitch itself).
    const collar_dense_gauge = gauge_sts > 15 ? 1 : 0;

    // ── STEP 1: Ease (kids) ──────────────────────────────────
    // Chest ease is entered by the knitter in cm (spec 1b). No fit tiers.

    // ── STEP 2: Finished chest + shared targets (kids) ───────
    const C_cm = chest_cm + ease_cm;
    // Spec 3d: upper arm = upper arm + max(5 cm, 50% of chest ease).
    const UPPER_ARM_EASE_MIN_CM = 5;
    const UPPER_ARM_EASE_SHARE  = 0.5;
    const upper_arm_ease_cm = Math.max(UPPER_ARM_EASE_MIN_CM, UPPER_ARM_EASE_SHARE * ease_cm);
    const upper_arm_cm = upper_arm_body_cm + upper_arm_ease_cm;
    // Spec 3f: yoke depth = the measured armhole depth as given.
    const target_armhole_cm = armhole_in_cm;
    // Underarm cast-on fraction (agreed 30 Nov 2026, spec 3j): grows with
    // ease — 8% of the finished upper arm + 0.6% per cm of chest ease, capped
    // at 22% (the adult maximum). A large sleeve on a short child's yoke can't
    // otherwise fit its raglan increases (Elisa: 33 cm sleeve, 18 cm yoke).
    // 0.6%/cm is an estimate. Min 3 cm applies inside solveTargets.
    const UA_FRACTION_KIDS = Math.min(0.22, 0.08 + 0.006 * ease_cm);
    const _T = solveTargets(upper_arm_cm, C_cm, target_armhole_cm,
                            UA_FRACTION_KIDS, gs, gr);
    const Y5_body_st_raw = _T.body_raw;

    // ── STEP 3: Neck cast-on + head check (kids, spec 3b) ────
    // Neckline as worn = neck + 2 cm, at the rib gauge, rounded even.
    // Head check: rib assumed to stretch to 1.3x stockinette width
    //   stretched_cm = CO_sts / gs x 1.3  must be >= head + 2 cm;
    // if not, the cast-on goes up 2 sts at a time until it is.
    // 1.3 measured 30 Nov 2026: Yulia's 12-st sample (6.1 cm in stockinette)
    // stretches to 8 cm in half-twisted rib → 8 / 6.1 ≈ 1.3 (was a 1.2 guess).
    const NECKLINE_EASE_CM   = 2;
    const HEAD_CLEARANCE_CM  = 2;
    const RIB_STRETCH_FACTOR = 1.3;
    const neck_cm = neck_in_cm + NECKLINE_EASE_CM;
    const CO_from_neck = round(neck_cm * gs_rib / 2) * 2;
    const head_needed_cm = head_cm + HEAD_CLEARANCE_CM;
    let CO_sts = CO_from_neck;
    while (CO_sts / gs * RIB_STRETCH_FACTOR < head_needed_cm) CO_sts += 2;
    const co_raised_for_head = CO_sts > CO_from_neck ? 1 : 0;
    const neck_stretched_cm  = +(CO_sts / gs * RIB_STRETCH_FACTOR).toFixed(1);
    const head_check_ok      = neck_stretched_cm >= head_needed_cm;

    // Folded neckband, ~2 cm finished (spec 1d). Each half = 2 cm x row gauge
    // (min 3 rounds), then a purl fold round, then the second half.
    const NECKBAND_DEPTH_CM = 2;
    const collar_half_rounds   = Math.max(3, round(NECKBAND_DEPTH_CM * gr));
    const collar_fold_round    = collar_half_rounds + 1;
    const collar_second_start  = collar_half_rounds + 2;
    const collar_total_rounds  = 2 * collar_half_rounds + 1;

    // Neckband flare (agreed 30 Nov 2026): the folded band lies flat around the
    // base of the neck, so its outer edge — where the stockinette starts — is
    // a ring 2 cm further out: circumference + 2*pi*2 cm (~12.6 cm). Without
    // this the band can't lie flat and climbs up the neck. One increase round
    // after the neckband takes the cast-on up to that count; the rib stretches
    // enough to bridge the two edges (CO x 1.3 stretch > outer edge).
    // ABANDONED 7 Dec 2026 (Yulia; test knit: neck far too wide; standard
    // top-down patterns go straight from the neckband into the yoke): no
    // flare. The yoke starts with the cast-on count; only a ±2 parity
    // adjustment (below) may add 2 sts in the round after the neckband.
    const NECK_FLARE = false;
    const yoke_start_cm = NECK_FLARE ? neck_cm + 2 * Math.PI * NECKBAND_DEPTH_CM : 0;
    // let: STEP 5 may move it by 2 sts to keep the body on the target chest
    // (see "body parity" there).
    let Y1_sts = Math.max(CO_sts, round(yoke_start_cm * gs / 2) * 2);

    // ── STEP 4: Raglan sts per line ──────────────────────────
    // Moved here (was Step 8) so Rag4 is available for Step 5.
    // v6 fix: Y1 distribution uses Rag4 instead of hardcoded 12.
    const Rag  = Math.max(2, Math.min(4, round(1.43 * gs)));
    const Rag4 = Rag * 4;

    // ── STEP 6: Short rows ───────────────────────────────────
    // Phase 1 = the short rows where increases are made only within the
    // back and sleeve sections (the turns have not yet reached far enough
    // around to involve the front).
    // Phase1 must be a multiple of 4 rows (EVEN pair count) so each sleeve's
    // Phase-1 gain (1 st/pair) is even — required for the k1tbl/p1 cuff rib.
    // Round to NEAREST 4 (rounding up overshoots the back-neck lift band).
    // KIDS (spec 3c): fixed 3 cm raise. Total short-row rounds = 3 cm x row
    // gauge, rounded to the nearest multiple of 4; under 4 -> no short rows.
    // Split as adult (Phase1 ~4/14 of the total, multiple of 4 for sleeve
    // parity); the adult 4 + 4 minimum is dropped.
    const BACK_RAISE_CM = 3;
    const sr_total_rows = Math.round(BACK_RAISE_CM * gr / 4) * 4;
    const has_short_rows = sr_total_rows >= 4 ? 1 : 0;
    const Phase1   = sr_total_rows >= 8
      ? Math.max(4, Math.round(sr_total_rows * (4 / 14) / 4) * 4) : 0;
    const Phase2   = has_short_rows ? sr_total_rows - Phase1 : 0;
    const SR_extra = max(0, (Phase2 - 4) / 2);

    const SHORT_ROW_GAINS = [];
    for (let i = 0; i < Phase1 / 2; i++) {
      SHORT_ROW_GAINS.push([0, 0, 0, 1, 1]);
      SHORT_ROW_GAINS.push([1, 1, 0, 0, 0]);
    }
    if (has_short_rows) {   // kids: no short rows at all when the raise is < 4 rounds
      SHORT_ROW_GAINS.push([0, 0, 1, 2, 1]);
      SHORT_ROW_GAINS.push([1, 2, 1, 0, 0]);
      SHORT_ROW_GAINS.push([0, 0, 1, 2, 1]);
      SHORT_ROW_GAINS.push([1, 2, 1, 0, 0]);
    }
    for (let i = 0; i < SR_extra; i++) {
      SHORT_ROW_GAINS.push([0, 0, 1, 2, 1]);
      SHORT_ROW_GAINS.push([1, 2, 1, 0, 0]);
    }
    const SR = SHORT_ROW_GAINS.reduce(
      (acc, row) => acc.map((v, i) => v + row[i]), [0, 0, 0, 0, 0]
    );
    const SR_total_increases = SHORT_ROW_GAINS.reduce(
      (acc, row) => acc + row.reduce((a, b) => a + b, 0), 0
    );
    const sr_rows = Phase1 + Phase2;

    // ── STEP 5: Y1 sleeve + section counts (kids: balanced split) ──
    // Moved after the short rows (their gains do not depend on Y1).
    // Adult TDCR splits the cast-on with an adult regression on bust
    // (Y1_slv_cm = 0.0486 x bust + 2.06). Children's arms are large relative
    // to the chest, so that split leaves the sleeves needing MORE raglan
    // increase rounds than the body — impossible without sleeve-only rounds.
    // KIDS: start from the adult split, then move 2 sts from the body to each
    // sleeve until the sleeve needs no more increase rounds than the body.
    // Each step: sleeve rounds −1, body rounds +1.
    const Y1_slv_cm      = 0.0486 * bust_cm + 2.06;
    const Y1_slv_adult   = round(Y1_slv_cm * gs / 2) * 2;
    const Y1_F_EXTRA_CM  = 1.9;
    const Y1_f_extra_sts = round(Y1_F_EXTRA_CM * gs / 2) * 2;
    const _ua0   = _T.UA_base;
    const _slv4  = _T.upper_arm_sts - _ua0;
    const _bodyT = _T.body_raw;
    const _gainS = SR[1], _gainB = SR[0] + SR[2] + SR[4];
    const _pairs = (sv) => {
      const ps = (_slv4 - (sv + _gainS)) / 2;
      const pb = (_bodyT - Rag4 - 2 * _ua0 - (Y1_sts - Rag4 - 2 * sv + _gainB)) / 4;
      return { ps, pb };
    };
    let Y1_slv = Y1_slv_adult;
    // Keep each back half >= 2 sts (Y1_back_total >= 4).
    while (_pairs(Y1_slv).ps > _pairs(Y1_slv).pb
           && (Y1_sts - Rag4 - 2 * (Y1_slv + 2) - Y1_f_extra_sts) / 2 >= 4) {
      Y1_slv += 2;
    }
    // Body parity (Yulia, 30 Nov 2026: hit the chest target, don't overshoot).
    // The raglan schedule adds body sts in 4s, so (chest target − body after
    // short rows) must be a multiple of 4. The adult engine fixes a gap by
    // ROUNDING THE CHEST UP 2 sts. Kids: instead change the neckband increase
    // round by 2 sts (the flare is approximate anyway), so the chest lands on
    // target: whichever of ±2 is nearer the flare target, never below the cast-on.
    {
      const y1body = (y1) => y1 - Rag4 - 2 * Y1_slv + _gainB;
      // 10 Dec 2026 (Yulia): no increases in the round after the neckband.
      // The yoke starts at the cast-on count; a parity gap is left to the
      // engine's adult rule (chest rounded UP 2 sts, about 1 cm).
      void y1body;
    }
    const neck_inc_sts = Y1_sts - CO_sts;
    const neck_inc_every = neck_inc_sts > 0 ? Math.floor(CO_sts / neck_inc_sts) : 0;
    const neck_inc_text = (Y1_sts !== CO_sts) ? "ERROR: neckband round must have no increases" : 'Knit 1 round.';
    const _unused_neck_text = neck_inc_sts > 0
      ? 'Knit 1 round, increasing <strong>' + neck_inc_sts + '</strong> sts evenly spaced '
        + '(M1L about every ' + neck_inc_every + ' sts). <em>(' + Y1_sts + ' sts)</em>'
      : 'Knit 1 round plain.';
    const y1_sleeve_shift_sts = Y1_slv - Y1_slv_adult;
    const Y1_remaining   = Y1_sts - Rag4 - 2 * Y1_slv;
    const Y1_back_total  = (Y1_remaining - Y1_f_extra_sts) / 2;
    const Y1_rb          = floor(Y1_back_total / 2);
    const Y1_lb          = Y1_back_total - Y1_rb;
    const Y1_f           = Y1_back_total + Y1_f_extra_sts;
    const Y1_total       = Y1_sts;
    const Y1_closure     = (Y1_rb + Rag + Y1_slv + Rag + Y1_f + Rag + Y1_slv + Rag + Y1_lb) === Y1_sts;

    // ── STEP 6b: Short-row template fields ───────────────────
    // The pattern template renders Rows 1-4 as fixed single-point shaping
    // rows; Phase1 is gauge-scaled and may need one extra row pair beyond
    // that baseline of 4. Phase1_extra_pairs/extra_row_n/extra_turn_sts let
    // the template show that extra pair (when present) without the
    // formatter doing any arithmetic of its own — it only substitutes
    // values that already exist in this JSON.
    // KNOWN LIMITATION: the template's TDCR_IF block only supports ONE
    // extra pair. If Phase1_extra_pairs > 1 (denser gauges), this still
    // needs manual pattern review — flag any such case in QA.
    const Phase1_extra_pairs = max(0, (Phase1 - 4) / 2);
    const extra_row_n        = 5;
    const extra_row_n_plus1  = 6;
    const extra_turn_sts     = 2;
    // Deepest (first) short-row turn: German short rows step IN by 2 sts each
    // pair, so the very first turn must be the furthest from the marker.
    // For (Phase1/2) single-point pairs the first turn is Phase1 sts before
    // the marker, then 2 fewer on each successive pair down to 2.
    const sr_turn_first = Phase1;
    // Each successive short-row pair turns 2 sts closer to the marker than
    // the previous pair: Row1/2 = sr_turn_first, Row3/4 = sr_turn_first-2,
    // Row5/6 (extra pair) = sr_turn_first-4. Expressed "X sts before next
    // marker" so each value is absolute from the marker, not relative.
    const sr_turn_2 = sr_turn_first - 2;
    const sr_turn_3 = sr_turn_first - 4;
    // GUARD: the first (deepest) short-row turn eats sr_turn_first sts before
    // the marker. It must not exceed the sleeve stitch width (Y1_slv), or the
    // turn would run past the raglan into/through the sleeve and the geometry
    // breaks. Hard-fail (flag for review) rather than silently capping.
    const sr_turn_too_deep = (sr_turn_first > Y1_slv);

    // Row5-8 labels shift by 2 for each extra single-point pair rendered.
    // KIDS: Phase1 may be 0 (raise of only 4 rounds), so count from Phase1
    // itself (adult: 4 + 2 x extra pairs + 1, the same when Phase1 >= 4).
    const Row5_n = Phase1 + 1;
    const has_phase1 = Phase1 >= 4 ? 1 : 0;
    const Row6_n = Row5_n + 1;
    const Row7_n = Row6_n + 1;
    const Row8_n = Row7_n + 1;

    // ── STEP 7: Y2 section counts ────────────────────────────
    const Y2_rb      = Y1_rb   + SR[0];
    const Y2_lb      = Y1_lb   + SR[4];
    const Y2_f       = Y1_f    + SR[2];
    const Y2_slv     = Y1_slv  + SR[1];
    const Y2_total   = Y1_sts  + SR_total_increases;
    const Y2_body    = Y2_rb + Y2_lb + Y2_f;
    const Y2_closure = (Y2_rb + Rag + Y2_slv + Rag + Y2_f + Rag + Y2_slv + Rag + Y2_lb) === Y2_total;

    // ── STEP 8: Upper arm target ─────────────────────────────
    // PATCHED v13: intercepts re-derived for the new C_cm range. Calibration
    // target = standards-report set-in chart M values + ~5 cm raglan offset:
    //   close (0):     0.18·96.5 + 17.5 = 34.87  → set-in 30.5 + 4.4 ≈ raglan 35
    //   relaxed (+7.5):0.18·104   + 18.5 = 37.22  → set-in 32   + 5   ≈ raglan 37
    //   oversized(+20):0.18·116.5 + 19.0 = 39.97  → set-in 35   + 5   ≈ raglan 40
    // Plus-size upper arms still come out 2-3 cm narrow (linear formula
    // breaks down beyond ~120 cm bust); same caveat as v12.
    function upperArmIntercept(ease) {
      if (ease === "close")     return 17.5;
      if (ease === "relaxed")   return 18.5;
      if (ease === "oversized") return 19.0;
      return 18.5;
    }
    const upper_arm_sts = _T.upper_arm_sts;

    // ── STEP 9: UA base + raglan pairs ───────────────────────
    function uaFraction(ease, bust) {
      if (ease === "close") return bust < 130 ? 0.08 : 0.16;
      return Math.min(0.22, 0.08 + max(0, bust - 80) * 0.002);
    }
    const UA_base      = _T.UA_base;
    const Y4_slv_raw   = upper_arm_sts - UA_base;
    const Y4_Sleeve_st_full = (Y4_slv_raw - Y2_slv) % 2 === 0 ? Y4_slv_raw : Y4_slv_raw + 1;
    const raglan_pairs_full = (Y4_Sleeve_st_full - Y2_slv) / 2;
    // v15 PATCH (2026-11-10, small sizes): sleeve-only rounds are not allowed, so
    // the sleeve can never get more raglan increase rounds than the body. For
    // small busts (80-85 cm) the sleeve target can need 1-2 rounds more than
    // the body. Instead of failing, give the sleeve the body's count: the upper
    // arm comes out 2 sts narrower per round dropped (max 4 sts, ~2 cm at
    // fine gauges). More than 2 rounds short still fails (sleeve_grows_too_fast).
    // The finished upper arm reported later is derived from the realised
    // sleeve stitches, so it reflects this automatically.
    const _pre_gap   = (Y5_body_st_raw - Y2_body) % 4;
    const _pre_tgt   = _pre_gap === 0 ? Y5_body_st_raw : Y5_body_st_raw + 2;
    const _pre_bpn   = (_pre_tgt - Rag4 - UA_base * 2 - Y2_body) / 4;
    const sleeve_inc_shortfall =
      (Number.isInteger(_pre_bpn) && Number.isInteger(raglan_pairs_full) &&
       raglan_pairs_full > _pre_bpn && raglan_pairs_full - _pre_bpn <= 2)
        ? raglan_pairs_full - _pre_bpn : 0;
    const raglan_pairs = raglan_pairs_full - sleeve_inc_shortfall;
    const Y4_Sleeve_st = Y4_Sleeve_st_full - 2 * sleeve_inc_shortfall;
    const raglan_pairs_integer = Number.isInteger(raglan_pairs) && raglan_pairs >= 0;

    // Step 9 computes preliminary Y3 assuming all raglans are full raglans.
    // (Sleeve-only rounds have been removed; A1_pairs is always 0.) The body
    // counts are corrected after Step 11 once the scenario is known.
    let Y3_rb      = Y2_rb  + raglan_pairs;
    let Y3_slv     = Y2_slv + 2 * raglan_pairs;
    let Y3_lb      = Y2_lb  + raglan_pairs;
    let Y3_f       = Y2_f   + 2 * raglan_pairs;
    let Y3_total   = Y2_total + raglan_pairs * 8;
    let Y3_closure = false; // deferred — set after Y3 is finalised in Step 11

    // ── STEP 10: Body-only rounds needed ─────────────────────
    // Body sts needed above Y2 (UA fixed at UA_base — no overflow mechanism).
    // Raglan rounds deliver 4 body sts each; remaining sts come from bop rounds.
    //
    // PATCH (parity fix): Rag4 and UA_base*2 are always %4===0 by construction
    // (Rag4 = Rag*4; UA_base is itself rounded to an even number, so UA_base*2
    // is a multiple of 4). That means body_sts_needed's divisibility by 4 is
    // determined entirely by (Y5_body_st_raw − Y2_body) mod 4. Y5_body_st_raw
    // is only ever rounded to the nearest *even* number (roundHalfDownEven),
    // not to a multiple of 4, so on some bust/gauge/ease combinations it lands
    // 2 sts off from Y2_body mod 4 — and the raglan/body-only round schedule
    // (Step 11) has no remainder mechanism to absorb that, so it fails closed
    // (raglan_pairs_non_integer / Y3_closure / Y4_closure all fail together).
    //
    // Fix: nudge the chest stitch target up by the minimum amount needed (0 or
    // +2 sts, i.e. ≤1cm finished chest) to restore mod-4 alignment. Rounding
    // UP (never down) means the fix never undersizes the garment relative to
    // what the customer asked for. Y5_body_st_raw is otherwise unused anywhere
    // else in the file (no other closure check references it), so this is a
    // fully isolated change — the actual finished_chest_cm reported to the
    // customer is derived later from the realized schedule output (B_sts),
    // so it will automatically reflect this small adjustment.
    const Y5_parity_gap     = (Y5_body_st_raw - Y2_body) % 4;
    const Y5_body_st_target = Y5_parity_gap === 0 ? Y5_body_st_raw : Y5_body_st_raw + 2;
    const body_sts_needed  = Y5_body_st_target - Rag4 - UA_base * 2 - Y2_body;
    const body_from_raglan = raglan_pairs * 4;
    const body_remaining   = max(0, body_sts_needed - body_from_raglan);
    const bop_rounds       = ceil(body_remaining / 4);

    // ── STEP 11: Target armhole + unified Bresenham ──────────
    // All increase rounds (raglan + bop) are scheduled together across the
    // full available rows above Y2.  No sequential phases, no overflow to UA.
    // Rounds 1..raglan_pairs  → raglan type (+4 body, +4 sleeve per round)
    // Rounds raglan_pairs+1.. → body-only type (+4 body, +0 sleeve per round)
    // PATCHED v13: aligned with SIS-v3 lookupArmholeDepth + 4 cm raglan offset.
    //   Patty Lyons: raglan armholes run ~4–5 cm deeper than set-in. SIS uses
    //   set-in depth; TDCR adds +4 cm to every base value.
    //   Base = SIS-v3 close-fit (0 ease) values + 4 cm.
    //   Per-fit offsets +0/+1/+3 match SIS-v3 exactly (Chart 1→2→3 deltas, uniform).
    // KIDS: target_armhole_cm is the measured armhole depth (STEP 2).
    // Round to nearest even so available_rows = target − sr_rows stays even
    // (sr_rows is even by construction). Even available_rows lets the I-P
    // cadence math close cleanly without half-integer A3 counts.
    const target_armhole_rows = _T.target_rows;
    const available_rows      = max(0, target_armhole_rows - sr_rows);

    // UA stays at base in this version (no overflow inflation).
    const UA = UA_base;

    // body_pairs_needed = total body increase pairs required
    //   (each pair adds 4 body sts)
    //   = body_sts_needed / 4 = raglan_pairs + bop_rounds in default cadence
    const body_pairs_needed = body_sts_needed / 4;
    const half_ar = available_rows / 2;

    // Section pair counts (default cadence: each pair = 1 increase row + 1 plain row):
    //   A.1 — sleeve-only raglan rows  (+4 sleeve, +0 body)
    //   A.2 — full raglan rows          (+4 sleeve, +4 body)
    //   A.3 — body-only section rounds  (+4 body, +0 sleeve; in C may include doubles +8 body)
    let scenario;
    let A1_pairs = 0, A2_pairs = 0, A3_pairs = 0;
    let trailing_plain_rows = 0;
    // ── Promotion / doubling counts (scenario C only; 0 in A/B) ──
    let excess_pairs = 0;
    let promote_in_body_only = 0;
    let promote_in_raglan = 0;
    let doubled = 0;
    // ── Render-time fields (all scenarios; consumed by template) ──
    let raglan_paired_inc        = 0;  // raglan I followed by plain (Round 1, Round 2)
    let raglan_with_body_inc     = 0;  // raglan I followed by Round 2A (C only)
    let body_only_paired_inc     = 0;  // body-only I followed by plain (top of section)
    let body_only_consecutive_inc = 0; // body-only I with no plain after (middle/bottom)
    let body_only_doubled_inc    = 0;  // doubled (+8 body) I at very bottom (C only)
    // ── New (sleeve-only removed): plain-pair spread in raglan section (A only) ──
    let raglan_plain_pairs       = 0;  // surplus armhole rows as plain pairs (A)
    // Compound raglan blocks (A/B): { n1, n2, r2, n3 } — see compoundRaglanBlocks().
    // Replaces the old raglan_spread_runs Bresenham output.
    let raglan_blocks            = null;
    let schedule_error = null;
    // Structured incompatibility code — null when valid, else one of:
    //   "raglan_pairs_non_integer"  — Step 9 parity issue (defensive)
    //   "sleeve_grows_too_fast"     — raglan_pairs > half_ar (A/B with A3<0, or C raglan-overflow)
    //   "section_pair_negative"     — A2_pairs < 0 (slack > raglan demand)
    //   "compression_insufficient"  — scenario C, even doubling can't fit
    //   "sleeve_too_short"          — sleeve_length_cm too short to fit decreases (Step 16b)
    let incompatibility = null;

    if (sr_turn_too_deep) {
      scenario = "ERROR";
      schedule_error = "First short-row turn (" + sr_turn_first
        + " sts before marker) exceeds sleeve width (Y1_slv=" + Y1_slv
        + "). Short-row depth is too great for this sleeve — needs review.";
      incompatibility = "short_row_turn_too_deep";
    } else if (!Number.isInteger(raglan_pairs) || raglan_pairs < 0) {
      // Pre-Step 11 sanity: a non-integer raglan_pairs from upstream
      // (Step 9 parity bug) would cascade nonsense through the scenario
      // logic. Surface a clean error and skip the scenario branch.
      scenario = "ERROR";
      schedule_error = "raglan_pairs is not a non-negative integer ("
        + raglan_pairs + ") — upstream parity issue in Step 9.";
      incompatibility = "raglan_pairs_non_integer";
} else if (!Number.isInteger(body_pairs_needed)) {
  scenario = "ERROR";
  schedule_error = "body_pairs_needed is not an integer ("
    + body_pairs_needed + ") — body_sts_needed not divisible by 4.";
  incompatibility = "raglan_pairs_non_integer";
    } else if (body_pairs_needed <= half_ar) {
      // ── Scenarios A and B — default I-P cadence fits ──
      // NEW MODEL (sleeve-only rounds removed): all raglan_pairs are FULL raglans
      // (+4 sleeve, +4 body each). Surplus armhole rows are absorbed as PLAIN
      // pairs spread evenly through the raglan section, NOT as sleeve-only rounds.
      //
      // Geometry constraint: a full raglan grows body and sleeve together. If the
      // sleeve needs more growth events than the body (raglan_pairs >
      // body_pairs_needed), the leftover sleeve growth could ONLY come from
      // sleeve-only rounds — which this design forbids. Such sizes are errored out.
      A1_pairs = 0;                                  // sleeve-only rounds abolished
      A2_pairs = raglan_pairs;                       // every raglan is a full raglan
      A3_pairs = body_pairs_needed - raglan_pairs;   // body-only pairs (may be < 0 → error)
      raglan_plain_pairs = half_ar - raglan_pairs - A3_pairs; // surplus → plain

      if (A3_pairs < 0) {
        // Sleeve needs more growth than the body; sleeve-only rounds would be
        // required, but they are no longer permitted. Error out per design.
        schedule_error = "Sleeve requires more increase rounds (" + raglan_pairs
          + ") than the body (" + body_pairs_needed + "). With sleeve-only rounds "
          + "removed, no valid schedule exists for this size. Revisit upper-arm "
          + "sizing or target_armhole_cm.";
        incompatibility = "sleeve_grows_too_fast";
      } else if (raglan_plain_pairs < 0) {
        schedule_error = "Negative plain-pair count (" + raglan_plain_pairs
          + ") — raglan + body-only pairs exceed available rows. Bug in worker.";
        incompatibility = "section_pair_negative";
      }

      // Compound raglan block solve (replaces the Bresenham plain-pair spread).
      // The surplus rows are absorbed by ONE contiguous slow-rate block in the
      // middle of the raglan section, not by isolated plain pairs scattered
      // through it — see compoundRaglanBlocks() for the geometry and the
      // parity argument.
      raglan_blocks = null;
      if (incompatibility === null) {
        const surplus_rows = 2 * raglan_plain_pairs;
        raglan_blocks = compoundRaglanBlocks(raglan_pairs, surplus_rows);
        if (raglan_blocks === null) {
          schedule_error = "No compound raglan block schedule exists for "
            + "raglan_pairs (" + raglan_pairs + ") and surplus rows ("
            + surplus_rows + "). Every slow rate from 3 upward would need more "
            + "slow-rate increases than the sleeve has. Revisit target_armhole_cm "
            + "or upper-arm sizing.";
          incompatibility = "no_block_schedule";
        }
      }

      // Closure: total rows used must equal available_rows. The raglan section
      // is now block-shaped (2*n1 + r2*n2 + 2*n3), not pair-shaped; the
      // body-only section below is still pairs.
      const rag_rows = raglan_blocks
        ? 2 * raglan_blocks.n1 + raglan_blocks.r2 * raglan_blocks.n2 + 2 * raglan_blocks.n3
        : 2 * (raglan_pairs + raglan_plain_pairs);
      const used_rows = rag_rows + 2 * A3_pairs;
      if (incompatibility === null && used_rows !== available_rows) {
        schedule_error = "A/B closure failure: used_rows (" + used_rows
          + ") !== available_rows (" + available_rows
          + "). A2 + A3 + plain must equal half_ar by construction — bug in worker.";
        incompatibility = "section_pair_negative";
      }
      trailing_plain_rows = 0;
      scenario = (raglan_plain_pairs > 0) ? "A" : "B";

      // Render fields for A/B: no promotion, no doubling, no sleeve-only.
      raglan_paired_inc         = A2_pairs;          // full raglans (Round 1 + Round 2)
      raglan_with_body_inc      = 0;
      body_only_paired_inc      = A3_pairs;          // body-only (Round 2A + Round 2B)
      body_only_consecutive_inc = 0;
      body_only_doubled_inc     = 0;
    } else {
      // ── Scenario C — body increases overflow default cadence ──
      // A.1 = 0 (no slack), all raglan rounds are full raglans.
      scenario = "C";
      A1_pairs = 0;
      A2_pairs = raglan_pairs;
      A3_pairs = half_ar - raglan_pairs;

      // Sanity: if raglan section alone (every 2nd row) overruns available_rows,
      // no amount of body-side compression can rescue it — sleeve growth is too
      // fast for the armhole depth.
      if (2 * raglan_pairs > available_rows) {
        schedule_error = "Raglan section alone (" + (2 * raglan_pairs)
          + " rows) exceeds available_rows (" + available_rows
          + "). Sleeve grows too fast for armhole depth.";
        incompatibility = "sleeve_grows_too_fast";
      } else {
        // Promotion algorithm: convert plain rows to body-only inc rounds,
        // bottom-up. Body-only section first (its plains are physically lowest),
        // then raglan section if needed. Doubling is the last resort, applied
        // at the very bottom of the body-only section.
        excess_pairs = body_pairs_needed - half_ar;

        // Step 1: promote plain rows in body-only section (bottom-up).
        // Each promotion adds 1 body event in 0 extra rows.
        promote_in_body_only = min(excess_pairs, A3_pairs);
        let remaining = excess_pairs - promote_in_body_only;

        // Step 2: promote plain rows in raglan section (bottom-up).
        // Each promoted plain becomes a Round 2A (body-only inc).
        promote_in_raglan = min(remaining, A2_pairs);
        remaining -= promote_in_raglan;

        // Step 3: double up inc rounds at the very bottom of body-only section.
        // Each double converts a single I (+4 body) into a D (+8 body), adding
        // 1 body event per double. Cap = total inc rounds in body-only after
        // promotion = A3_pairs + promote_in_body_only.
        const double_cap = A3_pairs + promote_in_body_only;
        doubled = min(remaining, double_cap);
        remaining -= doubled;

        if (remaining > 0) {
          schedule_error = "Cannot fit body increases in armhole: " + remaining
            + " body events still over after full promotion and doubling. "
            + "Increase target_armhole_cm or revisit upper-arm sizing.";
          incompatibility = "compression_insufficient";
        }
      }

      // Render fields for C.
      // Body-only section structure (top → bottom):
      //   1. paired pairs:    (A3_pairs - promote_in_body_only) of [I, P]
      //   2. consecutive Is:  2*promote_in_body_only - doubled
      //   3. doubled Ds:      doubled  (at the very bottom)
      // Total rows: 2*A3_pairs (unchanged).
      raglan_paired_inc         = A2_pairs - promote_in_raglan;
      raglan_with_body_inc      = promote_in_raglan;
      body_only_paired_inc      = A3_pairs - promote_in_body_only;
      body_only_consecutive_inc = 2 * promote_in_body_only - doubled;
      body_only_doubled_inc     = doubled;

      // Closure: total rows used must equal available_rows.
      const c_used_rows =
        2 * raglan_paired_inc + 2 * raglan_with_body_inc +     // raglan section
        2 * body_only_paired_inc +                              // top of body-only
        body_only_consecutive_inc +                             // middle/bottom singles
        body_only_doubled_inc;                                  // very bottom doubles
      if (incompatibility === null && c_used_rows !== available_rows) {
        schedule_error = "Scenario C closure failure: used_rows (" + c_used_rows
          + ") !== available_rows (" + available_rows + "). Bug in worker.";
        incompatibility = "compression_insufficient";
      }

      // Closure: total body events must equal body_pairs_needed.
      const c_body_events =
        A2_pairs                          // raglan inc rounds
        + raglan_with_body_inc            // Round 2A's
        + body_only_paired_inc            // paired singles
        + body_only_consecutive_inc       // consecutive singles
        + 2 * body_only_doubled_inc;      // doubles count for 2 each
      if (incompatibility === null && c_body_events !== body_pairs_needed) {
        schedule_error = "Scenario C body-event closure failure: events ("
          + c_body_events + ") !== body_pairs_needed (" + body_pairs_needed
          + "). Bug in worker.";
        incompatibility = "compression_insufficient";
      }
      // trailing_plain_rows = 0 in C
    }

    // ── STEP 11b: Override Y3 stitch counts based on scenario ──
    // Step 9's Y3 assumed all raglans were full. Recompute body-side counts
    // using A2 (full raglans) and raglan_with_body_inc (Round 2A's in C).
    // Y3_slv unchanged: every raglan round (full or sleeve-only) adds 2 sleeve
    // sts per side regardless of body contribution.
    Y3_rb       = Y2_rb + A2_pairs + raglan_with_body_inc;
    Y3_lb       = Y2_lb + A2_pairs + raglan_with_body_inc;
    Y3_f        = Y2_f  + 2 * A2_pairs + 2 * raglan_with_body_inc;
    // Y3_total computed independently for closure check
    Y3_total    = Y2_total
                + A2_pairs * 8
                + A1_pairs * 4
                + raglan_with_body_inc * 4;
    Y3_closure  = (Y3_rb + Rag + Y3_slv + Rag + Y3_f + Rag + Y3_slv + Rag + Y3_lb) === Y3_total;

    // ── STEP 11c: Rendered raglan-section HTML (scenario A/B only) ──────
    // For A/B, the calculator owns the raglan-section wording so the formatter
    // substitutes a single [raglan_section_html] placeholder verbatim. Scenario
    // C keeps its existing render-field/template path (raglan_section_html unused).
    let raglan_section_html = "";
    if (scenario === "A" || scenario === "B") {
      // Render the COMPLETE A/B yoke-increase section (raglan spread + body-only)
      // into one HTML string. The legacy round-type/bracketed-schedule fields are
      // then zeroed so the old template blocks (used only by scenario C) vanish
      // for A/B — keeping the template free of nested conditionals.
      raglan_section_html = renderCompoundRaglanHTML(
        raglan_blocks, Rag, body_only_paired_inc,
        { rb: Y3_rb, slv: Y3_slv, f: Y3_f, lb: Y3_lb }
      );
      raglan_paired_inc         = 0;
      raglan_with_body_inc      = 0;
      body_only_paired_inc      = 0;
      body_only_consecutive_inc = 0;
      body_only_doubled_inc     = 0;
    }
    // Numeric discriminator for the template: 1 = use the pre-rendered
    // [raglan_section_html] (scenario A/B); 0 = use the legacy round-type +
    // bracketed-schedule path (scenario C). Formatter conditions are numeric.
    const use_rendered_raglan = (scenario === "A" || scenario === "B") ? 1 : 0;

    // ── STEP 11d: Mid-yoke measurement checkpoint ───────────────────────
    // A stop-and-measure point partway through the raglan section. Its purpose
    // is to catch gauge drift while the remaining schedule can still absorb a
    // correction — a difference found at the divide cannot be fixed without
    // reknitting. See solveCheckpoint() for the anchor geometry.
    //
    // chk_circ_cm is the circumference of the whole yoke tube — both sleeves
    // included — NOT the chest. It is not comparable to finished_chest_cm.
    const SUPPORT_CONTACT = "yulia@knitpage.com";
    // In C, promoted Round 2A's sit at the bottom of the raglan section, so the
    // plain-paired inc rounds are the top (A2_pairs - promote_in_raglan).
    const chk_rag_paired_top = A2_pairs - promote_in_raglan;
    const chk = (incompatibility === null)
      ? solveCheckpoint(A2_pairs, raglan_blocks, chk_rag_paired_top, sr_rows, Y2_total)
      : null;

    const chk_inc_rounds       = chk ? chk.inc_rounds       : 0;
    const chk_rounds_from_neck = chk ? chk.rounds_from_neck : 0;
    const chk_plain_band       = chk ? chk.plain_band       : 0;
    const chk_sts_total        = chk ? chk.sts_total        : 0;
    const chk_circ_cm  = chk ? +(chk_sts_total / gs).toFixed(1)        : 0;
    const chk_depth_cm = chk ? +(chk_rounds_from_neck / gr).toFixed(1) : 0;
    const has_checkpoint = chk ? 1 : 0;
    const checkpoint_html = renderCheckpointHTML(
      chk, chk_circ_cm, chk_depth_cm, SUPPORT_CONTACT,
      correctionFormUrl({ age, chest_cm, neck_cm: neck_in_cm, head_cm,
                          upper_arm_cm: upper_arm_body_cm, wrist_cm, armhole_cm: armhole_in_cm,
                          body_length_cm: body_length_in_cm, sleeve_length_cm, ease_cm,
                          room_to_grow, gauge_sts, gauge_rows, arch_active,
                          exp: chk ? { rounds: chk_rounds_from_neck, sts: chk_sts_total, inc: chk_inc_rounds } : null })
    );
    // 2026-11-16: place the box INSIDE the raglan section, where the knitter
    // stops (A/B: re-render the section with the box; C: template splits the
    // legacy step list using the chk_c_* fields below).
    let checkpoint_inline = 0;
    if (chk && use_rendered_raglan === 1) {
      raglan_section_html = renderCompoundRaglanHTML(
        raglan_blocks, Rag, A3_pairs,
        { rb: Y3_rb, slv: Y3_slv, f: Y3_f, lb: Y3_lb },
        0, false, checkpoint_html, chk.inc_rounds
      );
      checkpoint_inline = raglan_section_html.indexOf(checkpoint_html) >= 0 ? 1 : 0;
    }
    // Scenario C (legacy step list): split the step that contains the checkpoint.
    //   where 1 = inside [Round 1, Round 2B] (raglan_paired_inc)
    //   where 2 = inside [Round 1, Round 2A] (raglan_with_body_inc)
    let chk_c_where = 0, chk_c_first = 0, chk_c_rest = 0;
    if (chk && use_rendered_raglan === 0 && scenario === "C") {
      if (chk.inc_rounds <= raglan_paired_inc) {
        chk_c_where = 1; chk_c_first = chk.inc_rounds; chk_c_rest = raglan_paired_inc - chk.inc_rounds;
      } else if (chk.inc_rounds <= raglan_paired_inc + raglan_with_body_inc) {
        chk_c_where = 2; chk_c_first = chk.inc_rounds - raglan_paired_inc;
        chk_c_rest = raglan_paired_inc + raglan_with_body_inc - chk.inc_rounds;
      }
    }

    // ── STEP 11e: Resume mode (Phase 2) ─────────────────────────────────
    // When the request carries a `resume` block, the knitter has stopped at the
    // checkpoint, measured, and come back out of tolerance. Re-solve the
    // remainder of the yoke against their EFFECTIVE gauge, targeting the
    // original finished measurements.
    //
    // Everything above (collar, short rows, Y1/Y2, and the raglan rounds the
    // knitter has already worked) is HISTORY — knitted at whatever gauge it was
    // knitted at, and not recomputed. Only the schedule below the current
    // position is re-solved. This is why the resume solver takes cur.* rather
    // than deriving its starting point from Y2.
    // ── ARCHES (variation) ──────────────────────────────────
    // Gains per side of a raglan line after the short rows: sleeve = raglan
    // rounds, body = raglan + body-only rounds. Rounds available = yoke rounds
    // after the short rows.
    // Widest step k-1 on both sides of a sleeve must fit: 2(k-1)+2 <= sleeve sts
    // after the short rows (7 Dec 2026: narrow sleeves at chunky gauges).
    // 26 Dec 2026: arch totals taken from the actual yoke counts, not A2/A3.
    // In scenario C the body gets extra body-only rounds (consecutive/doubled),
    // so A2+A3 undercounts the body; Y2→Y4 must match the yoke-complete box.
    const arch_Gs = (Y3_slv - Y2_slv) / 2;          // sleeve increases per side
    const arch_Gb = body_sts_needed / 4;            // body increases per raglan line
    const arch = solveArches(arch_Gs, arch_Gb, available_rows, Math.floor((Y2_slv - 2) / 2) + 1);
    const arch_sr_back_steps  = Y2_rb - Y1_rb;            // per side of each back line
    const arch_sr_front_steps = (Y2_f - Y1_f) / 2;        // per side of each front line
    const arch_sr_back  = shortRowArches(arch_sr_back_steps);
    const arch_sr_front = shortRowArches(arch_sr_front_steps);
    // Step limit: the widest step (k-1 sts from the raglan sts, both sides)
    // must fit inside the narrowest panel at the start (sleeve after short rows).
    const arch_max_step = arch ? Math.max(arch.k, ...arch_sr_back, ...arch_sr_front, 1) - 1 : 0;
    const arch_step_fits = !arch_active || (arch !== null && 2 * arch_max_step + 2 <= Y2_slv);
    const arch_closure   = !arch_active || (arch !== null
      && Number.isInteger(arch_Gs) && Number.isInteger(arch_Gb)
      && arch.body_blocks * arch.k + arch.body_rem === arch_Gb
      && arch.sleeve_blocks * arch.k + arch.sleeve_rem === arch_Gs
      && arch.spare_top + arch.used + arch.spare_bottom === available_rows);

    // Pattern text for arches (only when the knitter chose arches).
    let arch_sr_html = "", arch_rounds_html = "", arch_chk = null, arch_prefix_html = "";
    let arch_labels_before = new Set(), arch_render = null;
    if (arch_active && arch) {
      arch_sr_html = has_short_rows ? renderArchShortRowsHTML({
        R: Rag, Phase1, Phase2, sr_turn_first,
        backArches: arch_sr_back, frontArches: arch_sr_front,
        backSteps: arch_sr_back_steps, frontSteps: arch_sr_front_steps }) : "";
      const after = "";   // unused (yoke-complete box comes from the template)
      const ar = renderArchRoundsHTML({ R: Rag, k: arch.k, p: arch.p, Gs: arch_Gs, Gb: arch_Gb,
        spare_top: arch.spare_top, spare_bottom: arch.spare_bottom, Y2_total, checkpoint: true, after: "" });
      arch_chk = ar.chkInfo;
      let chkHtml = "";
      if (arch_chk) {
        const rfn = sr_rows + arch_chk.rounds_from_arches;
        chkHtml = renderCheckpointHTML(
          { inc_rounds: arch_chk.inc_rounds, sts_total: arch_chk.sts_total, plain_band: arch_chk.plain_band, rounds_from_neck: rfn },
          +(arch_chk.sts_total / gs).toFixed(1), +(rfn / gr).toFixed(1), "yulia@knitpage.com",
          correctionFormUrl({ age, chest_cm, neck_cm: neck_in_cm, head_cm,
            upper_arm_cm: upper_arm_body_cm, wrist_cm, armhole_cm: armhole_in_cm,
            body_length_cm: body_length_in_cm, sleeve_length_cm, ease_cm,
            room_to_grow, gauge_sts, gauge_rows, arch_active,
            exp: { rounds: rfn, sts: arch_chk.sts_total, inc: arch_chk.inc_rounds } }))
          .replace(/raglan increase rounds/, "increase rounds")
          .replace(/ The last <strong>0<\/strong> rounds were plain\./, "");
      }
      arch_rounds_html = ar.render(chkHtml);
      arch_labels_before = ar.labelsBefore; arch_render = ar.render;
      { const cut = ar.render("@@CHK@@", { defLabels: ar.labelsBefore }); const i = cut.indexOf("@@CHK@@");
        arch_prefix_html = i >= 0 ? cut.slice(0, i) : ""; }
    }

    let resume_active = 0, resume_ok = 0, resume_review_required = 0;
    let resume_reason = "", resume_detail = "", resume_html = "";
    let resume_schedule_html = "";
    let resume_gs = 0, resume_gr = 0, resume_inc_worked = 0;
    let resume_out = null;
    if (resume_in) {
      resume_active = 1;
      const rw   = resume_in.rounds_worked;
      const sts  = resume_in.sts_on_needle;
      const circ = resume_in.measured_circ_cm;
      const dep  = resume_in.measured_depth_cm;
      // Effective gauge, back-computed from the garment itself. This is a far
      // better measurement than a swatch — the stitch count is known exactly,
      // and the fabric is the actual garment under its own weight.
      const gs_e = sts / circ;
      const gr_e = rw / dep;
      resume_gs = +(gs_e * 10).toFixed(2);
      resume_gr = +(gr_e * 10).toFixed(2);
      // Reconstruct the section split from the total. Every raglan increase
      // round adds 8 sts, so the count on the needle pins how many were worked.
      // This only holds inside the raglan section (before any body-only round),
      // which is where the checkpoint sits by construction.
      const inc_worked = (sts - Y2_total) / 8;
      resume_inc_worked = inc_worked;
      if (arch_active) {
        // 13 Dec 2026: arches correction (was parked as arches_manual).
        // Position: each arch increase round before the checkpoint adds 8 sts.
        const exp_inc = arch_chk ? arch_chk.inc_rounds : -1;
        if (!Number.isInteger(inc_worked) || inc_worked !== exp_inc) {
          resume_review_required = 1;
          resume_reason = "arch_not_at_checkpoint";
          resume_detail = "A stitch count of " + sts + " means " + inc_worked
            + " arch increase rounds after the short rows (" + Y2_total + " sts); the "
            + "checkpoint is after " + exp_inc + ". Needs review.";
        } else if (resume_in.inc_rounds_worked !== undefined
                   && resume_in.inc_rounds_worked !== inc_worked) {
          resume_review_required = 1;
          resume_reason = "position_disagreement";
          resume_detail = "The knitter reports " + resume_in.inc_rounds_worked
            + " increase rounds, but " + sts + " sts implies " + inc_worked + ".";
        } else {
          const cur = { rb: Y2_rb + inc_worked, lb: Y2_lb + inc_worked,
            f: Y2_f + 2 * inc_worked, slv: Y2_slv + 2 * inc_worked, total: sts };
          resume_out = solveArchResume(cur, rw, gs_e, gr_e, {
            upper_arm_cm, C_cm, target_armhole_cm, Rag, Rag4,
            ua_fraction: UA_FRACTION_KIDS }, Math.floor((cur.slv - 2) / 2) + 1);
          if (resume_out.ok) {
            resume_ok = 1;
            const box = renderResumeHTML(resume_out, cur, rw, gs_e, gr_e, gs, gr);
            let prefix = arch_prefix_html;
            let remainder = "";
            if (resume_out.arch) {
              const rr = renderArchRoundsHTML({ R: Rag, k: resume_out.arch.k, p: resume_out.arch.p,
                Gs: resume_out.R_rem, Gb: resume_out.Gb, spare_top: 0,
                spare_bottom: resume_out.spare_bottom, Y2_total: sts, checkpoint: false, after: "" });
              remainder = rr.render("", { noDefs: true });
              // One definitions list (review #19): rounds worked before the
              // checkpoint + rounds the revised plan uses, each defined once.
              const labs = new Set([...arch_labels_before, ...rr.labelsAll]);
              const cut = arch_render("@@CHK@@", { defLabels: labs }); const ci = cut.indexOf("@@CHK@@");
              if (ci >= 0) prefix = cut.slice(0, ci);
            } else {
              remainder = '<p class="step">Knit ' + resume_out.rounds_remaining + ' rounds.</p>';
            }
            // 13 Dec 2026 (Yulia): the arches already worked stay under the
            // original heading; the "Revised" heading comes after them, then the
            // box and the new plan. Template order: [arch_rounds_html] →
            // [resume_html] (box) → "Revised Raglan Increases" → [resume_schedule_html].
            resume_schedule_html = remainder
              + "\n" + '<p>Yoke is complete.</p>'
              + "\n" + '<div class="stitch-box"><span class="label">Yoke complete</span>'
              + '<strong>' + resume_out.fin_rb + '</strong> sts (right back) · ' + Rag + ' raglan sts · <strong>'
              + resume_out.fin_slv + '</strong> sts (right sleeve) · ' + Rag + ' raglan sts · <strong>'
              + resume_out.fin_f + '</strong> sts (front) · ' + Rag + ' raglan sts · <strong>'
              + resume_out.fin_slv + '</strong> sts (left sleeve) · ' + Rag + ' raglan sts · <strong>'
              + resume_out.fin_lb + '</strong> sts (left back)<br/><strong>Total: '
              + resume_out.fin_total + ' sts</strong></div>';
            resume_html = box;
            arch_rounds_html = prefix;   // only the arches already worked
          } else {
            resume_review_required = 1;
            resume_reason = resume_out.reason;
            resume_detail = resume_out.detail;
            resume_out = null;
          }
        }
      } else if (!Number.isInteger(inc_worked) || inc_worked < 0) {
        resume_review_required = 1;
        resume_reason = "stitch_count_unexpected";
        resume_detail = "A stitch count of " + sts + " does not correspond to a whole "
          + "number of raglan increase rounds from " + Y2_total + " sts after the short "
          + "rows. Either the count is miscounted or the knitter is past the raglan "
          + "section — needs review.";
      } else if (inc_worked > raglan_pairs) {
        resume_review_required = 1;
        resume_reason = "past_raglan_section";
        resume_detail = "The reported count implies " + inc_worked + " raglan increase "
          + "rounds, more than the " + raglan_pairs + " the pattern contains — the "
          + "knitter is past the yoke shaping. Needs review.";
      } else if (resume_in.inc_rounds_worked !== undefined
                 && resume_in.inc_rounds_worked !== inc_worked) {
        // Two independent statements of where the knitter is, disagreeing.
        // We cannot tell which is wrong from here — a miscounted stitch count
        // and a miscounted round tally look identical — so neither is trusted
        // and the case goes to a human rather than guessing. Guessing would
        // build the whole revised schedule on the wrong starting point.
        resume_review_required = 1;
        resume_reason = "position_disagreement";
        resume_detail = "The knitter reports " + resume_in.inc_rounds_worked
          + " raglan increase rounds worked, but a stitch count of " + sts
          + " implies " + inc_worked + " (each increase round adds 8 sts to the "
          + Y2_total + " sts after the short rows). One of the two is miscounted "
          + "— ask them to recount both before issuing a revised pattern.";
      } else {
        const cur = {
          rb:  Y2_rb  + inc_worked,
          lb:  Y2_lb  + inc_worked,
          f:   Y2_f   + 2 * inc_worked,
          slv: Y2_slv + 2 * inc_worked,
          total: sts,
        };
        resume_out = solveResumeSchedule(cur, rw, gs_e, gr_e, {
          upper_arm_cm, C_cm, target_armhole_cm, Rag, Rag4,
          ua_fraction: UA_FRACTION_KIDS,
        });
        if (resume_out.ok) {
          resume_ok = 1;
          resume_html = renderResumeHTML(resume_out, cur, rw, gs_e, gr_e, gs, gr);
          // The remaining schedule renders through the SAME renderer as a fresh
          // pattern, so the knitter reads instructions in the format they are
          // already used to — only the numbers differ.
          if (resume_out.scenario === "A" || resume_out.scenario === "B") {
            // Assemble the whole yoke section here, in knitting order:
            //   worked prefix → "revised from your measurements" box → remainder
            // The box lands AT the checkpoint by construction, rather than
            // wherever a template placeholder happened to sit. That is why
            // resume_html is folded in here instead of staying a placeholder.
            const worked = splitWorkedBlocks(raglan_blocks, resume_inc_worked);
            let prefix = "", startSection = 0;
            if (worked && worked.rounds_consumed === rw - sr_rows) {
              prefix = renderWorkedPrefixHTML(raglan_blocks, worked, Rag);
              // Count only blocks that exist AND were reached, or the remainder
              // would skip a section number.
              startSection =
                (raglan_blocks.n1 > 0 && worked.w1 > 0 ? 1 : 0) +
                (raglan_blocks.n2 > 0 && worked.w2 > 0 ? 1 : 0) +
                (raglan_blocks.n3 > 0 && worked.w3 > 0 ? 1 : 0);
            }
            const remainder = renderCompoundRaglanHTML(
              resume_out.blocks, Rag, resume_out.body_only_paired_inc,
              { rb: cur.rb + resume_out.R_rem, slv: resume_out.fin_slv,
                f: cur.f + 2 * resume_out.R_rem, lb: cur.lb + resume_out.R_rem },
              startSection, prefix !== ""
            );
            resume_schedule_html = prefix
              + (prefix ? "\n" + '<hr class="divider"/>' : "")
              + "\n" + resume_html
              + "\n" + remainder;
            // Folded into the schedule above, so the standalone placeholder is
            // cleared — otherwise the box would render twice, once in the wrong
            // place.
            resume_html = "";
            // renderCompoundRaglanHTML closes after the body-only instruction
            // and does not emit a yoke-complete box, because on a fresh pattern
            // the template supplies one. The template's copy is suppressed on a
            // resume (show_original_yoke=0), so the resumed schedule has to
            // carry its own — without it the knitter is never told what count
            // to expect at the divide.
            resume_schedule_html +=
              "\n" + '<p>Yoke is complete.</p>' +
              "\n" + '<div class="stitch-box">' +
              "\n" + '<span class="label">Yoke complete</span>' +
              "\n" + '<strong>' + resume_out.fin_rb + '</strong> sts (right back) · ' + Rag +
              ' raglan sts · <strong>' + resume_out.fin_slv + '</strong> sts (right sleeve) · ' + Rag +
              ' raglan sts · <strong>' + resume_out.fin_f + '</strong> sts (front) · ' + Rag +
              ' raglan sts · <strong>' + resume_out.fin_slv + '</strong> sts (left sleeve) · ' + Rag +
              ' raglan sts · <strong>' + resume_out.fin_lb + '</strong> sts (left back)<br/>' +
              "\n" + '<strong>Total: ' + resume_out.fin_total + ' sts</strong>' +
              "\n" + '</div>';
          }
        } else {
          resume_review_required = 1;
          resume_reason = resume_out.reason;
          resume_detail = resume_out.detail;
        }
      }
    }

    // ── STEP 12: Y4 body section distribution ────────────────
    // body_after_raglan_sts = body sts added from divide point of view in body-only section.
    // = body_sts_needed minus body sts added in raglan section
    //   (= 4 × A2_pairs from full raglans + 4 × raglan_with_body_inc from Round 2A's).
    const body_after_raglan_sts = body_sts_needed - 4 * (A2_pairs + raglan_with_body_inc);
    const body_at_Y3      = Y3_rb + Y3_lb + Y3_f + Rag4;
    const min_B_sts       = body_at_Y3 + UA_base * 2;
    const yoke_at_divide  = min_B_sts + body_after_raglan_sts;
    const non_rag         = yoke_at_divide - Rag4 - UA_base * 2;
    // Apply the body-only (Round 2A) increases DIRECTLY to the Y3 section counts,
    // so the printed box matches what the instruction actually knits. Each
    // body-only round adds +2 to the front and +1 to each back (M1R after the
    // right underarm raglan, M1L before the left underarm raglan — see Round 2A
    // text). No independent re-distribution, no parity overwrite.
    const body_only_rounds = body_after_raglan_sts / 4; // 4 body sts per round
    let Y4_f   = Y3_f  + 2 * body_only_rounds;
    let Y4_rb  = Y3_rb + 1 * body_only_rounds;
    let Y4_lb  = Y3_lb + 1 * body_only_rounds;
    let full_back = Y4_rb + Y4_lb;
    // Parity flags (informational only — not forced, since forcing would break
    // the box↔instruction match). front/back parity follows non_rag parity.
    const parity_bump_front = 0;
    const full_back_even = (full_back % 2 === 0);
    const Y4_slv          = Y4_Sleeve_st;
    const Y4_total        = Y4_rb + Rag + Y4_slv + Rag + Y4_f + Rag + Y4_slv + Rag + Y4_lb;
    // Independent expectation: each bop round adds 4 body sts, 0 sleeve sts.
    // So Y4_total should equal Y3_total + body sts gained in bop section.
    const Y4_total_expected = Y3_total + body_after_raglan_sts;
    const Y4_closure      = Y4_total === Y4_total_expected;

    const Y5_rb    = Y4_rb;
    const Y5_lb    = Y4_lb;
    const Y5_f     = Y4_f;
    const Y5_total = Y4_total;

    // ── STEP 13: Divide ──────────────────────────────────────
    // Sleeve stitch count must be EVEN so the k1tbl/p1 cuff rib closes cleanly.
    // Y4_Sleeve_st can be odd (short rows can leave Y2_slv odd) and UA is even,
    // so SL_sts_raw may be odd. When it is, add 1 stitch at the underarm pick-up
    // (bumps the picked-up sleeve to the next even count); UA_extra records it so
    // the divide/pick-up wording and B_sts accounting stay consistent.
    const SL_sts_raw         = Y4_Sleeve_st + UA;
    const SL_parity_bump     = (SL_sts_raw % 2 === 0) ? 0 : 1;
    const SL_sts             = SL_sts_raw + SL_parity_bump;
    const UA_pickup          = UA + SL_parity_bump; // sts actually picked up at underarm
    const B_sts              = Y4_rb + Y4_lb + Y4_f + Rag4 + UA * 2;
    const finished_chest_cm  = +(B_sts / gs).toFixed(1);
    const finished_upper_arm_cm = +(SL_sts / gs).toFixed(1);
    const B1_body_check      = B_sts === (yoke_at_divide - UA_base * 2 + UA * 2);
    const sleeve_sts_even    = SL_sts % 2 === 0;

    // ── STEP 14: Armhole depth ───────────────────────────────
    const armhole_depth_rows    = sr_rows + available_rows;
    const armhole_depth_cm      = +(armhole_depth_rows / gr).toFixed(1);
    const armhole_depth_in_range = armhole_depth_cm >= 8 && armhole_depth_cm <= 30;  // kids range

    // ── STEP 15: Cuff ────────────────────────────────────────
    // PATCHED v15 (item #21): replaced the flat-cm bust-bracketed lookup
    // with a ratio of the actual computed upper-arm circumference.
    //
    // Root cause of the v13/v14 approach: lookupCuffCm's per-fit offset was
    // a flat +1/+1.5/+2 cm bump regardless of bust, while upper_arm_cm grows
    // by close to the full ease amount. That made the cuff/upper-arm ratio
    // collapse as ease increased — verified at 47-50% across the full valid
    // bust range (86-147cm) at the oversized tier, vs 62-90% in three real
    // published raglan/yoke patterns (27 data points, ease 6.5-30cm).
    // Pooled mean ratio across all three:
    // 72.2% ± 5.1, with no significant trend vs ease (R²=0.033) — i.e. the
    // ratio is a property of raglan/yoke sleeve geometry, not ease level.
    // (Set-in construction tapers harder — CYC close-fit chart: ~53% — but
    // that's a different construction, not an ease effect, and isn't mixed
    // into this ratio.)
    //
    // Fix: derive cuff directly from finished_upper_arm_cm using the pooled
    // ratio, so cuff growth automatically tracks whatever upper-arm width
    // the raglan math produces at any bust/ease/gauge combo, instead of
    // chasing a second, independently-maintained bust-bracketed table.
    // This also removes the old table's bust<80/bust>150 gap (masked today
    // by the API's own input validation, but a real latent edge case).
    // PATCHED v17: the 0.70 ratio was calibrated on FULL-LENGTH sleeves that
    // end at the wrist (narrowest point). A shorter sleeve ends higher up the
    // forearm, where the arm is thicker, so a wrist-width cuff binds. The arm
    // tapers from wrist (~x1.0) toward mid-forearm (~x1.25 vs wrist — women's
    // ANSUR/anthropometric: wrist ~15cm, mid-forearm ~19-20cm), so the cuff
    // ratio must rise as the sleeve gets shorter.
    //
    // Anchors (cuff-to-upper-arm ratio vs sleeve length, underarm-to-cuff):
    //   full length  (44 cm, wrist)        -> 0.70
    //   mid-forearm  (30 cm, current cap)  -> 0.88
    // Linear interpolation between the two, clamped at both ends. Tally caps
    // sleeve length at mid-forearm, so we never extrapolate past 0.88.
    const ROOM_TO_GROW_CM = 3;
    const CUFF_RIB_BASE_CM = 5, HEM_RIB_CM = 5;
    const sleeve_total_cm = sleeve_length_cm + (room_to_grow ? ROOM_TO_GROW_CM : 0);
    const cuff_rib_total_cm = CUFF_RIB_BASE_CM + (room_to_grow ? ROOM_TO_GROW_CM : 0);
    const _slv = solveSleeveSchedule(SL_sts, wrist_cm, sleeve_total_cm,
                                     cuff_rib_total_cm, gs_rib, gr);
    const CUFF_TO_UPPERARM_RATIO = _slv.CUFF_TO_UPPERARM_RATIO;
    const cuff_target_cm         = _slv.cuff_target_cm;
    const CU_sts                 = _slv.CU_sts;
    const cuff_sts_even          = CU_sts % 2 === 0;

    // ── STEP 16: Sleeve decreases ────────────────────────────
    const dec_rounds         = _slv.dec_rounds;
    const dec_rounds_integer = _slv.dec_rounds_integer;

    // ── STEP 16b: Sleeve schedule ────────────────────────────
    const cuff_rib_cm             = _slv.cuff_rib_cm;
    const sleeve_stockinette_cm   = _slv.sleeve_stockinette_cm;
    const sleeve_stockinette_rows = _slv.sleeve_stockinette_rows;
    const dec_gap                 = _slv.dec_gap;
    const dec_top_plain           = _slv.dec_top_plain;
    const dec_end_plain           = _slv.dec_end_plain;
    const dec_every_nth           = _slv.dec_every_nth;
    const dec_every_nth_ordinal   = ordinalSuffix(dec_every_nth);
    const dec_section_rows        = _slv.dec_section_rows;
    const sleeve_plain_rounds     = _slv.sleeve_plain_rounds;
    const sleeve_too_short        = _slv.too_short;
    if (sleeve_too_short && schedule_error === null) {
      schedule_error = "Sleeve length too short: stockinette section ("
        + sleeve_stockinette_rows + " rows) cannot fit " + dec_rounds
        + " decreases at every " + dec_every_nth + "th round ("
        + dec_section_rows + " rows). Increase sleeve_length_cm.";
      incompatibility = "sleeve_too_short";
    }

    // ── STEP 16c: Resumed sleeve schedule ────────────────────
    // A resumed sweater reaches the divide with a DIFFERENT sleeve stitch count
    // at a DIFFERENT gauge, so its cuff count and decrease spacing both move.
    // Same function, effective gauge, revised sleeve count.
    let resume_slv = null;
    if (resume_ok === 1 && resume_out) {
      const gs_e_ = resume_gs / 10;
      const gr_e_ = resume_gr / 10;
      resume_slv = solveSleeveSchedule(
        resume_out.SL_sts, wrist_cm, sleeve_total_cm, cuff_rib_total_cm,
        gs_e_ * RIB_GAUGE_RATIO, gr_e_
      );
      if (resume_slv.too_short) {
        // The revised sleeve cannot fit its decreases. The yoke is fine, so
        // this is not a whole-order failure — but it is not something to ship
        // silently either.
        resume_ok = 0;
        resume_review_required = 1;
        resume_reason = "resumed_sleeve_too_short";
        resume_detail = "The revised sleeve needs " + resume_slv.dec_rounds
          + " decreases but the stockinette section is only "
          + resume_slv.sleeve_stockinette_rows + " rounds at the measured gauge. "
          + "The sleeve length or cuff width needs adjusting by hand.";
        resume_html = "";
        resume_schedule_html = "";
      }
    }

    // ── STEP 17: Body length (kids, spec 3g) ─────────────────
    // Total = measured body length (+3 cm room to grow), from below the
    // neckband. Stockinette below the underarm = total − yoke − hem rib.
    const body_length_cm = body_length_in_cm + (room_to_grow ? ROOM_TO_GROW_CM : 0);
    const body_stockinette_cm = +(body_length_cm - armhole_depth_cm - HEM_RIB_CM).toFixed(1);
    const body_stockinette_rounds = round(body_stockinette_cm * gr);
    // The template measures the body from mid-back below the neckband (adult
    // convention), so it needs total − hem, not the below-underarm length.
    const body_to_hem_rib_cm = +(body_length_cm - HEM_RIB_CM).toFixed(1);
    const BODY_STOCKINETTE_MIN_CM = 5;
    const body_length_fits = body_stockinette_cm >= BODY_STOCKINETTE_MIN_CM;
    if (!body_length_fits && schedule_error === null) {
      schedule_error = "Body too short: " + body_stockinette_cm + " cm of stockinette "
        + "below the underarm (minimum " + BODY_STOCKINETTE_MIN_CM + " cm). Body length "
        + body_length_cm + " cm − yoke " + armhole_depth_cm + " cm − hem " + HEM_RIB_CM + " cm.";
      incompatibility = "body_too_short";
    }
    if (!head_check_ok && schedule_error === null) {
      schedule_error = "Neckband does not stretch over the head.";
      incompatibility = "head_check_failed";
    }

    // ── CHECKS ───────────────────────────────────────────────
    const bop_rounds_integer = Number.isInteger(bop_rounds) && bop_rounds >= 0;

    const any_error = !Y1_closure || !Y2_closure || !Y3_closure || !Y4_closure
                    || !B1_body_check || !raglan_pairs_integer
                    || !bop_rounds_integer || !dec_rounds_integer
                    || !armhole_depth_in_range
                    || schedule_error !== null || !arch_step_fits || !arch_closure;

    // ── OUTPUT ───────────────────────────────────────────────
    const result = {
      // Routing flag for sis-formatter-v7.js (selects TDCR KV keys)
      pattern_type: "tdcr_kids",

      // PATCH v14: parity-gap adjustment (0 if no adjustment was needed)
      body_parity_adjustment_sts: Y5_body_st_target - Y5_body_st_raw,

      // Inputs echoed back (lowercase) — required by formatter prompt's calculation log
      chest_cm,
      bust_cm,
      neck_in_cm,
      head_cm,
      upper_arm_body_cm,
      wrist_cm,
      armhole_in_cm,
      body_length_in_cm,
      age,
      room_to_grow,
      ease_cm,
      // Kids derived
      ua_fraction: +UA_FRACTION_KIDS.toFixed(3),
      upper_arm_ease_cm,
      CO_from_neck,
      co_raised_for_head,
      neck_stretched_cm,
      head_needed_cm,
      head_check_ok,
      collar_half_rounds, collar_fold_round, collar_second_start, collar_total_rounds,
      yoke_start_cm: +yoke_start_cm.toFixed(1), Y1_sts, neck_inc_sts, neck_inc_every, neck_inc_text,
      has_short_rows,
      has_phase1,
      sr_total_rows,
      sleeve_total_cm,
      cuff_rib_total_cm,
      hem_rib_cm: HEM_RIB_CM,
      body_stockinette_rounds,
      body_to_hem_rib_cm,
      body_length_fits,
      gauge_sts,
      gauge_rows,
      sleeve_length_cm,

      // Derived values
      C_cm,
      Ease_:       ease_cm,
      neck_cm:     +neck_cm.toFixed(1),
      Gauge_sts:   gauge_sts,
      Gauge_rows:  gauge_rows,
      N_sts:       CO_sts,
      Y1_rb,  Y1_slv, Y1_f,  Y1_lb,  Y1_total,
      Y1_slv_adult, y1_sleeve_shift_sts,
      Y2_rb,  Y2_slv, Y2_f,  Y2_lb,  Y2_total,
      raglan_pairs,
      sleeve_inc_shortfall,
      bop_rounds,
      available_rows,
      scenario,
      A1_pairs,
      A2_pairs,
      A3_pairs,
      trailing_plain_rows,
      // ── Promotion / doubling counts (scenario C; 0 in A/B) ──
      excess_pairs,
      promote_in_body_only,
      promote_in_raglan,
      doubled,
      // ── Render fields consumed by template ──
      raglan_paired_inc,
      raglan_with_body_inc,
      body_only_paired_inc,
      body_only_consecutive_inc,
      body_only_doubled_inc,
      // ── New (sleeve-only removed): plain-pair spread fields (A only) ──
      raglan_plain_pairs,
      // Compound raglan blocks (A/B). rag_slow_rate is 2 when there is no slow
      // block (scenario B), in which case rag_slow_count is 0.
      rag_fast_top:    raglan_blocks ? raglan_blocks.n1 : 0,
      rag_slow_count:  raglan_blocks ? raglan_blocks.n2 : 0,
      rag_slow_rate:   raglan_blocks ? raglan_blocks.r2 : 2,
      rag_fast_bottom: raglan_blocks ? raglan_blocks.n3 : 0,

      // ── Mid-yoke measurement checkpoint (STEP 11d) ──
      // chk_circ_cm is the whole yoke tube, both sleeves included — not chest.
      has_checkpoint,
      chk_inc_rounds,
      chk_rounds_from_neck,
      chk_plain_band,
      chk_sts_total,
      chk_circ_cm,
      chk_depth_cm,
      checkpoint_html,
      checkpoint_inline,
      chk_c_where, chk_c_first, chk_c_rest,

      // ── Resume mode (STEP 11e) ──
      // resume_active: a resume block was supplied at all.
      // resume_ok: the remainder was solved; resume_schedule_html is usable.
      // resume_review_required: solved OR parsed and failed — the case needs a
      //   human. resume_reason / resume_detail say why, in words that can be
      //   pasted into a reply to the knitter.
      resume_active,
      resume_ok,
      resume_review_required,
      resume_reason,
      resume_detail,
      resume_gs,
      resume_gr,
      resume_inc_worked,
      resume_scenario:        resume_out && resume_out.ok ? resume_out.scenario : "",
      resume_raglan_rounds:   resume_out && resume_out.ok ? resume_out.R_rem : 0,
      resume_body_only_pairs: resume_out && resume_out.ok ? resume_out.body_only_paired_inc : 0,
      resume_rounds_remaining: resume_out && resume_out.ok ? resume_out.rounds_remaining : 0,
      resume_total_rows:      resume_out && resume_out.ok ? resume_out.total_rows : 0,
      resume_fin_total:       resume_out && resume_out.ok ? resume_out.fin_total : 0,
      resume_B_sts:           resume_out && resume_out.ok ? resume_out.B_sts : 0,
      resume_SL_sts:          resume_out && resume_out.ok ? resume_out.SL_sts : 0,
      resume_chest_cm:        resume_out && resume_out.ok ? resume_out.chest_cm : 0,
      resume_upper_arm_cm:    resume_out && resume_out.ok ? resume_out.upper_arm_cm : 0,
      resume_yoke_depth_cm:   resume_out && resume_out.ok ? resume_out.yoke_depth_cm : 0,
      resume_UA_base:         resume_out && resume_out.ok ? resume_out.UA_base : 0,
      resume_html,
      resume_schedule_html,
      // Resumed sleeve & cuff (STEP 16c). A resumed sweater divides with a
      // different sleeve count at a different gauge, so these replace the
      // normal sleeve section — they are NOT the same as the fields above.
      resume_CU_sts:              resume_slv ? resume_slv.CU_sts : 0,
      resume_dec_rounds:          resume_slv ? resume_slv.dec_rounds : 0,
      resume_dec_every_nth:       resume_slv ? resume_slv.dec_every_nth : 0,
      resume_dec_every_nth_ordinal: resume_slv ? ordinalSuffix(resume_slv.dec_every_nth) : "",
      resume_dec_top_plain:       resume_slv ? resume_slv.dec_top_plain : 0,
      resume_dec_end_plain:       resume_slv ? resume_slv.dec_end_plain : 0,
      resume_sleeve_plain_rounds: resume_slv ? resume_slv.sleeve_plain_rounds : 0,
      resume_sleeve_stockinette_cm: resume_slv ? resume_slv.sleeve_stockinette_cm : 0,
      resume_cuff_cm:             resume_slv ? +(resume_slv.CU_sts / (resume_gs / 10 * RIB_GAUGE_RATIO)).toFixed(1) : 0,
      raglan_section_html,
      use_rendered_raglan,
      sr_rows,
      // ── Render-mode discriminators (let the template stay flat) ──
      // raglan_render_mode: 0 = empty section, 1 = paired only, 2 = with-body only, 3 = mixed
      raglan_render_mode: (
        raglan_paired_inc === 0 && raglan_with_body_inc === 0 ? 0 :
        raglan_with_body_inc === 0 ? 1 :
        raglan_paired_inc === 0   ? 2 : 3
      ),
      // body_only_complex_sum: 0 → render simple "work N times" text; >0 → render ordered list
      body_only_complex_sum: body_only_consecutive_inc + body_only_doubled_inc,
      // round2A_needed / round2B_needed: single-value flags for the merged
      // Raglan Increases template, which can only test ONE field per
      // TDCR_IF (the formatter grammar has no OR/AND). Round 2A's
      // definition is needed if ANY step uses it; same for Round 2B.
      round2A_needed: (
        raglan_with_body_inc + body_only_paired_inc +
        body_only_consecutive_inc + body_only_doubled_inc > 0 ? 1 : 0
      ),
      round2B_needed: (
        raglan_paired_inc + body_only_paired_inc > 0 ? 1 : 0
      ),
      incompatibility,
      Y3_rb,  Y3_slv, Y3_f,  Y3_lb,  Y3_total,
      Y4_rb,  Y4_slv, Y4_f,  Y4_lb,  Y4_total,
      Y5_total, Y5_rb, Y5_f, Y5_lb,
      UA_base, UA, UA_pickup, SL_parity_bump, sleeve_sts_even, cuff_sts_even,
      parity_bump_front, full_back_even,
      B_sts,
      body_length_cm,
      body_stockinette_cm,
      SL_sts, dec_every_nth, dec_every_nth_ordinal, dec_rounds, CU_sts,
      // "Knit 1 rounds plain" reads as a bug to a knitter even though the
      // number is right. Supplied as a word so the template stays
      // substitution-only. Overridden below on a resume.
      dec_top_plain_word: dec_top_plain === 1 ? "round" : "rounds",
      collar_dense_gauge,
      rib_gauge_sts, RIB_GAUGE_RATIO,
      // ── Sleeve schedule fields (Step 16b) ──
      cuff_rib_cm,
      sleeve_stockinette_cm,
      sleeve_stockinette_rows,
      dec_section_rows,
      sleeve_plain_rounds,
      dec_top_plain,
      dec_end_plain,
      // ── Aliases for template placeholders ──
      // The HTML template uses these names. Keep them as aliases pointing
      // to the canonical fields so the calculator's internal names stay
      // unchanged while the template gets stable insertion points.
      body_only_pairs: bop_rounds,
      raglan_sts:      Rag,
      SR_extra,
      sr_extra_times: SR_extra === 1 ? "once" : SR_extra + " times",
      sr_pair_total: SR_extra + 1,
      sr_turn_first,
      sr_turn_2,
      sr_turn_3,
      Phase1_extra_pairs,
      extra_row_n,
      extra_row_n_plus1,
      extra_turn_sts,
      Row5_n, Row6_n, Row7_n, Row8_n,
      cuff_cm:         +(CU_sts / gs_rib).toFixed(1),
      upper_sleeve_cm: finished_upper_arm_cm,
      yoke_depth_cm:   armhole_depth_cm,
      upper_arm_cm:           +upper_arm_cm.toFixed(1),
      finished_chest_cm,
      finished_upper_arm_cm,
      target_armhole_cm,
      armhole_depth_cm,
      armhole_depth_rows,
      // ── Arches variation ──
      arch_active,
      arch_k:             arch ? arch.k : 0,
      arch_p:             arch ? arch.p : 0,
      arch_block_rounds:  arch ? arch.block_rounds : 0,
      arch_k_plus1:       arch ? arch.k + 1 : 0,
      arch_body_blocks:   arch ? arch.body_blocks : 0,
      arch_body_rem:      arch ? arch.body_rem : 0,
      arch_sleeve_blocks: arch ? arch.sleeve_blocks : 0,
      arch_sleeve_rem:    arch ? arch.sleeve_rem : 0,
      arch_sleeve_last_round: arch ? arch.sleeve_last_round : 0,
      arch_used_rounds:   arch ? arch.used : 0,
      arch_spare_top:     arch ? arch.spare_top : 0,
      arch_spare_bottom:  arch ? arch.spare_bottom : 0,
      arch_p_extended:    arch ? arch.p_extended : 0,
      arch_sr_back_steps,
      arch_sr_front_steps,
      arch_sr_back:       arch_sr_back.join("+"),
      arch_sr_front:      arch_sr_front.join("+"),
      arch_max_step,
      arch_sr_html,
      arch_rounds_html,
      arch_chk_inc_rounds: arch_chk ? arch_chk.inc_rounds : 0,
      checks: {
        Y1_closure,
        Y2_closure,
        Y3_closure,
        Y4_closure,
        B1_body_check,
        raglan_pairs_integer,
        bop_rounds_integer,
        dec_rounds_integer,
        armhole_depth_in_range,
        arch_step_fits,
        arch_closure,
        even_sections_after_split:
          ((Y4_f + Y4_rb + Y4_lb) % 2 === 0) &&
          (SL_sts % 2 === 0),
      },
    };

    if (any_error) {
      result.calculation_error = true;
      const failed = [];
      if (!Y1_closure)           failed.push("Y1_closure");
      if (!Y2_closure)           failed.push("Y2_closure");
      if (!Y3_closure)           failed.push("Y3_closure");
      if (!Y4_closure)           failed.push("Y4_closure");
      if (!B1_body_check)        failed.push("B1_body_check");
      if (!raglan_pairs_integer) failed.push("raglan_pairs_integer");
      if (!bop_rounds_integer)   failed.push("bop_rounds_integer");
      if (!dec_rounds_integer)   failed.push("dec_rounds_integer");
      if (!armhole_depth_in_range) failed.push("armhole_depth_in_range");
      if (!arch_step_fits)       failed.push("arch_step_fits");
      if (!arch_closure)         failed.push("arch_closure");
      if (schedule_error)        failed.push("schedule: " + schedule_error);
      result.error_detail = "Failed checks: " + failed.join(", ");
    }

    // ── Reference check ──────────────────────────────────────
    // Always populated (we use nearest-bust matching). The check compares
    // finished cm dimensions against the CYC industry-standard chart at the
    // ease tier closest to the actual ease_cm. Computed even when
    // calculation_error is true, so callers can see what cm targets the
    // calc was aiming for.
    // KIDS: no CYC reference check (no look-up tables, strategy goal 9).

    // ── Resume overrides ─────────────────────────────────────
    // A resumed pattern is the ORIGINAL pattern with the yoke schedule below
    // the checkpoint replaced — but every section downstream of the divide
    // depends on numbers the new schedule changed. The body divides at a
    // different count, the sleeve picks up a different count at a different
    // gauge, and the finished measurements land on different figures.
    //
    // Rather than duplicating the body, sleeve and measurement blocks in the
    // template with a second set of placeholders, the FIELDS THEMSELVES are
    // overridden here. Those sections then need no template changes at all,
    // and cannot drift out of step with the fresh path — there is only one
    // copy of each block, and it always reads whatever is correct for the
    // pattern being generated.
    //
    // Only the yoke schedule and the checkpoint box need template gating,
    // because those are the two places where the ORIGINAL text must be
    // suppressed rather than merely renumbered.
    if (resume_ok === 1 && resume_out && resume_slv) {
      const UAb = resume_out.UA_base;
      Object.assign(result, {
        // Yoke-complete section counts
        Y4_rb: resume_out.fin_rb,
        Y4_lb: resume_out.fin_lb,
        Y4_f:  resume_out.fin_f,
        Y4_slv: resume_out.fin_slv,
        Y4_total: resume_out.fin_total,
        // Body divide
        Y5_rb: resume_out.fin_rb,
        Y5_lb: resume_out.fin_lb,
        Y5_f:  resume_out.fin_f,
        B_sts: resume_out.B_sts,
        UA: UAb,
        UA_pickup: UAb,
        // Sleeve & cuff
        SL_sts: resume_out.SL_sts,
        CU_sts: resume_slv.CU_sts,
        dec_rounds: resume_slv.dec_rounds,
        dec_every_nth: resume_slv.dec_every_nth,
        dec_every_nth_ordinal: ordinalSuffix(resume_slv.dec_every_nth),
        dec_top_plain: resume_slv.dec_top_plain,
        dec_top_plain_word: resume_slv.dec_top_plain === 1 ? "round" : "rounds",
        dec_end_plain: resume_slv.dec_end_plain,
        sleeve_plain_rounds: resume_slv.sleeve_plain_rounds,
        sleeve_stockinette_cm: resume_slv.sleeve_stockinette_cm,
        // Finished measurements
        finished_chest_cm: resume_out.chest_cm,
        finished_upper_arm_cm: resume_out.upper_arm_cm,
        yoke_depth_cm: resume_out.yoke_depth_cm,
        armhole_depth_cm: resume_out.yoke_depth_cm,
        // Gauge shown to the knitter is the one their fabric is actually
        // producing, not the one they ordered with.
        // Gauge shown to the knitter is rounded to 1dp — it is a measurement
        // read off a ruler, and printing 20.96 implies a precision the reading
        // does not have. resume_gs/resume_gr keep full precision for the maths.
        Gauge_sts: +resume_gs.toFixed(1),
        Gauge_rows: +resume_gr.toFixed(1),
        gauge_sts: +resume_gs.toFixed(1),
        gauge_rows: +resume_gr.toFixed(1),
        rib_gauge_sts: +(resume_gs * RIB_GAUGE_RATIO).toFixed(1),
        // C_cm drives the size-guide and finishing text. On a fresh pattern it
        // is the target (bust + ease); on a resume the garment lands on the
        // achievable count, so leaving C_cm at the target would have page 1
        // promise 104.5 cm while the measurements table says 105.
        C_cm: resume_out.chest_cm,
        Ease_: +(resume_out.chest_cm - bust_cm).toFixed(1),
      });
      // Derived display fields that the template reads downstream. These are
      // renderings of the resumed numbers, not part of the yoke solve.
      Object.assign(result, {
        Y5_total: resume_out.fin_total,
        Y5_slv: resume_out.fin_slv,
        upper_sleeve_cm: resume_out.upper_arm_cm,
        dec_section_rows: resume_slv.dec_section_rows,
        sleeve_stockinette_rows: resume_slv.sleeve_stockinette_rows,
        cuff_target_cm: resume_slv.cuff_target_cm,
        CUFF_TO_UPPERARM_RATIO: resume_slv.CUFF_TO_UPPERARM_RATIO,
        // The checkpoint belongs to the ORIGINAL pattern: this knitter has
        // already passed it and this pattern is the answer to it. Clearing the
        // flag suppresses both the box and TDCR-24, whose expected figures were
        // computed against the ordered gauge and no longer describe anything.
        has_checkpoint: 0,
        chk_inc_rounds: 0,
        chk_rounds_from_neck: 0,
        chk_plain_band: 0,
        chk_sts_total: 0,
        chk_circ_cm: 0,
        chk_depth_cm: 0,
        checkpoint_html: "",
      });
    }

    // ── Section visibility flags ─────────────────────────────
    // The formatter's TDCR_IF grammar takes a single field per condition — no
    // AND — so any condition that is really a conjunction has to be resolved
    // to one flag here. Each of these answers exactly one question: does this
    // block appear in this pattern?
    //
    // On a resumed pattern the ORIGINAL yoke schedule must not print. Leaving
    // it in would have the knitter work the whole original schedule and then
    // the replacement — the single most damaging thing this pipeline could
    // put in front of someone.
    const _res = resume_ok === 1 ? 1 : 0;
    // Scenario C has no rendered-HTML path — renderCompoundRaglanHTML only
    // handles the A/B block structure. A C resume therefore reuses the LEGACY
    // step-list block, with its step counts overridden below to the resumed
    // values. Without this a C resume would suppress the original schedule and
    // supply nothing in its place, leaving the yoke section blank.
    const _res_legacy = (_res && resume_out && resume_out.scenario === "C") ? 1 : 0;
    result.show_rendered_raglan = (use_rendered_raglan === 1 && !_res) ? 1 : 0;
    result.show_legacy_raglan   = _res_legacy
      ? 1
      : ((use_rendered_raglan === 0 && !_res) ? 1 : 0);
    // The yoke-complete box reads Y4_*, which the overrides above have already
    // switched to the resumed counts — so it is correct to show it on a C
    // resume. On an A/B resume the box is carried inside resume_schedule_html
    // instead, so the template's copy stays suppressed.
    result.show_original_yoke   = _res ? _res_legacy : 1;
    // The checkpoint box invites the knitter to stop and measure. On a resumed
    // pattern they already did that — this pattern IS the answer — so showing
    // it again would tell them to report a problem they have already reported.
    result.show_checkpoint      = (has_checkpoint === 1 && !_res) ? 1 : 0;
    // 2026-11-16 checkpoint placement flags (template TDCR_IF takes one field).
    //   A/B: box is inside raglan_section_html (checkpoint_inline=1).
    //   C:   template splits the legacy step that contains it (chk_c_*).
    //   Otherwise (should not happen): the old standalone box after the steps.
    const _cw = result.show_checkpoint === 1 ? chk_c_where : 0;
    result.chk_c_split_paired = _cw === 1 ? 1 : 0;
    result.chk_c_split_wb     = _cw === 2 ? 1 : 0;
    result.show_checkpoint_standalone =
      (result.show_checkpoint === 1 && checkpoint_inline === 0 && _cw === 0) ? 1 : 0;
    // Legacy-path step counts: on a C resume they carry the REMAINING schedule;
    // on an A/B resume the whole legacy block is suppressed, so zero them.
    if (_res_legacy) {
      result.raglan_paired_inc         = resume_out.raglan_paired_inc;
      result.raglan_with_body_inc      = resume_out.raglan_with_body_inc;
      result.body_only_paired_inc      = resume_out.body_only_paired_inc;
      result.body_only_consecutive_inc = resume_out.body_only_consecutive_inc;
      result.body_only_doubled_inc     = resume_out.body_only_doubled_inc;
      result.round2A_needed = (resume_out.raglan_with_body_inc
        + resume_out.body_only_paired_inc + resume_out.body_only_consecutive_inc) > 0 ? 1 : 0;
      result.round2B_needed = (resume_out.raglan_paired_inc
        + resume_out.body_only_paired_inc) > 0 ? 1 : 0;
      result.use_rendered_raglan = 0;
    } else if (_res) {
      result.round2A_needed = 0;
      result.round2B_needed = 0;
      result.body_only_doubled_inc = 0;
      result.raglan_paired_inc = 0;
      result.raglan_with_body_inc = 0;
      result.body_only_paired_inc = 0;
      result.body_only_consecutive_inc = 0;
      result.use_rendered_raglan = 0;
    }

    // Legacy (scenario C) step-list counts for the UNSPLIT lines; the split
    // line is printed by its own template block instead.
    result.legacy_paired_line = result.chk_c_split_paired ? 0 : result.raglan_paired_inc;
    result.legacy_wb_line     = result.chk_c_split_wb     ? 0 : result.raglan_with_body_inc;
    // "once" instead of "1 times" in the legacy step list (Yulia, 16 Nov 2026).
    const _tot = (n) => n === 1 ? "once" : "a total of " + n + " times";
    const _tms = (n) => n === 1 ? "once" : n + " times";
    // Full sentences for the legacy (scenario C) step list, same ** to ** notation.
    result.legacy_paired_text = repBlock('Work Round 1, then Round 2', result.legacy_paired_line || 1);
    result.legacy_wb_text     = repBlock('Work Round 1, then Round 3', result.legacy_wb_line || 1);
    result.chk_c_first_paired_text = repBlock('Work Round 1, then Round 2', result.chk_c_first || 1);
    result.chk_c_rest_paired_text  = repBlock('Work Round 1, then Round 2', result.chk_c_rest || 1);
    result.chk_c_first_wb_text     = repBlock('Work Round 1, then Round 3', result.chk_c_first || 1);
    result.chk_c_rest_wb_text      = repBlock('Work Round 1, then Round 3', result.chk_c_rest || 1);
    result.body_only_paired_text   = repBlock('Work Round 3, then Round 2', result.body_only_paired_inc || 1);
    const _single = (r, n) => n === 1 ? 'Work Round ' + r + ' once.'
      : 'Work Round ' + r + ' a total of <strong>' + n + '</strong> times, with no plain rounds in between.';
    result.body_only_consecutive_text = _single('3', result.body_only_consecutive_inc || 1);
    result.body_only_doubled_text     = _single('4', result.body_only_doubled_inc || 1);
    result.legacy_paired_times = _tot(result.legacy_paired_line);
    result.legacy_wb_times     = _tot(result.legacy_wb_line);
    result.chk_c_first_times   = _tms(result.chk_c_first);
    result.chk_c_rest_times    = result.chk_c_rest === 1 ? "1 more time" : result.chk_c_rest + " more times";
    result.body_only_paired_times      = _tot(result.body_only_paired_inc);
    result.body_only_consecutive_times = result.body_only_consecutive_inc === 1 ? "once more" : "a further " + result.body_only_consecutive_inc + " times";
    result.body_only_doubled_times     = _tot(result.body_only_doubled_inc);

    // Sleeve decreases in the ** to ** style (Yulia, 17 Nov 2026). Uses the
    // final (possibly resume-overridden) fields. dec_top_plain varies 0-8 by
    // size, so it is printed only when > 0.
    {
      const top = result.dec_top_plain, gap = result.dec_every_nth - 1, n = result.dec_rounds;
      const rw = (k) => k + (k === 1 ? ' round' : ' rounds');
      const pre = top > 0 ? 'Knit ' + rw(top) + ', then: ' : '';
      // Two decrease rounds (k2tog before BOR, then ssk after BOR on the next
      // round), so the decreases do not stack on the same round. Each repeat is
      // still dec_every_nth rounds: (gap - 1) plain + 2 decrease rounds.
      const decs = 'work 2 decrease rounds as follows: knit to last 3 sts, k2tog, k1, slip the BOR marker, ' +
        'k1, ssk, knit to end of round (2 sts decreased)';
      const inner = gap > 1 ? 'Knit ' + rw(gap - 1) + ', then ' + decs
                            : decs.charAt(0).toUpperCase() + decs.slice(1);
      result.sleeve_dec_text = n <= 0 ? '' : pre + (n === 1 ? inner + '.'
        : '**' + inner + '.** Repeat ** to ** a total of <strong>' + n + '</strong> times.');
    }
    // Blocking is done flat, so the pattern gives the half-circumference width.
    result.finished_half_chest_cm = +(result.finished_chest_cm / 2).toFixed(1);

    return new Response(JSON.stringify(result), { headers: corsHeaders });
  },
};
