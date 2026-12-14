import { db } from './db';
import { classifyGstTransaction } from './gst-classification';
import { addGstAmounts, applyGstItcAdjustments, calculateGstAmounts, emptyGstAmounts, gstBucket, utiliseGstItc } from './gst-calculation';

// Books-based GST working engine built from existing document/document_items data.
// GSTR-1 classification, GSTR-3B supply buckets and GSTR-2B invoice matching are
// supported to the extent described in the GST step reports. Advances, ISD,
// amendments, complete statutory credit-utilisation order and several special
// return adjustments remain outside the current implementation. This is not a
// GSTN filing client or a certified statutory return generator.

const B2C_LARGE_THRESHOLD = 250000; // Rule 46: interstate invoice value > ₹2.5L to unregistered person

function isInterstate(stateOfSupply: string | null | undefined, firmState: string | null | undefined) {
  if (!stateOfSupply || !firmState) return false;
  return stateOfSupply.trim().toLowerCase() !== firmState.trim().toLowerCase();
}

function firmInfo(firmId: string) {
  return db.prepare('SELECT state, gstin, name, legalName, gstType FROM firms WHERE id = ?').get(firmId) as any;
}

// ── GSTR-1 : Outward supplies (Sales) ───────────────────────────────────────
export function computeGstr1(firmId: string, startDate: string, endDate: string) {
  const firm = firmInfo(firmId);
  const firmState = firm?.state;
  const docs = db.prepare(
    `SELECT d.id, d.documentType, d.documentNumber, d.documentDate, d.partyId, d.partyName,
            d.stateOfSupply, d.gstPlaceOfSupply, d.gstSupplyTreatment, d.gstReverseCharge,
            d.gstClassificationReviewed, d.gstLutBondNumber, d.gstLutBondDate,
            d.subtotal, d.discountAmount, d.taxAmount, d.total, p.gstin as partyGstin
     FROM documents d LEFT JOIN parties p ON p.id = d.partyId
     WHERE d.firmId = ? AND d.documentType IN ('sale_invoice','sale_return') AND d.isDeleted = 0
       AND d.status NOT IN ('cancelled','draft') AND d.documentDate BETWEEN ? AND ?
     ORDER BY d.documentDate ASC, d.documentNumber ASC`
  ).all(firmId, startDate, endDate) as any[];

  const b2b: any[] = [], b2cLarge: any[] = [], b2cSmall: any[] = [];
  const exports: any[] = [], sez: any[] = [], creditNotes: any[] = [];
  const nilRatedSupplies: any[] = [], reviewRequired: any[] = [];
  const b2cLargeIds = new Set<string>();
  const round2 = (value: number) => +(Number(value || 0).toFixed(2));
  const zero = () => ({ taxableValue: 0, igst: 0, cgst: 0, sgst: 0, cess: 0, totalValue: 0 });
  const add = (target: any, value: any) => {
    for (const key of ['taxableValue','igst','cgst','sgst','cess','totalValue']) target[key] = round2(target[key] + (value[key] || 0));
  };
  const amountFor = (d: any) => {
    const sign = d.documentType === 'sale_return' ? -1 : 1;
    const taxableValue = round2((Number(d.subtotal || 0) - Number(d.discountAmount || 0)) * sign);
    const tax = round2(Number(d.taxAmount || 0) * sign);
    const place = d.gstPlaceOfSupply || d.stateOfSupply || '';
    const interstate = isInterstate(place, firmState);
    return { taxableValue, igst: interstate ? tax : 0, cgst: interstate ? 0 : round2(tax / 2),
      sgst: interstate ? 0 : round2(tax / 2), cess: 0, totalValue: round2(Number(d.total || 0) * sign), interstate };
  };

  for (const d of docs) {
    const treatment = String(d.gstSupplyTreatment || 'unclassified');
    const classification = classifyGstTransaction({
      documentType: d.documentType, partyGstin: d.partyGstin || '',
      stateOfSupply: d.gstPlaceOfSupply || d.stateOfSupply || '', supplierState: firmState || '',
      taxRate: null, hsnCode: null, supplyTreatment: d.gstSupplyTreatment || null,
      reverseCharge: Number(d.gstReverseCharge || 0) === 1,
      classificationReviewed: Number(d.gstClassificationReviewed || 0) === 1,
    });
    const amounts = amountFor(d);
    const row = {
      documentId: d.id, documentNumber: d.documentNumber, documentDate: d.documentDate,
      partyName: d.partyName, partyGstin: d.partyGstin || '', placeOfSupply: d.gstPlaceOfSupply || d.stateOfSupply || '',
      interstate: amounts.interstate, taxableValue: amounts.taxableValue, igst: amounts.igst,
      cgst: amounts.cgst, sgst: amounts.sgst, cess: 0, invoiceValue: amounts.totalValue,
      gstTreatment: treatment, gstClassification: classification,
      lutBondNumber: d.gstLutBondNumber || '', lutBondDate: d.gstLutBondDate || '',
    };
    if (classification.requiresReview) reviewRequired.push({ ...row, reviewReasons: classification.reviewReasons });
    if (d.documentType === 'sale_return') { creditNotes.push(row); continue; }
    if (treatment === 'export' || treatment === 'zero_rated') { exports.push(row); continue; }
    if (treatment === 'sez_with_payment' || treatment === 'sez_without_payment') { sez.push(row); continue; }
    if (treatment === 'exempt' || treatment === 'nil_rated' || treatment === 'non_gst' || treatment === 'tax_free') { nilRatedSupplies.push(row); continue; }
    if (treatment === 'reverse_charge' || Number(d.gstReverseCharge || 0) === 1) { reviewRequired.push({ ...row, reviewReasons: ['Outward reverse-charge transaction needs recipient-liability review.'] }); continue; }
    if (d.partyGstin) { b2b.push(row); continue; }
    if (amounts.interstate && Number(d.total || 0) > B2C_LARGE_THRESHOLD) {
      b2cLarge.push(row); b2cLargeIds.add(d.id); continue;
    }
  }

  // Table 7 / 8 / 12 are item/rate based: a single invoice may contain multiple HSNs and GST rates.
  const items = db.prepare(
    `SELECT di.hsnCode, di.name, di.unit, di.quantity, di.taxRate, di.taxAmount, di.amount,
            d.id as documentId, d.documentType, d.stateOfSupply, d.gstPlaceOfSupply,
            COALESCE(di.gstSupplyTreatment,d.gstSupplyTreatment) AS gstSupplyTreatment, d.gstReverseCharge, d.partyId, d.total as invoiceTotal,
            p.gstin as partyGstin
     FROM document_items di JOIN documents d ON d.id = di.documentId
     LEFT JOIN parties p ON p.id = d.partyId
     WHERE d.firmId = ? AND d.documentType IN ('sale_invoice','sale_return') AND d.isDeleted = 0
       AND d.status NOT IN ('cancelled','draft') AND d.documentDate BETWEEN ? AND ?`
  ).all(firmId, startDate, endDate) as any[];
  const hsnMap = new Map<string, any>(), b2cMap = new Map<string, any>(), nilMap = new Map<string, any>();
  for (const it of items) {
    const sign = it.documentType === 'sale_return' ? -1 : 1;
    const treatment = String(it.gstSupplyTreatment || 'unclassified');
    const taxableValue = round2((Number(it.amount || 0) - Number(it.taxAmount || 0)) * sign);
    const taxAmount = round2(Number(it.taxAmount || 0) * sign);
    const interstate = isInterstate(it.gstPlaceOfSupply || it.stateOfSupply, firmState);
    const taxParts = { igst: interstate ? taxAmount : 0, cgst: interstate ? 0 : round2(taxAmount / 2), sgst: interstate ? 0 : round2(taxAmount / 2) };
    const hKey = `${it.hsnCode || 'N/A'}|${it.taxRate || 0}|${it.unit || ''}|${treatment}`;
    const h = hsnMap.get(hKey) || { hsnCode: it.hsnCode || 'N/A', description: it.name, unit: it.unit || '',
      taxRate: Number(it.taxRate || 0), gstTreatment: treatment, quantity: 0, taxableValue: 0,
      igst: 0, cgst: 0, sgst: 0, cess: 0, totalValue: 0 };
    h.quantity += Number(it.quantity || 0) * sign;
    h.taxableValue += taxableValue; h.igst += taxParts.igst; h.cgst += taxParts.cgst; h.sgst += taxParts.sgst;
    h.totalValue += taxableValue + taxAmount; hsnMap.set(hKey, h);

    if (it.documentType === 'sale_return') continue;
    if (treatment === 'exempt' || treatment === 'nil_rated' || treatment === 'non_gst' || treatment === 'tax_free') {
      const key = treatment;
      const row = nilMap.get(key) || { gstTreatment: treatment, taxableValue: 0, invoiceCount: 0 };
      row.taxableValue += taxableValue; nilMap.set(key, row); continue;
    }
    if (treatment === 'deemed_export' || treatment === 'stock_transfer') { reviewRequired.push({ ...it, reviewReasons: [treatment === 'deemed_export' ? 'Deemed export requires notified-goods and supporting-document verification before statutory reporting.' : 'Stock transfer tax treatment depends on whether the locations are distinct persons/registrations.'] }); continue; }
    if (treatment !== 'taxable' && treatment !== 'unclassified') continue;
    if (!it.partyGstin && !b2cLargeIds.has(it.documentId)) {
      const key = `${it.gstPlaceOfSupply || it.stateOfSupply || 'Unknown'}|${Number(it.taxRate || 0)}|${interstate ? 'IGST' : 'CGST_SGST'}`;
      const row = b2cMap.get(key) || { placeOfSupply: it.gstPlaceOfSupply || it.stateOfSupply || 'Unknown',
        taxRate: Number(it.taxRate || 0), taxableValue: 0, igst: 0, cgst: 0, sgst: 0, cess: 0 };
      row.taxableValue += taxableValue; row.igst += taxParts.igst; row.cgst += taxParts.cgst; row.sgst += taxParts.sgst;
      b2cMap.set(key, row);
    }
  }
  for (const row of b2cMap.values()) b2cSmall.push(Object.fromEntries(Object.entries(row).map(([k,v]) => [k, typeof v === 'number' ? round2(v) : v])));
  for (const row of nilMap.values()) nilRatedSupplies.push({ ...row, taxableValue: round2(row.taxableValue) });
  const hsnSummary = Array.from(hsnMap.values()).map(row => Object.fromEntries(Object.entries(row).map(([k,v]) => [k, typeof v === 'number' ? round2(v) : v])));

  const totals = zero(), creditTotals = zero();
  for (const row of [...b2b, ...b2cLarge, ...b2cSmall, ...exports, ...sez]) add(totals, row);
  for (const row of creditNotes) add(creditTotals, row);
  const docTypeSummary = [
    { documentType: 'Invoices for outward supply', count: docs.filter(d => d.documentType === 'sale_invoice').length },
    { documentType: 'Credit notes', count: docs.filter(d => d.documentType === 'sale_return').length },
  ];
  return {
    firm: { name: firm?.legalName || firm?.name, gstin: firm?.gstin, state: firm?.state },
    period: { startDate, endDate },
    summary: {
      totalInvoices: docs.filter(d => d.documentType === 'sale_invoice').length,
      taxableValue: round2(totals.taxableValue), igst: round2(totals.igst), cgst: round2(totals.cgst),
      sgst: round2(totals.sgst), totalTax: round2(totals.igst + totals.cgst + totals.sgst),
      creditNoteValue: round2(creditTotals.taxableValue), creditNoteTax: round2(creditTotals.igst + creditTotals.cgst + creditTotals.sgst),
      exportInvoices: exports.length, sezInvoices: sez.length, reviewRequiredCount: reviewRequired.length,
    },
    b2b, b2cLarge, b2cSmall, exports, sez, creditNotes, nilRatedSupplies, hsnSummary,
    documentSummary: docTypeSummary, reviewRequired,
    notes: [
      'GSTR-1 working data is grouped by invoice and item tax rate; verify recipient GSTIN, place of supply, HSN/SAC and tax treatment before filing.',
      'Export and SEZ transactions are separated using the saved transaction treatment; LUT/Bond details are included where recorded.',
      'Nil-rated, exempt and non-GST supplies are shown separately and are not inferred from a zero tax amount.',
      'Amendment and previous-period amendment tracking is not fully implemented in this working report; reconcile amendments against the GST portal before filing.',
      'This report is a books-based working export, not a GSTN filing or certification.',
    ],
  };
}

// ── GSTR-3B : Summary return (outward tax vs input tax credit) ─────────────
export function computeGstr3b(firmId: string, startDate: string, endDate: string) {
  const firm = firmInfo(firmId);
  const firmState = firm?.state;
  const rows = db.prepare(
    `SELECT d.documentType, d.stateOfSupply, d.gstPlaceOfSupply, d.gstSupplyTreatment,
            d.gstReverseCharge, d.subtotal, d.discountAmount, d.taxAmount, d.total
     FROM documents d WHERE d.firmId = ?
       AND d.documentType IN ('sale_invoice','sale_return','purchase_invoice','purchase_return')
       AND d.isDeleted = 0 AND d.status NOT IN ('cancelled','draft')
       AND d.documentDate BETWEEN ? AND ?`
  ).all(firmId, startDate, endDate) as any[];

  const outwardSupplies = emptyGstAmounts();       // GSTR-3B 3.1(a)
  const zeroRatedSupplies = emptyGstAmounts();     // GSTR-3B 3.1(b)
  const exemptNilSupplies = emptyGstAmounts();     // GSTR-3B 3.1(c)
  const reverseChargeLiability = emptyGstAmounts();// GSTR-3B 3.1(d), inward RCM
  const nonGstSupplies = emptyGstAmounts();        // GSTR-3B 3.1(e)
  const eligibleInputTaxSummary = emptyGstAmounts();
  const inputTaxUnderReverseCharge = emptyGstAmounts();
  const unclassified = { outwardDocuments: 0, inwardDocuments: 0, taxableValue: 0, tax: 0 };

  for (const row of rows) {
    const outward = row.documentType === 'sale_invoice' || row.documentType === 'sale_return';
    const bucket = gstBucket(row);
    const amounts = calculateGstAmounts(row, firmState);
    if (bucket === 'unclassified') {
      if (outward) {
        unclassified.outwardDocuments++;
        // Legacy invoices are retained in taxable totals for backward compatibility.
        addGstAmounts(outwardSupplies, amounts);
      } else {
        unclassified.inwardDocuments++;
        addGstAmounts(eligibleInputTaxSummary, amounts);
      }
      unclassified.taxableValue = +(unclassified.taxableValue + amounts.taxableValue).toFixed(2);
      unclassified.tax = +(unclassified.tax + amounts.totalTax).toFixed(2);
      continue;
    }

    if (outward) {
      if (bucket === 'taxable') addGstAmounts(outwardSupplies, amounts);
      else if (bucket === 'zeroRated') addGstAmounts(zeroRatedSupplies, amounts);
      else if (bucket === 'exemptNil') addGstAmounts(exemptNilSupplies, amounts);
      else if (bucket === 'nonGst') addGstAmounts(nonGstSupplies, amounts);
      // Outward reverse-charge marker is surfaced for review, not treated as tax payable by supplier.
      else if (bucket === 'reverseCharge') addGstAmounts(exemptNilSupplies, { ...amounts, igst: 0, cgst: 0, sgst: 0, totalTax: 0 });
    } else {
      if (bucket === 'reverseCharge') { addGstAmounts(reverseChargeLiability, amounts); addGstAmounts(inputTaxUnderReverseCharge, amounts); }
      else if (bucket === 'taxable' || bucket === 'zeroRated') addGstAmounts(eligibleInputTaxSummary, amounts);
      // Exempt, nil-rated and non-GST purchases do not enter the ITC summary.
    }
  }

  // Apply documented, reason-coded ITC reversals/reclaims for this firm and period.
  // RCM input tax is intentionally excluded until payment and eligibility are confirmed.
  const itcAdjustments = db.prepare(
    `SELECT id, adjustmentDate, adjustmentType, reasonCode, description, igst, cgst, sgst, cess, referenceNumber
     FROM gst_itc_adjustments WHERE firmId=? AND adjustmentDate BETWEEN ? AND ?
     ORDER BY adjustmentDate, createdAt`
  ).all(firmId, startDate, endDate) as any[];
  const emptyHeads = () => ({ igst: 0, cgst: 0, sgst: 0, cess: 0 });
  const itcReversal = emptyHeads();
  const itcReclaim = emptyHeads();
  for (const adjustment of itcAdjustments) {
    const target = adjustment.adjustmentType === 'reversal' ? itcReversal : itcReclaim;
    for (const head of ['igst', 'cgst', 'sgst', 'cess'] as const) {
      target[head] = +(target[head] + Math.max(0, Number(adjustment[head] || 0))).toFixed(2);
    }
  }
  const itcBeforeAdjustments = {
    igst: eligibleInputTaxSummary.igst, cgst: eligibleInputTaxSummary.cgst,
    sgst: eligibleInputTaxSummary.sgst, cess: 0,
  };
  const { adjusted: adjustedItc, excessReversal: itcAdjustmentExcess } =
    applyGstItcAdjustments(itcBeforeAdjustments, itcReversal, itcReclaim);

  // ITC utilisation working in statutory sequence. RCM liability is excluded
  // from ITC set-off and remains a cash-payment liability; RCM credit is not
  // claimed automatically. Cross-utilisation between CGST and SGST is prohibited.
  const itcResult = utiliseGstItc(
    { igst: outwardSupplies.igst + zeroRatedSupplies.igst, cgst: outwardSupplies.cgst + zeroRatedSupplies.cgst, sgst: outwardSupplies.sgst + zeroRatedSupplies.sgst },
    adjustedItc
  );
  const { liability, unutilisedCredit: credit, utilisation } = itcResult;
  const netPayable = liability;

  return {
    firm: { name: firm?.legalName || firm?.name, gstin: firm?.gstin, state: firm?.state },
    period: { startDate, endDate },
    outwardSupplies,
    zeroRatedSupplies,
    exemptNilSupplies,
    reverseChargeLiability,
    nonGstSupplies,
    itc: { ...adjustedItc, taxableValue: eligibleInputTaxSummary.taxableValue },
    itcBeforeAdjustments,
    inputTaxUnderReverseCharge,
    unclassified,
    netTaxPayable: netPayable,
    itcUtilisation: utilisation,
    itcReversal: { totals: itcReversal, reasonWise: itcAdjustments.filter(a=>a.adjustmentType==='reversal') },
    itcReclaim: { totals: itcReclaim, reasonWise: itcAdjustments.filter(a=>a.adjustmentType==='reclaim') },
    itcAdjustmentExcess,
    unutilisedItc: credit,
    rcmCashLiability: { igst: reverseChargeLiability.igst, cgst: reverseChargeLiability.cgst, sgst: reverseChargeLiability.sgst },
    notes: [
      'Legacy transactions without an explicit GST treatment remain in taxable totals and are separately counted as unclassified for review.',
      'Purchase-register tax is a provisional ITC working amount only. Supplier GSTIN, valid tax invoice, receipt of supply, payment conditions, blocked-credit rules and portal matching require separate eligibility review before filing.',
      'Reverse-charge input tax is not auto-claimed as ITC; confirm tax payment and eligibility before claiming.',
      'ITC utilisation follows IGST credit first against IGST, CGST and SGST; CGST/SGST credits are restricted to their own head then IGST. Verify eligibility and statutory exceptions before filing.',
      'Amendment tracking, filed-return status, challan/payment ledger and some statutory adjustments are not fully integrated; reconcile them against the GST portal before filing.',
      'This working summary is not a GSTN filing or certification.'
    ],
  };
}


export function computeGstr2(firmId: string, startDate: string, endDate: string) {
 const rows=db.prepare(`SELECT d.id documentId,d.documentNumber,d.documentDate,d.documentType,d.partyName,p.gstin partyGstin,d.stateOfSupply,d.gstPlaceOfSupply,d.subtotal,d.discountAmount,d.taxAmount,d.total FROM documents d LEFT JOIN parties p ON p.id=d.partyId WHERE d.firmId=? AND d.documentType IN ('purchase_invoice','purchase_return') AND d.isDeleted=0 AND d.status NOT IN ('cancelled','draft') AND d.documentDate BETWEEN ? AND ? ORDER BY d.documentDate,d.documentNumber`).all(firmId,startDate,endDate) as any[];
 const lineRows=db.prepare(`SELECT di.documentId,di.name,di.hsnCode,di.quantity,di.unit,di.taxRate,di.taxAmount,di.amount,di.gstTaxCategory,COALESCE(di.gstSupplyTreatment,'unclassified') gstSupplyTreatment FROM document_items di JOIN documents d ON d.id=di.documentId WHERE d.firmId=? AND d.documentType IN ('purchase_invoice','purchase_return') AND d.isDeleted=0 AND d.status NOT IN ('cancelled','draft') AND d.documentDate BETWEEN ? AND ? ORDER BY d.documentDate,d.documentNumber,di.createdAt`).all(firmId,startDate,endDate) as any[];
 const linesByDocument=new Map<string,any[]>(); for(const line of lineRows){const list=linesByDocument.get(String(line.documentId))||[];list.push({...line,taxableValue:+((Number(line.amount||0)-Number(line.taxAmount||0)).toFixed(2)),taxAmount:Number(line.taxAmount||0)});linesByDocument.set(String(line.documentId),list);}
 return rows.map(r=>({documentId:r.documentId,documentNumber:r.documentNumber,documentDate:r.documentDate,documentType:r.documentType,supplier:r.partyName,supplierGstin:r.partyGstin||'',placeOfSupply:r.gstPlaceOfSupply||r.stateOfSupply||'',taxableValue:+((Number(r.subtotal||0)-Number(r.discountAmount||0)).toFixed(2)),tax:+Number(r.taxAmount||0).toFixed(2),invoiceValue:+Number(r.total||0).toFixed(2),items:linesByDocument.get(String(r.documentId))||[],status:'Book Entry'}));
}

const gstInvoiceKey = (value: any) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=\d)/, '');
const gstMoney = (value: any) => Math.round(Number(value || 0) * 100) / 100;
export function computeGstReconciliation(firmId: string, startDate: string, endDate: string, source: '2A'|'2B') {
 const books=computeGstr2(firmId,startDate,endDate).filter(r=>r.documentType==='purchase_invoice');
 const sourceTable = source === '2A' ? 'gst_2a_entries' : 'gst_2b_entries';
 const importedRows=db.prepare(`SELECT * FROM ${sourceTable} WHERE firmId=? AND invoiceDate BETWEEN ? AND ? ORDER BY invoiceDate,invoiceNumber`).all(firmId,startDate,endDate) as any[];
 const external=importedRows.filter(r=>String(r.documentType||'invoice')==='invoice');
 const portalCreditDebitNotes=importedRows.filter(r=>String(r.documentType||'invoice')!=='invoice');
 const byKey=new Map<string,any[]>();
 for(const row of external){const key=`${gstInvoiceKey(row.supplierGstin)}|${gstInvoiceKey(row.invoiceNumber)}|${String(row.invoiceDate||'').slice(0,10)}`;const list=byKey.get(key)||[];list.push(row);byKey.set(key,list);}
 const used=new Set<string>(); const matched:any[]=[], mismatched:any[]=[], booksOnly:any[]=[];
 for(const book of books){
  const key=`${gstInvoiceKey(book.supplierGstin)}|${gstInvoiceKey(book.documentNumber)}|${String(book.documentDate||'').slice(0,10)}`;
  const candidate=(byKey.get(key)||[]).find(r=>!used.has(r.id));
  if(!candidate){booksOnly.push({...book,matchStatus:'Books only',differenceReason:`Invoice not found in imported GSTR-${source} data`});continue;}
  used.add(candidate.id);
  const differences={taxableValue:gstMoney(book.taxableValue-candidate.taxableValue),tax:gstMoney(book.tax-(Number(candidate.igst||0)+Number(candidate.cgst||0)+Number(candidate.sgst||0)+Number(candidate.cess||0))),invoiceValue:gstMoney(book.invoiceValue-candidate.invoiceValue)};
  const fields=Object.entries(differences).filter(([,v])=>Math.abs(Number(v))>1).map(([k])=>k);
  const row={...book,gstrPortal:{source,supplierGstin:candidate.supplierGstin,supplierName:candidate.supplierName,invoiceNumber:candidate.invoiceNumber,invoiceDate:candidate.invoiceDate,taxableValue:Number(candidate.taxableValue||0),igst:Number(candidate.igst||0),cgst:Number(candidate.cgst||0),sgst:Number(candidate.sgst||0),cess:Number(candidate.cess||0),invoiceValue:Number(candidate.invoiceValue||0)},differences,matchStatus:fields.length?'Mismatch':'Matched',differenceReason:fields.length?`Difference above ₹1 in: ${fields.join(', ')}`:''};
  (fields.length?mismatched:matched).push(row);
 }
 const portalOnly=external.filter(r=>!used.has(r.id)).map(r=>({supplierGstin:r.supplierGstin,supplier:r.supplierName||'',documentNumber:r.invoiceNumber,documentDate:r.invoiceDate,taxableValue:Number(r.taxableValue||0),tax:Number(r.igst||0)+Number(r.cgst||0)+Number(r.sgst||0)+Number(r.cess||0),invoiceValue:Number(r.invoiceValue||0),matchStatus:source === '2B' ? '2B only' : '2A only',differenceReason:'Invoice not found in BizzPro purchase register'}));
 const totalTax=(r:any)=>gstMoney(Number(r.igst||0)+Number(r.cgst||0)+Number(r.sgst||0)+Number(r.cess||0));
 return {source:`GSTR-${source}`,period:{startDate,endDate},importedPortalCount:external.length,bookPurchaseCount:books.length,summary:{matched:matched.length,mismatched:mismatched.length,booksOnly:booksOnly.length,portalOnly:portalOnly.length,potentialItcTax:gstMoney(external.reduce((s,r)=>s+totalTax(r),0)),matchedTax:gstMoney(matched.reduce((s,r)=>s+Number(r.gstrPortal.igst||0)+Number(r.gstrPortal.cgst||0)+Number(r.gstrPortal.sgst||0)+Number(r.gstrPortal.cess||0),0))},matched,mismatched,booksOnly,portalOnly,purchaseReturns:computeGstr2(firmId,startDate,endDate).filter(r=>r.documentType==='purchase_return'),portalCreditDebitNotes:portalCreditDebitNotes.map(r=>({documentType:r.documentType,originalInvoiceNumber:r.originalInvoiceNumber||null,supplierGstin:r.supplierGstin,documentNumber:r.invoiceNumber,documentDate:r.invoiceDate,taxableValue:Number(r.taxableValue||0),tax:Number(r.igst||0)+Number(r.cgst||0)+Number(r.sgst||0)+Number(r.cess||0),invoiceValue:Number(r.invoiceValue||0),matchStatus:r.originalInvoiceNumber?'Original invoice reference supplied - verify linkage':'Original invoice reference missing'})),importHistory:db.prepare('SELECT id,source,sourceFile,importedAt,rowCount FROM gst_import_history WHERE firmId=? AND source=? AND taxPeriod BETWEEN ? AND ? ORDER BY importedAt DESC').all(firmId,source,startDate.slice(0,7),endDate.slice(0,7)),notes:external.length?['Invoice matching uses supplier GSTIN + invoice number + invoice date.','Differences greater than ₹1 in taxable value, total tax or invoice value are flagged.','Credit/debit notes are listed separately with original-invoice references where supplied; link and tax-period treatment must be verified before claiming ITC. Previous imports are retained as snapshots.']:[`No GSTR-${source} data has been imported for this period. Import the GST portal GSTR-${source} Excel/CSV file to calculate matching results.`,'No ITC is treated as eligible solely because an invoice appears in GSTR-2B.']};
}
export function computeGstr9(firmId:string,startDate:string,endDate:string){
 const one=computeGstr1(firmId,startDate,endDate); const two=computeGstr2(firmId,startDate,endDate);
 const three=computeGstr3b(firmId,startDate,endDate);
 const sum=(key:string)=>two.reduce((a:any,r:any)=>a+Number((r as any)[key]||0),0);
 const outward=one.summary; const inwardTaxable=+sum('taxableValue').toFixed(2); const inwardTax=+sum('tax').toFixed(2);
 const available=(values:any,source:string)=>({values,source,editable:true,requiresPortalTieOut:true});
 const pending=(reason:string)=>({values:null,source:reason,editable:true,requiresPortalTieOut:true,completion:'SOURCE_DATA_REQUIRED'});
 const tables=[
  {tableNo:'4A-4N',title:'Details of advances, inward and outward supplies on which tax is payable',...available({B2B:one.b2b, B2CL:one.b2cLarge, B2CS:one.b2cSmall, exports:one.exports, sez:one.sez, creditNotes:one.creditNotes, taxableValue:outward.taxableValue,igst:outward.igst,cgst:outward.cgst,sgst:outward.sgst,totalTax:outward.totalTax},'BizzPro sales register / GSTR-1 working data')},
  {tableNo:'5A-5F',title:'Details of outward supplies on which tax is not payable',...available({zeroRated:one.exports, sezWithoutPayment:one.sez.filter((r:any)=>r.gstTreatment==='sez_without_payment'), nilRatedExemptNonGst:one.nilRatedSupplies},'BizzPro sales register; verify classification and LUT/Bond')},
  {tableNo:'6A-6O',title:'Details of ITC availed during the financial year',...available({eligibleItc:three.itc, itcBeforeAdjustments:three.itcBeforeAdjustments, inputTaxUnderReverseCharge:three.inputTaxUnderReverseCharge},'BizzPro purchase register and recorded ITC; eligibility review required')},
  {tableNo:'7A-7H',title:'Details of ITC reversed and ineligible ITC',...available({reasonWiseReversals:three.itcReversal?.reasonWise||[], reasonWiseReclaims:three.itcReclaim?.reasonWise||[], reversalTotals:three.itcReversal?.totals||null, reclaimTotals:three.itcReclaim?.totals||null, excessReversal:three.itcAdjustmentExcess},'BizzPro reason-coded ITC adjustment ledger; Rule 42/43 and blocked-credit data must be recorded')},
  {tableNo:'8A-8K',title:'Other ITC related information and reconciliation',...available({booksPurchaseTaxableValue:inwardTaxable,booksPurchaseTax:inwardTax,booksPurchaseInvoices:two.length,portalTable8A:null,unmatchedPurchaseInvoices:null},'Books values from BizzPro; portal auto-populated Table 8A and remaining portal values must be entered/reconciled')},
  {tableNo:'9',title:'Details of tax paid as declared in returns filed during the financial year',...available({workingLiability:three.netTaxPayable,rcmCashLiability:three.rcmCashLiability,cashPaid:null,itcPaid:null,interestPaid:null,lateFeePaid:null},'BizzPro working liability; actual cash/credit ledger and filed returns required')},
  {tableNo:'10-14',title:'Previous financial year transactions reported in current financial year',...pending('Previous-year amendment and subsequent-period reporting history is not fully stored')},
  {tableNo:'15',title:'Particulars of demands and refunds',...pending('GST portal demand, refund and order records are required')},
  {tableNo:'16',title:'Details of supplies received from composition taxpayers, deemed supply and goods sent on approval',...pending('Supplier composition status, deemed-supply and approval movement data are required')},
  {tableNo:'17',title:'HSN-wise summary of outward supplies',...available({hsnSummary:one.hsnSummary},'BizzPro invoice item lines / HSN summary')},
  {tableNo:'18',title:'HSN-wise summary of inward supplies',...pending('Purchase item-level HSN/tax-rate mapping is not fully represented in current purchase report query')},
  {tableNo:'19',title:'Late fee payable and paid',...pending('Actual return filing dates and portal late-fee ledger are required')},
 ];
 const incompleteTables=tables.filter((t:any)=>t.completion==='SOURCE_DATA_REQUIRED'||JSON.stringify(t.values).includes('null')).map((t:any)=>t.tableNo);
 return {firm:one.firm,period:{startDate,endDate},financialYear:startDate.slice(0,4)+'-'+(Number(startDate.slice(0,4))+1),tables,summary:{outward:{taxableValue:outward.taxableValue,totalTax:outward.totalTax,invoices:outward.totalInvoices},inward:{taxableValue:inwardTaxable,totalTax:inwardTax,invoices:two.length},creditNotes:{taxableValue:outward.creditNoteValue,totalTax:outward.creditNoteTax}},completionStatus:incompleteTables.length?'WORKING_DRAFT_SOURCE_DATA_REQUIRED':'WORKING_DRAFT_REQUIRES_PORTAL_TIE_OUT',incompleteTables,note:'Table-wise annual return working schedule. Portal-populated/ledger-dependent figures are intentionally not invented. Reconcile with filed GSTR-1, GSTR-3B, GSTR-2B and GST portal before filing; this is not GSTN-ready JSON.'};
}

export function computeCompositionReturns(firmId:string,startDate:string,endDate:string){
 const firm=firmInfo(firmId);
 const q=(types:string[])=>db.prepare(`SELECT documentType,COALESCE(SUM(subtotal),0) subtotal,COALESCE(SUM(discountAmount),0) discount,COALESCE(SUM(total),0) total,COUNT(*) count FROM documents WHERE firmId=? AND documentType IN (${types.map(()=>'?').join(',')}) AND isDeleted=0 AND status NOT IN ('cancelled','draft') AND documentDate BETWEEN ? AND ? GROUP BY documentType`).all(firmId,...types,startDate,endDate) as any[];
 const rows=q(['sale_invoice','sale_return']);
 const inv=rows.find(r=>r.documentType==='sale_invoice')||{}; const ret=rows.find(r=>r.documentType==='sale_return')||{};
 const gross=Math.max(0,(inv.subtotal||0)-(inv.discount||0));
 const returns=Math.max(0,(ret.subtotal||0)-(ret.discount||0));
 const netTurnover=+(gross-returns).toFixed(2);
 const taxpayerCategory=String((firm as any)?.gstType||'composition');
 const rateRow=db.prepare(`SELECT rate,sourceReference FROM gst_composition_rates WHERE firmId=? AND effectiveFrom<=? AND (effectiveTo IS NULL OR effectiveTo>=?) AND (taxpayerCategory=? OR taxpayerCategory='all') AND supplyType='outward' ORDER BY CASE WHEN taxpayerCategory=? THEN 0 ELSE 1 END,effectiveFrom DESC LIMIT 1`).get(firmId,startDate,endDate,taxpayerCategory,taxpayerCategory) as any;
 const rate=rateRow?Number(rateRow.rate):null;
 const tax=rate===null?null:+(netTurnover*rate/100).toFixed(2);
 return {firm:{name:firm?.legalName||firm?.name,gstin:firm?.gstin,state:firm?.state,gstType:firm?.gstType||'composition'},period:{startDate,endDate},grossOutwardTurnover:+gross.toFixed(2),creditNoteTurnover:+returns.toFixed(2),netTurnover,compositionTaxRate:rate,compositionTaxPayable:tax,compositionRateSource:rateRow?.sourceReference||null,compositionRateConfigured:rate!==null,outwardInvoices:Number(inv.count||0),creditNoteCount:Number(ret.count||0),note:rate===null?'Composition rate is not configured for this firm/category and effective period. Configure the applicable rate from current official rules; tax is intentionally not estimated.':'Working composition summary from books using the firm effective-dated configured rate. Verify applicability before filing.'};
}

export function computeGstr4(firmId:string,startDate:string,endDate:string){ const r=computeCompositionReturns(firmId,startDate,endDate); return {period:r.period,firm:r.firm,summary:{netTurnover:r.netTurnover,compositionTaxRate:r.compositionTaxRate,compositionTaxPayable:r.compositionTaxPayable},sales:{taxableValue:r.netTurnover,tax:r.compositionTaxPayable,invoices:r.outwardInvoices},purchases:{taxableValue:0,tax:0,invoices:0},note:r.note}; }



