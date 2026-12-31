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
    LastArchiveCutoffYear: true,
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
    JPY: 0, KRW: 0, VND: 0, CLP: 0,
    KWD: 3, BHD: 3, OMR: 3, JOD: 3, TND: 3
  };

  const ALLOWED_CURRENCY_CODES = new Set([
    'INR', 'USD', 'EUR', 'GBP', 'AED', 'AUD', 'CAD', 'CHF', 'CNY', 'HKD',
    'IDR', 'JPY', 'KRW', 'KWD', 'MYR', 'NZD', 'OMR', 'PHP', 'PLN', 'QAR',
    'SAR', 'SEK', 'SGD', 'THB', 'TRY', 'TWD', 'VND', 'ZAR', 'BRL', 'MXN', 'BHD'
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
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
      throw new Error('Validation error (' + sheetName + '): Amount ' + n + ' exceeds ' + dec + ' decimal places for ' + baseCcy + '.');
    }
  }

  function assertNoIncompleteArchive(cfgMap) {
    const raw = (cfgMap && (cfgMap.ArchiveOperationState || cfgMap.PendingArchiveOp)) || '';
    if (!raw) return;
    try {
      const st = JSON.parse(raw);
      if (st && st.status && st.status !== 'COMPLETED') {
        throw new Error('ARCHIVE_IN_PROGRESS: An interrupted archive operation is awaiting recovery. Run resumePendingOperations() first.');
      }
    } catch (e) {
      if (String(e.message || '').startsWith('ARCHIVE_IN_PROGRESS')) throw e;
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
        if (rawSpotStr.startsWith('=')) {
          out['Last Close'] = rawSpotStr;
          out['52W Low'] = rawSpotStr;
          out['52W High'] = rawSpotStr;
          serverFormulaCols['Last Close'] = true;
          serverFormulaCols['52W Low'] = true;
          serverFormulaCols['52W High'] = true;
        } else {
          // If editing a manual foreign holding whose Last Close is already expressed in base currency
          // (e.g. converted at purchaseFxRate), do not multiply by GOOGLEFINANCE FX a second time.
          const alreadyConverted = hasExplicitSpot && data.SpotIsNative !== true && (
            data.SpotIsBaseCurrency === true ||
            (hasExplicitFx && avgP > 0 && purchaseFxRate > 1 && rawSpot >= avgP * purchaseFxRate * 0.25)
          );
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
    out['Current Invested Value'] = out['Invested Value'];
    out['Profit/Loss'] = 0;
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
    const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{15,})/);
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

  function persistToken(tok, exp) {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(STORAGE_KEYS.TOKEN, tok);
        sessionStorage.setItem(STORAGE_KEYS.TOKEN_EXP, String(exp));
      }
    } catch (e) {}
    try {
      if (typeof localStorage !== 'undefined') {
        if (isIsolatedNativeOrigin() && !isSharedDeviceModeActive()) {
          localStorage.setItem(STORAGE_KEYS.TOKEN, tok);
          localStorage.setItem(STORAGE_KEYS.TOKEN_EXP, String(exp));
        } else {
          // Option A (SEC-NEW-03): Never persist live OAuth tokens in localStorage on shared web origins (*.github.io)
          localStorage.removeItem(STORAGE_KEYS.TOKEN);
          localStorage.removeItem(STORAGE_KEYS.TOKEN_EXP);
        }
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
      APP_VERSION: '1.47'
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

  async function requestAccessToken(interactive, forceLegacyScope) {
    if (!forceLegacyScope && state.accessToken && Date.now() < state.tokenExpiresAt - 60000) {
      return state.accessToken;
    }
    const clientId = getClientId();
    if (!clientId) {
      throw new Error('Google Cloud OAuth Client ID is not configured yet. Set GOOGLE_CLIENT_ID in pwa-config.js or Settings.');
    }
    const scopeStr = getActiveScopes(Boolean(forceLegacyScope));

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
      const nonce = makeOAuthNonce();
      _nativeOAuthState = nonce;
      persistOAuthNonce(nonce);
      const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth'
        + '?client_id=' + encodeURIComponent(clientId)
        + '&redirect_uri=' + encodeURIComponent(redirectUri)
        + '&response_type=token'
        + '&scope=' + encodeURIComponent(scopeStr)
        + '&include_granted_scopes=true'
        + '&state=' + encodeURIComponent(nonce)
        + (state.email ? ('&login_hint=' + encodeURIComponent(state.email)) : '')
        + (interactive ? '&prompt=select_account' : '');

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
      const nonce = makeOAuthNonce();
      _nativeOAuthState = nonce;
      persistOAuthNonce(nonce);
      const authUrlBase = 'https://accounts.google.com/o/oauth2/v2/auth'
        + '?client_id=' + encodeURIComponent(clientId)
        + '&redirect_uri=' + encodeURIComponent(redirectUri)
        + '&response_type=token'
        + '&scope=' + encodeURIComponent(scopeStr)
        + '&include_granted_scopes=true'
        + (state.email ? ('&login_hint=' + encodeURIComponent(state.email)) : '')
        + (interactive ? '&prompt=select_account' : '');

      const callbackPath = await tauriInvoke('start_windows_oauth', { authUrlBase, nonce });
      const res = handleNativeOAuthCallback(callbackPath);
      if (!res || !res.ok) {
        throw new Error((res && res.error) || 'Desktop Google Sign-In failed.');
      }
      return state.accessToken;
    }

    await loadGisScript();
    return new Promise((resolve, reject) => {
      state.tokenClient = global.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: scopeStr,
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
      const reqOpts = { prompt: interactive ? 'select_account' : '' };
      if (!interactive && state.email) reqOpts.hint = state.email;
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
      state.accessToken = '';
      state.tokenExpiresAt = 0;
      clearPersistedToken();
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
      const info = await apiFetch('https://www.googleapis.com/oauth2/v3/userinfo', { method: 'GET' });
      if (info && info.email) {
        state.email = info.email;
        if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEYS.EMAIL, info.email);
      }
    } catch (e) {}
    return state.email;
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
    const sheetDefs = Object.keys(DEFAULT_HEADERS).map((title) => ({ properties: { title } }));
    const created = await apiFetch('https://sheets.googleapis.com/v4/spreadsheets', {
      method: 'POST',
      body: JSON.stringify({ properties: { title: targetName }, sheets: sheetDefs })
    });
    if (state.spreadsheetId) throw new Error('Workbook changed during creation');
    updateSheetIdMap(created);
    setSpreadsheetId(created.spreadsheetId, targetName);
    const valueData = Object.keys(DEFAULT_HEADERS).map((name) => ({
      range: "'" + name + "'!A1:" + colIndexToLetter(DEFAULT_HEADERS[name].length - 1) + '1',
      values: [DEFAULT_HEADERS[name]]
    }));
    await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(created.spreadsheetId) + '/values:batchUpdate',
      { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data: valueData }) }
    );
    return created;
  }

  async function ensureAllSheets(meta) {
    const existing = new Set((meta.sheets || []).map((s) => s.properties && s.properties.title));
    const missing = Object.keys(DEFAULT_HEADERS).filter((name) => !existing.has(name));
    if (missing.length > 0) {
      const addReqs = missing.map((title) => ({ addSheet: { properties: { title } } }));
      const batchRes = await apiFetch(
        'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + ':batchUpdate',
        { method: 'POST', body: JSON.stringify({ requests: addReqs }) }
      );
      if (batchRes && Array.isArray(batchRes.replies)) {
        batchRes.replies.forEach((r) => {
          if (r && r.addSheet && r.addSheet.properties) {
            state.sheetIdMap[r.addSheet.properties.title] = r.addSheet.properties.sheetId;
          }
        });
      }
      const valueData = missing.map((name) => ({
        range: "'" + name + "'!A1:" + colIndexToLetter(DEFAULT_HEADERS[name].length - 1) + '1',
        values: [DEFAULT_HEADERS[name]]
      }));
      await apiFetch(
        'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + '/values:batchUpdate',
        { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data: valueData }) }
      );
    }
  }

  const DATE_COLUMNS = new Set(['Date', 'StartDate', 'AsOfDate', 'TargetDate', 'DeletedAt']);

  async function readSheetRaw(sheetName) {
    const range = encodeURIComponent("'" + sheetName + "'!A1:ZZ");
    const res = await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) +
      '/values/' + range + '?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING',
      { method: 'GET' }
    );
    const values = Array.isArray(res.values) ? res.values : [];
    const expected = DEFAULT_HEADERS[sheetName];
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
      if (missingCols.length > 0) {
        const prevCount = rows.length + 1;
        const nowIso = makeVersionToken();
        headers = headers.concat(missingCols);
        rows = rows.map((r) => {
          const next = r.slice();
          missingCols.forEach((mc) => { next.push(mc === 'UpdatedAt' ? nowIso : ''); });
          return next;
        });
        await writeSheetSafe(sheetName, [headers].concat(rows), { prevRowCount: prevCount });
      }
    }
    return { headers, rows };
  }

  // OM-001 / DATA-01: Safe Write-First + Trim-Tail (NEVER clears the sheet before writing)
  async function writeSheetSafe(sheetName, matrix, opts) {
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
    const latest = await readSheetRaw(sheetName);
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
    const sheetId = await ensureSheetId(sheetName);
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
    await apiFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + ':batchUpdate',
      { method: 'POST', body: JSON.stringify({ requests }) }
    );
  }

  async function appendRowsRaw(sheetName, rowsMatrix, opts) {
    if (!rowsMatrix || rowsMatrix.length === 0) return;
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

  function enqueue(fn) {
    const origin = state.spreadsheetId;
    const run = async () => {
      if (state.spreadsheetId !== origin) throw new Error('Workbook changed before write');
      writingBook = origin;
      try { return await fn(); } finally { writingBook = ''; }
    };
    const next = state.writeQueue.then(run, run);
    state.writeQueue = next.catch(() => {});
    return next;
  }

  async function getConfigMap() {
    const cfg = await readSheetRaw('Config');
    const map = {};
    cfg.rows.forEach((r) => { if (r[0]) map[String(r[0]).trim()] = r[1]; });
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
    if (allowPreArchive) return;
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
      const meta = await findOrCreateSpreadsheet();
      const sheetNames = Object.keys(DEFAULT_HEADERS);
      const rangesParam = sheetNames.map((n) => 'ranges=' + encodeURIComponent("'" + n + "'!A1:ZZ")).join('&');
      const batch = await apiFetch(
        'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) +
        '/values:batchGet?' + rangesParam + '&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING',
        { method: 'GET' }
      );
      if (meta.spreadsheetId !== state.spreadsheetId) throw new Error('Workbook changed while loading');
      const archivedYears = extractArchivedYearsFromMeta(meta);

      const cfg = getConfig();
      const payload = {
        _compact: true,
        _appName: (typeof global.DEFAULT_APP_NAME === 'string' && global.DEFAULT_APP_NAME) || 'OpenMoneybook',
        _appSubtitle: (typeof global.DEFAULT_APP_SUBTITLE === 'string' && global.DEFAULT_APP_SUBTITLE) || 'Personal Finance & Freedom',
        _appVersion: cfg.APP_VERSION || '1.47',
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
      sheetNames.forEach((name, idx) => {
        const vals = (valueRanges[idx] && Array.isArray(valueRanges[idx].values)) ? valueRanges[idx].values : [];
        if (vals.length === 0) {
          payload.sheets[name] = [DEFAULT_HEADERS[name]];
        } else {
          const hdrs = vals[0].map((h) => String(h || '').trim());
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
        if (k === 'PendingArchiveOp' && cfgRows[i][1]) {
          try {
            const op = JSON.parse(cfgRows[i][1]);
            if (op && op.status !== 'COMPLETED') {
              payload._sysInfo.pendingArchiveOp = op;
              payload._sysInfo.pendingOps.push({ key: k, op });
            }
          } catch (e) {}
        }
        if (k === 'PendingCurrencyOverrideOp' && cfgRows[i][1]) {
          try {
            const op = JSON.parse(cfgRows[i][1]);
            if (op && op.status !== 'COMPLETED') payload._sysInfo.pendingOps.push({ key: k, op });
          } catch (e) {}
        }
      }

      return JSON.stringify(payload);
    },

    async insertRecord(sheetName, jsonPayload, opts) {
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
      return enqueue(async () => {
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
              if (opts && opts.idempotent) continue;
              throw new Error('DUPLICATE_ID: Record ' + idStr + ' already exists in ' + sheetName + '.');
            }
            if (seenBatchIds.has(idStr)) continue;
            seenBatchIds.add(idStr);
          }
          if (sheetName === 'Transactions') {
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
      });
    },

    async updateRecord(sheetName, idColumnName, recordId, jsonPayload) {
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

        const prevNeighborNext = (rowIdx + 1 < rows.length) ? rows[rowIdx + 1].slice() : null;
        const prevNeighborPrev = (rowIdx - 1 >= 0) ? rows[rowIdx - 1].slice() : null;

        await verifyRowPosition(sheetName, headers, rows[rowIdx], rowIdx, idColumnName);
        // Targeted single-row PUT (zero full-sheet clear!)
        await updateSingleRowRaw(sheetName, rowIdx + 2, headers, objToRow(headers, finalObj), serverFormulaCols);

        // F05: Verify post-PUT that concurrent row deletion/insertion did not shift rows and clobber a neighbor
        const post = await readSheetRaw(sheetName);
        const postIdIdx = post.headers.indexOf(idColumnName);
        const postUpdIdx = post.headers.indexOf('UpdatedAt');
        if (postIdIdx >= 0) {
          const matchingIndices = [];
          post.rows.forEach((r, idx) => {
            if (String(r[postIdIdx]) === target) matchingIndices.push(idx);
          });
          if (!matchingIndices.length) throw new Error('STALE_WRITE: Target missing after write.');
          if (matchingIndices.length > 1) {
            // Our PUT landed on a shifted neighbor row! Repair using append + deleteDimension (never clobbering).
            const staleIdx = matchingIndices.find((idx) => postUpdIdx < 0 || String(post.rows[idx][postUpdIdx]) !== nowIso);
            const postIds = new Set(post.rows.map((r) => String(r[postIdIdx])));
            const missingNeighbor = [prevNeighborNext, prevNeighborPrev].find(
              (nb) => nb && String(nb[idIdx] || '') && !postIds.has(String(nb[idIdx]))
            );
            if (!missingNeighbor || matchingIndices.length !== 2 || staleIdx === undefined ||
                JSON.stringify(post.rows[staleIdx]) !== JSON.stringify(rows[rowIdx])) {
              throw new Error('STALE_WRITE: Ambiguous row change. Inspect the Sheet before retrying.');
            }
            if (missingNeighbor) {
              await appendRowsRaw(sheetName, [missingNeighbor]);
            }
            if (staleIdx !== undefined) {
              await deleteRowsRaw(sheetName, [staleIdx]);
            }
          }
        }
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
        if (rowIdx < 0) return JSON.stringify({ ok: true, status: 'ok', deleted: false });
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
      return enqueue(async () => {
        const { headers, rows } = await readSheetRaw(sheetName);
        const idIdx = headers.indexOf(idColumnName);
        const updIdx = headers.indexOf('UpdatedAt');
        const target = String(recordId);
        const rowIdx = rows.findIndex((r) => String(r[idIdx]) === target);
        if (rowIdx < 0) return JSON.stringify({ ok: true, status: 'ok', deleted: false });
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
        await appendRowsRaw('History', [objToRow(histSheet.headers, histEntry)]);
        await deleteRowsRaw(sheetName, [rowIdx]);
        return JSON.stringify({ ok: true, status: 'ok', historyId: histEntry.HistoryID });
      });
    },

    async unlinkAndDeleteToHistory(sheetName, idColumnName, recordId, expectedUpdatedAt, counterpartExpectedUpdatedAt, summaryText) {
      return enqueue(async () => {
        const { headers, rows } = await readSheetRaw(sheetName);
        const idIdx = headers.indexOf(idColumnName);
        const updIdx = headers.indexOf('UpdatedAt');
        const target = String(recordId);
        const rowIdx = rows.findIndex((r) => String(r[idIdx]) === target);
        if (rowIdx < 0) return JSON.stringify({ ok: true, status: 'ok', deleted: false });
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
      await rpc.deleteToHistory('Splits', 'SplitID', splitId, expectedSplitUpdatedAt, summaryText);
      if (txnId) await rpc.deleteToHistory('Transactions', 'TransactionID', txnId, expectedTxnUpdatedAt, summaryText);
      return JSON.stringify({ ok: true, status: 'ok' });
    },

    async deleteBatchRecords(sheetName, idColumnName, idsJson) {
      return enqueue(async () => {
        const ids = new Set((typeof idsJson === 'string' ? JSON.parse(idsJson) : idsJson).map(String));
        const { headers, rows } = await readSheetRaw(sheetName);
        const idIdx = headers.indexOf(idColumnName);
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
          for (const sh of ['Transactions', 'PendingReview']) {
            const t = await readSheetRaw(sh);
            const prevCount = t.rows.length + 1;
            const sIdx = t.headers.indexOf('SourceAccount');
            const dIdx = t.headers.indexOf('DestinationAccount');
            const uIdx = t.headers.indexOf('UpdatedAt');
            let changed = false;
            t.rows.forEach((r) => {
              if (sIdx >= 0 && String(r[sIdx]) === oldName) { r[sIdx] = newName; changed = true; if (uIdx >= 0) r[uIdx] = nowIso; }
              if (dIdx >= 0 && String(r[dIdx]) === oldName) { r[dIdx] = newName; changed = true; if (uIdx >= 0) r[uIdx] = nowIso; }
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
          assertDateNotBeforeArchiveCutoff(cfgMap, txnObj.Date, !!txnObj._allowPreArchive);
          const acc = await readSheetRaw('Accounts');
          assertTransactionAccountsExist(acc.rows, acc.headers, txnObj);

          const tx = await readSheetRaw('Transactions');
          const txIdIdx = tx.headers.indexOf('TransactionID');
          const alreadyTx = txIdIdx >= 0 && txnObj.TransactionID && tx.rows.some((r) => String(r[txIdIdx]) === String(txnObj.TransactionID));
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
      try { list = JSON.parse(existingObj.SettlementsJSON || '[]'); } catch (e) { list = []; }
      if (!Array.isArray(list)) list = [];
      const evId = String(ev.id || '');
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
      if (targetDue > 0 && settledTotal >= targetDue - 0.005) merged.Status = 'Settled';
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
        if (expectedSplitUpdatedAt && updIdx >= 0 && String(sp.rows[rowIdx][updIdx] || '') && String(sp.rows[rowIdx][updIdx]) !== String(expectedSplitUpdatedAt)) {
          throw new Error('STALE_WRITE: Split was modified on another device.');
        }
        if (txnJson) {
          const txnObj = typeof txnJson === 'string' ? JSON.parse(txnJson) : Object.assign({}, txnJson);
          validateSheetRow('Transactions', txnObj, false);
          const { map: cfgMap } = await getConfigMap();
          assertNoIncompleteArchive(cfgMap);
          assertDateNotBeforeArchiveCutoff(cfgMap, txnObj.Date, !!txnObj._allowPreArchive);
          const acc = await readSheetRaw('Accounts');
          assertTransactionAccountsExist(acc.rows, acc.headers, txnObj);

          const tx = await readSheetRaw('Transactions');
          const txIdIdx = tx.headers.indexOf('TransactionID');
          const exists = txIdIdx >= 0 && txnObj.TransactionID && tx.rows.some((r) => String(r[txIdIdx]) === String(txnObj.TransactionID));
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
        for (const al of (allocs || [])) {
          const idx = sp.rows.findIndex((r) => String(r[idIdx]) === String(al.splitId));
          if (idx < 0) throw new Error('Split not found: ' + al.splitId);
          const expUpd = al.expectedUpdatedAt || al.expectedSplitUpdatedAt;
          if (expUpd && updIdx >= 0 && String(sp.rows[idx][updIdx] || '') && String(sp.rows[idx][updIdx]) !== String(expUpd)) {
            throw new Error('STALE_WRITE: Split ' + al.splitId + ' was modified on another device.');
          }
        }

        if (txnJson) {
          const txnObj = typeof txnJson === 'string' ? JSON.parse(txnJson) : Object.assign({}, txnJson);
          validateSheetRow('Transactions', txnObj, false);
          const { map: cfgMap } = await getConfigMap();
          assertNoIncompleteArchive(cfgMap);
          assertDateNotBeforeArchiveCutoff(cfgMap, txnObj.Date, !!txnObj._allowPreArchive);
          const acc = await readSheetRaw('Accounts');
          assertTransactionAccountsExist(acc.rows, acc.headers, txnObj);

          const tx = await readSheetRaw('Transactions');
          const txIdIdx = tx.headers.indexOf('TransactionID');
          const exists = txIdIdx >= 0 && txnObj.TransactionID && tx.rows.some((r) => String(r[txIdIdx]) === String(txnObj.TransactionID));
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

    async revertSplitSettlement(txnId, splitIdsJson, settlementId) {
      return enqueue(async () => {
        const nowIso = makeVersionToken();
        const splitIds = new Set((typeof splitIdsJson === 'string' ? JSON.parse(splitIdsJson) : splitIdsJson).map(String));
        const sp = await readSheetRaw('Splits');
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
          let arr = [];
          try { arr = JSON.parse(r[setIdx] || '[]'); } catch (e) { arr = []; }
          const filtered = arr.filter((s) => {
            if (settlementId && s.id && String(s.id) === String(settlementId)) return false;
            if (txnId && s.txnId && String(s.txnId) === String(txnId)) return false;
            return true;
          });
          r[setIdx] = JSON.stringify(filtered);
          const settledSum = filtered.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
          const total = Number(r[totIdx]) || 0;
          const yourShare = Number(r[ysIdx]) || 0;
          const paidByYou = String(r[pbIdx] || 'You').toLowerCase() === 'you';
          const expectedDue = paidByYou ? Math.max(0, total - yourShare) : yourShare;
          r[stIdx] = settledSum <= 0.005 ? 'Pending' : (settledSum >= expectedDue - 0.01 ? 'Settled' : 'Partial');
          if (updIdx >= 0) r[updIdx] = nowIso;
        });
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
        return JSON.stringify({ ok: true, status: 'ok', resumed });
      });
    },

    async _executeArchiveUnlocked(cutoffYear, updatedBalancesJson, updatedLoansJson) {
      const yrCut = Number(cutoffYear);
      if (!isFinite(yrCut) || yrCut < 1970 || yrCut > 2200) {
        throw new Error('Validation error: Invalid archive cutoffYear.');
      }
      const cfgState = await getConfigMap();
      const archOpJson = JSON.stringify({
        status: 'IN_PROGRESS',
        cutoffYear: yrCut,
        updatedBalancesJson: updatedBalancesJson || null,
        updatedLoansJson: updatedLoansJson || null,
        startedAt: new Date().toISOString()
      });
      cfgState.map.ArchiveOperationState = archOpJson;
      cfgState.map.PendingArchiveOp = archOpJson;
      await writeConfigMap(cfgState.map, cfgState.prevRowCount);

      const tx = await readSheetRaw('Transactions');
      const prevTxCount = tx.rows.length + 1;
      const dateIdx = tx.headers.indexOf('Date');
      const idIdx = tx.headers.indexOf('TransactionID');
      const byYear = {};
      const kept = [];
      const seenKeptIds = new Set();
      tx.rows.forEach((r) => {
        const dStr = String(r[dateIdx] || '');
        const m = dStr.match(/^(\d{4})/);
        const y = m ? Number(m[1]) : yrCut;
        if (y < yrCut) {
          if (!byYear[y]) byYear[y] = [];
          byYear[y].push(r);
        } else {
          // F03: Deduplicate kept rows by TransactionID so resuming after a failed trim never duplicates tail rows
          const tid = idIdx >= 0 ? String(r[idIdx] || '') : '';
          if (tid && seenKeptIds.has(tid)) return;
          if (tid) seenKeptIds.add(tid);
          kept.push(r);
        }
      });

      const meta = await apiFetch(
        'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + '?fields=sheets(properties(sheetId,title))',
        { method: 'GET' }
      );
      updateSheetIdMap(meta);
      const existingTitles = new Set((meta.sheets || []).map((s) => s.properties && s.properties.title));

      for (const yKey of Object.keys(byYear)) {
        // OM-010: Canonical Code.gs archive tab name Archived_Transactions_YYYY
        const shName = 'Archived_Transactions_' + yKey;
        if (!existingTitles.has(shName)) {
          const addRes = await apiFetch(
            'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(state.spreadsheetId) + ':batchUpdate',
            { method: 'POST', body: JSON.stringify({ requests: [{ addSheet: { properties: { title: shName } } }] }) }
          );
          if (addRes && addRes.replies && addRes.replies[0] && addRes.replies[0].addSheet) {
            state.sheetIdMap[shName] = addRes.replies[0].addSheet.properties.sheetId;
          }
          await writeSheetSafe(shName, [tx.headers].concat(byYear[yKey]), { prevRowCount: 0 });
        } else {
          // Deduplicate by TransactionID so resumed archives never duplicate rows
          const existingArch = await readSheetRaw(shName);
          const archIdIdx = existingArch.headers.indexOf('TransactionID');
          const archIds = new Set(archIdIdx >= 0 ? existingArch.rows.map((r) => String(r[archIdIdx])) : []);
          const toAppend = byYear[yKey].filter((r) => idIdx < 0 || !archIds.has(String(r[idIdx])));
          if (toAppend.length > 0) await appendRowsRaw(shName, toAppend);
        }
      }

      if (updatedBalancesJson) {
        const balMap = typeof updatedBalancesJson === 'string' ? JSON.parse(updatedBalancesJson) : updatedBalancesJson;
        const acc = await readSheetRaw('Accounts');
        const prevAccCount = acc.rows.length + 1;
        const aIdIdx = acc.headers.indexOf('AccountID');
        const aNameIdx = acc.headers.indexOf('AccountName');
        const balIdx = acc.headers.indexOf('InitialBalance');
        const updIdx = acc.headers.indexOf('UpdatedAt');
        const nowIso = makeVersionToken();
        acc.rows.forEach((r) => {
          const id = aIdIdx >= 0 ? String(r[aIdIdx]) : '';
          const nm = aNameIdx >= 0 ? String(r[aNameIdx]) : '';
          const newVal = balMap[id] !== undefined ? balMap[id] : (nm && balMap[nm] !== undefined ? balMap[nm] : undefined);
          if (newVal !== undefined) {
            r[balIdx] = newVal;
            if (updIdx >= 0) r[updIdx] = nowIso;
          }
        });
        await writeSheetSafe('Accounts', [acc.headers].concat(acc.rows), { prevRowCount: prevAccCount });
      }

      if (updatedLoansJson) {
        const loanMap = typeof updatedLoansJson === 'string' ? JSON.parse(updatedLoansJson) : updatedLoansJson;
        const liab = await readSheetRaw('Liabilities');
        const prevLiabCount = liab.rows.length + 1;
        const lIdIdx = liab.headers.indexOf('LiabilityID');
        const obIdx = liab.headers.indexOf('OpeningBalance');
        const asIdx = liab.headers.indexOf('AsOfDate');
        const updIdx = liab.headers.indexOf('UpdatedAt');
        const nowIso = makeVersionToken();
        liab.rows.forEach((r) => {
          const id = String(r[lIdIdx]);
          const entry = loanMap[id];
          if (entry) {
            const obVal = entry.OpeningBalance !== undefined ? entry.OpeningBalance : entry.openingBalance;
            const asVal = entry.AsOfDate !== undefined ? entry.AsOfDate : entry.asOfDate;
            if (obIdx >= 0 && obVal !== undefined) r[obIdx] = obVal;
            if (asIdx >= 0 && asVal !== undefined) r[asIdx] = asVal;
            if (updIdx >= 0) r[updIdx] = nowIso;
          }
        });
        await writeSheetSafe('Liabilities', [liab.headers].concat(liab.rows), { prevRowCount: prevLiabCount });
      }

      // Only trim active Transactions AFTER archives + roll-forward balances succeed
      await writeSheetSafe('Transactions', [tx.headers].concat(kept), { prevRowCount: prevTxCount });

      const finalCfg = await getConfigMap();
      const prevCutoff = Number(finalCfg.map.LastArchiveCutoff || finalCfg.map.LastArchiveCutoffYear || 0);
      const nextCut = String(Math.max(prevCutoff, yrCut));
      finalCfg.map.LastArchiveCutoff = nextCut;
      finalCfg.map.LastArchiveCutoffYear = nextCut;
      delete finalCfg.map.ArchiveOperationState;
      delete finalCfg.map.PendingArchiveOp;
      await writeConfigMap(finalCfg.map, finalCfg.prevRowCount);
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
      return JSON.stringify({ _compact: true, rows: [] });
    },

    async approvePendingRecord(recordId, txnPayload) {
      const obj = typeof txnPayload === 'string' ? JSON.parse(txnPayload) : Object.assign({}, txnPayload);
      if (obj && obj.TransactionID) {
        const tx = await readSheetRaw('Transactions');
        const idIdx = tx.headers.indexOf('TransactionID');
        const exIdx = idIdx >= 0 ? tx.rows.findIndex((r) => String(r[idIdx]) === String(obj.TransactionID)) : -1;
        if (exIdx >= 0) {
          const existing = rowToObj(tx.headers, tx.rows[exIdx]);
          const amtSame = Math.abs((Number(existing.Amount) || 0) - (Number(obj.Amount) || 0)) < 1e-6;
          const dateSame = String(existing.Date || '').slice(0, 10) === String(obj.Date || '').slice(0, 10);
          const typeSame = String(existing.Type || '').toUpperCase() === String(obj.Type || '').toUpperCase();
          if (!amtSame || !dateSame || !typeSame) {
            return JSON.stringify({ ok: false, status: 'conflict', error: 'CONFLICTING_ID: Transaction ' + obj.TransactionID + ' already exists with different details. Retained in PendingReview.' });
          }
        }
      }
      const ins = JSON.parse(await rpc.insertRecord('Transactions', obj, { idempotent: true }));
      await rpc.deleteRecord('PendingReview', 'EntryID', recordId);
      return JSON.stringify({ ok: true, status: 'ok', updatedAt: ins.updatedAt || makeVersionToken() });
    },

    async approveAllPendingRecords(recordsJson, entryIdsToDeleteJson) {
      await rpc.insertBatchRecords('Transactions', recordsJson, { idempotent: true });
      await rpc.deleteBatchRecords('PendingReview', 'EntryID', entryIdsToDeleteJson);
      return JSON.stringify({ ok: true, status: 'ok' });
    },

    async clearAllPendingRecords() {
      return enqueue(async () => {
        const cur = await readSheetRaw('PendingReview');
        await writeSheetSafe('PendingReview', [DEFAULT_HEADERS.PendingReview], { prevRowCount: cur.rows.length + 1 });
        return JSON.stringify({ ok: true, status: 'ok' });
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
          if (INTERNAL_CONFIG_KEYS[k]) {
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
        const rawObj = JSON.parse(entry.RawJSON || '{}');
        validateSheetRow(targetSheet, rawObj, false);
        const target = await readSheetRaw(targetSheet);
        const targetIdCol = ID_COL_BY_SHEET[targetSheet];
        const targetIdIdx = targetIdCol ? target.headers.indexOf(targetIdCol) : -1;
        const alreadyExists = targetIdIdx >= 0 && rawObj[targetIdCol] && target.rows.some((r) => String(r[targetIdIdx]) === String(rawObj[targetIdCol]));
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

    async clearAllHistoryRecords() {
      return enqueue(async () => {
        const cur = await readSheetRaw('History');
        await writeSheetSafe('History', [DEFAULT_HEADERS.History], { prevRowCount: cur.rows.length + 1 });
        return JSON.stringify({ ok: true, status: 'ok' });
      });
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
    (!item.accountEmail || item.accountEmail === state.email));
  const activeQueue = () => loadOutbox().filter(belongs);
  const activeFailures = () => loadDeadLetter().filter(belongs);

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
        if (current.result) return apply(current.result);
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

  function queueOfflineOp(methodName, args) {
    const tok = makeVersionToken();
    const item = {
      qid: 'Q-' + tok,
      queuedAt: tok,
      spreadsheetId: state.spreadsheetId || '',
      accountEmail: state.email || '',
      method: methodName,
      args: args,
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

  async function flushOfflineQueue() {
    const book = state.spreadsheetId;
    if (typeof navigator !== 'undefined' && navigator.locks?.request && book) {
      return navigator.locks.request('omb-sync-' + book, async () => {
        if (typeof indexedDB !== 'undefined') await commitQueue(snapshot => snapshot);
        else publish(migrate(localSnapshot()));
        return drainOfflineQueue(book);
      });
    }
    return drainOfflineQueue(book);
  }

  async function drainOfflineQueue(book) {
    if (hydration) await hydration;
    if (book !== state.spreadsheetId) throw new Error('Workbook changed during sync');
    if (_flushingOutbox) return { flushed: 0, remaining: activeQueue().length, failed: activeFailures().length };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { flushed: 0, remaining: activeQueue().length, failed: activeFailures().length };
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
        if (!Object.prototype.hasOwnProperty.call(rpc,head.method) || !head.qid) {
          return {flushed, remaining:activeQueue().length, error:'Unknown queued operation. Export a backup for review.'};
        }
        const remove = pending => pending.filter(x => x.qid !== head.qid || x.spreadsheetId !== book ||
          x.accountEmail !== head.accountEmail);
        try {
          const callArgs = (head.args || []).slice();
          if (head.method === 'insertRecord' || head.method === 'insertBatchRecords' || head.method === 'createSplitWithOptionalTransaction') {
            callArgs.push({ idempotent: true });
          }
          await rpc[head.method].apply(null, callArgs);
          // F06: Re-read LIVE outbox and remove only the completed qid so mid-flush queued entries survive!
          await commitQueue(({pending,failed}) => ({pending:remove(pending),failed}));
          flushed += 1;
        } catch (err) {
          if (isPermanentClientError(err)) {
            // Isolate poison pill into dead-letter queue without dropping mid-flush additions
            const bad = Object.assign({}, head, {
              failedAt: new Date().toISOString(),
              lastError: err && err.message ? err.message : String(err)
            });
            await commitQueue(({pending,failed}) => ({pending:remove(pending),failed:failed.concat(bad)}));
            continue;
          }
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
      if (loadOutbox().length > 0 && state.accessToken && state.spreadsheetId) {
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
    Object.keys(rpc).forEach((name) => {
      runner[name] = async function (...args) {
        const originBook = state.spreadsheetId;
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        const noValidTok = !state.accessToken || (state.tokenExpiresAt && Date.now() >= state.tokenExpiresAt - 15000);
        if (!READ_ONLY_RPCS.has(name) && (isOffline || noValidTok)) {
          try {
            const qRes = await queueOfflineOp(name, args);
            if (typeof successCb === 'function') setTimeout(() => successCb(qRes), 0);
          } catch (qErr) {
            if (typeof failureCb === 'function') setTimeout(() => failureCb(qErr), 0);
          }
          return;
        }
        Promise.resolve()
          .then(async () => {
            // OM-005: Strict FIFO — never let an online mutation overtake pending offline outbox entries!
            if (hydration && !READ_ONLY_RPCS.has(name)) await hydration;
            if (originBook !== state.spreadsheetId) throw new Error('Workbook changed');
            if (!READ_ONLY_RPCS.has(name) && activeQueue().length > 0) {
              const flushRes = await flushOfflineQueue();
              if (originBook !== state.spreadsheetId) throw new Error("Workbook changed");
              if (flushRes && flushRes.remaining > 0) {
                return queueOfflineOp(name, args);
              }
            }
            return rpc[name].apply(null, args);
          })
          .then((res) => { if (typeof successCb === 'function') successCb(res); })
          .catch(async (err) => {
            if (originBook === state.spreadsheetId && !READ_ONLY_RPCS.has(name) && isLikelyNetworkError(err)) {
              try {
                const qRes = await queueOfflineOp(name, args);
                if (typeof successCb === 'function') successCb(qRes);
              } catch (qErr) {
                if (typeof failureCb === 'function') failureCb(qErr);
              }
              return;
            }
            if (typeof failureCb === 'function') failureCb(err);
            else console.error('[OpenMoneybook PWA RPC Error]', name, err);
          });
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

  function clearAllPwaStorage() {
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
      try { localStorage.removeItem('omb_offline_outbox_v1'); } catch (e) {}
      try { localStorage.removeItem('omb_pwa_legacy_scope'); } catch (e) {}
    }
    const cleared = persistQueuesOrThrow([], []);
    uninstallBridge();
    notifyQueueChanged();
    return cleared;
  }

  global.OpenMoneybookPWA = {
    isPwaMode: () => true,
    isConnected: () => Boolean(state.accessToken && state.spreadsheetId && global.google && global.google.script && global.google.script.run && global.google.script.run.__isPwaBridge),
    getOfflineQueue: activeQueue,
    getOfflineQueueCount: () => activeQueue().length,
    getFailedQueue: activeFailures,
    isQueueUnavailable: () => queueUnavailable,
    getUnboundCount: () => loadOutbox().concat(loadDeadLetter()).filter(x => !x.spreadsheetId).length,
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
    flushOfflineQueue,
    exportQueuedBackup: () => JSON.stringify({
      exportedAt: new Date().toISOString(),
      appVersion: getConfig().APP_VERSION || '1.46',
      queuedOperations: activeQueue(),
      failedOperations: activeFailures()
    }, null, 2),
    getClientId,
    setClientId,
    extractSpreadsheetId,
    clearAllPwaStorage,
    getAuthStatus: () => ({
      connected: Boolean(state.accessToken && state.spreadsheetId && (!state.tokenExpiresAt || Date.now() < state.tokenExpiresAt - 15000)),
      linked: Boolean(state.spreadsheetId),
      linkMode: state.linkMode || (state.spreadsheetId ? (_useLegacySheetsScope ? 'existing' : 'fresh') : ''),
      legacySheetsScope: Boolean(_useLegacySheetsScope),
      email: state.email || '',
      spreadsheetId: state.spreadsheetId || '',
      spreadsheetTitle: state.spreadsheetTitle || '',
      spreadsheetUrl: state.spreadsheetId ? ('https://docs.google.com/spreadsheets/d/' + state.spreadsheetId + '/edit') : '',
      clientIdConfigured: Boolean(getClientId()),
      tokenExpiresAt: state.tokenExpiresAt || 0,
      isNativeApp: isNativeCapacitorApp() || isNativeTauriApp()
    }),
    handleNativeOAuthCallback,
    getOAuthRedirectUri,
    setOAuthRedirectUri,
    isLegacyScopeEnabled: () => Boolean(_useLegacySheetsScope),
    setSharedDeviceMode(enabled) {
      try {
        if (typeof localStorage !== 'undefined') {
          if (enabled) {
            localStorage.setItem('omb_shared_device_mode', 'true');
            localStorage.removeItem(STORAGE_KEYS.TOKEN);
            localStorage.removeItem(STORAGE_KEYS.TOKEN_EXP);
          } else {
            localStorage.removeItem('omb_shared_device_mode');
            if (state.accessToken && state.tokenExpiresAt && Date.now() < state.tokenExpiresAt - 30000) {
              localStorage.setItem(STORAGE_KEYS.TOKEN, state.accessToken);
              localStorage.setItem(STORAGE_KEYS.TOKEN_EXP, String(state.tokenExpiresAt));
            }
          }
        }
      } catch (e) {}
    },
    async trySilentReconnect() {
      if (!state.spreadsheetId) return { ok: false, reason: 'not_linked' };
      if (state.accessToken && (!state.tokenExpiresAt || Date.now() < state.tokenExpiresAt - 30000)) {
        installBridge();
        return { ok: true, alreadyConnected: true, status: global.OpenMoneybookPWA.getAuthStatus() };
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return { ok: false, reason: 'offline' };
      }
      if (isNativeCapacitorApp() || isNativeTauriApp()) {
        return { ok: false, reason: 'native_requires_tap' };
      }
      if (!getClientId()) return { ok: false, reason: 'no_client_id' };
      try {
        await Promise.race([
          requestAccessToken(false),
          new Promise((_, rej) => setTimeout(() => rej(new Error('SILENT_RECONNECT_TIMEOUT')), 8000))
        ]);
        installBridge();
        try { await flushOfflineQueue(); } catch (e) {}
        return { ok: true, refreshed: true, status: global.OpenMoneybookPWA.getAuthStatus() };
      } catch (e) {
        return { ok: false, reason: 'interactive_required', error: e && e.message ? e.message : String(e) };
      }
    },
    async signInWithLegacySheetsScope() {
      _useLegacySheetsScope = true;
      try { if (typeof localStorage !== 'undefined') localStorage.setItem('omb_pwa_legacy_scope', '1'); } catch (e) {}
      state.accessToken = '';
      state.tokenExpiresAt = 0;
      clearPersistedToken();
      await requestAccessToken(true, true);
      await fetchUserEmail();
      if (state.spreadsheetId) {
        await findOrCreateSpreadsheet();
      }
      installBridge();
      try { await flushOfflineQueue(); } catch (e) {}
      return global.OpenMoneybookPWA.getAuthStatus();
    },
    async signIn(interactive = true) {
      const priorBook = state.spreadsheetId;
      await requestAccessToken(interactive);
      await fetchUserEmail();
      if (priorBook !== state.spreadsheetId) throw new Error('Workbook changed during sign-in');
      await findOrCreateSpreadsheet(!priorBook);
      if (state.linkMode !== 'existing') setLinkMode('fresh');
      installBridge();
      try { await flushOfflineQueue(); } catch (e) {}
      return global.OpenMoneybookPWA.getAuthStatus();
    },
    async linkSpreadsheetById(rawInput) {
      const id = extractSpreadsheetId(rawInput);
      if (!id) throw new Error('Please enter a valid Google Sheets URL or Spreadsheet ID.');
      if (!state.accessToken) await requestAccessToken(true);
      let meta;
      try {
        meta = await apiFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id) + '?fields=spreadsheetId,properties(title,timeZone),sheets(properties(sheetId,title))',
          { method: 'GET' }
        );
      } catch (e) {
        if (e && e.httpStatus === 403 && !_useLegacySheetsScope) {
          throw makeApiError(
            'EXISTING_SHEET_SCOPE_REQUIRED: Strict single-file (drive.file) permission cannot open a pre-existing Sheet created outside this app. Click "Authorize Existing Sheet" in Settings -> Cloud & Sync to grant access, or create a new app-managed Sheet.',
            403,
            'EXISTING_SHEET_SCOPE_REQUIRED'
          );
        }
        throw e;
      }
      setSpreadsheetId(meta.spreadsheetId, meta.properties && meta.properties.title);
      setLinkMode('existing');
      updateSheetIdMap(meta);
      await ensureAllSheets(meta);
      installBridge();
      try { await flushOfflineQueue(); } catch (e) {}
      return global.OpenMoneybookPWA.getAuthStatus();
    },
    unlinkSpreadsheet() {
      if (state.spreadsheetId && typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem('omb_pwa_last_sheet_id', state.spreadsheetId);
          localStorage.setItem('omb_pwa_last_sheet_title', state.spreadsheetTitle || 'OpenMoneybook Ledger');
        } catch (e) {}
      }
      setSpreadsheetId('', '');
      setLinkMode('');
      uninstallBridge();
      return global.OpenMoneybookPWA.getAuthStatus();
    },
    getLastUnlinkedSheet() {
      if (typeof localStorage === 'undefined') return null;
      try {
        const id = localStorage.getItem('omb_pwa_last_sheet_id') || '';
        if (!id) return null;
        return { id, title: localStorage.getItem('omb_pwa_last_sheet_title') || 'OpenMoneybook Ledger' };
      } catch (e) { return null; }
    },
    signOut() {
      const tok = state.accessToken;
      state.accessToken = '';
      state.tokenExpiresAt = 0;
      state.email = '';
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
      state,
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
  if (state.spreadsheetId) {
    installBridge();
  }
})(typeof window !== 'undefined' ? window : globalThis);
