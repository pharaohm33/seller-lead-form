/**
 * Seller Lead Form — Apps Script backend.
 *
 * Deploy this bound to a Google Sheet (see SETUP.md). It is the entire
 * "server": public lead submissions, admin login, notes, export-to-sheet,
 * and gated delete-all all live here. No other backend exists.
 *
 * Required Script Properties (Project Settings -> Script Properties):
 *   ADMIN_PASSWORD      - the password the admin logs in with
 *   RECOVERY_CODE_WORD  - the word that unlocks emailing the password
 *   ADMIN_EMAIL         - where recovery emails are sent (fixed, not caller-supplied)
 *   SESSION_SECRET      - random long string, used to sign session tokens
 *   SHARED_SECRET       - (optional) simple app key the frontend also sends
 *   LEAD_NOTIFY_EMAIL   - (optional) where the "New Lead" notification goes when someone submits the public form;
 *                         falls back to ADMIN_EMAIL. Replaces the Zapier "Google Sheets to Email" zap.
 *   BEEHIIV_API_KEY, BEEHIIV_PUBLICATION_ID - (optional) every submitter is
 *                         synced to beehiiv, tagged 'seller-lead' plus a
 *                         role/state tag, so a real email only ever goes
 *                         through beehiiv, not this app's Google account.
 *                         Non-Seller roles also get 'acquisitions-team' so
 *                         a welcome automation can reach the team without
 *                         also emailing actual property Sellers.
 *                         See leadTags/beehiivUpsertSubscriber near the bottom.
 */

const LEADS_SHEET = 'Leads';
const NOTES_SHEET = 'Notes';
const SESSION_HOURS = 12;

const LEAD_COLUMNS = [
  'Lead ID', 'Submitted At', 'Role', 'Contact Name', 'Contact Email', 'Contact Phone', 'Social Link',
  'Referrer Name', 'Referrer Phone',
  'Seller Contact Name', 'Seller Contact Phone', 'Seller Contact Email',
  'Street Address', 'Parcel IDs', 'City', 'State', 'Zip', 'Units',
  'Asset Type', 'Asset Subtype', 'Beds', 'Baths', 'Sq Ft', 'Seller Reported Sq Ft', 'Acreage', 'Land Zoning',
  'Land Free And Clear', 'Land Willing To Wait For Development',
  'Deal Type', 'Deal Category', 'ARV', 'Asking Price', 'Chase Estimated Value', 'As-Is Value', 'Pictures Link', 'Rehab Estimate', 'Rehab Estimate Low', 'Rehab Estimate High', 'County Assessed Value',
  'CMA Screenshot URLs', 'ARV Range', 'Sold Comps', 'Active Comps',
  'Bottom Dollar Price', 'Cash Deal Notes', 'Wholesale Fee',
  'MAO Cash', 'MAO Hard Money (10% Down)', 'MAO Hard Money (20% Down)', 'MAO Breakdown',
  'Under Contract', 'Seller Accepted Price', 'Full Tear-Down / Rebuild', 'Exclusive Agreement Through Due Diligence',
  'Seller Declined Cash', 'Seller Declined Seller Financing', 'Seller Financing Accepted', 'Seller Financing Negotiation Notes',
  'Land Seller Declined Deferred', 'Land Seller Financing Accepted',
  'Preforeclosure Debt', 'Arrears Amount', 'Subject To Only Possible', 'Payoff Statement URLs', 'Payoff Statement Notes',
  'Loan Monthly Payment', 'Loan Monthly Principal', 'Loan Monthly Interest', 'Loan Monthly Taxes', 'Loan Monthly Insurance',
  'Year Built', 'Purchase Year', 'Months Behind On Payments', 'Annual Maintenance Spend', 'Property Photo URLs', 'Property Photos Link',
  'Rent Ready', 'Buyer Intends To Sell', 'Occupied Status', 'Has Rent Rolls', 'Has P&L', 'Deliverable Vacant', 'Current Lease Term',
  'Lease End Date', 'Tenant Would Move Early', 'STR NOI Per Unit',
  'Monthly Rent Estimate', 'STR Annual Revenue', 'Annual Property Taxes', 'Annual Insurance', 'Expense Ratio %', 'Rental Income Method', 'Rental Income Detail',
  'NOI', 'Commercial Occupancy Status', 'Commercial Occupancy %', 'NOI Research Notes', 'STR NOI', 'Business Revenue', 'Business Earnings Type', 'Business Earnings',
  'Total Debt', 'Senior Loan Willing', 'Payment Structure Willing',
  'Price Sought', 'Price Reasoning', 'Down Payment Intent', 'Down Payment Needed', 'Down Payment Non-Negotiable',
  'Market Status', 'Source Link',
  'Days On Market', 'Zoning Notes', 'Red Flag Investigation Notes',
  'Status', 'Closing Likelihood', 'Sort Priority', 'Team', 'Last Updated'
];

const NOTE_COLUMNS = ['Lead ID', 'Timestamp', 'Note', 'Author', 'Note ID', 'Visibility'];

// Display order, top to bottom, for the ADMIN CRM table specifically (only
// admin ever views this raw Sheet, since it holds admin-only columns like
// Team and Closing Likelihood). Kept in sync manually with the identical
// ADMIN_STATUS_SORT_ORDER array in app.js -- there's no shared-import
// between the two runtimes. The non-admin status view uses a different
// order (New sorts lower there) that isn't reflected here since non-admins
// never see this Sheet directly. Sort Priority is just a helper number
// (its index here) written alongside Status so you can select that column
// in the Sheets UI and sort by it yourself (Data > Sort range) to see the
// same order the admin app shows, without this script ever physically
// reordering your live rows.
const STATUS_SORT_ORDER = [
  'In Escrow To Close',
  'Offer Signed By Seller',
  'Verbally Accepted But Not Signed',
  'Negotiation',
  'New',
  'Offer Sent',
  'Under Review',
  'Contacted',
  'Hold Off',
  'Closed',
  'Dead'
];

function getSortPriority(status) {
  const idx = STATUS_SORT_ORDER.indexOf(status || 'New');
  return idx === -1 ? STATUS_SORT_ORDER.length : idx;
}

// Allowlist, not a blocklist: only these columns are ever sent to the
// public getLeadsByEmail endpoint. Anything you add directly in the Leads
// sheet -- extra columns, private calculations, doc links -- is invisible
// to that endpoint by default, not just unrendered by the front-end. Add a
// column here deliberately if you ever want it exposed to submitters.
const PUBLIC_LEAD_FIELDS = LEAD_COLUMNS.filter(function (c) {
  return c !== 'Closing Likelihood' && c !== 'Sort Priority' && c !== 'Team' && c !== 'Last Updated'
    && c !== 'MAO Cash' && c !== 'MAO Hard Money (10% Down)' && c !== 'MAO Hard Money (20% Down)'
    && c !== 'MAO Breakdown';
});

function doGet(e) {
  const action = e.parameter.action;
  if (action === 'ping') {
    return jsonOut({ ok: true, message: 'Seller Lead Form backend is alive.' });
  }
  return jsonOut({ ok: false, error: 'Use POST for this API.' });
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonOut({ ok: false, error: 'Bad request body.' });
  }

  const action = body.action;
  try {
    switch (action) {
      case 'submitLead':
        return jsonOut(submitLead(body));
      case 'earlyCaptureLead':
        return jsonOut(earlyCaptureLead(body));
      case 'adminLogin':
        return jsonOut(adminLogin(body));
      case 'forgotPassword':
        return jsonOut(forgotPassword(body));
      case 'getLeads':
        return jsonOut(withSession(body, getLeads));
      case 'addNote':
        return jsonOut(withSession(body, addNote));
      case 'deleteNote':
        return jsonOut(withSession(body, deleteNote));
      case 'updateStatus':
        return jsonOut(withSession(body, updateStatus));
      case 'updateClosingLikelihood':
        return jsonOut(withSession(body, updateClosingLikelihood));
      case 'updateTeam':
        return jsonOut(withSession(body, updateTeam));
      case 'updateMaoForLead':
        return jsonOut(withSession(body, updateMaoForLead));
      case 'exportToSheet':
        return jsonOut(withSession(body, exportToSheet));
      case 'deleteAllLeads':
        return jsonOut(withSession(body, deleteAllLeads));
      case 'getLeadsByEmail':
        return jsonOut(getLeadsByEmail(body));
      case 'checkAddressDuplicate':
        return jsonOut(checkAddressDuplicate(body));
      case 'uploadCmaScreenshot':
        return jsonOut(uploadCmaScreenshot(body));
      case 'addPublicNote':
        return jsonOut(addPublicNote(body));
      case 'editPublicNote':
        return jsonOut(editPublicNote(body));
      case 'deletePublicNote':
        return jsonOut(deletePublicNote(body));
      case 'fetchListing':
        return jsonOut(fetchListing(body));
      case 'adminSavePreLoi':
        return jsonOut(withSession(body, adminSavePreLoi));
      case 'adminFinishPreLoi':
        return jsonOut(withSession(body, adminFinishPreLoi));
      case 'adminMarkPreLoiSent':
        return jsonOut(withSession(body, adminMarkPreLoiSent));
      case 'adminRestorePreLoi':
        return jsonOut(withSession(body, adminRestorePreLoi));
      case 'adminPurgePreLoi':
        return jsonOut(withSession(body, adminPurgePreLoi));
      case 'adminGetSubmissions':
        return jsonOut(withSession(body, adminGetSubmissions));
      case 'adminGetSubmission':
        return jsonOut(withSession(body, adminGetSubmission));
      case 'adminUpdateSubmission':
        return jsonOut(withSession(body, adminUpdateSubmission));
      case 'adminSaveUpdatedLoi':
        return jsonOut(withSession(body, adminSaveUpdatedLoi));
      case 'adminDeleteSubmission':
        return jsonOut(withSession(body, adminDeleteSubmission));
      case 'adminRestoreSubmission':
        return jsonOut(withSession(body, adminRestoreSubmission));
      case 'adminPurgeSubmission':
        return jsonOut(withSession(body, adminPurgeSubmission));
      case 'adminBulkPreLoi':
        return jsonOut(withSession(body, adminBulkPreLoi));
      case 'adminBulkSubmissions':
        return jsonOut(withSession(body, adminBulkSubmissions));
      case 'adminGetOfferAccounts':
        return jsonOut(withSession(body, adminGetOfferAccounts));
      case 'adminSetOfferAccounts':
        return jsonOut(withSession(body, adminSetOfferAccounts));
      case 'adminCheckOffer':
        return jsonOut(withSession(body, adminCheckOffer));
      case 'adminRecordOffers':
        return jsonOut(withSession(body, adminRecordOffers));
      case 'adminRecordResponses':
        return jsonOut(withSession(body, adminRecordResponses));
      case 'adminMarkOfferResponded':
        return jsonOut(withSession(body, adminMarkOfferResponded));
      case 'adminAllowNewOffer':
        return jsonOut(withSession(body, adminAllowNewOffer));
      case 'adminCancelOverride':
        return jsonOut(withSession(body, adminCancelOverride));
      case 'adminUseOfferPermit':
        return jsonOut(withSession(body, adminUseOfferPermit));
      case 'adminGetOffers':
        return jsonOut(withSession(body, adminGetOffers));
      case 'adminDeleteOffer':
        return jsonOut(withSession(body, adminDeleteOffer));
      case 'adminAddSubmissionToCrm':
        return jsonOut(withSession(body, adminAddSubmissionToCrm));
      case 'adminCreateLeadFromOffer':
        return jsonOut(withSession(body, adminCreateLeadFromOffer));
      case 'adminCreateLead':
        return jsonOut(withSession(body, adminCreateLead));
      case 'adminGetPreLoi':
        return jsonOut(withSession(body, adminGetPreLoi));
      case 'adminGetPreLoiEntry':
        return jsonOut(withSession(body, adminGetPreLoiEntry));
      case 'adminDeletePreLoi':
        return jsonOut(withSession(body, adminDeletePreLoi));
      case 'saveCrmEntry':
        return jsonOut(saveCrmEntry(body));
      case 'getCrmEntries':
        return jsonOut(getCrmEntries(body));
      case 'getCrmEntry':
        return jsonOut(getCrmEntry(body));
      case 'updateCrmStatus':
        return jsonOut(updateCrmStatus(body));
      case 'deleteCrmEntry':
        return jsonOut(deleteCrmEntry(body));
      default:
        return jsonOut({ ok: false, error: 'Unknown action.' });
    }
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ---------- Sheets helpers ----------

function getSheet(name, columns) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(columns);
    sheet.setFrozenRows(1);
  } else {
    ensureHeaders(sheet, columns);
  }
  return sheet;
}

// Adds any columns that didn't exist yet (e.g. a sheet created before a
// later feature added a new field) without disturbing existing data.
function ensureHeaders(sheet, columns) {
  const lastCol = sheet.getLastColumn();
  const existing = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  const missing = columns.filter(function (c) { return existing.indexOf(c) === -1; });
  if (missing.length > 0) {
    sheet.getRange(1, existing.length + 1, 1, missing.length).setValues([missing]);
  }
}

// 1-indexed column number for a header name, read from the sheet's actual
// current header row -- never assume a column's position matches its index
// in LEAD_COLUMNS/NOTE_COLUMNS, since ensureHeaders appends new columns at
// the end rather than reordering, so an already-migrated sheet's physical
// layout can differ from those arrays' declared order.
function getColumnIndex(sheet, headerName) {
  const lastCol = sheet.getLastColumn();
  const headers = lastCol > 0 ? sheet.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  return headers.indexOf(headerName) + 1;
}

// "Last Updated" on a Leads row: stamped when the lead is created and whenever anything on it changes (stage, notes, score, team, MAO), so the CRM can show the latest activity.
function touchLeadRow(sheet, row, when) {
  const col = getColumnIndex(sheet, 'Last Updated');
  if (col) sheet.getRange(row, col).setValue(when || new Date().toISOString());
}
function touchLeadById(leadId) {
  if (!leadId) return;
  const sheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const m = sheetToObjects(sheet).filter(function (l) { return l['Lead ID'] === leadId; })[0];
  if (m) touchLeadRow(sheet, m._row);
}

// Forces a single cell to plain-text format and re-writes its value, so a
// leading "+"/"-" or a leading zero can't get reinterpreted as a formula
// or a number by Sheets' auto-parsing. Used for phone numbers and zip codes.
function forceTextValue(sheet, row, headerName, value) {
  if (value === undefined || value === null || value === '') return;
  const col = getColumnIndex(sheet, headerName);
  if (!col) return;
  const cell = sheet.getRange(row, col);
  cell.setNumberFormat('@');
  cell.setValue(String(value));
}

// Builds a row from a {headerName: value} object rather than a fixed
// positional array, since a sheet created before a later feature added new
// columns will have those new columns appended at the end (by
// ensureHeaders) rather than in LEAD_COLUMNS's logical order -- a plain
// positional appendRow would silently write values into the wrong columns.
function appendRowByHeaders(sheet, dataObj) {
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const row = headers.map(function (h) {
    const v = dataObj[h];
    return (v === undefined || v === null) ? '' : v;
  });
  sheet.appendRow(row);
}

function sheetToObjects(sheet) {
  const values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0];
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (row.every(function (c) { return c === '' || c === null; })) continue;
    const obj = {};
    headers.forEach(function (h, idx) { obj[h] = row[idx]; });
    obj._row = i + 1; // 1-indexed sheet row, for in-place updates
    rows.push(obj);
  }
  return rows;
}

// ---------- Public: submit a lead ----------

// Strips "+" specifically (leaves hyphens/parens/spaces alone -- those
// write to Sheets fine). A leading "+" is what makes Sheets' auto-parser
// treat the value as the start of a formula and throw an error in the
// cell instead of storing the phone number, and that error happens at
// the initial write itself -- before forceTextValue() below ever gets a
// chance to run -- so the "+" has to be gone before the row is appended,
// not fixed up afterward.
function sanitizePhone(phone) {
  return String(phone || '').replace(/\+/g, '').trim();
}

// Server-side mirror of the Deal Status MAO gate in app.js (cashDealOutcome.validate) -- the
// frontend check alone doesn't stop anyone hitting this endpoint directly, so it has to be
// enforced here too, not just in the wizard UI.
function checkMaoCap(d) {
  const isEligibleAssetType = d.assetType === 'Residential Property (1-4 units)'
    || d.assetType === 'Commercial Property' || d.assetType === 'Land';
  if (!isEligibleAssetType) return null;

  const highestMao = Math.max(Number(d.maoCash) || 0, Number(d.maoHardMoney10) || 0, Number(d.maoHardMoney20) || 0);
  if (!(highestMao > 0)) return null;

  const isPreforeclosureAuction = d.dealCategory === 'Upcoming Auction/Preforeclosure Property';
  const financingAvailable = !isPreforeclosureAuction && !d.sellerDeclinedSellerFinancing;
  const cashRejected = isPreforeclosureAuction
    ? !!d.subjectToOnlyPossible && d.subjectToOnlyPossible !== 'No'
    : financingAvailable && !!d.sellerDeclinedCash;

  const price = Number(d.sellerAcceptedPrice) || 0;
  if (!price) return null;

  if (!cashRejected && price >= highestMao) {
    return 'Seller Accepted Price is at or above the highest Max Allowable Offer ($' + highestMao.toLocaleString() + ') on a cash deal -- this has to land below that number.';
  }
  if (cashRejected && !isPreforeclosureAuction && price > highestMao && d.sellerFinancingAccepted !== 'Yes') {
    return 'Seller Accepted Price is above the highest Max Allowable Offer ($' + highestMao.toLocaleString() + ') -- a price this high only works as seller financing, and Seller Financing Accepted must be confirmed "Yes" before this can be submitted.';
  }
  return null;
}

// Server-side mirror of the Deal Status Exclusive Agreement Through Due Diligence gate in app.js
// (cashDealOutcome.validate) -- same reasoning as checkMaoCap above, this can't only live in the
// wizard UI. Anyone but the seller themselves, submitting a Cash Deal on an on-market (FSBO or MLS)
// property that isn't preforeclosure/auction, has to confirm the seller/listing agent agreed to at
// least one of the two forms of agreement -- Exclusive, or (if the seller pushed back) the
// Non-Exclusive fallback, where the seller can keep sourcing a buyer themselves but the listing still
// has to come down through the end of due diligence, and they're free to relist if we don't perform --
// before this can submit. Regardless of which form, the accepted price being low enough (at or below
// 70% of asking price, and not a full tear-down) only changes whether the listing itself is allowed
// to stay up during that window, never whether some agreement is required.
function checkOffMarketAgreement(d) {
  if (d.role === 'Seller' || d.dealType !== 'Cash Deal') return null;
  const isEligibleAssetType = d.assetType === 'Residential Property (1-4 units)'
    || d.assetType === 'Commercial Property' || d.assetType === 'Land';
  if (!isEligibleAssetType) return null;
  if (d.marketStatus !== 'On-Market') return null;
  if (d.dealCategory === 'Upcoming Auction/Preforeclosure Property') return null;

  if (d.exclusiveDdAgreed !== 'Yes - Exclusive' && d.exclusiveDdAgreed !== 'Yes - Non-Exclusive') {
    return 'This is an on-market cash deal submitted by someone other than the seller, so the seller/listing agent has to agree to an Exclusive Agreement Through Due Diligence (or the Non-Exclusive fallback) before this can be submitted.';
  }
  return null;
}

// Server-side mirror of BLOCKED_PHONE_NUMBERS/blockedPhoneReason in app.js (separate runtime, so keep
// the two lists in sync by hand). Phones that belong to a listing site's own support/HQ line or to our
// own admin line, plus obvious placeholders, are never a seller's or realtor's real direct number.
const BLOCKED_PHONE_NUMBERS = {
  '8447597732': "Redfin's customer service line",
  '2027597581': "Redfin's Washington, D.C. office line",
  '8882730423': "Crexi's support line",
  '8883674009': "Zillow's support line",
  '8884663501': "Zillow/Trulia's partner support line",
  '8006131303': "LoopNet's customer support line",
  '8333996604': "LoopNet's advertising line",
  '8008784166': "Realtor.com's customer care line",
  '8007936107': "Auction.com's customer service line",
  '8002802832': "Auction.com's main line",
  '5206336437': 'our own admin line'
};

function blockedPhoneReason(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
  if (d.length !== 10) return '';
  if (BLOCKED_PHONE_NUMBERS[d]) {
    return "The seller/realtor phone entered is " + BLOCKED_PHONE_NUMBERS[d] + ", not their direct number.";
  }
  if (/^(\d)\1{9}$/.test(d) || d === '1234567890' || d === '0123456789' || /^\d{3}55501\d{2}$/.test(d)) {
    return 'The seller/realtor phone entered looks like a placeholder number, not a real one.';
  }
  return '';
}

// Writes one row to Leads from the form's flat answers and returns its Lead ID. The public form (submitLead) and "Add to CRM" on a Submission both use it,
// so a deal lands with the same columns whichever way it gets there. It sends nothing: no email, no beehiiv.
function writeLeadRow(d, status) {
  const sheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const leadId = Utilities.getUuid();
  const submittedAt = new Date().toISOString();
  const phone = sanitizePhone(d.phone);
  const sellerContactPhone = sanitizePhone(d.sellerContactPhone);
  const referrerPhone = sanitizePhone(d.referrerPhone);

  // If this email already has a Team assigned from an earlier lead, carry
  // it forward automatically -- see updateTeam() for why Team is keyed by
  // submitter email rather than per-lead.
  const submitterEmail = String(d.email || '').trim().toLowerCase();
  const existingTeamLead = submitterEmail
    ? sheetToObjects(sheet).find(function (l) {
        return String(l['Contact Email'] || '').trim().toLowerCase() === submitterEmail && l['Team'];
      })
    : null;
  const inheritedTeam = existingTeamLead ? existingTeamLead['Team'] : '';

  appendRowByHeaders(sheet, {
    'Lead ID': leadId, 'Submitted At': submittedAt, 'Last Updated': submittedAt, 'Role': d.role, 'Contact Name': d.name,
    'Contact Email': d.email, 'Contact Phone': phone, 'Social Link': d.socialLink || '',
    'Referrer Name': d.referrerName || '', 'Referrer Phone': referrerPhone,
    'Seller Contact Name': d.sellerContactName || '', 'Seller Contact Phone': sellerContactPhone,
    'Seller Contact Email': d.sellerContactEmail || '',
    'Street Address': d.street, 'Parcel IDs': d.parcelIds || '', 'City': d.city, 'State': d.state, 'Zip': d.zip, 'Units': d.units,
    'Asset Type': d.assetType, 'Asset Subtype': d.assetSubtype || '',
    'Beds': d.beds || '', 'Baths': d.baths || '', 'Sq Ft': d.sqft || '',
    'Seller Reported Sq Ft': d.sellerReportedSqft || '',
    'Acreage': d.acreage || '', 'Land Zoning': d.landZoning || '',
    'Days On Market': d.daysOnMarket || '', 'Zoning Notes': d.zoningNotes || '',
    'Red Flag Investigation Notes': d.redFlagInvestigationNotes || '',
    'Land Free And Clear': d.landFreeAndClear || '', 'Land Willing To Wait For Development': d.landWillingToWaitForDev || '',
    'Deal Type': d.dealType || '', 'Deal Category': d.dealCategory || '',
    'ARV': d.arv || '', 'Asking Price': d.askingPrice || '', 'Chase Estimated Value': d.chaseEstimate || '', 'As-Is Value': d.asIsValue || '', 'Pictures Link': d.picturesLink || '',
    'Rehab Estimate': d.rehabEstimate || '',
    'Rehab Estimate Low': d.rehabEstimateLow || '', 'Rehab Estimate High': d.rehabEstimateHigh || '',
    'County Assessed Value': d.countyAssessedValue || '',
    'CMA Screenshot URLs': d.cmaScreenshotUrls || '',
    'ARV Range': d.arvRange || '',
    'Sold Comps': d.soldCompsJson || '',
    'Active Comps': d.activeCompsJson || '',
    'Bottom Dollar Price': d.bottomDollarPrice || '',
    'Cash Deal Notes': d.cashDealNotes || '', 'Wholesale Fee': d.wholesaleFee || '',
    'MAO Cash': d.maoCash || '', 'MAO Hard Money (10% Down)': d.maoHardMoney10 || '',
    'MAO Hard Money (20% Down)': d.maoHardMoney20 || '', 'MAO Breakdown': d.maoBreakdown || '',
    'Under Contract': d.underContract || '', 'Seller Accepted Price': d.sellerAcceptedPrice || '',
    'Full Tear-Down / Rebuild': d.isTearDown || '', 'Exclusive Agreement Through Due Diligence': d.exclusiveDdAgreed || '',
    'Seller Declined Cash': d.sellerDeclinedCash || '', 'Seller Declined Seller Financing': d.sellerDeclinedSellerFinancing || '',
    'Seller Financing Accepted': d.sellerFinancingAccepted || '', 'Seller Financing Negotiation Notes': d.sellerFinancingNegotiationNotes || '',
    'Land Seller Declined Deferred': d.landSellerDeclinedDeferred || '',
    'Land Seller Financing Accepted': d.landSellerFinancingAccepted || '',
    'Preforeclosure Debt': d.preforeclosureDebt || '', 'Arrears Amount': d.arrearsAmount || '',
    'Subject To Only Possible': d.subjectToOnlyPossible || '',
    'Payoff Statement URLs': d.payoffStatementUrls || '', 'Payoff Statement Notes': d.payoffStatementNotes || '',
    'Loan Monthly Payment': d.loanMonthlyPayment || '', 'Loan Monthly Principal': d.loanMonthlyPrincipal || '',
    'Loan Monthly Interest': d.loanMonthlyInterest || '', 'Loan Monthly Taxes': d.loanMonthlyTaxes || '',
    'Loan Monthly Insurance': d.loanMonthlyInsurance || '',
    'Year Built': d.yearBuilt || '', 'Purchase Year': d.purchaseYear || '',
    'Months Behind On Payments': d.monthsBehindOnPayments || '', 'Annual Maintenance Spend': d.annualMaintenanceSpend || '',
    'Property Photo URLs': d.propertyPhotoUrls || '', 'Property Photos Link': d.propertyPhotosLink || '',
    'Rent Ready': d.propertyRentReady || '', 'Buyer Intends To Sell': d.buyerIntendsToSell || '', 'Occupied Status': d.occupiedStatus || '',
    'Has Rent Rolls': d.hasRentRolls || '', 'Has P&L': d.hasProfitLoss || '',
    'Deliverable Vacant': d.deliverableVacant || '', 'Current Lease Term': d.currentLeaseTerm || '',
    'Lease End Date': d.leaseEndDate || '', 'Tenant Would Move Early': d.tenantWouldMoveEarly || '',
    'STR NOI Per Unit': d.strNoiPerUnit || '',
    'Monthly Rent Estimate': d.monthlyRentEstimate || '',
    'STR Annual Revenue': d.strAnnualRevenue || '',
    'Annual Property Taxes': d.annualPropertyTaxes || '', 'Annual Insurance': d.annualInsurance || '',
    'Expense Ratio %': d.expenseRatio || '',
    'Rental Income Method': d.rentalIncomeMethod || '', 'Rental Income Detail': d.rentalIncomeDetail || '',
    // Commercial NOI has an explicit "I don't know" toggle on the front end (unlike Residential's
    // required NOI) -- a blank value there always means unknown, not not-applicable, so it's worth
    // persisting as 'Unknown' the same way Total Debt already does below, rather than leaving it
    // indistinguishable from Land/Business's blank (genuinely no-NOI-concept) case.
    'NOI': d.noi || (d.assetType === 'Commercial Property' ? 'Unknown' : ''),
    'Commercial Occupancy Status': d.commercialOccupancyStatus || '', 'Commercial Occupancy %': d.commercialOccupancyPct || '',
    'NOI Research Notes': d.noiResearchNotes || '',
    'STR NOI': d.strNOI || '', 'Business Revenue': d.businessRevenue || '',
    'Business Earnings Type': d.businessEarningsType || '', 'Business Earnings': d.businessEarnings || '',
    'Total Debt': (d.totalDebt === undefined || d.totalDebt === null || d.totalDebt === '') ? 'Unknown' : d.totalDebt,
    'Senior Loan Willing': d.seniorLoanWilling, 'Payment Structure Willing': d.paymentStructureWilling,
    'Price Sought': d.priceSought, 'Price Reasoning': d.priceReasoning,
    'Down Payment Intent': d.downPaymentIntent || '',
    'Down Payment Needed': (d.downPaymentNeeded === undefined || d.downPaymentNeeded === '') ? 'Skipped' : d.downPaymentNeeded,
    'Down Payment Non-Negotiable': d.downPaymentNonNegotiable || 'N/A',
    'Market Status': d.marketStatus, 'Source Link': d.sourceLink || '',
    'Status': status, 'Sort Priority': getSortPriority(status), 'Team': inheritedTeam
  });

  // Google Sheets can misread a leading "+" (e.g. "+1 520-633-6437") as the
  // start of a formula, and can drop a leading zero from a zip code by
  // treating it as a number. Force these columns to plain text on the row
  // we just wrote, then re-set their values so nothing gets silently
  // mangled by that auto-parsing.
  const newRow = sheet.getLastRow();
  forceTextValue(sheet, newRow, 'Contact Phone', phone);
  forceTextValue(sheet, newRow, 'Seller Contact Phone', sellerContactPhone);
  forceTextValue(sheet, newRow, 'Referrer Phone', referrerPhone);
  forceTextValue(sheet, newRow, 'Zip', d.zip);
  return leadId;
}

function submitLead(body) {
  const d = body.data || {};
  const required = ['role', 'name', 'email', 'phone', 'street', 'city', 'state', 'zip', 'units', 'assetType', 'marketStatus'];
  for (const key of required) {
    if (d[key] === undefined || d[key] === null || d[key] === '') {
      return { ok: false, error: 'Missing required field: ' + key };
    }
  }

  const maoError = checkMaoCap(d);
  if (maoError) {
    return { ok: false, error: maoError };
  }

  const offMarketError = checkOffMarketAgreement(d);
  if (offMarketError) {
    return { ok: false, error: offMarketError };
  }

  const phoneError = d.sellerContactPhone ? blockedPhoneReason(d.sellerContactPhone) : '';
  if (phoneError) {
    return { ok: false, error: phoneError };
  }

  const leadId = writeLeadRow(d, 'New');

  try { logSubmission('Public form', 'see Leads', d, { leadId: leadId }); } catch (err) { /* the log must never block a real submission */ }

  notifyNewLead(d, leadId);

  beehiivUpsertSubscriber(d.email, d.name, leadTags(d.role, d.state));

  return { ok: true, leadId: leadId };
}

// Emails YOU (never the submitter) a "New Lead" note the moment the public form is submitted: it replaces the Zapier zap "Google Sheets to Email (SendMySeller New Lead
// Notifications)", which needed a paid Zapier plan for its filter step. Goes to LEAD_NOTIFY_EMAIL, else ADMIN_EMAIL (Script Properties; no address is kept in this public file).
// Plain text, same fields the zap sent. Never throws: a mail hiccup (or the daily MailApp quota) must never block a real lead from saving.
function notifyNewLead(d, leadId) {
  try {
    const props = PropertiesService.getScriptProperties();
    const to = props.getProperty('LEAD_NOTIFY_EMAIL') || props.getProperty('ADMIN_EMAIL');
    if (!to) return false;
    const one = function (v) { return String(v === undefined || v === null ? '' : v).replace(/[\r\n]+/g, ' ').trim(); };
    const address = [one(d.street), one(d.city), one(d.state)].filter(String).join(', ') + (d.zip ? ' ' + one(d.zip) : '');
    const body = 'New lead registered on sendmyseller.com by a ' + one(d.role) + ' email account ' + one(d.email) + ' and their name: ' + one(d.name) +
      ' and phone number ' + one(d.phone) + '. The Lead Address is ' + address + '.\n\n' +
      'Asset Type: ' + one(d.assetType) + '\nAsset Subtype: ' + (one(d.assetSubtype) || 'No data') + '\nMarket Status: ' + one(d.marketStatus) + '\nLead ID: ' + leadId + '\n';
    MailApp.sendEmail({ to: to, subject: 'New Lead: ' + one(d.name), body: body });
    return true;
  } catch (err) {
    return false;
  }
}

// Shared by submitLead and earlyCaptureLead so their tag lists can never
// drift apart. 'seller-lead' is the flat catch-all tag every submitter
// gets. 'acquisitions-team' is the one that actually matters for an
// automation: it's ONLY added when the submitter's own Role isn't
// "Seller" (Bird Dog/Connector, Wholesaler, Realtor, Consultant,
// Associate, Referral Source) -- someone submitting their own property
// for sale is a customer, not a team member finding deals for us, and a
// welcome-to-the-acquisitions-team email would just confuse them. Build a
// beehiiv automation on "Segment action: enters segment" with the segment
// condition "tags include acquisitions-team" to reach only the actual
// team, never a Seller. role/state tags are still added for everyone
// (Sellers included) so you can still segment/target by those on their
// own if you ever need to.
function leadTags(role, state) {
  const tags = ['seller-lead'];
  if (role) tags.push('role-' + slugifyTag(role));
  if (role && role !== 'Seller') tags.push('acquisitions-team');
  if (state) tags.push('state-' + slugifyTag(state));
  return tags;
}

// Called from step 1 of the wizard (email + role, long before the rest of
// the 13-step form) rather than waiting for a full submitLead -- someone
// who abandons partway through still gets captured in beehiiv, which is
// the actual point (previously they'd vanish with no record at all).
// Deliberately does NOT write to the Leads sheet -- this is a real deal
// submission's job, and a half-filled row there would just be confusing
// data with none of the property/financial fields submitLead requires.
function earlyCaptureLead(body) {
  const d = body.data || {};
  const email = String(d.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: 'Invalid email.' };
  beehiivUpsertSubscriber(email, d.name, leadTags(d.role, ''));
  return { ok: true };
}

// ---------- Personal CRM: in-progress "cold leads", saved per submitter email ----------
//
// A cold lead is one the submitter has contacted (or sent an offer to) who hasn't responded or
// countered yet -- there's no deal to send to admin, but the work shouldn't be lost. Each entry is the
// wizard's full answers plus the step they were on, keyed by the submitter's own email so they can
// resume exactly where they left off. Access works like getLeadsByEmail: knowing the email is the
// access check, no password. These rows never touch the admin Leads sheet -- a real submitLead is
// still the only way a lead reaches admin.

const CRM_SHEET = 'CRM';
const CRM_STATUSES = ['Contact Initiated on Cold Lead', 'Offer sent to cold lead'];
// Offers prepared before any contact. Admin-session only (the bot logs in with ADMIN_PASSWORD, like the
// admin does) and never visible through the public, email-keyed CRM routes below.
const PRELOI_STATUS = 'Auto Pre-LOI Before Contact';
// A Pre-LOI row moves through these. It is never removed by the app on its own: "deleted" is a status (recoverable), and the Pre-LOI Log sheet records
// every save / finish / sent / delete, so nothing can disappear without a trace.
const PRELOI_DONE_STATUS = 'Auto Pre-LOI Form Completed';
const PRELOI_SENT_STATUS = 'Auto Pre-LOI LOI Sent';
const PRELOI_DELETED_STATUS = 'Auto Pre-LOI Deleted';
// Archived = set aside (an offer that was never sent, or had a problem): hidden from the list unless asked for, kept in full, and restorable.
const PRELOI_ARCHIVED_STATUS = 'Auto Pre-LOI Archived';
const PRELOI_STATUSES = [PRELOI_STATUS, PRELOI_DONE_STATUS, PRELOI_SENT_STATUS, PRELOI_DELETED_STATUS, PRELOI_ARCHIVED_STATUS];
function isPreLoiStatus(status) { return PRELOI_STATUSES.indexOf(status) !== -1; }
// Sheets caps a single cell at 50,000 characters, so the answers JSON is split across a few columns.
const CRM_ANSWER_CHUNK_SIZE = 45000;
const CRM_ANSWER_COLUMNS = ['Answers 1', 'Answers 2', 'Answers 3', 'Answers 4'];
const CRM_COLUMNS = [
  'CRM ID', 'Owner Email', 'Status', 'Created At', 'Updated At',
  'Street Address', 'City', 'State', 'Zip', 'Asset Type', 'Asking Price',
  'Seller Contact Name', 'Seller Contact Phone', 'Seller Contact Email', 'Step Index'
].concat(CRM_ANSWER_COLUMNS);

function normalizeCrmEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function crmSummary(row) {
  return {
    crmId: row['CRM ID'], status: row['Status'], createdAt: row['Created At'], updatedAt: row['Updated At'],
    street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'],
    assetType: row['Asset Type'], askingPrice: row['Asking Price'],
    sellerContactName: row['Seller Contact Name'], sellerContactPhone: row['Seller Contact Phone'],
    sellerContactEmail: row['Seller Contact Email'], stepIndex: Number(row['Step Index']) || 0
  };
}

function findCrmRow(sheet, crmId) {
  if (!crmId) return null;
  const rows = sheetToObjects(sheet);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]['CRM ID'] === crmId) return rows[i];
  }
  return null;
}

// Every CRM row is written as plain text: the answers JSON is split into arbitrary chunks, and a
// chunk that happens to start with "=", "+", or "-" would otherwise be parsed as a formula/number.
function writeCrmRow(sheet, rowNum, fields) {
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const existing = rowNum <= sheet.getLastRow() ? sheet.getRange(rowNum, 1, 1, lastCol).getValues()[0] : [];
  const merged = headers.map(function (h, i) {
    const v = Object.prototype.hasOwnProperty.call(fields, h) ? fields[h] : existing[i];
    return (v === undefined || v === null) ? '' : String(v);
  });
  const range = sheet.getRange(rowNum, 1, 1, lastCol);
  range.setNumberFormat('@');
  range.setValues([merged]);
}

function saveCrmEntry(body) {
  return saveCrmEntryCore(body, CRM_STATUSES);
}

function saveCrmEntryCore(body, allowedStatuses) {
  const email = normalizeCrmEmail(body.email);
  if (!email) return { ok: false, error: 'A valid email is required.' };
  if (allowedStatuses.indexOf(body.status) === -1) return { ok: false, error: 'Unknown CRM status.' };
  const answers = body.answers;
  if (!answers || typeof answers !== 'object') return { ok: false, error: 'Nothing to save.' };
  const json = JSON.stringify(answers);
  const maxLen = CRM_ANSWER_CHUNK_SIZE * CRM_ANSWER_COLUMNS.length;
  if (json.length > maxLen) {
    return { ok: false, error: 'This lead has too much data to save to your CRM (' + json.length + ' characters, limit ' + maxLen + '). Try clearing large pasted text, then save again.' };
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
    const now = new Date().toISOString();
    const fields = {
      'Owner Email': email, 'Status': body.status, 'Updated At': now,
      'Street Address': answers.street || '', 'City': answers.city || '', 'State': answers.state || '',
      'Zip': answers.zip || '', 'Asset Type': answers.assetType || '',
      'Asking Price': answers.askingPrice || answers.priceSought || '',
      'Seller Contact Name': answers.sellerContactName || '',
      'Seller Contact Phone': sanitizePhone(answers.sellerContactPhone),
      'Seller Contact Email': answers.sellerContactEmail || '',
      'Step Index': Number(body.stepIndex) || 0
    };
    CRM_ANSWER_COLUMNS.forEach(function (col, i) {
      fields[col] = json.slice(i * CRM_ANSWER_CHUNK_SIZE, (i + 1) * CRM_ANSWER_CHUNK_SIZE);
    });

    let crmId = String(body.crmId || '');
    const existing = findCrmRow(sheet, crmId);
    if (existing) {
      if (normalizeCrmEmail(existing['Owner Email']) !== email) {
        return { ok: false, error: 'That saved lead belongs to a different email address.' };
      }
      writeCrmRow(sheet, existing._row, fields);
    } else {
      crmId = Utilities.getUuid();
      fields['CRM ID'] = crmId;
      fields['Created At'] = now;
      writeCrmRow(sheet, sheet.getLastRow() + 1, fields);
    }
    return { ok: true, crmId: crmId, updatedAt: now };
  } finally {
    lock.releaseLock();
  }
}

function getCrmEntries(body) {
  const email = normalizeCrmEmail(body.email);
  if (!email) return { ok: false, error: 'A valid email is required.' };
  const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
  const entries = sheetToObjects(sheet)
    .filter(function (r) { return normalizeCrmEmail(r['Owner Email']) === email && !isPreLoiStatus(r['Status']); })
    .map(crmSummary);
  entries.sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); });
  return { ok: true, entries: entries };
}

// Full answers for one entry, only fetched when someone actually hits Resume -- the list above stays
// small by leaving them out.
function getCrmEntry(body) {
  const email = normalizeCrmEmail(body.email);
  if (!email || !body.crmId) return { ok: false, error: 'Missing information.' };
  const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
  const row = findCrmRow(sheet, String(body.crmId));
  if (!row || isPreLoiStatus(row['Status']) || normalizeCrmEmail(row['Owner Email']) !== email) {
    return { ok: false, error: 'No saved lead found for that email address.' };
  }
  const json = CRM_ANSWER_COLUMNS.map(function (c) { return row[c] || ''; }).join('');
  let answers;
  try { answers = JSON.parse(json); } catch (err) {
    return { ok: false, error: 'This saved lead is damaged and cannot be resumed.' };
  }
  const entry = crmSummary(row);
  entry.answers = answers;
  return { ok: true, entry: entry };
}

function updateCrmStatus(body) {
  const email = normalizeCrmEmail(body.email);
  if (!email || !body.crmId) return { ok: false, error: 'Missing information.' };
  if (CRM_STATUSES.indexOf(body.status) === -1) return { ok: false, error: 'Unknown CRM status.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
    const row = findCrmRow(sheet, String(body.crmId));
    if (!row || isPreLoiStatus(row['Status']) || normalizeCrmEmail(row['Owner Email']) !== email) {
      return { ok: false, error: 'No saved lead found for that email address.' };
    }
    writeCrmRow(sheet, row._row, { 'Status': body.status, 'Updated At': new Date().toISOString() });
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

function deleteCrmEntry(body) {
  const email = normalizeCrmEmail(body.email);
  if (!email || !body.crmId) return { ok: false, error: 'Missing information.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
    const row = findCrmRow(sheet, String(body.crmId));
    if (!row || isPreLoiStatus(row['Status']) || normalizeCrmEmail(row['Owner Email']) !== email) {
      return { ok: false, error: 'No saved lead found for that email address.' };
    }
    sheet.deleteRow(row._row);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

// ---------- Admin: Auto Pre-LOI Before Contact ----------
// Nothing in this section calls submitLead, earlyCaptureLead, beehiiv or MailApp, so working a deal here sends no notification email and never adds a row
// to the Leads sheet. Instead every finished deal is written to the Submissions sheet (below) so you can check it and cross reference it later.

const PRELOI_LOG_SHEET = 'Pre-LOI Log';
const PRELOI_LOG_COLUMNS = ['Logged At', 'Action', 'CRM ID', 'Street Address', 'City', 'State', 'Zip', 'Status After', 'Detail'];

const SUBMISSIONS_SHEET = 'Submissions';
const SUBMISSION_COLUMNS = [
  'Submission ID', 'Submitted At', 'Source', 'Admin Emailed',
  'Street Address', 'City', 'State', 'Zip', 'Asset Type', 'Asking Price',
  'Contact Name', 'Contact Email', 'Contact Phone', 'Seller Contact Name', 'Seller Contact Phone', 'Seller Contact Email',
  'Lead ID', 'CRM ID', 'LOI Link', 'Doc URL', 'Draft Status', 'Notes', 'Deleted At', 'Updated LOI Link', 'Updated LOI At', 'Archived At'
].concat(CRM_ANSWER_COLUMNS);

// Same property written two ways ("123 N Main St." / "123 north main street") should match; zip narrows it when known.
function addrKey(street, zip, city, state) {
  const s = String(street || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(street|st|drive|dr|avenue|ave|road|rd|lane|ln|court|ct|place|pl|boulevard|blvd|circle|cir|way|terrace|ter)\b/g, '')
    .replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const z = String(zip || '').replace(/\D/g, '').slice(0, 5);
  const where = z || (String(city || '').toLowerCase().replace(/[^a-z]/g, '') + String(state || '').toLowerCase().replace(/[^a-z]/g, ''));
  return s + '|' + where;
}

function logPreLoi(action, fields, statusAfter, detail) {
  try {
    appendRowByHeaders(getSheet(PRELOI_LOG_SHEET, PRELOI_LOG_COLUMNS), {
      'Logged At': new Date().toISOString(), 'Action': action, 'CRM ID': fields.crmId || '',
      'Street Address': fields.street || '', 'City': fields.city || '', 'State': fields.state || '', 'Zip': fields.zip || '',
      'Status After': statusAfter || '', 'Detail': String(detail || '').slice(0, 400)
    });
  } catch (err) { /* the log must never block the work it records */ }
}

// The answers JSON is split across a few columns (a cell holds at most 50,000 characters). Long AI text is dropped first if the total is too big,
// so a Submissions row can always be written.
function answersToColumns(answers) {
  const copy = JSON.parse(JSON.stringify(answers || {}));
  let json = JSON.stringify(copy);
  const max = CRM_ANSWER_CHUNK_SIZE * CRM_ANSWER_COLUMNS.length;
  ['rehabAiText', 'preLoiNotes', 'holdLog', 'soldCompsJson', 'activeCompsJson'].forEach(function (k) {
    if (json.length > max && copy[k]) { copy[k] = '(too long to keep here; see the Pre-LOI row)'; json = JSON.stringify(copy); }
  });
  const out = {};
  CRM_ANSWER_COLUMNS.forEach(function (col, i) { out[col] = json.slice(i * CRM_ANSWER_CHUNK_SIZE, (i + 1) * CRM_ANSWER_CHUNK_SIZE); });
  return out;
}

function columnsToAnswers(row) {
  try { return JSON.parse(CRM_ANSWER_COLUMNS.map(function (c) { return row[c] || ''; }).join('')); } catch (e) { return {}; }
}

// d = flat answers/fields of the submission. extra = {leadId, crmId, loiLink}.
function logSubmission(source, adminEmailed, d, extra) {
  extra = extra || {};
  const id = Utilities.getUuid();
  const sheet = getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS);
  const fields = {
    'Submission ID': id, 'Submitted At': new Date().toISOString(), 'Source': source, 'Admin Emailed': adminEmailed,
    'Street Address': d.street || '', 'City': d.city || '', 'State': d.state || '', 'Zip': d.zip || '', 'Asset Type': d.assetType || '',
    'Asking Price': d.askingPrice || d.priceSought || '', 'Contact Name': d.name || '', 'Contact Email': d.email || '', 'Contact Phone': sanitizePhone(d.phone),
    'Seller Contact Name': d.sellerContactName || '', 'Seller Contact Phone': sanitizePhone(d.sellerContactPhone), 'Seller Contact Email': d.sellerContactEmail || '',
    'Lead ID': extra.leadId || '', 'CRM ID': extra.crmId || '', 'LOI Link': extra.loiLink || d.loiUrl || '', 'Doc URL': '', 'Draft Status': '', 'Notes': ''
  };
  const cols = answersToColumns(d);
  Object.keys(cols).forEach(function (k) { fields[k] = cols[k]; });
  writeCrmRow(sheet, sheet.getLastRow() + 1, fields);
  return id;
}

function summarizeSubmission(r) {
  return {
    submissionId: r['Submission ID'], submittedAt: r['Submitted At'], source: r['Source'], adminEmailed: r['Admin Emailed'],
    street: r['Street Address'], city: r['City'], state: r['State'], zip: r['Zip'], assetType: r['Asset Type'], askingPrice: r['Asking Price'],
    contactName: r['Contact Name'], contactEmail: r['Contact Email'], sellerContactName: r['Seller Contact Name'], sellerContactPhone: r['Seller Contact Phone'],
    sellerContactEmail: r['Seller Contact Email'], leadId: r['Lead ID'], crmId: r['CRM ID'], loiLink: r['LOI Link'], docUrl: r['Doc URL'], draftStatus: r['Draft Status'], notes: r['Notes'], deletedAt: r['Deleted At'] || '', archivedAt: r['Archived At'] || '', updatedLoiLink: r['Updated LOI Link'] || '', updatedLoiAt: r['Updated LOI At'] || ''
  };
}

// Everything on file about one property: Leads (real submissions), Pre-LOI rows, CRM rows, other Submissions.
function relatedRecords(key, exceptSubmissionId) {
  if (!key) return [];
  const out = [];
  sheetToObjects(getSheet(LEADS_SHEET, LEAD_COLUMNS)).forEach(function (r) {
    if (addrKey(r['Street Address'], r['Zip'], r['City'], r['State']) === key) out.push({ kind: 'Lead', id: r['Lead ID'], status: r['Status'], when: r['Submitted At'], who: r['Contact Name'] });
  });
  sheetToObjects(getSheet(CRM_SHEET, CRM_COLUMNS)).forEach(function (r) {
    if (addrKey(r['Street Address'], r['Zip'], r['City'], r['State']) === key) out.push({ kind: isPreLoiStatus(r['Status']) ? 'Pre-LOI' : 'CRM', id: r['CRM ID'], status: r['Status'], when: r['Updated At'], who: r['Owner Email'] });
  });
  sheetToObjects(getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS)).forEach(function (r) {
    if (r['Submission ID'] !== exceptSubmissionId && !r['Deleted At'] && !r['Archived At'] && addrKey(r['Street Address'], r['Zip'], r['City'], r['State']) === key) out.push({ kind: 'Submission', id: r['Submission ID'], status: r['Source'], when: r['Submitted At'], who: r['Contact Email'] });
  });
  return out;
}

// Everything ENTERED for one property, for the "no new offer once it is entered at all" rule: Leads (any stage, Dead included), Pre-LOI / CRM rows (not deleted or archived),
// Submissions (not deleted or archived) and Offers Sent (not deleted). Each is {kind, id, status}.
function entriesAtKey(key) {
  if (!key) return [];
  const out = relatedRecords(key).filter(function (r) { return !(r.kind !== 'Lead' && (r.status === PRELOI_DELETED_STATUS || r.status === PRELOI_ARCHIVED_STATUS)); })
    .map(function (r) { return { kind: r.kind, id: r.id, status: r.status || '' }; });
  offersForKey(key).forEach(function (o) { out.push({ kind: 'Offer sent', id: o['Offer ID'], status: o['Responded At'] ? 'seller answered' : 'waiting on seller' }); });
  return out;
}

function adminSavePreLoi(body) {
  if (!normalizeCrmEmail(body.email)) body.email = PropertiesService.getScriptProperties().getProperty('ADMIN_EMAIL') || '';
  const a = body.answers || {};
  const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
  let existing = null, how = 'new';
  if (body.crmId) {
    existing = findCrmRow(sheet, String(body.crmId));
    if (existing && !isPreLoiStatus(existing['Status'])) { existing = null; body.crmId = ''; }       // an id that belongs to a real CRM row is never reused
  }
  if (!existing) {
    // The same property saved again updates its row; a different property always gets a row of its own.
    const key = addrKey(a.street, a.zip, a.city, a.state);
    if (key) {
      existing = sheetToObjects(sheet).filter(function (r) {
        return isPreLoiStatus(r['Status']) && addrKey(r['Street Address'], r['Zip'], r['City'], r['State']) === key;
      }).sort(function (x, y) { return String(y['Updated At']).localeCompare(String(x['Updated At'])); })[0] || null;
      if (existing) { body.crmId = existing['CRM ID']; how = 'same property, updated'; }
    }
  } else { how = 'updated'; }
  // A deal that already went further keeps its status when saved again (a deleted or archived one comes back as a normal Pre-LOI).
  body.status = existing && existing['Status'] !== PRELOI_DELETED_STATUS && existing['Status'] !== PRELOI_ARCHIVED_STATUS ? existing['Status'] : PRELOI_STATUS;
  const res = saveCrmEntryCore(body, PRELOI_STATUSES);
  if (res.ok) logPreLoi('save', { crmId: res.crmId, street: a.street, city: a.city, state: a.state, zip: a.zip }, body.status, how);
  res.how = how;
  return res;
}

// The admin has walked the deal through the whole wizard (pre-filled, validated like a normal submission). This records it WITHOUT touching Leads,
// beehiiv or any email: the Pre-LOI row becomes "Form Completed" with the final answers, and a Submissions row is written for review.
function adminFinishPreLoi(body) {
  const a = body.answers;
  if (!a || typeof a !== 'object') return { ok: false, error: 'Nothing to save.' };
  const required = ['street', 'city', 'state', 'zip', 'assetType', 'marketStatus'];
  for (let i = 0; i < required.length; i++) {
    if (a[required[i]] === undefined || a[required[i]] === null || a[required[i]] === '') return { ok: false, error: 'Missing required field: ' + required[i] };
  }
  if (body.loiUrl) a.loiUrl = body.loiUrl;
  const saved = adminSavePreLoi({ token: body.token, email: body.email || a.email, crmId: body.crmId || '', stepIndex: body.stepIndex || 19, answers: a });
  if (!saved.ok) return saved;
  const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
  const row = findCrmRow(sheet, saved.crmId);
  const submissionId = logSubmission('Pre-LOI form (admin, no email)', 'No', a, { crmId: saved.crmId, loiLink: a.loiUrl });
  if (row && row['Status'] !== PRELOI_SENT_STATUS) writeCrmRow(sheet, row._row, { 'Status': PRELOI_DONE_STATUS, 'Updated At': new Date().toISOString() });
  logPreLoi('finish', { crmId: saved.crmId, street: a.street, city: a.city, state: a.state, zip: a.zip }, PRELOI_DONE_STATUS, 'submission ' + submissionId);
  return { ok: true, crmId: saved.crmId, submissionId: submissionId };
}

// "LOI sent": the Pre-LOI row stays (status "LOI Sent") and a copy is filed in your CRM as "Offer sent to cold lead". No email.
function adminMarkPreLoiSent(body) {
  const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
  const row = findCrmRow(sheet, String(body.crmId || ''));
  if (!row || !isPreLoiStatus(row['Status'])) return { ok: false, error: 'Not found.' };
  const answers = columnsToAnswers(row);
  const email = normalizeCrmEmail(answers.email) || normalizeCrmEmail(row['Owner Email']);
  answers.loiSentAt = new Date().toISOString();
  answers.fromPreLoi = row['CRM ID'];
  const copy = saveCrmEntryCore({ email: email, status: 'Offer sent to cold lead', crmId: '', stepIndex: Number(row['Step Index']) || 19, answers: answers }, CRM_STATUSES);
  if (!copy.ok) return copy;
  writeCrmRow(sheet, row._row, { 'Status': PRELOI_SENT_STATUS, 'Updated At': new Date().toISOString() });
  logPreLoi('sent', { crmId: row['CRM ID'], street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'] }, PRELOI_SENT_STATUS, 'filed in the CRM as ' + copy.crmId);
  return { ok: true, crmId: copy.crmId, preLoiCrmId: row['CRM ID'] };
}

// What the CRM knows about a property, in ONE place, so every tab says the same thing: its Lead (stage), and the newest offer on the Offers Sent tab (when, answered or not).
function standingMaps() {
  const lead = {}, offer = {};
  sheetToObjects(getSheet(LEADS_SHEET, LEAD_COLUMNS)).forEach(function (l) { const k = addrKey(l['Street Address'], l['Zip'], l['City'], l['State']); if (k && !lead[k]) lead[k] = { id: l['Lead ID'], status: l['Status'] || 'New' }; });
  sheetToObjects(getSheet(OFFERS_SHEET, OFFER_COLUMNS)).forEach(function (o) {
    if (o['Deleted At']) return;
    const k = addrKey(o['Street Address'], o['Zip'], o['City'], o['State']);
    if (k && (!offer[k] || String(o['Sent At']) > String(offer[k].sentAt))) offer[k] = { sentAt: o['Sent At'], sentTo: o['Sent To'], respondedAt: o['Responded At'] || '' };
  });
  return { lead: lead, offer: offer };
}
function standingFor(maps, street, zip, city, state) {
  const k = addrKey(street, zip, city, state);
  return { lead: (k && maps.lead[k]) || null, offer: (k && maps.offer[k]) || null };
}

function adminGetPreLoi(body) {
  const maps = standingMaps();
  const entries = sheetToObjects(getSheet(CRM_SHEET, CRM_COLUMNS))
    .filter(function (r) { return isPreLoiStatus(r['Status']) && (body.includeDeleted || r['Status'] !== PRELOI_DELETED_STATUS) && (body.includeArchived || r['Status'] !== PRELOI_ARCHIVED_STATUS); })
    .map(crmSummary);
  entries.forEach(function (e) { e.standing = standingFor(maps, e.street, e.zip, e.city, e.state); });
  entries.sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); });
  return { ok: true, entries: entries };
}

function adminGetPreLoiEntry(body) {
  const row = findCrmRow(getSheet(CRM_SHEET, CRM_COLUMNS), String(body.crmId || ''));
  if (!row || !isPreLoiStatus(row['Status'])) return { ok: false, error: 'Not found.' };
  const entry = crmSummary(row);
  entry.answers = columnsToAnswers(row);
  return { ok: true, entry: entry };
}

// "Delete" is reversible: the row stays with status "Deleted" (hidden from the list unless you ask for it) and the log records it.
function adminDeletePreLoi(body) { return setPreLoiStatus(body.crmId, PRELOI_DELETED_STATUS, 'delete'); }
function adminRestorePreLoi(body) { return setPreLoiStatus(body.crmId, PRELOI_STATUS, 'restore'); }

function setPreLoiStatus(crmId, status, action) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
    const row = findCrmRow(sheet, String(crmId || ''));
    if (!row || !isPreLoiStatus(row['Status'])) return { ok: false, error: 'Not found.' };
    writeCrmRow(sheet, row._row, { 'Status': status, 'Updated At': new Date().toISOString() });
    logPreLoi(action, { crmId: row['CRM ID'], street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'] }, status, '');
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

// Permanent removal: only for a row that is already "Deleted".
function adminPurgePreLoi(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
    const row = findCrmRow(sheet, String(body.crmId || ''));
    if (!row || row['Status'] !== PRELOI_DELETED_STATUS) return { ok: false, error: 'Only a deleted Pre-LOI can be removed permanently.' };
    logPreLoi('purge', { crmId: row['CRM ID'], street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'] }, 'removed', '');
    sheet.deleteRow(row._row);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

// ---------- Admin: Submissions (every submission, for checking and cross referencing) ----------

function adminGetSubmissions(body) {
  const q = String(body.q || '').toLowerCase();
  const rows = sheetToObjects(getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS));
  const leads = sheetToObjects(getSheet(LEADS_SHEET, LEAD_COLUMNS));
  const crm = sheetToObjects(getSheet(CRM_SHEET, CRM_COLUMNS));
  const count = {};
  const bump = function (key, kind) { if (!key) return; (count[key] = count[key] || { leads: 0, preLoi: 0, crm: 0, submissions: 0 })[kind]++; };
  leads.forEach(function (r) { bump(addrKey(r['Street Address'], r['Zip'], r['City'], r['State']), 'leads'); });
  crm.forEach(function (r) { if (r['Status'] === PRELOI_DELETED_STATUS || r['Status'] === PRELOI_ARCHIVED_STATUS) return; bump(addrKey(r['Street Address'], r['Zip'], r['City'], r['State']), isPreLoiStatus(r['Status']) ? 'preLoi' : 'crm'); });
  rows.forEach(function (r) { if (!r['Deleted At'] && !r['Archived At']) bump(addrKey(r['Street Address'], r['Zip'], r['City'], r['State']), 'submissions'); });
  const maps = standingMaps();
  const leadStatus = {}; leads.forEach(function (l) { leadStatus[l['Lead ID']] = l['Status']; });
  const preLoiStatus = {}; crm.forEach(function (r) { if (isPreLoiStatus(r['Status'])) preLoiStatus[r['CRM ID']] = r['Status']; });
  let out = rows.filter(function (r) { return (body.includeDeleted || !r['Deleted At']) && (body.includeArchived || !r['Archived At']); }).map(function (r) {
    const s = summarizeSubmission(r);
    s.preLoiStatus = r['CRM ID'] ? (preLoiStatus[r['CRM ID']] || '') : '';
    s.leadStatus = r['Lead ID'] ? (leadStatus[r['Lead ID']] || '') : '';
    s.standing = standingFor(maps, r['Street Address'], r['Zip'], r['City'], r['State']);
    s.matches = count[addrKey(r['Street Address'], r['Zip'], r['City'], r['State'])] || { leads: 0, preLoi: 0, crm: 0, submissions: 1 };
    return s;
  });
  if (body.source) out = out.filter(function (s) { return String(s.source).indexOf(body.source) === 0; });
  if (q) out = out.filter(function (s) {
    return [s.street, s.city, s.state, s.zip, s.contactName, s.contactEmail, s.sellerContactName, s.source].join(' ').toLowerCase().indexOf(q) !== -1;
  });
  out.sort(function (a, b) { return String(b.submittedAt).localeCompare(String(a.submittedAt)); });
  const total = out.length;
  return { ok: true, total: total, submissions: out.slice(0, Math.min(Number(body.limit) || 200, 500)) };
}

function adminGetSubmission(body) {
  const row = sheetToObjects(getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS)).filter(function (r) { return r['Submission ID'] === body.submissionId; })[0];
  if (!row) return { ok: false, error: 'Not found.' };
  const s = summarizeSubmission(row);
  s.answers = columnsToAnswers(row);
  if (row['Lead ID']) { const lead = sheetToObjects(getSheet(LEADS_SHEET, LEAD_COLUMNS)).filter(function (l) { return l['Lead ID'] === row['Lead ID']; })[0]; s.leadStatus = lead ? lead['Status'] : ''; }
  s.related = relatedRecords(addrKey(row['Street Address'], row['Zip'], row['City'], row['State']), row['Submission ID']);
  return { ok: true, submission: s };
}

// "Save updated LOI": the link you get after changing things in the LOI generator, kept apart from the generated link and from the notes. It is saved on the Pre-LOI row and on every
// Submission of that deal, so either screen shows it. An empty link clears it.
function adminSaveUpdatedLoi(body) {
  const url = String(body.loiUrl || '').trim();
  if (url && !/^https?:\/\/\S+$/.test(url)) return { ok: false, error: 'That does not look like a link.' };
  if (url.length > 8000) return { ok: false, error: 'That link is too long to keep.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const subSheet = getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS), crmSheet = getSheet(CRM_SHEET, CRM_COLUMNS), now = new Date().toISOString(), at = url ? now : '';
    let crmId = String(body.crmId || ''), subRow = null;
    if (body.submissionId) {
      subRow = sheetToObjects(subSheet).filter(function (r) { return r['Submission ID'] === body.submissionId; })[0];
      if (!subRow) return { ok: false, error: 'Not found.' };
      crmId = crmId || subRow['CRM ID'] || '';
    }
    let pre = crmId ? findCrmRow(crmSheet, crmId) : null;
    if (pre && !isPreLoiStatus(pre['Status'])) pre = null;
    if (!subRow && !pre) return { ok: false, error: 'Not found.' };
    if (pre) {
      const a = columnsToAnswers(pre);
      if (url) { a.updatedLoiUrl = url; a.updatedLoiAt = at; } else { delete a.updatedLoiUrl; delete a.updatedLoiAt; }
      const fields = answersToColumns(a); fields['Updated At'] = now;
      writeCrmRow(crmSheet, pre._row, fields);
    }
    sheetToObjects(subSheet).forEach(function (r) {
      if ((subRow && r['Submission ID'] === subRow['Submission ID']) || (crmId && r['CRM ID'] === crmId)) writeCrmRow(subSheet, r._row, { 'Updated LOI Link': url, 'Updated LOI At': at });
    });
    const who = pre || subRow;
    logPreLoi(url ? 'save updated loi' : 'clear updated loi', { crmId: crmId, street: who['Street Address'], city: who['City'], state: who['State'], zip: who['Zip'] }, url ? 'Updated LOI saved' : 'Updated LOI cleared', '');
    return { ok: true, updatedAt: at };
  } finally {
    lock.releaseLock();
  }
}

// "Delete" hides a submission (it keeps its row and the audit log records it); "show deleted" brings it back for Restore, and only a deleted one can be erased for good.
function setSubmissionDeleted(submissionId, deleted, action) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS);
    const row = sheetToObjects(sheet).filter(function (r) { return r['Submission ID'] === submissionId; })[0];
    if (!row) return { ok: false, error: 'Not found.' };
    writeCrmRow(sheet, row._row, { 'Deleted At': deleted ? new Date().toISOString() : '' });
    logPreLoi(action + ' submission', { crmId: row['CRM ID'], street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'] }, deleted ? 'Submission deleted' : 'Submission restored', 'submission ' + submissionId);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}
function adminDeleteSubmission(body) { return setSubmissionDeleted(String(body.submissionId || ''), true, 'delete'); }
function adminRestoreSubmission(body) { return setSubmissionDeleted(String(body.submissionId || ''), false, 'restore'); }

function adminPurgeSubmission(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS);
    const row = sheetToObjects(sheet).filter(function (r) { return r['Submission ID'] === body.submissionId; })[0];
    if (!row) return { ok: false, error: 'Not found.' };
    if (!row['Deleted At']) return { ok: false, error: 'Only a deleted submission can be removed permanently.' };
    sheet.deleteRow(row._row);
    logPreLoi('purge submission', { crmId: row['CRM ID'], street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'] }, 'Submission erased', 'submission ' + body.submissionId);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

// The wizard's saved answers use a few different names and shapes than the flat object the public form posts (submitLead); this maps them so the same Leads columns fill.
function leadDataFromAnswers(a) {
  const d = Object.assign({}, a);
  ['cmaScreenshotUrls', 'payoffStatementUrls', 'propertyPhotoUrls'].forEach(function (k) { if (Array.isArray(a[k])) d[k] = a[k].join('\n'); });
  ['sellerDeclinedCash', 'sellerDeclinedSellerFinancing', 'landSellerDeclinedDeferred', 'buyerIntendsToSell'].forEach(function (k) { if (a[k] === true) d[k] = 'Yes'; });
  d.occupiedStatus = a.occupiedStatus || a.residentialOccupied || '';
  d.monthlyRentEstimate = a.monthlyRentEstimate || a.rentcastMonthlyRent || '';
  d.noi = a.noi || a.residentialNOI || a.commercialNOI || '';
  if (a.debtUnknown) d.totalDebt = '';
  if (a.dpSkipped) { d.downPaymentIntent = ''; d.downPaymentNeeded = ''; }
  return d;
}

// ---------- Bulk clean-up (Pre-LOI and Submissions) ----------
// Archive / delete / restore many rows at once. Nothing is erased (delete is the same reversible hide as the single Delete), and an offer that was already sent is never touched:
// those rows come back in "skipped" with the reason, so a stray tick can never hide a sent offer.
const BULK_MAX = 200;
function bulkAction(body) { const a = String(body.action || ''); return ['archive', 'delete', 'restore'].indexOf(a) === -1 ? '' : a; }

function adminBulkPreLoi(body) {
  const action = bulkAction(body);
  const ids = (Array.isArray(body.crmIds) ? body.crmIds : []).map(String).slice(0, BULK_MAX);
  if (!action || !ids.length) return { ok: false, error: 'Pick rows and an action.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(CRM_SHEET, CRM_COLUMNS);
    const byId = {}; sheetToObjects(sheet).forEach(function (r) { byId[r['CRM ID']] = r; });
    const withSubmission = {}; sheetToObjects(getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS)).forEach(function (s) { if (!s['Deleted At'] && s['CRM ID']) withSubmission[s['CRM ID']] = true; });
    const now = new Date().toISOString(), skipped = [];
    let done = 0;
    ids.forEach(function (id) {
      const row = byId[id];
      if (!row || !isPreLoiStatus(row['Status'])) { skipped.push({ id: id, reason: 'not found' }); return; }
      const st = row['Status'];
      let next;
      if (action === 'restore') {
        if (st !== PRELOI_ARCHIVED_STATUS && st !== PRELOI_DELETED_STATUS) { skipped.push({ id: id, street: row['Street Address'], reason: 'not archived or deleted' }); return; }
        next = withSubmission[id] ? PRELOI_DONE_STATUS : PRELOI_STATUS;
      } else {
        if (st === PRELOI_SENT_STATUS) { skipped.push({ id: id, street: row['Street Address'], reason: 'offer already sent' }); return; }
        next = action === 'archive' ? PRELOI_ARCHIVED_STATUS : PRELOI_DELETED_STATUS;
        if (st === next) { skipped.push({ id: id, street: row['Street Address'], reason: 'already ' + action + 'd' }); return; }
        if (action === 'archive' && st === PRELOI_DELETED_STATUS) { skipped.push({ id: id, street: row['Street Address'], reason: 'deleted (restore it first)' }); return; }
      }
      writeCrmRow(sheet, row._row, { 'Status': next, 'Updated At': now });
      logPreLoi('bulk ' + action, { crmId: id, street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'] }, next, 'bulk, was ' + st);
      done++;
    });
    return { ok: true, done: done, skipped: skipped };
  } finally {
    lock.releaseLock();
  }
}

// A submission is "sent" when its Pre-LOI is marked LOI Sent or its draft status says sent; one filed in the CRM (it has a Lead ID) is a worked deal. Neither is bulk-hidden.
function adminBulkSubmissions(body) {
  const action = bulkAction(body);
  const ids = (Array.isArray(body.submissionIds) ? body.submissionIds : []).map(String).slice(0, BULK_MAX);
  if (!action || !ids.length) return { ok: false, error: 'Pick rows and an action.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS);
    const byId = {}; sheetToObjects(sheet).forEach(function (r) { byId[r['Submission ID']] = r; });
    const preSent = {}; sheetToObjects(getSheet(CRM_SHEET, CRM_COLUMNS)).forEach(function (r) { if (r['Status'] === PRELOI_SENT_STATUS) preSent[r['CRM ID']] = true; });
    const now = new Date().toISOString(), skipped = [];
    let done = 0;
    ids.forEach(function (id) {
      const row = byId[id];
      if (!row) { skipped.push({ id: id, reason: 'not found' }); return; }
      const who = row['Street Address'];
      let fields;
      if (action === 'restore') {
        if (!row['Deleted At'] && !row['Archived At']) { skipped.push({ id: id, street: who, reason: 'not archived or deleted' }); return; }
        fields = { 'Deleted At': '', 'Archived At': '' };
      } else {
        if (row['Lead ID']) { skipped.push({ id: id, street: who, reason: 'already in the CRM' }); return; }
        if ((row['CRM ID'] && preSent[row['CRM ID']]) || /sent/i.test(String(row['Draft Status'] || '').replace(/not sent|never sent|unsent/ig, ''))) { skipped.push({ id: id, street: who, reason: 'offer already sent' }); return; }
        if (row['Deleted At']) { skipped.push({ id: id, street: who, reason: 'deleted (restore it first)' }); return; }
        if (action === 'archive' && row['Archived At']) { skipped.push({ id: id, street: who, reason: 'already archived' }); return; }
        fields = action === 'archive' ? { 'Archived At': now } : { 'Deleted At': now, 'Archived At': '' };
      }
      writeCrmRow(sheet, row._row, fields);
      logPreLoi('bulk ' + action + ' submission', { crmId: row['CRM ID'], street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'] }, 'Submission ' + (action === 'restore' ? 'restored' : action === 'archive' ? 'archived' : 'deleted'), 'bulk, submission ' + id);
      done++;
    });
    return { ok: true, done: done, skipped: skipped };
  } finally {
    lock.releaseLock();
  }
}

// "Add to CRM": files a submission in the normal CRM (the Leads tab) at a pipeline stage so it can be worked with the other deals. Sends nothing (no email, no beehiiv).
// A submission already in Leads (every public one is) just moves to the chosen stage. The same property already in Leads is reported back first, and added anyway only with force.
function adminAddSubmissionToCrm(body) {
  if (STATUS_SORT_ORDER.indexOf(body.status) === -1) return { ok: false, error: 'Pick one of the CRM stages.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const subSheet = getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS);
    const row = sheetToObjects(subSheet).filter(function (r) { return r['Submission ID'] === body.submissionId; })[0];
    if (!row) return { ok: false, error: 'Not found.' };
    if (row['Deleted At']) return { ok: false, error: 'Restore this submission first.' };
    const leadSheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
    const leads = sheetToObjects(leadSheet);
    const linked = row['Lead ID'] ? leads.filter(function (l) { return l['Lead ID'] === row['Lead ID']; })[0] : null;
    if (linked) {
      const r = updateStatus({ leadId: linked['Lead ID'], status: body.status });
      return r.ok ? { ok: true, leadId: linked['Lead ID'], how: 'moved' } : r;
    }
    const key = addrKey(row['Street Address'], row['Zip'], row['City'], row['State']);
    const same = key ? leads.filter(function (l) { return addrKey(l['Street Address'], l['Zip'], l['City'], l['State']) === key; })[0] : null;
    if (same && !body.force) return { ok: false, duplicate: { leadId: same['Lead ID'], status: same['Status'] }, error: 'This property is already in the CRM (stage: ' + same['Status'] + ').' };
    const d = leadDataFromAnswers(columnsToAnswers(row));
    const required = ['role', 'name', 'email', 'phone', 'street', 'city', 'state', 'zip', 'units', 'assetType', 'marketStatus'];
    for (let i = 0; i < required.length; i++) {
      if (d[required[i]] === undefined || d[required[i]] === null || d[required[i]] === '') return { ok: false, error: 'This submission is missing "' + required[i] + '", which a CRM entry needs.' };
    }
    const leadId = writeLeadRow(d, body.status);
    writeCrmRow(subSheet, row._row, { 'Lead ID': leadId });
    logPreLoi('to-crm submission', { crmId: row['CRM ID'], street: row['Street Address'], city: row['City'], state: row['State'], zip: row['Zip'] }, body.status, 'submission ' + body.submissionId + ' -> lead ' + leadId);
    return { ok: true, leadId: leadId, how: 'added' };
  } finally {
    lock.releaseLock();
  }
}

// A sent offer that has no lead and no submission at its address (it was made by the browser agent from a saved Pre-LOI, or typed into Offers Sent) cannot be moved to a stage, because a stage lives on a lead.
// This files a lead for it from what the offer and its Pre-LOI already say, at the stage asked for, links the offer to it and notes where it came from. It sends nothing (no email, no beehiiv).
// If a lead is already at that address it is moved to the stage instead (never a second lead for the same property). Only SendMySeller (acquisition) stages are accepted.
function adminCreateLeadFromOffer(body) {
  if (STATUS_SORT_ORDER.indexOf(body.status) === -1) return { ok: false, error: 'Pick one of the CRM stages.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(OFFERS_SHEET, OFFER_COLUMNS);
    const offer = sheetToObjects(sheet).filter(function (r) { return r['Offer ID'] === body.offerId && !r['Deleted At']; })[0];
    if (!offer) return { ok: false, error: 'Offer not found.' };
    const key = addrKey(offer['Street Address'], offer['Zip'], offer['City'], offer['State']);
    if (!offerKeyOk(key)) return { ok: false, error: 'The offer needs a street and a city or zip.' };
    const have = leadAtKey(key);
    if (have) {
      const r = have['Status'] === body.status ? { ok: true } : updateStatus({ leadId: have['Lead ID'], status: body.status });
      if (r.ok && !offer['Lead ID']) writeCrmRow(sheet, offer._row, { 'Lead ID': have['Lead ID'] });
      return r.ok ? { ok: true, leadId: have['Lead ID'], how: 'moved' } : r;
    }
    const pre = sheetToObjects(getSheet(CRM_SHEET, CRM_COLUMNS)).filter(function (r) { return addrKey(r['Street Address'], r['Zip'], r['City'], r['State']) === key && !String(r['Status']).match(/deleted/i); })
      .sort(function (x, y) { return String(y['Updated At']).localeCompare(String(x['Updated At'])); })[0] || null;
    const sentTo = ((String(offer['Sent To'] || '').match(/[^\s<>,;]+@[^\s<>,;]+\.[A-Za-z]{2,}/) || [''])[0]).toLowerCase();      // "Hunter <hunter@x.com>" -> hunter@x.com
    const d = {
      role: 'Wholesaler', name: (pre && pre['Seller Contact Name']) || sentTo || 'Offer recipient', email: sentTo || (pre && pre['Seller Contact Email']) || (pre && pre['Owner Email']) || '',
      sellerContactName: (pre && pre['Seller Contact Name']) || '', sellerContactPhone: (pre && pre['Seller Contact Phone']) || '', sellerContactEmail: (pre && pre['Seller Contact Email']) || sentTo,
      street: offer['Street Address'], city: offer['City'], state: offer['State'], zip: offer['Zip'],
      assetType: (pre && pre['Asset Type']) || '', askingPrice: (pre && pre['Asking Price']) || '', marketStatus: 'On-Market', units: ''
    };
    const leadId = writeLeadRow(d, body.status);
    writeCrmRow(sheet, offer._row, { 'Lead ID': leadId, 'CRM ID': offer['CRM ID'] || (pre ? pre['CRM ID'] : '') });
    addNote({ leadId: leadId, isPrivate: true, note: 'Lead made from the offer sent ' + String(offer['Sent At']).slice(0, 10) + (sentTo ? ' to ' + sentTo : '') + ' (no form submission existed for this property).' });
    logPreLoi('offer lead created', { crmId: pre ? pre['CRM ID'] : '', street: offer['Street Address'], city: offer['City'], state: offer['State'], zip: offer['Zip'] }, body.status, 'offer ' + body.offerId + ' -> lead ' + leadId);
    return { ok: true, leadId: leadId, how: 'created' };
  } finally {
    lock.releaseLock();
  }
}

// Adds one lead straight to the CRM at a stage, for a deal that has no offer, no submission and no Pre-LOI (for example a deal looked at and passed on, kept as Dead so it is not looked at again).
// body: { street, city, state, zip, status, assetType, askingPrice, units, contactName, contactEmail, note }. A property already in the CRM is moved to the stage instead of getting a second lead. It sends nothing.
function adminCreateLead(body) {
  if (STATUS_SORT_ORDER.indexOf(body.status) === -1) return { ok: false, error: 'Pick one of the CRM stages.' };
  const key = addrKey(body.street, body.zip, body.city, body.state);
  if (!offerKeyOk(key)) return { ok: false, error: 'The lead needs a street (or deal name) and a city or zip.' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const have = leadAtKey(key);
    if (have) {
      const r = have['Status'] === body.status ? { ok: true } : updateStatus({ leadId: have['Lead ID'], status: body.status });
      return r.ok ? { ok: true, leadId: have['Lead ID'], how: 'moved' } : r;
    }
    const email = String(body.contactEmail || '').trim().toLowerCase();
    const d = {
      role: 'Wholesaler', name: String(body.contactName || '').trim() || email || 'Added by hand', email: email,
      sellerContactName: String(body.contactName || '').trim(), sellerContactPhone: '', sellerContactEmail: email,
      street: String(body.street).trim(), city: String(body.city || '').trim(), state: String(body.state || '').trim(), zip: String(body.zip || '').trim(),
      assetType: String(body.assetType || ''), askingPrice: String(body.askingPrice || ''), marketStatus: 'On-Market', units: String(body.units || '')
    };
    const leadId = writeLeadRow(d, body.status);
    const note = String(body.note || '').trim();
    addNote({ leadId: leadId, isPrivate: true, note: 'Lead added by hand at ' + body.status + ' (no offer, submission or Pre-LOI existed for this property).' + (note ? ' ' + note : '') });
    logPreLoi('lead added by hand', { crmId: '', street: d.street, city: d.city, state: d.state, zip: d.zip }, body.status, 'lead ' + leadId);
    return { ok: true, leadId: leadId, how: 'created' };
  } finally {
    lock.releaseLock();
  }
}

// Where the finished LOI went: the Google Doc link and the email-draft status (written by you or by the browser agent).
function adminUpdateSubmission(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS);
    const row = sheetToObjects(sheet).filter(function (r) { return r['Submission ID'] === body.submissionId; })[0];
    if (!row) return { ok: false, error: 'Not found.' };
    const fields = {};
    if (body.docUrl !== undefined) fields['Doc URL'] = String(body.docUrl).slice(0, 500);
    if (body.draftStatus !== undefined) fields['Draft Status'] = String(body.draftStatus).slice(0, 200);
    if (body.loiLink !== undefined) fields['LOI Link'] = String(body.loiLink).slice(0, 8000);
    if (body.notes !== undefined) fields['Notes'] = String(body.notes).slice(0, 2000);
    writeCrmRow(sheet, row._row, fields);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

// ---------- Offers sent (from the Sent mail scan or added by hand), the "no second offer" gate and the admin override ----------
// Every LOI that actually went out is one row in "Offers Sent". The browser agent fills it by scanning Sent in each Gmail account on the accounts list. The gate for a new offer on the same address:
//   none      no offer on file: go ahead
//   sent      an offer is out and the seller has not answered: NOT allowed (unless you give an override)
//   responded the seller answered (counter, question...): allowed, the new offer is built from their feedback
//   override  you allowed a new offer for any reason: allowed once, then the gate is back
const OFFERS_SHEET = 'Offers Sent';
const OFFER_COLUMNS = ['Offer ID', 'Created At', 'Street Address', 'City', 'State', 'Zip', 'Sent At', 'Sent To', 'From Account', 'Subject', 'Thread Link', 'Message Key', 'Source',
  'Responded At', 'Response From', 'Response Note', 'Lead ID', 'CRM ID', 'Deleted At'];
const OVERRIDES_SHEET = 'Offer Overrides';
const OVERRIDE_COLUMNS = ['Permit ID', 'Created At', 'Street Address', 'City', 'State', 'Zip', 'Reason', 'Used At'];
// Stages a reply or a sent offer may move a lead out of. Anything further along (accepted, signed, escrow, closed, dead) is never moved by a mail scan.
const OFFER_MOVABLE_STAGES = ['New', 'Contacted', 'Under Review', 'Hold Off', 'Offer Sent'];
// Stages that count as a live deal (kept for the lead stage chips); ANY lead now blocks a new offer, see adminCheckOffer.
const ACTIVE_DEAL_STAGES = ['Verbally Accepted But Not Signed', 'Offer Signed By Seller', 'In Escrow To Close'];

// "1689 W Wood Bridge Ct, Tucson, AZ 85746" (the form of the LOI email subject) -> its parts. Anything it cannot split stays whole in street.
function parseAddressLine(line) {
  const s = String(line || '').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(.*?),\s*([^,]+?),\s*([A-Za-z]{2})\.?,?\s*(\d{5})?(?:-\d{4})?\s*$/);
  return m ? { street: m[1].trim(), city: m[2].trim(), state: m[3].toUpperCase(), zip: m[4] || '' } : { street: s, city: '', state: '', zip: '' };
}
function offerAddress(o) {
  const a = (o.street || !o.address) ? { street: o.street || '', city: o.city || '', state: o.state || '', zip: o.zip || '' } : parseAddressLine(o.address);
  return a;
}
// A key is only usable with a city or zip after the street ("12 main|" would match every 12 Main St).
function offerKeyOk(key) { return !!key && !/\|$/.test(key); }
function normalizeEmailList(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,;]+/);
  const out = [];
  arr.forEach(function (e) { const x = String(e || '').trim().toLowerCase(); if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x) && out.indexOf(x) === -1) out.push(x); });
  return out;
}
function getOfferAccounts() { return normalizeEmailList(PropertiesService.getScriptProperties().getProperty('OFFER_ACCOUNTS') || ''); }
function adminGetOfferAccounts() { return { ok: true, accounts: getOfferAccounts() }; }
// The Gmail accounts the agent scans for sent offers and replies; add the old ones too after you rotate to a new address so their history is still collected.
function adminSetOfferAccounts(body) {
  const list = normalizeEmailList(body.accounts);
  PropertiesService.getScriptProperties().setProperty('OFFER_ACCOUNTS', list.join(','));
  return { ok: true, accounts: list };
}

function offerSummary(r) {
  return { offerId: r['Offer ID'], createdAt: r['Created At'], street: r['Street Address'], city: r['City'], state: r['State'], zip: r['Zip'], sentAt: r['Sent At'], sentTo: r['Sent To'], fromAccount: r['From Account'],
    subject: r['Subject'], threadLink: r['Thread Link'], source: r['Source'], respondedAt: r['Responded At'] || '', responseFrom: r['Response From'] || '', responseNote: r['Response Note'] || '',
    leadId: r['Lead ID'] || '', crmId: r['CRM ID'] || '', deletedAt: r['Deleted At'] || '' };
}
function offersForKey(key) {
  if (!key) return [];
  return sheetToObjects(getSheet(OFFERS_SHEET, OFFER_COLUMNS)).filter(function (r) { return !r['Deleted At'] && addrKey(r['Street Address'], r['Zip'], r['City'], r['State']) === key; })
    .sort(function (a, b) { return String(b['Sent At']).localeCompare(String(a['Sent At'])); });
}
function unusedPermit(key) {
  if (!key) return null;
  return sheetToObjects(getSheet(OVERRIDES_SHEET, OVERRIDE_COLUMNS)).filter(function (r) { return !r['Used At'] && addrKey(r['Street Address'], r['Zip'], r['City'], r['State']) === key; })[0] || null;
}
function offerGate(key) {
  const offers = offersForKey(key), permit = unusedPermit(key);
  if (!offers.length) return { status: permit ? 'override' : 'none', allowed: true, offer: null, permit: permit };
  if (permit) return { status: 'override', allowed: true, offer: offers[0], permit: permit };
  if (offers[0]['Responded At']) return { status: 'responded', allowed: true, offer: offers[0], permit: null };
  return { status: 'sent', allowed: false, offer: offers[0], permit: null };
}
// Used by the browser agent before it researches a property.
function adminCheckOffer(body) {
  const a = offerAddress(body), key = addrKey(a.street, a.zip, a.city, a.state);
  if (!offerKeyOk(key)) return { ok: false, error: 'The address needs a street and a city or zip.' };
  const g = offerGate(key);
  if (g.status !== 'override') {
    // Once a property is ENTERED at all (a Lead in any stage, Dead included; a Pre-LOI; a Submission; an offer on the Offers Sent tab) no new offer is made. Only an admin override lifts it.
    const entries = entriesAtKey(key);
    if (entries.length) {
      const lead = entries.filter(function (e) { return e.kind === 'Lead'; })[0];
      return { ok: true, status: 'in_crm', allowed: false, stage: lead ? lead.status || 'New' : entries[0].status, leadId: lead ? lead.id : '',
        where: entries.map(function (e) { return e.kind + (e.status ? ' (' + e.status + ')' : ''); }).join(', '), entries: entries,
        offer: g.offer ? offerSummary(g.offer) : null, permit: null, offerCount: offersForKey(key).length };
    }
  }
  return { ok: true, status: g.status, allowed: g.allowed, offer: g.offer ? offerSummary(g.offer) : null, permit: g.permit ? { permitId: g.permit['Permit ID'], reason: g.permit['Reason'] } : null, offerCount: offersForKey(key).length };
}

// The first Lead at this address; a mail scan moves it along only from an early stage.
function leadAtKey(key) {
  return sheetToObjects(getSheet(LEADS_SHEET, LEAD_COLUMNS)).filter(function (l) { return addrKey(l['Street Address'], l['Zip'], l['City'], l['State']) === key; })[0] || null;
}
function moveLeadForOffer(lead, stage) {
  if (!lead || OFFER_MOVABLE_STAGES.indexOf(lead['Status'] || 'New') === -1 || lead['Status'] === stage) return 'unchanged';
  const r = updateStatus({ leadId: lead['Lead ID'], status: stage });
  return r.ok ? 'moved to ' + stage : 'unchanged';
}

function adminRecordOffers(body) {
  const list = (Array.isArray(body.offers) ? body.offers : []).slice(0, BULK_MAX);
  if (!list.length) return { ok: false, error: 'No offers.' };
  // No script lock here on purpose: filing a Pre-LOI as sent (adminMarkPreLoiSent) takes the lock itself, and the agent records one batch at a time.
  {
    const sheet = getSheet(OFFERS_SHEET, OFFER_COLUMNS);
    const have = {};
    sheetToObjects(sheet).forEach(function (r) { if (r['Message Key']) have[r['Message Key']] = true; });
    const results = [];
    list.forEach(function (o) {
      const a = offerAddress(o), key = addrKey(a.street, a.zip, a.city, a.state);
      if (!offerKeyOk(key)) { results.push({ address: o.address || '', status: 'skipped', note: 'address needs a street and a city or zip' }); return; }
      const sentAt = o.sentAt ? new Date(o.sentAt).toISOString() : new Date().toISOString();
      const dupKey = o.messageKey || (key + '|' + String(o.sentTo || '').toLowerCase() + '|' + sentAt.slice(0, 16));
      if (have[dupKey]) { results.push({ address: o.address || a.street, status: 'existing' }); return; }
      have[dupKey] = true;
      const lead = leadAtKey(key);
      const pre = sheetToObjects(getSheet(CRM_SHEET, CRM_COLUMNS)).filter(function (r) { return isPreLoiStatus(r['Status']) && addrKey(r['Street Address'], r['Zip'], r['City'], r['State']) === key; })
        .sort(function (x, y) { return String(y['Updated At']).localeCompare(String(x['Updated At'])); })[0] || null;
      appendRowByHeaders(sheet, { 'Offer ID': Utilities.getUuid(), 'Created At': new Date().toISOString(), 'Street Address': a.street, 'City': a.city, 'State': a.state, 'Zip': a.zip, 'Sent At': sentAt,
        'Sent To': o.sentTo || '', 'From Account': String(o.fromAccount || '').toLowerCase(), 'Subject': o.subject || '', 'Thread Link': o.threadLink || '', 'Message Key': dupKey, 'Source': o.source || 'Sent scan',
        'Lead ID': lead ? lead['Lead ID'] : '', 'CRM ID': pre ? pre['CRM ID'] : '' });
      const det = { address: o.address || a.street, status: 'added', lead: 'none', preLoi: 'none', submissions: 0 };
      if (lead) det.lead = moveLeadForOffer(lead, 'Offer Sent');
      if (pre && [PRELOI_STATUS, PRELOI_DONE_STATUS].indexOf(pre['Status']) !== -1) {
        const r = adminMarkPreLoiSent({ crmId: pre['CRM ID'] });
        det.preLoi = r.ok ? 'marked LOI sent' : 'not marked';
      }
      const subSheet = getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS);
      sheetToObjects(subSheet).forEach(function (s) {
        if (!s['Deleted At'] && addrKey(s['Street Address'], s['Zip'], s['City'], s['State']) === key) {
          writeCrmRow(subSheet, s._row, { 'Draft Status': 'Offer sent ' + sentAt.slice(0, 10) + (o.fromAccount ? ' from ' + o.fromAccount : '') });
          det.submissions++;
        }
      });
      logPreLoi('offer sent', { crmId: pre ? pre['CRM ID'] : '', street: a.street, city: a.city, state: a.state, zip: a.zip }, 'Offer sent', (o.fromAccount || '') + ' -> ' + (o.sentTo || '') + ' (' + (o.source || 'Sent scan') + ')');
      results.push(det);
    });
    return { ok: true, added: results.filter(function (r) { return r.status === 'added'; }).length, existing: results.filter(function (r) { return r.status === 'existing'; }).length, results: results };
  }
}

// Replies the scan found (mail in the inbox about "LOI for <address>" from someone other than your own accounts). The newest offer on that address with no answer yet is marked responded,
// the reply is logged in the lead's notes, and an early-stage lead moves to Negotiation.
function adminRecordResponses(body) {
  const list = (Array.isArray(body.responses) ? body.responses : []).slice(0, BULK_MAX);
  if (!list.length) return { ok: false, error: 'No replies.' };
  const mine = getOfferAccounts();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet(OFFERS_SHEET, OFFER_COLUMNS);
    const results = [];
    list.forEach(function (x) {
      const from = String(x.from || '').toLowerCase();
      if (mine.some(function (m) { return from.indexOf(m) !== -1; })) { results.push({ address: x.address, status: 'ignored', note: 'from your own account' }); return; }
      const a = offerAddress(x), key = addrKey(a.street, a.zip, a.city, a.state);
      if (!offerKeyOk(key)) { results.push({ address: x.address, status: 'unmatched' }); return; }
      const offer = offersForKey(key).filter(function (o) { return !o['Responded At']; }).sort(function (p, q) { return String(p['Sent At']).localeCompare(String(q['Sent At'])); })
        .filter(function (o) { return !x.receivedAt || String(o['Sent At']) <= new Date(x.receivedAt).toISOString(); }).pop();
      if (!offer) { results.push({ address: x.address, status: 'unmatched' }); return; }
      const at = x.receivedAt ? new Date(x.receivedAt).toISOString() : new Date().toISOString();
      writeCrmRow(sheet, offer._row, { 'Responded At': at, 'Response From': x.from || '', 'Response Note': String(x.snippet || '').slice(0, 300) });
      const det = { address: x.address, status: 'responded', lead: 'none' };
      const lead = leadAtKey(key);
      if (lead) {
        addNote({ leadId: lead['Lead ID'], note: 'Seller/realtor replied to the offer (' + at.slice(0, 10) + (x.from ? ', ' + x.from : '') + '): ' + String(x.snippet || '').slice(0, 300) });
        det.lead = moveLeadForOffer(lead, 'Negotiation');
      }
      logPreLoi('offer response', { street: a.street, city: a.city, state: a.state, zip: a.zip }, 'Seller responded', x.from || '');
      results.push(det);
    });
    return { ok: true, responded: results.filter(function (r) { return r.status === 'responded'; }).length, results: results };
  } finally {
    lock.releaseLock();
  }
}

function adminMarkOfferResponded(body) {
  const sheet = getSheet(OFFERS_SHEET, OFFER_COLUMNS);
  const o = sheetToObjects(sheet).filter(function (r) { return r['Offer ID'] === body.offerId; })[0];
  if (!o) return { ok: false, error: 'Not found.' };
  const clear = body.responded === false;
  writeCrmRow(sheet, o._row, clear ? { 'Responded At': '', 'Response From': '', 'Response Note': '' } : { 'Responded At': new Date().toISOString(), 'Response From': 'marked by admin', 'Response Note': String(body.note || '').slice(0, 300) });
  if (!clear) {
    const key = addrKey(o['Street Address'], o['Zip'], o['City'], o['State']), lead = leadAtKey(key);
    if (lead) { if (body.note) addNote({ leadId: lead['Lead ID'], note: 'Seller responded: ' + String(body.note).slice(0, 300) }); moveLeadForOffer(lead, 'Negotiation'); }
  }
  return { ok: true };
}

// Admin override: one new offer on this address for any reason, even while the earlier one is unanswered. It is used up by the next draft the agent saves (adminUseOfferPermit).
function adminAllowNewOffer(body) {
  let a;
  if (body.offerId) {
    const o = sheetToObjects(getSheet(OFFERS_SHEET, OFFER_COLUMNS)).filter(function (r) { return r['Offer ID'] === body.offerId; })[0];
    if (!o) return { ok: false, error: 'Not found.' };
    a = { street: o['Street Address'], city: o['City'], state: o['State'], zip: o['Zip'] };
  } else { a = offerAddress(body); }
  const key = addrKey(a.street, a.zip, a.city, a.state);
  if (!offerKeyOk(key)) return { ok: false, error: 'The address needs a street and a city or zip.' };
  const sheet = getSheet(OVERRIDES_SHEET, OVERRIDE_COLUMNS);
  const open = unusedPermit(key);
  if (open) return { ok: true, permitId: open['Permit ID'], already: true };
  const id = Utilities.getUuid();
  appendRowByHeaders(sheet, { 'Permit ID': id, 'Created At': new Date().toISOString(), 'Street Address': a.street, 'City': a.city, 'State': a.state, 'Zip': a.zip, 'Reason': String(body.reason || '').trim().slice(0, 300) || 'No reason given' });
  logPreLoi('offer override', { street: a.street, city: a.city, state: a.state, zip: a.zip }, 'New offer allowed', String(body.reason || '').slice(0, 300));
  return { ok: true, permitId: id };
}
function adminCancelOverride(body) {
  const sheet = getSheet(OVERRIDES_SHEET, OVERRIDE_COLUMNS);
  const r = sheetToObjects(sheet).filter(function (x) { return x['Permit ID'] === body.permitId && !x['Used At']; })[0];
  if (!r) return { ok: false, error: 'Not found.' };
  sheet.deleteRow(r._row);
  return { ok: true };
}
function adminUseOfferPermit(body) {
  const a = offerAddress(body), key = addrKey(a.street, a.zip, a.city, a.state), p = unusedPermit(key);
  if (!p) return { ok: true, used: false };
  writeCrmRow(getSheet(OVERRIDES_SHEET, OVERRIDE_COLUMNS), p._row, { 'Used At': new Date().toISOString() });
  return { ok: true, used: true };
}

function adminGetOffers(body) {
  const q = String(body.q || '').toLowerCase();
  let rows = sheetToObjects(getSheet(OFFERS_SHEET, OFFER_COLUMNS)).filter(function (r) { return body.includeDeleted || !r['Deleted At']; });
  if (q) rows = rows.filter(function (r) { return [r['Street Address'], r['City'], r['Zip'], r['Sent To'], r['From Account'], r['Subject']].join(' ').toLowerCase().indexOf(q) !== -1; });
  rows.sort(function (a, b) { return String(b['Sent At']).localeCompare(String(a['Sent At'])); });
  const permits = sheetToObjects(getSheet(OVERRIDES_SHEET, OVERRIDE_COLUMNS)).filter(function (r) { return !r['Used At']; });
  const permitKeys = {}; permits.forEach(function (p) { permitKeys[addrKey(p['Street Address'], p['Zip'], p['City'], p['State'])] = p; });
  const leadByKey = {}, subByKey = {};
  sheetToObjects(getSheet(LEADS_SHEET, LEAD_COLUMNS)).forEach(function (l) { const k = addrKey(l['Street Address'], l['Zip'], l['City'], l['State']); if (offerKeyOk(k) && !leadByKey[k]) leadByKey[k] = l; });
  sheetToObjects(getSheet(SUBMISSIONS_SHEET, SUBMISSION_COLUMNS)).forEach(function (r) {
    if (r['Deleted At'] || r['Archived At']) return;
    const k = addrKey(r['Street Address'], r['Zip'], r['City'], r['State']);
    if (offerKeyOk(k) && (!subByKey[k] || String(r['Submitted At']) > String(subByKey[k]['Submitted At']))) subByKey[k] = r;
  });
  const out = rows.slice(0, 500).map(function (r) {
    const s = offerSummary(r), key = addrKey(r['Street Address'], r['Zip'], r['City'], r['State']);
    const ld = leadByKey[key], sb = subByKey[key];
    s.leadId = ld ? ld['Lead ID'] : '';
    s.leadStatus = ld ? (ld['Status'] || 'New') : '';
    s.submissionId = sb ? sb['Submission ID'] : '';
    const p = permitKeys[key];
    s.permit = p ? { permitId: p['Permit ID'], reason: p['Reason'] } : null;
    s.gate = r['Deleted At'] ? 'deleted' : offerGate(key).status;
    return s;
  });
  return { ok: true, total: rows.length, offers: out, accounts: getOfferAccounts(), permits: permits.map(function (p) { return { permitId: p['Permit ID'], street: p['Street Address'], city: p['City'], zip: p['Zip'], reason: p['Reason'], createdAt: p['Created At'] }; }) };
}
function adminDeleteOffer(body) {
  const sheet = getSheet(OFFERS_SHEET, OFFER_COLUMNS);
  const o = sheetToObjects(sheet).filter(function (r) { return r['Offer ID'] === body.offerId; })[0];
  if (!o) return { ok: false, error: 'Not found.' };
  writeCrmRow(sheet, o._row, { 'Deleted At': body.restore ? '' : new Date().toISOString() });
  return { ok: true };
}

// ---------- Beehiiv sync ----------
//
// Keeps every submitter's contact email out of this app's own Google
// account entirely -- any real outreach email goes out through beehiiv,
// picking the right segment from its own compose screen, never MailApp.
// Never throws -- a beehiiv hiccup must never block someone's lead from
// actually saving.
// beehiiv's Create Subscription endpoint has NO field to set tags at
// creation time (confirmed against their API reference -- 'tags' there is
// response-only). Tags only apply through a SECOND call, POST
// /subscriptions/{id}/tags, after the subscriber exists. Two requests,
// both still swallowed on failure -- never blocks the actual lead from
// saving. Splits a full name into First/Last since that's beehiiv's actual
// built-in custom field naming (a plain 'Name' field silently doesn't
// save -- it isn't a field beehiiv recognizes).
function beehiivUpsertSubscriber(email, name, tags) {
  const props = PropertiesService.getScriptProperties();
  const apiKey = props.getProperty('BEEHIIV_API_KEY');
  const pubId = props.getProperty('BEEHIIV_PUBLICATION_ID');
  if (!apiKey || !pubId || !email) return;

  const nameParts = String(name || '').trim().split(/\s+/);
  const customFields = [];
  if (nameParts[0]) customFields.push({ name: 'First Name', value: nameParts[0] });
  if (nameParts.length > 1) customFields.push({ name: 'Last Name', value: nameParts.slice(1).join(' ') });

  let subscriptionId = '';
  try {
    const res = UrlFetchApp.fetch('https://api.beehiiv.com/v2/publications/' + pubId + '/subscriptions', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + apiKey },
      muteHttpExceptions: true,
      payload: JSON.stringify({
        email: email,
        reactivate_existing: true,
        send_welcome_email: false,
        utm_source: 'seller-lead-form',
        custom_fields: customFields
      })
    });
    const body = JSON.parse(res.getContentText());
    subscriptionId = body && body.data && body.data.id;
  } catch (err) {
    return;
  }
  if (!subscriptionId || !tags || !tags.length) return;

  try {
    UrlFetchApp.fetch('https://api.beehiiv.com/v2/publications/' + pubId + '/subscriptions/' + subscriptionId + '/tags', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + apiKey },
      muteHttpExceptions: true,
      payload: JSON.stringify({ tags: tags })
    });
  } catch (err) {
    // Swallow -- the subscriber itself is already saved either way.
  }
}

function slugifyTag(str) {
  return String(str || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// ---------- Admin auth ----------

function adminLogin(body) {
  const props = PropertiesService.getScriptProperties();
  const password = props.getProperty('ADMIN_PASSWORD');
  if (!password || body.password !== password) {
    return { ok: false, error: 'Incorrect password.' };
  }
  return { ok: true, token: makeSessionToken() };
}

function forgotPassword(body) {
  // Always return the same generic message whether or not the code word
  // matched, so a caller can't use the response to guess the code word.
  const props = PropertiesService.getScriptProperties();
  const codeWord = props.getProperty('RECOVERY_CODE_WORD');
  const adminEmail = props.getProperty('ADMIN_EMAIL');
  const password = props.getProperty('ADMIN_PASSWORD');

  if (codeWord && adminEmail && password && body.codeWord === codeWord) {
    MailApp.sendEmail({
      to: adminEmail,
      subject: 'Seller Lead Form — admin password recovery',
      body: 'Your admin password is:\n\n' + password + '\n\nIf you did not request this, someone else knows your recovery code word — consider changing it in the Apps Script project\'s Script Properties.'
    });
  }
  return { ok: true, message: 'If the code word was correct, a recovery email was just sent.' };
}

function makeSessionToken() {
  const secret = PropertiesService.getScriptProperties().getProperty('SESSION_SECRET');
  const expires = Date.now() + SESSION_HOURS * 60 * 60 * 1000;
  const sig = hmacHex(String(expires), secret);
  return expires + '.' + sig;
}

function verifySessionToken(token) {
  if (!token || token.indexOf('.') === -1) return false;
  const parts = token.split('.');
  const expires = Number(parts[0]);
  const sig = parts[1];
  if (!expires || expires < Date.now()) return false;
  const secret = PropertiesService.getScriptProperties().getProperty('SESSION_SECRET');
  return hmacHex(String(expires), secret) === sig;
}

function hmacHex(value, secret) {
  const raw = Utilities.computeHmacSha256Signature(value, secret);
  return raw.map(function (b) {
    const v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
}

function withSession(body, fn) {
  if (!verifySessionToken(body.token)) {
    return { ok: false, error: 'Session expired or invalid. Please log in again.' };
  }
  return fn(body);
}

// ---------- Admin: leads + notes ----------

function getLeads(body) {
  const leadsSheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const notesSheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);
  const leads = sheetToObjects(leadsSheet);
  const notes = sheetToObjects(notesSheet);

  const notesByLead = {};
  notes.forEach(function (n) {
    const id = n['Lead ID'];
    if (!notesByLead[id]) notesByLead[id] = [];
    notesByLead[id].push({
      noteId: n['Note ID'], timestamp: n['Timestamp'], note: n['Note'],
      author: n['Author'] || 'Admin', visibility: n['Visibility'] || 'Shared'
    });
  });

  leads.forEach(function (l) {
    l.notes = notesByLead[l['Lead ID']] || [];
    // Rows from before "Last Updated" existed: the newest of the submit time and the latest note.
    if (!l['Last Updated']) {
      let latest = l['Submitted At'] ? new Date(l['Submitted At']).getTime() : 0;
      l.notes.forEach(function (n) { const t = new Date(n.timestamp).getTime(); if (t > latest) latest = t; });
      if (latest) l['Last Updated'] = new Date(latest).toISOString();
    }
  });

  // The offer(s) sent for each lead's address, so the Leads tab and the Offers Sent tab show one story.
  const offerByKey = {};
  sheetToObjects(getSheet(OFFERS_SHEET, OFFER_COLUMNS)).forEach(function (o) {
    if (o['Deleted At']) return;
    const k = addrKey(o['Street Address'], o['Zip'], o['City'], o['State']);
    if (!offerKeyOk(k)) return;
    const cur = offerByKey[k] || (offerByKey[k] = { count: 0, sentAt: '', sentTo: '', respondedAt: '' });
    cur.count++;
    if (String(o['Sent At']) > String(cur.sentAt)) { cur.sentAt = o['Sent At']; cur.sentTo = o['Sent To']; cur.respondedAt = o['Responded At'] || ''; }
  });
  leads.forEach(function (l) {
    const k = addrKey(l['Street Address'], l['Zip'], l['City'], l['State']);
    if (offerByKey[k]) l.offer = offerByKey[k];
  });

  return { ok: true, leads: leads };
}

function addNote(body) {
  if (!body.leadId || !body.note) return { ok: false, error: 'Missing leadId or note.' };
  const sheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);
  const noteId = Utilities.getUuid();
  appendRowByHeaders(sheet, {
    'Lead ID': body.leadId, 'Timestamp': new Date().toISOString(), 'Note': body.note,
    'Author': 'Admin', 'Note ID': noteId,
    'Visibility': body.isPrivate ? 'Private' : 'Shared'
  });
  touchLeadById(body.leadId);
  return { ok: true, noteId: noteId };
}

// Admin can delete any note (their own or a submitter's) -- this is the one
// deliberate exception to "raw data is never deleted": notes are a working
// log, not the original lead submission, which stays immutable regardless.
function deleteNote(body) {
  if (!body.noteId) return { ok: false, error: 'Missing noteId.' };
  const sheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);
  const notes = sheetToObjects(sheet);
  const match = notes.find(function (n) { return n['Note ID'] === body.noteId; });
  if (!match) return { ok: false, error: 'Note not found.' };
  sheet.deleteRow(match._row);
  touchLeadById(match['Lead ID']);
  return { ok: true };
}

// ---------- Public: duplicate-address check ----------
// No auth needed -- this only ever reveals a date, never who else
// submitted it, so it's safe to expose to anyone filling out the form.

// Word-for-word normalization so "123 Main St." and "123 Main Street"
// (or "Saint Louis" vs "St Louis") compare equal. Only exact whole-word
// matches get rewritten, so words like "Eastwood" are left alone even
// though "east" appears in the map.
const ADDRESS_ABBREVIATIONS = {
  'street': 'st', 'st': 'st',
  'avenue': 'ave', 'ave': 'ave', 'av': 'ave',
  'boulevard': 'blvd', 'blvd': 'blvd',
  'drive': 'dr', 'dr': 'dr',
  'lane': 'ln', 'ln': 'ln',
  'road': 'rd', 'rd': 'rd',
  'court': 'ct', 'ct': 'ct',
  'place': 'pl', 'pl': 'pl',
  'circle': 'cir', 'cir': 'cir',
  'terrace': 'ter', 'ter': 'ter',
  'parkway': 'pkwy', 'pkwy': 'pkwy',
  'highway': 'hwy', 'hwy': 'hwy',
  'square': 'sq', 'sq': 'sq',
  'trail': 'trl', 'trl': 'trl',
  'plaza': 'plz', 'plz': 'plz',
  'crossing': 'xing', 'xing': 'xing',
  'point': 'pt', 'pt': 'pt',
  'ridge': 'rdg', 'rdg': 'rdg',
  'alley': 'aly', 'aly': 'aly',
  'crescent': 'cres', 'cres': 'cres',
  'expressway': 'expy', 'expy': 'expy',
  'freeway': 'fwy', 'fwy': 'fwy',
  'turnpike': 'tpke', 'tpke': 'tpke',
  'extension': 'ext', 'ext': 'ext',
  'junction': 'jct', 'jct': 'jct',
  'heights': 'hts', 'hts': 'hts',
  'gardens': 'gdns', 'gdns': 'gdns',
  'village': 'vlg', 'vlg': 'vlg',
  'manor': 'mnr', 'mnr': 'mnr',
  'landing': 'lndg', 'lndg': 'lndg',
  'north': 'n', 'south': 's', 'east': 'e', 'west': 'w',
  'northeast': 'ne', 'northwest': 'nw', 'southeast': 'se', 'southwest': 'sw',
  'apartment': 'apt', 'apt': 'apt',
  'suite': 'ste', 'ste': 'ste',
  'building': 'bldg', 'bldg': 'bldg',
  'floor': 'fl', 'fl': 'fl',
  'number': 'num', 'no': 'num', 'num': 'num',
  'saint': 'st', 'fort': 'ft', 'ft': 'ft', 'mount': 'mt', 'mt': 'mt',
  'mountain': 'mtn', 'mtn': 'mtn'
};

function normalizeAddressPart(s) {
  const wordNormalized = String(s || '')
    .toLowerCase()
    .replace(/[.,]/g, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(function (w) { return ADDRESS_ABBREVIATIONS[w] || w; })
    .join(' ');
  // Collapse all remaining whitespace so extra spaces (double-spaced,
  // trailing/leading) and missing spaces ("123MainSt" vs "123 Main St")
  // both compare equal -- spacing stops mattering entirely at this point.
  return wordNormalized.replace(/\s+/g, '');
}

// Splits a "portfolio" street address entry (multiple properties in one
// field, e.g. "118 & 144 Main St", "118-144 Main St", "118/144 Main St",
// "118, 144 Main St", "118 and 144 Main St", or "118 Main St & 144 Main
// St") into individual comparable addresses. A bare hyphen only splits
// when it sits directly between two digit runs, so unit designators like
// "123-A Main St" are left alone. Returns [rawStreet] unchanged when there's
// nothing to split (including when it can't tell where the street name is).
function extractPortfolioAddresses(rawStreet) {
  const s = String(rawStreet || '').trim();
  if (!s) return [];

  const fragments = s
    .split(/\s*&\s*|\s*\/\s*|\s*,\s*|\s+and\s+|(?<=\d)\s*-\s*(?=\d)/i)
    .map(function (f) { return f.trim(); })
    .filter(Boolean);
  if (fragments.length <= 1) return [s];

  const lastFragment = fragments[fragments.length - 1];
  if (!/[a-zA-Z]/.test(lastFragment)) return [s]; // no street name anywhere; can't safely split

  const lastMatch = lastFragment.match(/^(\d+)\s+(.+)$/);
  const sharedStreetName = lastMatch ? lastMatch[2] : null;

  return fragments.map(function (f) {
    const isPureNumber = /^\d+$/.test(f);
    return (isPureNumber && sharedStreetName) ? (f + ' ' + sharedStreetName) : f;
  });
}

// Public, unauthenticated (called mid-wizard, before a lead ID exists) -- an associate can upload
// several CMA screenshots while filling out Cash Deal Details. Uploads straight to Drive and hands
// back only a shareable link; the raw image bytes never touch the Sheet or the Save My Progress URL,
// which both need to stay small. Basic content-type/size guards since this endpoint has no auth.
function uploadCmaScreenshot(body) {
  if (!body.fileData || !body.fileName) return { ok: false, error: 'Missing file data.' };
  const contentType = body.contentType || 'image/png';
  if (contentType.indexOf('image/') !== 0) return { ok: false, error: 'Only image files are allowed.' };
  if (String(body.fileData).length > 14000000) return { ok: false, error: 'File is too large (10MB max).' };
  try {
    const folder = getOrCreateCmaFolder();
    const bytes = Utilities.base64Decode(body.fileData);
    const safeAddress = String(body.address || '').replace(/[^a-zA-Z0-9 ,-]/g, '').trim();
    const fileName = (safeAddress ? safeAddress + ' - ' : '') + new Date().toISOString() + ' - ' + body.fileName;
    const blob = Utilities.newBlob(bytes, contentType, fileName);
    const file = folder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return { ok: true, url: file.getUrl() };
  } catch (e) {
    return { ok: false, error: 'Upload failed: ' + e.message };
  }
}

function getOrCreateCmaFolder() {
  const folderName = 'SendMySeller CMA Screenshots';
  const existing = DriveApp.getFoldersByName(folderName);
  if (existing.hasNext()) return existing.next();
  return DriveApp.createFolder(folderName);
}

function checkAddressDuplicate(body) {
  const city = normalizeAddressPart(body.city);
  const state = normalizeAddressPart(body.state);
  const zip = normalizeAddressPart(body.zip);
  const rawStreet = String(body.street || '').trim();
  if (!rawStreet || !city || !state || !zip) return { ok: true, duplicate: false };

  const newComponents = extractPortfolioAddresses(rawStreet).map(normalizeAddressPart);

  const sheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const sameLocation = sheetToObjects(sheet).filter(function (l) {
    return normalizeAddressPart(l['City']) === city &&
      normalizeAddressPart(l['State']) === state &&
      normalizeAddressPart(l['Zip']) === zip;
  });

  const exactMatches = [];
  const partialMatches = [];

  sameLocation.forEach(function (l) {
    const existingRaw = String(l['Street Address'] || '').trim();
    const existingComponents = extractPortfolioAddresses(existingRaw).map(normalizeAddressPart);
    const isSimpleFullMatch = newComponents.length === 1 && existingComponents.length === 1 &&
      newComponents[0] === existingComponents[0];
    if (isSimpleFullMatch) {
      exactMatches.push(l);
      return;
    }
    const overlaps = newComponents.some(function (nc) { return existingComponents.indexOf(nc) !== -1; });
    if (overlaps) partialMatches.push(l);
  });

  const matches = exactMatches.length > 0 ? exactMatches : partialMatches;
  if (matches.length === 0) return { ok: true, duplicate: false };

  const targetEmail = String(body.email || '').trim().toLowerCase();
  const ownedByYou = matches.some(function (l) {
    return String(l['Contact Email'] || '').trim().toLowerCase() === targetEmail;
  });
  const earliest = matches.reduce(function (a, b) {
    return new Date(a['Submitted At']) < new Date(b['Submitted At']) ? a : b;
  });

  return {
    ok: true,
    duplicate: true,
    partial: exactMatches.length === 0,
    ownedByYou: ownedByYou,
    submittedAt: earliest['Submitted At'],
    status: earliest['Status'] || 'New'
  };
}

// ---------- Public: non-admin "check my leads" by email ----------
// No password on this path by design -- knowing the email is the access
// check. Only that email's own leads are ever returned, and only the
// PUBLIC_LEAD_FIELDS allowlist of columns -- any column you add directly
// in the Leads sheet (private calculations, doc links, scratch work) is
// never included here regardless of its name, since this builds a fresh
// object field-by-field rather than stripping known-sensitive ones out of
// the full row. All non-private notes are visible here (admin's
// included), tagged by author, but editing stays restricted server-side
// (see editPublicNote) to notes this same email actually authored.

function getLeadsByEmail(body) {
  if (!body.email) return { ok: false, error: 'Email is required.' };
  const targetEmail = String(body.email).trim().toLowerCase();

  const leadsSheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const notesSheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);
  const matchingLeads = sheetToObjects(leadsSheet).filter(function (l) {
    return String(l['Contact Email'] || '').trim().toLowerCase() === targetEmail;
  });
  const notes = sheetToObjects(notesSheet);

  const notesByLead = {};
  notes.forEach(function (n) {
    if (String(n['Visibility'] || 'Shared') === 'Private') return; // admin-only, never sent here
    const id = n['Lead ID'];
    if (!notesByLead[id]) notesByLead[id] = [];
    notesByLead[id].push({ noteId: n['Note ID'], timestamp: n['Timestamp'], note: n['Note'], author: n['Author'] || 'Admin' });
  });

  const leads = matchingLeads.map(function (l) {
    const safe = {};
    PUBLIC_LEAD_FIELDS.forEach(function (f) { safe[f] = l[f]; });
    safe.notes = notesByLead[l['Lead ID']] || [];
    return safe;
  });

  return { ok: true, leads: leads };
}

function addPublicNote(body) {
  if (!body.leadId || !body.note || !body.email) return { ok: false, error: 'Missing information.' };
  const targetEmail = String(body.email).trim().toLowerCase();
  const leadsSheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const leads = sheetToObjects(leadsSheet);
  const match = leads.find(function (l) { return l['Lead ID'] === body.leadId; });
  if (!match || String(match['Contact Email'] || '').trim().toLowerCase() !== targetEmail) {
    return { ok: false, error: 'That lead does not belong to this email address.' };
  }
  const notesSheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);
  const noteId = Utilities.getUuid();
  appendRowByHeaders(notesSheet, {
    'Lead ID': body.leadId, 'Timestamp': new Date().toISOString(), 'Note': body.note,
    'Author': body.email, 'Note ID': noteId, 'Visibility': 'Shared'
  });
  touchLeadById(body.leadId);
  return { ok: true, noteId: noteId };
}

// Lets a submitter edit only a note they themselves added (matched by
// Note ID + Author == their email) -- never the original lead fields, and
// never anyone else's notes, including admin's.
function editPublicNote(body) {
  if (!body.noteId || !body.newText || !body.email) return { ok: false, error: 'Missing information.' };
  const targetEmail = String(body.email).trim().toLowerCase();
  const sheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);
  const notes = sheetToObjects(sheet);
  const match = notes.find(function (n) { return n['Note ID'] === body.noteId; });
  if (!match) return { ok: false, error: 'Note not found.' };
  if (String(match['Author'] || '').trim().toLowerCase() !== targetEmail) {
    return { ok: false, error: 'You can only edit your own notes.' };
  }
  const noteCol = getColumnIndex(sheet, 'Note');
  sheet.getRange(match._row, noteCol).setValue(body.newText);
  touchLeadById(match['Lead ID']);
  return { ok: true };
}

// Same author check as editPublicNote, but deletes the row instead.
function deletePublicNote(body) {
  if (!body.noteId || !body.email) return { ok: false, error: 'Missing information.' };
  const targetEmail = String(body.email).trim().toLowerCase();
  const sheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);
  const notes = sheetToObjects(sheet);
  const match = notes.find(function (n) { return n['Note ID'] === body.noteId; });
  if (!match) return { ok: false, error: 'Note not found.' };
  if (String(match['Author'] || '').trim().toLowerCase() !== targetEmail) {
    return { ok: false, error: 'You can only delete your own notes.' };
  }
  sheet.deleteRow(match._row);
  touchLeadById(match['Lead ID']);
  return { ok: true };
}

function updateStatus(body) {
  if (!body.leadId || !body.status) return { ok: false, error: 'Missing leadId or status.' };
  const sheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const leads = sheetToObjects(sheet);
  const match = leads.find(function (l) { return l['Lead ID'] === body.leadId; });
  if (!match) return { ok: false, error: 'Lead not found.' };
  const statusCol = getColumnIndex(sheet, 'Status');
  sheet.getRange(match._row, statusCol).setValue(body.status);
  const priorityCol = getColumnIndex(sheet, 'Sort Priority');
  if (priorityCol) sheet.getRange(match._row, priorityCol).setValue(getSortPriority(body.status));
  touchLeadRow(sheet, match._row);
  return { ok: true };
}

// One-time convenience: run this manually from the Apps Script editor
// (select "backfillSortPriority" in the function dropdown, click Run) to
// populate Sort Priority for leads that existed before this column did.
// New leads and any future status change already keep it current on
// their own -- this is only needed once, for old rows.
function backfillSortPriority() {
  const sheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const leads = sheetToObjects(sheet);
  const priorityCol = getColumnIndex(sheet, 'Sort Priority');
  leads.forEach(function (l) {
    sheet.getRange(l._row, priorityCol).setValue(getSortPriority(l['Status']));
  });
}

// Manual for now -- admin sets 1-5 (or blank for "not scored") by hand.
// Room to later add an auto-scoring rule (based on down payment requested,
// total debt, asking price, current asset value) without touching how this
// is read/displayed anywhere -- it's just a value in this one column.
function updateClosingLikelihood(body) {
  if (!body.leadId) return { ok: false, error: 'Missing leadId.' };
  const sheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const leads = sheetToObjects(sheet);
  const match = leads.find(function (l) { return l['Lead ID'] === body.leadId; });
  if (!match) return { ok: false, error: 'Lead not found.' };
  const col = getColumnIndex(sheet, 'Closing Likelihood');
  sheet.getRange(match._row, col).setValue(body.score || '');
  touchLeadRow(sheet, match._row);
  return { ok: true };
}

// Admin-only, free text -- lets you group non-seller submitters (bird
// dogs, wholesalers, etc.) by team. Never sent to the public endpoint
// (see PUBLIC_LEAD_FIELDS). Team represents the submitter, not a single
// deal, so this applies to every lead on file from the same Contact Email,
// not just the one being edited -- and submitLead() below carries it
// forward automatically onto that email's future submissions too.
function updateTeam(body) {
  if (!body.leadId) return { ok: false, error: 'Missing leadId.' };
  const sheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const leads = sheetToObjects(sheet);
  const match = leads.find(function (l) { return l['Lead ID'] === body.leadId; });
  if (!match) return { ok: false, error: 'Lead not found.' };
  const col = getColumnIndex(sheet, 'Team');
  const team = body.team || '';
  const targetEmail = String(match['Contact Email'] || '').trim().toLowerCase();

  const sameEmailLeads = targetEmail
    ? leads.filter(function (l) { return String(l['Contact Email'] || '').trim().toLowerCase() === targetEmail; })
    : [match];
  sameEmailLeads.forEach(function (l) {
    sheet.getRange(l._row, col).setValue(team);
    touchLeadRow(sheet, l._row);
  });

  return { ok: true, updatedCount: sameEmailLeads.length };
}

// Lets admin write a freshly-recalculated MAO suite (from the standalone MAO
// Calculator panel) onto an existing lead -- e.g. after the seller countered
// with a different rehab number, without having the associate re-run the
// whole wizard. Overwrites whatever MAO values that lead already had.
function updateMaoForLead(body) {
  if (!body.leadId) return { ok: false, error: 'Missing leadId.' };
  const sheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const leads = sheetToObjects(sheet);
  const match = leads.find(function (l) { return l['Lead ID'] === body.leadId; });
  if (!match) return { ok: false, error: 'Lead not found.' };
  const fields = {
    'MAO Cash': body.maoCash || '',
    'MAO Hard Money (10% Down)': body.maoHardMoney10 || '',
    'MAO Hard Money (20% Down)': body.maoHardMoney20 || '',
    'MAO Breakdown': body.maoBreakdown || ''
  };
  Object.keys(fields).forEach(function (key) {
    const col = getColumnIndex(sheet, key);
    if (col) sheet.getRange(match._row, col).setValue(fields[key]);
  });
  touchLeadRow(sheet, match._row);
  return { ok: true };
}

// ---------- Admin: export + gated delete ----------

function exportToSheet(body) {
  const leadsSheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const notesSheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);
  const leads = sheetToObjects(leadsSheet);

  if (leads.length === 0) {
    return { ok: false, error: 'No leads to export.' };
  }

  const notes = sheetToObjects(notesSheet);
  const notesByLead = {};
  notes.forEach(function (n) {
    const id = n['Lead ID'];
    const line = '[' + n['Timestamp'] + '] ' + n['Note'];
    notesByLead[id] = notesByLead[id] ? notesByLead[id] + ' | ' + line : line;
  });

  const now = new Date();
  const stamp = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM-dd HH-mm');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let tabName = 'Export ' + stamp;
  let suffix = 1;
  while (ss.getSheetByName(tabName)) {
    tabName = 'Export ' + stamp + ' (' + (++suffix) + ')';
  }
  const exportSheet = ss.insertSheet(tabName);
  const headers = LEAD_COLUMNS.concat(['All Notes', 'Exported At']);
  exportSheet.appendRow(headers);
  exportSheet.setFrozenRows(1);

  const exportedAt = now.toISOString();
  leads.forEach(function (l) {
    const row = LEAD_COLUMNS.map(function (c) { return l[c]; });
    row.push(notesByLead[l['Lead ID']] || '');
    row.push(exportedAt);
    exportSheet.appendRow(row);
  });

  const exportToken = Utilities.getUuid();
  const props = PropertiesService.getScriptProperties();
  props.setProperty('EXPORT_TOKEN', exportToken);
  props.setProperty('EXPORT_TOKEN_EXPIRES', String(Date.now() + 30 * 60 * 1000));

  return {
    ok: true,
    exportedCount: leads.length,
    tabName: tabName,
    exportToken: exportToken
  };
}

function deleteAllLeads(body) {
  const props = PropertiesService.getScriptProperties();
  const storedToken = props.getProperty('EXPORT_TOKEN');
  const expires = Number(props.getProperty('EXPORT_TOKEN_EXPIRES') || 0);

  if (!storedToken || !body.exportToken || body.exportToken !== storedToken) {
    return { ok: false, error: 'You must export the current data before it can be deleted.' };
  }
  if (Date.now() > expires) {
    return { ok: false, error: 'Export confirmation expired — please export again before deleting.' };
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const leadsSheet = getSheet(LEADS_SHEET, LEAD_COLUMNS);
  const notesSheet = getSheet(NOTES_SHEET, NOTE_COLUMNS);

  clearSheetBody(leadsSheet);
  clearSheetBody(notesSheet);

  props.deleteProperty('EXPORT_TOKEN');
  props.deleteProperty('EXPORT_TOKEN_EXPIRES');

  return { ok: true, message: 'CRM data cleared. Exported copy is safe in tab.' };
}

function clearSheetBody(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    sheet.deleteRows(2, lastRow - 1);
  }
}

function fetchListing(body) {
  const url = (body.url || "").trim();
  if (!url.startsWith("http")) return { ok: false, error: "Invalid URL." };

  let html;
  try {
    const resp = UrlFetchApp.fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5"
      },
      muteHttpExceptions: true,
      followRedirects: true
    });
    if (resp.getResponseCode() >= 400) return { ok: false, error: "Site returned error " + resp.getResponseCode() + ". Try a screenshot instead." };
    html = resp.getContentText();
  } catch(e) {
    return { ok: false, error: "Could not reach that URL: " + e.message };
  }

  const result = {};

  // 1. Try JSON-LD schema.org blocks
  const jsonLdRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = jsonLdRe.exec(html)) !== null) {
    try {
      const obj = JSON.parse(m[1]);
      const items = Array.isArray(obj) ? obj : [obj];
      for (const item of items) {
        const t = (item["@type"] || "").toLowerCase();
        if (!t.match(/residence|house|property|realestate|apartment|condo|land|lot/)) continue;
        const addr = item.address || {};
        if (addr.streetAddress) result.street = addr.streetAddress;
        if (addr.addressLocality) result.city = addr.addressLocality;
        if (addr.addressRegion) result.state = addr.addressRegion;
        if (addr.postalCode) result.zip = String(addr.postalCode).slice(0, 5);
        if (item.numberOfRooms || item.numberOfBedrooms) result.beds = String(item.numberOfBedrooms || item.numberOfRooms);
        if (item.numberOfBathroomsTotal || item.numberOfBathrooms) result.baths = String(item.numberOfBathroomsTotal || item.numberOfBathrooms);
        const fs = item.floorSize || item.livingArea || item.floorArea;
        if (fs) result.sqft = String(fs.value || fs).replace(/[^0-9]/g, "");
        if (item.lotSize) result.acreage = String(item.lotSize.value || item.lotSize).replace(/[^0-9.]/g, "");
        if (item.yearBuilt) result.yearBuilt = String(item.yearBuilt);
        const offers = item.offers || {};
        if (offers.price) result.price = String(offers.price).replace(/[^0-9.]/g, "");
        // Agent info
        const agent = item.agent || item.seller || {};
        if (agent.name) result.agentName = agent.name;
        const agentContact = agent.contactPoint || {};
        if (agentContact.telephone) result.agentPhone = agentContact.telephone;
        if (agentContact.email) result.agentEmail = agentContact.email;
        break;
      }
    } catch(e) {}
  }

  // 2. Fallback: Open Graph + meta description
  if (!result.street) {
    const ogTitle = (html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) || [])[1] || "";
    const metaDesc = (html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) || [])[1] || "";
    const combined = ogTitle + " " + metaDesc;
    // Try to pull price from meta
    const priceM = combined.match(/\$([\d,]+)/);
    if (priceM && !result.price) result.price = priceM[1].replace(/,/g, "");
    // Beds/baths
    const bedsM = combined.match(/(\d+)\s*(?:bed|bd)/i);
    const bathsM = combined.match(/(\d+(?:\.\d)?)\s*(?:bath|ba)\b/i);
    const sqftM = combined.match(/([\d,]+)\s*(?:sq\.?\s*ft|sqft)/i);
    if (bedsM && !result.beds) result.beds = bedsM[1];
    if (bathsM && !result.baths) result.baths = bathsM[1];
    if (sqftM && !result.sqft) result.sqft = sqftM[1].replace(/,/g, "");
    // Try to parse address-ish text from title (e.g. "123 Main St, Phoenix, AZ 85001")
    const addrM = combined.match(/(\d+\s+[A-Za-z0-9 .#'-]+(St|Ave|Rd|Dr|Blvd|Ln|Way|Ct|Pl|Cir|Hwy|Pkwy)[.,]?\s+[A-Za-z ]+,\s*([A-Z]{2})\s+(\d{5}))/i);
    if (addrM) {
      const parts = addrM[1].split(",").map(function(s) { return s.trim(); });
      result.street = parts[0];
      if (parts[1]) {
        const words = parts[1].trim().split(/\s+/);
        const si = words.findIndex(function(w) { return /^[A-Z]{2}$/.test(w); });
        if (si > 0) { result.city = words.slice(0, si).join(" "); result.state = words[si]; }
        else result.city = parts[1].trim();
      }
      if (parts[2]) result.zip = (parts[2].match(/\d{5}/) || [])[0] || "";
    }
    if (ogTitle) result._ogTitle = ogTitle;
  }

  // 3a. Property type → assetType mapping
  // Pull property type from JSON-LD @type, schema propertyType field, or raw HTML text patterns.
  if (!result.assetType) {
    // JSON key patterns (Redfin, Realtor.com, Zillow embed these)
    const ptM = html.match(/["'](?:propertyType|property_type|homeType|home_type|dwellingType|listing_type|listingType)["']\s*:\s*["']([^"']{2,60})["']/i);
    const rawPt = ptM ? ptM[1] : "";
    // Also look for visible text like "Single-family\nProperty Type" or "Property Type: Condo"
    const visibleM = html.match(/(?:property\s*type|home\s*type)[:\s"'<>\/]{1,20}(single.family|multi.family|condo|condominium|townhome|townhouse|co-op|land|lot|vacant\s*land|commercial|multifamily|apartment|mobile\s*home|manufactured)/i);
    const typeSrc = rawPt || (visibleM ? visibleM[1] : "");
    if (typeSrc) {
      const t = typeSrc.toLowerCase();
      if (/land|lot|vacant|acreage|raw/i.test(t)) result.assetType = "Land";
      else if (/multi.family|multifamily|apartment|commercial|retail|office|industrial/i.test(t)) result.assetType = "Commercial Property";
      else result.assetType = "Residential Property (1-4 units)";
    }
    // Also check @type in JSON-LD already parsed above
    if (!result.assetType) {
      const ldTypeM = html.match(/"@type"\s*:\s*"([^"]{3,60})"/i);
      if (ldTypeM) {
        const t = ldTypeM[1].toLowerCase();
        if (/land|lot|vacant/i.test(t)) result.assetType = "Land";
        else if (/multi|apartment|commercial|condo.*complex/i.test(t)) result.assetType = "Commercial Property";
        else if (/residence|house|home|condo|townhouse|singlefamily|single.family/i.test(t)) result.assetType = "Residential Property (1-4 units)";
      }
    }
  }

  // Extract site domain to filter out the site's own emails (support@redfin.com, etc.)
  const siteDomainM = url.match(/^https?:\/\/(?:www\.)?([a-z0-9\-]+\.[a-z]{2,})/i);
  const siteDomain = siteDomainM ? siteDomainM[1].toLowerCase() : "";
  const GENERIC_EMAIL_PREFIXES = /^(?:noreply|no-reply|notifications?|support|info|contact|help|admin|hello|team|sales|marketing|bots?|mailer|donotreply|do-not-reply|unsubscribe|feedback|service|enquir|legal|privacy|press|media|example|user|username|youremail|yourname|name|email)\b/i;
  const LISTING_PLATFORM_DOMAINS = {"redfin.com":1,"zillow.com":1,"loopnet.com":1,"crexi.com":1,"realtor.com":1,"trulia.com":1,"homes.com":1,"movoto.com":1,"homesnap.com":1,"listhub.com":1};
  const FAKE_DOMAINS = /^(?:example|test|sample|fake|placeholder|domain|email|mailinator|guerrillamail|tempmail|throwam|yopmail)\.(?:com|org|net)$/i;
  function isRealAgentEmail(email) {
    if (!email) return false;
    const parts = email.split("@");
    const prefix = parts[0] || "";
    const domain = (parts[1] || "").toLowerCase();
    if (GENERIC_EMAIL_PREFIXES.test(prefix)) return false;
    if (FAKE_DOMAINS.test(domain)) return false;
    if (siteDomain && domain === siteDomain) return false;
    if (LISTING_PLATFORM_DOMAINS[domain]) return false;
    return true;
  }

  // 3. "Listed by" visible text pattern (works on Redfin, many MLS sites)
  if (!result.agentName) {
    const listedByM = html.match(/[Ll]isted\s+by[:\s]+<[^>]+>([^<]{2,60})<\/|[Ll]isted\s+by[:\s"']+([A-Z][a-z]+(?: [A-Z][a-z]+)+)/);
    if (listedByM) result.agentName = (listedByM[1] || listedByM[2]).trim();
  }

  // 4. JSON key patterns for agent name/phone/email in any embedded JSON blobs
  if (!result.agentName) {
    const agentNameM = html.match(/["'](?:listingAgentName|listing_agent_name|agentName|agent_name|agentFullName|brokerName|listingAgent)["']\s*:\s*["']([^"']{2,60})["']/i);
    if (agentNameM) result.agentName = agentNameM[1];
  }
  // Sqft from common non-schema JSON keys (Redfin uses sqFt, others use squareFeet etc.)
  if (!result.sqft) {
    const sqftM = html.match(/["'](?:sqFt|sqft|squareFeet|square_feet|livingAreaSqFt|livingAreaValue|floorArea|sqFtValue|finishedSqFt|totalSqFt)["']\s*:\s*(\d+)/i);
    if (sqftM) result.sqft = sqftM[1];
  }
  if (!result.agentPhone) {
    // Specific agent phone JSON keys
    const agentPhoneM = html.match(/["'](?:agentPhone|agent_phone|listingAgentPhone|listingAgentMobilePhone|brokerPhone|mobilePhone)["']\s*:\s*["']([+\d\s()./-]{7,20})["']/i);
    if (agentPhoneM) result.agentPhone = agentPhoneM[1].trim();
    if (!result.agentPhone && result.agentName) {
      // Search for a phone number within 600 chars of the agent name in the HTML
      const nameEsc = result.agentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const nameVicinity = html.match(new RegExp(nameEsc + "[\\s\\S]{0,600}?(\\(?\\d{3}\\)?[\\s.\\-]\\d{3}[\\s.\\-]\\d{4})"));
      if (nameVicinity) result.agentPhone = nameVicinity[1];
    }
    if (!result.agentPhone) {
      // Phone near "Listed by" / "listing agent" text
      const vicinity = html.match(/(?:[Ll]isted\s+by|[Ll]isting\s+[Aa]gent|[Cc]ontact\s+[Aa]gent)[^<]{0,400}(\(?\d{3}\)?[\s.\-]\d{3}[\s.\-]\d{4})/);
      if (vicinity) result.agentPhone = vicinity[1];
    }
  }
  if (!result.agentEmail) {
    // JSON key first
    const agentEmailM = html.match(/["'](?:agentEmail|agent_email|listingAgentEmail|brokerEmail)["']\s*:\s*["']([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})["']/i);
    const candidate1 = agentEmailM ? agentEmailM[1] : null;
    if (candidate1 && isRealAgentEmail(candidate1)) result.agentEmail = candidate1;
    if (!result.agentEmail) {
      // Email near "listed by" / "agent" text
      const emailVicinityM = html.match(/(?:[Ll]isted\s+by|listing\s+agent|contact\s+agent)[^<]{0,400}([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/);
      const candidate2 = emailVicinityM ? emailVicinityM[1] : null;
      if (candidate2 && isRealAgentEmail(candidate2)) result.agentEmail = candidate2;
    }
  }

  // 5. Zillow __NEXT_DATA__ JSON blob
  if (!result.agentName || !result.agentPhone) {
    const nextDataM = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]{1,300000}?)<\/script>/);
    if (nextDataM) {
      try {
        const ndStr = JSON.stringify(JSON.parse(nextDataM[1]));
        if (!result.agentName) {
          const nm = ndStr.match(/"(?:listingAgentName|agentName|displayName)"\s*:\s*"([^"]{2,60})"/);
          if (nm) result.agentName = nm[1];
        }
        if (!result.agentPhone) {
          const pm = ndStr.match(/"(?:agentPhone|mobilePhone|listingAgentPhone)"\s*:\s*"([+\d\s().\/\-]{7,20})"/);
          if (pm) result.agentPhone = pm[1].trim();
        }
        if (!result.agentEmail) {
          const em = ndStr.match(/"(?:agentEmail|listingAgentEmail)"\s*:\s*"([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})"/);
          if (em && isRealAgentEmail(em[1])) result.agentEmail = em[1];
        }
      } catch(e) {}
    }
  }

  if (Object.keys(result).length === 0) return { ok: false, error: "No structured listing data found on that page. Try uploading a screenshot instead." };
  return { ok: true, data: result };
}

// Run this once from the editor (Run > testNewLeadEmail) to send yourself a sample "New Lead" note without submitting the form or touching the sheet.
function testNewLeadEmail() {
  return notifyNewLead({ role: 'Bird Dog / Connector', name: 'Test Notification', email: 'test@example.com', phone: '555-010-0000', street: '1 Test St', city: 'Tucson', state: 'AZ', zip: '85701',
    assetType: 'Residential Property (1-4 units)', assetSubtype: '', marketStatus: 'On-Market' }, 'test-no-lead');
}
