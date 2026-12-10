/* Pre-LOI Screener (admin only). Upload a CSV of active MLS listings (Redfin "Download All" export, a scraped list with a "Days on Redfin" column, or just
   addresses), screen on days on market + property type, then enrich each survivor with Propwire / Google AI
   info to check equity and price the offers. Nothing here submits a lead or sends email: results are saved
   to the admin-only "Auto Pre-LOI Before Contact" tab through adminSavePreLoi.
   Uses globals from app.js: api, sessionToken, escapeHtml, computeMaoSuite, parseAICompsResponse, loadPreLoi. */

const SCR = {
  rows: [], sel: null,
  cfg: { asset: "sf", strategy: "flip", offerMode: "carry", minDom: 180, minOwnerEquityPct: 80, downTargetFlipPct: 0, downTargetHoldPct: 0, agentFeePct: 0, buyer: null, defCity: "", defState: "", defZip: "" },   // strategy: sf = flip | hold, land = cash | dev   // qualification = days on market + Propwire owner equity only
  AGENT_EMAIL: "montanoemmanuel@gmail.com", AGENT_NAME: "Emmanuel's LOI Helper Agent", PHONE: "5206336437",
  LOI_URL: "https://pharaohm33.github.io/loi-generator/",
  REHAB_PSF: { light: 25, moderate: 40, heavy: 55, gut: 75 },   // quick estimate when no rehab number is entered
  HM_RATE: 9.5,
  // "Seller-friendly" flip structure, copied from the 257 E Ashurst Dr link using its ACTUAL ratios (not rounded):
  //   carry price $420,000 / ARV $600,500;  cash offer $200,000 / carry;  seller cash at closing $128,000 / carry;
  //   buyer cash back at closing $27,548 / carry.
  // The generator's acquisition fee is 50% of the buyer's net cash and the seller bears half of closing costs, so the
  // hard money loan is the lever: each deal's LTV is SOLVED so buyer cash back hits that same % of the carry price
  // (it came out at 40% on Ashurst; bigger rehab or a different ARV/price mix moves it).
  CARRY_PCT_OF_ARV: 420000 / 600500, CASH_PCT_OF_CARRY: 0.65,   // the all-cash offer is 65% of the seller-carry purchase price (flip, hold, and the carry side of land dev), capped at the hard money MAO
   CARRY_DOWN: 128000 / 420000, CASHBACK_PCT: 27548 / 420000,
  LTV_MIN: 0.10, LTV_MAX: 0.70,
  // Buyer profit at the balloon exit = the generator's "Sale + CF" column: ARV x (1+3%)^yrs less 6% sale costs, less the
  // seller carry, less the hard money loan, less the interest paid (static CF). Must be at least the greater of
  // $35,000 per year of the hold or 10% of the carry purchase price, or the carry price steps down until it is.
  APPRECIATION: 0.03, SALE_COSTS: 0.06, MIN_PROFIT_PER_YEAR: 35000, MIN_PROFIT_PCT_OF_PRICE: 0.10, MIN_CARRY_PCT_OF_ARV: 0.40,
  // Offers should be attractive enough to be accepted but leave room to go up: the seller gets at least 10% of the carry
  // price in cash at closing, and the structure must still meet the buyer profit minimum if the offers are raised by
  // NEGOTIATION_ROOM (so the numbers we send can be countered up without breaking the deal). That can force offers lower.
  MIN_SELLER_CASH_PCT: 0.10, NEGOTIATION_ROOM: 0.15, CASH_MAX_CUT: 0.15,   // an all-cash offer's price may be cut at most 15% from the usual cash price to fit your fee and the buyer's reserve (more = skipped)
 
  // Buy & hold: the seller always gets 50% down (the solver may lower the loan's LTV but never the seller's cash). If the deal cannot cash flow that way there is no carryback offer.
  // A single-family buy & hold over $450,000 does not work without a cash offer, and we are only making seller carryback offers for now, so it is skipped.
  HOLD_SF_MAX_PRICE: 450000,
  // Buy & hold seller carryback, underwritten with a DSCR senior loan (see scrSolveHold). The offer starts at 50% cash to the seller and a 75% LTV loan on the as-is value; the solver
  // lowers the LTV (and, only when the loan cannot fund the cash at closing, the seller's cash) until the DSCR, the cash flow floor, the buyer's reserves and the buyer profit all work,
  // and takes the soonest balloon (5 to 15 years) that does. Single family: proforma rent, long-term or short-term, whichever cash flows more. Multifamily / commercial: the in-place NOI.
  HOLD: { LTV_START: 0.75, LTV_MIN: 0.30, LTV_STEP: 0.005, DSCR_RATE: 8, DSCR_AMORT_YEARS: 30, DSCR_MIN: 1.25, DOWN_START: 0.50, DOWN_MIN: 0.10, DOWN_STEP: 0.005,
          BALLOON_MIN_YEARS: 3, BALLOON_MAX_YEARS: 15, SALE_EXIT_REQUIRED: true, SOLVE_MIN_APPRAISAL: true, DOWN_TARGET: 0.35, DOWN_TRADE_YEARS: 2, ACQ_SPLIT: 0.50, NOTE_RATE_IO: 0.03, MIN_NOTE_PMT: 250, PRICE_BUMP: 0.10, ALLOW_PRICE_CHANGES: false, NOI_GROWTH: 0.02,
          RESERVE_MIN_MONTHS: 6, RESERVE_TARGET_MONTHS: 9, CAP_TOLERANCE: 0.20, PAY_DECENT_PCT: 0.01, PAY_DECENT_WEIGHT: 16, PAY_EXTRA_WEIGHT: 4, PAY_TARGET_PCT: 0.03, WHOLESALE_MIN: 25000, WHOLESALE_PCT: 0.03, MIN_PROFIT_PCT_OF_PRICE: 0.10, MIN_PROFIT_PCT_SHORT: 0.05, SHORT_BALLOON_UNDER_YEARS: 5, APPRAISAL_TOLERANCE: 0.10 },
  GEN: { esc1: 0.02, esc2: 0.015, pts: 0.02, agent: 0,   /* no realtor commission paid at closing */ acq: 0.50, taf: 0.025, sellerClosingShare: 0.5 },
  // Full rehab / gut: cash back to the buyer at closing = the full holding cost (24 months of hard money
  // interest) + the greater of $30,000 or 6% of ARV, so there is room for the assignment fee and extra cash
  // for the buyer. Seller cash at closing is whatever is left of the loan after that and closing costs.
  GUT_BUFFER_MIN: 30000, GUT_BUFFER_PCT: 0.06, EST_CLOSING_PCT: 0.085,
  // Buy & hold (rehab $0): same carry/cash ratios and hard money solver as the flip, but the balloon is the SOONEST term that meets
  // the buyer profit minimum. Seller note first at 3% interest-only; if rent can't carry that payment plus the hard money interest,
  // fall back to a principal-only (0%) note and raise the carry price 10% over asking. Rent is entered per deal (long-term and/or
  // short-term); operating expenses are a % of gross rent.
  HOLD_TERMS: [12, 18, 24, 36, 48, 60], HOLD_IO_RATE: 0.03, HOLD_PRICE_BUMP: 0.10, OPEX_LTR: 0.35, OPEX_STR: 0.50,
  // Buy & hold only: the seller gets 50% of the carry price at closing and the cash offer is 65% of the carry price, capped at the hard
  // money MAO. Net cash flow per month (rent NOI less hard money interest less the seller note payment) must be at least $250 up to a
  // $500,000 purchase price, and 0.001 (0.1%) of the purchase price per month above that. To get there the solver lowers LTV first
  // (never below zero buyer cash back at closing: HOLD_MIN_CASHBACK), then the seller's cash at closing (never below
  // MIN_SELLER_CASH_PCT), always keeping the buyer profit minimum and taking the soonest balloon that works. Every attempt is logged.
  HOLD_ASKING_FIRST: true,      // buy & hold: the offer starts at the asking price (the seller gets full price) and only steps down if no balloon works there
  HOLD_CASH_PCT: 0.65, HOLD_DOWN_PCT: 0.50, HOLD_CF_MIN: 250, HOLD_CF_PRICE_CAP: 500000, HOLD_CF_PCT_ABOVE: 0.001, HOLD_MIN_CASHBACK: 0,
  // Day-1 net cash flow per MONTH a bigger deal must have as is (the rule of thumb of 2026-11-17: deal size -> cash flow), linear between these points ($1M and under: the 0.1% rule above, which is case by case):
  //   $5M = $2k, $10M = $5k, $15M = $5k, $30M = $10k, $60M = $20k, $90M = $30k; above $90M the same share of the price ($30k / $90M); between $1M and $5M it rises from $1,000 to $2,000.
  HOLD_CF_SCHEDULE: { 1000000: 1000, 5000000: 2000, 10000000: 5000, 15000000: 5000, 30000000: 10000, 60000000: 20000, 90000000: 30000 },
  FLIP_RESERVE_MONTHS: 6, LOGIC_VERSION: 5, LOG_KEY: "scrHoldLog", LOG_MAX: 300,
  // New development (land): dual offer = cash, or the full asking price paid at sale/refinance within 24 months with $0 at closing.
  DEV_MONTHS: 24,
  OFFER_DAYS_FROM_TOMORROW: 14,      // the seller has two weeks, counted from the day after today
  OFFER_DAYS_LARGE_FROM_TOMORROW: 30, // 5+ units, or commercial over $1M: thirty days from the day after today
  LARGE_COMMERCIAL_PRICE: 1000000
};

/* ---------- CSV ---------- */
function scrParseCsv(text) {
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cur); rows.push(row); row = []; cur = ""; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}

// A usable year built is four digits (1800 to 2099); blanks, "--" and "0" mean unknown, to be filled from Propwire.
const scrYear = v => { const m = String(v || "").match(/\b(1[89]\d\d|20\d\d)\b/); return m ? m[1] : ""; };

function scrLoad(text) {
  const grid = scrParseCsv(text);
  const hdr = grid[0].map(h => h.trim().toUpperCase());
  const col = (...names) => hdr.findIndex(h => names.some(n => h === n || h.startsWith(n)));
  const ix = { type: col("PROPERTY TYPE"), addr: col("ADDRESS"), city: col("CITY"), st: col("STATE"), zip: col("ZIP"),
    price: col("PRICE"), beds: col("BEDS"), baths: col("BATHS"), sqft: col("SQUARE FEET", "SQFT"), lot: col("LOT SIZE"),
    yr: col("YEAR BUILT", "YR BUILT", "BUILT"), dom: col("DAYS ON MARKET", "DAYS ON REDFIN", "ON REDFIN", "DOM"), url: col("URL"), mls: col("MLS#"), status: col("STATUS") };
  const num = v => Number(String(v || "").replace(/[^0-9.]/g, "")) || 0;
  const out = [];
  if (ix.addr < 0) {   // plain address list: one per line, no header
    grid.forEach(r => { const a = r.join(", ").trim(); if (a) out.push({ address: a, street: a, city: "", state: "", zip: "", dom: null }); });
  } else {
    grid.slice(1).forEach(r => {
      if (!r[ix.addr] || r.length < 5) return;          // Redfin's "some MLS listings are not included" note row
      out.push({
        type: (r[ix.type] || "").trim(), street: r[ix.addr].trim(), city: (r[ix.city] || "").trim(),
        state: (r[ix.st] || "").trim(), zip: (r[ix.zip] || "").trim(), price: num(r[ix.price]), beds: r[ix.beds] || "",
        baths: r[ix.baths] || "", sqft: num(r[ix.sqft]), lot: num(r[ix.lot]), year: scrYear(r[ix.yr]),
        dom: ix.dom >= 0 && r[ix.dom] !== "" ? num(r[ix.dom]) : null, url: (r[ix.url] || "").trim(),
        mls: (r[ix.mls] || "").trim(), status: (r[ix.status] || "").trim()
      });
    });
  }
  out.forEach((d, i) => { d.id = i; d.address = `${d.street}, ${d.city}, ${d.state} ${d.zip}`.replace(/(, )+$/, ""); });
  scrApplyDefaults(out);
  return out;
}

// A list with only street addresses gets the default city / state / ZIP typed in the settings. Row values that exist are never overwritten.
function scrApplyDefaults(rows) {
  rows.forEach(d => {
    if (!d.city && SCR.cfg.defCity) d.city = SCR.cfg.defCity;
    if (!d.state && SCR.cfg.defState) d.state = SCR.cfg.defState;
    if (!d.zip && SCR.cfg.defZip) d.zip = SCR.cfg.defZip;
    d.address = `${d.street}, ${d.city}, ${d.state} ${d.zip}`.replace(/(, )+$/, "").replace(/, +,/g, ",").replace(/,\s*$/, "");
  });
}

/* ---------- stage 1: days on market + property type ---------- */
function scrStage1(d) {
  if (d.skipped) return { ok: false, why: d.skipped };
  const c = SCR.cfg, want = c.asset === "land" ? "Vacant Land" : "Single Family Residential";
  if (d.status && d.status !== "Active") return { ok: false, why: "Not active (" + d.status + ")" };
  if (d.type && d.type !== want) return { ok: false, why: d.type };
  if (d.dom !== null && d.dom < c.minDom) return { ok: false, why: `Only ${d.dom} days on market` };
  if (d.dom === null) return { ok: true, note: "Needs days on market" };
  return { ok: true };
}

/* ---------- pricing (the site's own MAO math) ---------- */
const scrRound = n => Math.round(n / 500) * 500;
const scrMoney = n => (n < 0 ? "-$" : "$") + Math.round(Math.abs(n)).toLocaleString();

// Estimate of the LOI generator's "Cash at Close" math (cash template: acquisition fee = 50% of net cash,
// escrow 2% + 1.5%, 2 points, 3% agent fee, TAF 2.5%, closing costs split). Close, not exact: check the generator.
function scrModel(pp, cac, loan, asIs) {
  const g = SCR.GEN, esc2 = Math.max(pp - cac, 0) * g.esc2;      // 2nd escrow is on the seller carry, not the price
  const noAcq = pp * (g.esc1 + scrAgentFrac()) + esc2 + loan * g.pts;
  const tafPrinNoAcq = Math.max(0, (asIs - loan) + (noAcq - esc2)), tafNo = tafPrinNoAcq * g.taf;
  const B0 = loan - cac - noAcq - tafNo, t = tafPrinNoAcq > 0 ? g.taf : 0;
  const acq = Math.max(0, B0) * g.acq / (1 + g.acq * t), closing = noAcq + acq;
  const taf = Math.max(0, (asIs - loan) + (closing - esc2)) * g.taf;
  return { closing, acq, taf, cashBack: loan - cac - closing - taf, sellerNet: cac - closing * g.sellerClosingShare };
}

// Owner equity % is only known when Propwire equity is actually shown (or value and mortgage balance are both entered).
// Owner equity. Propwire's own percentage rests on ITS valuation, which can run far above what a home is really worth; the mortgage balance is the reliable number. So when the mortgage is
// known the equity is (value - mortgage) / value, with value = the LOWEST of Propwire's value, the asking price and the comps ARV that are known so far. Propwire's own percentage is only
// used when there is no mortgage figure. ref = { list, arv }.
function scrEquityInfo(f, ref) {
  ref = ref || {};
  const mortgageKnown = !!f.pwMortgageSet || Number(f.pwMortgage) > 0, m = Number(f.pwMortgage) || 0;
  const vals = [["Propwire's value", f.pwValue], ["asking price", ref.list], ["comps ARV", ref.arv]].filter(x => Number(x[1]) > 0).map(x => [x[0], Number(x[1])]);
  if (mortgageKnown && vals.length) {
    const lo = vals.reduce((a, c) => (c[1] < a[1] ? c : a));
    let pct = (lo[1] - m) / lo[1] * 100;
    const pwPct = f.pwEquityPct !== null && f.pwEquityPct !== undefined ? Number(f.pwEquityPct) : null;
    if (pwPct !== null && pwPct < pct) pct = pwPct;
    return { pct, value: lo[1], valueLabel: lo[0], mortgage: m, propwirePct: pwPct };
  }
  if (f.pwEquityPct !== null && f.pwEquityPct !== undefined) return { pct: Number(f.pwEquityPct), value: null, valueLabel: "Propwire's own percentage (no mortgage figure)", mortgage: null, propwirePct: Number(f.pwEquityPct) };
  return null;
}
function scrEquityPct(f, ref) { const i = scrEquityInfo(f, ref); return i ? i.pct : null; }


// ---------- buy & hold: DSCR loan math ----------
const scrAmortPmt = (loan, ratePct, years) => { const i = ratePct / 1200, n = years * 12; return i ? loan * i / (1 - Math.pow(1 + i, -n)) : loan / n; };
const scrLoanBalance = (loan, ratePct, years, paidMonths) => { const i = ratePct / 1200, p = scrAmortPmt(loan, ratePct, years); return i ? loan * Math.pow(1 + i, paidMonths) - p * (Math.pow(1 + i, paidMonths) - 1) / i : loan - p * paidMonths; };

// The agent commission paid by the buyer at closing (the browser agent's "agent commission paid by buyer" button; cfg.agentFeePct, 0 = off). It is a real closing cost in every
// cash-at-closing calculation. It is optional: scrPrice() drops it when the deal only fails because of it.
let scrAgentOverride = null;
function scrAgentFrac() { return scrAgentOverride !== null ? scrAgentOverride : Math.min(0.10, Math.max(0, Number(SCR.cfg.agentFeePct) || 0) / 100); }
function scrPrice(d, f) {
  const want = scrAgentFrac();
  scrAgentOverride = want;
  let p;
  try {
    p = scrPriceCore(d, f);
    if (want > 0 && p && p.ready !== false && !p.qualifies) {
      scrAgentOverride = 0;
      const p0 = scrPriceCore(d, f);
      if (p0 && p0.qualifies) { p0.agentFee = { pct: 0, asked: want * 100, dropped: true }; return p0; }       // it only failed because of the commission: make the offer without it
      if (p0) { p0.agentFee = { pct: 0, asked: want * 100, dropped: false }; return p0; }
    }
  } finally { scrAgentOverride = null; }
  if (p && p.ready !== false) p.agentFee = { pct: want * 100, asked: want * 100, dropped: false };
  return p;
}

function scrPriceCore(d, f) {
  const land = SCR.cfg.asset === "land", strat = SCR.cfg.strategy;
  const hold = !land && strat === "hold", dev = land && strat === "dev";
  const list = d.price || 0;
  const arvMid0 = f.arvLow && f.arvHigh ? (f.arvLow + f.arvHigh) / 2 : (f.arvLow || f.arvHigh || 0);
  const equityInfo = scrEquityInfo(f, { list, arv: arvMid0 }), ownerEquityPct = equityInfo ? equityInfo.pct : null;
  if (ownerEquityPct === null) return { ready: false, noEquity: true };
  const lowEquity = ownerEquityPct < SCR.cfg.minOwnerEquityPct;
  let arvMid = f.arvLow && f.arvHigh ? scrRound((f.arvLow + f.arvHigh) / 2) : (f.arvLow || f.arvHigh || 0);          // let: a multifamily / commercial hold lowers it to the appraisal the deal needs (below)
  const tier = f.tier || "moderate";
  // Rehab = manual override (0 means no rehab), else the MIDDLE of Google AI's range (never the high end), else a per-sq-ft tier guess.
  // Land and buy & hold have no rehab.
  const aiRehab = f.rehabLow || f.rehabHigh ? scrRound(((f.rehabLow || f.rehabHigh) + (f.rehabHigh || f.rehabLow)) / 2) : 0;
  const manualRehab = f.rehab !== null && f.rehab !== undefined;
  const rehab = (land || hold) ? 0 : manualRehab ? f.rehab : (aiRehab || (d.sqft ? scrRound(d.sqft * SCR.REHAB_PSF[tier]) : 0));
  const rehabSource = land ? "" : hold ? "none (buy & hold)" : manualRehab ? (f.rehab === 0 ? "none ($0 entered)" : "manual") : aiRehab ? "Google AI range (middle)" : "per-sq-ft tier guess";
  if (!arvMid) return { ready: false, ownerEquityPct, lowEquity };
  const suite = computeMaoSuite(arvMid, rehab, land ? "Land" : "Residential Property (1-4 units)", undefined, "On-Market");
  const mao10 = scrRound(suite.maoHardMoney10 || 0);                  // Hard Money Buyer MAO (10% down): the fix & flip seller carry price
  let cashOffer, carryOffer = 0, carryDown = 0, mao, ltv = 0, ltvNote = "";
  let asIs = arvMid - rehab;
  const longFlip = !hold && !land && (f.gut || tier === "heavy");               // fix & flip term: 1 year for a light or medium rehab / value-add, 2 years for a heavy one or a full gut
  let months = longFlip ? 24 : 12;
  let hmLoan = 0, hmMonthly = 0, gutPlan = null, modelCarry = null, modelCash = null, profit = null, priceNote = "", ceiling = null;
  let holdPlan = null, holdLog = null, noteRate = 0, monthlyPrincipal = 0, devNote = "", holdWhy = [], appraisalNeeded = 0;
  if (land) {
    mao = suite.maoCash; cashOffer = scrRound(mao);
    if (dev) {
      months = SCR.DEV_MONTHS; carryDown = 0; carryOffer = list || arvMid;
      devNote = list ? `asking price is ${(list / arvMid * 100).toFixed(0)}% of the as-is value` : "no list price in the file, so the as-is value was used";
    }
  } else {
    mao = suite.maoHardMoney20;                                     // reference only
    const buffer = Math.max(SCR.GUT_BUFFER_MIN, SCR.GUT_BUFFER_PCT * arvMid);
    const carryRaw = Math.round(SCR.CARRY_PCT_OF_ARV * arvMid / 1000) * 1000;
    // Fix & flip: the seller carryback purchase price starts at the Hard Money Buyer MAO (10% down) from the site's own MAO math (never above the list price). The solver below
    // still checks the buyer profit minimum and the room to negotiate, and only steps the price down from there if it has to (the notes say so).
    const carryStart = !hold && mao10 > 0 ? mao10 : carryRaw;
    // Solves the whole structure for one balloon term. st = { noteRate, noi (monthly rent after expenses), fixedCarry (carry price that may not step down) }.
    const solve = (termMonths, st) => {
      const years = termMonths / 12;
      const profitFor = (carry, down, loan) => arvMid * Math.pow(1 + SCR.APPRECIATION, years) * (1 - SCR.SALE_COSTS) - (carry - down) - loan - loan * SCR.HM_RATE / 100 * years
        - (carry - down) * st.noteRate * years + st.noi * termMonths;
      const build = carry => {
        const cashRaw = scrRound((hold ? SCR.HOLD_CASH_PCT : SCR.CASH_PCT_OF_CARRY) * carry), cashCapped = mao > 0 && cashRaw > scrRound(mao);
        const cash = cashCapped ? scrRound(mao) : cashRaw;
        const baseDown = scrRound((scrDownTarget(hold) || (hold ? SCR.HOLD_DOWN_PCT : SCR.CARRY_DOWN)) * carry), dMin = scrRound(SCR.MIN_SELLER_CASH_PCT * carry);
        const targetFor = loan => Math.max(longFlip ? loan * SCR.HM_RATE / 100 / 12 * termMonths + buffer : SCR.CASHBACK_PCT * carry, hold ? 0 : loan * SCR.HM_RATE / 100 / 12 * SCR.FLIP_RESERVE_MONTHS);   // a flip: the buyer keeps at least 6 months of the hard money interest in reserve
        // A flip must also pay your fee: the generator's Acq / Bird Dog Fee (acq) is at least the greater of the wholesale minimum ($25,000) or 3% of value, the same floor as a hold. The LTV (then the
        // seller's cash) is solved so BOTH the buyer's cash back and your fee clear their floors; if even the max LTV at the seller-cash floor can't, the offer is not feasible (it is never sent under the floor).
        const feeFloor = Math.max(SCR.HOLD.WHOLESALE_MIN, SCR.HOLD.WHOLESALE_PCT * asIs);
        const gap = (r, cac) => { const m = scrModel(carry, cac, asIs * r, asIs), g1 = m.cashBack - targetFor(asIs * r); return hold ? g1 : Math.min(g1, m.acq - feeFloor); };
        const minProfit = Math.max(SCR.MIN_PROFIT_PER_YEAR * years, SCR.MIN_PROFIT_PCT_OF_PRICE * carry);
        // Smallest LTV at which buyer cash back reaches its target for a given seller cash at closing (null = even the max LTV can't).
        const solveR = cac => {
          if (gap(SCR.LTV_MAX, cac) < 0) return null;
          if (gap(SCR.LTV_MIN, cac) > 0) return SCR.LTV_MIN;
          let lo = SCR.LTV_MIN, hi = SCR.LTV_MAX;
          for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (gap(m, cac) < 0) lo = m; else hi = m; }
          return Math.min(SCR.LTV_MAX, Math.ceil(hi * 1000 - 1e-9) / 1000);      // round UP: hi is the side that meets the targets (cash back and your fee), so the result never lands a dollar under
        };
        const profitAt = (cac, r) => profitFor(carry, cac, asIs * r);
        const notes = []; let capFail = false;
        let down = baseDown, r = solveR(down);
        if (r === null) {
          // Shortfall at the max LTV: cut the seller's cash at closing until the buyer's cash back hits the target.
          r = SCR.LTV_MAX;
          if (gap(r, dMin) < 0) { down = dMin; capFail = true; notes.push(`even at the ${SCR.MIN_SELLER_CASH_PCT * 100}% seller-cash floor the loan can't fund the target cash back${hold ? "" : ` and your fee of at least ${scrMoney(feeFloor)}`}`); }
          else { let cLo = dMin, cHi = down; for (let i = 0; i < 40; i++) { const m = (cLo + cHi) / 2; if (gap(r, m) < 0) cHi = m; else cLo = m; } down = scrRound((cLo + cHi) / 2); notes.push(`max LTV reached, so the seller's cash at closing was cut from ${scrMoney(baseDown)} to ${scrMoney(down)} to cover the target cash back`); }
        }
        let profit = profitAt(down, r);
        if (profit < minProfit) {
          // Not enough buyer profit at the Ashurst ratios: trade seller cash at closing for a smaller loan (less
          // interest and payoff at exit) until the minimum is met, keeping the buyer's cash back on target.
          const startDown = down, startR = r;
          for (let dn = down - 500; dn >= dMin; dn -= 500) {
            const rr = solveR(dn); if (rr === null) continue;
            if (profitAt(dn, rr) >= minProfit) { down = dn; r = rr; profit = profitAt(dn, rr); break; }
            if (dn - 500 < dMin) { down = dn; r = rr; profit = profitAt(dn, rr); }       // best effort at the floor
          }
          if (down !== startDown) notes.push(`to meet the buyer profit minimum, the seller's cash at closing went from ${scrMoney(startDown)} to ${scrMoney(down)} and LTV from ${(startR * 100).toFixed(1)}% to ${(r * 100).toFixed(1)}%`);
        }
        // Buy & hold net cash flow: lower the LTV first (cash back at closing may fall to HOLD_MIN_CASHBACK), then the seller's cash at
        // closing, until rent NOI less hard money interest less the seller note payment reaches `need`, keeping the profit minimum.
        const fixCf = need => {
          const hmK = asIs * SCR.HM_RATE / 1200, pay = cac => st.noteRate ? (carry - cac) * st.noteRate / 12 : 0;
          const cfAt = (cac, rr) => st.noi - hmK * rr - pay(cac);
          const back = (cac, rr) => scrModel(carry, cac, asIs * rr, asIs).cashBack;
          const baseCf = cfAt(down, r);
          if (baseCf >= need) return { changed: false, down, r, profit, cf: baseCf, cfOk: true, notes: [] };
          // Lowest LTV that keeps the buyer's cash back at the floor for a given seller cash at closing (cash back rises with LTV).
          const rMin = cac => {
            if (back(cac, SCR.LTV_MAX) < SCR.HOLD_MIN_CASHBACK) return null;
            if (back(cac, SCR.LTV_MIN) >= SCR.HOLD_MIN_CASHBACK) return SCR.LTV_MIN;
            let lo = SCR.LTV_MIN, hi = SCR.LTV_MAX;
            for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (back(cac, m) < SCR.HOLD_MIN_CASHBACK) lo = m; else hi = m; }
            return Math.ceil(hi * 1000) / 1000;
          };
          // For one seller-cash level: the highest LTV that reaches `need` (cash flow is linear in LTV), then lower it until the profit minimum holds.
          const tryDown = dn => {
            const lo = rMin(dn); if (lo === null) return null;
            const sr = solveR(dn), cap = Math.floor(Math.min(r, sr === null ? r : sr, (st.noi - pay(dn) - need) / hmK) * 1000) / 1000;
            for (let rr = cap; rr >= lo - 1e-9; rr = Math.round((rr - 0.005) * 1000) / 1000) {
              const pf = profitAt(dn, rr);
              if (pf >= minProfit) return { rr, pf };
            }
            return null;
          };
          if (tryDown(dMin)) {           // cash flow only improves as seller cash falls, so if the floor can't do it nothing can
            for (let dn = down; dn >= dMin; dn -= 500) {
              const t = tryDown(dn); if (!t) continue;
              const ns = [];
              if (t.rr < r - 1e-9) ns.push(`LTV ${(r * 100).toFixed(1)}% -> ${(t.rr * 100).toFixed(1)}%`);
              if (dn < down) ns.push(`seller cash at closing ${scrMoney(down)} -> ${scrMoney(dn)}`);
              return { changed: true, down: dn, r: t.rr, profit: t.pf, cf: cfAt(dn, t.rr), cfOk: true, notes: ns };
            }
          }
          return { changed: false, down, r, profit, cf: baseCf, cfOk: false, notes: [`could not reach ${scrMoney(need)}/mo net cash flow within the profit, balloon, buyer cash back and ${SCR.MIN_SELLER_CASH_PCT * 100}% seller-cash limits`] };
        };
        return { carry, cash, cashCapped, down, r, note: notes.join("; "), loan: asIs * r, profit, minProfit, feasible: profit >= minProfit && !capFail, fixCf };
      };
      let c, ceilOf, pn = "";
      if (st.fixedCarry) {
        ceilOf = carry => Math.round(carry * (1 + SCR.NEGOTIATION_ROOM) / 1000) * 1000;
        c = build(st.fixedCarry);
      } else {
        ceilOf = carry => Math.round(Math.min(list || Infinity, carry * (1 + SCR.NEGOTIATION_ROOM)) / 1000) * 1000;
        c = build(list ? Math.min(list, carryStart) : carryStart);
        const startCarry = c.carry;
        // The offer we send must be feasible AND stay feasible if we raise it by the negotiation room.
        while (!(c.feasible && build(ceilOf(c.carry)).feasible) && c.carry - 1000 >= SCR.MIN_CARRY_PCT_OF_ARV * arvMid) c = build(c.carry - 1000);
        if (c.carry < startCarry) pn = `carry price reduced from ${hold ? "" : "the Hard Money Buyer MAO (10% down) of "}${scrMoney(startCarry)} to ${scrMoney(c.carry)} so the seller gets at least ${SCR.MIN_SELLER_CASH_PCT * 100}% cash at closing, the buyer profit minimum is met, and there is ${SCR.NEGOTIATION_ROOM * 100}% room to go up`;
      }
      const ceil = build(ceilOf(c.carry));
      let cfInfo = null;
      if (st.cfNeed && st.noi > 0) {
        cfInfo = c.fixCf(st.cfNeed(c.carry));
        if (cfInfo.changed) c = Object.assign({}, c, { down: cfInfo.down, r: cfInfo.r, loan: asIs * cfInfo.r, profit: cfInfo.profit, feasible: true });
      }
      const out = { months: termMonths, c, ceil, priceNote: pn, feasible: c.feasible && (st.fixedCarry ? true : ceil.feasible), ceilOk: ceil.feasible, cf: cfInfo ? cfInfo.cf : null,   // a carry price already raised over asking has no 15% room-to-go-up requirement
         cfOk: cfInfo ? cfInfo.cfOk : undefined, cfNotes: cfInfo ? cfInfo.notes : [] };
      if (st.log) st.log.push({ s: st.tag, term: termMonths, carry: c.carry, down: c.down, downPct: +(c.down / c.carry).toFixed(3), ltv: +c.r.toFixed(3), loan: Math.round(c.loan), cash: c.cash, cashCapped: !!c.cashCapped,
        hmInt: Math.round(c.loan * SCR.HM_RATE / 1200), pay: st.noteRate ? Math.round((c.carry - c.down) * st.noteRate / 12) : 0, noi: Math.round(st.noi),
        cf: cfInfo ? Math.round(cfInfo.cf) : null, need: st.cfNeed ? Math.round(st.cfNeed(c.carry)) : null, cfOk: cfInfo ? cfInfo.cfOk : null,
        profit: Math.round(c.profit), minProfit: Math.round(c.minProfit), ok: out.feasible, ceilOk: ceil.feasible, carryNote: pn || "", notes: out.cfNotes.concat(c.note ? [c.note] : []) });
      return out;
    };
    let pick;
    // Fix & flip: the carry price IS the Hard Money Buyer MAO (10% down) (capped at list). The solver sets the seller cash and LTV around it and reports when the buyer profit
    // minimum is not met at that price; it no longer lowers the price on its own.
    if (!hold) pick = solve(months, { noteRate: 0, noi: 0, fixedCarry: mao10 > 0 ? (list ? Math.min(list, mao10) : mao10) : undefined });
    else {
      const H = SCR.HOLD; let V = asIs;
      const multi = !!f.noiAnnual;                                          // multifamily over 4 units / commercial: the in-place NOI from the listing, long-term only
      const noiL = (f.rentLtr || 0) * (1 - SCR.OPEX_LTR), noiS = multi ? 0 : (f.rentStr || 0) * (1 - SCR.OPEX_STR);      // single family: the better of long-term and short-term (proforma)
      const noi = multi ? f.noiAnnual / 12 : Math.max(noiL, noiS), rentKnown = noi > 0;
      const basis = multi ? "in-place listing NOI" : noiS > noiL ? "short-term rental, proforma" : "long-term rent, proforma";
      const need = scrCfNeed;
      let F = Math.max(H.WHOLESALE_MIN, H.WHOLESALE_PCT * V);              // your fee: the greater of $25,000 or 3% of value (the site's current formula)
      holdLog = [];
      // One candidate: purchase price P, seller cash %, DSCR loan LTV, balloon T years.
      const askedDown = scrDownTarget(true), dStart = askedDown || H.DOWN_START, dTarget = askedDown || H.DOWN_TARGET, dTrade = askedDown ? H.BALLOON_MAX_YEARS : H.DOWN_TRADE_YEARS;     // a down payment asked for: start there, keep it as long as ANY balloon works, come down only as far as the other rules force
      let minPay = H.MIN_NOTE_PMT || 0;
      const ev = (P, structure, dpct, ltv, T) => {
        const dn = scrRound(P * dpct), Nn = P - dn, L = Math.round(V * ltv / 500) * 500, pmt = scrAmortPmt(L, H.DSCR_RATE, H.DSCR_AMORT_YEARS), reqCf = need(P);
        let notePmt, noteBal, nRate = 0;
        if (structure === "io") { nRate = H.NOTE_RATE_IO; notePmt = Nn * nRate / 12; noteBal = Nn; }
        else { const room = rentKnown ? Math.max(0, noi - pmt - reqCf) : 0; notePmt = Math.min(Nn / (T * 12), Math.floor(room / 50) * 50, Math.ceil(H.PAY_TARGET_PCT * P / 12 / 50) * 50); noteBal = Math.max(0, Nn - notePmt * 12 * T); }
        // The seller is paid something every month: a principal-only note has to pay at least MIN_NOTE_PMT a month (or the whole balance spread over the term when that is less). The rule is met by
        // lowering the DSCR loan (a smaller loan payment leaves more cash flow to pay the seller) while every other rule (cash flow, DSCR, cash at closing, buyer profit, sale exit) still holds.
        const payOk = structure === "io" || notePmt >= Math.min(minPay, Nn / (T * 12)) - 0.5;
        const cf = noi - notePmt - pmt, dscr = pmt > 0 ? noi / pmt : Infinity;
        // Cash at closing, the way the LOI generator works it out: the loan less the seller's cash and the closing costs, less the 2.5% fee on the money the buyer does not put in (TAF); what is left is the
        // total net cash, and the Acq / Bird Dog Fee is 50% of it (your fee), the other half is the cash back to the buyer. Both halves have to clear their floors: your fee the greater of $25,000 or 3% of value,
        // the buyer's cash back at least 6 months of payments in reserve (aiming for 9).
        const closingNoAcq = P * (SCR.GEN.esc1 + scrAgentFrac()) + Nn * SCR.GEN.esc2 + L * SCR.GEN.pts;
        const tafPrin = Math.max(0, (V - L) + (closingNoAcq - Nn * SCR.GEN.esc2)), t = tafPrin > 0 ? SCR.GEN.taf : 0, tafFee = tafPrin * SCR.GEN.taf;
        const closing = closingNoAcq + tafFee, avail = L - dn - closing;
        const M = pmt + notePmt, Rmin = H.RESERVE_MIN_MONTHS * M, Rtgt = H.RESERVE_TARGET_MONTHS * M;
        const W = Math.max(0, avail) * H.ACQ_SPLIT / (1 + H.ACQ_SPLIT * t), B = avail - W * (1 + t);
        const loanBal = scrLoanBalance(L, H.DSCR_RATE, H.DSCR_AMORT_YEARS, T * 12), sale = V * Math.pow(1 + SCR.APPRECIATION, T) * (1 - SCR.SALE_COSTS);
        let cumNoi = 0; for (let y = 0; y < T; y++) cumNoi += noi * 12 * Math.pow(1 + H.NOI_GROWTH, y);
        const saleSurplus = sale - loanBal - noteBal;       // the LOI generator's "Sale Exit - CF pocketed (appreciation)": the sale at the balloon pays the DSCR loan and the seller note, no cash flow counted ("Sale Viable (no CF)")
        const profit = sale - loanBal - noteBal + (rentKnown ? cumNoi - M * 12 * T : 0), minProfit = (T < H.SHORT_BALLOON_UNDER_YEARS ? H.MIN_PROFIT_PCT_SHORT : H.MIN_PROFIT_PCT_OF_PRICE) * P;     // a balloon under 5 years is worth a thinner buyer profit (the equity from renting a rent-ready home covers the payoff)
        return { P, structure, dpct, ltv, T, dn, Nn, L, pmt, notePmt, nRate, noteBal, loanBal, cf, reqCf, dscr, closing, avail, F, W, B, M, Rmin, Rtgt, profit, minProfit, sale, saleSurplus,
          saleOk: !H.SALE_EXIT_REQUIRED || saleSurplus > 0, cfOk: !rentKnown || cf >= reqCf - 0.5, dscrOk: !rentKnown || dscr >= H.DSCR_MIN - 1e-9, cashOk: W >= F - 0.5 && B >= Rmin - 0.5, profitOk: profit >= minProfit, payOk };
      };
      const good = e => e.cfOk && e.dscrOk && e.cashOk && e.profitOk && e.saleOk && e.payOk;       // saleOk: selling off appreciation alone must clear both debts; the LTV comes down until it does
      // The seller's cash is what we aim to keep high; the LTV (the loan), the balloon and then the seller's cash itself come down only as far as the rules force.
      // For every balloon (1 to 15 years) and every LTV (75% down to 30%, in 0.5% steps) the HIGHEST seller cash that still passes every rule is found. More seller cash makes the seller note smaller (cash flow,
      // DSCR, sale exit and buyer profit get easier) but leaves less cash at closing, so the most seller cash allowed is where the cash at closing runs out: a bisection over the 0.5% steps finds that point exactly
      // and the other rules are checked there. Then: a down payment asked for (or the 50% start) wins at whatever balloon reaches the most of it (soonest of those); with no ask, the soonest balloon that works wins
      // unless a balloon up to DOWN_TRADE_YEARS later gives the seller more cash (a balloon that reaches DOWN_TARGET is taken when it is within that window). The LTV is searched at every balloon, back and forth, not once.
      const r3 = x => Math.round(x * 1000) / 1000;
      const maxDown = (P, structure, T, lt, step = H.DOWN_STEP) => {
        const n = Math.floor((dStart - H.DOWN_MIN) / step + 1e-9), at = i => ev(P, structure, r3(dStart - i * step), r3(lt), T);
        const top = at(0); if (good(top)) return top;
        if (top.cashOk) return null;                      // the most seller cash is the easiest for the note rules and the cash at closing is fine: something else rules this loan out
        const bottom = at(n); if (!bottom.cashOk) return null;      // even the least seller cash leaves too little cash at closing
        let lo = 0, hi = n, hiE = bottom;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1, m = at(mid); if (m.cashOk) { hi = mid; hiE = m; } else lo = mid; }
        for (let j = Math.max(1, hi - 3); j <= Math.min(n, hi + 2); j++) { const m = j === hi ? hiE : at(j); if (good(m)) return m; }          // the dollar rounding of the cash can move the edge by a step: the highest seller cash near it that passes everything
        return null;
      };
      // What makes one plan better than another once every rule is met (the seller's side of the offer). The seller's DOWN PAYMENT counts most: a bigger down is what gets an offer accepted. A decent monthly payment is worth
      // giving up a few points of down for: below PAY_DECENT_PCT of the price a year (1%: $3,125 a month on $3.75M) each 1% of price paid a year is worth PAY_DECENT_WEIGHT (16) points of down, above it up to the PAY_TARGET_PCT (3%)
      // each 1% is worth only PAY_EXTRA_WEIGHT (4) points. (Plans are scored in points of down payment, so a point of down always beats a payment that costs more than its worth.) A down payment asked for is never traded.
      // Equal scores: the bigger down, then the higher LTV, then interest-only (the seller earns interest) over principal-only.
      const payPts = e => { const pc = Math.min(e.P ? e.notePmt * 12 / e.P : 0, H.PAY_TARGET_PCT), lo = Math.min(pc, H.PAY_DECENT_PCT); return 100 * (H.PAY_DECENT_WEIGHT * lo + H.PAY_EXTRA_WEIGHT * Math.max(0, pc - H.PAY_DECENT_PCT)); };
      const score = e => (askedDown ? 0 : payPts(e)) + 100 * e.dpct;
      const better = (a, b) => { if (!b) return true; const x = score(a), y = score(b); if (Math.abs(x - y) > 0.005) return x > y; if (Math.abs(a.dpct - b.dpct) > 1e-9) return a.dpct > b.dpct; if (Math.abs(a.ltv - b.ltv) > 1e-9) return a.ltv > b.ltv; return a.structure === "io" && b.structure !== "io"; };
      const bestOf = list => list.reduce((b, e) => (better(e, b) ? e : b), null);
      const planAt = (P, structure, T) => {          // the best plan at one balloon, over all LTVs; maxDpct = the most seller cash any LTV allows at this balloon (what the down payment goal and the balloon choice go by)
        let best = null, maxD = 0;
        for (let lt = H.LTV_START; lt >= H.LTV_MIN - 1e-9; lt -= H.LTV_STEP) { const e = maxDown(P, structure, T, lt); if (!e) continue; maxD = Math.max(maxD, e.dpct); if (better(e, best)) best = e; }
        return best ? Object.assign({}, best, { maxDpct: maxD }) : null;
      };
      const refine = (P, structure, e) => {            // fine tuning of the chosen plan: the LTV within half a point either way and the seller cash in 0.1% steps, keeping the same balloon
        let best = e;
        for (let lt = Math.max(H.LTV_MIN, e.ltv - 0.005); lt <= Math.min(H.LTV_START, e.ltv + 0.005) + 1e-9; lt += 0.001) { const m = maxDown(P, structure, e.T, lt, 0.001); if (m && better(m, best)) best = m; }
        return best;
      };
      const search = (P, structure) => {
        const pick = searchCoarse(P, structure);
        return pick ? refine(P, structure, pick) : pick;
      };
      const searchCoarse = (P, structure) => {
        const plans = []; for (let T = H.BALLOON_MIN_YEARS; T <= H.BALLOON_MAX_YEARS; T++) { const e = planAt(P, structure, T); if (e) plans.push(e); }
        if (!plans.length) return null;
        const most = list => list.reduce((b, e) => (e.maxDpct > b.maxDpct + 1e-9 ? e : b), list[0]);         // the soonest balloon among the plans that allow the most seller cash
        if (askedDown) return most(plans);
        const any = plans[0];                                                                                // the soonest balloon that works at all
        if (any.maxDpct >= dTarget - 1e-9) return any;
        const within = plans.filter(e => e.T <= any.T + dTrade), ideal = within.filter(e => e.maxDpct >= dTarget - 1e-9);
        return ideal.length ? most(ideal) : most(within);
      };
      // Why nothing works: which rule cannot be met anywhere on the grid.
      const diagnose = (P, structure) => {
        let anyCf = false, anyCash = false, anyProfit = false, anyCfCash = false, anySale = false, anyCfCashSale = false;
        for (let dp = dStart; dp >= H.DOWN_MIN - 1e-9; dp -= 0.025)
          for (let lt = H.LTV_START; lt >= H.LTV_MIN - 1e-9; lt -= 0.01)
            for (let T = H.BALLOON_MIN_YEARS; T <= H.BALLOON_MAX_YEARS; T += 5) { const e = ev(P, structure, dp, lt, T); anyCf = anyCf || (e.cfOk && e.dscrOk); anyCash = anyCash || e.cashOk; anyProfit = anyProfit || e.profitOk; anyCfCash = anyCfCash || (e.cfOk && e.dscrOk && e.cashOk); anySale = anySale || e.saleOk; anyCfCashSale = anyCfCashSale || (e.cfOk && e.dscrOk && e.cashOk && e.saleOk); }
        return { anyCf, anyCash, anyProfit, anyCfCash, anySale, anyCfCashSale };
      };
      // The lender sizes the loan on the appraised value. Single family (and anything without a researched cap-rate range): the likely value may be at most 10% under asking (the appraisal contingency covers it; this works well).
      // Commercial (2026-11-17): the value comes from a cap-rate RANGE found by research, and to not waste time the deal goes on as long as the cap rate the ASKING price implies (NOI / asking) is within 20% (CAP_TOLERANCE) of the
      // HIGHEST cap rate in that range (range 5% to 6%: the asking price has to imply at least 4.8%, so asking cap 5.x% is fine). The appraisal is then likely to come in low when the middle value is under asking: the offer goes out subject
      // to a satisfactory appraisal (the contingency stays on) and the loan is sized on the lower middle value.
      const capRange = Number(f.capHigh) > 0 && f.noiAnnual > 0 && list > 0, Vhi = Math.max(V, Number(f.valueHigh) || 0);
      const askCap = capRange ? f.noiAnnual / list * 100 : 0, capNeed = capRange ? Number(f.capHigh) * (1 - H.CAP_TOLERANCE) : 0;
      const r2 = x => Math.round(x * 100) / 100, appraisalOk = !list || (capRange ? r2(askCap) >= r2(capNeed) - 1e-9 : V >= list * (1 - H.APPRAISAL_TOLERANCE));       // cap rates are quoted to two decimals: compared there, so a hair under by rounding does not skip a deal
      const appraisalRisk = list && appraisalOk && V < list * (capRange ? 1 : 1 - H.APPRAISAL_TOLERANCE) ? { value: V, high: Vhi, listPrice: list, underPct: (1 - V / list) * 100, capRange, askCap, capNeed } : null;
      const stepP = Math.max(1000, Math.round(V * 0.005 / 1000) * 1000), start = list ? (SCR.HOLD_ASKING_FIRST ? list : Math.min(list, carryRaw)) : carryRaw, floorP = SCR.MIN_CARRY_PCT_OF_ARV * V;
      const ceilOf = P => Math.round(Math.min(list || Infinity, P * (1 + SCR.NEGOTIATION_ROOM)) / 1000) * 1000;
      let found = null, ceilFound = null, structure = "io", tries = 0;
      const findPlan = () => {
        let f = null, st = "io", tr = 0;
        const fIo = search(start, "io"), fPr = search(start, "principal");                              // asking price: interest-only (3%) and principal-only (at least MIN_NOTE_PMT a month, as much as the cash flow leaves), the one that is better for the seller
        f = bestOf([fIo, fPr].filter(Boolean)); st = f ? f.structure : "io";
        // The price is never the lever (ALLOW_PRICE_CHANGES is off): the offer stays at the asking price and only the loan leverage (LTV) and the seller's down payment come down to meet the rules, from the
        // down payment aimed for (50%, or the one asked for) downwards. The price bump and the stepping-down below are kept for anyone who switches it on.
        if (!f && H.ALLOW_PRICE_CHANGES) { const P = Math.round((list || carryRaw) * (1 + H.PRICE_BUMP) / 1000) * 1000, e = search(P, "principal"); if (e) { f = e; st = "principal"; } }
        for (let P = start - stepP; H.ALLOW_PRICE_CHANGES && !f && P >= floorP; P -= stepP) { tr++; f = search(P, "io"); }
        return { f, st, tr };
      };
      if (appraisalOk) {
        // The price stays near asking (the 70%-of-value price, capped at the asking price) and the seller's cash is the lever. The price only comes down as a last resort. The +15% counter-raise is reported, not required.
        const r = findPlan(); found = r.f; structure = r.st; tries = r.tr;
        if (found) ceilFound = search(found.structure === "io" ? ceilOf(found.P) : Math.round(found.P * (1 + SCR.NEGOTIATION_ROOM) / 1000) * 1000, found.structure);
        else if (minPay > 0) {      // would it work if the seller were paid nothing each month? Then the monthly payment is what rules the deal out
          minPay = 0; const r0 = findPlan(); minPay = H.MIN_NOTE_PMT;
          if (r0.f) holdWhy.push(`it only works by paying the seller nothing each month (deferred to the balloon): a principal-only note has to pay at least ${scrMoney(H.MIN_NOTE_PMT)}/mo and no loan size leaves that much cash flow while keeping the ${H.DSCR_MIN} DSCR, the cash at closing, the buyer profit and the sale exit: skipped`);
        }
      }
      // THE APPRAISAL THE DEAL NEEDS (2026-11-24). The plan above was solved on the researched value, but the lender sizes the loan on the APPRAISED value, so what matters is the lowest appraisal at which this SAME offer
      // (price, seller cash, seller payment, balloon) still passes every rule (cash flow, DSCR, cash at closing, reserves, your fee, buyer profit, sale exit) with the loan re-sized: LTV anywhere from LTV_MIN to LTV_START,
      // the loan closest to the one found. That value is what the LOI link and the Stack calculator use, and it can be below the asking price. Multifamily / commercial (listing NOI) only; SOLVE_MIN_APPRAISAL switches it off.
      if (found && multi && H.SOLVE_MIN_APPRAISAL) {
        const V0 = V, F0 = F, f0 = found;
        const tryAt = v => { V = v; F = Math.max(H.WHOLESALE_MIN, H.WHOLESALE_PCT * v); try { let best = null; for (let lt = H.LTV_START; lt >= H.LTV_MIN - 1e-9; lt -= 0.001) { const e = ev(f0.P, f0.structure, f0.dpct, r3(lt), f0.T); if (good(e) && e.notePmt >= f0.notePmt - 0.5 && (!best || Math.abs(e.L - f0.L) < Math.abs(best.L - f0.L))) best = e; } return best; } finally { V = V0; F = F0; } };
        let lowV = V0, lowE = found;
        for (let v = V0 - 5000; v >= 0.4 * V0; v -= 5000) { const t = tryAt(v); if (!t) break; lowV = v; lowE = t; }                 // down in $5,000 steps while the offer still works
        for (let v = lowV - 1000, n = 0; n < 4; v -= 1000, n++) { const t = tryAt(v); if (!t) break; lowV = v; lowE = t; }                  // then $1,000 at a time
        if (lowV < V0 - 500) {
          V = lowV; F = Math.max(H.WHOLESALE_MIN, H.WHOLESALE_PCT * V); found = lowE; appraisalNeeded = lowV; arvMid = lowV; asIs = lowV;
          ceilFound = search(found.structure === "io" ? ceilOf(found.P) : Math.round(found.P * (1 + SCR.NEGOTIATION_ROOM) / 1000) * 1000, found.structure);
        }
      }
      const shown = found || ev(start, "io", dStart, H.LTV_START, H.BALLOON_MIN_YEARS);
      const dg = found ? null : diagnose(start, "io");
      structure = found ? found.structure : "io";
      if (!appraisalOk) holdWhy.push(capRange ? `the asking price ${scrMoney(list)} implies a ${askCap.toFixed(2)}% cap rate on the NOI, under the ${capNeed.toFixed(2)}% needed (within ${H.CAP_TOLERANCE * 100}% of the highest cap rate in the researched range, ${Number(f.capHigh)}%): too far above the market for the appraisal to get there, skipped` : `appraisal is likely to come in under the asking price (value ${scrMoney(V)} vs asking ${scrMoney(list)}), and the DSCR loan is sized on the appraised value, so the deal cannot close: skipped`);
      else if (!found && !holdWhy.length) {
        if (!dg.anyCf) holdWhy.push(`no cash flow: NOI ${scrMoney(noi)}/mo cannot cover the DSCR loan at ${H.DSCR_MIN} DSCR and the seller note down to ${H.LTV_MIN * 100}% LTV (minimum ${scrMoney(need(start))}/mo)`);
        else if (!dg.anyCash) holdWhy.push(`the DSCR loan cannot fund the seller's cash, the closing costs, ${H.RESERVE_MIN_MONTHS} months of buyer reserves and your ${scrMoney(F)} fee, even at ${H.DOWN_MIN * 100}% down to the seller`);
        else if (!dg.anyCfCash) holdWhy.push(`the loan that cash flows is too small to fund the cash at closing (seller's cash, costs, ${H.RESERVE_MIN_MONTHS} months of reserves and your fee)`);
        else if (!dg.anySale) holdWhy.push(`selling off appreciation alone (${SCR.APPRECIATION * 100}% a year, ${SCR.SALE_COSTS * 100}% costs) never covers the DSCR loan and the seller note at any balloon from ${H.BALLOON_MIN_YEARS} to ${H.BALLOON_MAX_YEARS} years, even at ${H.LTV_MIN * 100}% LTV`);
        else if (!dg.anyCfCashSale) holdWhy.push(`a loan small enough for the sale exit to clear both debts is too small to cash flow and fund the cash at closing`);
        else holdWhy.push(`buyer profit is under the ${H.MIN_PROFIT_PCT_OF_PRICE * 100}% minimum at every balloon from ${H.BALLOON_MIN_YEARS} to ${H.BALLOON_MAX_YEARS} years`);
      }
      const e = shown, levers = [];
      if (found) {
        if (e.dpct < dStart - 1e-9) levers.push(`seller cash at closing ${(dStart * 100).toFixed(1).replace(/\.0$/, "")}% -> ${(e.dpct * 100).toFixed(1)}% because the loan could not fund the cash at closing (appraisal contingency at the asking price)`);
        if (e.ltv < H.LTV_START - 1e-9) {
          const up = Math.round((e.ltv + H.LTV_STEP) * 1000) / 1000, x = up <= H.LTV_START + 1e-9 ? ev(e.P, e.structure, e.dpct, up, e.T) : null, saleBinds = !!x && x.cfOk && x.dscrOk && x.cashOk && x.profitOk && !x.saleOk;
          levers.push(`LTV ${H.LTV_START * 100}% -> ${+(e.ltv * 100).toFixed(1)}% for cash flow, the ${H.DSCR_MIN} DSCR${saleBinds ? " and so that selling off appreciation clears the loan and the seller note (Sale Viable, no cash flow)" : ""}`);
        }
        levers.push(`balloon ${e.T} year${e.T === 1 ? "" : "s"} (soonest that works, checked year by year)`);
        if (askedDown) levers.push(e.dpct >= askedDown - 1e-9 ? `seller down payment ${(askedDown * 100).toFixed(1).replace(/\.0$/, "")}% as asked` : `seller down payment asked ${(askedDown * 100).toFixed(1).replace(/\.0$/, "")}%, best the other rules allow ${(e.dpct * 100).toFixed(1)}%`);
        else if (e.dpct < dTarget - 1e-9) levers.push(`seller cash is ${(e.dpct * 100).toFixed(1)}%, under the ${dTarget * 100}% target: no balloon within ${dTrade} years of this one works at ${dTarget * 100}%+`);
      }
      holdLog.push({ s: structure, term: e.T * 12, carry: e.P, down: e.dn, downPct: +(e.dpct).toFixed(3), ltv: +e.ltv.toFixed(3), cash: scrRound(SCR.HOLD_CASH_PCT * e.P), cashCapped: false, hmInt: Math.round(e.pmt), pay: Math.round(e.notePmt), noi: Math.round(noi),
        cf: rentKnown ? Math.round(e.cf) : null, need: rentKnown ? Math.round(e.reqCf) : null, cfOk: rentKnown ? e.cfOk : null, profit: Math.round(e.profit), minProfit: Math.round(e.minProfit), saleSurplus: Math.round(e.saleSurplus), saleOk: e.saleOk, ok: !!found, ceilOk: !!ceilFound,
        carryNote: tries > 0 ? `price stepped down ${tries} time(s)` : "", notes: levers.concat(holdWhy) });
      const cashRaw = scrRound(SCR.HOLD_CASH_PCT * e.P), cashCapped = mao > 0 && cashRaw > scrRound(mao), cashO = cashCapped ? scrRound(mao) : cashRaw;
      const cE = ceilFound;
      pick = { months: e.T * 12, priceNote: tries > 0 && found ? `carry price reduced from ${scrMoney(start)} to ${scrMoney(e.P)} because nothing cash flows at the starting price, even with less cash to the seller` : "",
        c: { carry: e.P, cash: cashO, cashCapped, down: e.dn, r: e.ltv, loan: e.L, pmt: e.pmt, profit: e.profit, minProfit: e.minProfit, feasible: !!found, note: levers.join("; "), W: e.W, B: e.B, closing: e.closing, avail: e.avail, Rmin: e.Rmin, Rtgt: e.Rtgt, F: e.F, M: e.M, dpct: e.dpct, notePmt: e.notePmt },
        ceil: cE ? { carry: cE.P, cash: scrRound(SCR.HOLD_CASH_PCT * cE.P), down: cE.dn, r: cE.ltv, profit: cE.profit, feasible: true } : { carry: ceilOf(e.P), cash: scrRound(SCR.HOLD_CASH_PCT * ceilOf(e.P)), down: scrRound(ceilOf(e.P) * e.dpct), r: e.ltv, profit: 0, feasible: false } };
      noteRate = e.nRate; monthlyPrincipal = structure === "principal" ? Math.round(e.notePmt / 50) * 50 : 0;
      holdPlan = { structure, feasible: !!found, appraisalRisk, appraisalNeeded, rentKnown, noi, basis, cashflow: e.cf, cfNeed: e.reqCf, cfOk: rentKnown ? (e.cfOk && e.dscrOk) : null, dscr: e.dscr, dscrMin: H.DSCR_MIN,
        ioPmt: e.notePmt, sellerPay: e.notePmt, payPct: e.P ? e.notePmt * 12 / e.P : 0, hmInt: e.pmt, seniorPmt: e.pmt, seniorLoan: e.L, ltv: e.ltv, balloonYears: e.T, levers, ioCashflow: structure === "io" ? e.cf : null, cashCapped: false, appraisalOk,
        cashAtClose: { avail: e.avail, wholesaler: e.W, buyer: e.B, fee: e.F, buyerMonths: e.M ? e.B / e.M : 0, minMonths: H.RESERVE_MIN_MONTHS, targetMonths: H.RESERVE_TARGET_MONTHS, closing: e.closing },
        saleExit: { years: e.T, value: V * Math.pow(1 + SCR.APPRECIATION, e.T), net: e.sale, loanBal: e.loanBal, noteBal: e.noteBal, surplus: e.saleSurplus },
        firstTry: !!found && structure === "io" && !levers.length };
    }
    months = pick.months;
    const years = months / 12, c = pick.c, ceil = pick.ceil;
    priceNote = pick.priceNote;
    ceiling = { carry: ceil.carry, cash: ceil.cash, down: ceil.down, ltv: ceil.r, profit: ceil.profit, ok: ceil.feasible };
    carryOffer = c.carry; cashOffer = c.cash; carryDown = c.down; ltv = c.r;
    ltvNote = [c.note].concat(holdPlan ? holdPlan.levers : [], c.cashCapped ? [`cash offer capped at the hard money MAO ${scrMoney(mao)}`] : []).filter(Boolean).join("; ");
    hmLoan = c.loan; hmMonthly = hold ? c.pmt : hmLoan * SCR.HM_RATE / 100 / 12;
    modelCarry = hold ? { closing: c.closing, cashBack: c.B, wholesaler: c.W, sellerNet: c.down - c.closing * SCR.GEN.sellerClosingShare, acq: c.W } : scrModel(carryOffer, carryDown, hmLoan, asIs);
    modelCash = scrModel(cashOffer, cashOffer, hmLoan, asIs);
    profit = { sale: c.profit, min: c.minProfit, ok: hold ? c.profit >= c.minProfit : c.feasible, years, withCashBack: c.profit + modelCarry.cashBack };
    if (longFlip) gutPlan = { holding: hmMonthly * months, buffer, target: modelCarry.cashBack, cashBack: modelCarry.cashBack, estClosing: modelCarry.closing, shortfall: 0 };
  }
  const why = [], structWhy = [];                                     // structWhy: the reasons that are about the seller carryback structure (an all-cash offer does not need it)
  const sw = t => { why.push(t); structWhy.push(t); };
  if (d.dom !== null && d.dom < SCR.cfg.minDom) why.push(`${d.dom} days on market`);
  if (hold) holdWhy.forEach(w => sw(w));
  if (!hold && profit && !profit.ok) sw(`buyer profit ${scrMoney(profit.sale)} is under the ${scrMoney(profit.min)} minimum ${holdPlan && holdPlan.structure === "principal" ? "at " + SCR.HOLD.PRICE_BUMP * 100 + "% over asking, even at the longest balloon" : !hold && !land && mao10 > 0 ? "at the Hard Money Buyer MAO (10% down) price" : "even at the lowest carry price"}`);
  if (hold && !d.units && list > SCR.HOLD_SF_MAX_PRICE) sw(`single-family buy & hold over ${scrMoney(SCR.HOLD_SF_MAX_PRICE)} needs a cash offer, and only seller carryback offers are made for now`);
  if (lowEquity) why.push(`owner equity ${ownerEquityPct.toFixed(0)}% < ${SCR.cfg.minOwnerEquityPct}%` + (equityInfo && equityInfo.mortgage !== null ? ` (mortgage ${scrMoney(equityInfo.mortgage)} against ${equityInfo.valueLabel} ${scrMoney(equityInfo.value)}${equityInfo.propwirePct !== null && equityInfo.propwirePct > ownerEquityPct + 1 ? `; Propwire says ${equityInfo.propwirePct.toFixed(0)}% on its own valuation` : ""})` : ""));
  // All-cash offers: the buyer (Red Bridge Living LLC) buys for cash and closes through its own double escrow, reselling to an end buyer, and keeps the spread as its cash back. The cash price is the usual
  // cash offer rule (a share of the carry price, capped at the Hard Money Buyer MAO), so the spread to that MAO is what the end buyer leaves. Chosen per buyer profile (offer_type) or by the page's Offer type.
  // cash = an all-cash offer on every deal (the carryback structure is not tested); carry_or_cash = the carryback offer, and all cash only when the carryback does not work. Land is a cash offer already.
  const offerType = (SCR.cfg.buyer && typeof SCR.cfg.buyer === "object" && SCR.cfg.buyer.offer_type) || (SCR.cfg.offerMode === "cash" ? "cash" : "");
  let cashOnly = false, cashNote = "", cashPlan = null;
  if (!land && (offerType === "cash" || (offerType === "carry_or_cash" && structWhy.length))) {
    cashOnly = true;
    if (structWhy.length) cashNote = offerType === "cash" ? `all-cash offer only (carryback not tested; it would not work: ${structWhy.join("; ")})` : `the carryback does not work (${structWhy.join("; ")}), so the offer is all cash`;
    else cashNote = offerType === "cash" ? "all-cash offer only" : "";
    for (let i = why.length - 1; i >= 0; i--) if (structWhy.includes(why[i])) why.splice(i, 1);
    // The same two floors as the buy & hold cash at closing: your fee is the greater of $25,000 or 3% of value, and the buyer's cash back covers 6 months of payments in reserve (the payments of the underwritten
    // structure: the DSCR loan and the seller note on a hold, the hard money interest on a flip). Both come out of the spread (Hard Money Buyer MAO 10% down, less the cash price, less closing costs), split 50/50 like the
    // generator's acquisition fee. If the usual cash price leaves too little, the cash price comes down only as far as both floors need.
    const Hh = SCR.HOLD, feeF = Math.max(Hh.WHOLESALE_MIN, Hh.WHOLESALE_PCT * asIs);
    const Mm = hold && holdPlan ? holdPlan.seniorPmt + (holdPlan.structure === "io" ? holdPlan.ioPmt : monthlyPrincipal || 0) : hmMonthly, Rmin = Hh.RESERVE_MIN_MONTHS * Mm;
    const costRate = SCR.GEN.esc1 + scrAgentFrac(), availNeed = Math.max(feeF / Hh.ACQ_SPLIT, Rmin / (1 - Hh.ACQ_SPLIT));
    const pMax = mao10 > 0 ? Math.floor((mao10 - availNeed) / (1 + costRate) / 500) * 500 : 0;
    let loweredFrom = null;
    if (pMax > 0 && cashOffer > pMax) { loweredFrom = cashOffer; cashOffer = pMax; }
    if (loweredFrom && pMax < loweredFrom * (1 - SCR.CASH_MAX_CUT)) why.push(`your fee and the buyer's ${Hh.RESERVE_MIN_MONTHS}-month reserve need the cash price at ${scrMoney(pMax)}, more than ${SCR.CASH_MAX_CUT * 100}% under the usual cash price ${scrMoney(loweredFrom)}`);
    if (pMax <= 0) why.push(`the Hard Money Buyer MAO ${scrMoney(mao10)} leaves no room for your fee (${scrMoney(feeF)}) and the buyer's ${Hh.RESERVE_MIN_MONTHS}-month reserve (${scrMoney(Rmin)}) on a cash resale`);
    const closingC = cashOffer * costRate, availC = Math.max(0, mao10 - cashOffer - closingC), Wc = availC * Hh.ACQ_SPLIT, Bc = availC - Wc;
    cashPlan = { fee: feeF, wholesaler: Wc, buyer: Bc, avail: availC, closing: closingC, monthly: Mm, reserveMin: Rmin, buyerMonths: Mm ? Bc / Mm : null, loweredFrom, ok: pMax > 0 && Wc >= feeF - 0.5 && Bc >= Rmin - 0.5 };
    if (loweredFrom) cashNote += (cashNote ? "; " : "") + `cash price lowered from ${scrMoney(loweredFrom)} to ${scrMoney(cashOffer)} so your fee and the buyer's ${Hh.RESERVE_MIN_MONTHS}-month reserve fit in the spread`;
  }
  const spread = !land && mao10 > 0 ? mao10 - cashOffer : null;
  const offerToList = list ? cashOffer / list * 100 : null;   // informational only: low and dual offers are fine
  return { ready: true, land, cashOnly, cashNote, cashPlan, spread, hold, dev, strategy: strat, rentLtr: f.rentLtr || 0, rentStr: f.rentStr || 0, arvMid, rehab, rehabSource, asIs, months, suite, mao, mao10: suite.maoHardMoney10 || 0, cashOffer, carryOffer, carryDown, hmLoan, hmMonthly, ltv, ltvNote, profit, priceNote, ceiling,
    holdPlan, holdLog, noteRate, monthlyPrincipal, devNote, listPrice: list,
    reserves: hold ? (modelCarry ? modelCarry.cashBack : 0) : hmMonthly * months, gutPlan, modelCarry, modelCash, ownerEquityPct, equityInfo, offerToList, equityAfterRehab: arvMid - list - rehab, qualifies: why.length === 0, why };
}

const SCR_STRAT_NAMES = { flip: "Fix & flip", hold: "Buy & hold", cash: "Land, cash offer", dev: "New development (land)" };

// One paragraph on the buy & hold structure that was chosen and why.
function scrHoldText(p) {
  const h = p.holdPlan; if (!h) return "";
  const H = SCR.HOLD, ca = h.cashAtClose || {};
  const warn = (h.feasible ? "" : "WARNING: this does not work: " + (p.why || []).join("; ") + ". The first attempt is shown. ");
  const inc = h.rentKnown ? `${h.basis} NOI ${scrMoney(h.noi)}/mo` : "no rent entered, so cash flow was not tested (enter rent to test it)";
  const struct = h.structure === "io" ? `Seller note ${H.NOTE_RATE_IO * 100}% interest-only = ${scrMoney(h.ioPmt)}/mo` : `The ${H.NOTE_RATE_IO * 100}% interest-only note could not work, so: principal-only at 0% interest${p.listPrice && p.carryOffer > p.listPrice * 1.02 ? `, carry price ${H.PRICE_BUMP * 100}% over asking` : ""}, ${p.monthlyPrincipal >= 100 ? scrMoney(p.monthlyPrincipal) + "/mo principal" : "no monthly payments (Deferred-To-Exit)"}`;
  const cf = h.rentKnown ? ` Net CF ${scrMoney(h.cashflow)}/mo (minimum ${scrMoney(h.cfNeed)}), DSCR ${isFinite(h.dscr) ? h.dscr.toFixed(2) : "n/a"} (minimum ${h.dscrMin}).` : "";
  const loan = ` DSCR loan ${scrMoney(h.seniorLoan)} at ${(h.ltv * 100).toFixed(0)}% LTV, ${H.DSCR_RATE}% ${H.DSCR_AMORT_YEARS}-year amortization = ${scrMoney(h.seniorPmt)}/mo.`;
  const cash = ca.avail !== undefined ? ` Cash at closing after the seller and costs: ${scrMoney(ca.avail)}: buyer ${scrMoney(ca.buyer)} (${ca.buyerMonths.toFixed(1)} months of payments in reserve; minimum ${ca.minMonths}, aim ${ca.targetMonths}), your fee ${scrMoney(ca.wholesaler)} (formula ${scrMoney(ca.fee)}).` : "";
  const lev = h.levers.length ? ` Adjustments: ${h.levers.join("; ")}.` : "";
  const apr = h.appraisalRisk ? ` THE APPRAISAL IS LIKELY TO COME IN LOW: the middle value ${scrMoney(h.appraisalRisk.value)} is ${h.appraisalRisk.underPct.toFixed(1)}% under the ${scrMoney(h.appraisalRisk.listPrice)} asking price; the asking price implies a ${(h.appraisalRisk.askCap || 0).toFixed(2)}% cap rate, within ${H.CAP_TOLERANCE * 100}% of the highest cap rate researched (needs ${(h.appraisalRisk.capNeed || 0).toFixed(2)}%), so the offer goes out subject to a satisfactory appraisal (the appraisal contingency stays on).` : "";
  return `${apr.trim() ? apr.trim() + " " : ""}${warn}Balloon ${h.balloonYears} years (${p.months} months, soonest that works). ${struct}${h.sellerPay ? ` (seller payment ${scrMoney(h.sellerPay)}/mo = ${(h.payPct * 100).toFixed(2)}% of the price a year; a decent payment is ${H.PAY_DECENT_PCT * 100}%, up to ${H.PAY_TARGET_PCT * 100}%, balanced against the down payment)` : ""}; ${inc}.${loan}${cf}${cash}${lev}`;
}

// ---------- solver log: every buy & hold deal that is saved / sent is kept so the rules can be tuned from real outcomes ----------
const scrLogStore = () => { try { return JSON.parse(localStorage.getItem(SCR.LOG_KEY) || "[]"); } catch (e) { return []; } };

function scrLogDeal(d, f, p, action) {
  if (!p.holdLog || !p.holdPlan) return;
  const h = p.holdPlan;
  const e = { t: new Date().toISOString(), v: SCR.LOGIC_VERSION, action, address: d.address, list: d.price || 0, dom: d.dom, year: d.year || "", sqft: d.sqft || 0, arv: p.arvMid,
    rentLtr: f.rentLtr || 0, rentStr: f.rentStr || 0, noi: Math.round(h.noi), equityPct: Math.round(p.ownerEquityPct),
    structure: h.structure, firstTry: h.firstTry, term: p.months, carry: p.carryOffer, down: p.carryDown, downPct: +(p.carryDown / p.carryOffer).toFixed(3), cash: p.cashOffer,
    cashCapped: h.cashCapped, ltv: +p.ltv.toFixed(3), cf: Math.round(h.cashflow), cfNeed: Math.round(h.cfNeed), cfOk: h.cfOk, profit: Math.round(p.profit.sale), minProfit: Math.round(p.profit.min),
    profitOk: p.profit.ok, levers: h.levers, attempts: p.holdLog };
  try { const all = scrLogStore(); all.push(e); localStorage.setItem(SCR.LOG_KEY, JSON.stringify(all.slice(-SCR.LOG_MAX))); } catch (x) {}
  scrRenderStrat();
  return e;
}

function scrLogSummary(all) {
  const n = all.length, pct = k => n ? Math.round(all.filter(k).length / n * 100) + "%" : "n/a";
  return { deals: n, firstTryRate: pct(e => e.firstTry), structureIo: pct(e => e.structure === "io"), structurePrincipal: pct(e => e.structure === "principal"),
    cashFlowMet: pct(e => e.cfOk === true), cashFlowNotTested: pct(e => e.cfOk === null), profitMet: pct(e => e.profitOk), usedLtvLever: pct(e => (e.levers || []).some(x => /^LTV/.test(x))),
    usedSellerCashLever: pct(e => (e.levers || []).some(x => /^seller cash/.test(x))), cashOfferCappedAtMao: pct(e => e.cashCapped),
    longerThanFirstTerm: pct(e => e.term > SCR.HOLD.BALLOON_MIN_YEARS * 12), failed: all.filter(e => e.cfOk === false || !e.profitOk).map(e => e.address) };
}

function scrLogExport() {
  const all = scrLogStore(), keys = ["HOLD", "OPEX_LTR", "OPEX_STR", "HOLD_CASH_PCT", "HOLD_CF_MIN", "HOLD_CF_PRICE_CAP", "HOLD_CF_PCT_ABOVE",
    "MIN_SELLER_CASH_PCT", "NEGOTIATION_ROOM", "HM_RATE", "LTV_MIN", "LTV_MAX", "CASHBACK_PCT", "MIN_PROFIT_PER_YEAR", "MIN_PROFIT_PCT_OF_PRICE", "APPRECIATION", "SALE_COSTS"];
  const rules = { version: SCR.LOGIC_VERSION }; keys.forEach(k => rules[k] = SCR[k]);
  return JSON.stringify({ rules, summary: scrLogSummary(all), entries: all }, null, 1);
}

function scrLogLines(p) {
  return (p.holdLog || []).map(a => `${a.s} ${a.term}mo carry ${scrMoney(a.carry)} down ${scrMoney(a.down)} (${(a.downPct * 100).toFixed(0)}%) LTV ${(a.ltv * 100).toFixed(1)}% cash ${scrMoney(a.cash)}${a.cashCapped ? " (MAO cap)" : ""} | HM int ${a.hmInt} note ${a.pay} NOI ${a.noi} -> CF ${a.cf === null ? "n/a" : a.cf} (need ${a.need === null ? "n/a" : a.need}) ${a.cfOk === false ? "FAIL" : "ok"} | profit ${a.profit}/${a.minProfit} ${a.ok ? "ok" : "FAIL"}${a.notes.length ? " | " + a.notes.join("; ") : ""}`).join("\n");
}

/* ---------- links + notes ---------- */
// Days the seller has to accept, counted from TOMORROW (so today + days + 1): two weeks for single family and small multifamily; thirty days for 5+ units or commercial over $1M
// The seller down payment the person asks for (one setting for fix & flip, one for buy & hold), as a fraction of the purchase price (0 = automatic: the usual rules). Kept between the seller-cash floor and 90%.
function scrDownTarget(hold) {
  const v = Number(hold ? SCR.cfg.downTargetHoldPct : SCR.cfg.downTargetFlipPct) / 100;       // buy & hold and fix & flip each have their own
  return v > 0 ? Math.min(0.90, Math.max(SCR.MIN_SELLER_CASH_PCT, v)) : 0;
}

function scrOfferDays(units, propType, price) {
  const large = Number(units) >= 5 || (String(propType) === "commercial" && Number(price) > SCR.LARGE_COMMERCIAL_PRICE);
  return large ? SCR.OFFER_DAYS_LARGE_FROM_TOMORROW : SCR.OFFER_DAYS_FROM_TOMORROW;
}

function scrLoiLink(d, p, extra) {
  const dualMode = SCR.cfg.offerMode === "dual" && !p.cashOnly;
  const cashPrice = (p.land && !p.dev) || p.cashOnly;          // land, and an all-cash offer on a house: the cash offer is the price, all of it at closing
  const q = {
    address: d.address, units: 1, prop_type: p.land ? "land" : "residential", sqft: d.sqft || "", appreciation: 3, noi_growth: 2,
    purchase_price: cashPrice ? p.cashOffer : p.carryOffer, cash_at_closing: cashPrice ? p.cashOffer : p.carryDown,
    dual_cash_price: cashPrice || !dualMode ? "" : p.cashOffer, as_is_value: p.asIs, arv: p.arvMid, rehab: p.rehab,
    sr_rate: SCR.HM_RATE, sr_amort: 30, sr_term: 12, sr_ltv: Math.round(p.ltv * 1000) / 10, sr_dscr: 1.25, sr_points: 2,
    hm_ltc: 90, hm_arv_pct: 75, hm_rehab_pct: 100, hm_rehab_months: p.months, sc_rate: p.noteRate * 100, sc_term: p.months / 12, monthly_principal: p.monthlyPrincipal || 0,
    esc1_pct: 2, esc2_pct: 1.5, acq_pct: 50, broker_pct: 0, taf_pct: 2.5, park_escrow: "N", exit_type: "sale", exit_sale_costs: 6,
    exit_refi_ltv: 75, exit_refi_rate: 7.5, exit_dscr_req: 1.25, exit_amort: 30, exit_refi_costs: 2.5, exit_refi_fees: 15000,
    exit_reserve_mo: p.months, ac_phone: "520 633 6437", ac_email1: "SuedeBuffaloOfficial@gmail.com", buyer_company: "Suede Buffalo LLC",
    offer_expiry: "", loi_agent_fee: "", loi_agent_fee_type: "pct", closing_cost_party: "split", appraisal_contingency: "on", cash_financing: "hard_money_appraisal",
    acq_fee_basis: "at_closing", seller_security_type: "deed_of_trust", mode: p.noteRate ? "interest_only" : "principal_only", loan_type: "hard_money", static_cf: 1
  };
  if (p.hold) {          // Buy & hold: rehab 0, a DSCR senior loan and the generator's "Admin Template" terms (not the cash template the flips use)
    Object.assign(q, { loan_type: "dscr", rehab: 0, sr_rate: SCR.HOLD.DSCR_RATE, sr_ltv: Math.round(p.ltv * 1000) / 10, sr_amort: SCR.HOLD.DSCR_AMORT_YEARS, sr_term: 360, sr_points: 2, sr_dscr: 1.25, acq_pct: 50, esc1_pct: 2, esc2_pct: 1.5, taf_pct: 2.5,
      exit_reserve_mo: 6, ac_name: "Suede Buffalo LLC", ac_email1: "suedebuffalofficial@gmail.com", ac_email2: "montanoemmanuel@gmail.com", buyer_company: "Don Ava Capital LLC",
      res_rent: Math.round(p.rentLtr || 0) || "" });
    // The NOI the screener actually underwrote (the better of long-term and short-term rent, each net of its operating expenses: see scrRentalIncome) goes to the LOI calculator as its
    // Direct NOI. Without it the calculator works the NOI out itself from the long-term rent alone, less 5% vacancy and no taxes / insurance / maintenance, which overstates the NOI and
    // the DSCR and ignores a better short-term income (13792 E Langtry Ln: calculator NOI $23,940 / DSCR 1.78x against the underwritten $16,950 / 1.26x).
    const hp = p.holdPlan;
    if (hp && hp.rentKnown && hp.noi > 0) q.noi_direct = Math.round(hp.noi * 12);
  }
  if (p.agentFee && p.agentFee.pct > 0) { q.loi_agent_fee = p.agentFee.pct; q.loi_agent_fee_type = "pct"; }       // the agent commission is paid by the buyer, on top of the seller's cash
  if (p.holdPlan && p.holdPlan.appraisalNeeded) q.appraisal_floor = Math.round(p.holdPlan.appraisalNeeded);       // the appraisal the deal needs (letter style): the LOI says "satisfactory appraisal at or above" that number
  // The buyer on the offer and the acquisition correspondent, when a buyer profile is chosen (the browser agent's Buyer setting; blank = the usual: Don Ava Capital LLC with Suede Buffalo LLC as the correspondent on a
  // buy & hold, Suede Buffalo LLC as the direct buyer on a flip). A blank correspondent name means no correspondent.
  const by = SCR.cfg.buyer;
  if (by && typeof by === "object" && by.buyer_company) {
    ["buyer_company", "ac_name", "ac_email1", "ac_email2", "ac_phone"].forEach(k => { q[k] = by[k] === undefined || by[k] === null ? "" : String(by[k]); });
    // The LOI wording of the buyer: the Red Bridge letter style, its stay-on-deed wording and whether it states a max LTV (wording only: the underwriting is the same). Blank = the generator's own default.
    ["loi_style", "loi_variant", "show_max_ltv", "max_ltv_shown"].forEach(k => { if (by[k] !== undefined && by[k] !== null && String(by[k]).trim() !== "") q[k] = String(by[k]).trim(); });
  }
  // A principal-only note whose monthly payment would be under $100 is not worth the seller's bookkeeping: no payments, the whole balance comes due at the balloon (Deferred-To-Exit).
  if (!p.land && !p.noteRate && (p.monthlyPrincipal || 0) < 100) { q.mode = "deferred_exit"; q.monthly_principal = 0; }
  if (p.cashOnly) q.cash_financing = "none";                      // an all-cash offer: no financing contingency
  if (cashPrice) q.no_sc = 1; else if (dualMode || p.dev) q.dual_offer_active = 1;
  q.autogen = cashPrice ? 1 : (dualMode || p.dev ? 1 : "loi");     // carryback only: the single seller-carry LOI, no all-cash option                       // the LOI generator builds the LOI text itself on load
  if (extra) Object.assign(q, extra);
  q.offer_expiry = scrLocalDate(scrOfferDays(q.units, q.prop_type, d.price || q.purchase_price) + 1);   // by the local calendar (toISOString is UTC, which is already tomorrow on a Phoenix evening)
  const u = new URLSearchParams();
  Object.entries(q).forEach(([k, v]) => { if (v !== "" && v !== null && v !== undefined) u.set(k, v); });
  return SCR.LOI_URL + "?" + u.toString();
}

// How the rental income behind an offer was worked out, so the deal sheet (answers, notes, Details, the CRM row) says whether it was long-term rent, short-term rent, the listing's
// in-place NOI, or none at all (a fix & flip sells, and land has no rent). The numbers also go in the regular form's own rent fields (monthly rent, expense ratio, NOI, STR revenue and NOI).
function scrRentalIncome(p) {
  const ltr = Number(p.rentLtr) || 0, str = Number(p.rentStr) || 0, ox = SCR.OPEX_LTR, os = SCR.OPEX_STR, m = n => scrMoney(Math.round(n));
  const noiL = ltr * (1 - ox), noiS = str * (1 - os), h = p.holdPlan;
  const entered = [ltr ? `long-term rent ${m(ltr)}/mo` : "", str ? `short-term rent ${m(str)}/mo` : ""].filter(Boolean).join(" and ");
  const out = {
    rentcastMonthlyRent: ltr ? String(Math.round(ltr)) : "", expenseRatio: ltr ? String(Math.round(ox * 100)) : "", residentialNOI: ltr ? String(Math.round(noiL * 12)) : "",
    strAnnualRevenue: str ? String(Math.round(str * 12)) : "", strNOI: str ? String(Math.round(noiS * 12)) : ""
  };
  const expenses = pct => `${Math.round(pct * 100)}% operating expenses (taxes, insurance, vacancy, maintenance, management)`;
  if (!p.hold) {
    out.rentalIncomeMethod = p.land ? "None: vacant land (no rental income used)" : "None: fix & flip (the buyer sells, so no rental income is used)";
    out.rentalIncomeDetail = out.rentalIncomeMethod + "." + (entered ? ` Rent found but not used in the offer: ${entered}.` : "");
    return out;
  }
  if (!h || !h.rentKnown) {
    out.rentalIncomeMethod = "Buy & hold, but no rent was entered (cash flow was not tested)";
    out.rentalIncomeDetail = out.rentalIncomeMethod + ". Enter long-term and/or short-term rent for this deal to test cash flow.";
    return out;
  }
  const annual = m(h.noi * 12);
  if (h.basis === "in-place listing NOI") {
    out.rentalIncomeMethod = "In-place NOI from the listing (multifamily / commercial)";
    out.rentalIncomeDetail = `${out.rentalIncomeMethod}: ${annual}/yr (${m(h.noi)}/mo), taken as listed. No long-term vs short-term comparison.`;
    out.residentialNOI = String(Math.round(h.noi * 12));
    return out;
  }
  const useStr = noiS > noiL;
  out.rentalIncomeMethod = useStr ? "Short-term rental (STR)" : "Long-term rental (LTR)";
  out.rentalIncomeDetail = [
    ltr ? `LTR: rent ${m(ltr)}/mo less ${expenses(ox)} = NOI ${m(noiL)}/mo (${m(noiL * 12)}/yr).` : "LTR: no long-term rent entered.",
    str ? `STR: gross ${m(str)}/mo less ${expenses(os)} = NOI ${m(noiS)}/mo (${m(noiS * 12)}/yr).` : "STR: no short-term rent entered.",
    ltr && str ? `Used ${useStr ? "STR" : "LTR"}, the higher NOI.` : `Used ${useStr ? "STR" : "LTR"}, the only rent entered.`,
    `NOI used for the DSCR and cash flow tests: ${annual}/yr (${m(h.noi)}/mo).`
  ].join(" ");
  return out;
}

function scrAnswers(d, f, p) {
  const land = p.land;
  return {
    email: SCR.AGENT_EMAIL, role: "Wholesaler", name: SCR.AGENT_NAME, phone: SCR.PHONE,
    street: d.street, city: d.city, state: d.state, zip: d.zip, beds: String(d.beds || ""), baths: String(d.baths || ""),
    sqft: String(d.sqft || ""), askingPrice: String(d.price || ""), priceSought: String(d.price || ""), yearBuilt: String(d.year || ""),
    assetType: land ? "Land" : "Residential Property (1-4 units)", units: "1", marketStatus: "On-Market", sourceLink: d.url || "",
    arv: String(p.arvMid), arvRange: f.arvLow && f.arvHigh ? `$${f.arvLow.toLocaleString()} – $${f.arvHigh.toLocaleString()}` : "",
    // The wizard recomputes the rehab from low/high on every visit to the Cash Deal Details step. For a $0 or hand-entered rehab (and buy & hold) the AI range
    // must not survive, or the wizard would quietly replace the number the offer was priced with. The AI range stays in rehabAiText / the notes.
    rehabEstimate: String(p.rehab), rehabEstimateLow: (f.rehab !== null && f.rehab !== undefined) || p.hold ? (p.rehab ? String(p.rehab) : "") : String(f.rehabLow || ""),
    rehabEstimateHigh: (f.rehab !== null && f.rehab !== undefined) || p.hold ? (p.rehab ? String(p.rehab) : "") : String(f.rehabHigh || ""), rehabAiText: f.rehabAiText || "", dealType: "Cash Deal", estMortgageBalance: String(f.pwMortgage || 0),
    // The wizard's "Seller / Realtor / Broker Contact" step: on-market deals go to the listing agent, so the contact is
    // the realtor unless you pick Owner / seller (then an empty name falls back to the Propwire owner).
    priceReasoning: `Listed at ${scrMoney(d.price)}${d.dom != null ? " for " + d.dom + " days" : ""}. Offer priced from the AI comps ${p.land ? "as-is value" : "ARV"} of ${scrMoney(p.arvMid)}${p.land ? "" : " less a " + scrMoney(p.rehab) + " rehab"}; Propwire owner equity ${p.ownerEquityPct === null ? "n/a" : p.ownerEquityPct.toFixed(0) + "%"}.`,
    isTearDown: land ? "" : "No", daysOnMarket: d.dom != null ? String(d.dom) : "",
    // Cash Deal Details wants pictures, a rehab estimate, an assessed value or a note: the listing link covers the pictures, and the note covers a listing without a link.
    picturesLink: d.url || "", cashDealNotes: d.url ? "" : "Pre-LOI from the screener: priced from AI comps; no listing link in the list.",
    preLoiStrategy: SCR_STRAT_NAMES[p.strategy], holdLog: p.holdLog ? JSON.stringify(p.holdLog) : "",
    ...scrRentalIncome(p),
    sellerContactName: f.contactName || (f.contactRole === "seller" ? f.owner || "" : ""),
    sellerContactPhone: f.contactPhone || "", sellerContactEmail: f.contactEmail || "",
    contactRole: f.contactRole === "seller" ? "Seller" : "Realtor / listing agent", ownerName: f.owner || ""
  };
}

function scrResumeLink(a) {
  return "https://sendmyseller.com/?resume=" + encodeURIComponent(JSON.stringify({ a, s: 19 }));
}

function scrNotes(d, f, p, loi, resume) {
  const land = p.land;
  const L = [
    `PRE-LOI (not contacted, not submitted): ${d.address}`,
    `Source: ${d.url || "uploaded list"}${d.mls ? "  MLS# " + d.mls : ""}   List: ${scrMoney(d.price)}   Days on market: ${d.dom ?? "?"}   Year built: ${d.year || "?"}`,
    "", "PICK UP WHERE WE LEFT OFF",
    `- LOI Generator (${land ? "cash template, land" : p.cashOnly ? "all-cash offer" : SCR.cfg.offerMode === "dual" ? "cash template + dual offer" : "seller carryback only"}, pre-filled): ${loi}`,
    `- sendmyseller.com resume link (do NOT submit): ${resume}`, "", "UNDERWRITING",
    p.agentFee && (p.agentFee.pct > 0 || p.agentFee.dropped) ? `- Agent commission paid by the buyer: ${p.agentFee.pct > 0 ? `${p.agentFee.pct}% (${scrMoney((p.cashOnly ? p.cashOffer : p.carryOffer || p.cashOffer || 0) * p.agentFee.pct / 100)}) at closing, on top of the seller's cash` : `NOT included: the deal does not fit with the ${p.agentFee.asked}% commission, so the offer is made without it`}` : null,
    land ? `- As-is value (middle of range): ${scrMoney(p.arvMid)}` : `- ARV (middle of comp range): ${scrMoney(p.arvMid)}   Rehab: ${scrMoney(p.rehab)}   As-is: ${scrMoney(p.asIs)}`,
    land ? `- Cash offer (land): ${scrMoney(p.cashOffer)}   [site MAO: ${scrMoney(p.mao)}]` + (p.dev ? `\n- Offer B, full asking price: ${scrMoney(p.carryOffer)}, $0 at closing, paid at sale or refinance of the property within ${p.months} months (${p.devNote})` : "")
         : p.cashOnly ? `- Hard Money Buyer MAO (10% down): ${scrMoney(p.mao10)}   (20% down): ${scrMoney(p.mao)}\n- All-cash offer: ${scrMoney(p.cashOffer)}, all of it at closing${p.cashNote ? " (" + p.cashNote + ")" : ""}\n- Double escrow (not in the LOI): the buyer buys for cash and resells to an end buyer through its own double escrow. Spread to the Hard Money Buyer MAO (10% down): ${p.spread === null ? "n/a" : scrMoney(p.spread)}${p.cashPlan ? `; after closing costs ${scrMoney(p.cashPlan.closing)}: ${scrMoney(p.cashPlan.avail)}, your fee ${scrMoney(p.cashPlan.wholesaler)} (formula ${scrMoney(p.cashPlan.fee)}) and the buyer's cash back ${scrMoney(p.cashPlan.buyer)} = ${p.cashPlan.buyerMonths === null ? "n/a" : p.cashPlan.buyerMonths.toFixed(1)} months of payments in reserve (minimum ${SCR.HOLD.RESERVE_MIN_MONTHS}, payments ${scrMoney(p.cashPlan.monthly)}/mo)` : ""}`
         : `- Hard Money Buyer MAO (10% down): ${scrMoney(p.mao10)}   (20% down): ${scrMoney(p.mao)}${SCR.cfg.offerMode === "dual" ? `\n- Offer A, all cash (${(SCR.CASH_PCT_OF_CARRY * 100).toFixed(1)}% of the carry price): ${scrMoney(p.cashOffer)}` : `\n- (All cash would be ${scrMoney(p.cashOffer)}: not offered, seller carryback only)`}\n- ${SCR.cfg.offerMode === "dual" ? "Offer B" : "Offer"}, seller carry (${p.hold && p.holdPlan.structure === "principal" ? SCR.HOLD.PRICE_BUMP * 100 + "% over asking" : p.hold ? (SCR.CARRY_PCT_OF_ARV * 100).toFixed(1) + "% of value, capped at list" : "Hard Money Buyer MAO (10% down) " + scrMoney(p.mao10) + ", capped at list"}): ${scrMoney(p.carryOffer)} (${scrMoney(p.carryDown)} at closing, balance carried ${p.months} months at ${p.noteRate * 100}%${p.hold ? (p.noteRate ? " interest-only" : ", principal-only") : ""})`,
  ];
  L.splice(L.indexOf("UNDERWRITING") + 1, 0, `- Strategy: ${SCR_STRAT_NAMES[p.strategy]}`, `- Rental income: ${scrRentalIncome(p).rentalIncomeDetail}`);
  if (p.holdPlan && !p.cashOnly) L.push(`- Buy & hold: ${scrHoldText(p)}`);
  if (p.gutPlan && !p.cashOnly) {
    const g = p.gutPlan;
    L.push(`- GUT cash at closing: buyer gets ${scrMoney(g.cashBack)} back = holding cost ${scrMoney(g.holding)} (${p.months} mo of hard money interest) + cushion ${scrMoney(g.buffer)} (greater of ${scrMoney(SCR.GUT_BUFFER_MIN)} or ${SCR.GUT_BUFFER_PCT * 100}% of ARV) for assignment fee / extra buyer cash. Seller cash at closing ${scrMoney(p.carryDown)}, rest carried. Estimated with the generator's fee structure; confirm in the LOI generator.${g.shortfall ? " NOTE: the loan can't fully fund this; short by " + scrMoney(g.shortfall) + "." : ""}`);
  }
  if (p.profit && !p.cashOnly) L.push(`- Buyer profit at the ${p.profit.years}-year balloon exit (sale at 3% appreciation less 6% costs, less carry, loan and interest): ${scrMoney(p.profit.sale)}; minimum is the greater of ${scrMoney(SCR.MIN_PROFIT_PER_YEAR * p.profit.years)} or ${SCR.MIN_PROFIT_PCT_OF_PRICE * 100}% of price = ${scrMoney(p.profit.min)} -> ${p.profit.ok ? "OK" : "BELOW MINIMUM"}. With cash back at closing: ${scrMoney(p.profit.withCashBack)}.${p.priceNote ? " " + p.priceNote + "." : ""}`);
  if (p.ceiling && !p.cashOnly) L.push(`- Room to go up (${SCR.NEGOTIATION_ROOM * 100}%): carry to ${scrMoney(p.ceiling.carry)} with ${scrMoney(p.ceiling.down)} at closing, cash offer to ${scrMoney(p.ceiling.cash)}; buyer profit there ${scrMoney(p.ceiling.profit)} (${p.ceiling.ok ? "still meets the minimum" : "BELOW the minimum"}). Seller cash at closing floor: ${SCR.MIN_SELLER_CASH_PCT * 100}% of the carry price.`);
  if (p.modelCarry && !p.cashOnly) L.push(`- Estimated (check in the generator): carry offer -> seller nets ${scrMoney(p.modelCarry.sellerNet)} at closing after their half of closing costs, buyer cash back ${scrMoney(p.modelCarry.cashBack)}. Cash offer -> seller nets ${scrMoney(p.modelCash.sellerNet)}, buyer ${p.modelCash.cashBack >= 0 ? "cash back " + scrMoney(p.modelCash.cashBack) : "brings " + scrMoney(-p.modelCash.cashBack)}.`);
  if (p.holdPlan && p.holdPlan.saleExit && !p.cashOnly) { const x = p.holdPlan.saleExit; L.push(`- Sale exit at year ${x.years}, off appreciation alone (${SCR.APPRECIATION * 100}% a year, ${SCR.SALE_COSTS * 100}% sale costs, no cash flow counted): value ${scrMoney(x.value)} -> ${scrMoney(x.net)} after costs, less the DSCR loan balance ${scrMoney(x.loanBal)} and the seller note ${scrMoney(x.noteBal)} = ${x.surplus >= 0 ? "+" : "-"}${scrMoney(Math.abs(x.surplus))} ${x.surplus > 0 ? "(Sale Viable, no CF)" : "(NOT viable)"}`); }
  if (!land && p.hold && !p.cashOnly) L.push(`- DSCR loan: ${scrMoney(p.hmLoan)} at ${(p.ltv * 100).toFixed(1)}% LTV, ${SCR.HOLD.DSCR_RATE}% / ${SCR.HOLD.DSCR_AMORT_YEARS}-year amortization -> ${scrMoney(p.hmMonthly)}/mo; buyer cash at closing (reserves) ${scrMoney(p.reserves)}; balloon ${p.months / 12} years`);
  else if (!land && !p.cashOnly) L.push(`- Hard money: ${scrMoney(p.hmLoan)} at ${(p.ltv * 100).toFixed(1)}% LTV, ${SCR.HM_RATE}% -> ${scrMoney(p.hmMonthly)}/mo interest; reserves for ${p.months} months: ${scrMoney(p.reserves)}`);
  const ei = p.equityInfo;
  L.push(`- Owner equity: ${p.ownerEquityPct === null ? "n/a" : p.ownerEquityPct.toFixed(0) + "%"}${ei && ei.mortgage !== null ? ` (mortgage ${scrMoney(ei.mortgage)} against the lowest value known: ${ei.valueLabel} ${scrMoney(ei.value)}; Propwire's own figure ${ei.propwirePct === null ? "n/a" : ei.propwirePct.toFixed(0) + "%"} rests on its valuation)` : ei ? ` (${ei.valueLabel})` : ""}   Offer vs list: ${p.offerToList === null ? "n/a" : p.offerToList.toFixed(0) + "%"}`);
  L.push(`- Screen: ${p.qualifies ? "QUALIFIES" : "DOES NOT QUALIFY (" + p.why.join("; ") + ")"}`);
  const who = f.contactRole === "seller" ? "Seller" : "Realtor / listing agent";
  const contact = [f.contactName, f.contactPhone, f.contactEmail].filter(Boolean).join(" · ");
  L.push(`- Contact (${who}): ${contact || "not entered yet"}${f.owner && f.contactRole !== "seller" ? "   Owner (Propwire): " + f.owner : ""}`);
  if (f.owner || f.pwNotes) L.push(`- Propwire notes: ${[f.owner, f.pwNotes].filter(Boolean).join(" | ")}`);
  return L.filter(x => x !== null).join("\n");
}

function scrGmailLink(d, notes) {
  const su = `Pre-LOI (not sent) - ${d.street}, ${d.city} ${d.state}`;
  return "https://mail.google.com/mail/?view=cm&fs=1&su=" + encodeURIComponent(su) + "&body=" + encodeURIComponent(notes);
}

// The comps and rehab prompts are the wizard's own (compsPromptResidential / compsPromptLand / repairPromptText
// in app.js), so the machine-read summary block and the comp rules match what the lead form uses.
// YYYY-MM-DD of today (+ days) on the local calendar
function scrLocalDate(plusDays) { const d = new Date(); d.setDate(d.getDate() + (plusDays || 0)); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-"); }
const scrNum = v => (v === "" || v === undefined || v === null || isNaN(Number(v))) ? "" : String(Number(v));   // "2.0" -> "2"
function scrAddressLine(d) { return `${d.street || ""}, ${d.city || ""}, ${d.state || ""} ${d.zip || ""}`.trim(); }

// Google AI Mode sometimes answers with a list of web results ("Here are top web results for exploring this topic") instead of an answer. These one-line instructions ask it to write the answer itself.
const SCR_NO_WEB_LIST_FIRST = "Write a summary of your findings in this chat, in your own words: the analysis and the numbers. Do not reply with links, a list of websites or web search results; I do not need sources, I need your written summary.\n\n";
const SCR_NO_WEB_LIST_END = " Write a summary of the estimate in your own words (a total repair range, then a short breakdown), with no links and no list of websites or web results.";
function scrCompsPrompt(d) { return SCR_NO_WEB_LIST_FIRST + scrCompsPromptBase(d); }
function scrCompsPromptBase(d) {
  const land = SCR.cfg.asset === "land";
  if (land) {
    const acres = d.lot ? (d.lot / 43560).toFixed(2).replace(/\.?0+$/, "") : "";
    const details = acres ? `${acres} acre(s) (${d.lot.toLocaleString()} square feet)` : "[ACREAGE/SQUARE FEET]";
    return compsPromptLand(scrAddressLine(d), details, "");
  }
  const details = d.beds && d.baths
    ? `${scrNum(d.beds)} bedroom(s), ${scrNum(d.baths)} bathroom(s), ${d.sqft ? d.sqft + " square feet" : "[SQUARE FEET]"}`
    : (d.sqft ? `${d.sqft} square feet` : "[BEDROOMS/BATHROOMS/SQUARE FEET]");
  return compsPromptResidential(scrAddressLine(d), details, d.price ? `\n- Subject's asking price: $${Number(d.price).toLocaleString()}` : "");
}

function scrRehabPrompt(d, arvMid) { return scrRehabPromptBase(d, arvMid) + SCR_NO_WEB_LIST_END; }
function scrRehabPromptBase(d, arvMid) {
  return repairPromptText(scrAddressLine(d), arvMid, scrNum(d.beds), scrNum(d.baths), true,
    d.url || "https://www.zillow.com/homes/" + encodeURIComponent(d.address.replace(/,/g, "").replace(/\s+/g, "-")) + "_rb/");
}

// Copies the prompt (always) and opens Google AI with it pre-filled when it fits in a URL.
function scrAskGoogleAi(prompt) {
  navigator.clipboard.writeText(prompt).catch(() => {});
  const q = encodeURIComponent(prompt), url = "https://www.google.com/search?udm=50&q=";
  window.open(q.length <= 7000 ? url + q : url, "_blank", "noopener");
  return q.length <= 7000;
}

/* ---------- one-press helpers: bookmarklets for Propwire / Google AI + "Fill from clipboard" ---------- */
const SCR_BM_PROPWIRE = `(function(){var t=document.body.innerText,g=function(r){var m=t.match(r);return m?m[1]:''};
var o={src:'propwire',url:location.href,address:decodeURIComponent(location.pathname.split('/')[2]||'').replace(/-/g,' '),
value:g(/\\$([\\d,]+)\\s*\\n\\s*Estimated Property Value/),mortgage:g(/\\$([\\d,]+)\\s*\\n\\s*Est\\. Mortgage Balance/),
equityAmt:g(/\\$([\\d,]+)\\s*\\n\\s*Est\\. Equity/),equityPct:g(/(\\d+(?:\\.\\d+)?)%\\s*\\n\\s*Equity/),
lastSold:g(/Last sold ([A-Za-z]+ \\d+, \\d{4})/),yearBuilt:g(/Year Built\\s*[:\\n]?\\s*(1[89]\\d\\d|20\\d\\d)/i)||g(/(1[89]\\d\\d|20\\d\\d)\\s*\\n\\s*Year Built/i),owner:g(/Owner Name\\s*\\n\\s*([^\\n]+)/),
tags:['Free & Clear','High Equity','Absentee Owners','Tired Landlords','Vacant','Pre-Foreclosure','Tax Delinquent','Out-of-State Owners','Senior Owner'].filter(function(x){return t.replace(/Tax Delinquent\\?/g,'').indexOf(x)>-1})};
var s=JSON.stringify(o);(navigator.clipboard?navigator.clipboard.writeText(s):Promise.reject()).then(function(){alert('Propwire copied: '+(o.equityPct||'?')+'% equity for '+o.address+'. Now press Fill from clipboard in SendMySeller.')},function(){prompt('Copy this:',s)})})();`;
const SCR_BM_GOOGLE = `(function(){var t=document.body.innerText,ms=(t.match(/---COMPS SUMMARY---[\\s\\S]*?---END SUMMARY---/gi)||[]).filter(function(b){return !/\\[low\\]|\\[For each|\\[single best/i.test(b)}),m=ms.length?[ms[ms.length-1]]:null,out=m?m[0]:t.slice(0,20000);
(navigator.clipboard?navigator.clipboard.writeText(out):Promise.reject()).then(function(){alert(m?'Comps summary copied. Now press Fill from clipboard in SendMySeller.':'No summary block found; copied page text instead.')},function(){prompt('Copy this:',out.slice(0,3000))})})();`;
const scrBmHref = code => "javascript:" + encodeURIComponent(code.replace(/\n/g, ""));

function scrNorm(x) { return String(x || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\b(street|st|drive|dr|avenue|ave|road|rd|lane|ln|court|ct|place|pl|boulevard|blvd|circle|cir|way|terrace|ter)\b/g, "").replace(/\s+/g, " ").trim(); }

const scrSet = (id, v) => { const el = document.getElementById(id); if (el) { el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); } };
const scrMsg = (id, t, ok) => { const m = document.getElementById(id); if (m) { m.textContent = t; m.style.color = ok === false ? "#b45309" : ok ? "#166534" : ""; } };
const scrNumOf = x => Number(String(x || "").replace(/[^0-9.]/g, ""));

// A Google AI page repeats the question (with its blank "[low] to [high]" format template) before the answer, so the first ---COMPS SUMMARY--- block on the page is the
// template. The answer is the last block that is not the template.
function scrCompsBlock(text) {
  const blocks = [...String(text || "").matchAll(/---COMPS SUMMARY---[\s\S]*?---END SUMMARY---/gi)].map(m => m[0]).filter(b => !/\[low\]|\[For each|\[single best/i.test(b));
  return blocks.length ? blocks[blocks.length - 1] : String(text || "");
}

// Google AI ARV comps answer -> ARV low/high (the wizard's own parser)
function scrApplyComps(text, msgId = "scr-msg-comps") {
  text = scrCompsBlock(text);
  const land = SCR.cfg.asset === "land", r = parseAICompsResponse(text, land, false);
  if (!(r.arvLow || r.arvHigh || r.arvEstimate)) { scrMsg(msgId, `Couldn't find ${land ? "an As-Is Value range" : "an ARV range"}. Paste the full answer including the ---COMPS SUMMARY--- block.`, false); return false; }
  scrSet("scr-arv-low", r.arvLow || r.arvEstimate); scrSet("scr-arv-high", r.arvHigh || r.arvEstimate);
  SCR.sel.comps = { sold: r.soldComps, active: r.activeComps };
  scrMsg(msgId, `Parsed: ${land ? "as-is value" : "ARV"} $${(r.arvLow || r.arvEstimate).toLocaleString()} to $${(r.arvHigh || r.arvEstimate).toLocaleString()} (${r.soldComps.length} sold, ${r.activeComps.length} active comps). The offer uses the middle.`, true);
  return true;
}

// Google AI rehab answers are long: the page echoes the question ("...to reach an ARV of $540,000"), then lists
// per-sq-ft rates, tiers and finally a total. parseRehabText (the wizard's parser) takes the FIRST dollar figure,
// which here is the ARV or a $/sq ft rate. So pick the most likely total-repair range first, then hand just that
// snippet to the same parser.
function scrBestRehab(text, arvMid) {
  const t = text.replace(/how much fix and flip investor repair[^\n]*/gi, " ");    // the echoed question
  const re = /\$\s*[\d,]+(?:\.\d+)?(?:[Kk](?![a-z]))?\s*(?:to|and|–|-|—)\s*\$?\s*[\d,]+(?:\.\d+)?(?:[Kk](?![a-z]))?/g;   // a K must touch the number: \"$45,000\\nMedium\" is not $45,000 million
  let m, best = null;
  while ((m = re.exec(t))) {
    const snip = m[0], r = parseRehabText(snip);
    if (r.low == null || r.low < 3000) continue;                                   // $15 to $25 per sq ft
    const before = t.slice(Math.max(0, m.index - 140), m.index), after = t.slice(m.index + snip.length, m.index + snip.length + 30);
    if (/^\s*(?:\/|per)\s*(?:sq|square)/i.test(after)) continue;                    // a rate, not a total
    let score = 0;
    // A table row or sentence that begins with "Total ..." is the answer, however many header words ("Estimated Cost", "Repair Category") sit above the line items.
    const lineBefore = t.slice(t.lastIndexOf("\n", m.index) + 1, m.index);
    if (/\b(grand\s+)?total\b/i.test(lineBefore)) score += 10;
    // Google's own headline for the whole job ("Rough estimate: $30,000 to $45,000") is the answer too; a line item is not ("Kitchen refresh: $10,000 to $15,000").
    if (/rough (?:estimate|range|cost)|ballpark|overall|in total|total (?:repair|rehab|renovation|cost|budget|estimate)|full (?:rehab|repair|renovation|gut)|whole[- ]house|all[- ]in|bottom line|estimated (?:range|cost|repair|rehab) (?:is|of|for|to)/i.test(before.slice(-90))) score += 8;
    if (/total|overall|estimate|budget|all[- ]in|recommend|bottom line|realistic|expect/i.test(before)) score += 3;
    if (/repair|rehab|renovat|cost/i.test(before)) score += 1;
    if (/contingency|including/i.test(after)) score += 1;
    // one part of the work: a kitchen refresh, a roof, flooring, paint, HVAC ...
    if (/kitchen|bath(?:room)?s?\b|roof|hvac|a\/c|furnace|floor|paint|cabinet|counter|window|plumbing|electric|foundation|landscap|appliance|garage|fence|pool|cosmetic|refresh|lighting|water heater/i.test(lineBefore) && !/\b(grand\s+)?total\b/i.test(lineBefore)) score -= 5;
    const near = before.slice(-70);
    if (/\b(?:ARV|comparables?|comps|market value|list(?:ed|ing)?(?: price)?|sold|sales?|sale price|price|worth|valuation|wholesale|discount|purchase|offer|buy|equity)\b/i.test(near) && !/repair|rehab|renovat|budget/i.test(near)) score -= 6;   // a price or a value, not a cost
    if (/repairs?|rehab|renovation|budget/i.test(near)) score += 3;
    if (arvMid && (r.low + (r.high != null ? r.high : r.low)) / 2 > arvMid * 0.45) score -= 12;                        // a "repair" of nearly half the ARV is a price or a value that was picked up by mistake
    if (!best || score > best.score) best = { score, low: r.low, high: r.high != null ? r.high : r.low, ctx: (before.slice(-60) + snip).replace(/\s+/g, " ").trim() };   // ties keep the first: the headline comes before the breakdown
  }
  if (best && best.score > -6) return best;                                          // below that every range in the answer looked like a price or a value
  const single = t.match(/(?:total|estimated|budget|repair)[^$\n]{0,60}\$\s*([\d,]+)/i);
  if (single && Number(single[1].replace(/,/g, "")) >= 3000 && !(arvMid && Number(single[1].replace(/,/g, "")) > arvMid * 0.45)) { const v = Number(single[1].replace(/,/g, "")); return { low: v, high: v, ctx: single[0] }; }
  return null;
}

// Google AI rehab answer -> rehab low/high
function scrApplyRehab(text, msgId = "scr-msg-rehab") {
  const arvMid = SCR.sel.f && SCR.sel.f.arvLow && SCR.sel.f.arvHigh ? (SCR.sel.f.arvLow + SCR.sel.f.arvHigh) / 2 : 0;
  const r = scrBestRehab(text, arvMid);
  if (!r) { scrMsg(msgId, "Couldn't find a total repair amount in that answer. Enter rehab low/high manually.", false); return false; }
  SCR.sel.rehabAiText = text.slice(0, 6000);
  scrSet("scr-rehab-low", r.low); scrSet("scr-rehab-high", r.high);
  const mid = (r.low + r.high) / 2, high = arvMid && mid > arvMid * 0.5;
  scrMsg(msgId, `Parsed rehab $${r.low.toLocaleString()} to $${r.high.toLocaleString()} from "…${r.ctx}". The offer uses the middle.${high ? " WARNING: that is over half the ARV, so check it's the total repair figure." : ""}`, !high);
  return true;
}


/* ---------- multifamily / commercial listings (LoopNet, Crexi) ---------- */
// The text of a LoopNet or Crexi listing page -> the facts the offer needs. Crexi hides cap rate, NOI and units ("******") until you sign in: those come back empty and the agent asks Google AI for them.
function scrParseCommercial(text) {
  const t = String(text || ""), lines = t.split("\n").map(l => l.replace(/\u00a0/g, " "));
  const num = v => { const n = Number(String(v || "").replace(/[^0-9.]/g, "")); return isNaN(n) ? 0 : n; };
  const clean = v => /^[*\s]*$/.test(v || "") ? "" : String(v).trim();
  const val = (...labels) => {
    for (const lab of labels) {
      const L = lab.toLowerCase();
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].trim(), low = raw.toLowerCase().replace(/:$/, "");
        if (low === L) { const nx = lines.slice(i + 1, i + 4).map(x => x.trim()).find(x => x && x !== "|"); if (nx !== undefined && nx.toLowerCase().replace(/:$/, "") !== L) return clean(nx); }
        const m = raw.match(new RegExp("^" + lab.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*[\\t:]\\s*(.+)$", "i"));
        if (m) return clean(m[1]);
      }
    }
    return "";
  };
  const r = {};
  const head = t.match(/\$([\d,]+)\s*\(\$[\d,]+\/Unit\)\s*([\d.]+)%\s*Cap Rate/i);
  r.price = num(val("Price", "Asking Price")) || (head ? num(head[1]) : 0) || num((t.match(/^\s*\$([\d,]{6,})\s*$/m) || [])[1]);
  r.capRate = num(val("Cap Rate")) || (head ? num(head[2]) : 0);
  const noiX = num(val("NOI", "Net Operating Income"));
  r.noi = noiX || (r.price && r.capRate ? Math.round(r.price * r.capRate / 100) : 0);
  r.noiSource = noiX ? "listing NOI" : r.noi ? "price x cap rate" : "";
  r.units = num(val("No. Units", "Units", "Number of Units")) || num((t.match(/(\d+)\s*Unit\s+(?:Apartment|Multifamily|Building)/i) || [])[1]);
  r.sqft = num(val("Building Size", "Square Footage", "Building SqFt"));
  r.acres = num(val("Lot Size", "Acreage"));
  r.yearBuilt = num(val("Year Built")) || 0;
  r.occupancy = num(val("Average Occupancy", "Occupancy"));
  r.type = val("Property Type"); r.subtype = val("Property Subtype", "Sub Type"); r.buildingClass = val("Building Class");
  const am = t.match(/Address:\s*([^\n]+)/);
  const hm = t.match(/(\d{1,6}[^\n,]*?),\s*([A-Za-z .]+),\s*([A-Z]{2})\s+(\d{5})/);
  r.address = am ? am[1].trim() : (hm ? hm[0].trim() : "");
  const ap = r.address.split(",").map(x => x.trim()); r.street = ap[0] || ""; r.city = ap[1] || ""; const sz = (ap[2] || "").match(/([A-Z]{2})\s+(\d{5})/); r.state = sz ? sz[1] : ""; r.zip = sz ? sz[2] : "";
  const ci = lines.findIndex(l => /^(contacts|listing brokers?|listing contacts)$/i.test(l.trim()));
  r.contacts = ci < 0 ? [] : lines.slice(ci + 1, ci + 8).map(l => l.trim()).filter(l => l && !/^(listing id|call|message|date on market|last updated|\|)/i.test(l) && !/\b(LOI|Submit|Request|View|Share|Save|Sign|Call|Message|Contact|Info)\b/i.test(l) && /^[A-Z][A-Za-z'.-]+(?: [A-Z][A-Za-z'.-]+)+$/.test(l)).slice(0, 3);
  const bm = t.match(/Contact\s+([^\n]+?)\s+for more information/i);
  const lb = t.match(/Listed by\s+([^\n|]+)/i);                                          // Crexi: "Listed by Panorama Commercial Group"
  r.brokerage = bm ? bm[1].trim() : (lb ? lb[1].trim() : "");
  const di = lines.findIndex(l => /^(marketing description|executive summary|investment highlights|property description|description)$/i.test(l.trim()));
  r.description = di < 0 ? "" : lines.slice(di + 1, di + 6).map(l => l.trim()).filter(Boolean).join(" ").slice(0, 900);
  r.isMultifamily = /multifamily|apartment/i.test(r.type + " " + r.subtype) || r.units >= 5;
  return r;
}

// The monthly net cash flow a buy & hold deal must have on day 1: $250 up to a $500,000 price, 0.1% of the price per month up to $1,000,000 (case by case), then the deal-size schedule (HOLD_CF_SCHEDULE: linear between its points).
function scrCfNeed(P) {
  const sch = Object.entries(SCR.HOLD_CF_SCHEDULE).map(([k, v]) => [Number(k), v]).sort((a, b) => a[0] - b[0]);
  if (P <= SCR.HOLD_CF_PRICE_CAP) return SCR.HOLD_CF_MIN;
  if (P <= sch[0][0]) return P * SCR.HOLD_CF_PCT_ABOVE;
  for (let i = 1; i < sch.length; i++) if (P <= sch[i][0]) { const [x0, y0] = sch[i - 1], [x1, y1] = sch[i]; return y0 + (y1 - y0) * (P - x0) / (x1 - x0); }
  const [xl, yl] = sch[sch.length - 1]; return P * yl / xl;
}

// The inputs of the Don Ava Morby Stack Method Calculator (deal-craft-toolkit-98.lovable.app) for a buy & hold offer, so the deal can be double-checked there and its Share link saved in the CRM. Buy & hold only (null otherwise).
// Principal-only note: Payment Type "Flat Fee" with the seller payment as the Flat Monthly Payment, applied to principal. Interest-only note: Payment Type "Interest Only" at the note rate. Percentages are of the contract price.
function scrCalcInputs(d, p, opts) {
  opts = opts || {};
  const h = p && p.holdPlan; if (!p || !p.ready || !p.hold || !h || !p.carryOffer) return null;
  const price = Math.round(p.carryOffer), down = Math.round(p.carryDown), annualNoi = Math.round(h.noi * 12), io = h.structure === "io", value = Math.round(p.arvMid || p.asIs || price);
  const r1 = x => Math.round(x * 10) / 10;
  return { address: d.address || "", units: d.units || 1, noi: annualNoi, capRate: value ? Math.round(annualNoi / value * 10000) / 100 : 0, price, appraisedValue: opts.appraisedValue ? Math.round(opts.appraisedValue) : value,
    carryPct: r1((price - down) / price * 100), dscrPct: r1(h.seniorLoan / price * 100), interestRate: SCR.HOLD.DSCR_RATE, amort: SCR.HOLD.DSCR_AMORT_YEARS, dscrReq: SCR.HOLD.DSCR_MIN,
    carryRate: io ? SCR.HOLD.NOTE_RATE_IO * 100 : 0, balloonYears: p.months / 12, paymentType: io ? "Interest Only" : "Flat Fee", flatPayment: io ? 0 : Math.round(h.sellerPay || 0), applyToPrincipal: !io, notePosition: "2nd Position" };
}

// The calculator's inputs as plain "Label: value" lines in the calculator's own order and wording, to copy and paste (or type) into it, with no URL variables.
function scrCalcInputsText(i) {
  if (!i) return "";
  const m = n => Number(n).toLocaleString("en-US");
  return ["Property Address: " + i.address, "Unit Count: " + i.units, "NOI Annual: " + m(i.noi), "Market Cap Rate %: " + i.capRate, "Contract Price: " + m(i.price), "Appraised Value (Current): " + m(i.appraisedValue),
    "DSCR 1st %: " + i.dscrPct, "Seller Carry %: " + i.carryPct + "  (Seller Cash % = " + Math.round((100 - i.carryPct) * 10) / 10 + ")", "Interest Rate % (1st): " + i.interestRate, "Amort Years: " + i.amort, "DSCR Requirement: " + i.dscrReq,
    "Note Position: " + i.notePosition, "Carry Rate %: " + i.carryRate, "Balloon (Years): " + i.balloonYears, "Payment Type: " + i.paymentType + (i.paymentType === "Flat Fee" ? "   Flat Monthly Payment $: " + m(i.flatPayment) + "   Apply payments to principal: " + (i.applyToPrincipal ? "on" : "off") : "")].join("\n");
}

// A multifamily / commercial offer as an Auto Pre-LOI (the same "Auto Pre-LOI Before Contact" tab the residential deals go to), with every variable of the offer kept: the listing, the NOI and where it came from, the researched cap-rate range and
// what the asking price implies against it, the value, the appraisal flag, the solver's structure (carry, seller cash, LTV, balloon, seller payment, cash flow, DSCR, reserves, fee), the broker, and the links to the offer calculators
// (the LOI generator, and the Stack Method calculator's Share link). `x` = the result of scrCommercialPrice; `extra` = { listingUrl, brokerName, brokerPhone, brokerEmail, brokerage, noiSource, capRuns, capRuns text, calcLink, calcResults, capRange: {low, high} }.
function scrCommercialPreLoi(c, x, extra) {
  extra = extra || {}; const brokerEmails = (() => { const seen = {}, out = []; [extra.brokerEmail].concat(Array.isArray(extra.brokerEmails) ? extra.brokerEmails : String(extra.brokerEmails || "").split(/[,;\n]/)).forEach(e => { e = String(e || "").trim(); if (e && !seen[e.toLowerCase()]) { seen[e.toLowerCase()] = 1; out.push(e); } }); return out; })();
  const p = x.p, d = x.d, f = x.f, h = p.holdPlan || {}, ca = h.cashAtClose || {}, ar = h.appraisalRisk || null;
  const askCap = x.noi && c.price ? Math.round(x.noi / c.price * 10000) / 100 : 0, capLo = Number(extra.capLow) || null, capHi = Number(extra.capHigh) || null;
  const vars = { property: { address: c.address, units: c.units || 0, type: c.type || "", subtype: c.subtype || "", yearBuilt: c.yearBuilt || "", sqft: c.sqft || 0, askingPrice: c.price || 0, listingUrl: extra.listingUrl || "", brokerage: extra.brokerage || c.brokerage || "" },
    broker: { name: extra.brokerName || "", phone: extra.brokerPhone || "", email: extra.brokerEmail || "", allEmails: brokerEmails.join(", ") },
    income: { noiAnnual: x.noi, noiSource: extra.noiSource || "", listingCapRate: c.capRate || 0 },
    valuation: { capLow: capLo, capHigh: capHi, capMid: x.capMid, capRuns: extra.capRuns || 1, capRunsDetail: extra.capRunsDetail || "", valueMiddle: x.value, appraisalNeeded: x.appraisalNeeded || 0, capRateValue: x.capValue, aiValue: x.aiValue || 0, valueBasis: x.valueBasis, aiCheck: extra.aiValue || null, valueHighSide: f.valueHigh || x.value, askingCapRate: askCap, capNeeded: ar ? Math.round(ar.capNeed * 100) / 100 : (capHi ? Math.round(capHi * (1 - SCR.HOLD.CAP_TOLERANCE) * 100) / 100 : null), appraisalLikelyLow: !!ar, appraisalUnderPct: ar ? Math.round(ar.underPct * 10) / 10 : 0 },
    offer: { qualifies: p.qualifies, why: p.why || [], structure: h.structure || "", carryPrice: p.carryOffer, sellerCashAtClosing: p.carryDown, sellerCashPct: p.carryOffer ? Math.round(p.carryDown / p.carryOffer * 1000) / 10 : 0, balloonYears: p.months / 12, noteRatePct: (p.noteRate || 0) * 100,
      sellerMonthlyPayment: Math.round(h.sellerPay || 0), sellerPaymentPctOfPriceYear: Math.round((h.payPct || 0) * 10000) / 100, dscrLoan: Math.round(h.seniorLoan || 0), ltvOnValue: Math.round((p.ltv || 0) * 1000) / 10, dscrLoanPayment: Math.round(h.seniorPmt || 0),
      cashFlowMonthly: Math.round(h.cashflow || 0), cashFlowNeeded: Math.round(h.cfNeed || 0), dscr: h.dscr, buyerReserveMonths: Math.round((ca.buyerMonths || 0) * 10) / 10, buyerCashBack: Math.round(ca.buyer || 0), yourFee: Math.round(ca.wholesaler || 0), feeFormula: Math.round(ca.fee || 0),
      agentCommission: p.agentFee || null, buyer: SCR.cfg.buyer ? SCR.cfg.buyer.buyer_company : "(the usual)" },
    links: { loiGenerator: x.loi, stackCalculatorShare: extra.calcLink || "", stackCalculatorResults: extra.calcResults || null, stackCalculatorShareAtAsking: extra.calcLinkAsking || "", stackCalculatorResultsAtAsking: extra.calcResultsAsking || null }, rules: { logicVersion: SCR.LOGIC_VERSION, capTolerance: SCR.HOLD.CAP_TOLERANCE, appraisalTolerance: SCR.HOLD.APPRAISAL_TOLERANCE, reserveMinMonths: SCR.HOLD.RESERVE_MIN_MONTHS, payDecentPct: SCR.HOLD.PAY_DECENT_PCT } };
  const resumeBase = scrAnswers(d, f, p);
  const a = Object.assign(resumeBase, { assetType: "Commercial Property", assetSubtype: "Multifamily", units: String(c.units || ""), sourceLink: extra.listingUrl || "", preLoiStrategy: "Buy & hold (multifamily / commercial, in-place NOI)",
    askingPrice: String(c.price || ""), priceSought: String(c.price || ""), yearBuilt: String(c.yearBuilt || ""), sqft: String(c.sqft || ""), arv: String(x.appraisalNeeded || x.value), rehabEstimate: "0",
    priceReasoning: `Listed at ${scrMoney(c.price)}. Valued at ${scrMoney(x.value)} = NOI ${scrMoney(x.noi)} / the middle ${x.capMid}% cap rate (research range ${capLo}% to ${capHi}%, ${extra.capRuns || 1} run(s)); the asking price implies ${askCap}%.${x.appraisalNeeded ? ` The offer works at any appraisal from ${scrMoney(x.appraisalNeeded)} up${x.appraisalNeeded < c.price ? " (below the asking price)" : ""}; the LOI and the calculator use that.` : ""}`,
    sellerContactName: extra.brokerName || "", sellerContactPhone: extra.brokerPhone || "", sellerContactEmail: extra.brokerEmail || "", sellerContactEmailsAll: brokerEmails.join(", "), contactRole: "Realtor / listing agent", commercialJson: JSON.stringify(vars), calcShareLink: extra.calcLink || "", calcShareLinkAtAsking: extra.calcLinkAsking || "" });
  if (extra.doc) Object.assign(a, { docUrl: extra.doc.docUrl || "", pdfPath: extra.doc.pdfPath || "", gmailDraftStatus: extra.doc.draftStatus || "", draftTo: extra.doc.draftTo || "" });       // written back once the Doc and the draft exist
  const m = n => Number(n || 0).toLocaleString("en-US"), money = n => "$" + m(Math.round(n || 0)), ai = extra.aiValue && extra.aiValue.found ? extra.aiValue : null, ci = scrCalcInputs(d, p);
  const calcRes = r => r ? `carry payment $${r.carryPayment || "?"}/mo, DSCR payment $${r.dscrPayment || "?"}/mo, net CF day 1 $${r.netCfDay1 || "?"}/mo, buyer reserves $${r.buyerReserves || "?"}, verdict: ${r.verdict || "?"}` : "";
  const T = [`PRE-LOI (multifamily, not contacted, not submitted): ${c.address}`, "",
    "DEAL", `Asking ${money(c.price)} | ${c.units} units | ${c.type || ""} / ${c.subtype || ""} | built ${c.yearBuilt || "?"} | ${m(c.sqft)} sq ft`, `Listing: ${extra.listingUrl || "?"}`,
    `Broker: ${extra.brokerName || "?"} | ${extra.brokerPhone || "?"} | ${extra.brokerEmail || "?"}${brokerEmails.length > 1 ? " (all emails: " + brokerEmails.join(", ") + ")" : ""} | ${vars.property.brokerage}`, "",
    "VALUE", `NOI ${money(x.noi)}/yr (${extra.noiSource || "?"}) | listing cap rate ${c.capRate || "?"}%`,
    `Cap-rate research (${extra.capRuns || 1} runs, median): ${capLo}% to ${capHi}%, middle ${x.capMid}% -> cap-rate value ${money(x.capValue)}${extra.capRunsDetail ? "   [" + extra.capRunsDetail + "]" : ""}`,
    ai ? `Google AI value check: ${money(ai.value_low)} to ${money(ai.value_high)} (middle ${money(ai.value_mid)}) | renovation ${money(ai.renovation_low)} to ${money(ai.renovation_high)} | per unit ${money(ai.ppu_low)} to ${money(ai.ppu_high)} | cap ${ai.cap_low}% to ${ai.cap_high}% | submarket ${ai.submarket}` : "Google AI value check: none",
    `APPRAISED VALUE USED: ${money(x.appraisalNeeded || x.value)} (${x.appraisalNeeded ? `the lowest appraisal this offer needs to work${x.appraisalNeeded < c.price ? ", below the asking price" : ""}; the researched value is ${money(x.value)}, ${x.valueBasis}` : x.valueBasis})`, `Asking price implies a ${askCap}% cap rate; needs ${vars.valuation.capNeeded}% (within ${SCR.HOLD.CAP_TOLERANCE * 100}% of the highest researched cap rate)${ar ? `; the appraisal is likely to come in low (${vars.valuation.appraisalUnderPct}% under asking): the LOI is subject to a satisfactory appraisal` : ""}`, "",
    "OFFER", `Price ${money(p.carryOffer)} | seller cash at closing ${money(p.carryDown)} (${vars.offer.sellerCashPct}%) | seller financing ${money(p.carryOffer - p.carryDown)} | balloon ${p.months / 12} yrs | ${h.structure === "io" ? "interest only at " + (p.noteRate * 100) + "%" : "principal only (0%)"} | 2nd position`,
    `Seller monthly payment ${money(h.sellerPay)} (${vars.offer.sellerPaymentPctOfPriceYear}% of the price a year) | agent commission ${p.agentFee && p.agentFee.pct ? p.agentFee.pct + "% paid by the buyer" : "none"} | buyer ${vars.offer.buyer}`,
    `DSCR loan ${money(h.seniorLoan)} (${vars.offer.ltvOnValue}% of value) | loan payment ${money(h.seniorPmt)}/mo | cash flow ${money(h.cashflow)}/mo (needs ${money(h.cfNeed)}) | DSCR ${(h.dscr || 0).toFixed(2)} | buyer reserves ${vars.offer.buyerReserveMonths} months | your fee ${money(ca.wholesaler)} (formula ${money(ca.fee)})`, ""];
  if (ci) { T.push("STACK METHOD CALCULATOR INPUTS (copy and paste, appraised value as the likely appraisal)", scrCalcInputsText(ci), ""); }
  T.push("LINKS", `Stack calculator, likely appraisal ${money(x.appraisalNeeded || x.value)}${x.appraisalNeeded ? " (the lowest the offer needs)" : ""}: ${extra.calcLink || "(not made)"}`, extra.calcResults ? "   results: " + calcRes(extra.calcResults) : "",
    `Stack calculator, appraises at asking ${money(c.price)}: ${extra.calcLinkAsking || "(not made)"}`, extra.calcResultsAsking ? "   results: " + calcRes(extra.calcResultsAsking) : "", `LOI generator: ${x.loi}`, extra.doc ? `Google Doc: ${extra.doc.docUrl || "?"}   PDF: ${extra.doc.pdfPath || "?"}   Gmail draft: ${extra.doc.draftStatus || "?"} to ${extra.doc.draftTo || "?"}` : "");
  const notes = T.filter(l => l !== undefined && l !== null).join("\n");
  a.preLoiNotes = notes; a.loiUrl = x.loi;
  return { a, notes, vars };
}

async function scrSaveCommercialPreLoi(c, o, extra) {
  const x = scrCommercialPrice(c, o); if (!x.ready) return { ok: false, error: x.why || "not priced" };
  const b = scrCommercialPreLoi(c, x, Object.assign({ capLow: o.capLow, capHigh: o.capHigh }, extra || {}));
  const r = await api("adminSavePreLoi", { token: sessionToken, email: SCR.AGENT_EMAIL, crmId: (extra && extra.crmId) || "", stepIndex: 19, answers: b.a });
  return r && r.ok ? { ok: true, crmId: r.crmId, vars: b.vars } : { ok: false, error: (r && r.error) || "could not save" };
}

// Cap-rate valuation + the offer. The value is NOI / the middle of the cap-rate range Google AI gives for the same kind of property; it is both the ARV and the as-is value
// (a rent-ready building has no rehab). Then the buy & hold solver prices the seller carryback with the listing NOI instead of rent x expenses.
function scrCommercialPrice(c, o) {
  o = o || {};
  const capMid = ((Number(o.capLow) || 0) + (Number(o.capHigh) || Number(o.capLow) || 0)) / 2 || c.capRate || 0;
  const noi = Number(o.noi) || c.noi || 0;
  if (!noi || !capMid) return { ready: false, why: !noi ? "no NOI" : "no cap rate" };
  const capValue = Math.round(noi / (capMid / 100) / 1000) * 1000;
  // The appraised value: the cap-rate value (NOI / the middle researched cap rate), averaged with Google AI's value check (submarket, comparable sales, renovation from the photos) when it found one that is within 35% of it
  // (a wild answer is ignored and said so). The 20% cap-rate test of the asking price stays on the cap-rate range.
  const ai = Number(o.aiValue) || 0, aiOk = ai > 0 && ai >= capValue * 0.65 && ai <= capValue * 1.35 && o.useAi !== false;
  const value = aiOk ? Math.round((capValue + ai) / 2 / 1000) * 1000 : capValue, valueBasis = aiOk ? "the cap-rate value and Google AI's value averaged" : (ai > 0 ? "cap rate only (the Google AI value was too far from it to use)" : "cap rate only");
  const capLo = Math.min(Number(o.capLow) || Infinity, Number(o.capHigh) || Infinity), valueHigh = Math.max(value, isFinite(capLo) && capLo > 0 ? Math.round(noi / (capLo / 100) / 1000) * 1000 : value);       // the high side of the range
  const d = { address: c.address, street: c.street, city: c.city, state: c.state, zip: c.zip, price: c.price || 0, sqft: c.sqft || 0, units: c.units || 0 };
  const f = { pwEquityPct: o.equityPct === undefined || o.equityPct === "" || o.equityPct === null ? 100 : Number(o.equityPct), arvLow: value, arvHigh: value, valueHigh, capHigh: Math.max(Number(o.capLow) || 0, Number(o.capHigh) || 0) || capMid, capLow: isFinite(capLo) ? capLo : capMid, noiAnnual: noi, rentLtr: 0, rehab: 0 };
  const keep = { asset: SCR.cfg.asset, strategy: SCR.cfg.strategy };
  SCR.cfg.asset = "sf"; SCR.cfg.strategy = "hold";
  try {
    const p = scrPrice(d, f);
    if (!p.ready) return { ready: false, why: "the solver could not price it", p };
    const loi = scrLoiLink(d, p, { prop_type: c.isMultifamily ? "multifamily" : "commercial", units: c.units || 1, sqft: c.sqft || "", noi_direct: Math.round(noi), cap_rate: Math.round(capMid * 100) / 100, res_rent: "" });
    const appraisalNeeded = (p.holdPlan && p.holdPlan.appraisalNeeded) || 0;       // the lowest appraisal this offer works at (0 = the researched value is already what it needs)
    return { ready: true, p, d, f, value, appraisalNeeded, capValue, aiValue: ai, valueBasis, capMid, noi, loi, equityChecked: !(o.equityPct === undefined || o.equityPct === "" || o.equityPct === null) };
  } finally { SCR.cfg.asset = keep.asset; SCR.cfg.strategy = keep.strategy; }
}

// Propwire: the bookmarklet's JSON, or the raw text of the property page (select all, copy)
function scrParsePropwireText(t) {
  const g = r => { const m = t.match(r); return m ? m[1] : ""; };
  return { src: "propwire", address: g(/^\s*([^\n]+)\n\s*[A-Za-z .]+, [A-Z]{2} \d{5}/m),
    value: g(/\$([\d,]+)\s*\n\s*Estimated Property Value/), mortgage: g(/\$([\d,]+)\s*\n\s*Est\. Mortgage Balance/),
    equityAmt: g(/\$([\d,]+)\s*\n\s*Est\. Equity/), equityPct: g(/(\d+(?:\.\d+)?)%\s*\n\s*Equity/),
    lastSold: g(/Last sold ([A-Za-z]+ \d+, \d{4})/), owner: g(/Owner Name\s*\n\s*([^\n]+)/),
    yearBuilt: g(/Year Built\s*[:\n]?\s*(1[89]\d\d|20\d\d)/i) || g(/(1[89]\d\d|20\d\d)\s*\n\s*Year Built/i),
    tags: ["Free & Clear", "High Equity", "Absentee Owners", "Tired Landlords", "Vacant", "Pre-Foreclosure", "Tax Delinquent", "Out-of-State Owners", "Senior Owner"]
      .filter(x => t.replace(/Tax Delinquent\?/g, "").indexOf(x) > -1), url: "" };
}

function scrApplyPropwire(text, msgId = "scr-msg-pw") {
  let o = null; try { o = JSON.parse(text); } catch (e) {}
  if (!o || o.src !== "propwire") o = scrParsePropwireText(text);
  if (o.equityPct === "" && !o.value) { scrMsg(msgId, "Couldn't find Propwire equity or value. Open the property's detail page, then copy with the bookmarklet (or select all and copy) and paste again.", false); return false; }
  const d = SCR.sel.d, same = !o.address || scrNorm(o.address).includes(scrNorm(d.street).split(" ").slice(0, 2).join(" "));
  if (o.equityPct !== "") scrSet("scr-pw-eq", scrNumOf(o.equityPct));
  if (o.value) scrSet("scr-pw-val", scrNumOf(o.value));
  if (o.mortgage !== "") scrSet("scr-pw-mort", scrNumOf(o.mortgage));
  if (o.owner) scrSet("scr-owner", o.owner);
  const yr = scrYear(o.yearBuilt);
  if (yr && !d.year) { scrSet("scr-year", yr); scrRenderTable(); }        // the CSV had no year built: Propwire fills it in
  else if (yr && d.year !== yr) scrMsg("scr-msg-year", `Propwire says ${yr}; the list says ${d.year}. Kept ${d.year}.`, false);
  scrSet("scr-pw-notes", [o.tags && o.tags.length ? o.tags.join(", ") : "", o.lastSold ? "Last sold " + o.lastSold : "", o.url].filter(Boolean).join(" | "));
  scrMsg(msgId, `Parsed: ${o.equityPct !== "" ? o.equityPct + "% equity" : "value " + o.value}${yr ? ", built " + yr : ", year built not found"}.${same ? "" : " WARNING: Propwire address (" + o.address + ") doesn't look like " + d.street + "."}`, same);
  return true;
}

// "Fill from clipboard": works out which kind of data is on the clipboard and drops it in its box + parses it
async function scrFillFromClipboard() {
  const msg = t => scrMsg("scr-fill-msg", t);
  let t = "";
  try { t = (await navigator.clipboard.readText()).trim(); } catch (e) { msg("Couldn't read the clipboard. Allow clipboard access, or paste into the boxes below and press Parse."); return; }
  if (!t) { msg("Clipboard is empty."); return; }
  const into = (id) => { const el = document.getElementById(id); if (el) el.value = t; };
  let o = null; try { o = JSON.parse(t); } catch (e) {}
  if ((o && o.src === "propwire") || /Estimated Property Value/.test(t)) { into("scr-in-pw"); scrApplyPropwire(t); msg("Clipboard looked like Propwire data."); }
  else if (/COMPS SUMMARY|ARV (RANGE|ESTIMATE)|AS-IS VALUE/i.test(t)) { into("scr-in-comps"); scrApplyComps(t); msg("Clipboard looked like Google AI comps."); }
  else if (SCR.cfg.asset !== "land" && scrBestRehab(t)) { into("scr-in-rehab"); scrApplyRehab(t); msg("Clipboard looked like a Google AI rehab answer."); }
  else msg("Clipboard doesn't look like Propwire or Google AI data.");
}

/* ---------- UI ---------- */
function scrOrder() {
  return SCR.rows.map(d => ({ d, s: scrStage1(d) })).sort((a, b) => (b.s.ok - a.s.ok) || ((b.d.dom || 0) - (a.d.dom || 0)));
}

// No Propwire equity shown (or not enough equity): mark the deal skipped and open the next one in line.
function scrSkipToNext(reason) {
  const cur = SCR.sel && SCR.sel.d;
  if (cur) cur.skipped = reason;
  const next = scrOrder().find(x => x.s.ok);
  scrRenderTable();
  const panel = document.getElementById("scr-prepare");
  if (next) scrPrepare(next.d.id);
  else { panel.hidden = false; panel.innerHTML = `<p class="small-muted">No more deals to review in this list.</p>`; }
}

function scrRenderTable() {
  const box = document.getElementById("scr-results");
  if (!SCR.rows.length) { box.innerHTML = ""; return; }
  const st = SCR.rows.map(d => ({ d, s: scrStage1(d) }));
  const pass = st.filter(x => x.s.ok), skip = st.length - pass.length;
  const sorted = scrOrder();
  box.innerHTML = `${SCR.flash ? `<p class="small-muted" style="color:#166534;">${escapeHtml(SCR.flash)}</p>` : ""}<p class="small-muted"><strong>${pass.length}</strong> of ${st.length} pass days on market + property type; ${skip} skipped.${(n => n ? ` ${n} have no year built in the list: Propwire fills it in when you prepare each one.` : "")(pass.filter(x => !x.d.year).length)}</p>
    <table class="crm-table"><thead><tr><th>Address</th><th>Type</th><th>List</th><th>Days</th><th>Built</th><th>$/sf</th><th>Screen</th><th></th></tr></thead><tbody>
    ${sorted.map(({ d, s }) => `<tr style="cursor:default; ${s.ok ? "" : "opacity:.5"}">
      <td>${escapeHtml(d.street)}<br><span class="small-muted">${escapeHtml(d.city)}, ${escapeHtml(d.state)} ${escapeHtml(d.zip)}</span></td>
      <td>${escapeHtml(d.type || "")}</td><td>${d.price ? scrMoney(d.price) : "—"}</td><td>${d.dom ?? "?"}</td><td>${d.year || "?"}</td>
      <td>${d.price && d.sqft ? "$" + Math.round(d.price / d.sqft) : "—"}</td>
      <td>${s.ok ? `<span style="color:#065f46">Pass${s.note ? " — " + s.note : ""}</span>` : `<span class="small-muted">${escapeHtml(s.why)}</span>`}</td>
      <td>${s.ok ? `<button type="button" class="btn primary" data-scr-prep="${d.id}">Prepare</button>` : ""}</td></tr>`).join("")}
    </tbody></table>`;
  box.querySelectorAll("[data-scr-prep]").forEach(b => b.onclick = () => scrPrepare(Number(b.dataset.scrPrep)));
}

function scrPrepare(id) {
  const d = SCR.rows[id], land = SCR.cfg.asset === "land", hold = !land && SCR.cfg.strategy === "hold", noRehab = land || hold;
  SCR.sel = { d, f: { tier: "moderate" } };
  const panel = document.getElementById("scr-prepare");
  panel.hidden = false;
  panel.innerHTML = `<div class="card" style="margin-top:14px;">
    <h3 class="step-title" style="font-size:17px;">${escapeHtml(d.address)}</h3>
    <p class="small-muted">List ${d.price ? scrMoney(d.price) : "?"} · ${d.dom ?? "?"} days on market · built ${d.year || "?"}${d.sqft ? " · " + d.sqft.toLocaleString() + " sq ft" : ""}${d.lot && land ? " · " + d.lot.toLocaleString() + " sq ft lot" : ""}</p>
    <p class="small-muted" style="margin:0 0 6px;"><strong>Step 1: Propwire equity and year built.</strong> Comps and rehab only come after the equity check passes.</p>
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:6px; align-items:center;">
      <a class="btn secondary" target="_blank" rel="noopener" href="https://propwire.com/search">1. Open Propwire</a>
      <button type="button" class="btn primary" id="scr-fill">Fill from clipboard</button>
    </div>
    <p id="scr-fill-msg" class="small-muted" style="margin:0 0 10px;">Open the property on Propwire, press the Propwire bookmarklet, then press Fill from clipboard.</p>
    <div style="margin:10px 0;">
      <label>Propwire (bookmarklet copy, or select-all text from the property page)</label>
      <textarea id="scr-in-pw" rows="3" placeholder="Paste Propwire data"></textarea>
      <button type="button" class="btn primary" id="scr-in-pw-btn" style="margin-top:6px;">Parse Propwire</button>
      <span id="scr-msg-pw" class="small-muted" style="margin-left:8px;"></span>
    </div>
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px; margin:10px 0;">
      <div><label>Propwire equity % (if shown)</label><input type="number" id="scr-pw-eq"></div>
      <div><label>Propwire est. value</label><input type="number" id="scr-pw-val"></div>
      <div><label>Open mortgage balance (0 = free &amp; clear)</label><input type="number" id="scr-pw-mort"></div>
      <div><label>Year built${d.year ? "" : " (not in the list)"}</label><input type="number" id="scr-year" value="${escapeHtml(d.year || "")}" placeholder="from Propwire"><span id="scr-msg-year" class="small-muted"></span></div>
      <div><label>Owner name</label><input type="text" id="scr-owner"></div>
    </div>
    <label>Propwire / other notes</label><textarea id="scr-pw-notes" rows="2"></textarea>
    <p class="small-muted" style="margin:10px 0 4px;"><strong>Who you will contact</strong> (listing agent for on-market deals, or the owner)</p>
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px; margin:0 0 10px;">
      <div><label>Contact is the</label><select id="scr-role"><option value="realtor" selected>Realtor / listing agent</option><option value="seller">Owner / seller</option></select></div>
      <div><label>Contact name</label><input type="text" id="scr-c-name"></div>
      <div><label>Contact phone</label><input type="tel" id="scr-c-phone"></div>
      <div><label>Contact email</label><input type="email" id="scr-c-email"></div>
    </div>
    <p id="scr-msg-contact" class="small-muted" style="margin:0 0 6px;"></p>
    <div id="scr-gate" style="margin:10px 0;"></div>
    <div id="scr-after" hidden>
    <p class="small-muted" style="margin:0 0 6px;"><strong>Step 2: comps${noRehab ? "" : " and rehab"}.</strong></p>
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:6px; align-items:center;">
      <button type="button" class="btn secondary" id="scr-ask-comps">2. Ask Google AI: ${land ? "land comps" : "ARV comps"}</button>
      ${noRehab ? "" : `<button type="button" class="btn secondary" id="scr-ask-rehab">3. Ask Google AI: rehab</button>`}
    </div>
    <div style="display:flex; gap:12px; flex-wrap:wrap; margin-bottom:6px;">
      <button type="button" class="link-btn" id="scr-copy-comps">Copy comps prompt</button>
      ${noRehab ? "" : `<button type="button" class="link-btn" id="scr-copy-rehab">Copy rehab prompt</button>`}
    </div>
    <details style="margin-bottom:8px;"><summary class="small-muted" style="cursor:pointer;">Show the exact prompts</summary>
      <p class="small-muted" style="margin:6px 0 2px;"><strong>Comps</strong></p><pre id="scr-show-comps" class="small-muted" style="white-space:pre-wrap;max-height:160px;overflow:auto;"></pre>
      ${noRehab ? "" : `<p class="small-muted" style="margin:6px 0 2px;"><strong>Rehab</strong> (uses the middle of the ARV range once it is filled in)</p><pre id="scr-show-rehab" class="small-muted" style="white-space:pre-wrap;"></pre>`}
    </details>
    <div style="margin:10px 0;">
      <label>Google AI: ARV comps answer</label>
      <textarea id="scr-in-comps" rows="3" placeholder="Paste the full answer, including ---COMPS SUMMARY---"></textarea>
      <button type="button" class="btn primary" id="scr-in-comps-btn" style="margin-top:6px;">Parse comps → ARV</button>
      <span id="scr-msg-comps" class="small-muted" style="margin-left:8px;"></span>
    </div>
    ${noRehab ? "" : `    <div style="margin:10px 0;">
      <label>Google AI: rehab answer</label>
      <textarea id="scr-in-rehab" rows="3" placeholder="Paste the full answer to the rehab prompt"></textarea>
      <button type="button" class="btn primary" id="scr-in-rehab-btn" style="margin-top:6px;">Parse rehab</button>
      <span id="scr-msg-rehab" class="small-muted" style="margin-left:8px;"></span>
    </div>
`}
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px; margin:10px 0;">
      <div><label>${land ? "As-is value low" : "ARV low"}</label><input type="number" id="scr-arv-low"></div>
      <div><label>${land ? "As-is value high" : "ARV high"}</label><input type="number" id="scr-arv-high"></div>
      ${hold ? `<div><label>Rent: long-term, per month</label><input type="number" id="scr-rent-ltr"></div>
      <div><label>Rent: short-term, gross per month</label><input type="number" id="scr-rent-str"></div>` : ""}
      ${noRehab ? "" : `<div><label>Rehab low (Google AI)</label><input type="number" id="scr-rehab-low"></div>
      <div><label>Rehab high (Google AI)</label><input type="number" id="scr-rehab-high"></div>
      <div><label>Rehab $ override (blank = middle of range, 0 = no rehab)</label><input type="number" id="scr-rehab"></div>
      <div><label>Rehab tier</label><select id="scr-tier"><option value="light">Light $25/sf</option><option value="moderate" selected>Moderate $40/sf</option><option value="heavy">Heavy $55/sf</option><option value="gut">Gut $75/sf</option></select></div>`}
    </div>
    ${noRehab ? "" : `<label style="display:flex;gap:6px;align-items:center;"><input type="checkbox" id="scr-gut" style="width:auto;margin:0"> Full rehab / gut (24-month reserves and carry)</label>`}
    </div>
    <div id="scr-calc" style="margin-top:12px;"></div></div>`;
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  const read = () => {
    const v = i => Number((document.getElementById(i) || {}).value) || 0;
    SCR.sel.f = { arvLow: v("scr-arv-low"), arvHigh: v("scr-arv-high"), rehab: ((document.getElementById("scr-rehab") || {}).value || "") === "" ? null : Number(document.getElementById("scr-rehab").value),
      rentLtr: v("scr-rent-ltr"), rentStr: v("scr-rent-str"), rehabLow: v("scr-rehab-low"), rehabHigh: v("scr-rehab-high"),
      rehabAiText: SCR.sel.rehabAiText || "",
      tier: (document.getElementById("scr-tier") || {}).value, gut: !!(document.getElementById("scr-gut") || {}).checked,
      pwValue: v("scr-pw-val"), pwMortgage: v("scr-pw-mort"),
      pwMortgageSet: document.getElementById("scr-pw-mort").value !== "",
      pwEquityPct: document.getElementById("scr-pw-eq").value !== "" ? Number(document.getElementById("scr-pw-eq").value) : null, owner: document.getElementById("scr-owner").value.trim(),
      pwNotes: document.getElementById("scr-pw-notes").value.trim(),
      contactRole: document.getElementById("scr-role").value, contactName: document.getElementById("scr-c-name").value.trim(),
      contactPhone: document.getElementById("scr-c-phone").value.trim(), contactEmail: document.getElementById("scr-c-email").value.trim() };
    const ph = SCR.sel.f.contactPhone && typeof blockedPhoneReason === "function" ? blockedPhoneReason(SCR.sel.f.contactPhone) : "";
    scrMsg("scr-msg-contact", ph, false);
    const yr = scrYear(document.getElementById("scr-year").value);
    if (yr !== d.year) { d.year = yr; scrRenderTable(); }
    scrRenderGate();
    scrRenderCalc();
  };
  panel.querySelectorAll("input,select,textarea").forEach(el => el.addEventListener("input", read));
  document.getElementById("scr-fill").onclick = scrFillFromClipboard;
  document.getElementById("scr-ask-comps").onclick = () => {
    const fit = scrAskGoogleAi(scrCompsPrompt(d));
    document.getElementById("scr-fill-msg").textContent = fit ? "Comps prompt copied and opened in Google AI. When the answer finishes, press the Google AI bookmarklet, then Fill from clipboard."
      : "Comps prompt copied. Google AI opened without it (too long for the link): paste it in, then use the bookmarklet and Fill from clipboard.";
  };
  const curArvMid = () => { const f = SCR.sel.f || {}; return f.arvLow && f.arvHigh ? scrRound((f.arvLow + f.arvHigh) / 2) : (f.arvLow || f.arvHigh || 0); };
  const showPrompts = () => {
    document.getElementById("scr-show-comps").textContent = scrCompsPrompt(d);
    const sr = document.getElementById("scr-show-rehab"); if (sr) sr.textContent = scrRehabPrompt(d, curArvMid());
  };
  showPrompts(); panel.addEventListener("input", showPrompts);
  document.getElementById("scr-copy-comps").onclick = () => navigator.clipboard.writeText(scrCompsPrompt(d)).then(() => scrMsg("scr-fill-msg", "Comps prompt copied.", true));
  const copyRehab = document.getElementById("scr-copy-rehab");
  if (copyRehab) copyRehab.onclick = () => navigator.clipboard.writeText(scrRehabPrompt(d, curArvMid())).then(() => scrMsg("scr-fill-msg", curArvMid() ? "Rehab prompt copied (ARV " + scrMoney(curArvMid()) + ")." : "Rehab prompt copied without an ARV yet. Parse the comps first so it can include the ARV.", true));
  const askRehab = document.getElementById("scr-ask-rehab");
  if (askRehab) askRehab.onclick = () => {
    const f = SCR.sel.f || {}, arvMid = f.arvLow && f.arvHigh ? scrRound((f.arvLow + f.arvHigh) / 2) : (f.arvLow || f.arvHigh || 0);
    if (!arvMid) { document.getElementById("scr-fill-msg").textContent = "Fill the ARV from step 2 first: the rehab prompt asks about the repair needed to reach that ARV."; return; }
    scrAskGoogleAi(scrRehabPrompt(d, arvMid));
    document.getElementById("scr-fill-msg").textContent = `Rehab prompt (ARV ${scrMoney(arvMid)}) copied and opened in Google AI. Press the bookmarklet on the answer, then Fill from clipboard.`;
  };
  const wire = (box, fn, msgId) => { const btn = document.getElementById(box + "-btn"); if (!btn) return;
    btn.onclick = () => { const t = document.getElementById(box).value.trim(); if (!t) { scrMsg(msgId, "Paste the answer first.", false); return; } fn(t); }; };
  wire("scr-in-comps", scrApplyComps, "scr-msg-comps");
  wire("scr-in-rehab", scrApplyRehab, "scr-msg-rehab");
  wire("scr-in-pw", scrApplyPropwire, "scr-msg-pw");
  if (d.agentName || d.agentPhone || d.agentEmail) {          // from a pasted listing: the listing agent is who the offer goes to
    scrSet("scr-c-name", d.agentName || ""); scrSet("scr-c-phone", d.agentPhone || ""); scrSet("scr-c-email", d.agentEmail || "");
  }
  read();
}

// Step 1 gate: Propwire equity decides whether comps and rehab are worth doing at all.
function scrRenderGate() {
  const f = SCR.sel.f, d = SCR.sel.d, gate = document.getElementById("scr-gate"), after = document.getElementById("scr-after");
  if (!gate || !after) return;
  const ei = scrEquityInfo(f, { list: d.price }), eq = ei ? ei.pct : null, min = SCR.cfg.minOwnerEquityPct;
  const basis = ei && ei.mortgage !== null ? ` (mortgage ${scrMoney(ei.mortgage)} against ${ei.valueLabel} ${scrMoney(ei.value)}${ei.propwirePct !== null && ei.propwirePct > eq + 1 ? "; Propwire says " + ei.propwirePct.toFixed(0) + "% on its own, higher valuation" : ""})` : "";
  if (eq === null) { after.hidden = true; gate.innerHTML = `<div class="banner warn" style="text-align:left;">No Propwire equity yet. Enter the equity %, or the value and mortgage balance. If Propwire doesn't show equity, skip this one.</div><button type="button" class="btn secondary" id="scr-skip-gate" style="margin-top:6px;">Skip to next deal</button>`; document.getElementById("scr-skip-gate").onclick = () => scrSkipToNext("No Propwire equity shown"); return; }
  if (eq < min) { after.hidden = true; gate.innerHTML = `<div class="banner warn" style="text-align:left;">Owner equity ${eq.toFixed(0)}%${basis} is under ${min}%. No comps or rehab needed: skip it.</div><button type="button" class="btn primary" id="scr-skip-gate" style="margin-top:6px;">Skip to next deal</button>`; document.getElementById("scr-skip-gate").onclick = () => scrSkipToNext(`Owner equity ${eq.toFixed(0)}% < ${min}%`); return; }
  after.hidden = false;
  gate.innerHTML = `<div class="banner info" style="text-align:left;">Owner equity ${eq.toFixed(0)}%${basis} passes (${min}% minimum). Now comps${SCR.cfg.asset === "land" || SCR.cfg.strategy === "hold" ? "" : " and rehab"}.</div>`;
}

function scrRenderCalc() {
  const { d, f } = SCR.sel, box = document.getElementById("scr-calc");
  const p = scrPrice(d, f); SCR.sel.p = p;
  const skipBtn = (label) => `<button type="button" class="btn secondary" id="scr-skip">${label}</button>`;
  const wireSkip = (reason) => { const b = document.getElementById("scr-skip"); if (b) b.onclick = () => scrSkipToNext(reason); };
  if (p.noEquity || (p.lowEquity && !p.ready)) { box.innerHTML = ""; return; }      // the step 1 gate above says why
  if (!p.ready) { box.innerHTML = `<p class="small-muted">Enter an ARV range (or paste the Google AI response) to price the offers.</p>${skipBtn("Skip to next deal")}`; wireSkip("Skipped"); return; }
  const row = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
  box.innerHTML = `<div class="banner ${p.qualifies ? "info" : "warn"}" style="text-align:left;">${p.qualifies ? "Qualifies for an offer (owner equity " + p.ownerEquityPct.toFixed(0) + "%)." : "Does not qualify: " + escapeHtml(p.why.join("; ")) + ". Skip it rather than forcing a tight offer."}</div>
    <dl class="review-grid">
      ${row(p.land ? "As-is value (middle)" : "ARV (middle of range)", scrMoney(p.arvMid))}
      ${p.land ? "" : row("Rehab (" + p.rehabSource + ")", scrMoney(p.rehab)) + row("As-is", scrMoney(p.asIs)) + row("Hard Money Buyer MAO (10% down)", scrMoney(p.mao10)) + row("Hard Money Buyer MAO (20% down)", scrMoney(p.mao))}
      ${row("Strategy", SCR_STRAT_NAMES[p.strategy])}
      ${row(p.land ? "Cash offer (land)" : p.cashOnly ? "All-cash offer (double escrow)" : "Offer A: all cash", scrMoney(p.cashOffer))}
      ${p.cashOnly ? row("Cash offer plan", escapeHtml((p.cashNote ? p.cashNote + ". " : "") + "Bought for cash and resold through the buyer's own double escrow (not in the LOI). Spread to the Hard Money Buyer MAO (10% down): " + (p.spread === null ? "n/a" : scrMoney(p.spread)) + (p.cashPlan ? `. After closing costs ${scrMoney(p.cashPlan.closing)}: your fee ${scrMoney(p.cashPlan.wholesaler)} (formula ${scrMoney(p.cashPlan.fee)}), buyer cash back ${scrMoney(p.cashPlan.buyer)} = ${p.cashPlan.buyerMonths === null ? "n/a" : p.cashPlan.buyerMonths.toFixed(1)} months of reserve (minimum ${SCR.HOLD.RESERVE_MIN_MONTHS})` : ""))) : ""}
      ${p.dev ? row("Offer B: full asking price", `${scrMoney(p.carryOffer)}, $0 at closing, paid at sale or refinance within ${p.months} months${p.devNote ? " (" + escapeHtml(p.devNote) + ")" : ""}`) : ""}
      ${p.holdPlan ? row("Buy & hold structure", escapeHtml(scrHoldText(p))) : ""}
      ${p.holdPlan && p.holdPlan.rentKnown ? row("Net CF / mo", `${scrMoney(p.holdPlan.cashflow)} (minimum ${scrMoney(p.holdPlan.cfNeed)}) ${p.holdPlan.cfOk ? "✓" : "✗"}`) : ""}
      ${p.land || p.cashOnly ? "" : row("Offer B: seller carry", `${scrMoney(p.carryOffer)} (${scrMoney(p.carryDown)} down, ${p.months} mo${p.hold ? ", " + (p.noteRate ? p.noteRate * 100 + "% interest-only" : "principal-only, 0%") : ""})`) + row("Hard money loan (LTV solved)", `${scrMoney(p.hmLoan)} at ${(p.ltv * 100).toFixed(1)}% LTV → ${scrMoney(p.hmMonthly)}/mo${p.ltvNote ? " (" + escapeHtml(p.ltvNote) + ")" : ""}`) + row(`Reserves (${p.months} mo)`, scrMoney(p.reserves))}
      ${p.gutPlan ? row("Gut: cash back to buyer at close", `${scrMoney(p.gutPlan.cashBack)} = holding ${scrMoney(p.gutPlan.holding)} + cushion ${scrMoney(p.gutPlan.buffer)}`) + row("Gut: cash to seller at close", scrMoney(p.carryDown) + (p.gutPlan.shortfall ? ` (loan short by ${scrMoney(p.gutPlan.shortfall)})` : "")) : ""}
      ${p.profit ? row(`Buyer profit at ${p.profit.years}-yr balloon exit (Sale + CF)`, `${scrMoney(p.profit.sale)} vs ${scrMoney(p.profit.min)} minimum ${p.profit.ok ? "✓" : "✗"}`) : ""}
      ${p.ceiling ? row("Room to go up", `carry to ${scrMoney(p.ceiling.carry)} (${scrMoney(p.ceiling.down)} down), cash offer to ${scrMoney(p.ceiling.cash)}; buyer profit there ${scrMoney(p.ceiling.profit)} ${p.ceiling.ok ? "✓" : "✗"}`) : ""}
      ${p.priceNote ? row("Price adjusted", escapeHtml(p.priceNote)) : ""}
      ${p.modelCarry ? row("Carry offer: seller nets at close (est.)", scrMoney(p.modelCarry.sellerNet)) + row("Carry offer: buyer cash back (est.)", scrMoney(p.modelCarry.cashBack)) + row("Cash offer: seller nets (est.)", scrMoney(p.modelCash.sellerNet)) : ""}
      ${row("Offer vs list", p.offerToList === null ? "n/a" : p.offerToList.toFixed(0) + "%")}
      ${row("Owner equity", p.ownerEquityPct === null ? "enter Propwire value + mortgage" : p.ownerEquityPct.toFixed(0) + "%")}
    </dl>
    ${p.holdLog ? `<details style="margin-top:8px;"><summary class="small-muted" style="cursor:pointer;">Solver log (${p.holdLog.length} attempts)</summary><pre class="small-muted" style="white-space:pre-wrap;max-height:220px;overflow:auto;">${escapeHtml(scrLogLines(p))}</pre></details>` : ""}
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
      <button type="button" class="btn primary" id="scr-sent" title="Saves it, moves it into your CRM as Offer sent to cold lead, and opens the next deal. No email is sent.">LOI sent → CRM</button>
      <button type="button" class="btn secondary" id="scr-save">Save to Auto Pre-LOI Before Contact</button>
      <button type="button" class="btn secondary" id="scr-open-loi">Open LOI generator</button>
      <button type="button" class="btn secondary" id="scr-gmail">Draft in Gmail</button>
      <button type="button" class="btn secondary" id="scr-copy-notes">Copy notes</button>
      <button type="button" class="btn secondary" id="scr-skip">Skip to next deal</button>
    </div><p id="scr-msg" class="small-muted"></p>`;
  const build = () => {
    const a = scrAnswers(d, f, p), loi = scrLoiLink(d, p), resume = scrResumeLink(a);
    return { a, loi, resume, notes: scrNotes(d, f, p, loi, resume) };
  };
  const msg = t => { document.getElementById("scr-msg").textContent = t; };
  document.getElementById("scr-skip").onclick = () => scrSkipToNext(p.lowEquity ? `Owner equity ${p.ownerEquityPct.toFixed(0)}% < ${SCR.cfg.minOwnerEquityPct}%` : "Skipped");
  document.getElementById("scr-open-loi").onclick = () => window.open(build().loi, "_blank", "noopener");
  document.getElementById("scr-gmail").onclick = () => {
    const b = build(); let link = scrGmailLink(d, b.notes);
    if (link.length > 7500) { link = scrGmailLink(d, b.notes.replace(/- sendmyseller\.com resume link[^\n]*\n/, "- sendmyseller.com resume link: open this deal from the Auto Pre-LOI tab > Resume\n")); }
    window.open(link, "_blank", "noopener");
  };
  document.getElementById("scr-copy-notes").onclick = () => navigator.clipboard.writeText(build().notes).then(() => msg("Notes copied."));
  const savePreLoi = async (action = "save") => {
    scrLogDeal(d, f, p, action);
    const b = build(); b.a.preLoiNotes = b.notes; b.a.loiUrl = b.loi;
    if (SCR.sel.comps) { b.a.soldCompsJson = JSON.stringify(SCR.sel.comps.sold || []); b.a.activeCompsJson = JSON.stringify(SCR.sel.comps.active || []); }
    msg("Saving...");
    const r = await api("adminSavePreLoi", { token: sessionToken, email: SCR.AGENT_EMAIL, crmId: SCR.sel.crmId || "", stepIndex: 19, answers: b.a });
    if (!r.ok) { msg("Couldn't save: " + (r.error || "unknown error")); return false; }
    SCR.sel.crmId = r.crmId; msg("Saved to Auto Pre-LOI Before Contact. Nothing was submitted and no email was sent.");
    if (typeof loadPreLoi === "function") loadPreLoi();
    return true;
  };
  document.getElementById("scr-save").onclick = () => savePreLoi("save");
  // Press this after you have actually sent the LOI: it files the deal in your CRM as "Offer sent to cold lead" (no email) and opens the next deal.
  document.getElementById("scr-sent").onclick = async () => {
    const btn = document.getElementById("scr-sent"); btn.disabled = true;
    if (!(await savePreLoi("loi_sent"))) { btn.disabled = false; return; }
    const r = await markPreLoiSent(SCR.sel.crmId);
    if (!r.ok) { btn.disabled = false; msg("Saved, but couldn't move it to your CRM: " + (r.error || "unknown error")); return; }
    SCR.sel.crmId = "";
    SCR.flash = `Moved to your CRM as "Offer sent to cold lead" (no email sent): ${d.address}`;
    if (typeof loadPreLoi === "function") loadPreLoi();
    scrSkipToNext("LOI sent");
  };
}

const SCR_STRATS = { sf: [["flip", "Fix & flip"], ["hold", "Buy & hold"]], land: [["cash", "Land: cash offer"], ["dev", "New development"]] };

// Strategy buttons: houses are fix & flip or buy & hold (rehab $0); land is a plain cash offer or new development.
function scrRenderStrat() {
  const box = document.getElementById("scr-strat"), opts = SCR_STRATS[SCR.cfg.asset];
  if (!opts.some(o => o[0] === SCR.cfg.strategy)) SCR.cfg.strategy = opts[0][0];
  box.innerHTML = `<span class="small-muted">Strategy:</span> ` + opts.map(([k, label]) => `<button type="button" class="btn ${k === SCR.cfg.strategy ? "primary" : "secondary"}" data-scr-strat="${k}">${label}</button>`).join(" ");
  const logged = scrLogStore().length;
  box.insertAdjacentHTML("beforeend", ` <span class="small-muted" style="margin-left:10px;">Buy & hold solver log: ${logged} deal${logged === 1 ? "" : "s"}</span>
    <button type="button" class="link-btn" id="scr-log-copy">Copy log</button> <button type="button" class="link-btn" id="scr-log-dl">Download log</button>`);
  box.querySelectorAll("[data-scr-strat]").forEach(b => b.onclick = () => {
    SCR.cfg.strategy = b.dataset.scrStrat; document.getElementById("scr-prepare").hidden = true; scrRenderStrat(); scrRenderTable();
  });
  document.getElementById("scr-log-copy").onclick = () => navigator.clipboard.writeText(scrLogExport()).then(() => scrMsg("scr-fill-msg", "Solver log copied. Paste it to Claude to tune the rules.", true), () => {});
  document.getElementById("scr-log-dl").onclick = () => {
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([scrLogExport()], { type: "application/json" }));
    a.download = "buy-and-hold-solver-log-" + scrLocalDate(0) + ".json"; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
}

function scrMount() {
  const host = document.getElementById("preloi-panel");
  if (!host || document.getElementById("scr-card")) return;
  const card = document.createElement("div");
  card.className = "card"; card.id = "scr-card"; card.style.marginBottom = "16px";
  card.innerHTML = `<h3 class="step-title" style="font-size:18px;">Screen a list of active MLS deals</h3>
    <p class="small-muted">Upload a Redfin "Download All" CSV (or a plain list of addresses). Deals are screened on days on market and property type. For each one you check Propwire first (owner equity, 80%+ by default, is the only qualifier; no equity shown means skip) and Propwire also fills in any year built the list is missing. Only deals that pass the equity check get comps and rehab. Pick a strategy first: houses are Fix & flip or Buy & hold (rehab $0, rent-tested seller note); land is a Cash offer or New development (cash, or full asking price paid at sale/refinance within 2 years). Offer price vs list doesn't matter.</p>
    <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:8px;">
      <div><label>Asset class</label><select id="scr-asset"><option value="sf">Single family (dual offer)</option><option value="land">Land (cash offer)</option></select></div>
      <div><label>Min days on market</label><input type="number" id="scr-min-dom" value="180"></div>
      <div><label>Offer type</label><select id="scr-offer-mode"><option value="carry">Seller carryback only</option><option value="dual">Dual: carryback + cash</option><option value="cash">All cash only (double escrow)</option></select></div>
      <div><label>Min owner equity %</label><input type="number" id="scr-min-eq" value="80"></div>
      <div><label title="Pays an agent commission at closing, paid by the buyer on top of the seller's cash. Optional: if the deal only fails because of it, the offer is made without it.">Agent commission paid by buyer</label><label style="display:flex;gap:6px;align-items:center;font-weight:400"><input type="checkbox" id="scr-agent-fee" style="width:auto"> pay <input type="number" id="scr-agent-pct" value="2.5" min="0.5" max="10" step="0.25" style="width:70px">%</label></div>
      <div><label title="Blank = automatic (the usual rules). A number asks for that seller down payment on a FIX & FLIP offer as a % of the full purchase price: the offer starts there and comes down only as far as the other rules force.">Flip: seller down payment % (blank = auto)</label><input type="number" id="scr-down-flip" min="5" max="90" step="1" placeholder="auto"></div>
      <div><label title="Blank = automatic (the usual rules). A number asks for that seller down payment on a BUY & HOLD offer as a % of the full purchase price: the offer starts there and comes down only as far as the other rules force.">Hold: seller down payment % (blank = auto)</label><input type="number" id="scr-down-hold" min="5" max="90" step="1" placeholder="auto"></div>
      <div><label>Default city (if the list has none)</label><input type="text" id="scr-def-city" placeholder="Tucson"></div>
      <div><label>Default state</label><input type="text" id="scr-def-state" maxlength="2" placeholder="AZ" style="text-transform:uppercase"></div>
      <div><label>Default ZIP (optional)</label><input type="text" id="scr-def-zip" maxlength="5" placeholder="85701"></div>
    </div>
    <div id="scr-strat" style="margin-top:10px; display:flex; gap:8px; flex-wrap:wrap; align-items:center;"></div>
    <p class="small-muted" style="margin:10px 0 0;">One-press helpers: drag these to your bookmarks bar, then press them on the matching page.
      <a class="btn secondary" id="scr-bm-pw" style="cursor:grab;padding:4px 10px;">Copy Propwire equity</a>
      <a class="btn secondary" id="scr-bm-g" style="cursor:grab;padding:4px 10px;">Copy Google AI comps</a></p>
    <input type="file" id="scr-file" accept=".csv,.txt" style="margin-top:10px;">
    <details open style="margin-top:10px;" id="scr-paste-wrap"><summary class="small-muted" style="cursor:pointer;">Or add ONE listing by pasting its page (Ctrl+A, Ctrl+C on the Redfin / Zillow page)</summary>
      <textarea id="scr-paste-listing" rows="4" placeholder="Paste the whole listing page text here"></textarea>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px;">
        <input type="text" id="scr-paste-url" placeholder="Listing link (optional)" style="flex:1;min-width:220px;margin:0;">
        <input type="text" id="scr-paste-days" placeholder="Days on market (if not in the text)" style="width:200px;margin:0;">
        <button type="button" class="btn secondary" id="scr-paste-add">Add this listing</button><span id="scr-paste-msg" class="small-muted"></span>
      </div></details>
    <div id="scr-results" style="margin-top:10px;"></div><div id="scr-prepare" hidden></div>`;
  host.insertBefore(card, host.firstChild);
  document.getElementById("scr-bm-pw").setAttribute("href", scrBmHref(SCR_BM_PROPWIRE));
  document.getElementById("scr-bm-g").setAttribute("href", scrBmHref(SCR_BM_GOOGLE));
  [["scr-bm-pw", "Copy Propwire equity"], ["scr-bm-g", "Copy Google AI comps"]].forEach(([id, label]) => {
    document.getElementById(id).addEventListener("click", e => { e.preventDefault(); alert("Drag \"" + label + "\" up to your bookmarks bar instead of clicking it here."); });
  });
  const sync = () => {
    SCR.cfg.asset = document.getElementById("scr-asset").value;
    { const om = document.getElementById("scr-offer-mode").value; SCR.cfg.offerMode = om === "dual" || om === "cash" ? om : "carry"; }
    scrRenderStrat();
    SCR.cfg.minDom = Number(document.getElementById("scr-min-dom").value) || 0;
    SCR.cfg.minOwnerEquityPct = Number(document.getElementById("scr-min-eq").value) || 0;
    SCR.cfg.downTargetFlipPct = Number(document.getElementById("scr-down-flip").value) || 0;
    SCR.cfg.agentFeePct = document.getElementById("scr-agent-fee").checked ? (Number(document.getElementById("scr-agent-pct").value) || 2.5) : 0;
    SCR.cfg.downTargetHoldPct = Number(document.getElementById("scr-down-hold").value) || 0;
    SCR.cfg.defCity = document.getElementById("scr-def-city").value.trim();
    SCR.cfg.defState = document.getElementById("scr-def-state").value.trim().toUpperCase();
    SCR.cfg.defZip = document.getElementById("scr-def-zip").value.trim();
    scrApplyDefaults(SCR.rows);
    document.getElementById("scr-prepare").hidden = true; scrRenderTable();
  };
  scrRenderStrat();
  card.querySelectorAll("select,input[type=number],input[type=text]").forEach(el => el.addEventListener("change", sync));
  document.getElementById("scr-paste-add").onclick = () => {
    const text = document.getElementById("scr-paste-listing").value;
    const msg = (t, ok) => { const m = document.getElementById("scr-paste-msg"); m.textContent = t; m.style.color = ok ? "#166534" : "#b45309"; };
    if (!text.trim()) { msg("Paste the listing page text first.", false); return; }
    const r = parseListingText(text);                      // the wizard's own Auto-Fill parser, so this reads a page exactly like the form does
    if (!r.street) { msg("Couldn't find an address in that text.", false); return; }
    const n = v => Number(String(v || "").replace(/[^0-9.]/g, "")) || 0;
    const row = { type: r.assetType === "Land" ? "Vacant Land" : "Single Family Residential", street: r.street, city: r.city || "", state: r.state || "", zip: r.zip || "", price: n(r.price), beds: r.beds || "", baths: r.baths || "",
      sqft: n(r.sqft), lot: n(r.acreage) * 43560, year: scrYear(r.yearBuilt), dom: document.getElementById("scr-paste-days").value.trim() !== "" ? n(document.getElementById("scr-paste-days").value) : (r.daysOnMarket ? n(r.daysOnMarket) : null),
      url: document.getElementById("scr-paste-url").value.trim(), mls: "", status: "Active", agentName: (r.agentName || "").replace(/\s+Contact$/i, ""), agentPhone: r.agentPhone || "", agentEmail: r.agentEmail || "" };
    row.id = SCR.rows.length;
    SCR.rows.push(row); scrApplyDefaults(SCR.rows);
    document.getElementById("scr-min-dom").value = 0;     // one hand-picked listing is screened on equity and price only
    sync();
    msg(`Added ${row.address}: ${row.price ? scrMoney(row.price) : "no price found"}${row.agentName ? ", agent " + row.agentName : ""}.`, true);
  };
  document.getElementById("scr-file").onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    SCR.flash = ""; SCR.rows = scrLoad(await f.text()); sync();
  };
}
scrMount();
