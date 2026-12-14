import { Router, Request, Response } from 'express';
import { getNegativeStockAllowed, syncNegativeStockFromRequest } from '../lib/moduleSettings';
import { db } from '../lib/db';

const router = Router();


// Resolve an item barcode for billing. The item master is authoritative for
// barcode identity. Batch barcode is resolved first to the exact batch; master
// item barcode/code remains the fallback for products without a batch barcode.
router.get('/barcode/resolve', (req: Request, res: Response) => {
  try {
    const firmId = String(req.query.firmId || '').trim();
    const barcode = String(req.query.barcode || '').trim();
    if (!firmId) return res.status(400).json({ error: 'firmId is required' });
    if (!barcode) return res.status(400).json({ error: 'barcode is required' });

    const selectedItemId = String(req.query.itemId || '').trim();
    const batchMatch:any = db.prepare(`SELECT i.*,u.shortName AS unitShortName,b.id batchId,b.batchNumber,b.barcode batchBarcode,b.expiryMonth,b.expiryYear,b.mfgDate,b.mrp batchMrp,b.sellingRate batchSellingRate,b.quantity batchQuantity
      FROM inventory_batches b JOIN items i ON i.id=b.itemId LEFT JOIN units u ON u.id=i.unitId
      WHERE b.firmId=? AND lower(trim(COALESCE(b.barcode,'')))=lower(?) AND i.isActive=1 AND (?='' OR i.id=?)
      ORDER BY CASE WHEN b.quantity>0 THEN 0 ELSE 1 END,b.updatedAt DESC LIMIT 1`).get(firmId,barcode,selectedItemId,selectedItemId) as any;
    if(batchMatch){
      return res.json({success:true,data:{item:{...batchMatch,unit:batchMatch.unitShortName||''},batch:{id:batchMatch.batchId,batchNumber:batchMatch.batchNumber,barcode:batchMatch.batchBarcode,expiryMonth:batchMatch.expiryMonth,expiryYear:batchMatch.expiryYear,mfgDate:batchMatch.mfgDate,mrp:batchMatch.batchMrp,sellingRate:batchMatch.batchSellingRate,quantity:batchMatch.batchQuantity},batchCount:1,availableStock:Number(batchMatch.batchQuantity||0),matches:[],ambiguous:false,barcode}});
    }
    const matches:any[] = db.prepare(`
      SELECT i.*, u.shortName AS unitShortName
      FROM items i
      LEFT JOIN units u ON u.id=i.unitId
      WHERE i.firmId=? AND i.isActive=1
        AND (lower(trim(COALESCE(i.barcode,'')))=lower(?) OR lower(trim(COALESCE(i.itemCode,'')))=lower(?) OR lower(trim(COALESCE(i.sku,'')))=lower(?))
        AND (?='' OR i.id=?)
      ORDER BY CASE WHEN lower(trim(COALESCE(i.barcode,'')))=lower(?) THEN 0 ELSE 1 END, i.name COLLATE NOCASE, i.id
    `).all(firmId, barcode, barcode, barcode, selectedItemId, selectedItemId, barcode) as any[];
    if (!matches.length) return res.status(404).json({ error: 'Barcode/item code not found' });

    const candidates = matches.map((item:any) => {
      const batches:any[] = db.prepare(`
        SELECT * FROM inventory_batches
        WHERE firmId=? AND itemId=?
        ORDER BY CASE WHEN quantity>0 THEN 0 ELSE 1 END, updatedAt DESC
      `).all(firmId, item.id) as any[];
      const batch = batches.length === 1 ? batches[0] : null;
      const availableStock = batch ? Number(batch.quantity || 0) : Number(item.currentStock || 0);
      return { item:{...item, unit:item.unitShortName || ''}, batch: batch ? {...batch, barcode:batch.barcode || ''} : null, batchCount:batches.length, availableStock };
    });

    if (!selectedItemId && candidates.length > 1) {
      return res.json({ success:true, data:{ matches:candidates.map(x=>({...x.item, availableStock:x.availableStock, batchCount:x.batchCount})), ambiguous:true, barcode } });
    }
    const selected = candidates[0];
    res.json({ success:true, data:{ ...selected, matches:candidates.map(x=>({...x.item, availableStock:x.availableStock, batchCount:x.batchCount})), ambiguous:false } });
  } catch (err:any) {
    res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.' });
  }
});

/**
 * Lightweight authoritative pre-check used by the Billing screen before a NEW
 * sales transaction is posted. Document PUT has its own atomic stock validation
 * after reversing the old transaction, so edits intentionally do not call this
 * route from the frontend.
 */
router.post('/validate-document', (req: Request, res: Response) => {
  try {
    const firmId = String(req.body?.firmId || '').trim();
    const documentType = String(req.body?.documentType || '').trim();
    const items = Array.isArray(req.body?.items) ? req.body.items : [];

    if (!firmId) return res.status(400).json({ error: 'Company/Firm is required' });

    const stockDecreaseTypes = new Set(['sale_invoice','sale_order','delivery_challan']);
    if (!stockDecreaseTypes.has(documentType)) {
      return res.json({ success:true, data:{valid:true} });
    }

    // Authoritative firm-wide negative-stock policy. This pre-check is called
    // immediately before NEW sale posting from the Billing UI. It must use the
    // same backend setting as the final /documents transaction; otherwise the
    // UI can report "Insufficient stock" even when Negative Stock Billing is
    // enabled. The final document route repeats the policy check atomically.
    const allowNegativeStock = syncNegativeStockFromRequest(firmId, req.body?.allowNegativeStock);
    if (allowNegativeStock) {
      return res.json({ success:true, data:{valid:true, allowNegativeStock:true} });
    }

    for (const line of items) {
      if (!line?.itemId) continue;

      const item:any = db.prepare(
        'SELECT id,name,type,currentStock,decimalEnabled FROM items WHERE id=? AND firmId=? AND isActive=1'
      ).get(line.itemId, firmId);

      if (!item) {
        return res.json({ success:true, data:{valid:false,message:`Item not found or inactive: ${line.name || line.itemId}`} });
      }
      if (String(item.type||'PRODUCT').toUpperCase()==='SERVICE') continue;

      const qty = Math.max(0, Number(line.quantity || 0));
      const freeQty = Math.max(0, Number(line.freeQuantity || 0));
      const required = qty + freeQty;
      if (required <= 0) continue;

      const available = Number(item.currentStock || 0);
      if (available - required < -0.0001) {
        return res.json({
          success:true,
          data:{valid:false,message:`Insufficient stock for ${item.name || line.name}. Available: ${available}, Required: ${required}`}
        });
      }

      if (line.batchId || line.batchNumber) {
        const batch:any = line.batchId
          ? db.prepare('SELECT quantity FROM inventory_batches WHERE id=? AND firmId=? AND itemId=?')
              .get(line.batchId, firmId, line.itemId)
          : db.prepare('SELECT quantity FROM inventory_batches WHERE firmId=? AND itemId=? AND batchNumber=?')
              .get(firmId, line.itemId, String(line.batchNumber).trim());

        if (!batch) {
          return res.json({success:true,data:{valid:false,message:`Selected batch not found for ${item.name || line.name}`}});
        }
        if (Number(batch.quantity || 0) - required < -0.0001) {
          return res.json({
            success:true,
            data:{valid:false,message:`Insufficient batch stock for ${item.name || line.name} / ${line.batchNumber || line.batchId}`}
          });
        }
      }

      const godownId = line.godownId || null;
      if (godownId) {
        let stock:any = db.prepare(
          'SELECT id,quantity FROM inventory_stock WHERE firmId=? AND itemId=? AND godownId=? LIMIT 1'
        ).get(firmId, line.itemId, godownId);
        // Safe legacy reconciliation: older item creation flows could store firm-wide
        // currentStock without any location row. Seed the selected store ONLY when
        // this item has no location rows at all; never duplicate stock already assigned
        // to another store. This makes existing opening balances billable without
        // overwriting or moving any recorded store stock.
        const allocated:any = db.prepare('SELECT COALESCE(SUM(quantity),0) AS total FROM inventory_stock WHERE firmId=? AND itemId=?').get(firmId,line.itemId);
        const legacyBalance = Math.max(0, Number(item.currentStock || 0));
        const unallocatedBalance = Math.max(0, legacyBalance-Number(allocated?.total||0));
        if (unallocatedBalance > 0.0001) {
          const now = new Date().toISOString();
          if (stock?.id) db.prepare('UPDATE inventory_stock SET quantity=COALESCE(quantity,0)+?,updatedAt=? WHERE id=?').run(unallocatedBalance,now,stock.id);
          else db.prepare('INSERT INTO inventory_stock(id,firmId,itemId,godownId,quantity,updatedAt) VALUES(?,?,?,?,?,?)').run(`legacy-${firmId}-${line.itemId}-${godownId}`, firmId, line.itemId, godownId, unallocatedBalance, now);
          stock = { quantity: Number(stock?.quantity||0)+unallocatedBalance };
        }
        if (Number(stock?.quantity || 0) - required < -0.0001) {
          return res.json({
            success:true,
            data:{valid:false,message:`Insufficient stock for ${item.name || line.name} in selected store. Available: ${Number(stock?.quantity || 0)}, Required: ${required}`}
          });
        }
      }
    }

    return res.json({ success:true, data:{valid:true} });
  } catch (err:any) {
    return res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact BizzPro support.' });
  }
});

export default router;
