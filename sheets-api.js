/*
 * OpenMoneybook — Browser-Side Google Sheets API v4 Bridge (PWA Mode, v1.39)
 * =========================================================================
 * Implements a hardened, atomic, validated `window.google.script.run` bridge
 * directly against the user's own Google Sheet via Google Identity Services
 * (OAuth 2.0) + Google Sheets API v4 + Google Drive API v3.
 *
 * v1.39 Guarantees:
 * - Zero clear-before-write data loss (single-row PUT, deleteDimension, write-first + trim-tail).
 * - Full validation parity with Code.gs (validateSheetRow_, EXPENSE/INCOME account checks,
 *   archive cutoff, duplicate ID protection, optimistic concurrency via UpdatedAt).
 * - Live =GOOGLEFINANCE() formula preservation via prepareInvestmentRow_ + USER_ENTERED.
 * - Formatted date reads (&dateTimeRenderOption=FORMATTED_STRING) + serial date fallback.
 * - Canonical archive tab naming (Archived_Transactions_YYYY) with legacy read fallback.
 * - Fail-closed spreadsheet resolution (never silently creates a duplicate blank sheet on error).
 * - IndexedDB-backed FIFO Offline Outbox with idempotent replay, poison-pill dead-letter
 *   isolation, and 401 session-expired recovery hooks.
 *
 * When running inside native Google Apps Script (`script.google.com`), this
 * file detects native `google.script.run` and exits immediately with zero
 * side effects.
 */
(function (global) {
  'use strict';

  if (
    typeof global.google !== 'undefined' &&
    global.google.script &&
    global.google.script.run &&
    !global.google.script.run.__isPwaBridge
  ) {
    return;
  }

  const STORAGE_KEYS = {
    CLIENT_ID: 'omb_pwa_client_id',
    SHEET_ID: 'omb_pwa_sheet_id',
    EMAIL: 'omb_pwa_user_email',
    SHEET_TITLE: 'omb_pwa_sheet_title',
    LINK_MODE: 'omb_pwa_link_mode',
    TOKEN: 'omb_pwa_tok',
    TOKEN_EXP: 'omb_pwa_tok_exp',
    OAUTH_NONCE: 'omb_oauth_nonce',
    OUTBOX_FALLBACK: 'omb_offline_outbox_v2',
    DEAD_LETTER_FALLBACK: 'omb_offline_deadletter_v1'
  };

  const DEFAULT_HEADERS = {
    Transactions: [
      'TransactionID', 'Date', 'Type', 'Category', 'SourceAccount',
      'DestinationAccount', 'PaymentMode', 'Tags', 'Amount', 'Notes',
      'LinkedSplitID', 'LinkedLiabilityID', 'UpdatedAt'
    ],
    Accounts: [
      'AccountID', 'AccountName', 'AccountType', 'InitialBalance', 'IsLiquid', 'UpdatedAt'
    ],
    Liabilities: [
      'LiabilityID', 'LiabilityName', 'PrincipalAmount', 'InterestRate',
      'TenureMonths', 'LinkedCategory', 'StartDate', 'OpeningBalance', 'AsOfDate', 'ContractualEMI', 'UpdatedAt'
    ],
    Investments: [
      'InvestmentID', 'Name', 'Exchange', 'Stock Symbol', 'Category',
      'Currency', 'PurchaseFxRate', 'Quantity', 'Avg Price', 'Invested Value', 'Last Close',
      'Current Invested Value', 'Profit/Loss', '52W Low', '52W High', 'Daily Change', 'UpdatedAt'
    ],
    Splits: [
      'SplitID', 'LinkedTxnID', 'Date', 'GroupName', 'PaidBy',
      'TotalAmount', 'SplitType', 'ParticipantsJSON', 'YourShare',
      'Category', 'Status', 'Notes', 'SettlementsJSON', 'UpdatedAt'
    ],
    Goals: [
      'GoalID', 'Name', 'TargetAmount', 'CurrentAmount', 'TargetDate', 'Priority', 'UpdatedAt'
    ],
    PendingReview: [
      'EntryID', 'Date', 'Type', 'Category', 'SourceAccount',
      'DestinationAccount', 'PaymentMode', 'Tags', 'Amount', 'Notes', 'Status', 'UpdatedAt'
    ],
    History: [
      'HistoryID', 'DeletedAt', 'SourceSheet', 'RecordID', 'Summary', 'RawJSON'
    ],
    Config: [
      'SettingKey', 'SettingValue'
    ]
  };

  const ID_COL_BY_SHEET = {
    Transactions: 'TransactionID',
    Accounts: 'AccountID',
    Liabilities: 'LiabilityID',
    Investments: 'InvestmentID',
    Splits: 'SplitID',
    Goals: 'GoalID',
    PendingReview: 'EntryID',
    History: 'HistoryID',
    Config: 'SettingKey'
  };

  const INTERNAL_CONFIG_KEYS = {
    LastArchiveCutoffYear: true, LastArchiveCutoff: true, ArchiveOperationState:true, LastArchiveAt:true,
    PendingApprovalOp:true, PendingRevertSettlementOp:true, PendingSettlementOp:true, PendingDeleteOp:true,
    PendingRenameOp:true, PendingUnlinkOp:true, BaseCurrencyLocked:true,
    PendingArchiveOp: true,
    PendingCurrencyOverrideOp: true,
    PendingSplitOp: true,
    PendingAccountRenameOp: true,
    PrivacyCoverFailCount: true,
    PrivacyCoverLockUntil: true,
    SchemaVersion: true
  };

  const ALLOWED_TXN_TYPES = {
    EXPENSE: true, INCOME: true, TRANSFER: true,
    HELP_GIVEN: true, PAID_BACK: true, RECEIVED_BACK: true
  };

  const CURRENCY_DECIMALS = {
    JPY: 0, IDR: 0, KRW: 0, VND: 0, CLP: 0,
    KWD: 3, BHD: 3, OMR: 3, JOD: 3, TND: 3
  };

  const ALLOWED_CURRENCY_CODES = new Set([
    'INR', 'USD', 'EUR', 'GBP', 'AED', 'AUD', 'CAD', 'CHF', 'CNY', 'HKD',
    'IDR', 'JPY', 'KRW', 'KWD', 'MYR', 'NZD', 'OMR', 'PHP', 'PLN', 'QAR',
    'SAR', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'VND', 'ZAR', 'BRL', 'MXN', 'BHD','JOD','NOK','DKK','NGN','KES','PKR','BDT'
  ]);

  const FORMULA_INJECTION_RE = /^[\s]*[=+\-@\t\r]/;
  const PLAIN_NUMBER_RE = /^\s*-?\d+(?:\.\d+)?\s*$/;
  const ID_REGEX = /^[A-Za-z0-9_.:-]{1,128}$/;
  const TICKER_REGEX = /^[A-Za-z0-9._:-]{1,32}$/;
  const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
  const MAX_TEXT_LEN = 4000;
  const MAX_JSON_LEN = 45000;
  const MAX_AMOUNT_BOUND = 1e13;
  const JSON_FIELDS = { ParticipantsJSON: true, SettlementsJSON: true, RawJSON: true };
  const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  let _verSeqCounter = 0;
  function makeVersionToken() {
    _verSeqCounter = (_verSeqCounter + 1) % 100000;
    let uid = '';
    try {
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const bytes = new Uint8Array(6);
        crypto.getRandomValues(bytes);
        uid = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (e) {}
    if (!uid) {
      const r1 = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
      const r2 = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
      uid = r1 + r2;
    }
    const seq = String(_verSeqCounter).padStart(5, '0');
    return new Date().toISOString() + '#' + uid + '-' + seq;
  }

  function assertAmountPrecision(amount, baseCcy, sheetName) {
    if (amount === undefined || amount === null || amount === '') return;
    const n = Number(amount);
    if (!isFinite(n)) return;
    const dec = getCurrencyDecimals(baseCcy);
    const scale = Math.pow(10, dec);
    const scaled = n * scale;
    if (!Number.isSafeInteger(Math.round(scaled)) || Number(n.toFixed(dec)) !== n) {
      throw new Error('Validation error (' + sheetName + '): Amount ' + n + ' exceeds ' + dec + ' decimal places for ' + baseCcy + '.');
    }
  }

  function assertNoIncompleteArchive(cfgMap) {
    for (const key of Object.keys(cfgMap||{})) {
      if (!/^(ArchiveOperationState|Pending\w+Op)$/.test(key) || !cfgMap[key]) continue;
      let item;
      try { item=JSON.parse(cfgMap[key]); } catch (_) {}
      if (!item || !item.status) throw Error('CORRUPT_OPERATION_JOURNAL: '+key);
      if (item.status!=='COMPLETED') throw Error('ARCHIVE_IN_PROGRESS: Resume '+key+' in the original writer first.');
    }
  }

  function getCurrencyDecimals(ccyCode) {
    const code = String(ccyCode || 'INR').trim().toUpperCase();
    return Object.prototype.hasOwnProperty.call(CURRENCY_DECIMALS, code) ? CURRENCY_DECIMALS[code] : 2;
  }

  function isValidCurrencyLocale(val) {
    const s = String(val || '').trim();
    if (!s) return false;
    const parts = s.split('|');
    if (parts.length < 2) return false;
    const code = String(parts[0] || '').trim().toUpperCase();
    const loc = String(parts[1] || '').trim();
    return ALLOWED_CURRENCY_CODES.has(code) && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(loc);
  }

  function sanitizeCell(val, allowServerFormula) {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number' || typeof val === 'boolean') return val;
    const s = String(val);
    if (allowServerFormula && s.startsWith('=')) return s;
    if (PLAIN_NUMBER_RE.test(s)) return s.trim();
    if (FORMULA_INJECTION_RE.test(s)) return "'" + s;
    return s;
  }

  function normalizeKey(s) {
    let out = String(s || '');
    if (typeof out.normalize === 'function') out = out.normalize('NFKC');
    return out.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function excelSerialToIsoDate(val) {
    if (typeof val !== 'number' || !isFinite(val) || val < 20000 || val > 80000) return val;
    const utcMs = Math.round((val - 25569) * 86400 * 1000);
    const d = new Date(utcMs);
    if (isNaN(d.getTime())) return val;
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return yyyy + '-' + mm + '-' + dd;
  }

  function normalizeDateCell(val) {
    if (typeof val === 'number' && val >= 20000 && val <= 80000) {
      return excelSerialToIsoDate(val);
    }
    return val;
  }

  function isValidIsoDate(val) {
    if (val === null || val === undefined) return false;
    const s = String(val).trim();
    if (!ISO_DATE_RE.test(s)) return false;
    const parts = s.slice(0, 10).split('-').map(Number);
    const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    return d.getUTCFullYear() === parts[0] && (d.getUTCMonth() + 1) === parts[1] && d.getUTCDate() === parts[2];
  }

  function coerceStrictNumber(sheetName, field, rawVal, minV, maxV, required) {
    if (rawVal === undefined || rawVal === null || rawVal === '') {
      if (required) throw new Error('Validation error (' + sheetName + "): Missing required numeric field '" + field + "'.");
      return undefined;
    }
    const n = Number(rawVal);
    if (!isFinite(n)) {
      throw new Error('Validation error (' + sheetName + "): Field '" + field + "' must be a finite number.");
    }
    if (n < minV || n > maxV) {
      throw new Error('Validation error (' + sheetName + "): Field '" + field + "' out of bounds (" + minV + '..' + maxV + ').');
    }
    return n;
  }

  function parseIsoUtcMs_(dateStr) {
    const m = String(dateStr || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return NaN;
    return Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  }
  
  /**
   * Server-authoritative loan payoff balance at cutoffIsoStr (YYYY-MM-DD).
   * Mirrors frontend computeLoanMetrics() exact monthly-compounding convention
   * (bal + unpaidInterest, 30.4375-day months, LinkedLiabilityID + unique LinkedCategory fallback).
   */
  function computeLoanBalanceOnServer_(loanObj, preCutoffTxns, allLiabilities, cutoffIsoStr, tz, decOpt) {
    const origP = Math.max(0, Number(loanObj.PrincipalAmount) || 0);
    const hasOpening = loanObj.OpeningBalance !== undefined && loanObj.OpeningBalance !== "" && loanObj.OpeningBalance !== null && isFinite(Number(loanObj.OpeningBalance));
    const startPrincipal = hasOpening ? Math.max(0, Number(loanObj.OpeningBalance)) : origP;
    const annualRate = Math.max(0, Number(loanObj.InterestRate) || 0);
    const r = (annualRate / 100) / 12;
  
    const lid = String(loanObj.LiabilityID || "").trim();
    const linkedCat = String(loanObj.LinkedCategory || "").trim().toLowerCase();
    const asOfStr = loanObj.AsOfDate;
    const startStr = loanObj.StartDate;
    const asOfMs = parseIsoUtcMs_(asOfStr);
    const startMs = parseIsoUtcMs_(startStr);
    const cutoffMs = parseIsoUtcMs_(cutoffIsoStr);
  
    let loansSharingCat = 0;
    if (linkedCat && Array.isArray(allLiabilities)) {
      for (let i = 0; i < allLiabilities.length; i++) {
        if (String(allLiabilities[i].LinkedCategory || "").trim().toLowerCase() === linkedCat) {
          loansSharingCat++;
        }
      }
    }
    const allowCatFallback = (loansSharingCat === 1);
  
    const payments = [];
    for (let i = 0; i < preCutoffTxns.length; i++) {
      const t = preCutoffTxns[i];
      if (t.Type !== "EXPENSE") continue;
      const tLid = String(t.LinkedLiabilityID || "").trim();
      const matched = tLid
        ? (tLid === lid)
        : (allowCatFallback && String(t.Category || "").trim().toLowerCase() === linkedCat);
      if (!matched) continue;
      const amt = Number(t.Amount) || 0;
      const pMs = parseIsoUtcMs_(t.DateStr);
      if (amt > 0 && isFinite(pMs) && (hasOpening && isFinite(asOfMs) || !isFinite(startMs) || pMs >= startMs) && (!isFinite(asOfMs) || pMs > asOfMs) && (!isFinite(cutoffMs) || pMs <= cutoffMs)) {
        payments.push({ amt: amt, ms: pMs });
      }
    }
    payments.sort(function(a, b) { return a.ms - b.ms; });
  
    let bal = startPrincipal;
    let unpaidInterest = 0;
    let prevMs = isFinite(asOfMs) ? asOfMs : (isFinite(startMs) ? startMs : NaN);
    if (!isFinite(prevMs)) {
      prevMs = payments.length ? (payments[0].ms - 30 * 86400000) : cutoffMs;
    }
  
    function accrueMonths(principal, fromMs, toMs) {
      const months = Math.max(0, (toMs - fromMs) / (30.4375 * 86400000));
      if (principal <= 0 || r <= 0 || months <= 0) return 0;
      return principal * (Math.pow(1 + r, months) - 1);
    }
  
    for (let i = 0; i < payments.length; i++) {
      const p = payments[i];
      unpaidInterest += accrueMonths(bal + unpaidInterest, prevMs, p.ms);
      const intApplied = Math.min(p.amt, unpaidInterest);
      unpaidInterest -= intApplied;
      const prinApplied = Math.min(bal, Math.max(0, p.amt - intApplied));
      bal = Math.max(0, bal - prinApplied);
      if (p.ms > prevMs) prevMs = p.ms;
    }
  
    const notYetStarted = Boolean(isFinite(startMs) && isFinite(cutoffMs) && startMs > cutoffMs && !(hasOpening && isFinite(asOfMs) && asOfMs<=cutoffMs) && payments.length === 0);
    if (notYetStarted) {
      bal = 0;
      unpaidInterest = 0;
    } else if ((bal + unpaidInterest) > 0 && isFinite(cutoffMs) && cutoffMs > prevMs) {
      unpaidInterest += accrueMonths(bal + unpaidInterest, prevMs, cutoffMs);
    }
    const lDec = (decOpt !== undefined && decOpt !== null) ? decOpt : 2;
    return lDec === 0 ? Math.round(bal + unpaidInterest) : Number((bal + unpaidInterest).toFixed(lDec));
  }

  function sameRecord(name,existing,incoming) {
    return DEFAULT_HEADERS[name].every(k=>{
      if (k==='UpdatedAt'||(name==='Investments' && ['Current Invested Value','Profit/Loss','52W Low','52W High','Daily Change'].includes(k))) return true;
      const a=existing[k]??'',b=incoming[k]??'';
      if (String(a)===String(b)) return true;
      return ['Amount','Quantity','InitialBalance','Avg Price','PurchaseFxRate','TotalAmount','YourShare'].includes(k) &&
        a!=='' && b!=='' && Number(a)===Number(b);
    });
  }
  function assertReplay(name,existing,incoming) {
    if(!sameRecord(name,existing,incoming)) throw Error('DUPLICATE_ID: Different contents for '+name+'. Review the existing entry.');
  }
  async function assertAccountUnused(name) {
    const key=normalizeKey(name);
    for(const sheet of [...unit.props.keys()].filter(n=>/^(Transactions|PendingReview|(?:Archived_)?Transactions_\d{4})$/.test(n))) {
      const t=await readSheetRaw(sheet);
      if (t.rows.some(r=>['SourceAccount','DestinationAccount'].some(k=>normalizeKey(r[t.headers.indexOf(k)])===key))) throw Error('Validation error: This account has linked records in '+sheet);
    }
  }
  function validateSheetRow(sheetName, rowObj, isPartialUpdate) {
    if (!rowObj || typeof rowObj !== 'object' || Array.isArray(rowObj)) {
      throw new Error('Validation error (' + sheetName + '): Record payload must be a JSON object.');
    }
    Object.keys(rowObj).forEach((k) => {
      if (k.charAt(0) === '_') return;
      const v = rowObj[k];
      if (typeof v === 'string') {
        const cap = JSON_FIELDS[k] ? MAX_JSON_LEN : MAX_TEXT_LEN;
        if (v.length > cap) {
          throw new Error('Validation error (' + sheetName + "): Field '" + k + "' exceeds max length of " + cap + ' characters.');
        }
      }
    });

    const primaryIdCol = (DEFAULT_HEADERS[sheetName] && DEFAULT_HEADERS[sheetName][0]) || '';
    if (primaryIdCol && sheetName !== 'Config') {
      if (!isPartialUpdate && !String(rowObj[primaryIdCol] || '').trim()) {
        throw new Error('Validation error (' + sheetName + "): Missing required ID field '" + primaryIdCol + "'.");
      }
      if (rowObj[primaryIdCol] !== undefined && String(rowObj[primaryIdCol]).trim() !== '') {
        if (!ID_REGEX.test(String(rowObj[primaryIdCol]).trim())) {
          throw new Error('Validation error (' + sheetName + "): Invalid ID format in '" + primaryIdCol + "'.");
        }
      }
    }

    const req = !isPartialUpdate;
    const hasField = (f) => Object.prototype.hasOwnProperty.call(rowObj, f);

    ['AccountName', 'SourceAccount', 'DestinationAccount', 'Category', 'PaidBy', 'GroupName'].forEach((af) => {
      if (typeof rowObj[af] === 'string') {
        let s = rowObj[af];
        if (typeof s.normalize === 'function') s = s.normalize('NFKC');
        s = s.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
        if (PROTOTYPE_KEYS.has(s.toLowerCase())) {
          throw new Error('Validation error (' + sheetName + "): Reserved key not allowed in '" + af + "'.");
        }
        rowObj[af] = s;
      }
    });

    if (sheetName === 'Transactions' || sheetName === 'PendingReview') {
      if (req || hasField('Type')) {
        const ty = String(rowObj.Type || '').trim().toUpperCase();
        if (!ALLOWED_TXN_TYPES[ty]) {
          throw new Error('Validation error (' + sheetName + "): Invalid Type '" + ty + "'.");
        }
        rowObj.Type = ty;
      }
      if (req || hasField('Amount')) {
        const nAmt = coerceStrictNumber(sheetName, 'Amount', rowObj.Amount, 0, MAX_AMOUNT_BOUND, true);
        if (sheetName==='Transactions' && !(nAmt>0)) throw Error('Validation error: Transaction amount must be positive.');
        if (nAmt !== undefined) rowObj.Amount = nAmt;
      }
      if (req || hasField('Date')) {
        if (!isValidIsoDate(rowObj.Date)) {
          throw new Error('Validation error (' + sheetName + "): Invalid Date '" + String(rowObj.Date || '') + "'. Expected YYYY-MM-DD.");
        }
        if (typeof rowObj.Date === 'string' && /T00:00:00(?:\.000)?Z$/i.test(rowObj.Date.trim())) {
          rowObj.Date = rowObj.Date.trim().slice(0, 10);
        }
      }
      const normType = String(rowObj.Type || '').toUpperCase();
      if (normType === 'TRANSFER') {
        const sAcc = String(rowObj.SourceAccount || '').trim().toLowerCase();
        const dAcc = String(rowObj.DestinationAccount || '').trim().toLowerCase();
        if (sheetName === 'Transactions' && (req || hasField('Type') || hasField('SourceAccount') || hasField('DestinationAccount'))) {
          if (!sAcc || !dAcc) {
            throw new Error('Validation error (Transactions): TRANSFER requires both SourceAccount and DestinationAccount.');
          }
        }
        if (sAcc && dAcc && sAcc === dAcc) {
          throw new Error('Validation error (' + sheetName + '): Cannot transfer from an account to itself.');
        }
      } else if (sheetName === 'Transactions' && (normType === 'EXPENSE' || normType === 'HELP_GIVEN' || normType === 'PAID_BACK') && (req || hasField('Type') || hasField('SourceAccount'))) {
        const sAcc = String(rowObj.SourceAccount || '').trim();
        if (!sAcc || /^friend:/i.test(sAcc) || /^split:/i.test(sAcc)) {
          throw new Error('Validation error (Transactions): ' + normType + ' requires SourceAccount.');
        }
      } else if (sheetName === 'Transactions' && (normType === 'INCOME' || normType === 'RECEIVED_BACK') && (req || hasField('Type') || hasField('DestinationAccount'))) {
        const dAcc = String(rowObj.DestinationAccount || '').trim();
        if (!dAcc || /^friend:/i.test(dAcc) || /^split:/i.test(dAcc)) {
          throw new Error('Validation error (Transactions): ' + normType + ' requires DestinationAccount.');
        }
      }
    } else if (sheetName === 'Accounts') {
      if (req || hasField('AccountName')) {
        if (!String(rowObj.AccountName || '').trim()) {
          throw new Error('Validation error (Accounts): AccountName is required.');
        }
      }
      if (req || hasField('InitialBalance')) {
        const nBal = coerceStrictNumber('Accounts', 'InitialBalance', rowObj.InitialBalance, -MAX_AMOUNT_BOUND, MAX_AMOUNT_BOUND, true);
        if (nBal !== undefined) rowObj.InitialBalance = nBal;
      }
      if (hasField('IsLiquid') && rowObj.IsLiquid !== undefined && rowObj.IsLiquid !== '') {
        if (rowObj.IsLiquid === true || rowObj.IsLiquid === 'true') rowObj.IsLiquid = true;
        else if (rowObj.IsLiquid === false || rowObj.IsLiquid === 'false') rowObj.IsLiquid = false;
        else throw new Error('Validation error (Accounts): IsLiquid must be strictly boolean true or false.');
      }
    } else if (sheetName === 'Liabilities') {
      if (req && !String(rowObj.LiabilityName || '').trim()) {
        throw new Error('Validation error (Liabilities): LiabilityName is required.');
      }
      ['PrincipalAmount', 'InterestRate', 'TenureMonths', 'OpeningBalance', 'ContractualEMI'].forEach((f) => {
        const minV = f === 'TenureMonths' ? 1 : 0;
        const maxV = f === 'InterestRate' ? 200 : (f === 'TenureMonths' ? 1200 : MAX_AMOUNT_BOUND);
        const isOptionalNum = (f === 'OpeningBalance' || f === 'ContractualEMI');
        const nVal = coerceStrictNumber('Liabilities', f, rowObj[f], minV, maxV, req && !isOptionalNum);
        if (nVal !== undefined) rowObj[f] = nVal;
      });
      if (rowObj.StartDate && !isValidIsoDate(rowObj.StartDate)) {
        throw new Error('Validation error (Liabilities): Invalid StartDate.');
      }
      if (rowObj.AsOfDate && !isValidIsoDate(rowObj.AsOfDate)) {
        throw new Error('Validation error (Liabilities): Invalid AsOfDate.');
      }
    } else if (sheetName === 'Investments') {
      if (req && !String(rowObj.Name || '').trim()) {
        throw new Error('Validation error (Investments): Name is required.');
      }
      if (req || hasField('Quantity')) {
        const q = coerceStrictNumber('Investments', 'Quantity', rowObj.Quantity, 0, MAX_AMOUNT_BOUND, true);
        if (q !== undefined) rowObj.Quantity = q;
      }
      if (req || hasField('Avg Price')) {
        const p = coerceStrictNumber('Investments', 'Avg Price', rowObj['Avg Price'], 0, MAX_AMOUNT_BOUND, true);
        if (p !== undefined) rowObj['Avg Price'] = p;
      }
    } else if (sheetName === 'Splits') {
      if (req || hasField('TotalAmount')) {
        const t = coerceStrictNumber('Splits', 'TotalAmount', rowObj.TotalAmount, 0, MAX_AMOUNT_BOUND, true);
        if (t !== undefined) rowObj.TotalAmount = t;
      }
      if (req || hasField('YourShare')) {
        const y = coerceStrictNumber('Splits', 'YourShare', rowObj.YourShare, 0, MAX_AMOUNT_BOUND, false);
        if (y !== undefined) rowObj.YourShare = y;
      }
      if (req || hasField('Date')) {
        if (!isValidIsoDate(rowObj.Date)) throw new Error('Validation error (Splits): Invalid Date.');
      }
    } else if (sheetName === 'Goals') {
      if (req && !String(rowObj.Name || '').trim()) throw new Error('Validation error (Goals): Name is required.');
      if (req || hasField('TargetAmount')) {
        const ta = coerceStrictNumber('Goals', 'TargetAmount', rowObj.TargetAmount, 0, MAX_AMOUNT_BOUND, true);
        if (ta !== undefined) rowObj.TargetAmount = ta;
      }
      if (hasField('CurrentAmount') && rowObj.CurrentAmount !== '' && rowObj.CurrentAmount !== undefined) {
        const ca = coerceStrictNumber('Goals', 'CurrentAmount', rowObj.CurrentAmount, 0, MAX_AMOUNT_BOUND, false);
        if (ca !== undefined) rowObj.CurrentAmount = ca;
      }
    }
  }

  function prepareInvestmentRow(data, baseCurrency) {
    const out = Object.assign({}, data);
    const serverFormulaCols = {};
    const cls = String(out.Category || '').trim();
    const exch = String(out.Exchange || '').trim().toUpperCase();
    const sym = String(out['Stock Symbol'] || '').trim().toUpperCase();
    const assetCcy = String(out.Currency || baseCurrency || 'INR').trim().toUpperCase();
    const baseCcy = String(baseCurrency || 'INR').trim().toUpperCase();
    const avgP = Number(out['Avg Price']) || 0;
    const qty = Number(out.Quantity) || 0;

    const needsFx = Boolean(assetCcy && baseCcy && assetCcy !== baseCcy);
    if (needsFx && (!TICKER_REGEX.test(assetCcy) || !TICKER_REGEX.test(baseCcy))) {
      throw new Error('Invalid currency code.');
    }
    const purchaseFxRate = Number(out.PurchaseFxRate);
    const hasExplicitFx = needsFx && isFinite(purchaseFxRate) && purchaseFxRate > 0;
    const rawCost = Number((qty * avgP).toFixed(4));
    const fxExpr = needsFx ? (' * GOOGLEFINANCE("CURRENCY:' + assetCcy + baseCcy + '")') : '';

    out.Currency = assetCcy;
    out.Quantity = qty;
    out['Avg Price'] = avgP;

    const invDec = getCurrencyDecimals(baseCcy);
    if (needsFx) {
      if (!hasExplicitFx) {
        throw new Error('Validation error (Investments): PurchaseFxRate is required for foreign-currency holdings (' + assetCcy + ' in a ' + baseCcy + ' sheet) so historical cost basis never drifts with live FX.');
      }
      out['Invested Value'] = invDec === 0 ? Math.round(rawCost * purchaseFxRate) : Number((rawCost * purchaseFxRate).toFixed(invDec));
    } else {
      out['Invested Value'] = invDec === 0 ? Math.round(qty * avgP) : Number((qty * avgP).toFixed(invDec));
    }

    if (cls !== 'FD' && sym) {
      if ((exch && !TICKER_REGEX.test(exch)) || !TICKER_REGEX.test(sym)) {
        throw new Error("Invalid ticker or exchange format. Use letters, numbers, '.', ':', '_', or '-' only.");
      }
      const ticker = exch ? (exch + ':' + sym) : sym;
      const errTag = needsFx ? '"#FX_NA"' : '"#N/A"';

      out['Last Close'] = '=IFERROR(GOOGLEFINANCE("' + ticker + '", "price")' + fxExpr + ', ' + errTag + ')';
      out['52W Low'] = '=IFERROR(GOOGLEFINANCE("' + ticker + '", "low52")' + fxExpr + ', ' + errTag + ')';
      out['52W High'] = '=IFERROR(GOOGLEFINANCE("' + ticker + '", "high52")' + fxExpr + ', ' + errTag + ')';
      out['Daily Change'] = '=IFERROR(GOOGLEFINANCE("' + ticker + '", "change")' + fxExpr + ', 0)';

      serverFormulaCols['Last Close'] = true;
      serverFormulaCols['52W Low'] = true;
      serverFormulaCols['52W High'] = true;
      serverFormulaCols['Daily Change'] = true;
    } else {
      const rawSpotVal = data['Last Close'];
      const rawSpotStr = typeof rawSpotVal === 'string' ? rawSpotVal.trim() : '';
      const rawSpot = Number(rawSpotVal);
      const hasExplicitSpot = rawSpotVal !== undefined && rawSpotVal !== '' && rawSpotVal !== null && isFinite(rawSpot) && rawSpot > 0;
      const spotPrice = hasExplicitSpot ? rawSpot : avgP;
      if (needsFx) {
        if (rawSpotStr.startsWith('=')) throw Error('Validation error: Manual quotes must be numeric.');
        {
          const alreadyConverted = hasExplicitSpot && data.SpotIsNative !== true;
          if (alreadyConverted) {
            out['Last Close'] = String(spotPrice);
            out['52W Low'] = String(spotPrice);
            out['52W High'] = String(spotPrice);
          } else {
            out['Last Close'] = '=IFERROR(' + spotPrice + fxExpr + ', "#FX_NA")';
            out['52W Low'] = out['Last Close'];
            out['52W High'] = out['Last Close'];
            serverFormulaCols['Last Close'] = true;
            serverFormulaCols['52W Low'] = true;
            serverFormulaCols['52W High'] = true;
          }
        }
      } else {
        out['Last Close'] = spotPrice;
        out['52W Low'] = spotPrice;
        out['52W High'] = spotPrice;
      }
      out['Daily Change'] = 0;
    }
    if (serverFormulaCols['Last Close']) {
      out['Current Invested Value']='=IFERROR(INDEX(K:K,ROW())*INDEX(H:H,ROW()),"#N/A")';
      out['Profit/Loss']='=IFERROR(INDEX(L:L,ROW())-INDEX(J:J,ROW()),"#N/A")';
      serverFormulaCols['Current Invested Value']=serverFormulaCols['Profit/Loss']=true;
    } else {
      out['Current Invested Value']=Number((Number(out['Last Close'])*qty).toFixed(invDec));
      out['Profit/Loss']=Number((out['Current Invested Value']-out['Invested Value']).toFixed(invDec));
    }
    return { row: out, serverFormulaCols };
  }

  function colIndexToLetter(idx) {
    let n = idx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  function extractSpreadsheetId(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const m = s.match(/^https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]{15,})(?:[/?#]|$)/i);
    if (m) return m[1];
    if (/^[a-zA-Z0-9_-]{15,}$/.test(s)) return s;
    return '';
  }

  const state = {
    accessToken: '',
    tokenExpiresAt: 0,
    tokenClient: null,
    gisLoaded: false,
    email: (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEYS.EMAIL)) || '',
    spreadsheetId: (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEYS.SHEET_ID)) || '',
    spreadsheetTitle: (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEYS.SHEET_TITLE)) || '',
    linkMode: (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEYS.LINK_MODE)) || '',
    writeQueue: Promise.resolve(),
    sheetIdMap: {}
  };

  function isSharedDeviceModeActive() {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem('omb_shared_device_mode') === 'true';
    } catch (e) {
      return false;
    }
  }

  function isIsolatedNativeOrigin() {
    return isNativeCapacitorApp() || isNativeTauriApp();
  }

  let vaultChain = Promise.resolve(), vaultWarning = '', nativeKeys = null;
  async function nativeVault(value) {
    const plugin = global.Capacitor?.Plugins?.OpenMoneybookWidget;
    if (plugin?.sessionVault) return (await plugin.sessionVault(value == null ? {} : {value})).value;
    const host = global.__TAURI_INTERNALS__ || global.__TAURI__?.core;
    if (host?.invoke) return host.invoke('session_vault', {value:value ?? null});
    throw Error('Native session store unavailable');
  }
  function rememberConnection() {
    if (!isIsolatedNativeOrigin()) return;
    const value = !state.spreadsheetId || isSharedDeviceModeActive() ? '' : JSON.stringify({
      id:state.spreadsheetId, title:state.spreadsheetTitle, email:state.email, mode:state.linkMode,
      client:getClientId(), customClient:!!localStorage.getItem(STORAGE_KEYS.CLIENT_ID), customRedirect:!!localStorage.getItem('omb_pwa_oauth_redirect'), redirect:getOAuthRedirectUri(), legacy:_useLegacySheetsScope,
      token:state.email ? state.accessToken : '', expires:state.tokenExpiresAt
    });
    vaultChain = vaultChain.then(()=>nativeVault(value)).then(()=>{vaultWarning='';}).catch(()=>{
      vaultWarning='Device could not remember the session. Keep a copy of your Sheet link.';
      if (typeof global.showToast==='function') global.showToast(vaultWarning,false);
    });
    return vaultChain;
  }
  async function restoreConnection() {
    if (!isIsolatedNativeOrigin() || isSharedDeviceModeActive()) return;
    try {
      const saved = JSON.parse((await nativeVault()) || 'null');
      if (!saved) { if (state.spreadsheetId) await rememberConnection(); return; }
      if (!/^[\w-]+$/.test(saved.id) || (state.spreadsheetId && state.spreadsheetId!==saved.id)) return;
      if (!state.spreadsheetId && saved.customClient && saved.client) setClientId(saved.client);
      if (!state.spreadsheetId && saved.customRedirect && saved.redirect) setOAuthRedirectUri(saved.redirect);
      if (!state.spreadsheetId) {
        setSpreadsheetId(saved.id,saved.title); setLinkMode(saved.mode);
        _useLegacySheetsScope=!!saved.legacy;
        if (_useLegacySheetsScope) localStorage.setItem('omb_pwa_legacy_scope','1');
        localStorage.setItem('omb_privacy_lock_hint','1');
        global.document?.documentElement?.classList.add('omb-boot-locked');
      }
      if (saved.email && (!state.email || state.email===saved.email) && localStorage.getItem('omb_signed_out')!=='1') {
        state.email=saved.email;
        localStorage.setItem(STORAGE_KEYS.EMAIL,saved.email);
        if (saved.token && !state.accessToken && saved.client===getClientId() && Number(saved.expires)>Date.now()+60000) {
          state.accessToken=saved.token; state.tokenExpiresAt=Number(saved.expires);
        }
      }
      installBridge();
    } catch (_) { vaultWarning='Session restore unavailable. Reconnect to the original Sheet.'; }
  }
  async function nativeState() {
    nativeKeys = await crypto.subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},false,['wrapKey','unwrapKey']);
    const spki=await crypto.subtle.exportKey('spki',nativeKeys.publicKey);
    return makeOAuthNonce()+'_key_'+btoa(String.fromCharCode(...new Uint8Array(spki))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  }
  async function acceptNativeResponse(url) {
    try {
      const params=new URLSearchParams(String(url).split('?')[1]||'');
      const outer=params.get('state')||'';
      if (!nativeKeys || !_nativeOAuthState || outer.replace(/^win_\d{4,5}_/,'')!==_nativeOAuthState) throw Error();
      const bytes=k=>Uint8Array.from(atob(params.get(k)),c=>c.charCodeAt(0));
      const secret=await crypto.subtle.unwrapKey('raw',bytes('key'),nativeKeys.privateKey,'RSA-OAEP','AES-GCM',false,['decrypt']);
      const text=new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes('iv')},secret,bytes('sealed')));
      if(new URLSearchParams(text).get('state')!==outer) throw Error();
      nativeKeys=null;
      return handleNativeOAuthCallback('?'+text);
    } catch (_) {
      const error='Unable to validate sign-in. Update the hosted callback page and reconnect.';
      if (_pendingNativeOAuth) { _pendingNativeOAuth.reject(Error(error)); _pendingNativeOAuth=null; }
      return {ok:false,error};
    }
  }
  function persistToken(tok, exp) {
    if(isIsolatedNativeOrigin())return; // Persist only after successful identity verification.
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(STORAGE_KEYS.TOKEN, tok);
        sessionStorage.setItem(STORAGE_KEYS.TOKEN_EXP, String(exp));
      }
    } catch (e) {}
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(STORAGE_KEYS.TOKEN);
        localStorage.removeItem(STORAGE_KEYS.TOKEN_EXP);
      }
    } catch (e) {}
  }

  function clearPersistedToken() {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(STORAGE_KEYS.TOKEN);
        sessionStorage.removeItem(STORAGE_KEYS.TOKEN_EXP);
      }
    } catch (e) {}
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(STORAGE_KEYS.TOKEN);
        localStorage.removeItem(STORAGE_KEYS.TOKEN_EXP);
      }
    } catch (e) {}
  }

  function persistOAuthNonce(nonce) {
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(STORAGE_KEYS.OAUTH_NONCE, nonce); } catch (e) {}
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEYS.OAUTH_NONCE, nonce); } catch (e) {}
  }

  function readOAuthNonce() {
    let val = '';
    try { if (typeof sessionStorage !== 'undefined') val = sessionStorage.getItem(STORAGE_KEYS.OAUTH_NONCE) || ''; } catch (e) {}
    if (!val) {
      try { if (typeof localStorage !== 'undefined') val = localStorage.getItem(STORAGE_KEYS.OAUTH_NONCE) || ''; } catch (e) {}
    }
    return val;
  }

  function clearOAuthNonce() {
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(STORAGE_KEYS.OAUTH_NONCE); } catch (e) {}
    try { if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEYS.OAUTH_NONCE); } catch (e) {}
  }

  function setLinkMode(mode) {
    const clean = (mode === 'fresh' || mode === 'existing') ? mode : '';
    state.linkMode = clean;
    try {
      if (typeof localStorage !== 'undefined') {
        if (clean) localStorage.setItem(STORAGE_KEYS.LINK_MODE, clean);
        else localStorage.removeItem(STORAGE_KEYS.LINK_MODE);
      }
    } catch (e) {}
  }

  function getConfig() {
    return global.OPENMONEYBOOK_PWA_CONFIG || {
      GOOGLE_CLIENT_ID: '',
      DEFAULT_SPREADSHEET_NAME: 'OpenMoneybook Ledger',
      SCOPES: 'https://www.googleapis.com/auth/drive.file openid email profile', LEGACY_SHEETS_SCOPE: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file openid email profile',
      APP_VERSION: '1.51.1'
    };
  }

  function getClientId() {
    const override = (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEYS.CLIENT_ID)) || '';
    if (override.trim()) return override.trim();
    return String(getConfig().GOOGLE_CLIENT_ID || '').trim();
  }

  function setClientId(id) {
    const clean = String(id || '').trim();
    if (typeof localStorage !== 'undefined') {
      if (clean) localStorage.setItem(STORAGE_KEYS.CLIENT_ID, clean);
      else localStorage.removeItem(STORAGE_KEYS.CLIENT_ID);
    }
    state.tokenClient = null;
  }

  function setSpreadsheetId(id, title) {
    state.spreadsheetId = String(id || '').trim();
    if (title !== undefined) state.spreadsheetTitle = String(title || '');
    if (typeof localStorage !== 'undefined') {
      if (state.spreadsheetId) localStorage.setItem(STORAGE_KEYS.SHEET_ID, state.spreadsheetId);
      else localStorage.removeItem(STORAGE_KEYS.SHEET_ID);
      if (state.spreadsheetTitle) localStorage.setItem(STORAGE_KEYS.SHEET_TITLE, state.spreadsheetTitle);
      else localStorage.removeItem(STORAGE_KEYS.SHEET_TITLE);
    }
  }

  function loadGisScript() {
    if (state.gisLoaded && global.google && global.google.accounts && global.google.accounts.oauth2) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      if (global.google && global.google.accounts && global.google.accounts.oauth2) {
        state.gisLoaded = true;
        resolve();
        return;
      }
      if (typeof document === 'undefined') {
        reject(new Error('Google Sign-In requires a browser environment.'));
        return;
      }
      const existing = document.querySelector('script[src="https://accounts.google.com/gsi/client"]');
      if (existing) {
        existing.addEventListener('load', () => { state.gisLoaded = true; resolve(); });
        existing.addEventListener('error', () => reject(new Error('Failed to load Google Sign-In library. Check your internet connection.')));
        return;
      }
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true;
      s.defer = true;
      s.onload = () => { state.gisLoaded = true; resolve(); };
      s.onerror = () => reject(new Error('Failed to load Google Sign-In library. Check your internet connection.'));
      document.head.appendChild(s);
    });
  }

  let _pendingNativeOAuth = null;
  let _nativeOAuthState = '';
  let _useLegacySheetsScope = false;
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('omb_pwa_legacy_scope') === '1') {
      _useLegacySheetsScope = true;
    }
  } catch (e) {}

  function isNativeTauriApp() {
    try {
      return Boolean(
        global && (
          global.__TAURI_INTERNALS__ ||
          global.__TAURI__ ||
          (global.location && (global.location.protocol === 'tauri:' || global.location.hostname === 'tauri.localhost'))
        )
      );
    } catch (e) {
      return false;
    }
  }

  function isNativeCapacitorApp() {
    try {
      return Boolean(global.Capacitor && typeof global.Capacitor.isNativePlatform === 'function' && global.Capacitor.isNativePlatform());
    } catch (e) { return false; }
  }

  function getActiveScopes(forceLegacy) {
    const cfg = getConfig();
    if (forceLegacy || _useLegacySheetsScope) {
      return cfg.LEGACY_SHEETS_SCOPE || 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file openid email profile';
    }
    return cfg.SCOPES || 'https://www.googleapis.com/auth/drive.file openid email profile';
  }

  function getOAuthRedirectUri() {
    let saved = '';
    try { if (typeof localStorage !== 'undefined') saved = localStorage.getItem('omb_pwa_oauth_redirect') || ''; } catch (e) {}
    if (saved) return saved;
    const cfg = getConfig();
    if (cfg.OAUTH_REDIRECT_URI) return cfg.OAUTH_REDIRECT_URI;
    if (typeof location !== 'undefined' && location.protocol === 'https:' && location.hostname !== 'localhost') {
      const basePath = location.pathname.replace(/[^/]*$/, '');
      return location.origin + basePath + 'oauth-callback.html';
    }
    return '';
  }

  function setOAuthRedirectUri(uri) {
    const clean = String(uri || '').trim();
    try {
      if (typeof localStorage !== 'undefined') {
        if (clean) localStorage.setItem('omb_pwa_oauth_redirect', clean);
        else localStorage.removeItem('omb_pwa_oauth_redirect');
      }
    } catch (e) {}
    return clean;
  }

  function makeOAuthNonce() {
    if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
      const b = new Uint8Array(16);
      global.crypto.getRandomValues(b);
      return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    }
    return 'st_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  let renewal=null,authEpoch=0;
  function renewable(){
    const c=getConfig();
    return typeof localStorage!=='undefined'&&!isSharedDeviceModeActive()&&!localStorage.getItem(STORAGE_KEYS.CLIENT_ID)&&
      !!((isNativeTauriApp()&&c.WINDOWS_DESKTOP_CLIENT_ID)||(isNativeCapacitorApp()&&c.ANDROID_NATIVE_AUTH));
  }
  function forgetRenewal(){
    authEpoch++;
    if(!isNativeTauriApp()||!getConfig().WINDOWS_DESKTOP_CLIENT_ID)return;
    const host=global.__TAURI_INTERNALS__||global.__TAURI__?.core;
    for(const wide of [false,true])host.invoke('renew_google',{interactive:false,wide,clear:true}).catch(()=>{
      vaultWarning='Check the Google credentials in Windows Credential Manager.';
    });
  }
  async function nativeToken(interactive,wide){
    if(renewal){
      if(renewal.wide!==wide)throw Error('Finish Google sign-in first.');
      return renewal.task;
    }
    const book=state.spreadsheetId,epoch=authEpoch;
    const task=(async()=>{
      if(!interactive&&localStorage.getItem('omb_signed_out')==='1')throw Error('Sign in first.');
      const host=global.__TAURI_INTERNALS__||global.__TAURI__?.core;
      const [token,ttl]=isNativeTauriApp()?await host.invoke('renew_google',{interactive,wide,clear:false}):
        [(await global.Capacitor.Plugins.OpenMoneybookWidget.authorizeGoogle({interactive,wide})).token,3000];
      if(!token)throw Error('Reconnect Google.');
      const res=await fetch('https://www.googleapis.com/oauth2/v3/userinfo',{
        headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(12000)
      });
      const info=res.ok?await res.json():null;
      const email=String(info?.email||'').trim().toLowerCase();
      const owner=book&&localStorage.getItem('omb_owner_'+book);
      if(epoch!==authEpoch||book!==state.spreadsheetId||!renewable())throw Error('Connection changed during sign-in.');
      if(!email||info.email_verified!==true||(owner&&owner!==email)||(book&&state.email&&state.email.toLowerCase()!==email)){
        throw Error('Use the original Google account. No pending changes were sent.');
      }
      state.accessToken=token;state.tokenExpiresAt=Date.now()+Math.min(ttl,3600)*1000;
      persistToken(token,state.tokenExpiresAt);
      return token;
    })();
    renewal={task,wide};
    try{return await task;}finally{renewal=null;}
  }

  async function requestAccessToken(interactive, forceLegacyScope) {
    if (!forceLegacyScope && state.accessToken && Date.now() < state.tokenExpiresAt - 60000) {
      return state.accessToken;
    }
    const clientId = getClientId();
    if (!clientId) {
      throw new Error('Google Cloud OAuth Client ID is not configured yet. Set GOOGLE_CLIENT_ID in pwa-config.js or Settings.');
    }
    const scopeStr = getActiveScopes(Boolean(forceLegacyScope));
    if(renewable())return nativeToken(interactive,Boolean(forceLegacyScope||_useLegacySheetsScope));

    if (isNativeCapacitorApp()) {
      if (!interactive) {
        try { if (typeof global.onPwaAuthExpired === 'function') global.onPwaAuthExpired(); } catch (e) {}
        throw new Error('AUTH_RECONNECT_REQUIRED: Google session expired. Tap Reconnect Google Sheets to sign in.');
      }
      const redirectUri = getOAuthRedirectUri();
      if (!redirectUri) {
        throw new Error('Android OAuth Redirect URI is not configured. Set OAUTH_REDIRECT_URI (e.g. https://<user>.github.io/<repo>/oauth-callback.html) in Settings -> Cloud & Sync.');
      }
      const plugin = global.Capacitor && global.Capacitor.Plugins && global.Capacitor.Plugins.OpenMoneybookWidget;
      if (!plugin || typeof plugin.launchOAuthUrl !== 'function') {
        throw new Error('Native Android browser launcher plugin is unavailable.');
      }
      const nonce = await nativeState();
      _nativeOAuthState = nonce;
      persistOAuthNonce(nonce);
      const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth'
        + '?client_id=' + encodeURIComponent(clientId)
        + '&redirect_uri=' + encodeURIComponent(redirectUri)
        + '&response_type=token'
        + '&scope=' + encodeURIComponent(scopeStr)
        + '&include_granted_scopes=false'
        + '&state=' + encodeURIComponent(nonce)
        + (state.email ? ('&login_hint=' + encodeURIComponent(state.email)) : '')
        + (interactive && !state.email ? '&prompt=select_account' : '');

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (_pendingNativeOAuth) {
            _pendingNativeOAuth = null;
            reject(new Error('Google Sign-In timed out waiting for browser callback.'));
          }
        }, 180000);
        _pendingNativeOAuth = {
          resolve: (tok) => { clearTimeout(timer); resolve(tok); },
          reject: (err) => { clearTimeout(timer); reject(err); }
        };
        plugin.launchOAuthUrl({ url: authUrl }).catch((err) => {
          clearTimeout(timer);
          _pendingNativeOAuth = null;
          reject(new Error((err && err.message) || String(err)));
        });
      });
    }

    if (isNativeTauriApp()) {
      if (!interactive) {
        try { if (typeof global.onPwaAuthExpired === 'function') global.onPwaAuthExpired(); } catch (e) {}
        throw new Error('AUTH_RECONNECT_REQUIRED: Google session expired. Tap Reconnect Google Sheets to sign in.');
      }
      const redirectUri = getOAuthRedirectUri();
      if (!redirectUri) {
        throw new Error('Desktop OAuth Redirect URI is not configured. Set OAUTH_REDIRECT_URI in Settings -> Cloud & Sync.');
      }
      const tauriInvoke = (global.__TAURI_INTERNALS__ && typeof global.__TAURI_INTERNALS__.invoke === 'function')
        ? global.__TAURI_INTERNALS__.invoke.bind(global.__TAURI_INTERNALS__)
        : (global.__TAURI__ && global.__TAURI__.core && typeof global.__TAURI__.core.invoke === 'function'
          ? global.__TAURI__.core.invoke.bind(global.__TAURI__.core)
          : null);
      if (!tauriInvoke) {
        throw new Error('Desktop browser sign-in bridge is unavailable in this build. Please reinstall the latest Windows installer.');
      }
      const nonce = await nativeState();
      _nativeOAuthState = nonce;
      persistOAuthNonce(nonce);
      const authUrlBase = 'https://accounts.google.com/o/oauth2/v2/auth'
        + '?client_id=' + encodeURIComponent(clientId)
        + '&redirect_uri=' + encodeURIComponent(redirectUri)
        + '&response_type=token'
        + '&scope=' + encodeURIComponent(scopeStr)
        + '&include_granted_scopes=false'
        + (state.email ? ('&login_hint=' + encodeURIComponent(state.email)) : '')
        + (interactive && !state.email ? '&prompt=select_account' : '');

      const callbackPath = await tauriInvoke('start_windows_oauth', { authUrlBase, nonce });
      const res = await acceptNativeResponse(callbackPath);
      if (!res || !res.ok) {
        throw new Error((res && res.error) || 'Desktop Google Sign-In failed.');
      }
      return state.accessToken;
    }

    await loadGisScript();
    return new Promise((resolve, reject) => {
      state.tokenClient = global.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: scopeStr, include_granted_scopes:false,
        callback: (resp) => {
          if (resp && resp.error) {
            reject(new Error('Google Sign-In failed: ' + (resp.error_description || resp.error)));
            return;
          }
          if (!resp || !resp.access_token) {
            reject(new Error('Google Sign-In did not return an access token.'));
            return;
          }
          state.accessToken = resp.access_token;
          state.tokenExpiresAt = Date.now() + (Number(resp.expires_in || 3600) * 1000);
          persistToken(state.accessToken, state.tokenExpiresAt);
          resolve(state.accessToken);
        },
        error_callback: (err) => {
          reject(new Error('Google Sign-In popup blocked or closed: ' + (err && err.type ? err.type : 'cancelled')));
        }
      });
      const reqOpts = { prompt: interactive && !state.email ? 'select_account' : '' };
      if (state.email) reqOpts.hint = state.email;
      state.tokenClient.requestAccessToken(reqOpts);
    });
  }

  function handleNativeOAuthCallback(rawUrl) {
    try {
      const str = String(rawUrl || '');
      const qIdx = str.indexOf('?');
      const hIdx = str.indexOf('#');
      const rawParams = hIdx >= 0 ? str.slice(hIdx + 1) : (qIdx >= 0 ? str.slice(qIdx + 1) : '');
      const params = new URLSearchParams(rawParams);
      const err = params.get('error');
      const expectedNonce = _nativeOAuthState || readOAuthNonce() || '';
      const gotState = params.get('state') || '';
      const winMatch = gotState.match(/^win_\d{4,5}_([a-zA-Z0-9_-]+)$/);
      const effectiveGotState = winMatch ? winMatch[1] : gotState;
      if (!expectedNonce || effectiveGotState !== expectedNonce) {
        const mismatchErr = new Error('OAuth state verification failed. Please retry Google Sign-In.');
        if (_pendingNativeOAuth) { const p = _pendingNativeOAuth; _pendingNativeOAuth = null; p.reject(mismatchErr); }
        return { ok: false, error: mismatchErr.message };
      }
      if (err) {
        const authErr = new Error('Google Sign-In failed: ' + (params.get('error_description') || err));
        if (_pendingNativeOAuth) { const p = _pendingNativeOAuth; _pendingNativeOAuth = null; p.reject(authErr); }
        return { ok: false, error: authErr.message };
      }
      const token = params.get('access_token');
      const exp = Number(params.get('expires_in') || 3600);
      if (!token) return { ok: false, error: 'Missing access_token in OAuth callback.' };
      state.accessToken = token;
      state.tokenExpiresAt = Date.now() + (exp * 1000);
      persistToken(state.accessToken, state.tokenExpiresAt);
      _nativeOAuthState = '';
      clearOAuthNonce();
      if (_pendingNativeOAuth) {
        const p = _pendingNativeOAuth;
        _pendingNativeOAuth = null;
        p.resolve(token);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  function makeApiError(message, statusCode, code) {
    const e = new Error(message);
    if (statusCode !== undefined) e.httpStatus = statusCode;
    if (code) e.code = code;
    return e;
  }

  async function apiFetch(url, opts, retryCount) {
    const attempt = retryCount || 0;
    const token = await requestAccessToken(false);
    const headers = Object.assign({}, (opts && opts.headers) || {}, {
      Authorization: 'Bearer ' + token
    });
    if (opts && opts.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    if ((writingBook && state.spreadsheetId !== writingBook) || (replayBook && state.spreadsheetId !== replayBook)) throw new Error('Workbook changed during sync');
    const res = await fetch(url, Object.assign({}, opts || {}, { headers }));
    if (res.status === 401) {
      if(state.accessToken!==token) throw Error('Previous session expired. Retry.');
      state.accessToken = '';
      state.tokenExpiresAt = 0;
      clearPersistedToken();
      await rememberConnection();
      try {
        if (typeof global.onPwaAuthExpired === 'function') global.onPwaAuthExpired();
      } catch (e) {}
      throw makeApiError('AUTH_EXPIRED: Google session expired. Please tap "Reconnect Google Sheets" in Settings.', 401, 'AUTH_EXPIRED');
    }
    const reqMethod = String((opts && opts.method) || 'GET').toUpperCase();
    const isIdempotentRead = reqMethod === 'GET';
    if (isIdempotentRead && (res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 350 * Math.pow(2, attempt)));
      return apiFetch(url, opts, attempt + 1);
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : {}; } catch (e) { json = { raw: text }; }
    if (!res.ok) {
      const msg = (json && json.error && json.error.message) ? json.error.message : ('HTTP ' + res.status);
      throw makeApiError('Google API error: ' + msg, res.status, 'GOOGLE_API_ERROR');
    }
    return json;
  }

  async function fetchUserEmail() {
    try {
      const info = await apiFetch('https://www.googleapis.com/oauth2/v3/userinfo',{method:'GET'});
      const email = String(info?.email || '').toLowerCase().trim();
      const bound = state.spreadsheetId && localStorage.getItem('omb_owner_'+state.spreadsheetId);
      if (!email || info.email_verified===false || (bound && bound!==email) ||
          (state.spreadsheetId && state.email && state.email.toLowerCase()!==email)) {
        throw Error('Use the original Google account for this workbook. No pending entries were sent.');
      }
      state.email=email;
      localStorage.setItem(STORAGE_KEYS.EMAIL,email);
      localStorage.removeItem('omb_signed_out');
      return email;
    } catch (err) {
      state.accessToken=''; state.tokenExpiresAt=0; clearPersistedToken(); throw err;
    }
  }
  async function confirmBinding() {
    if (!state.email || !state.spreadsheetId) return;
    localStorage.setItem('omb_owner_'+state.spreadsheetId,state.email);
    await rememberConnection();
  }

  function updateSheetIdMap(meta) {
    state.sheetIdMap = {};
    if (meta && Array.isArray(meta.sheets)) {
      meta.sheets.forEach((s) => {
        if (s.properties && s.properties.title) {
          state.sheetIdMap[s.properties.title] = s.properties.sheetId;
        }
      });
    }
  }

  async function ensureSheetId(sheetName) {
    if (typeof state.sheetIdMap[sheetName] === 'number') return state.sheetIdMap[sheetName];
    const meta = await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + '?fields=sheets(properties(sheetId,title))',
      { method: 'GET' }
    );
    updateSheetIdMap(meta);
    if (typeof state.sheetIdMap[sheetName] !== 'number') {
      throw new Error('Sheet tab not found: ' + sheetName);
    }
    return state.sheetIdMap[sheetName];
  }

  async function findOrCreateSpreadsheet(allowCreate = false) {
    // OM-017: Fail CLOSED when a spreadsheetId is already linked.
    // Never silently create a new blank spreadsheet on transient network/401/403/429/5xx errors.
    if (state.spreadsheetId) {
      const requestedBook = state.spreadsheetId;
      try {
        const meta = await apiFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + '?fields=spreadsheetId,properties(title,timeZone),sheets(properties(sheetId,title))',
          { method: 'GET' }
        );
        if (requestedBook !== state.spreadsheetId || meta.spreadsheetId !== requestedBook) throw new Error('Workbook changed while loading');
        updateSheetIdMap(meta);
        setSpreadsheetId(meta.spreadsheetId, meta.properties && meta.properties.title);
        await ensureAllSheets(meta);
        return meta;
      } catch (e) {
        if (e && e.httpStatus === 404) {
          throw makeApiError(
            'LINKED_SHEET_NOT_FOUND: Your linked Google Sheet (' + state.spreadsheetId + ') could not be found or was deleted. Open Settings -> Google Sheets Sync to link another sheet or unlink to create a fresh one.',
            404,
            'LINKED_SHEET_NOT_FOUND'
          );
        }
        throw e;
      }
    }

    if (!allowCreate) throw new Error('No linked workbook. Connect Google Sheets first.');
    const targetName = getConfig().DEFAULT_SPREADSHEET_NAME || 'OpenMoneybook Ledger';
    const sheetDefs = Object.entries(DEFAULT_HEADERS).map(([title,headers]) => ({
      properties:{title}, data:[{rowData:[{values:headers.map(stringValue=>({userEnteredValue:{stringValue}}))}]}]
    }));
    const created = await apiFetch('https://sheets.googleapis.com/v4/spreadsheets', {
      method: 'POST',
      body: JSON.stringify({ properties: { title: targetName }, sheets: sheetDefs })
    });
    if (!created?.spreadsheetId) throw Error('Creation result unknown. Check Drive before retrying.');
    if (state.spreadsheetId) throw new Error('Workbook changed during creation');
    updateSheetIdMap(created);
    setSpreadsheetId(created.spreadsheetId, targetName);
    // Grid headers are part of the create request. Metadata is only a discovery aid.
    try {
      await apiFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(created.spreadsheetId)+'?fields=id',{
        method:'PATCH',body:JSON.stringify({appProperties:{openmoneybook:'ledger'}})
      });
    } catch (_) { global.showToast?.('Sheet created. Save its link for other devices.',false); }
    return created;
  }

  async function ensureAllSheets(meta) {
    const existing = new Set((meta.sheets || []).map((s) => s.properties && s.properties.title));
    const missing = Object.keys(DEFAULT_HEADERS).filter((name) => !existing.has(name));
    if (missing.length)
      throw Error('SCHEMA_MISMATCH: Missing tabs ('+missing.join(', ')+'). Check the original Sheet and restore from a copy before continuing.');
  }

  const DATE_COLUMNS = new Set(['Date', 'StartDate', 'AsOfDate', 'TargetDate', 'DeletedAt']);

  // A write unit plans mutations locally. Sheets applies the complete batch or none of it.
  // Concurrent app writers must replace the same old revision sheet ID. A stale ID
  // or a duplicate first revision title makes the entire request fail.
  const REVISION = '_OMB_Revision', SAFETY = '_OMB_Recovery_';
  let unit = null;
  const copy = value => JSON.parse(JSON.stringify(value));
  const endpoint = () => 'https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(state.spreadsheetId);
  const getMeta = () => apiFetch(endpoint()+'?fields=spreadsheetId,properties(timeZone),sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))',{method:'GET'});
  const sendBatch = requests => apiFetch(endpoint()+':batchUpdate',{method:'POST',body:JSON.stringify({requests})});
  function sheetNumber() {
    let id;
    do { id=1+Math.floor(Math.random()*2000000000); } while(unit.ids.has(id));
    unit.ids.add(id);
    return id;
  }
  function tableId(name) {
    const id=unit.props.get(name)?.sheetId;
    if (id==null) throw Error('Missing sheet: '+name);
    return id;
  }
  function newTable(title,rows,cols) {
    const properties={title,sheetId:sheetNumber(),gridProperties:{rowCount:Math.max(2,rows),columnCount:Math.max(1,cols)}};
    unit.props.set(title,properties);
    unit.created.add(title);
    unit.requests.push({addSheet:{properties}});
  }
  function rowData(row, formulas) {
    return {values:row.map((v,i)=>{
      if (v==null || v==='') return {};
      if (typeof v==='number' && !Number.isFinite(v)) throw Error('Validation error: Non-finite cell');
      const key=typeof v==='boolean'?'boolValue':typeof v==='number'?'numberValue':
        (formulas?.has(i) && typeof v==='string' && v.startsWith('=IFERROR('))?'formulaValue':'stringValue';
      return {userEnteredValue:{[key]:key==='stringValue'?String(sanitizeCell(v,false)):v}};
    })};
  }
  function protect(name) {
    if (!unit.created.has(name)) unit.protected.add(name);
  }
  function stageRows(name,index,matrix,formulas,header=false,previous=0) {
    protect(name);
    const sheetId=tableId(name);
    const rows=matrix.map((row,i)=>rowData(row,header && i===0?null:formulas));
    const grid=unit.props.get(name).gridProperties;
    if(grid && index+rows.length>grid.rowCount) {
      unit.requests.push({appendDimension:{sheetId,dimension:'ROWS',length:index+rows.length-grid.rowCount}});
      grid.rowCount=index+rows.length;
    }
    unit.requests.push({updateCells:{start:{sheetId,rowIndex:index,columnIndex:0},rows,fields:'userEnteredValue'}});
    if (previous>rows.length) unit.requests.push({repeatCell:{range:{sheetId,startRowIndex:rows.length,endRowIndex:previous,
      startColumnIndex:0,endColumnIndex:matrix[0].length},cell:{},fields:'userEnteredValue'}});
    const current=unit.tables.get(name);
    if (header) unit.tables.set(name,{headers:matrix[0].slice(),rows:copy(matrix.slice(1))});
    else if (current) current.rows.splice(index-1,matrix.length,...copy(matrix));
  }
  // The durable revision marker and pre-image digest travel in the same atomic batch.
  async function snapshotDigest(text){
    const digest=await global.crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
  }
  async function recoverVerified(meta){
    if(!meta?.sheets||meta.spreadsheetId!==state.spreadsheetId)throw Error("STALE_WRITE: Cannot verify workbook identity");
    const book=state.spreadsheetId, identity=state.email;
    const props=meta.sheets.map(s=>s.properties);
    const copies=props.filter(p=>p.title.startsWith(SAFETY));
    if(!copies.length)return meta;
    const rev=props.find(p=>p.title===REVISION);
    const stop=()=>{throw Error('RECOVERY_REQUIRED: Preserve the workbook. Recovery copies need manual comparison.');};
    if(!rev||meta.spreadsheetId!==book||!identity)stop();
    const ranges=[REVISION+'!A1',...copies.map(c=>"'"+c.title.replace(/'/g,"''")+"'!A1:ZZ")];
    const result=await apiFetch(endpoint()+'/values:batchGet?'+ranges.map(r=>'ranges='+encodeURIComponent(r)).join('&')+'&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING',{method:'GET'});
    let journal;
    try{journal=JSON.parse(result.valueRanges[0].values[0][0]);}catch(e){stop();}
    if(journal?.rev!==rev.sheetId||journal.book!==book||journal.items?.length!==copies.length)stop();
    for(const [i,c] of copies.entries()){
      const name=c.title.slice(SAFETY.length),original=result.valueRanges[i+1]?.values;
      const item=journal.items.find(x=>x.id===c.sheetId&&x.name===name);
      if(!original||!item||item.digest!==await snapshotDigest(comparable(name,{headers:original[0],rows:original.slice(1)})))stop();
    }
    if(state.spreadsheetId!==book||identity!==state.email)stop();
    // Keep the originals for human review after an interruption.
    await sendBatch(copies.map(c=>({updateSheetProperties:{properties:{sheetId:c.sheetId,title:'_OMB_Preserved_'+rev.sheetId+'_'+c.sheetId},fields:'title'}})));
    return getMeta();
  }
  async function beginUnit() {
    const meta=await recoverVerified(await getMeta());
    if (!meta.sheets || meta.spreadsheetId!==writingBook) throw Error('STALE_WRITE: Cannot verify workbook revision.');
    const props=new Map(meta.sheets.map(x=>[x.properties.title,x.properties]));
    if (Object.keys(DEFAULT_HEADERS).some(name=>!props.has(name))) throw Error('SCHEMA_MISMATCH: Restore the missing tabs before editing.');
    if ([...props.keys()].some(name=>name.startsWith(SAFETY))) throw Error('RECOVERY_REQUIRED: An interrupted verification needs review. Preserve the hidden recovery sheets.');
    unit={props,meta,requests:[],tables:new Map(),original:new Map(),created:new Set(),protected:new Set(),
      ids:new Set(meta.sheets.map(x=>x.properties.sheetId)),email:state.email};
  }
  function comparable(name,table) {
    // Market data can change between two reads. Compare stable inputs only.
    const skip=name==='Investments'?new Set(['Last Close','52W Low','52W High','Daily Change','Current Invested Value','Profit/Loss']):new Set();
    return JSON.stringify([table.headers, table.rows.map(r=>table.headers.map((h,i)=>skip.has(h)?'':r[i]??''))]);
  }
  async function commitUnit() {
    if (!unit.requests.length) return;
    const old=unit.props.get(REVISION), next=sheetNumber(), requests=[];
    if(old) requests.push({deleteSheet:{sheetId:old.sheetId}});
    requests.push({addSheet:{properties:{title:REVISION,sheetId:next,hidden:true,gridProperties:{rowCount:1,columnCount:1}}}});
    const backups=[];
    for (const name of unit.protected) {
      if(!unit.original.has(name)) throw Error('STALE_WRITE: Missing base snapshot for '+name);
      const newSheetId=sheetNumber(),newSheetName=SAFETY+name;
      requests.push({duplicateSheet:{sourceSheetId:tableId(name),newSheetId,newSheetName}},
        {updateSheetProperties:{properties:{sheetId:newSheetId,hidden:true},fields:'hidden'}});
      backups.push({name,newSheetName,newSheetId});
    }
    if (state.email!==unit.email || writingBook!==state.spreadsheetId) throw Error('Workbook or identity changed.');
    if(backups.length&&global.crypto?.subtle&&typeof TextEncoder!=='undefined'){
      const items=await Promise.all(backups.map(async b=>({name:b.name,id:b.newSheetId,digest:await snapshotDigest(comparable(b.name,unit.original.get(b.name)))})));
      requests.push({updateCells:{start:{sheetId:next,rowIndex:0,columnIndex:0},rows:[rowData([JSON.stringify({rev:next,book:writingBook,items})])],fields:'userEnteredValue'}});
    }
    if(writingBook!==state.spreadsheetId||state.email!==unit.email)throw Error('Connection changed');
    const body=requests.concat(unit.requests);
    try { await sendBatch(body); }
    catch (err) {
      if (!isLikelyNetworkError(err) && err.httpStatus && err.httpStatus<500) throw err;
      const meta=await getMeta();
      if(!meta.sheets.some(x=>x.properties.title===REVISION && x.properties.sheetId===next)) throw err;
    }
    // A manual sort bypasses the app revision. Verify actual before-images captured
    // inside the atomic batch, retaining every original cell on any discrepancy.
    if(backups.length) {
      const ranges=backups.map(x=>'ranges='+encodeURIComponent("'"+x.newSheetName+"'!A1:ZZ")).join('&');
      const checked=await apiFetch(endpoint()+'/values:batchGet?'+ranges+'&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING',{method:'GET'});
      for (let i=0;i<backups.length;i++) {
        const {name}=backups[i], values=checked.valueRanges?.[i]?.values || [];
        const before={headers:values[0]||[],rows:values.slice(1)};
        if (comparable(name,before)!==comparable(name,unit.original.get(name))) {
          throw Error('RECOVERY_REQUIRED: Concurrent Sheet edit detected. Before-images retained. Stop edits and reconcile '+name+'.');
        }
      }
      await sendBatch(backups.map(x=>({deleteSheet:{sheetId:x.newSheetId}})));
    }
  }
  async function readSheetRaw(sheetName) {
    if (unit?.tables.has(sheetName)) return copy(unit.tables.get(sheetName));
    const t = await loadTable(sheetName);
    if (unit) {
      unit.tables.set(sheetName,copy(t));
      if (!unit.original.has(sheetName)) unit.original.set(sheetName,copy(t));
    }
    return t;
  }
  async function loadTable(sheetName) {
    const range = encodeURIComponent("'" + sheetName + "'!A1:ZZ");
    const res = await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) +
      '/values/' + range + '?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING',
      { method: 'GET' }
    );
    const values = Array.isArray(res.values) ? res.values : [];
    const expected = DEFAULT_HEADERS[sheetName];
    if(unit && !unit.original.has(sheetName)) unit.original.set(sheetName,{headers:(values[0]||[]).slice(),rows:copy(values.slice(1))});
    if (values.length === 0 && expected) {
      await writeSheetSafe(sheetName, [expected], { prevRowCount: 0 });
      return { headers: expected.slice(), rows: [] };
    }
    let headers = (values[0] || []).map((h) => String(h || '').trim());
    let rows = values.slice(1).map((r) => {
      const padded = r.slice();
      while (padded.length < headers.length) padded.push('');
      for (let c = 0; c < headers.length; c++) {
        if (DATE_COLUMNS.has(headers[c])) padded[c] = normalizeDateCell(padded[c]);
      }
      return padded;
    });
    if (expected) {
      const missingCols = expected.filter((h) => !headers.includes(h));
      if (missingCols.length > 0 || expected.some((key,i)=>headers[i]!==key)) {
        throw Error('SCHEMA_MISMATCH: Missing columns in '+sheetName+'. Run setupSheets on a backup copy before continuing.');
      }
      if (new Set(headers).size!==headers.length || headers.some(h=>!h || PROTOTYPE_KEYS.has(h))) throw Error('SCHEMA_MISMATCH: Invalid headers');
    }
    return { headers, rows };
  }

  // OM-001 / DATA-01: Safe Write-First + Trim-Tail (NEVER clears the sheet before writing)
  async function writeSheetSafe(sheetName, matrix, opts) {
    if(unit) return stageRows(sheetName,0,matrix,opts?.formulaColIndices,true,opts?.prevRowCount);
    const o = opts || {};
    const prevRowCount = typeof o.prevRowCount === 'number' ? o.prevRowCount : 0;
    const useUserEntered = Boolean(o.allowFormulas);
    const formulaColsSet = o.formulaColIndices || null;

    if (!matrix || matrix.length === 0) {
      if (prevRowCount > 0) {
        const clearRange = encodeURIComponent("'" + sheetName + "'!A1:ZZ" + prevRowCount);
        await apiFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + '/values/' + clearRange + ':clear',
          { method: 'POST', body: JSON.stringify({}) }
        );
      }
      return;
    }

    const maxCols = matrix.reduce((m, r) => Math.max(m, r.length), 1);
    const sanitized = matrix.map((r, ri) => {
      const out = [];
      for (let c = 0; c < maxCols; c++) {
        const v = c < r.length ? r[c] : '';
        if (ri === 0) {
          out.push(String(v === undefined || v === null ? '' : v));
        } else {
          const allowF = Boolean(useUserEntered && formulaColsSet && formulaColsSet.has(c));
          out.push(sanitizeCell(v, allowF));
        }
      }
      return out;
    });

    const putRange = encodeURIComponent("'" + sheetName + "'!A1:" + colIndexToLetter(maxCols - 1) + sanitized.length);
    const inputOpt = useUserEntered ? 'USER_ENTERED' : 'RAW';
    await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) +
      '/values/' + putRange + '?valueInputOption=' + inputOpt,
      { method: 'PUT', body: JSON.stringify({ majorDimension: 'ROWS', values: sanitized }) }
    );

    if (prevRowCount > sanitized.length) {
      const tailRange = encodeURIComponent("'" + sheetName + "'!A" + (sanitized.length + 1) + ':ZZ' + prevRowCount);
      await apiFetch(
        'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + '/values/' + tailRange + ':clear',
        { method: 'POST', body: JSON.stringify({}) }
      );
    }
  }

  // Targeted single-row update (never touches other rows!)
  async function verifyRowPosition(sheetName, headers, row, index, idColumn) {
    const latest = unit ? await loadTable(sheetName) : await readSheetRaw(sheetName);
    const id = headers.indexOf(idColumn);
    const version = headers.indexOf('UpdatedAt');
    const current = latest.rows[index];
    if (id < 0 || !current || JSON.stringify(headers) !== JSON.stringify(latest.headers) ||
        current[id] !== row[id] || (version >= 0 && current[version] !== row[version]) ||
        latest.rows.filter(entry => entry[id] === row[id]).length !== 1) {
      throw new Error('STALE_WRITE: Row changed or moved. Refresh before trying again.');
    }
  }

  async function updateSingleRowRaw(sheetName, rowNumber1Based, headers, rowValues, serverFormulaCols) {
    if(unit) return stageRows(sheetName,rowNumber1Based-1,[rowValues],new Set(headers.map((h,i)=>serverFormulaCols?.[h]?i:-1)));
    const hasFormulas = Boolean(serverFormulaCols && Object.keys(serverFormulaCols).length > 0);
    const sanitizedRow = headers.map((h, idx) => sanitizeCell(rowValues[idx], Boolean(hasFormulas && serverFormulaCols[h])));
    const endCol = colIndexToLetter(Math.max(0, headers.length - 1));
    const range = encodeURIComponent("'" + sheetName + "'!A" + rowNumber1Based + ':' + endCol + rowNumber1Based);
    const inputOpt = hasFormulas ? 'USER_ENTERED' : 'RAW';
    await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) +
      '/values/' + range + '?valueInputOption=' + inputOpt,
      { method: 'PUT', body: JSON.stringify({ majorDimension: 'ROWS', values: [sanitizedRow] }) }
    );
  }

  // Atomic single-row or multi-row delete via deleteDimension (never wipes the sheet!)
  async function deleteRowsRaw(sheetName, zeroBasedDataRowIndices) {
    if (!zeroBasedDataRowIndices || zeroBasedDataRowIndices.length === 0) return;
    const sheetId = unit ? tableId(sheetName) : await ensureSheetId(sheetName);
    // Data row index 0 is sheet row index 1 (row 0 is header). Sort descending so indices stay valid.
    const sorted = Array.from(new Set(zeroBasedDataRowIndices)).sort((a, b) => b - a);
    const requests = sorted.map((dataIdx) => ({
      deleteDimension: {
        range: {
          sheetId: sheetId,
          dimension: 'ROWS',
          startIndex: dataIdx + 1,
          endIndex: dataIdx + 2
        }
      }
    }));
    if(unit) {
      protect(sheetName);
      unit.requests.push(...requests);
      for (const i of sorted) unit.tables.get(sheetName).rows.splice(i,1);
      return;
    }
    await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + ':batchUpdate',
      { method: 'POST', body: JSON.stringify({ requests }) }
    );
  }

  async function appendRowsRaw(sheetName, rowsMatrix, opts) {
    if (!rowsMatrix || rowsMatrix.length === 0) return;
    if (unit) {
      unit.requests.push({appendCells:{sheetId:tableId(sheetName),rows:rowsMatrix.map(r=>rowData(r,opts?.formulaColIndices)),fields:'userEnteredValue'}});
      if(unit.tables.has(sheetName)) unit.tables.get(sheetName).rows.push(...copy(rowsMatrix));
      return;
    }
    const o = opts || {};
    const useUserEntered = Boolean(o.allowFormulas);
    const formulaColsSet = o.formulaColIndices || null;
    const sanitized = rowsMatrix.map((r) =>
      r.map((v, c) => sanitizeCell(v, Boolean(useUserEntered && formulaColsSet && formulaColsSet.has(c))))
    );
    const range = encodeURIComponent("'" + sheetName + "'!A1");
    const inputOpt = useUserEntered ? 'USER_ENTERED' : 'RAW';
    await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) +
      '/values/' + range + ':append?valueInputOption=' + inputOpt + '&insertDataOption=INSERT_ROWS',
      { method: 'POST', body: JSON.stringify({ values: sanitized }) }
    );
  }

  function rowToObj(headers, row) {
    const o = {};
    for (let i = 0; i < headers.length; i++) o[headers[i]] = i < row.length ? row[i] : '';
    return o;
  }

  function objToRow(headers, obj) {
    return headers.map((h) => (obj[h] !== undefined && obj[h] !== null ? obj[h] : ''));
  }

  function enqueue(fn, recovery=false) {
    const origin = state.spreadsheetId;
    const run = async () => {
      if (state.spreadsheetId !== origin) throw new Error('Workbook changed before write');
      writingBook = origin;
      try {
        await beginUnit();
        if (!recovery) assertNoIncompleteArchive((await getConfigMap()).map);
        const result=await fn();
        await commitUnit();
        return result;
      } finally { unit=null; writingBook=''; }
    };
    const next = state.writeQueue.then(run, run);
    state.writeQueue = next.catch(() => {});
    return next;
  }

  async function getConfigMap() {
    const cfg = await readSheetRaw('Config');
    const map = Object.create(null);
    for(const r of cfg.rows) if (r[0]) {
      const key=String(r[0]).trim();
      if(key in map || PROTOTYPE_KEYS.has(key)) throw Error('SCHEMA_MISMATCH: Duplicate or invalid setting '+key);
      map[key]=r[1];
    }
    return { map, prevRowCount: cfg.rows.length + 1 };
  }

  async function writeConfigMap(map, prevRowCount) {
    const outRows = Object.keys(map).map((k) => [k, map[k]]);
    await writeSheetSafe('Config', [DEFAULT_HEADERS.Config].concat(outRows), { prevRowCount });
  }

  async function getBaseCurrencyCode(cfgMapOpt) {
    const map = cfgMapOpt || (await getConfigMap()).map;
    const loc = String(map.CurrencyLocale || 'INR|en-IN').trim();
    return (loc.split('|')[0] || 'INR').trim().toUpperCase();
  }

  function assertDateNotBeforeArchiveCutoff(cfgMap, dateStr, allowPreArchive) {
    // No client flag may bypass a closed period.
    const cutoff = Number((cfgMap && (cfgMap.LastArchiveCutoff || cfgMap.LastArchiveCutoffYear)) || 0);
    if (!isFinite(cutoff) || cutoff <= 0) return;
    const m = String(dateStr || '').trim().match(/^(\d{4})/);
    if (m && Number(m[1]) < cutoff) {
      throw new Error('ARCHIVE_CUTOFF_BLOCKED: Date ' + dateStr + ' is before archived cutoff year ' + cutoff + '.');
    }
  }

  function assertTransactionAccountsExist(accountsRows, accountsHeaders, data) {
    if (!accountsRows || accountsRows.length === 0) return;
    const nameIdx = accountsHeaders.indexOf('AccountName');
    if (nameIdx < 0) return;
    const valid = new Set();
    accountsRows.forEach((r) => {
      const k = normalizeKey(r[nameIdx]);
      if (k) valid.add(k);
    });
    if (valid.size === 0) return;
    const isFriendPseudo = (nm) => /^friend:/i.test(nm) || /^split:/i.test(nm);
    const ty = String(data.Type || '').trim().toUpperCase();
    const src = String(data.SourceAccount || '').trim();
    const dst = String(data.DestinationAccount || '').trim();
    if (ty === 'TRANSFER') {
      if (!src || !valid.has(normalizeKey(src))) throw new Error("UNKNOWN_ACCOUNT: SourceAccount '" + src + "' does not exist in Accounts.");
      if (!dst || !valid.has(normalizeKey(dst))) throw new Error("UNKNOWN_ACCOUNT: DestinationAccount '" + dst + "' does not exist in Accounts.");
    } else if (ty === 'EXPENSE' || ty === 'HELP_GIVEN' || ty === 'PAID_BACK') {
      if (!src || isFriendPseudo(src)) throw new Error('UNKNOWN_ACCOUNT: ' + ty + ' requires a valid real SourceAccount in Accounts.');
      if (!valid.has(normalizeKey(src))) throw new Error("UNKNOWN_ACCOUNT: SourceAccount '" + src + "' does not exist in Accounts.");
      if (dst && !isFriendPseudo(dst) && !valid.has(normalizeKey(dst))) throw new Error("UNKNOWN_ACCOUNT: DestinationAccount '" + dst + "' does not exist in Accounts.");
    } else if (ty === 'INCOME' || ty === 'RECEIVED_BACK') {
      if (!dst || isFriendPseudo(dst)) throw new Error('UNKNOWN_ACCOUNT: ' + ty + ' requires a valid real DestinationAccount in Accounts.');
      if (!valid.has(normalizeKey(dst))) throw new Error("UNKNOWN_ACCOUNT: DestinationAccount '" + dst + "' does not exist in Accounts.");
      if (src && !isFriendPseudo(src) && !valid.has(normalizeKey(src))) throw new Error("UNKNOWN_ACCOUNT: SourceAccount '" + src + "' does not exist in Accounts.");
    }
  }

  async function hasFinancialDataInSheet(cfgMap) {
    if (Number((cfgMap && (cfgMap.LastArchiveCutoff || cfgMap.LastArchiveCutoffYear)) || 0) > 0) return true;
    for (const sh of ['Transactions', 'Accounts', 'Liabilities', 'Investments', 'Splits', 'Goals']) {
      const s = await readSheetRaw(sh);
      if (s.rows.length > 0) return true;
    }
    return false;
  }

  function extractArchivedYearsFromMeta(meta) {
    const years = new Set();
    (meta.sheets || []).forEach((s) => {
      const t = String((s.properties && s.properties.title) || '');
      let m = t.match(/^Archived_Transactions_(\d{4})$/);
      if (!m) m = t.match(/^Transactions_(\d{4})$/);
      if (m) years.add(Number(m[1]));
    });
    return Array.from(years).sort((a, b) => b - a);
  }

  // =========================================================================
  // RPC Implementations (Hardened Parity with Code.gs)
  // =========================================================================
  const rpc = {
    async getApplicationState() {
      const meta = await recoverVerified(await findOrCreateSpreadsheet());
      const sheetNames = Object.keys(DEFAULT_HEADERS);
      const rangesParam = sheetNames.map((n) => 'ranges=' + encodeURIComponent("'" + n + "'!A1:ZZ")).join('&');
      const batch = await apiFetch(
        'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) +
        '/values:batchGet?' + rangesParam + '&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING',
        { method: 'GET' }
      );
      if (meta.spreadsheetId !== state.spreadsheetId) throw new Error('Workbook changed while loading');
      if ((meta.sheets||[]).some(x=>x.properties.title.startsWith(SAFETY))) throw Error('RECOVERY_REQUIRED: Review the hidden recovery copies before using balances.');
      const archivedYears = extractArchivedYearsFromMeta(meta);

      const cfg = getConfig();
      const payload = {
        _compact: true,
        _appName: (typeof global.DEFAULT_APP_NAME === 'string' && global.DEFAULT_APP_NAME) || 'OpenMoneybook',
        _appSubtitle: (typeof global.DEFAULT_APP_SUBTITLE === 'string' && global.DEFAULT_APP_SUBTITLE) || 'Personal Finance & Freedom',
        _appVersion: cfg.APP_VERSION || '1.51.1',
        _schemaVersion: '2.21',
        sheets: {},
        _sysInfo: {
          dbUrl: 'https://docs.google.com/spreadsheets/d/' + state.spreadsheetId + '/edit',
          syncedAt: new Date().toISOString(),
          deploymentAccessWarning: false,
          activeEmailPresent: Boolean(state.email),
          strictRequireActiveEmail: false,
          spreadsheetBound: false,
          pwaMode: true,
          userEmail: state.email || '',
          spreadsheetId: state.spreadsheetId,
          spreadsheetTitle: state.spreadsheetTitle || 'OpenMoneybook Ledger',
          archivedYears,
          sheetTimeZone: (meta.properties && meta.properties.timeZone) || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          pendingArchiveOp: null,
          pendingOps: []
        }
      };

      const valueRanges = (batch && batch.valueRanges) || [];
      if(valueRanges.length!==sheetNames.length) throw Error('Incomplete workbook response. Retry sync.');
      sheetNames.forEach((name, idx) => {
        const vals = (valueRanges[idx] && Array.isArray(valueRanges[idx].values)) ? valueRanges[idx].values : [];
        if (vals.length === 0) {
          throw Error('SCHEMA_MISMATCH: Empty '+name+' tab. Check the original Sheet before continuing.');
        } else {
          const hdrs = vals[0].map((h) => String(h || '').trim());
          if (DEFAULT_HEADERS[name].some((key,i)=>hdrs[i]!==key) || new Set(hdrs).size!==hdrs.length ||
              hdrs.some(h=>!h || PROTOTYPE_KEYS.has(h))) throw Error('SCHEMA_MISMATCH: Check column headers in '+name);
          const normRows = [hdrs];
          for (let r = 1; r < vals.length; r++) {
            const row = vals[r].slice();
            while (row.length < hdrs.length) row.push('');
            for (let c = 0; c < hdrs.length; c++) {
              if (DATE_COLUMNS.has(hdrs[c])) row[c] = normalizeDateCell(row[c]);
            }
            normRows.push(row);
          }
          payload.sheets[name] = normRows;
        }
      });

      // Surface any pending recovery journal in _sysInfo
      const cfgRows = (payload.sheets && payload.sheets.Config) || [];
      for (let i = 1; i < cfgRows.length; i++) {
        const k = String(cfgRows[i][0] || '').trim();
        if ((k === 'ArchiveOperationState' || k==='PendingArchiveOp') && cfgRows[i][1]) {
          try {
            const op = JSON.parse(cfgRows[i][1]);
            if(!op || !op.status) throw Error();
            if (op && op.status !== 'COMPLETED') {
              payload._sysInfo.pendingArchiveOp = op;
              payload._sysInfo.pendingOps.push({ key: k, op,kind:k,status:op.status });
            }
          } catch (e) { throw Error('RECOVERY_REQUIRED: Invalid journal '+k+'. Preserve the original workbook.'); }
        }
        if (/^Pending\w+Op$/.test(k) && k!=='PendingArchiveOp' && cfgRows[i][1]) {
          try {
            const op = JSON.parse(cfgRows[i][1]);
            if(!op || !op.status) throw Error();
            if (op && op.status !== 'COMPLETED') payload._sysInfo.pendingOps.push({ key: k, op,kind:k,status:op.status });
          } catch (e) { throw Error('RECOVERY_REQUIRED: Invalid journal '+k+'. Preserve the original workbook.'); }
        }
      }

      return JSON.stringify(payload);
    },

    async insertRecord(sheetName, jsonPayload, opts) {
      if(!Object.hasOwn(DEFAULT_HEADERS,sheetName)||sheetName==='Config') throw Error('CONFIG_PROTECTED_KEY: Use a dedicated writer.');
      return enqueue(async () => {
        const obj = typeof jsonPayload === 'string' ? JSON.parse(jsonPayload) : Object.assign({}, jsonPayload);
        validateSheetRow(sheetName, obj, false);

        const { headers, rows } = await readSheetRaw(sheetName);
        const idCol = ID_COL_BY_SHEET[sheetName];
        const idIdx = idCol ? headers.indexOf(idCol) : -1;
        if (idIdx >= 0 && obj[idCol]) {
          const existingIdx = rows.findIndex((r) => String(r[idIdx]) === String(obj[idCol]));
          if (existingIdx >= 0) {
            if (opts && opts.idempotent) {
              assertReplay(sheetName,rowToObj(headers,rows[existingIdx]),obj);
              const uIdx = headers.indexOf('UpdatedAt');
              return JSON.stringify({ ok: true, status: 'ok', idempotent: true, updatedAt: (uIdx >= 0 ? rows[existingIdx][uIdx] : new Date().toISOString()) });
            }
            throw new Error('DUPLICATE_ID: Record ' + obj[idCol] + ' already exists in ' + sheetName + '.');
          }
        }

        if (sheetName === 'Transactions') {
          const { map: cfgMap } = await getConfigMap();
          assertNoIncompleteArchive(cfgMap);
          assertDateNotBeforeArchiveCutoff(cfgMap, obj.Date, !!obj._allowPreArchive);
          const baseCcy = String((cfgMap.CurrencyLocale || 'INR|en-IN').split('|')[0] || 'INR').trim().toUpperCase();
          assertAmountPrecision(obj.Amount, baseCcy, sheetName);
          const acc = await readSheetRaw('Accounts');
          assertTransactionAccountsExist(acc.rows, acc.headers, obj);
        }

        const nowIso = makeVersionToken();
        let rowToWrite = obj;
        let formulaColIndices = null;
        if (sheetName === 'Investments') {
          const baseCcy = await getBaseCurrencyCode();
          const prepared = prepareInvestmentRow(obj, baseCcy);
          rowToWrite = prepared.row;
          formulaColIndices = new Set();
          headers.forEach((h, idx) => { if (prepared.serverFormulaCols[h]) formulaColIndices.add(idx); });
        }
        if (headers.includes('UpdatedAt')) rowToWrite.UpdatedAt = nowIso;
        try {
          await appendRowsRaw(sheetName, [objToRow(headers, rowToWrite)], {
            allowFormulas: Boolean(formulaColIndices && formulaColIndices.size > 0),
            formulaColIndices
          });
        } catch (appendErr) {
          // F04: On 5xx/429/timeout after append, re-read before retrying so a committed row is never duplicated
          if (idIdx >= 0 && rowToWrite[idCol] && (appendErr.httpStatus === 429 || (appendErr.httpStatus && appendErr.httpStatus >= 500))) {
            const verify = await readSheetRaw(sheetName);
            const vIdIdx = verify.headers.indexOf(idCol);
            const committed = vIdIdx >= 0 && verify.rows.some((r) => String(r[vIdIdx]) === String(rowToWrite[idCol]));
            if (!committed) {
              await appendRowsRaw(sheetName, [objToRow(headers, rowToWrite)], {
                allowFormulas: Boolean(formulaColIndices && formulaColIndices.size > 0),
                formulaColIndices
              });
            }
          } else {
            throw appendErr;
          }
        }
        return JSON.stringify({ ok: true, status: 'ok', updatedAt: nowIso });
      });
    },

    async insertBatchRecords(sheetName, jsonArrayPayload, opts) {
      return enqueue(()=>rpc._insertBatchRecords(sheetName, jsonArrayPayload, opts));
    },
    async _insertBatchRecords(sheetName, jsonArrayPayload, opts) {
      if(!Object.hasOwn(DEFAULT_HEADERS,sheetName)||['Config','History'].includes(sheetName)) throw Error('CONFIG_PROTECTED_KEY: Use a dedicated writer.');
        const arr = typeof jsonArrayPayload === 'string' ? JSON.parse(jsonArrayPayload) : jsonArrayPayload;
        if (!Array.isArray(arr) || arr.length === 0) return JSON.stringify({ ok: true, status: 'ok', count: 0 });
        const { headers, rows } = await readSheetRaw(sheetName);
        const idCol = ID_COL_BY_SHEET[sheetName];
        const idIdx = idCol ? headers.indexOf(idCol) : -1;
        const existingIds = new Set(idIdx >= 0 ? rows.map((r) => String(r[idIdx])) : []);

        let cfgMap = null;
        let acc = null;
        let baseCcy = 'INR';
        if (sheetName === 'Transactions') {
          cfgMap = (await getConfigMap()).map;
          acc = await readSheetRaw('Accounts');
        } else if (sheetName === 'Investments') {
          baseCcy = await getBaseCurrencyCode();
        }

        const nowIso = makeVersionToken();
        const matrix = [];
        const formulaColIndices = new Set();
        const seenBatchIds = new Set();

        for (const item of arr) {
          const copy = Object.assign({}, item);
          validateSheetRow(sheetName, copy, false);
          if (idCol && copy[idCol]) {
            const idStr = String(copy[idCol]);
            if (existingIds.has(idStr)) {
              if (opts && opts.idempotent) {
                assertReplay(sheetName,rowToObj(headers,rows.find(r=>String(r[idIdx])===idStr)),copy);
                continue;
              }
              throw new Error('DUPLICATE_ID: Record ' + idStr + ' already exists in ' + sheetName + '.');
            }
            if (seenBatchIds.has(idStr)) throw Error('DUPLICATE_ID: Duplicate batch ID '+idStr);
            seenBatchIds.add(idStr);
          }
          if (sheetName === 'Transactions') {
            assertAmountPrecision(copy.Amount,await getBaseCurrencyCode(cfgMap),sheetName);
            assertDateNotBeforeArchiveCutoff(cfgMap, copy.Date, !!copy._allowPreArchive);
            assertTransactionAccountsExist(acc.rows, acc.headers, copy);
          }
          let finalObj = copy;
          if (sheetName === 'Investments') {
            const prep = prepareInvestmentRow(copy, baseCcy);
            finalObj = prep.row;
            headers.forEach((h, idx) => { if (prep.serverFormulaCols[h]) formulaColIndices.add(idx); });
          }
          if (headers.includes('UpdatedAt')) finalObj.UpdatedAt = nowIso;
          matrix.push(objToRow(headers, finalObj));
        }

        if (matrix.length > 0) {
          await appendRowsRaw(sheetName, matrix, {
            allowFormulas: formulaColIndices.size > 0,
            formulaColIndices
          });
        }
        return JSON.stringify({ ok: true, status: 'ok', count: matrix.length, updatedAt: nowIso });

    },

    async updateRecord(sheetName, idColumnName, recordId, jsonPayload) {
      if(!Object.hasOwn(DEFAULT_HEADERS,sheetName)||['Config','History'].includes(sheetName)) throw Error('STALE_WRITE: Invalid table');
      return enqueue(async () => {
        const obj = typeof jsonPayload === 'string' ? JSON.parse(jsonPayload) : Object.assign({}, jsonPayload);
        const expected = obj._expectedUpdatedAt;
        delete obj._expectedUpdatedAt;

        const { headers, rows } = await readSheetRaw(sheetName);
        const idIdx = headers.indexOf(idColumnName);
        const updIdx = headers.indexOf('UpdatedAt');
        if (idIdx < 0) throw new Error('Column not found: ' + idColumnName);
        const target = String(recordId);
        const rowIdx = rows.findIndex((r) => String(r[idIdx]) === target);
        if (rowIdx < 0) throw new Error('Record not found: ' + target);
        if (expected && updIdx >= 0 && String(rows[rowIdx][updIdx] || '') && String(rows[rowIdx][updIdx]) !== String(expected)) {
          throw new Error('STALE_WRITE: Record was modified on another device.');
        }

        const existingObj = rowToObj(headers, rows[rowIdx]);
        if (idColumnName!==ID_COL_BY_SHEET[sheetName] || (obj[idColumnName]!==undefined && String(obj[idColumnName])!==target)) throw Error('STALE_WRITE: Immutable record ID.');
        if (sheetName==='Accounts' && obj.AccountName!=null && obj.AccountName!==existingObj.AccountName) throw Error('Validation error: Use account rename.');
        const merged = Object.assign({}, existingObj, obj);
        validateSheetRow(sheetName, merged, false);

        if (sheetName === 'Transactions') {
          const { map: cfgMap } = await getConfigMap();
          assertNoIncompleteArchive(cfgMap);
          assertDateNotBeforeArchiveCutoff(cfgMap, merged.Date, !!merged._allowPreArchive);
          const baseCcy = String((cfgMap.CurrencyLocale || 'INR|en-IN').split('|')[0] || 'INR').trim().toUpperCase();
          assertAmountPrecision(merged.Amount, baseCcy, sheetName);
          const acc = await readSheetRaw('Accounts');
          assertTransactionAccountsExist(acc.rows, acc.headers, merged);
        }

        const nowIso = makeVersionToken();
        let finalObj = merged;
        let serverFormulaCols = null;
        if (sheetName === 'Investments') {
          const baseCcy = await getBaseCurrencyCode();
          const prep = prepareInvestmentRow(merged, baseCcy);
          finalObj = prep.row;
          serverFormulaCols = prep.serverFormulaCols;
        }
        if (updIdx >= 0) finalObj.UpdatedAt = nowIso;

        await verifyRowPosition(sheetName, headers, rows[rowIdx], rowIdx, idColumnName);
        await updateSingleRowRaw(sheetName, rowIdx + 2, headers, objToRow(headers, finalObj), serverFormulaCols);
        return JSON.stringify({ ok: true, status: 'ok', updatedAt: nowIso });
      });
    },

    async deleteRecord(sheetName, idColumnName, recordId, expectedUpdatedAt) {
      return enqueue(async () => {
        const { headers, rows } = await readSheetRaw(sheetName);
        const idIdx = headers.indexOf(idColumnName);
        const updIdx = headers.indexOf('UpdatedAt');
        const target = String(recordId);
        const rowIdx = rows.findIndex((r) => String(r[idIdx]) === target);
        if (!ID_COL_BY_SHEET[sheetName] || idColumnName!==ID_COL_BY_SHEET[sheetName] || ['Config','History'].includes(sheetName)) throw Error('STALE_WRITE: Invalid key or protected sheet.');
        if (rowIdx < 0) return JSON.stringify({ ok: true, status: 'ok', deleted: false });
        if (sheetName==='Accounts') await assertAccountUnused(rows[rowIdx][headers.indexOf('AccountName')]);
        if (expectedUpdatedAt && updIdx >= 0 && String(rows[rowIdx][updIdx] || '') && String(rows[rowIdx][updIdx]) !== String(expectedUpdatedAt)) {
          throw new Error('STALE_WRITE: Record was modified on another device.');
        }
        await verifyRowPosition(sheetName, headers, rows[rowIdx], rowIdx, idColumnName);
        try {
          await deleteRowsRaw(sheetName, [rowIdx]);
        } catch (delErr) {
          if (delErr.httpStatus === 429 || (delErr.httpStatus && delErr.httpStatus >= 500)) {
            const verify = await readSheetRaw(sheetName);
            const vIdIdx = verify.headers.indexOf(idColumnName);
            const stillIdx = vIdIdx >= 0 ? verify.rows.findIndex((r) => String(r[vIdIdx]) === target) : -1;
            if (stillIdx >= 0) {
              await verifyRowPosition(sheetName, headers, rows[rowIdx], stillIdx, idColumnName);
              await deleteRowsRaw(sheetName, [stillIdx]);
            }
          } else {
            throw delErr;
          }
        }
        return JSON.stringify({ ok: true, status: 'ok', deleted: true });
      });
    },

    async deleteToHistory(sheetName, idColumnName, recordId, expectedUpdatedAt, summaryText) {
      return enqueue(()=>rpc._deleteToHistory(sheetName, idColumnName, recordId, expectedUpdatedAt, summaryText));
    },
    async _deleteToHistory(sheetName, idColumnName, recordId, expectedUpdatedAt, summaryText) {
        const { headers, rows } = await readSheetRaw(sheetName);
        const idIdx = headers.indexOf(idColumnName);
        const updIdx = headers.indexOf('UpdatedAt');
        const target = String(recordId);
        const rowIdx = rows.findIndex((r) => String(r[idIdx]) === target);
        if (!ID_COL_BY_SHEET[sheetName] || idColumnName!==ID_COL_BY_SHEET[sheetName] || ['Config','History'].includes(sheetName)) throw Error('STALE_WRITE: Invalid key or protected sheet.');
        if (rowIdx < 0) return JSON.stringify({ ok: true, status: 'ok', deleted: false });
        if (sheetName==='Accounts') await assertAccountUnused(rows[rowIdx][headers.indexOf('AccountName')]);
        if (expectedUpdatedAt && updIdx >= 0 && String(rows[rowIdx][updIdx] || '') && String(rows[rowIdx][updIdx]) !== String(expectedUpdatedAt)) {
          throw new Error('STALE_WRITE: Record was modified on another device.');
        }
        const recObj = rowToObj(headers, rows[rowIdx]);
        const histEntry = {
          HistoryID: 'HIST-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
          DeletedAt: new Date().toISOString(),
          SourceSheet: sheetName,
          RecordID: target,
          Summary: String(summaryText || (sheetName + ': ' + target)),
          RawJSON: JSON.stringify(recObj)
        };
        const histSheet = await readSheetRaw('History');
        const prior=histSheet.rows.map(r=>rowToObj(histSheet.headers,r)).find(x=>x.SourceSheet===sheetName && x.RecordID===target && x.RawJSON===histEntry.RawJSON);
        if(prior) histEntry.HistoryID=prior.HistoryID;
        else await appendRowsRaw('History', [objToRow(histSheet.headers, histEntry)]);
        await deleteRowsRaw(sheetName, [rowIdx]);
        return JSON.stringify({ ok: true, status: 'ok', historyId: histEntry.HistoryID });

    },

    async unlinkAndDeleteToHistory(sheetName, idColumnName, recordId, expectedUpdatedAt, counterpartExpectedUpdatedAt, summaryText) {
      return enqueue(async () => {
        const { headers, rows } = await readSheetRaw(sheetName);
        const idIdx = headers.indexOf(idColumnName);
        const updIdx = headers.indexOf('UpdatedAt');
        const target = String(recordId);
        const rowIdx = rows.findIndex((r) => String(r[idIdx]) === target);
        if (!ID_COL_BY_SHEET[sheetName] || idColumnName!==ID_COL_BY_SHEET[sheetName] || ['Config','History'].includes(sheetName)) throw Error('STALE_WRITE: Invalid key or protected sheet.');
        if (rowIdx < 0) return JSON.stringify({ ok: true, status: 'ok', deleted: false });
        if (sheetName==='Accounts') await assertAccountUnused(rows[rowIdx][headers.indexOf('AccountName')]);
        if (expectedUpdatedAt && updIdx >= 0 && String(rows[rowIdx][updIdx] || '') && String(rows[rowIdx][updIdx]) !== String(expectedUpdatedAt)) {
          throw new Error('STALE_WRITE: Record was modified on another device.');
        }
        const recObj = rowToObj(headers, rows[rowIdx]);
        const nowIso = makeVersionToken();

        if (sheetName === 'Transactions' && recObj.LinkedSplitID) {
          const sp = await readSheetRaw('Splits');
          const spIdIdx = sp.headers.indexOf('SplitID');
          const lTxnIdx = sp.headers.indexOf('LinkedTxnID');
          const spUpdIdx = sp.headers.indexOf('UpdatedAt');
          const spRowIdx = sp.rows.findIndex((r) => String(r[spIdIdx]) === String(recObj.LinkedSplitID));
          if (spRowIdx >= 0 && lTxnIdx >= 0) {
            if (counterpartExpectedUpdatedAt && spUpdIdx >= 0 && String(sp.rows[spRowIdx][spUpdIdx] || '') && String(sp.rows[spRowIdx][spUpdIdx]) !== String(counterpartExpectedUpdatedAt)) {
              throw new Error('STALE_WRITE: Linked Split was modified on another device.');
            }
            const nextRow = sp.rows[spRowIdx].slice();
            nextRow[lTxnIdx] = '';
            if (spUpdIdx >= 0) nextRow[spUpdIdx] = nowIso;
            await updateSingleRowRaw('Splits', spRowIdx + 2, sp.headers, nextRow, null);
          }
        } else if (sheetName === 'Splits' && recObj.LinkedTxnID) {
          const tx = await readSheetRaw('Transactions');
          const txIdIdx = tx.headers.indexOf('TransactionID');
          const lSpIdx = tx.headers.indexOf('LinkedSplitID');
          const txUpdIdx = tx.headers.indexOf('UpdatedAt');
          const txRowIdx = tx.rows.findIndex((r) => String(r[txIdIdx]) === String(recObj.LinkedTxnID));
          if (txRowIdx >= 0 && lSpIdx >= 0) {
            if (counterpartExpectedUpdatedAt && txUpdIdx >= 0 && String(tx.rows[txRowIdx][txUpdIdx] || '') && String(tx.rows[txRowIdx][txUpdIdx]) !== String(counterpartExpectedUpdatedAt)) {
              throw new Error('STALE_WRITE: Linked Transaction was modified on another device.');
            }
            const nextRow = tx.rows[txRowIdx].slice();
            nextRow[lSpIdx] = '';
            if (txUpdIdx >= 0) nextRow[txUpdIdx] = nowIso;
            await updateSingleRowRaw('Transactions', txRowIdx + 2, tx.headers, nextRow, null);
          }
        }

        const histSheet = await readSheetRaw('History');
        await appendRowsRaw('History', [objToRow(histSheet.headers, {
          HistoryID: 'HIST-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
          DeletedAt: nowIso,
          SourceSheet: sheetName,
          RecordID: target,
          Summary: String(summaryText || (sheetName + ': ' + target)),
          RawJSON: JSON.stringify(recObj)
        })]);
        await deleteRowsRaw(sheetName, [rowIdx]);
        return JSON.stringify({ ok: true, status: 'ok' });
      });
    },

    async deleteLinkedPairToHistory(splitId, expectedSplitUpdatedAt, txnId, expectedTxnUpdatedAt, summaryText) {
      return enqueue(async()=>{
        await rpc._deleteToHistory('Splits','SplitID',splitId,expectedSplitUpdatedAt,summaryText);
        if(txnId) await rpc._deleteToHistory('Transactions','TransactionID',txnId,expectedTxnUpdatedAt,summaryText);
        return JSON.stringify({ok:true});
      });
    },

    async deleteBatchRecords(sheetName, idColumnName, idsJson) {
      return enqueue(async () => {
        const ids = new Set((typeof idsJson === 'string' ? JSON.parse(idsJson) : idsJson).map(String));
        const { headers, rows } = await readSheetRaw(sheetName);
        const idIdx = headers.indexOf(idColumnName);
        if (!ID_COL_BY_SHEET[sheetName] || idColumnName!==ID_COL_BY_SHEET[sheetName] || sheetName==='Config') throw Error('Validation error: Invalid key');
        if (sheetName==='Accounts') for (const row of rows) if(ids.has(String(row[idIdx]))) await assertAccountUnused(row[headers.indexOf('AccountName')]);
        const toDelete = [];
        rows.forEach((r, idx) => {
          if (ids.has(String(r[idIdx]))) toDelete.push(idx);
        });
        await deleteRowsRaw(sheetName, toDelete);
        return JSON.stringify({ ok: true, status: 'ok', deletedCount: toDelete.length });
      });
    },

    async renameFieldValuesBatch(opsJson) {
      return enqueue(async () => {
        const ops = typeof opsJson === 'string' ? JSON.parse(opsJson) : opsJson;
        const bySheet = {};
        (ops || []).forEach((op) => {
          if (!op || !op.sheet) return;
          if (!['Transactions','PendingReview','Splits'].includes(op.sheet)) throw Error('Validation error: Protected rename target');
          if (!bySheet[op.sheet]) bySheet[op.sheet] = [];
          bySheet[op.sheet].push(op);
        });
        const nowIso = makeVersionToken();
        for (const sheetName of Object.keys(bySheet)) {
          const { headers, rows } = await readSheetRaw(sheetName);
          const prevCount = rows.length + 1;
          const updIdx = headers.indexOf('UpdatedAt');
          let changed = false;
          bySheet[sheetName].forEach((op) => {
            const colIdx = headers.indexOf(op.column);
            if (colIdx < 0) return;
            rows.forEach((r) => {
              if (String(r[colIdx]) === String(op.oldVal)) {
                r[colIdx] = op.newVal;
                if (updIdx >= 0) r[updIdx] = nowIso;
                changed = true;
              }
            });
          });
          if (changed) await writeSheetSafe(sheetName, [headers].concat(rows), { prevRowCount: prevCount });
        }
        return JSON.stringify({ ok: true, status: 'ok' });
      });
    },

    async renameAccountAndReferences(accountId, payloadJson) {
      return enqueue(async () => {
        const payload = typeof payloadJson === 'string' ? JSON.parse(payloadJson) : Object.assign({}, payloadJson);
        const expected = payload._expectedUpdatedAt;
        delete payload._expectedUpdatedAt;

        const acc = await readSheetRaw('Accounts');
        const idIdx = acc.headers.indexOf('AccountID');
        const nameIdx = acc.headers.indexOf('AccountName');
        const updIdx = acc.headers.indexOf('UpdatedAt');
        const rowIdx = acc.rows.findIndex((r) => String(r[idIdx]) === String(accountId));
        if (rowIdx < 0) throw new Error('Account not found: ' + accountId);
        if (expected && updIdx >= 0 && String(acc.rows[rowIdx][updIdx] || '') && String(acc.rows[rowIdx][updIdx]) !== String(expected)) {
          throw new Error('STALE_WRITE: Account was modified on another device.');
        }

        const cfgBefore = await getConfigMap();
        let pendingRename = null;
        try {
          if (cfgBefore.map.PendingRenameOp) pendingRename = JSON.parse(cfgBefore.map.PendingRenameOp);
        } catch (e) {}

        let oldName = String(acc.rows[rowIdx][nameIdx] || '');
        const merged = Object.assign({}, rowToObj(acc.headers, acc.rows[rowIdx]), payload);
        validateSheetRow('Accounts', merged, false);
        const newName = String(merged.AccountName || oldName);
        if (String(merged.AccountID)!==String(accountId) || acc.rows.some((r,i)=>i!==rowIdx && normalizeKey(r[nameIdx])===normalizeKey(newName))) throw Error('Validation error: Duplicate account or changed ID');
        const nowIso = makeVersionToken();
        if (updIdx >= 0) merged.UpdatedAt = nowIso;

        // F09: If a previous rename was interrupted after updating Accounts, recover oldName from journal
        if (pendingRename && String(pendingRename.accountId) === String(accountId) && pendingRename.oldName && oldName === newName) {
          oldName = String(pendingRename.oldName);
        } else if (oldName && oldName !== newName) {
          cfgBefore.map.PendingRenameOp = JSON.stringify({ accountId: String(accountId), oldName, newName, startedAt: nowIso });
          await writeConfigMap(cfgBefore.map, cfgBefore.prevRowCount);
        }

        await updateSingleRowRaw('Accounts', rowIdx + 2, acc.headers, objToRow(acc.headers, merged), null);

        if (oldName && oldName !== newName) {
          for (const sh of [...unit.props.keys()].filter(n=>/^(Transactions|PendingReview|(?:Archived_)?Transactions_\d{4})$/.test(n))) {
            const t = await readSheetRaw(sh);
            const prevCount = t.rows.length + 1;
            const sIdx = t.headers.indexOf('SourceAccount');
            const dIdx = t.headers.indexOf('DestinationAccount');
            const uIdx = t.headers.indexOf('UpdatedAt');
            let changed = false;
            t.rows.forEach((r) => {
              if (sIdx >= 0 && normalizeKey(r[sIdx]) === normalizeKey(oldName)) { r[sIdx] = newName; changed = true; if (uIdx >= 0) r[uIdx] = nowIso; }
              if (dIdx >= 0 && normalizeKey(r[dIdx]) === normalizeKey(oldName)) { r[dIdx] = newName; changed = true; if (uIdx >= 0) r[uIdx] = nowIso; }
            });
            if (changed) await writeSheetSafe(sh, [t.headers].concat(t.rows), { prevRowCount: prevCount });
          }
          const cfgAfter = await getConfigMap();
          if (cfgAfter.map.PendingRenameOp) {
            delete cfgAfter.map.PendingRenameOp;
            await writeConfigMap(cfgAfter.map, cfgAfter.prevRowCount);
          }
        }
        return JSON.stringify({ ok: true, status: 'ok', updatedAt: nowIso });
      });
    },

    async createSplitWithOptionalTransaction(splitJson, txnJson, opts) {
      return enqueue(async () => {
        const nowIso = makeVersionToken();
        const spObj = typeof splitJson === 'string' ? JSON.parse(splitJson) : Object.assign({}, splitJson);
        validateSheetRow('Splits', spObj, false);

        if (txnJson) {
          const txnObj = typeof txnJson === 'string' ? JSON.parse(txnJson) : Object.assign({}, txnJson);
          validateSheetRow('Transactions', txnObj, false);
          const { map: cfgMap } = await getConfigMap();
          assertAmountPrecision(txnObj.Amount,await getBaseCurrencyCode(cfgMap),'Transactions');
          assertDateNotBeforeArchiveCutoff(cfgMap, txnObj.Date, !!txnObj._allowPreArchive);
          const acc = await readSheetRaw('Accounts');
          assertTransactionAccountsExist(acc.rows, acc.headers, txnObj);

          const tx = await readSheetRaw('Transactions');
          const txIdIdx = tx.headers.indexOf('TransactionID');
          const alreadyTx = txIdIdx >= 0 && txnObj.TransactionID && tx.rows.some((r) => String(r[txIdIdx]) === String(txnObj.TransactionID));
          if(alreadyTx) assertReplay('Transactions',rowToObj(tx.headers,tx.rows.find(r=>String(r[txIdIdx])===String(txnObj.TransactionID))),txnObj);
          if (!alreadyTx) {
            if (tx.headers.includes('UpdatedAt')) txnObj.UpdatedAt = nowIso;
            await appendRowsRaw('Transactions', [objToRow(tx.headers, txnObj)]);
          } else if (!(opts && opts.idempotent)) {
            throw new Error('DUPLICATE_ID: Transaction ' + txnObj.TransactionID + ' already exists.');
          }
        }

        const sp = await readSheetRaw('Splits');
        const spIdIdx = sp.headers.indexOf('SplitID');
        const alreadySp = spIdIdx >= 0 && spObj.SplitID && sp.rows.some((r) => String(r[spIdIdx]) === String(spObj.SplitID));
        if(alreadySp) assertReplay('Splits',rowToObj(sp.headers,sp.rows.find(r=>String(r[spIdIdx])===String(spObj.SplitID))),spObj);
        if (!alreadySp) {
          if (sp.headers.includes('UpdatedAt')) spObj.UpdatedAt = nowIso;
          await appendRowsRaw('Splits', [objToRow(sp.headers, spObj)]);
        } else if (!(opts && opts.idempotent)) {
          throw new Error('DUPLICATE_ID: Split ' + spObj.SplitID + ' already exists.');
        }
        return JSON.stringify({ ok: true, status: 'ok', updatedAt: nowIso });
      });
    },

    _applySettlementToSplitObj(existingObj, settlementOrPatch) {
      const merged = Object.assign({}, existingObj);
      if (settlementOrPatch && (Object.prototype.hasOwnProperty.call(settlementOrPatch, 'SettlementsJSON') || Object.prototype.hasOwnProperty.call(settlementOrPatch, 'settlementsJson'))) {
        if (settlementOrPatch.SettlementsJSON !== undefined) merged.SettlementsJSON = typeof settlementOrPatch.SettlementsJSON === 'string' ? settlementOrPatch.SettlementsJSON : JSON.stringify(settlementOrPatch.SettlementsJSON);
        if (settlementOrPatch.settlementsJson !== undefined) merged.SettlementsJSON = typeof settlementOrPatch.settlementsJson === 'string' ? settlementOrPatch.settlementsJson : JSON.stringify(settlementOrPatch.settlementsJson);
        if (settlementOrPatch.Status || settlementOrPatch.status) merged.Status = settlementOrPatch.Status || settlementOrPatch.status;
        return merged;
      }
      const ev = settlementOrPatch || {};
      let list = [];
      list = JSON.parse(existingObj.SettlementsJSON || '[]');
      if (!Array.isArray(list)) throw Error('Validation error: Invalid settlement history');
      const evId = String(ev.id || '');
      if(!evId || !(Number(ev.amount)>0)) throw Error('Validation error: Missing settlement amount or ID');
      const prior=list.find(x=>String(x.id)===evId);
      if (prior && JSON.stringify(prior)!==JSON.stringify(ev)) throw Error('DUPLICATE_ID: Settlement details conflict');
      const parts=JSON.parse(existingObj.ParticipantsJSON||'{}');
      if(String(existingObj.PaidBy||'You').toLowerCase()==='you' && ev.person && !Array.isArray(parts) && Object.keys(parts).length) {
        const share=Number(parts[ev.person]?.share ?? parts[ev.person]);
        const received=list.filter(x=>x.person===ev.person).reduce((a,x)=>a+Number(x.amount),0);
        if(!Number.isFinite(share)||Math.round((received+(prior?0:Number(ev.amount)))*1000)>Math.round(share*1000)) throw Error('Validation error: Invalid participant or excess settlement');
      }
      if (!evId || !list.some((x) => String(x && x.id) === evId)) {
        list.push(ev);
      }
      merged.SettlementsJSON = JSON.stringify(list);
      // Recompute status from participants + settlements
      const settledTotal = list.reduce((s, x) => s + Math.abs(Number(x && x.amount) || 0), 0);
      const totalAmt = Number(existingObj.TotalAmount) || 0;
      const yourShare = Number(existingObj.YourShare) || 0;
      const paidBy = String(existingObj.PaidBy || 'You').trim();
      const targetDue = paidBy.toLowerCase() === 'you' ? Math.max(0, totalAmt - yourShare) : Math.max(0, yourShare);
      if (Math.round(settledTotal*1000)>Math.round(targetDue*1000)) throw Error('Validation error: Settlement exceeds balance');
      if (targetDue > 0 && Math.round(settledTotal*1000) === Math.round(targetDue*1000)) merged.Status = 'Settled';
      else if (settledTotal > 0) merged.Status = 'Partial';
      else merged.Status = existingObj.Status || 'Open';
      return merged;
    },

    async recordSplitSettlement(splitId, settlementJson, txnJson, expectedSplitUpdatedAt) {
      return enqueue(async () => {
        const nowIso = makeVersionToken();
        const sp = await readSheetRaw('Splits');
        const idIdx = sp.headers.indexOf('SplitID');
        const updIdx = sp.headers.indexOf('UpdatedAt');
        const rowIdx = sp.rows.findIndex((r) => String(r[idIdx]) === String(splitId));
        if (rowIdx < 0) throw new Error('Split not found: ' + splitId);
        const eventData=typeof settlementJson==='string'?JSON.parse(settlementJson):settlementJson;
        const cashData=typeof txnJson==='string'?JSON.parse(txnJson):txnJson;
        if(!eventData?.id || (cashData && (Number(cashData.Amount)!==Number(eventData.amount) || eventData.txnId!==cashData.TransactionID))) throw Error('Validation error: Settlement and payment disagree');
        assertAmountPrecision(eventData.amount,await getBaseCurrencyCode(),'Splits');
        if(JSON.parse(sp.rows[rowIdx][sp.headers.indexOf('SettlementsJSON')]||'[]').some(e=>e.id===eventData.id)) {
          rpc._applySettlementToSplitObj(rowToObj(sp.headers,sp.rows[rowIdx]),eventData);
          if(cashData) {
            const tx=await readSheetRaw('Transactions');
            const existing=tx.rows.find(r=>r[tx.headers.indexOf('TransactionID')]===cashData.TransactionID);
            if(!existing) throw Error('STALE_WRITE: Settlement is missing cash');
            assertReplay('Transactions',rowToObj(tx.headers,existing),cashData);
          }
          return JSON.stringify({ok:true,idempotent:true});
        }
        if (expectedSplitUpdatedAt && updIdx >= 0 && String(sp.rows[rowIdx][updIdx] || '') && String(sp.rows[rowIdx][updIdx]) !== String(expectedSplitUpdatedAt)) {
          throw new Error('STALE_WRITE: Split was modified on another device.');
        }
        if (txnJson) {
          const txnObj = typeof txnJson === 'string' ? JSON.parse(txnJson) : Object.assign({}, txnJson);
          validateSheetRow('Transactions', txnObj, false);
          const { map: cfgMap } = await getConfigMap();
          assertNoIncompleteArchive(cfgMap);
          assertAmountPrecision(txnObj.Amount,await getBaseCurrencyCode(cfgMap),'Transactions');
          assertDateNotBeforeArchiveCutoff(cfgMap, txnObj.Date, !!txnObj._allowPreArchive);
          const acc = await readSheetRaw('Accounts');
          assertTransactionAccountsExist(acc.rows, acc.headers, txnObj);

          const tx = await readSheetRaw('Transactions');
          const txIdIdx = tx.headers.indexOf('TransactionID');
          const exists = txIdIdx >= 0 && txnObj.TransactionID && tx.rows.some((r) => String(r[txIdIdx]) === String(txnObj.TransactionID));
          if(exists) assertReplay('Transactions',rowToObj(tx.headers,tx.rows.find(r=>String(r[txIdIdx])===String(txnObj.TransactionID))),txnObj);
          if (!exists) {
            if (tx.headers.includes('UpdatedAt')) txnObj.UpdatedAt = nowIso;
            await appendRowsRaw('Transactions', [objToRow(tx.headers, txnObj)]);
          }
        }
        const patch = typeof settlementJson === 'string' ? JSON.parse(settlementJson) : settlementJson;
        const merged = rpc._applySettlementToSplitObj(rowToObj(sp.headers, sp.rows[rowIdx]), patch);
        if (updIdx >= 0) merged.UpdatedAt = nowIso;
        await updateSingleRowRaw('Splits', rowIdx + 2, sp.headers, objToRow(sp.headers, merged), null);
        return JSON.stringify({ ok: true, status: 'ok', updatedAt: nowIso });
      });
    },

    async recordBulkSplitSettlement(allocationsJson, txnJson) {
      return enqueue(async () => {
        const nowIso = makeVersionToken();
        const allocs = typeof allocationsJson === 'string' ? JSON.parse(allocationsJson) : allocationsJson;
        // F02: Validate ALL splits & expectedUpdatedAt BEFORE writing any cash or split row!
        const sp = await readSheetRaw('Splits');
        const prevCount = sp.rows.length + 1;
        const idIdx = sp.headers.indexOf('SplitID');
        const updIdx = sp.headers.indexOf('UpdatedAt');
        const payment=typeof txnJson==='string'?JSON.parse(txnJson):txnJson;
        const base=await getBaseCurrencyCode();
        if(!allocs?.length || new Set(allocs.map(a=>a.splitId)).size!==allocs.length ||
            (payment && Math.round(Number(payment.Amount)*1000)*(payment.Type==='PAID_BACK'?-1:1)!==allocs.reduce((n,a)=>n+(a.settlement?.direction==='OUT'?-1:1)*Math.round(Number(a.settlement?.amount)*1000),0))) throw Error('Validation error: Bulk allocations do not match payment');
        for (const al of (allocs || [])) {
          if(!al.settlement?.id || (payment && al.settlement.txnId!==payment.TransactionID)) throw Error('Validation error: Missing settlement link');
          assertAmountPrecision(al.settlement.amount,base,'Splits');
          const idx = sp.rows.findIndex((r) => String(r[idIdx]) === String(al.splitId));
          if (idx < 0) throw new Error('Split not found: ' + al.splitId);
          const expUpd = al.expectedUpdatedAt || al.expectedSplitUpdatedAt;
          if (expUpd && updIdx >= 0 && String(sp.rows[idx][updIdx] || '') && String(sp.rows[idx][updIdx]) !== String(expUpd)) {
            throw new Error('STALE_WRITE: Split ' + al.splitId + ' was modified on another device.');
          }
        }

        if (payment && Number(payment.Amount)!==0) {
          const txnObj = typeof txnJson === 'string' ? JSON.parse(txnJson) : Object.assign({}, txnJson);
          validateSheetRow('Transactions', txnObj, false);
          const { map: cfgMap } = await getConfigMap();
          assertNoIncompleteArchive(cfgMap);
          assertAmountPrecision(txnObj.Amount,await getBaseCurrencyCode(cfgMap),'Transactions');
          assertDateNotBeforeArchiveCutoff(cfgMap, txnObj.Date, !!txnObj._allowPreArchive);
          const acc = await readSheetRaw('Accounts');
          assertTransactionAccountsExist(acc.rows, acc.headers, txnObj);

          const tx = await readSheetRaw('Transactions');
          const txIdIdx = tx.headers.indexOf('TransactionID');
          const exists = txIdIdx >= 0 && txnObj.TransactionID && tx.rows.some((r) => String(r[txIdIdx]) === String(txnObj.TransactionID));
          if(exists) assertReplay('Transactions',rowToObj(tx.headers,tx.rows.find(r=>String(r[txIdIdx])===String(txnObj.TransactionID))),txnObj);
          if (!exists) {
            if (tx.headers.includes('UpdatedAt')) txnObj.UpdatedAt = nowIso;
            await appendRowsRaw('Transactions', [objToRow(tx.headers, txnObj)]);
          }
        }

        (allocs || []).forEach((al) => {
          const idx = sp.rows.findIndex((r) => String(r[idIdx]) === String(al.splitId));
          if (idx >= 0) {
            const existing = rowToObj(sp.headers, sp.rows[idx]);
            const merged = al.settlement
              ? rpc._applySettlementToSplitObj(existing, al.settlement)
              : rpc._applySettlementToSplitObj(existing, {
                  SettlementsJSON: al.settlementsJson !== undefined ? al.settlementsJson : al.SettlementsJSON,
                  Status: al.status || al.Status
                });
            if (updIdx >= 0) merged.UpdatedAt = nowIso;
            sp.rows[idx] = objToRow(sp.headers, merged);
          }
        });
        await writeSheetSafe('Splits', [sp.headers].concat(sp.rows), { prevRowCount: prevCount });
        return JSON.stringify({ ok: true, status: 'ok', updatedAt: nowIso });
      });
    },

    async revertSplitSettlement(txnId, splitIdsJson, settlementId, expectedJson) {
      return enqueue(async () => {
        const nowIso = makeVersionToken();
        const splitIds = new Set((typeof splitIdsJson === 'string' ? JSON.parse(splitIdsJson) : splitIdsJson).map(String));
        const sp = await readSheetRaw('Splits');
        const required=typeof expectedJson==='string'?JSON.parse(expectedJson||'{}'):expectedJson||{};
        const prevSpCount = sp.rows.length + 1;
        const idIdx = sp.headers.indexOf('SplitID');
        const setIdx = sp.headers.indexOf('SettlementsJSON');
        const stIdx = sp.headers.indexOf('Status');
        const totIdx = sp.headers.indexOf('TotalAmount');
        const ysIdx = sp.headers.indexOf('YourShare');
        const pbIdx = sp.headers.indexOf('PaidBy');
        const updIdx = sp.headers.indexOf('UpdatedAt');

        sp.rows.forEach((r) => {
          if (!splitIds.has(String(r[idIdx]))) return;
          if(required[r[idIdx]] && required[r[idIdx]]!==r[updIdx]) throw Error('STALE_WRITE: Split changed before undo');
          let arr=JSON.parse(r[setIdx]||'[]');
          const filtered = arr.filter((s) => {
            if (settlementId && s.id && String(s.id) === String(settlementId)) return false;
            if (txnId && s.txnId && String(s.txnId) === String(txnId)) return false;
            return true;
          });
          if (arr.length===filtered.length) throw Error('STALE_WRITE: Settlement not found');
          r[setIdx] = JSON.stringify(filtered);
          const settledSum = filtered.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
          const total = Number(r[totIdx]) || 0;
          const yourShare = Number(r[ysIdx]) || 0;
          const paidByYou = String(r[pbIdx] || 'You').toLowerCase() === 'you';
          const expectedDue = paidByYou ? Math.max(0, total - yourShare) : yourShare;
          r[stIdx] = Math.round(settledSum*1000)===0 ? 'Pending' : (Math.round(settledSum*1000) >= Math.round(expectedDue*1000) ? 'Settled' : 'Partial');
          if (updIdx >= 0) r[updIdx] = nowIso;
        });
        if (sp.rows.filter(r=>splitIds.has(String(r[idIdx]))).length!==splitIds.size || !splitIds.size ||
          (txnId && sp.rows.some(r=>JSON.parse(r[setIdx]||'[]').some(e=>e.txnId===txnId)))) throw Error('STALE_WRITE: Incomplete settlement selection');
        await writeSheetSafe('Splits', [sp.headers].concat(sp.rows), { prevRowCount: prevSpCount });

        if (txnId) {
          const tx = await readSheetRaw('Transactions');
          const txIdIdx = tx.headers.indexOf('TransactionID');
          const rowIdx = tx.rows.findIndex((r) => String(r[txIdIdx]) === String(txnId));
          if (rowIdx >= 0) await deleteRowsRaw('Transactions', [rowIdx]);
        }
        return JSON.stringify({ ok: true, status: 'ok', updatedAt: nowIso });
      });
    },

    async resumePendingOperations() {
      return enqueue(async () => {
        const { map: cfgMap, prevRowCount } = await getConfigMap();
        let resumed = 0;
        let dirty = false;

        const rawArchOp = cfgMap.ArchiveOperationState || cfgMap.PendingArchiveOp;
        if (rawArchOp) {
          try {
            const op = JSON.parse(rawArchOp);
            if (op && op.status !== 'COMPLETED' && op.cutoffYear) {
              await rpc._executeArchiveUnlocked(op.cutoffYear, op.updatedBalancesJson || null, op.updatedLoansJson || null);
              resumed += 1;
            }
          } catch (e) {
            throw new Error('Failed to resume ArchiveOperationState: ' + (e && e.message ? e.message : e));
          }
        }

        if (cfgMap.PendingCurrencyOverrideOp) {
          try {
            const op = JSON.parse(cfgMap.PendingCurrencyOverrideOp);
            if (op && op.status !== 'COMPLETED' && op.nextLocale) {
              await rpc._executeCurrencyOverrideUnlocked(op.nextLocale);
              resumed += 1;
            } else {
              delete cfgMap.PendingCurrencyOverrideOp;
              dirty = true;
            }
          } catch (e) {
            throw new Error('Failed to resume PendingCurrencyOverrideOp: ' + (e && e.message ? e.message : e));
          }
        }

        if (dirty) await writeConfigMap(cfgMap, prevRowCount);
        if (!resumed) assertNoIncompleteArchive(cfgMap);
        return JSON.stringify({ ok: true, status: 'ok', resumed });
      },true);
    },

    async _executeArchiveUnlocked(cutoffYear, updatedBalancesJson, updatedLoansJson) {
      const yrCut=Number(cutoffYear);
      const zone=unit.meta.properties?.timeZone||'UTC';
      const nowYear=Number(new Intl.DateTimeFormat('en-US',{year:'numeric',timeZone:zone}).format(new Date()));
      if (!Number.isInteger(yrCut)||yrCut<1990||yrCut>nowYear) throw Error('Invalid archive cutoff year');
      const cfg=await getConfigMap();
      const raw=cfg.map.ArchiveOperationState||cfg.map.PendingArchiveOp;
      if(raw && JSON.parse(raw).status!=='COMPLETED') {
        // Old clients could have applied some balances. Never guess the missing phase.
        throw Error('RECOVERY_REQUIRED: Legacy close has uncertain balances. Compare the original backup and year tabs before continuing.');
      }
      const tx=await readSheetRaw('Transactions'), acc=await readSheetRaw('Accounts'), loans=await readSheetRaw('Liabilities');
      const before=[],keep=[],groups=new Map(),seen=new Set(), archived=new Map();
      const currency=await getBaseCurrencyCode(cfg.map),dec=getCurrencyDecimals(currency),scale=10**dec;
      const balances=new Map(), stamp=makeVersionToken();
      for(const row of acc.rows) {
        const account=rowToObj(acc.headers,row),key=normalizeKey(account.AccountName);
        if(!key||balances.has(key)) throw Error('Validation error: Missing or duplicate account');
        assertAmountPrecision(account.InitialBalance,currency,'Accounts');
        balances.set(key,Math.round(Number(account.InitialBalance||0)*scale));
      }
      const change=(name,delta)=>{
        const key=normalizeKey(name);
        if(!balances.has(key)) throw Error('UNKNOWN_ACCOUNT: '+name);
        const amount=balances.get(key)+delta;
        if(!Number.isSafeInteger(amount)) throw Error('Validation error: Balance out of range');
        balances.set(key,amount);
      };
      for(const row of tx.rows) {
        const t=rowToObj(tx.headers,row),y=Number(String(t.Date).slice(0,4));
        if(!t.TransactionID||seen.has(t.TransactionID)||!isValidIsoDate(t.Date)) throw Error('Validation error: Missing or repeated transaction ID or invalid date');
        seen.add(t.TransactionID);
        if(y>=yrCut){keep.push(row);continue;}
        validateSheetRow('Transactions',t,false);
        assertAmountPrecision(t.Amount,currency,'Transactions');
        const amt=Math.round(Number(t.Amount)*scale);
        if(['EXPENSE','TRANSFER','PAID_BACK','HELP_GIVEN'].includes(t.Type)) change(t.SourceAccount,-amt);
        if(['INCOME','TRANSFER','RECEIVED_BACK'].includes(t.Type)) change(t.DestinationAccount,amt);
        before.push({...t,DateStr:t.Date});
        if(!groups.has(y)) groups.set(y,[]);
        groups.get(y).push(row);
      }
      if(!before.length) return;
      for(const name of unit.props.keys()) if(/^(?:Archived_)?Transactions_\d{4}$/.test(name)) {
        const t=await readSheetRaw(name);
        if(t.headers.length && JSON.stringify(t.headers)!==JSON.stringify(tx.headers)) throw Error('SCHEMA_MISMATCH: '+name);
        for(const r of t.rows) {
          const entry=rowToObj(t.headers,r);
          if(!entry.TransactionID || archived.has(entry.TransactionID) || !name.endsWith(String(entry.Date).slice(0,4))) throw Error('DUPLICATE_ID: Invalid archive '+name);
          archived.set(entry.TransactionID,entry);
        }
      }
      for(const [y,rows] of groups) {
        const name='Archived_Transactions_'+y;
        const fresh=rows.filter(r=>{
          const t=rowToObj(tx.headers,r), old=archived.get(t.TransactionID);
          if(old) assertReplay('Transactions',old,t);
          return !old;
        });
        if(!unit.props.has(name)) newTable(name,rows.length+1,tx.headers.length);
        if(!unit.tables.get(name)?.headers.length) stageRows(name,0,[tx.headers,...fresh],null,true);
        else if(fresh.length) await appendRowsRaw(name,fresh);
      }
      const cutoff=(yrCut-1)+'-12-31';
      for(const r of acc.rows) {
        r[acc.headers.indexOf('InitialBalance')]=balances.get(normalizeKey(r[acc.headers.indexOf('AccountName')]))/scale;
        r[acc.headers.indexOf('UpdatedAt')]=stamp;
      }
      const all=loans.rows.map(r=>rowToObj(loans.headers,r));
      loans.rows.forEach((r,i)=>{
        const l=all[i];
        const activeOpening=l.OpeningBalance!=null&&l.OpeningBalance!==''&&Number.isFinite(Number(l.OpeningBalance))&&l.AsOfDate&&String(l.AsOfDate).slice(0,10)<=cutoff;
        if((!activeOpening&&String(l.StartDate||'').slice(0,10)>cutoff)||String(l.AsOfDate||'').slice(0,10)>cutoff)return;
        r[loans.headers.indexOf('OpeningBalance')]=computeLoanBalanceOnServer_(l,before,all,cutoff,zone,dec);
        r[loans.headers.indexOf('AsOfDate')]=cutoff;
        r[loans.headers.indexOf('UpdatedAt')]=stamp;
      });
      if(acc.rows.length) stageRows('Accounts',0,[acc.headers,...acc.rows],null,true);
      if(all.length) stageRows('Liabilities',0,[loans.headers,...loans.rows],null,true);
      stageRows('Transactions',0,[tx.headers,...keep],null,true,tx.rows.length+1);
      cfg.map.LastArchiveCutoff=cfg.map.LastArchiveCutoffYear=String(Math.max(Number(cfg.map.LastArchiveCutoff||0),yrCut));
      cfg.map.LastArchiveAt=new Date().toISOString();
      await writeConfigMap(cfg.map,cfg.prevRowCount);
    },
    async archiveTransactionsBeforeYear(cutoffYear, updatedBalancesJson, updatedLoansJson) {
      return enqueue(async () => {
        await rpc._executeArchiveUnlocked(cutoffYear, updatedBalancesJson, updatedLoansJson);
        return JSON.stringify({ ok: true, status: 'ok' });
      });
    },

    async getArchivedTransactionsForYear(year) {
      const y = Number(year);
      const candidates = ['Archived_Transactions_' + y, 'Transactions_' + y];
      for (const shName of candidates) {
        try {
          const range = encodeURIComponent("'" + shName + "'!A1:ZZ");
          const res = await apiFetch(
            'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) +
            '/values/' + range + '?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING',
            { method: 'GET' }
          );
          if (Array.isArray(res.values) && res.values.length > 0) {
            const hdrs = res.values[0].map((h) => String(h || '').trim());
            const norm = [hdrs];
            for (let r = 1; r < res.values.length; r++) {
              const row = res.values[r].slice();
              while (row.length < hdrs.length) row.push('');
              for (let c = 0; c < hdrs.length; c++) {
                if (DATE_COLUMNS.has(hdrs[c])) row[c] = normalizeDateCell(row[c]);
              }
              norm.push(row);
            }
            return JSON.stringify({ _compact: true, rows: norm });
          }
        } catch (e) {
          const msg = String((e && e.message) || e || '');
          const isNotFound = (e && (e.httpStatus === 400 || e.httpStatus === 404)) || /Unable to parse range|not found/i.test(msg);
          if (!isNotFound) throw e;
        }
      }
      throw Error('Archive unavailable for '+y);
    },

    async approvePendingRecord(recordId,txnPayload) {
      return rpc.approveAllPendingRecords([typeof txnPayload==='string'?JSON.parse(txnPayload):txnPayload],[recordId]);
    },
    async approveAllPendingRecords(recordsJson,entryIdsToDeleteJson) {
      return enqueue(async()=>{
        const records=typeof recordsJson==='string'?JSON.parse(recordsJson):recordsJson;
        const ids=typeof entryIdsToDeleteJson==='string'?JSON.parse(entryIdsToDeleteJson):entryIdsToDeleteJson;
        if (!ids?.length || ids.length!==records?.length || new Set(ids).size!==ids.length) throw Error('Validation error: Specify unique review IDs');
        const staged=await readSheetRaw('PendingReview'), idx=staged.headers.indexOf('EntryID');
        const positions=ids.map(id=>staged.rows.findIndex(r=>String(r[idx])===String(id)));
        if (positions.some(i=>i<0)) throw Error('STALE_WRITE: Review already consumed. Refresh before approving.');
        positions.forEach((i,k)=>{
          const row=rowToObj(staged.headers,staged.rows[i]);
          if (records[k]._reviewVersion && row.UpdatedAt!==records[k]._reviewVersion) throw Error('STALE_WRITE: Review changed.');
          delete records[k]._reviewVersion;
        });
        const result=await rpc._insertBatchRecords('Transactions',records,{idempotent:true});
        await deleteRowsRaw('PendingReview',positions);
        return result;
      });
    },

    async clearAllPendingRecords(confirmed) {
      return enqueue(async () => {
        const entries=JSON.parse(confirmed||'[]');
        if(!Array.isArray(entries)||!entries.length) throw Error('STALE_WRITE: Reconfirm the listed review entries.');
        const cur=await readSheetRaw('PendingReview');
        const index=new Map(cur.rows.map(row=>[String(row[0]),row]));
        if(index.size!==cur.rows.length) throw Error('Duplicate review IDs');
        const selected=new Set();
        const history=await readSheetRaw('History'),receipts=[];
        for(const {id,version} of entries) {
          const row=index.get(String(id));
          if(!id||selected.has(String(id))||!row||String(row[cur.headers.indexOf('UpdatedAt')]||'')!==String(version||''))
            throw Error('STALE_WRITE: Reload the Review tab.');
          selected.add(String(id));
          const rec=rowToObj(cur.headers,row);
          receipts.push(objToRow(history.headers,{HistoryID:'HIST-REVIEW-'+makeOAuthNonce(),DeletedAt:new Date().toISOString(),
            SourceSheet:'PendingReview',RecordID:String(id),Summary:'Review '+id,RawJSON:JSON.stringify(rec)}));
        }
        await appendRowsRaw('History',receipts);
        await deleteRowsRaw('PendingReview',cur.rows.map((r,i)=>selected.has(String(r[0]))?i:-1).filter(i=>i>=0));
        return JSON.stringify({ok:true,deleted:selected.size});
      });
    },

    async patchConfiguration(partialPayload) {
      return enqueue(async () => {
        const patch = typeof partialPayload === 'string' ? JSON.parse(partialPayload) : (partialPayload || {});
        const keys = Object.keys(patch);
        if (keys.length > 50) {
          throw new Error('Validation error (Config): Cannot update more than 50 configuration keys in a single request.');
        }
        for (const k of keys) {
          if (INTERNAL_CONFIG_KEYS[k] || k.trim()!==k || /^Pending\w+Op$/i.test(k) || PROTOTYPE_KEYS.has(k)) {
            throw new Error("CONFIG_PROTECTED_KEY: '" + k + "' is a system-managed internal key and cannot be modified via patchConfiguration().");
          }
        }
        const { map, prevRowCount } = await getConfigMap();
        if (Object.prototype.hasOwnProperty.call(patch, 'CurrencyLocale')) {
          const nextCcyLoc = String(patch.CurrencyLocale || '').trim();
          if (!nextCcyLoc) {
            if (await hasFinancialDataInSheet(map)) {
              throw new Error('CURRENCY_LOCKED: Base Currency cannot be cleared once financial data or funded accounts exist.');
            }
          } else if (!isValidCurrencyLocale(nextCcyLoc)) {
            throw new Error("Validation error (Config): Unsupported CurrencyLocale '" + nextCcyLoc + "'.");
          }
          const curCcyLoc = String(map.CurrencyLocale || 'INR|en-IN').trim();
          const nextCode = nextCcyLoc.split('|')[0];
          const curCode = curCcyLoc.split('|')[0];
          if (nextCode && nextCode !== curCode && (await hasFinancialDataInSheet(map))) {
            throw new Error('CURRENCY_LOCKED: Base Currency cannot be changed once financial data exists (including archived years). Use Base Currency Override instead.');
          }
        }
        keys.forEach((k) => {
          const v = patch[k];
          map[k] = (typeof v === 'object' && v !== null) ? JSON.stringify(v) : v;
        });
        await writeConfigMap(map, prevRowCount);
        return JSON.stringify({ ok: true, status: 'ok' });
      });
    },

    async updateConfiguration(configPayload) {
      return rpc.patchConfiguration(configPayload);
    },

    async recordPrivacyCoverAttempt(isSuccess) {
      return enqueue(async () => {
        const { map, prevRowCount } = await getConfigMap();
        let failCount = Number(map.PrivacyCoverFailCount || 0);
        let lockUntil = Number(map.PrivacyCoverLockUntil || 0);
        if (isSuccess) {
          failCount = 0;
          lockUntil = 0;
        } else {
          failCount += 1;
          if (failCount >= 5) {
            const penalty = Math.min(300, 30 * Math.pow(2, failCount - 5));
            lockUntil = Date.now() + penalty * 1000;
          }
        }
        map.PrivacyCoverFailCount = String(failCount);
        map.PrivacyCoverLockUntil = String(lockUntil);
        await writeConfigMap(map, prevRowCount);
        return JSON.stringify({ failCount, lockUntil });
      });
    },

    async _executeCurrencyOverrideUnlocked(nextLocale) {
      const targetCode = String(nextLocale).split('|')[0].trim().toUpperCase();
      const { map: cfgMap, prevRowCount: cfgPrev } = await getConfigMap();
      const prevCcy = (String(cfgMap.CurrencyLocale || 'INR|en-IN').split('|')[0] || 'INR').trim().toUpperCase();

      cfgMap.PendingCurrencyOverrideOp = JSON.stringify({
        status: 'IN_PROGRESS',
        nextLocale,
        prevCcy,
        startedAt: new Date().toISOString()
      });
      await writeConfigMap(cfgMap, cfgPrev);

      let updatedInvestments = 0;
      if (prevCcy !== targetCode) {
        const inv = await readSheetRaw('Investments');
        if (inv.rows.length > 0) {
          const prevInvCount = inv.rows.length + 1;
          const nowIso = makeVersionToken();
          const nextRows = [inv.headers];
          const formulaCols = new Set();

          for (let r = 0; r < inv.rows.length; r++) {
            const rowObj = rowToObj(inv.headers, inv.rows[r]);
            const assetCcy = String(rowObj.Currency || prevCcy || targetCode).trim().toUpperCase();
            const needsFx = Boolean(assetCcy && targetCode && assetCcy !== targetCode);
            let prepared;
            if (needsFx) {
              const tmpObj = Object.assign({}, rowObj, { PurchaseFxRate: 1 });
              prepared = prepareInvestmentRow(tmpObj, targetCode);
              prepared.row.PurchaseFxRate = '';
              prepared.row['Invested Value'] = '#FX_NA';
              prepared.row['Current Invested Value'] = '#FX_NA';
            } else {
              prepared = prepareInvestmentRow(rowObj, targetCode);
            }
            prepared.row.UpdatedAt = nowIso;
            inv.headers.forEach((h, idx) => { if (prepared.serverFormulaCols[h]) formulaCols.add(idx); });
            nextRows.push(objToRow(inv.headers, prepared.row));
            updatedInvestments += 1;
          }

          await writeSheetSafe('Investments', nextRows, {
            prevRowCount: prevInvCount,
            allowFormulas: formulaCols.size > 0,
            formulaColIndices: formulaCols
          });
        }
      }

      const finalCfg = await getConfigMap();
      finalCfg.map.CurrencyLocale = nextLocale;
      delete finalCfg.map.PendingCurrencyOverrideOp;
      await writeConfigMap(finalCfg.map, finalCfg.prevRowCount);

      const histSheet = await readSheetRaw('History');
      await appendRowsRaw('History', [objToRow(histSheet.headers, {
        HistoryID: 'HIST-CCY-' + Date.now(),
        DeletedAt: new Date().toISOString(),
        SourceSheet: 'Config',
        RecordID: 'CurrencyLocale',
        Summary: 'Base Currency Override: ' + prevCcy + ' -> ' + targetCode + ' (' + updatedInvestments + ' investment(s) refreshed)',
        RawJSON: JSON.stringify({ prevCurrency: prevCcy, nextLocale, updatedInvestments })
      })]);
      return { status: 'ok', updatedInvestments, targetCode };
    },

    async overrideBaseCurrency(newCurrencyLocale, confirmCode) {
      return enqueue(async () => {
        const nextLocale = String(newCurrencyLocale || '').trim();
        if (!isValidCurrencyLocale(nextLocale)) {
          throw new Error("Validation error (Config): Unsupported CurrencyLocale '" + nextLocale + "'.");
        }
        const targetCode = nextLocale.split('|')[0].trim().toUpperCase();
        if (String(confirmCode || '').trim().toUpperCase() !== targetCode) {
          throw new Error("Validation error (Config): Confirmation code must match '" + targetCode + "'.");
        }
        const res = await rpc._executeCurrencyOverrideUnlocked(nextLocale);
        return JSON.stringify(res);
      });
    },

    async appendHistoryEntry(entryJson) {
      return rpc.insertRecord('History', entryJson);
    },

    async restoreHistoryRecord(histId) {
      return enqueue(async () => {
        const hist = await readSheetRaw('History');
        const idIdx = hist.headers.indexOf('HistoryID');
        const rowIdx = hist.rows.findIndex((r) => String(r[idIdx]) === String(histId));
        if (rowIdx < 0) throw new Error('History record not found.');
        const entry = rowToObj(hist.headers, hist.rows[rowIdx]);
        const targetSheet = entry.SourceSheet;
        if(!Object.hasOwn(DEFAULT_HEADERS,targetSheet)||['Config','History'].includes(targetSheet)||/^HIST-(REV|REN|CCY)-/i.test(histId)) throw Error('Validation error: Protected history entry');
        const rawObj = JSON.parse(entry.RawJSON || '{}');
        validateSheetRow(targetSheet, rawObj, false);
        const target = await readSheetRaw(targetSheet);
        const targetIdCol = ID_COL_BY_SHEET[targetSheet];
        const targetIdIdx = targetIdCol ? target.headers.indexOf(targetIdCol) : -1;
        const alreadyExists = targetIdIdx >= 0 && rawObj[targetIdCol] && target.rows.some((r) => String(r[targetIdIdx]) === String(rawObj[targetIdCol]));
        if (alreadyExists) assertReplay(targetSheet,rowToObj(target.headers,target.rows.find(r=>String(r[targetIdIdx])===String(rawObj[targetIdCol]))),rawObj);
        if(targetSheet==='Transactions') {
          const cfg=(await getConfigMap()).map, acc=await readSheetRaw('Accounts');
          assertDateNotBeforeArchiveCutoff(cfg,rawObj.Date);
          assertAmountPrecision(rawObj.Amount,await getBaseCurrencyCode(cfg),targetSheet);
          assertTransactionAccountsExist(acc.rows,acc.headers,rawObj);
        }
        if (!alreadyExists) {
          let finalObj = rawObj;
          let formulaColIndices = null;
          if (targetSheet === 'Investments') {
            const baseCcy = await getBaseCurrencyCode();
            const prep = prepareInvestmentRow(rawObj, baseCcy);
            finalObj = prep.row;
            formulaColIndices = new Set();
            target.headers.forEach((h, idx) => { if (prep.serverFormulaCols[h]) formulaColIndices.add(idx); });
          }
          if (target.headers.includes('UpdatedAt')) finalObj.UpdatedAt = makeVersionToken();
          await appendRowsRaw(targetSheet, [objToRow(target.headers, finalObj)], {
            allowFormulas: Boolean(formulaColIndices && formulaColIndices.size > 0),
            formulaColIndices
          });
        }
        await deleteRowsRaw('History', [rowIdx]);
        return JSON.stringify({ ok: true, status: 'ok', sheet: targetSheet });
      });
    },

    async deleteHistoryRecords(idsJson) {
      return rpc.deleteBatchRecords('History', 'HistoryID', idsJson);
    },

    async clearAllHistoryRecords(idsJson) {
      if(!idsJson) throw Error('STALE_WRITE: Reconfirm the listed history IDs.');
      return rpc.deleteHistoryRecords(idsJson);
    }
  };

  // =========================================================================
  // IndexedDB-Backed Persistent FIFO Offline Outbox + Dead-Letter Isolation
  // =========================================================================
  const IDB_NAME = 'OpenMoneybookOfflineDB';
  const IDB_STORE = 'kv';
  const READ_ONLY_RPCS = new Set(['getApplicationState', 'getArchivedTransactionsForYear', 'resumePendingOperations']);
  let _flushingOutbox = false;
  let _outboxMem = [];
  let _deadLetterMem = [];
  let writingBook = '', replayBook = '';
  const belongs = item => Boolean(state.spreadsheetId && item.spreadsheetId === state.spreadsheetId &&
    item.accountEmail && state.email && item.accountEmail.toLowerCase()===state.email.toLowerCase());
  const activeQueue = () => loadOutbox().filter(belongs);
  const activeFailures = () => loadDeadLetter().filter(x=>belongs(x)&&!internalOnly(x.method));

  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
    try { navigator.storage.persist().catch(() => {}); } catch (e) {}
  }

  function openOfflineDb() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    return new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (e) { resolve(null); }
    });
  }

  function readLsArray(key) {
    try {
      if (typeof localStorage === 'undefined') return [];
      const raw = localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) return parsed;
    } catch (e) { /* Preserve unreadable legacy data for recovery. */ }
    throw new Error('STORAGE_UNREADABLE: Could not load offline operations.');
  }

  // Commit pending and failed operations together. Never publish a tentative write.
  const snapshotKey = 'omb_queue_v3';
  function loadOutbox() { return _outboxMem.slice(); }
  function loadDeadLetter() { return _deadLetterMem.slice(); }
  function publish(snapshot) {
    _outboxMem = snapshot.pending;
    _deadLetterMem = snapshot.failed;
    notifyQueueChanged();
  }
  function localSnapshot() {
    const raw = typeof localStorage !== 'undefined' && localStorage.getItem(snapshotKey);
    if (raw) return JSON.parse(raw);
    return {pending: readLsArray(STORAGE_KEYS.OUTBOX_FALLBACK).concat(readLsArray('omb_offline_outbox_v1')),
      failed: readLsArray(STORAGE_KEYS.DEAD_LETTER_FALLBACK)};
  }
  function migrate(local, pending = [], failed = []) {
    const seen = new Set();
    function unique(item) {
      if (!item.qid) return true;
      const identity = JSON.stringify([item.spreadsheetId || '', item.accountEmail || '', item.qid]);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    }
    // Records seen only in an old mirror may already have committed. Hold for review.
    const held = failed.concat(local.failed).filter(unique);
    const live = local.pending.filter(unique);
    held.push(...pending.filter(unique).map(item => ({...item, lastError:'Unconfirmed legacy copy'})));
    return {pending:live, failed:held};
  }
  function commitQueue(change) {
    if (typeof indexedDB === 'undefined') {
      const snapshot = change(migrate(localSnapshot()));
      try { localStorage.setItem(snapshotKey, JSON.stringify(snapshot)); }
      catch (e) { throw new Error('STORAGE_QUOTA_EXCEEDED: Offline changes could not be saved.'); }
      try {
        for (const key of [STORAGE_KEYS.OUTBOX_FALLBACK,STORAGE_KEYS.DEAD_LETTER_FALLBACK,'omb_offline_outbox_v1']) localStorage.removeItem(key);
      } catch (e) {}
      publish(snapshot);
      return;
    }
    return queueDb.then(db => new Promise((resolve,reject) => {
      if (!db) return reject(new Error('STORAGE_UNAVAILABLE: Offline database unavailable'));
      const tx = db.transaction(IDB_STORE,'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const current = store.get(snapshotKey);
      let snapshot;
      function apply(previous) {
        try {
          snapshot = change(previous);
          store.put(snapshot,snapshotKey);
          store.delete('outbox');
          store.delete('deadletter');
        } catch (err) { tx.abort(); reject(err); }
      }
      current.onsuccess = () => {
        if (current.result) {
          // The profile may previously have run without IndexedDB. Never erase a
          // fallback entry absent from the canonical queue. It may already have
          // reached Sheets, so require inspection before replay.
          try {
            const local=localSnapshot();
            if (!local.pending.length && !local.failed.length) return apply(current.result);
            const existing=current.result;
            const mixed=migrate(existing,local.pending.concat(local.failed));
            return apply({...existing,...mixed});
          } catch(e) { tx.abort(); reject(e); return; }
        }
        const out = store.get('outbox'), dead = store.get('deadletter');
        dead.onsuccess = () => {
          try { apply(migrate(localSnapshot(),out.result,dead.result)); }
          catch (error) { tx.abort(); reject(error); }
        };
      };
      tx.onabort = () => reject(tx.error || new Error('STORAGE_WRITE_FAILED'));
      tx.oncomplete = () => {
        publish(snapshot);
        try {
          for (const key of [snapshotKey, STORAGE_KEYS.OUTBOX_FALLBACK, STORAGE_KEYS.DEAD_LETTER_FALLBACK,'omb_offline_outbox_v1'])
            localStorage.removeItem(key);
        } catch (e) {}
        resolve();
      };
    }));
  }
  function persistQueuesOrThrow(pending, failed) {
    return commitQueue(() => ({pending,failed}));
  }
  const queueDb = openOfflineDb();
  let hydration;
  let queueUnavailable = false;
  if (typeof indexedDB !== 'undefined') {
    hydration = commitQueue(snapshot => snapshot);
    hydration.catch(() => { queueUnavailable = true; notifyQueueChanged(); });
  } else {
    try { publish(migrate(localSnapshot())); } catch (e) { queueUnavailable = true; }
  }

  function extractAffectedIds(methodName, args) {
    const ids = [];
    const pushId = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      ['TransactionID', 'SplitID', 'AccountID', 'LiabilityID', 'InvestmentID', 'GoalID', 'EntryID', 'HistoryID'].forEach((k) => {
        if (obj[k]) ids.push(String(obj[k]));
      });
    };
    try {
      if (methodName === 'insertRecord' && args[1]) pushId(typeof args[1] === 'string' ? JSON.parse(args[1]) : args[1]);
      else if (methodName === 'insertBatchRecords' && args[1]) {
        const arr = typeof args[1] === 'string' ? JSON.parse(args[1]) : args[1];
        if (Array.isArray(arr)) arr.forEach(pushId);
      } else if (methodName === 'updateRecord' && args[2]) ids.push(String(args[2]));
      else if ((methodName === 'deleteRecord' || methodName === 'deleteToHistory' || methodName === 'unlinkAndDeleteToHistory') && args[2]) ids.push(String(args[2]));
      else if (methodName === 'createSplitWithOptionalTransaction') {
        if (args[0]) pushId(typeof args[0] === 'string' ? JSON.parse(args[0]) : args[0]);
        if (args[1]) pushId(typeof args[1] === 'string' ? JSON.parse(args[1]) : args[1]);
      } else if (methodName === 'recordSplitSettlement') {
        if (args[0]) ids.push(String(args[0]));
        if (args[2]) pushId(typeof args[2] === 'string' ? JSON.parse(args[2]) : args[2]);
      } else if (methodName === 'recordBulkSplitSettlement') {
        const allocs = typeof args[0] === 'string' ? JSON.parse(args[0]) : args[0];
        if (Array.isArray(allocs)) allocs.forEach((a) => { if (a && a.splitId) ids.push(String(a.splitId)); });
        if (args[1]) pushId(typeof args[1] === 'string' ? JSON.parse(args[1]) : args[1]);
      } else if (methodName === 'revertSplitSettlement') {
        if (args[0]) ids.push(String(args[0]));
        const sids = typeof args[1] === 'string' ? JSON.parse(args[1]) : args[1];
        if (Array.isArray(sids)) sids.forEach((s) => ids.push(String(s)));
      } else if (methodName === 'renameAccountAndReferences' && args[0]) ids.push(String(args[0]));
    } catch (e) {}
    return ids;
  }

  const unsafeReplay = new Set(['clearAllPendingRecords','clearAllHistoryRecords','archiveTransactionsBeforeYear',
    'overrideBaseCurrency','restoreHistoryRecord','revertSplitSettlement','deleteHistoryRecords','resumePendingOperations']);
  const internalOnly = method => method==='recordPrivacyCoverAttempt';
  function describeOperation(method,args) {
    const labels={Transactions:'Transactions',Accounts:'Accounts',Investments:'Assets',Liabilities:'Loans',
      Splits:'Splits',PendingReview:'Pending Review',Goals:'Goals',Config:'Settings',History:'History'};
    return labels[args[0]] || (/settle|split/i.test(method)?'Splits and Transactions':/approv/i.test(method)?'Pending Review and Transactions':
      /renameAccount/.test(method)?'Accounts':/History/.test(method)?'History':/archive/i.test(method)?'Archive':'Settings');
  }
  function queueOfflineOp(methodName, args) {
    if (internalOnly(methodName)) return JSON.stringify({status:'local',maintenance:true});
    if (unsafeReplay.has(methodName)) throw Error('Connection required for this operation. Refresh the Sheet and confirm again.');
    if (!state.email || !state.spreadsheetId) throw Error('STORAGE_UNBOUND: Reconnect to the original Google account before saving changes.');
    if (queueUnavailable) throw Error('STORAGE_UNAVAILABLE: Changes have not been saved.');
    const tok = makeVersionToken();
    const item = {
      qid: 'Q-' + tok,
      queuedAt: new Date().toISOString(),
      section:describeOperation(methodName,args),
      before:typeof global.ombBeforeChange==='function'?global.ombBeforeChange(methodName,args):null,
      spreadsheetId: state.spreadsheetId || '',
      accountEmail: state.email || '',
      method: methodName,
      args: copy(args),
      recordIds: extractAffectedIds(methodName, args),
      retries: 0
    };
    const saved = commitQueue(({pending,failed}) => ({pending:pending.concat(item),failed}));
    const receipt = () => JSON.stringify({ status: 'queued', queued: true, offlineQueued: true, qid: item.qid, updatedAt: tok });
    return saved ? saved.then(receipt) : receipt();
  }

  function getQueuedRecordIdsSet() {
    const s = new Set();
    activeQueue().forEach((item) => {
      if (Array.isArray(item.recordIds)) item.recordIds.forEach((id) => s.add(String(id)));
    });
    return s;
  }

  function notifyQueueChanged() {
    try {
      if (typeof global.refreshOfflineQueueUi === 'function') global.refreshOfflineQueueUi();
    } catch (e) {}
  }

  function isLikelyNetworkError(err) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    const msg = String(err && err.message ? err.message : err || '').toLowerCase();
    return msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('network request failed') || msg.includes('load failed') || msg.includes('offline');
  }

  function isPermanentClientError(err) {
    if (!err) return false;
    if (err.code === 'AUTH_EXPIRED' || err.httpStatus === 401 || err.httpStatus === 429 || (err.httpStatus && err.httpStatus >= 500)) return false;
    if (isLikelyNetworkError(err)) return false;
    const msg = String(err.message || err);
    return /^(Validation error|UNKNOWN_ACCOUNT|DUPLICATE_ID|STALE_WRITE|CONFIG_PROTECTED_KEY|CURRENCY_LOCKED|ARCHIVE_CUTOFF_BLOCKED|Record not found|Column not found)/i.test(msg);
  }

  async function flushOfflineQueue(receipt) {
    const book = state.spreadsheetId;
    if (activeFailures().length) return {flushed:0,remaining:activeQueue().length,failed:activeFailures().length,error:'Review failed changes first.'};
    if (typeof navigator !== 'undefined' && navigator.locks?.request && book) {
      return navigator.locks.request('omb-sync-' + book, async () => {
        if (typeof indexedDB !== 'undefined') await commitQueue(snapshot => snapshot);
        else publish(migrate(localSnapshot()));
        return drainOfflineQueue(book,receipt);
      });
    }
    return drainOfflineQueue(book,receipt);
  }

  async function drainOfflineQueue(book,receipt) {
    if (hydration) await hydration;
    if (book !== state.spreadsheetId) throw new Error('Workbook changed during sync');
    if (activeFailures().length) return {flushed:0,remaining:activeQueue().length,failed:activeFailures().length,error:'Review failed changes first.'};
    if (_flushingOutbox) return { flushed: 0, remaining: activeQueue().length, failed: activeFailures().length };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { error:'Offline. Changes remain on this device.', flushed: 0, remaining: activeQueue().length, failed: activeFailures().length };
    if (activeQueue().length === 0) return { flushed: 0, remaining: 0, failed: activeFailures().length };
    if (!state.spreadsheetId) return { flushed: 0, remaining: activeQueue().length, failed: activeFailures().length };

    replayBook = book;
    _flushingOutbox = true;
    let flushed = 0;
    try {
      while (state.spreadsheetId === book) {
        const current = loadOutbox();
        // F07: Only flush operations bound to the active spreadsheetId (prevent cross-workbook replay!)
        const activeIdx = current.findIndex(belongs);
        if (activeIdx < 0) break;
        const head = current[activeIdx];
        if (internalOnly(head.method)) {
          await commitQueue(({pending,failed})=>({pending:pending.filter(x=>x.qid!==head.qid || !belongs(x)),failed}));
          continue;
        }
        if (unsafeReplay.has(head.method) || head.method.startsWith('_') || !Object.prototype.hasOwnProperty.call(rpc,head.method) || !head.qid) {
          return {flushed, remaining:activeQueue().length, error:'Unknown queued operation. Export a backup for review.'};
        }
        const remove = pending => pending.filter(x => x.qid !== head.qid || x.spreadsheetId !== book ||
          x.accountEmail !== head.accountEmail);
        try {
          const callArgs = (head.args || []).slice();
          if (head.method === 'insertRecord' || head.method === 'insertBatchRecords' || head.method === 'createSplitWithOptionalTransaction') {
            callArgs.push({ idempotent: true });
          }
          if (!belongs(head)) throw Error('Account changed');
          const result=await rpc[head.method].apply(null, callArgs);
          const payload=typeof result==='string'?JSON.parse(result):result;
          if (payload?.ok===false || payload?.status==='conflict') throw Error('STALE_WRITE: '+(payload.error||'Conflict'));
          if(receipt && receipt.qid===head.qid) receipt.result=result;
          // F06: Re-read LIVE outbox and remove only the completed qid so mid-flush queued entries survive!
          await commitQueue(({pending,failed}) => ({pending:remove(pending),failed}));
          flushed += 1;
        } catch (err) {
          if(receipt && receipt.qid===head.qid) receipt.error=err;
          if (isPermanentClientError(err)) {
            // Isolate poison pill into dead-letter queue without dropping mid-flush additions
            const bad = Object.assign({}, head, {
              failedAt: new Date().toISOString(),
              lastError: err && err.message ? err.message : String(err)
            });
            await commitQueue(({pending,failed}) => ({pending:remove(pending),failed:failed.concat(bad)}));
            return {flushed,remaining:activeQueue().length,failed:activeFailures().length,error:bad.lastError};
          }
          await commitQueue(({pending,failed})=>({pending:pending.map(x=>x.qid===head.qid && belongs(x)?
            {...x,retries:(x.retries||0)+1,lastAttempt:new Date().toISOString(),lastError:String(err.message||err)}:x),failed}));
          // Transient / network / 401 auth error: pause flushing without dropping items
          return { flushed, remaining: activeQueue().length, failed: activeFailures().length, error: err && err.message ? err.message : String(err), authExpired: Boolean(err && err.code === 'AUTH_EXPIRED') };
        }
      }
    } finally {
      replayBook = '';
      _flushingOutbox = false;
      notifyQueueChanged();
    }
    return { flushed, remaining: activeQueue().length, failed: activeFailures().length };
  }

  if (typeof global.addEventListener === 'function') {
    global.addEventListener('online', () => {
      notifyQueueChanged();
      if (!global.checkPendingSync && loadOutbox().length > 0 && state.accessToken && state.spreadsheetId) {
        flushOfflineQueue().then((res) => {
          if (res && res.flushed > 0) {
            if (typeof global.showToast === 'function') global.showToast('Synced ' + res.flushed + ' offline queued change(s) to Google Sheets!');
            if (typeof global.backgroundSync === 'function') global.backgroundSync(false);
          }
        });
      }
    });
    global.addEventListener('offline', () => notifyQueueChanged());
  }

  function createRunner(successCb, failureCb) {
    const runner = {
      __isPwaBridge: true,
      withSuccessHandler(fn) { return createRunner(fn, failureCb); },
      withFailureHandler(fn) { return createRunner(successCb, fn); }
    };
    Object.keys(rpc).filter(name=>!name.startsWith('_')).forEach((name) => {
      runner[name] = async function (...args) {
        const originBook = state.spreadsheetId;
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        const noValidTok = !state.accessToken || (state.tokenExpiresAt && Date.now() >= state.tokenExpiresAt - 60000);
        const owner=state.email;
        try {
          let result;
          if (internalOnly(name)) {
            result=(isOffline||noValidTok)?JSON.stringify({status:'local'}):await rpc[name](...args);
          } else if (READ_ONLY_RPCS.has(name) || unsafeReplay.has(name)) {
            if(unsafeReplay.has(name) && hydration) await hydration;
            if(unsafeReplay.has(name) && (originBook!==state.spreadsheetId || owner!==state.email || !owner)) throw Error('Verify the account before continuing.');
            if(unsafeReplay.has(name) && (isOffline || noValidTok || activeQueue().length || activeFailures().length)) throw Error('Reconnect and resolve pending changes first. No action taken.');
            result=await rpc[name](...args);
          } else {
            if(hydration) await hydration;
            if(originBook!==state.spreadsheetId || owner!==state.email) throw Error('Workbook or account changed before save');
            if(!state.email) throw Error('Reconnect Google to verify the workbook owner.');
            const queued=await queueOfflineOp(name,args);
            result=queued;
            if(!isOffline && !noValidTok && !activeFailures().length) {
              const ticket=JSON.parse(queued);
              const report=await flushOfflineQueue(ticket);
              if(ticket.error && isPermanentClientError(ticket.error)) throw ticket.error;
              if(ticket.result!==undefined) result=ticket.result;
              else if(!activeQueue().some(x=>x.qid===ticket.qid)) {
                if(activeFailures().some(x=>x.qid===ticket.qid)) throw Error(report.error||'Conflict. Review pending changes.');
                result=JSON.stringify({ok:true,verifiedByAnotherTab:true});
              }
            }
          }
          if(originBook!==state.spreadsheetId || owner!==state.email) throw Error('Workbook or account changed during sync.');
          if(typeof successCb==='function') setTimeout(()=>successCb(result),0);
        } catch(err) {
          if(typeof failureCb==='function') setTimeout(()=>failureCb(err),0);
          else if(!internalOnly(name)) global.showToast?.(String(err.message||err),false);
        }
      };
    });
    return runner;
  }

  function installBridge() {
    global.google = global.google || {};
    global.google.script = global.google.script || {};
    global.google.script.run = createRunner(null, null);
  }

  function uninstallBridge() {
    if (global.google && global.google.script && global.google.script.run && global.google.script.run.__isPwaBridge) {
      delete global.google.script.run;
    }
  }

  function purgeReviewed(full=false){
    if(typeof localStorage==='undefined')return;
    for(const key of Object.keys(localStorage)){
      if(key.startsWith('omb_reviewed_')||(full&&key.startsWith('omb_owner_')))localStorage.removeItem(key);
    }
  }
  function clearAllPwaStorage() {
    if (loadOutbox().length || loadDeadLetter().length || queueUnavailable) throw Error('Pending data exists. Review and back it up before resetting.');
    purgeReviewed(true);forgetRenewal();
    state.accessToken = '';
    state.tokenExpiresAt = 0;
    state.email = '';
    state.spreadsheetId = '';
    state.linkMode = '';
    clearPersistedToken();
    clearOAuthNonce();
    state.spreadsheetTitle = '';
    _outboxMem = [];
    _deadLetterMem = [];
    if (typeof localStorage !== 'undefined') {
      Object.values(STORAGE_KEYS).forEach((k) => { try { localStorage.removeItem(k); } catch (e) {} });
      for(const key of ['omb_pwa_last_sheet_id','omb_pwa_last_sheet_title','omb_pwa_last_mode'])localStorage.removeItem(key);
      try { localStorage.removeItem('omb_offline_outbox_v1'); } catch (e) {}
      try { localStorage.removeItem('omb_pwa_legacy_scope'); } catch (e) {}
    }
    rememberConnection();
    const cleared = persistQueuesOrThrow([], []);
    uninstallBridge();
    notifyQueueChanged();
    return cleared;
  }

  let connecting=false;
  async function exclusiveConnect(task) {
    if(connecting) throw Error('Connection already in progress.');
    connecting=true;
    try {return await task();} finally {connecting=false;}
  }
  function lastBook() {
    if(isSharedDeviceModeActive())return null;
    const id=localStorage.getItem('omb_pwa_last_sheet_id');
    if(!id)return null;
    return {id,title:localStorage.getItem('omb_pwa_last_sheet_title')||'Previous Sheet',
      mode:localStorage.getItem('omb_pwa_last_mode')||'existing'};
  }
  async function discoverBooks(){
    if(state.spreadsheetId)throw Error('Reconnect the linked workbook first.');
    await requestAccessToken(true);
    const email=await fetchUserEmail();
    const books=new Map(),previous=lastBook();
    if(previous && localStorage.getItem('omb_owner_'+previous.id)===email)books.set(previous.id,previous);
    let page='';
    do{
      const q="trashed=false and mimeType='application/vnd.google-apps.spreadsheet' and (appProperties has { key='openmoneybook' and value='ledger' } or name='OpenMoneybook Ledger')";
      let listing;
      try{listing=await apiFetch('https://www.googleapis.com/drive/v3/files?q='+encodeURIComponent(q)+
        '&fields=nextPageToken,incompleteSearch,files(id,name,appProperties)&pageSize=100'+(page?'&pageToken='+encodeURIComponent(page):''),{method:'GET'});
      }catch(err){
        if(err.httpStatus===403 && state.email===email && !state.spreadsheetId)
          return {email,books:[...books.values()],limited:true};
        throw err;
      }
      if(state.email!==email||state.spreadsheetId||listing.incompleteSearch||!Array.isArray(listing.files))
        throw Error('Unable to verify existing workbooks. Retry or use Option 2.');
      for(const f of listing.files){
        const owner=localStorage.getItem('omb_owner_'+f.id);
        if(f.id&&(!owner||owner===email)&&!books.has(f.id))books.set(f.id,{id:f.id,title:f.name,mode:f.appProperties?.openmoneybook==='ledger'?'fresh':'existing'});
      }
      page=listing.nextPageToken;
    }while(page);
    return {email,books:[...books.values()]};
  }

  // Positional formulas and archive writes require canonical columns. Move whole
  // columns on a private copy only, then verify the copy before offering a link.
  function layoutPlan(meta,ranges){
    const requests=[],changes=[];
    const normalize=x=>String(x??'').trim().toLowerCase().replace(/[ _-]+/g,'');
    for(const [i,name] of Object.keys(DEFAULT_HEADERS).entries()){
      const expected=DEFAULT_HEADERS[name], row=ranges[i]?.values?.[0]||[];
      const keys=row.map(normalize);
      const sheetId=meta.sheets.find(x=>x.properties.title===name).properties.sheetId;
      const error=detail=>Error('Check headers in '+name+' — '+detail+'. Original unchanged.');
      if(!keys.length)throw error('row 1 is empty');
      const bad=keys.findIndex((k,j)=>!k||keys.indexOf(k)!==j||PROTOTYPE_KEYS.has(k));
      if(bad>=0)throw error('blank, unsafe or duplicate column '+(bad+1));
      const columns=row.slice();
      for(const [j,label] of expected.entries()){
        const index=columns.findIndex(x=>normalize(x)===normalize(label));
        if(index<0){
          if(!['ContractualEMI','UpdatedAt'].includes(label))throw error('missing '+label+' at column '+(j+1));
          requests.push({insertDimension:{range:{sheetId,dimension:'COLUMNS',startIndex:j,endIndex:j+1},inheritFromBefore:true}});
          columns.splice(j,0,label);
        }else if(index!==j){
          requests.push({moveDimension:{source:{sheetId,dimension:'COLUMNS',startIndex:index,endIndex:index+1},destinationIndex:j}});
          columns.splice(j,0,columns.splice(index,1)[0]);
        }
      }
      if(name==='Config'&&columns.length>expected.length)throw error('extra settings columns require review');
      if(expected.some((h,j)=>row[j]!==h)){
        const first=expected.findIndex((h,j)=>row[j]!==h);
        changes.push(name+' column '+(first+1)+' expects '+expected[first]);
        requests.push({updateCells:{start:{sheetId,rowIndex:0,columnIndex:0},rows:[{values:expected.map(stringValue=>({userEnteredValue:{stringValue}}))}],fields:'userEnteredValue'}});
      }
    }
    return {requests,message:changes.join(', ')};
  }
  async function inspectLayout(id,meta){
    const query=Object.keys(DEFAULT_HEADERS).map(n=>'ranges='+encodeURIComponent(n+'!1:1')).join('&');
    const res=await apiFetch('https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(id)+'/values:batchGet?'+query,{method:'GET'});
    return layoutPlan(meta,res.valueRanges||[]);
  }
  async function prepareCopy({id,email}){
    if(state.spreadsheetId||!email||state.email!==email||await fetchUserEmail()!==email)throw Error('Account changed. Link again.');
    if(loadOutbox().length||loadDeadLetter().length||queueUnavailable)throw Error('Resolve pending changes before making a migration copy.');
    const result=await apiFetch('https://www.googleapis.com/drive/v3/files/'+encodeURIComponent(id)+'/copy?fields=id',{
      method:'POST',body:JSON.stringify({name:'OpenMoneybook migration '+new Date().toISOString()})});
    if(!result.id||result.id===id)throw Error('Cannot verify copy. Check Drive.');
    const url='https://sheets.googleapis.com/v4/spreadsheets/'+encodeURIComponent(result.id);
    const meta=await apiFetch(url+'?fields=spreadsheetId,sheets(properties(sheetId,title))',{method:'GET'});
    if(meta.spreadsheetId!==result.id||meta.sheets.some(t=>t.properties.title.startsWith(SAFETY)))throw Error('Copy requires recovery.');
    await ensureAllSheets(meta);
    const plan=await inspectLayout(result.id,meta);
    if(plan.requests.length)await apiFetch(url+':batchUpdate',{method:'POST',body:JSON.stringify({requests:plan.requests})});
    if((await inspectLayout(result.id,meta)).requests.length)throw Error('Could not verify migrated headers.');
    return result.id;
  }

  global.OpenMoneybookPWA = {
    async pickSheet(){
      const key=getConfig().PICKER_API_KEY,project=getClientId().split('-')[0];
      if(!key||!/^\d+$/.test(project)||isIsolatedNativeOrigin()||state.spreadsheetId)throw Error('Use the existing Sheet URL.');
      await requestAccessToken(true);
      const email=await fetchUserEmail();
      if(!global.gapi?.load)await new Promise((resolve,reject)=>{
        const script=document.createElement('script');
        script.onload=resolve;script.onerror=()=>reject(Error('Google Picker unavailable.'));
        script.src='https://apis.google.com/js/api.js';document.head.appendChild(script);
      });
      await new Promise((resolve,reject)=>global.gapi.load('picker',{callback:resolve,onerror:()=>reject(Error('Picker unavailable.')),timeout:15000,ontimeout:()=>reject(Error('Picker timed out.'))}));
      const picker=global.google.picker;
      return new Promise(resolve=>{
        const widget=new picker.PickerBuilder().setDeveloperKey(key).setAppId(project)
          .setOAuthToken(state.accessToken).addView(picker.ViewId.SPREADSHEETS)
          .setCallback(data=>{
            if(data.action===picker.Action.CANCEL)resolve(null);
            if(data.action===picker.Action.PICKED)resolve({id:data.docs[0].id,email});
          }).build();
        widget.setVisible(true);
      });
    },
    prepareCopy:info=>exclusiveConnect(()=>prepareCopy(info)),
    getLastUnlinkedSheet:lastBook,
    discoverBooks:()=>exclusiveConnect(discoverBooks),
    createFresh:email=>exclusiveConnect(async()=>{
      if(!email||state.email!==email||state.spreadsheetId||!state.accessToken)throw Error('Reconnect before creating a workbook.');
      if(await fetchUserEmail()!==email)throw Error('Account changed during creation.');
      await findOrCreateSpreadsheet(true);
      setLinkMode('fresh');
      await confirmBinding();
      installBridge();
      return global.OpenMoneybookPWA.getAuthStatus();
    }),
    isPwaMode: () => true,
    isConnected: () => Boolean(state.accessToken && state.spreadsheetId && global.google && global.google.script && global.google.script.run && global.google.script.run.__isPwaBridge),
    getOfflineQueue: activeQueue,
    queueReady:()=>hydration || Promise.resolve(),
    describeOperation,
    retryOne:async qid=>{
      await commitQueue(({pending,failed})=>{
        const item=failed.find(x=>x.qid===qid && belongs(x));
        if(!item || unsafeReplay.has(item.method)) throw Error('Review this change manually before continuing.');
        return {pending:[{...item,lastAttempt:new Date().toISOString()},...pending],failed:failed.filter(x=>x!==item)};
      });
      return flushOfflineQueue();
    },
    resolveOne:async qid=>commitQueue(({pending,failed})=>{
      const match=x=>x.qid===qid && belongs(x);
      const rows=[...pending,...failed].filter(match);
      if(rows.length!==1) throw Error('Refresh before continuing.');
      const key='omb_reviewed_'+state.spreadsheetId+'_'+qid;
      localStorage.setItem(key,JSON.stringify({resolvedAt:Date.now()}));
      if(!localStorage.getItem(key)) throw Error('Could not preserve the reviewed copy.');
      return {pending:pending.filter(x=>!match(x)),failed:failed.filter(x=>!match(x))};
    }),
    getOfflineQueueCount: () => activeQueue().filter(x=>!internalOnly(x.method)).length,
    getFailedQueue: activeFailures,
    isQueueUnavailable: () => queueUnavailable,
    getUnboundCount: () => loadOutbox().concat(loadDeadLetter()).filter(x => !internalOnly(x.method) && (!x.spreadsheetId || (!x.accountEmail && x.spreadsheetId===state.spreadsheetId))).length,
    clearFailedQueue: () => commitQueue(({pending,failed}) => ({pending,failed:failed.filter(x=>!belongs(x))})),
    retryFailedQueue: async () => {
      await commitQueue(({pending,failed}) => ({
        pending: pending.concat(failed.filter(belongs).map(({failedAt,lastError,...item})=>item)),
        failed: failed.filter(x=>!belongs(x))
      }));
      return flushOfflineQueue();
    },
    getQueuedRecordIds: getQueuedRecordIdsSet,
    isRecordQueued: (id) => Boolean(id && getQueuedRecordIdsSet().has(String(id))),
    async preservedCopies(){
      const book=state.spreadsheetId,owner=state.email;
      if(!owner||!book||localStorage.getItem('omb_owner_'+book)!==owner)throw Error('Verify the original account.');
      const meta=await getMeta();
      if(meta.spreadsheetId!==book||book!==state.spreadsheetId||owner!==state.email)throw Error('Connection changed');
      const tabs=meta.sheets.map(x=>x.properties);
      if(tabs.some(t=>t.title.startsWith(SAFETY)))throw Error('Reconcile interrupted writes before managing copies.');
      const rows=tabs.filter(t=>/^_OMB_Preserved_\d+_\d+$/.test(t.title)&&t.title.endsWith('_'+t.sheetId))
        .map(t=>({id:t.sheetId,title:t.title,cells:t.gridProperties.rowCount*t.gridProperties.columnCount}));
      return {book,owner,rows};
    },
    async removePreserved(plan,row){
      const fresh=await global.OpenMoneybookPWA.preservedCopies();
      const item=fresh.rows.find(x=>x.id===row.id&&x.title===row.title);
      if(!item||JSON.stringify(plan)!==JSON.stringify(fresh)||writingBook||replayBook||activeQueue().length||activeFailures().length||queueUnavailable)throw Error('Refresh and resolve pending changes first.');
      return sendBatch([{deleteSheet:{sheetId:item.id}}]);
    },
    async inspectRecovery(){
      const book=state.spreadsheetId,owner=state.email;
      if(!book||!owner||localStorage.getItem('omb_owner_'+book)!==owner)throw Error('Reconnect the original account first.');
      const meta=await getMeta();
      if(meta.spreadsheetId!==book||book!==state.spreadsheetId||owner!==state.email)throw Error('Connection changed.');
      return {book,owner,copies:meta.sheets.map(x=>x.properties).filter(x=>x.title.startsWith(SAFETY)).map(x=>[x.sheetId,x.title])};
    },
    async preserveReviewedCopies(plan){
      const fresh=await global.OpenMoneybookPWA.inspectRecovery();
      if(!fresh.copies.length||JSON.stringify(fresh)!==JSON.stringify(plan)||writingBook||replayBook)throw Error('Workbook changed or busy. Check again.');
      return sendBatch(fresh.copies.map(([sheetId])=>({updateSheetProperties:{properties:{sheetId,title:'_OMB_Preserved_'+Date.now()+'_'+sheetId},fields:'title'}})));
    },
    flushOfflineQueue,
    exportQueuedBackup: () => JSON.stringify({
      exportedAt: new Date().toISOString(),
      appVersion: getConfig().APP_VERSION || '1.51.1',
      queuedOperations: activeQueue().filter(x=>!internalOnly(x.method)),
      failedOperations: activeFailures()
    }, null, 2),
    getClientId,
    setClientId,
    extractSpreadsheetId,
    clearAllPwaStorage,
    getAuthStatus: () => ({
      vaultWarning,
      connected: Boolean(state.accessToken && state.spreadsheetId && (!state.tokenExpiresAt || Date.now() < state.tokenExpiresAt - 60000)),
      linked: Boolean(state.spreadsheetId),
      linkMode: state.linkMode || (state.spreadsheetId ? (_useLegacySheetsScope ? 'existing' : 'fresh') : ''),
      legacySheetsScope: Boolean(_useLegacySheetsScope),
      email: state.email || '',
      spreadsheetId: state.spreadsheetId || '',
      spreadsheetTitle: state.spreadsheetTitle || '',
      spreadsheetUrl: state.spreadsheetId ? ('https://docs.google.com/spreadsheets/d/' + state.spreadsheetId + '/edit') : '',
      clientIdConfigured: Boolean(getClientId()),
      tokenExpiresAt: state.tokenExpiresAt || 0,
      renewable: renewable(),
      isNativeApp: isNativeCapacitorApp() || isNativeTauriApp()
    }),
    handleNativeOAuthCallback: acceptNativeResponse,
    getOAuthRedirectUri,
    setOAuthRedirectUri,
    isLegacyScopeEnabled: () => Boolean(_useLegacySheetsScope),
    setSharedDeviceMode(enabled) {
      if(enabled)purgeReviewed();
      try {
        if (typeof localStorage !== 'undefined') {
          if (enabled) {
            for(const key of ['omb_pwa_last_sheet_id','omb_pwa_last_sheet_title','omb_pwa_last_mode'])localStorage.removeItem(key);
            if(localStorage.getItem('omb_shared_device_mode')!=='true')forgetRenewal();
            localStorage.setItem('omb_shared_device_mode', 'true');
            localStorage.removeItem(STORAGE_KEYS.TOKEN);
            localStorage.removeItem(STORAGE_KEYS.TOKEN_EXP);
          } else {
            localStorage.removeItem('omb_shared_device_mode');
          }
          rememberConnection();
        }
      } catch (e) {}
    },
    async trySilentReconnect() {
      if (typeof localStorage!=='undefined' && localStorage.getItem('omb_signed_out')==='1') return {ok:false,reason:'signed_out'};
      if (!state.spreadsheetId) return { ok: false, reason: 'not_linked' };
      if (state.accessToken && (!state.tokenExpiresAt || Date.now() < state.tokenExpiresAt - 60000)) {
        installBridge();
        return { ok: true, alreadyConnected: true, status: global.OpenMoneybookPWA.getAuthStatus() };
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, reason: 'offline' };
      }
      if ((isNativeCapacitorApp() || isNativeTauriApp())&&!renewable()) {
        return { ok: false, reason: 'native_requires_tap' };
      }
      if (!getClientId()) return { ok: false, reason: 'no_client_id' };
      try {
        await Promise.race([
          requestAccessToken(false),
          new Promise((_, rej) => setTimeout(() => rej(new Error('SILENT_RECONNECT_TIMEOUT')), 8000))
        ]);
        await fetchUserEmail();
        await confirmBinding();
        installBridge();
        try { await flushOfflineQueue(); } catch (e) {}
        return { ok: true, refreshed: true, status: global.OpenMoneybookPWA.getAuthStatus() };
      } catch (e) {
        return { ok: false, reason: 'interactive_required', error: e && e.message ? e.message : String(e) };
      }
    },
    async signInWithLegacySheetsScope() {
      state.accessToken = '';
      state.tokenExpiresAt = 0;
      clearPersistedToken();
      await requestAccessToken(true, true);
      await fetchUserEmail();
      _useLegacySheetsScope=true;
      localStorage.setItem('omb_pwa_legacy_scope','1');
      if (!state.spreadsheetId) return global.OpenMoneybookPWA.getAuthStatus();
      await findOrCreateSpreadsheet();
      await confirmBinding();
      installBridge();
      try { await flushOfflineQueue(); } catch (e) {}
      return global.OpenMoneybookPWA.getAuthStatus();
    },
    async signIn(interactive = true) {
      const priorBook = state.spreadsheetId;
      await requestAccessToken(interactive);
      try{await fetchUserEmail();}
      catch(e){
        if(!interactive||e.code!=='AUTH_EXPIRED'||priorBook!==state.spreadsheetId)throw e;
        await requestAccessToken(true);
        await fetchUserEmail();
      }
      if (priorBook !== state.spreadsheetId) throw new Error('Workbook changed during sign-in');
      await findOrCreateSpreadsheet(false);
      if (state.linkMode !== 'existing') setLinkMode('fresh');
      await confirmBinding();
      installBridge();
      try { await flushOfflineQueue(); } catch (e) {}
      return global.OpenMoneybookPWA.getAuthStatus();
    },
    async linkSpreadsheetById(rawInput,mode='existing',expectedEmail='') {
      return exclusiveConnect(async()=>{
      if(state.spreadsheetId)throw Error('Unlink the current Sheet before switching.');
      const id = extractSpreadsheetId(rawInput);
      if (!id) throw new Error('Please enter a valid Google Sheets URL or Spreadsheet ID.');
      await requestAccessToken(true);
      const verifiedEmail=await fetchUserEmail();
      const owner=localStorage.getItem('omb_owner_'+id);
      if((expectedEmail && expectedEmail!==verifiedEmail)||(owner&&owner.toLowerCase()!==verifiedEmail)){
        state.accessToken='';state.tokenExpiresAt=0;clearPersistedToken();
        state.email='';localStorage.removeItem(STORAGE_KEYS.EMAIL);
        throw Error('Reconnect using the original account. No data sent.');
      }
      let meta;
      try {
        meta = await apiFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id) + '?fields=spreadsheetId,properties(title,timeZone),sheets(properties(sheetId,title))',
          { method: 'GET' }
        );
      } catch (e) {
        if (e && [403,404].includes(e.httpStatus) && !_useLegacySheetsScope) {
          throw makeApiError(
            'EXISTING_SHEET_SCOPE_REQUIRED: Check the URL and signed-in account. The file may be missing or inaccessible with drive.file. Click "Authorize Existing Sheet" in Settings -> Cloud & Sync to grant access, or create a new app-managed Sheet.',
            403,
            'EXISTING_SHEET_SCOPE_REQUIRED'
          );
        }
        throw e;
      }
      if(state.spreadsheetId || verifiedEmail!==state.email)throw Error('Connection changed before linking.');
      const names=Object.keys(DEFAULT_HEADERS);
      const titles=new Set((meta.sheets||[]).map(x=>x.properties.title));
      if(names.some(name=>!titles.has(name))||[...titles].some(name=>name.startsWith(SAFETY)))
        throw Error('Check the workbook. A required tab is missing or recovery is pending. No changes made.');
      const plan=await inspectLayout(id,meta);
      if(plan.requests.length){
        const err=Error(plan.message);
        err.migration={id,email:verifiedEmail};
        throw err;
      }
      if(state.spreadsheetId||verifiedEmail!==state.email)throw Error('Connection changed during verification.');
      if (meta.spreadsheetId !== id) throw Error('Could not verify the selected workbook');
      const previous = {...state, sheetIdMap:{...state.sheetIdMap}};
      try {
        setSpreadsheetId(id, meta.properties && meta.properties.title);
        setLinkMode(mode==='fresh'?'fresh':'existing');
        updateSheetIdMap(meta);
        await ensureAllSheets(meta);
      } catch(err) {
        setSpreadsheetId(previous.spreadsheetId, previous.spreadsheetTitle);
        setLinkMode(previous.linkMode);
        state.sheetIdMap=previous.sheetIdMap;
        throw err;
      }
      await confirmBinding();
      installBridge();
      try { await flushOfflineQueue(); } catch (e) {}
      return global.OpenMoneybookPWA.getAuthStatus();
      });
    },
    unlinkSpreadsheet() {
      forgetRenewal();
      if(state.spreadsheetId&&!isSharedDeviceModeActive()){
        localStorage.setItem('omb_pwa_last_sheet_id',state.spreadsheetId);
        localStorage.setItem('omb_pwa_last_sheet_title',state.spreadsheetTitle||'Previous Sheet');
        localStorage.setItem('omb_pwa_last_mode',state.linkMode||'existing');
      }
      setSpreadsheetId('', '');
      setLinkMode('');
      _useLegacySheetsScope=false;
      localStorage.removeItem('omb_pwa_legacy_scope');
      state.accessToken='';state.tokenExpiresAt=0;clearPersistedToken();
      rememberConnection();
      uninstallBridge();
      return global.OpenMoneybookPWA.getAuthStatus();
    },
    signOut() {
      purgeReviewed();
      forgetRenewal();
      const tok = state.accessToken;
      state.accessToken = '';
      state.tokenExpiresAt = 0;
      state.email = '';
      localStorage.setItem('omb_signed_out','1');
      rememberConnection();
      if (typeof localStorage !== 'undefined') {
        try { localStorage.removeItem(STORAGE_KEYS.EMAIL); } catch (e) {}
      }
      clearPersistedToken();
      if (!state.spreadsheetId) uninstallBridge();
      if (tok && global.google && global.google.accounts && global.google.accounts.oauth2) {
        try { global.google.accounts.oauth2.revoke(tok, () => {}); } catch (e) {}
      }
      return global.OpenMoneybookPWA.getAuthStatus();
    },
  };

  /* __OMB_TEST_HOOKS_START__ */
  if (global.__OMB_ALLOW_TEST_HOOKS__ === true || typeof location === 'undefined' || !location || location.protocol === 'file:' || location.hostname === '127.0.0.1') {
    global.OpenMoneybookPWA.__testHooks = {
      state,layoutPlan,recoverVerified,rowData,snapshotDigest,comparable,
      rpc,
      validateSheetRow,
      prepareInvestmentRow,
      installBridge,
      queueOfflineOp,
      loadOutbox,
      loadDeadLetter,
      persistQueuesOrThrow,
      excelSerialToIsoDate
    };
  }
  /* __OMB_TEST_HOOKS_END__ */

  // v1.47 (SEC-NEW-03 Option A): Restore valid token from sessionStorage on shared web origins (*.github.io),
  // and from localStorage on isolated native Capacitor/Tauri shells (when SharedDeviceMode is off).
  try {
    let savedTok = '';
    let savedExp = 0;
    if (typeof sessionStorage !== 'undefined') {
      savedTok = sessionStorage.getItem(STORAGE_KEYS.TOKEN) || '';
      savedExp = Number(sessionStorage.getItem(STORAGE_KEYS.TOKEN_EXP) || 0);
    }
    if (typeof localStorage !== 'undefined') {
      if (isIsolatedNativeOrigin() && !isSharedDeviceModeActive()) {
        if (!savedTok) {
          savedTok = localStorage.getItem(STORAGE_KEYS.TOKEN) || '';
          savedExp = Number(localStorage.getItem(STORAGE_KEYS.TOKEN_EXP) || 0);
        }
      } else {
        // Scrub any legacy localStorage token on shared web origins or SharedDeviceMode
        localStorage.removeItem(STORAGE_KEYS.TOKEN);
        localStorage.removeItem(STORAGE_KEYS.TOKEN_EXP);
      }
    }
    if (savedTok && savedExp && Date.now() < savedExp - 30000) {
      state.accessToken = savedTok;
      state.tokenExpiresAt = savedExp;
    } else if (savedTok && savedExp && Date.now() >= savedExp - 30000) {
      clearPersistedToken();
    }
  } catch (e) {}
  if (state.spreadsheetId) installBridge();
  global.OpenMoneybookPWA.ready = restoreConnection().then(() => {
    if (isIsolatedNativeOrigin() && !vaultWarning) {
      try {localStorage.removeItem(STORAGE_KEYS.TOKEN); localStorage.removeItem(STORAGE_KEYS.TOKEN_EXP);} catch (_) {}
    }
    notifyQueueChanged();
  });
})(typeof window !== 'undefined' ? window : globalThis);
