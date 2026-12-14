import { Router, Request, Response } from 'express';
import { db } from '../lib/db';

const router = Router();

const MAX_BARCODE_LABELS = 5000;

function makeLabels(rows:any[], copies:number, mode:string){
  const out:any[]=[];
  for(const row of rows){
    const quantity=Math.max(0,Math.round(Number(row.quantity)||0));
    const count=quantity*Math.max(1,copies||1);
    if(count>MAX_BARCODE_LABELS || out.length+count>MAX_BARCODE_LABELS) throw new Error(`This print job exceeds ${MAX_BARCODE_LABELS} labels. Reduce the quantity or print the purchase in smaller batches.`);
    for(let i=0;i<count;i++) out.push({
      itemId:row.itemId,
      itemName:row.itemName || row.name || 'Item',
      itemCode:row.itemCode || '',
      itemBarcode:row.itemBarcode || row.barcode || row.itemCode || '',
      barcode:(mode==='batch' ? (row.batchBarcode || '') : (row.itemBarcode || row.barcode || row.itemCode)) || '',
      batchId:row.batchId || null,
      batchNumber:row.batchNumber || '',
      batchBarcode:row.batchBarcode || '',
      mrp:row.batchMrp ?? row.itemMrp ?? row.mrp ?? 0,
      sellingRate:row.batchSellingRate ?? row.itemSellingRate ?? row.sellingRate ?? 0,
      purchaseRate:row.batchPurchaseRate ?? row.itemPurchaseRate ?? row.purchaseRate ?? 0,
      expiryMonth:row.expiryMonth || '',
      expiryYear:row.expiryYear || '',
      mfgDate:row.mfgDate || '',
      packing:row.packing || '',
      taxRate:row.taxRate ?? 0,
      hsnCode:row.hsnCode || '',
      printQuantity:quantity,
      freeQuantity:row.freeQuantity || 0,
      quantity:1,
    });
  }
  return out;
}

function aggregatePurchaseRows(rows:any[], mode:string){
  const grouped=new Map<string,any>();
  for(const row of rows){
    const hasBatch=!!(row.batchId || String(row.batchNumber||'').trim());
    const barcode=mode==='batch' ? String(row.batchBarcode||'').trim() : String(row.itemBarcode||row.barcode||row.itemCode||'').trim();
    // A purchase may mix batch-tracked items and ordinary items. In Batch Wise
    // mode only rows with an actual batch barcode are eligible; missing rows
    // are skipped instead of blocking the correctly labelled batches.
    if(mode==='batch' && (!hasBatch || !barcode)) continue;
    if(mode==='item' && !barcode) continue;
    const quantity=Math.max(0,Math.round((Number(row.baseQuantity ?? row.quantity)||0)+(Number(row.freeQuantity)||0)));
    if(!quantity) continue;
    const identity=mode==='batch'
      ? `${row.itemId||''}|${row.batchId||row.batchNumber||''}|${barcode}`
      : `${row.itemId||''}|MASTER|${barcode}`;
    const current=grouped.get(identity);
    if(current) current.quantity+=quantity;
    else grouped.set(identity,{...row,quantity});
  }
  return Array.from(grouped.values());
}

router.post('/print-preview',(req:Request,res:Response)=>{
  try{
    const firmId=String(req.body?.firmId||'').trim();
    const itemId=String(req.body?.itemId||'').trim();
    const documentId=String(req.body?.documentId||'').trim();
    const batchId=String(req.body?.batchId||'').trim();
    const mode=String(req.body?.barcodeMode||'item');
    const copies=Math.max(1,Math.min(500,Number(req.body?.copies)||1));
    if(!firmId)return res.status(400).json({error:'firmId is required'});
    if(!itemId && !documentId)return res.status(400).json({error:'itemId or documentId is required'});
    if(!['item','batch'].includes(mode))return res.status(400).json({error:'Invalid barcode print mode'});

    let rows:any[]=[];
    if(documentId){
      const savedDoc:any=db.prepare('SELECT id,documentType,isDeleted FROM documents WHERE id=? AND firmId=?').get(documentId,firmId);
      if(!savedDoc || Number(savedDoc.isDeleted||0)===1)return res.status(404).json({error:'Purchase bill not found in the active company'});
      if(String(savedDoc.documentType)!=='purchase_invoice')return res.status(400).json({error:'Barcode printing from this window is available for saved Purchase Bills only'});
      rows=db.prepare(`SELECT di.itemId,
        COALESCE(NULLIF(di.baseQuantity,0),di.quantity,0) baseQuantity,
        COALESCE(di.freeQuantity,0) freeQuantity,
        di.batchId,
        COALESCE(NULLIF(TRIM(di.batchNumber),''),b.batchNumber,'') batchNumber,
        COALESCE(NULLIF(TRIM(di.batchBarcode),''),b.barcode,'') batchBarcode,
        i.name itemName,i.itemCode,i.barcode itemBarcode,i.mrp itemMrp,i.salePrice itemSellingRate,i.purchasePrice itemPurchaseRate,i.taxRate,i.hsnCode,
        b.mrp batchMrp,b.sellingRate batchSellingRate,b.purchaseRate batchPurchaseRate,
        b.expiryMonth,b.expiryYear,b.mfgDate,b.packing
        FROM document_items di
        JOIN documents d ON d.id=di.documentId AND d.firmId=? AND d.documentType='purchase_invoice' AND d.isDeleted=0
        LEFT JOIN items i ON i.id=di.itemId AND i.firmId=di.firmId
        LEFT JOIN inventory_batches b ON b.id=di.batchId AND b.firmId=di.firmId AND b.itemId=di.itemId
        WHERE di.documentId=?
        ORDER BY di.createdAt,di.id`).all(firmId,documentId) as any[];
    } else {
      const item:any=db.prepare(`SELECT id itemId,name itemName,itemCode,barcode itemBarcode,mrp itemMrp,salePrice itemSellingRate,purchasePrice itemPurchaseRate,taxRate,hsnCode
        FROM items WHERE id=? AND firmId=? AND isActive=1`).get(itemId,firmId);
      if(!item)return res.status(404).json({error:'Item not found'});
      if(mode==='batch' && batchId){
        const b:any=db.prepare('SELECT id batchId,batchNumber,barcode batchBarcode,mrp batchMrp,sellingRate batchSellingRate,purchaseRate batchPurchaseRate,expiryMonth,expiryYear,mfgDate,packing,quantity FROM inventory_batches WHERE id=? AND firmId=? AND itemId=?').get(batchId,firmId,itemId);
        if(!b)return res.status(404).json({error:'Batch not found'});
        // The item-master print tool keeps its existing fallback: use item
        // barcode/code only when the selected batch itself has no barcode.
        rows=[{...item,...b,baseQuantity:1,quantity:1,batchBarcode:b.batchBarcode||item.itemBarcode||item.itemCode}];
      } else rows=[{...item,baseQuantity:1,quantity:1}];
    }
    if(!rows.length)return res.status(404).json({error:'No barcode source records found'});
    const eligible=aggregatePurchaseRows(rows,mode);
    const skippedRows=rows.filter((row:any)=>{
      const hasBatch=!!(row.batchId || String(row.batchNumber||'').trim());
      const barcode=mode==='batch' ? String(row.batchBarcode||'').trim() : String(row.itemBarcode||row.barcode||row.itemCode||'').trim();
      const quantity=Math.max(0,Math.round((Number(row.baseQuantity ?? row.quantity)||0)+(Number(row.freeQuantity)||0)));
      return !(quantity>0 && (mode==='batch' ? (hasBatch && !!barcode) : !!barcode));
    }).length;
    if(!eligible.length){
      const message=mode==='batch'
        ? 'No batch barcode was entered on this purchase. Add a Batch Barcode Number in the purchase batch details, then save and print again.'
        : 'No item barcode or item code is available for printing.';
      return res.status(400).json({error:message});
    }
    let labels:any[]=[];
    try { labels=makeLabels(eligible,copies,mode); }
    catch(err:any){ return res.status(413).json({error:err?.message||'Print job is too large.'}); }
    if(!labels.length)return res.status(400).json({error:'No barcode labels available'});
    res.json({success:true,data:{labels,barcodeMode:mode,copies:labels.length,rows:eligible.map((row:any)=>({itemId:row.itemId,itemName:row.itemName||'Item',itemCode:row.itemCode||'',barcode:mode==='batch'?row.batchBarcode:(row.itemBarcode||row.itemCode||''),batchId:row.batchId||null,batchNumber:row.batchNumber||'',quantity:row.quantity,mrp:row.batchMrp??row.itemMrp??0,sellingRate:row.batchSellingRate??row.itemSellingRate??0,purchaseRate:row.batchPurchaseRate??row.itemPurchaseRate??0,expiryMonth:row.expiryMonth||'',expiryYear:row.expiryYear||'',mfgDate:row.mfgDate||'',packing:row.packing||''})),skippedRows}});
  }catch(err:any){res.status(500).json({error:'An unexpected error occurred. Please try again or contact BizzPro support.'});}
});
export default router;
