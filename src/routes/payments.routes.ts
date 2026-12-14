import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../lib/db';
import { recalcDocumentStatus, applyFunds } from '../lib/ledger';

const router = Router();
function paymentDateLocked(firmId:string,date:string){try{return db.prepare(`SELECT lockDate,note FROM utility_transaction_locks WHERE firmId=? AND lockDate>=? AND lockType IN ('ALL','PAYMENT') ORDER BY lockDate ASC LIMIT 1`).get(firmId,date) as any;}catch{return null;}}

router.get('/', (req: Request, res: Response) => {
  try {
    const { firmId, type, partyId } = req.query;
    if (!firmId) return res.status(400).json({ error: 'firmId required' });
    let q = 'SELECT * FROM payments WHERE firmId = ? AND COALESCE(isDeleted,0) = 0';
    const p: any[] = [firmId];
    if (type) { q += ' AND type = ?'; p.push(type); }
    if (partyId) { q += ' AND partyId = ?'; p.push(partyId); }
    q += ' ORDER BY paymentDate DESC';
    const payments = db.prepare(q).all(p) as any[];
    const allocStmt = db.prepare('SELECT documentId, amount FROM payment_allocations WHERE paymentId = ?');
    for (const pay of payments) {
      pay.allocations = allocStmt.all(pay.id);
      const allocationRows = pay.allocations as any[];
      pay.linkedDocumentNumbers = allocationRows
        .map((a:any) => (db.prepare('SELECT documentNumber FROM documents WHERE id = ? AND firmId = ?').get(a.documentId, firmId) as any)?.documentNumber)
        .filter(Boolean);
      if (pay.linkedDocumentId) {
        pay.linkedDocumentNumber = (db.prepare('SELECT documentNumber FROM documents WHERE id = ? AND firmId = ?').get(pay.linkedDocumentId, firmId) as any)?.documentNumber || null;
      }
    }
    res.json({ success: true, data: payments });
  } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

// Unpaid/partially-paid bills for a party, to drive bill-wise Payment Out / Receipt selection.
router.get('/unpaid-bills', (req: Request, res: Response) => {
  try {
    const { firmId, partyId, partyType } = req.query;
    if (!firmId || !partyId) return res.status(400).json({ error: 'firmId and partyId required' });
    const documentType = partyType === 'supplier' ? 'purchase_invoice' : 'sale_invoice';
    const bills = db.prepare(
      `SELECT id, documentNumber, documentDate, total, paidAmount, balanceAmount, status
       FROM documents
       WHERE firmId = ? AND partyId = ? AND documentType = ? AND isDeleted = 0
         AND status NOT IN ('paid', 'cancelled', 'draft')
       ORDER BY documentDate ASC`
    ).all(firmId, partyId, documentType);
    res.json({ success: true, data: bills });
  } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

// Recycle Bin: soft-deleted payment transactions
router.get('/recycle-bin', (req: Request, res: Response) => {
  try {
    const { firmId, search } = req.query;
    if (!firmId) return res.status(400).json({ error: 'firmId required' });
    let q = `SELECT * FROM payments WHERE firmId=? AND COALESCE(isDeleted,0)=1`;
    const params: any[] = [firmId];
    if (search) { q += ` AND (partyName LIKE ? OR receiptNumber LIKE ? OR type LIKE ?)`; const x=`%${search}%`; params.push(x,x,x); }
    q += ' ORDER BY updatedAt DESC, paymentDate DESC';
    res.json({success:true,data:db.prepare(q).all(params)});
  } catch (err:any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

router.patch('/:id/trash', (req: Request, res: Response) => {
  try {
    const existing:any=db.prepare('SELECT firmId,paymentDate FROM payments WHERE id=? AND firmId=?').get(req.params.id,req.body?.firmId||'');if(!existing)return res.status(404).json({error:'Payment not found'});const lock=paymentDateLocked(String(existing.firmId),String(existing.paymentDate||'').slice(0,10));if(lock)return res.status(423).json({error:`This payment is locked through ${lock.lockDate}.`});const r=db.prepare('UPDATE payments SET isDeleted=1, updatedAt=? WHERE id=? AND firmId=?').run(new Date().toISOString(),req.params.id,req.body?.firmId || '');
    if (!r.changes) return res.status(404).json({error:'Payment not found'});
    res.json({success:true,message:'Payment moved to trash'});
  } catch(err:any){res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });}
});

router.patch('/:id/restore', (req: Request, res: Response) => {
  try {
    const now=new Date().toISOString();
    const payment=db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id) as any;
    if(!payment) return res.status(404).json({error:'Payment not found'});
    if(Number(payment.isDeleted||0)!==1) return res.json({success:true,data:payment});
    const lock=paymentDateLocked(String(payment.firmId),String(payment.paymentDate||'').slice(0,10));if(lock)return res.status(423).json({error:`This payment is locked through ${lock.lockDate} and cannot be restored until it is unlocked.`});
    const run=db.transaction(()=>{
      db.prepare('UPDATE payments SET isDeleted=0, updatedAt=? WHERE id=?').run(now,req.params.id);
      const allocs=db.prepare('SELECT documentId FROM payment_allocations WHERE paymentId=?').all(req.params.id) as any[];
      for(const a of allocs) recalcDocumentStatus(a.documentId,now);
      applyFunds(payment.firmId,payment.paymentMethod,payment.bankId,payment.amount,payment.type==='payment_in'?1:-1,now);
    });
    run();
    res.json({success:true,data:db.prepare('SELECT * FROM payments WHERE id=?').get(req.params.id)});
  } catch(err:any){res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' });}
});

router.get('/:id', (req: Request, res: Response) => {
  try {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id) as any;
    if (!p) return res.status(404).json({ error: 'Payment not found' });
    p.allocations = db.prepare('SELECT documentId, amount FROM payment_allocations WHERE paymentId = ?').all(p.id);
    p.linkedDocumentNumbers = (p.allocations as any[])
      .map((a:any) => (db.prepare('SELECT documentNumber FROM documents WHERE id = ? AND firmId = ?').get(a.documentId, p.firmId) as any)?.documentNumber)
      .filter(Boolean);
    if (p.linkedDocumentId) {
      p.linkedDocumentNumber = (db.prepare('SELECT documentNumber FROM documents WHERE id = ? AND firmId = ?').get(p.linkedDocumentId, p.firmId) as any)?.documentNumber || null;
    }
    res.json({ success: true, data: p });
  } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

// Create a Payment In (Receipt) or Payment Out, optionally allocated bill-wise against
// one or more documents. Unallocated balance is treated as advance/unadjusted.

// POS payment replacement: keeps the previous confirmed payment in the recycle bin,
// reverses its cash/bank effect, and atomically posts the newly edited payment rows.
// POS payments are intentionally unallocated at this stage; the final invoice flow
// handles the bill reconciliation. This prevents duplicate ledger entries while still
// preserving the previous payment version for recovery.
router.post('/replace-pos', (_req: Request, res: Response) => {
  // POS payment details are draft-only. Posting is permitted only inside the
  // atomic invoice creation transaction; stale clients must not create advances.
  return res.status(409).json({ error: 'POS payment details are draft-only. Save the POS invoice to post the payment.' });
});

router.post('/', (req: Request, res: Response) => {
  try {
    const now = new Date().toISOString();
    const id = uuidv4();
    const {
      firmId, type, partyId, partyName, amount, paymentMethod = 'cash', bankId,
      receiptNumber, paymentDate, reference, description, allocations = []
    } = req.body;
    if (!firmId || !type || !partyName || !amount || !paymentDate) {
      return res.status(400).json({ error: 'Required fields missing' });
    }
    if (type !== 'payment_in' && type !== 'payment_out') {
      return res.status(400).json({ error: 'Payment type must be payment_in or payment_out' });
    }
    const paymentLock=paymentDateLocked(String(firmId),String(paymentDate).slice(0,10));if(paymentLock)return res.status(423).json({error:`Payments dated on or before ${paymentLock.lockDate} are locked.${paymentLock.note?` Note: ${paymentLock.note}`:''}`});
    if (String(reference || '').startsWith('POS Payment:') || String(description || '').toLowerCase().includes('pos payment collected before bill creation')) {
      return res.status(409).json({ error: 'POS payment details cannot be posted before the invoice is saved. Save the POS bill to commit its payment.' });
    }
    const paymentAmount = parseFloat(amount);
    if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
      return res.status(400).json({ error: 'Payment amount must be greater than zero' });
    }

    // POS confirmation is idempotent by session reference. A rapid double-click or
    // repeated request must never create a second cash/bank movement.
    const posReference = String(reference || '');
    if (posReference.startsWith('POS Payment:') && partyId) {
      const existing:any = db.prepare(`SELECT * FROM payments WHERE firmId=? AND partyId=? AND reference=? AND type=? AND isDeleted=0 ORDER BY createdAt DESC LIMIT 1`).get(firmId, partyId, posReference, type);
      if (existing) {
        existing.allocations = db.prepare('SELECT documentId, amount FROM payment_allocations WHERE paymentId=?').all(existing.id);
        return res.status(200).json({ success:true, data:existing, idempotent:true });
      }
    }

    // Bill-wise reconciliation is automatic by default. Payment In is matched
    // FIFO against the party's oldest open sales invoices; Payment Out is matched
    // FIFO against the oldest open purchase invoices. Any remainder stays as an
    // unallocated advance, exactly as it would when the user intentionally pays
    // more than the current outstanding bills. Explicit allocations are still
    // respected for future advanced workflows, but normal UI entry needs none.
    let effectiveAllocations = Array.isArray(allocations) ? allocations : [];
    if (effectiveAllocations.length === 0 && partyId) {
      const documentType = type === 'payment_out' ? 'purchase_invoice' : 'sale_invoice';
      const openBills = db.prepare(
        `SELECT id, balanceAmount FROM documents
         WHERE firmId = ? AND partyId = ? AND documentType = ? AND isDeleted = 0
           AND status NOT IN ('paid','cancelled','draft') AND balanceAmount > 0
         ORDER BY documentDate ASC, createdAt ASC`
      ).all(firmId, partyId, documentType) as any[];
      let remaining = paymentAmount;
      effectiveAllocations = [];
      for (const bill of openBills) {
        if (remaining <= 0.004) break;
        const take = Math.min(Number(bill.balanceAmount) || 0, remaining);
        if (take > 0) {
          effectiveAllocations.push({ documentId: bill.id, amount: +take.toFixed(2) });
          remaining = +(remaining - take).toFixed(2);
        }
      }
    }

    const allocTotal = effectiveAllocations.reduce((s: number, a: any) => s + (parseFloat(a.amount) || 0), 0);
    if (allocTotal - paymentAmount > 0.004) {
      return res.status(400).json({ error: 'Allocated amount cannot exceed payment amount' });
    }

    const run = db.transaction(() => {
      db.prepare(`INSERT INTO payments (id, firmId, type, partyId, partyName, amount, paymentMethod, bankId,
          receiptNumber, paymentDate, reference, description, linkedDocumentId, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, firmId, type, partyId, partyName, paymentAmount, paymentMethod, bankId, receiptNumber, paymentDate,
          reference, description, effectiveAllocations[0]?.documentId || null, now, now);

      const insertAlloc = db.prepare('INSERT INTO payment_allocations (id, firmId, paymentId, documentId, amount, createdAt) VALUES (?, ?, ?, ?, ?, ?)');
      for (const a of effectiveAllocations) {
        const allocAmt = parseFloat(a.amount) || 0;
        if (allocAmt <= 0) continue;
        insertAlloc.run(uuidv4(), firmId, id, a.documentId, allocAmt, now);
        recalcDocumentStatus(a.documentId, now);
      }

      // payment_in (Receipt) increases cash/bank; payment_out decreases it.
      applyFunds(firmId, paymentMethod, bankId, paymentAmount, type === 'payment_in' ? 1 : -1, now);
    });
    run();

    const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(id) as any;
    payment.allocations = db.prepare('SELECT documentId, amount FROM payment_allocations WHERE paymentId = ?').all(id);
    res.status(201).json({ success: true, data: payment });
  } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

// Non-financial edit only (financial fields are immutable — delete and re-create to change amount/allocations,
// so cash/bank and bill balances never drift out of sync).
router.put('/:id', (req: Request, res: Response) => {
  try {
    const now = new Date().toISOString();
    const { partyId, partyName, receiptNumber, paymentDate, reference, description } = req.body;
    const existing:any=db.prepare('SELECT firmId,paymentDate FROM payments WHERE id=?').get(req.params.id);if(!existing)return res.status(404).json({error:'Payment not found'});
    const originalLock=paymentDateLocked(String(existing.firmId),String(existing.paymentDate||'').slice(0,10));const targetLock=paymentDateLocked(String(existing.firmId),String(paymentDate||existing.paymentDate).slice(0,10));const locked=originalLock||targetLock;if(locked)return res.status(423).json({error:`This payment is locked through ${locked.lockDate}.`});
    db.prepare('UPDATE payments SET partyId=?, partyName=?, receiptNumber=?, paymentDate=?, reference=?, description=?, updatedAt=? WHERE id=?')
      .run(partyId, partyName, receiptNumber, paymentDate, reference, description, now, req.params.id);
    res.json({ success: true, data: db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id) });
  } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

router.delete('/:id', (req: Request, res: Response) => {
  try {
    const now = new Date().toISOString();
    const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(req.params.id) as any;
    if (!payment) return res.status(404).json({ error: 'Payment not found' });
    const lock=paymentDateLocked(String(payment.firmId),String(payment.paymentDate||'').slice(0,10));if(lock)return res.status(423).json({error:`This payment is locked through ${lock.lockDate}.`});
    if (Number(payment.isDeleted || 0) === 1) return res.json({ success: true, message: 'Payment already in recycle bin' });

    const run = db.transaction(() => {
      const allocs = db.prepare('SELECT documentId FROM payment_allocations WHERE paymentId = ?').all(req.params.id) as any[];
      // Reverse cash/bank movement and soft-delete first. Recalculate linked bills
      // only after deletion so the removed allocation is no longer counted.
      applyFunds(payment.firmId, payment.paymentMethod, payment.bankId, payment.amount, payment.type === 'payment_in' ? -1 : 1, now);
      db.prepare('UPDATE payments SET isDeleted=1, updatedAt=? WHERE id=?').run(now, req.params.id);
      for (const a of allocs) recalcDocumentStatus(a.documentId, now);
    });
    run();

    res.json({ success: true });
  } catch (err: any) { res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.', code: 'INTERNAL_ERROR' }); }
});

export default router;



