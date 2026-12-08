import { Router, Request, Response } from 'express';
import { getNegativeStockAllowed } from '../lib/moduleSettings';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../lib/db';
import { generateSeriesNumber } from './series.routes';
import { getModuleSettings } from '../lib/moduleSettings';
import { expiryFromLegacyDate, parseExpiryInput, normalizeExpiryMonth, normalizeExpiryYear } from '../lib/batchExpiry';
import { assertDocumentItemQuantities } from '../lib/quantityPolicy';

const router = Router();
const ensureRoundOffColumn=()=>{
  // Route modules are evaluated before server.ts calls initializeDatabase().
  // Keep the Counter Sale schema self-initialising on a brand-new database.
  db.exec(`
    CREATE TABLE IF NOT EXISTS counter_sales (
      id TEXT PRIMARY KEY, firmId TEXT NOT NULL, counterNo INTEGER NOT NULL,
      saleDate TEXT NOT NULL, saleTime TEXT, customerName TEXT,
      total REAL NOT NULL DEFAULT 0, roundOff REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open', convertedDocumentId TEXT,
      stockReserved INTEGER NOT NULL DEFAULT 0, stockReservedAt TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_counter_sales_firm_date ON counter_sales(firmId,saleDate,status);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_counter_sales_firm_date_no ON counter_sales(firmId,saleDate,counterNo);
    CREATE TABLE IF NOT EXISTS counter_sale_items (
      id TEXT PRIMARY KEY, counterSaleId TEXT NOT NULL, firmId TEXT NOT NULL, itemId TEXT,
      name TEXT NOT NULL, quantity REAL NOT NULL DEFAULT 1, unit TEXT, unitId TEXT,
      isSecondaryUnit INTEGER DEFAULT 0, baseQuantity REAL NOT NULL DEFAULT 0,
      secondaryQuantity REAL NOT NULL DEFAULT 0, secondaryUnitId TEXT, priceUnitId TEXT, price REAL NOT NULL DEFAULT 0,
      taxRate REAL DEFAULT 0, taxAmount REAL DEFAULT 0, amount REAL NOT NULL DEFAULT 0,
      batchId TEXT, batchNumber TEXT, expiryDate TEXT, expiryMonth INTEGER, expiryYear INTEGER, mfgDate TEXT, packing TEXT, mrp REAL DEFAULT 0,
      purchaseRate REAL DEFAULT 0, sellingRate REAL DEFAULT 0, rateSource TEXT NOT NULL DEFAULT 'default',
      godownId TEXT,
      createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
      FOREIGN KEY (counterSaleId) REFERENCES counter_sales(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_counter_sale_items_parent ON counter_sale_items(counterSaleId);
    CREATE INDEX IF NOT EXISTS idx_counter_sale_items_item ON counter_sale_items(firmId,itemId);
  `);
  const saleCols=db.prepare('PRAGMA table_info(counter_sales)').all() as any[];
  const hadStockReserved=saleCols.some(c=>c.name==='stockReserved');
  if(!hadStockReserved) db.exec('ALTER TABLE counter_sales ADD COLUMN stockReserved INTEGER NOT NULL DEFAULT 0');
  if(!saleCols.some(c=>c.name==='stockReservedAt')) db.exec('ALTER TABLE counter_sales ADD COLUMN stockReservedAt TEXT');
  let itemCols=db.prepare('PRAGMA table_info(counter_sale_items)').all() as any[];
  if(!itemCols.some(c=>c.name==='godownId')) db.exec('ALTER TABLE counter_sale_items ADD COLUMN godownId TEXT');
  if(!itemCols.some(c=>c.name==='gstTaxCategory')) db.exec('ALTER TABLE counter_sale_items ADD COLUMN gstTaxCategory TEXT');
  if(!itemCols.some(c=>c.name==='gstSupplyTreatment')) db.exec('ALTER TABLE counter_sale_items ADD COLUMN gstSupplyTreatment TEXT');
  if(!itemCols.some(c=>c.name==='priceUnitId')) db.exec('ALTER TABLE counter_sale_items ADD COLUMN priceUnitId TEXT');
  if(!itemCols.some(c=>c.name==='purchaseRate')) db.exec('ALTER TABLE counter_sale_items ADD COLUMN purchaseRate REAL DEFAULT 0');
  if(!itemCols.some(c=>c.name==='sellingRate')) db.exec('ALTER TABLE counter_sale_items ADD COLUMN sellingRate REAL DEFAULT 0');
  if(!itemCols.some(c=>c.name==='rateSource')) db.exec("ALTER TABLE counter_sale_items ADD COLUMN rateSource TEXT NOT NULL DEFAULT 'default'");
  // Counter Sale rate/discount editing must work on both fresh and upgraded databases.
  // Older builds omitted these columns even though the PATCH route already used them.
  if(!itemCols.some(c=>c.name==='discountPercentage')) db.exec('ALTER TABLE counter_sale_items ADD COLUMN discountPercentage REAL NOT NULL DEFAULT 0');
  if(!itemCols.some(c=>c.name==='discountAmount')) db.exec('ALTER TABLE counter_sale_items ADD COLUMN discountAmount REAL NOT NULL DEFAULT 0');
  db.exec('UPDATE counter_sale_items SET discountAmount=ROUND(price*quantity*discountPercentage/100,2) WHERE COALESCE(discountAmount,0)=0 AND COALESCE(discountPercentage,0)>0');
  // Do not mark existing open rows as reserved merely because the column is new.
  // Some older releases created the queue row before reserving stock, so falsely
  // setting this flag causes Billing handoff to reject an actually-unreserved row.
  // The reserve endpoint and Billing handoff both safely reserve rows whose flag is 0.
};
ensureRoundOffColumn();
const isNegativeStockAllowed = (firmId: string) => getNegativeStockAllowed(firmId);
const isServiceItem=(item:any)=>String(item?.type||'PRODUCT').toUpperCase()==='SERVICE';

const resolveDefaultGodown = (firmId:string) => {
  let g:any=db.prepare("SELECT * FROM godowns WHERE firmId=? AND COALESCE(isActive,1)=1 ORDER BY isDefault DESC, name LIMIT 1").get(firmId);
  if(!g){
    const now=new Date().toISOString(),id=uuidv4();
    db.prepare("INSERT INTO godowns(id,firmId,name,address,isDefault,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)").run(id,firmId,'Main Store',null,1,now,now);
    g=db.prepare("SELECT * FROM godowns WHERE id=?").get(id);
  }
  return g;
};
const applyStoreStockForCounter = (firmId:string,itemId:string,godownId:string,delta:number,itemName:string,allowNegative:boolean,now:string) => {
  if(!godownId || !delta) return;
  const existingAny:any=db.prepare('SELECT COALESCE(SUM(quantity),0) qty FROM inventory_stock WHERE firmId=? AND itemId=?').get(firmId,itemId);
  let row:any=db.prepare('SELECT id,quantity FROM inventory_stock WHERE firmId=? AND itemId=? AND godownId=? LIMIT 1').get(firmId,itemId,godownId);
  // Legacy stock may exist only in items.currentStock. When there is no location
  // allocation at all, seed Main Store from that legacy total before reserving.
  if(!row && Math.abs(Number(existingAny?.qty||0))<0.0001){
    const item:any=db.prepare('SELECT currentStock FROM items WHERE id=? AND firmId=?').get(itemId,firmId);
    const opening=Math.max(0,Number(item?.currentStock||0));
    if(opening>0){
      db.prepare('INSERT INTO inventory_stock(id,firmId,itemId,godownId,quantity,updatedAt) VALUES(?,?,?,?,?,?)').run(uuidv4(),firmId,itemId,godownId,opening,now);
      row=db.prepare('SELECT id,quantity FROM inventory_stock WHERE firmId=? AND itemId=? AND godownId=? LIMIT 1').get(firmId,itemId,godownId);
    }
  }
  const next=Number(row?.quantity||0)+delta;
  if(delta<0 && !allowNegative && next < -0.0001) throw new Error(`Insufficient stock for ${itemName} in Main Store. Available: ${Number(row?.quantity||0)}, Required: ${Math.abs(delta)}`);
  if(row) db.prepare('UPDATE inventory_stock SET quantity=?,updatedAt=? WHERE id=?').run(next,now,row.id);
  else db.prepare('INSERT INTO inventory_stock(id,firmId,itemId,godownId,quantity,updatedAt) VALUES(?,?,?,?,?,?)').run(uuidv4(),firmId,itemId,godownId,next,now);
};
const resolveBaseQty = (firmId:string,item:any,line:any) => {
  const q1=Number(line.quantity)||0, q2=Number(line.secondaryQuantity)||0;
  if(!item || isServiceItem(item)) return q1;
  if(!getModuleSettings(firmId,'sale_invoice').unitsEnabled) return q1;
  return +(q1 + (item.secondaryUnitId && q2 ? q2*(Number(item.conversionFactor)||1) : 0)).toFixed(4);
};
const calculateLine = (price:number, quantity:number, discountPercentage:number, taxRate:number, discountAmountOverride?:number, gstPriceMode:'exclusive'|'inclusive'='exclusive') => {
  const p=Math.max(0,Number(price)||0);
  const q=Math.max(0,Number(quantity)||0);
  const d=Math.max(0,Math.min(100,Number(discountPercentage)||0));
  const rate=Math.max(0,Number(taxRate)||0);
  const gross=+(p*q).toFixed(2);
  const discount=discountAmountOverride===undefined
    ? +(gross*d/100).toFixed(2)
    : +Number(discountAmountOverride).toFixed(2);
  if(!Number.isFinite(discount)||discount<0||discount>gross+0.0001) throw new Error('Discount amount must be between zero and the gross amount');
  const safeDiscount=Math.min(gross,discount);
  const discountedGross=+(gross-safeDiscount).toFixed(2);
  const inclusive= gstPriceMode==='inclusive' && rate>0;
  const amount=inclusive?+(discountedGross/(1+rate/100)).toFixed(2):discountedGross;
  const taxAmount=inclusive?+(discountedGross-amount).toFixed(2):+(amount*rate/100).toFixed(2);
  const effectiveDiscountPercentage=gross>0?+(safeDiscount/gross*100).toFixed(4):0;
  return {gross,discount:safeDiscount,amount,taxAmount,total:+(amount+taxAmount).toFixed(2),discountPercentage:effectiveDiscountPercentage,taxRate:rate};
};

router.get('/', (req:Request,res:Response)=>{
  try {
    const {firmId,startDate,endDate,status='open'}=req.query;
    if(!firmId) return res.status(400).json({error:'firmId required'});
    let q='SELECT * FROM counter_sales WHERE firmId=?'; const p:any[]=[firmId];
    if(status && status!=='all'){q+=' AND status=?';p.push(status)}
    if(startDate){q+=' AND saleDate>=?';p.push(startDate)} if(endDate){q+=' AND saleDate<=?';p.push(endDate)}
    q+=' ORDER BY saleDate DESC, createdAt DESC';
    const rows=db.prepare(q).all(p) as any[];
    const itemsStmt=db.prepare(`SELECT csi.*,
      COALESCE(NULLIF(TRIM(csi.name),''), NULLIF(TRIM(i.name),''), 'Unknown Item') AS displayName,
      COALESCE(NULLIF(csi.mrp,0), NULLIF(b.mrp,0), i.mrp, 0) AS displayMrp,
      COALESCE(NULLIF(csi.purchaseRate,0), NULLIF(b.purchaseRate,0), i.purchasePrice, 0) AS displayPurchaseRate,
      COALESCE(NULLIF(csi.sellingRate,0), NULLIF(b.sellingRate,0), i.salePrice, csi.price, 0) AS displaySellingRate
      FROM counter_sale_items csi
      LEFT JOIN items i ON i.id=csi.itemId AND i.firmId=csi.firmId
      LEFT JOIN inventory_batches b ON b.id=csi.batchId AND b.firmId=csi.firmId AND b.itemId=csi.itemId
      WHERE csi.counterSaleId=? AND csi.firmId=? ORDER BY csi.createdAt ASC`);
    const data=rows.map(r=>({...r,items:itemsStmt.all(r.id,firmId)}));
    res.json({success:true,data,total:data.length});
  }catch(e:any){res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact B-MAX support.', code: 'INTERNAL_ERROR' })}
});

router.post('/', (req:Request,res:Response)=>{
  try{
    const {firmId,saleDate=new Date().toISOString().slice(0,10),saleTime=new Date().toTimeString().slice(0,8),customerName='',items=[],roundOff=0,total:requestedTotal,gstPriceMode='exclusive'}=req.body;
    if(!firmId || !Array.isArray(items) || !items.length) return res.status(400).json({error:'firmId and at least one item are required'});
    const id=uuidv4(), now=new Date().toISOString();
    const run=db.transaction(()=>{
      const next=(db.prepare('SELECT COALESCE(MAX(counterNo),0)+1 n FROM counter_sales WHERE firmId=? AND saleDate=?').get(firmId,saleDate) as any).n;
      let total=0;
      const normalized:any[]=[];
      for(const line of items){
        if(!line.itemId) throw new Error('Every counter-sale line must have an item');
        const item=db.prepare('SELECT * FROM items WHERE id=? AND firmId=? AND isActive=1').get(line.itemId,firmId) as any;
        if(!item) throw new Error('Item not found or inactive');
        assertDocumentItemQuantities(item, isServiceItem(item)?{...line,secondaryQuantity:0,isSecondaryUnit:false}:line);
        const baseQuantity=resolveBaseQty(firmId,item,isServiceItem(item)?{...line,secondaryQuantity:0,isSecondaryUnit:false}:line);
        if(baseQuantity<=0) throw new Error(`Quantity must be greater than zero for ${item.name}`);
        const priceUnitId=String(line.priceUnitId||item.priceUnitId||item.unitId||'');
        if(!isServiceItem(item) && !isNegativeStockAllowed(firmId) && Number(item.currentStock||0)-baseQuantity < -0.0001) throw new Error(`Insufficient stock for ${item.name}. Available: ${Number(item.currentStock||0)}, Required: ${baseQuantity}`);
        const rateSource=['default','mrp','purchase','sale','manual'].includes(String(line.rateSource||'default'))?String(line.rateSource||'default'):'default';
        const price=Number(line.price ?? (rateSource==='mrp'?(item.mrp||0):rateSource==='purchase'?(item.purchasePrice||0):(item.salePrice||0)))||0;
        const taxRate=Number(line.taxRate ?? item.taxRate)||0;
        if(![0,3,5,12,18,28,40].includes(taxRate)) throw new Error('GST rate must be one of 0%, 3%, 5%, 12%, 18%, 28% or 40%');
        const maxDiscount=Math.min(100,Math.max(0,Number(item.maxDiscountPercentage??100)));
        const requestedDiscountPct=Number(line.discountPercentage||0);
        const requestedDiscountAmount=Number(line.discountAmount||0);
        const grossBeforeDiscount=Math.max(0,price*baseQuantity);
        const effectiveDiscountPct=requestedDiscountPct>0?requestedDiscountPct:(grossBeforeDiscount>0?requestedDiscountAmount/grossBeforeDiscount*100:0);
        if(effectiveDiscountPct>maxDiscount+0.0001) throw new Error(`Maximum discount for ${item.name} is ${maxDiscount}%`);
        const calc=calculateLine(price,baseQuantity,requestedDiscountPct,taxRate,line.discountAmount===undefined?undefined:requestedDiscountAmount,gstPriceMode==='inclusive'?'inclusive':'exclusive');
        const amount=calc.amount;
        const batchId=isServiceItem(item)?null:(line.batchId||null), batchNo=isServiceItem(item)?null:(line.batchNumber?String(line.batchNumber).trim():null);
        let batch:any=null;
        if(batchId) batch=db.prepare('SELECT * FROM inventory_batches WHERE id=? AND firmId=? AND itemId=?').get(batchId,firmId,line.itemId);
        else if(batchNo) batch=db.prepare('SELECT * FROM inventory_batches WHERE firmId=? AND itemId=? AND batchNumber=?').get(firmId,line.itemId,batchNo);
        const activeBatches=isServiceItem(item)?{n:0}:db.prepare('SELECT COUNT(*) n FROM inventory_batches WHERE firmId=? AND itemId=? AND quantity>0').get(firmId,line.itemId) as any;
        if(Number(activeBatches?.n||0)>0 && !batch) throw new Error(`Please select an available batch for ${item.name}`);
        const schemeBuyQty = Math.max(0, Number(batch?.schemeBuyQty || 0));
        const schemeFreeQty = Math.max(0, Number(batch?.schemeFreeQty || 0));
        const freeQuantity = schemeBuyQty > 0 && schemeFreeQty > 0 ? Math.floor(baseQuantity / schemeBuyQty) * schemeFreeQty : 0;
        const stockRequired = baseQuantity + freeQuantity;
        if(!isServiceItem(item) && batch && !isNegativeStockAllowed(firmId) && Number(batch.quantity||0)-stockRequired < -0.0001) throw new Error(`Insufficient batch stock for ${item.name} / ${batch.batchNumber||batchNo||''}. Required: ${stockRequired}`);
        if(!isServiceItem(item) && !isNegativeStockAllowed(firmId) && Number(item.currentStock||0)-stockRequired < -0.0001) throw new Error(`Insufficient stock for ${item.name}. Available: ${Number(item.currentStock||0)}, Required: ${stockRequired}`);
        total+=calc.total;
        const mrp=Number(batch?.mrp||item.mrp||line.mrp||0)||0;
        const purchaseRate=Number(batch?.purchaseRate||item.purchasePrice||line.purchaseRate||0)||0;
        const sellingRate=Number(batch?.sellingRate||item.salePrice||line.sellingRate||price||0)||0;
        normalized.push({line,item,baseQuantity,priceUnitId,freeQuantity,amount,taxAmount:calc.taxAmount,taxRate:calc.taxRate,gstPriceMode:gstPriceMode==='inclusive'?'inclusive':'exclusive',discountPercentage:calc.discountPercentage,discountAmount:calc.discount,batch,price,mrp,purchaseRate,sellingRate,rateSource,godownId:line.godownId||null,schemeBuyQty,schemeFreeQty});
      }
      const rawTotal=+total.toFixed(2); const finalTotal=Number.isFinite(Number(requestedTotal)) ? Number(requestedTotal) : +(rawTotal + Number(roundOff||0)).toFixed(2); const finalRoundOff=+(finalTotal-rawTotal).toFixed(2);
      db.prepare('INSERT INTO counter_sales(id,firmId,counterNo,saleDate,saleTime,customerName,total,roundOff,status,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,firmId,next,saleDate,saleTime,customerName||null,finalTotal,finalRoundOff,'open',now,now);
      for(const x of normalized){
        const {line,item,baseQuantity,priceUnitId,freeQuantity,amount,taxAmount,taxRate,gstPriceMode:lineGstPriceMode,discountPercentage,discountAmount,batch,price,mrp,purchaseRate,sellingRate,rateSource,godownId,schemeBuyQty,schemeFreeQty}=x;
        db.prepare(`INSERT INTO counter_sale_items(id,counterSaleId,firmId,itemId,name,quantity,unit,unitId,isSecondaryUnit,baseQuantity,secondaryQuantity,secondaryUnitId,priceUnitId,price,discountPercentage,discountAmount,taxRate,gstPriceMode,gstTaxCategory,gstSupplyTreatment,taxAmount,amount,batchId,batchNumber,expiryDate,expiryMonth,expiryYear,mfgDate,packing,mrp,purchaseRate,sellingRate,rateSource,freeQuantity,schemeBuyQty,schemeFreeQty,godownId,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(uuidv4(),id,firmId,item.id,item.name,Number(line.quantity)||0,line.unit||item.unitName||'',item.unitId||null,isServiceItem(item)?0:(line.isSecondaryUnit?1:0),baseQuantity,isServiceItem(item)?0:Number(line.secondaryQuantity)||0,isServiceItem(item)?null:(line.secondaryUnitId||null),isServiceItem(item)?(item.unitId||null):(priceUnitId||null),price,discountPercentage,discountAmount,taxRate,lineGstPriceMode,item.gstTaxCategory||null,item.gstSupplyTreatment||null,taxAmount,amount,isServiceItem(item)?null:(batch?.id||line.batchId||null),isServiceItem(item)?null:(batch?.batchNumber||line.batchNumber||null),null,isServiceItem(item)?null:normalizeExpiryMonth(batch?.expiryMonth ?? line.expiryMonth ?? parseExpiryInput(line.expiryDate).month ?? expiryFromLegacyDate(line.expiryDate).month),isServiceItem(item)?null:normalizeExpiryYear(batch?.expiryYear ?? line.expiryYear ?? parseExpiryInput(line.expiryDate).year ?? expiryFromLegacyDate(line.expiryDate).year),isServiceItem(item)?null:(batch?.mfgDate||line.mfgDate||null),isServiceItem(item)?null:(batch?.packing||line.packing||item.packing||null),mrp,purchaseRate,sellingRate,rateSource,freeQuantity,schemeBuyQty,schemeFreeQty,godownId,now,now);
      }
    });
    run();
    const saved=db.prepare('SELECT counterNo,total,roundOff FROM counter_sales WHERE id=? AND firmId=?').get(id,firmId) as any;
    res.status(201).json({success:true,data:{id,counterNo:saved?.counterNo,total:saved?.total,roundOff:saved?.roundOff}});
  }catch(e:any){res.status(400).json({error:e.message})}
});


router.get('/:id', (req:Request,res:Response)=>{
  try{
    const {firmId}=req.query as any; const id=String(req.params.id||'');
    if(!firmId||!id) return res.status(400).json({error:'firmId and counter sale id are required'});
    const row:any=db.prepare('SELECT * FROM counter_sales WHERE id=? AND firmId=?').get(id,firmId);
    if(!row) return res.status(404).json({error:'Counter sale not found'});
    const items:any[]=db.prepare(`SELECT csi.*,
      COALESCE(NULLIF(TRIM(csi.name),''), NULLIF(TRIM(i.name),''), 'Unknown Item') AS displayName,
      COALESCE(NULLIF(csi.mrp,0), NULLIF(b.mrp,0), i.mrp, 0) AS displayMrp,
      COALESCE(NULLIF(csi.purchaseRate,0), NULLIF(b.purchaseRate,0), i.purchasePrice, 0) AS displayPurchaseRate,
      COALESCE(NULLIF(csi.sellingRate,0), NULLIF(b.sellingRate,0), i.salePrice, csi.price, 0) AS displaySellingRate
      FROM counter_sale_items csi
      LEFT JOIN items i ON i.id=csi.itemId AND i.firmId=csi.firmId
      LEFT JOIN inventory_batches b ON b.id=csi.batchId AND b.firmId=csi.firmId AND b.itemId=csi.itemId
      WHERE csi.counterSaleId=? AND csi.firmId=? ORDER BY csi.createdAt`).all(id,firmId);
    res.json({success:true,data:{...row,items}});
  }catch(e:any){res.status(500).json({ error: 'An unexpected error occurred. Please try again or contact B-MAX support.', code: 'INTERNAL_ERROR' });}
});

router.post('/:id/reserve', (req:Request,res:Response)=>{
  try{
    const {firmId}=req.query as any;
    const id=String(req.params.id||'');
    if(!firmId||!id) return res.status(400).json({error:'firmId and counter sale id are required'});
    const result=db.transaction(()=>{
      const row:any=db.prepare("SELECT * FROM counter_sales WHERE id=? AND firmId=? AND status='open'").get(id,firmId);
      if(!row) throw new Error('Open counter sale not found');
      if(Number(row.stockReserved||0)===1) return {id,status:'already-reserved',stockReserved:true};
      const items:any[]=db.prepare('SELECT * FROM counter_sale_items WHERE counterSaleId=? AND firmId=? ORDER BY createdAt').all(id,firmId);
      if(!items.length) throw new Error('Counter sale has no items');
      const allowNegative=isNegativeStockAllowed(firmId);
      const now=new Date().toISOString();
      const godown=resolveDefaultGodown(firmId);
      // Validate the entire reservation first so the transaction is all-or-nothing.
      for(const it of items){
        const item:any=db.prepare('SELECT * FROM items WHERE id=? AND firmId=? AND isActive=1').get(it.itemId,firmId);
        if(!item) throw new Error(`Item not found or inactive: ${it.name}`);
        const qty=Number(it.baseQuantity||it.quantity||0);
        if(qty<=0) throw new Error(`Quantity must be greater than zero for ${it.name}`);
        if(isServiceItem(item)) continue;
        if(!isServiceItem(item) && !allowNegative && Number(item.currentStock||0)-qty < -0.0001) throw new Error(`Insufficient stock for ${item.name}. Available: ${Number(item.currentStock||0)}, Required: ${qty}`);
        if(it.batchId){
          const b:any=db.prepare('SELECT quantity FROM inventory_batches WHERE id=? AND firmId=?').get(it.batchId,firmId);
          if(!b) throw new Error(`Selected batch not found for ${it.name}`);
          if(!allowNegative && Number(b.quantity||0)-qty < -0.0001) throw new Error(`Insufficient batch stock for ${it.name}`);
        }
      }
      for(const it of items){
        if(isServiceItem(db.prepare('SELECT type FROM items WHERE id=? AND firmId=?').get(it.itemId,firmId))) continue;
        const qty=Number(it.baseQuantity||it.quantity||0);
        db.prepare('UPDATE items SET currentStock=currentStock-?,updatedAt=? WHERE id=? AND firmId=?').run(qty,now,it.itemId,firmId);
        if(it.batchId) db.prepare('UPDATE inventory_batches SET quantity=quantity-?,updatedAt=? WHERE id=? AND firmId=?').run(qty,now,it.batchId,firmId);
        applyStoreStockForCounter(firmId,it.itemId,String(it.godownId||godown.id),-qty,it.name,allowNegative,now);
        if(!it.godownId) db.prepare('UPDATE counter_sale_items SET godownId=?,updatedAt=? WHERE id=? AND firmId=?').run(godown.id,now,it.id,firmId);
      }
      db.prepare("UPDATE counter_sales SET stockReserved=1,stockReservedAt=?,updatedAt=? WHERE id=? AND firmId=? AND status='open'").run(now,now,id,firmId);
      return {id,status:'reserved',stockReserved:true,godownId:godown.id};
    });
    res.json({success:true,data:result});
  }catch(e:any){res.status(400).json({error:e.message});}
});

router.patch('/:id', (req:Request,res:Response)=>{
  try {
    const {firmId}=req.query as any;
    const id=String(req.params.id||'');
    const {itemId,quantity,secondaryQuantity,discountPercentage,discountAmount,price,batchId,batchNumber,gstPriceMode,rateSource}=req.body||{};
    if(!firmId || !id) return res.status(400).json({error:'firmId and counter sale id are required'});
    const result=db.transaction(()=>{
      const row=db.prepare("SELECT * FROM counter_sales WHERE id=? AND firmId=? AND status='open'").get(id,firmId) as any;
      if(!row) throw new Error('Open counter sale not found');
      const line=db.prepare('SELECT * FROM counter_sale_items WHERE counterSaleId=? AND firmId=? ORDER BY createdAt LIMIT 1').get(id,firmId) as any;
      if(!line) throw new Error('Counter sale has no item');
      const oldItem=db.prepare('SELECT * FROM items WHERE id=? AND firmId=?').get(line.itemId,firmId) as any;
      if(!oldItem) throw new Error('Existing item was not found for this firm');
      const nextItemId=itemId===undefined?String(line.itemId||''):String(itemId||'');
      if(!nextItemId) throw new Error('Please select an item');
      const itemChanged=nextItemId!==String(line.itemId||'');
      const item=itemChanged?db.prepare('SELECT * FROM items WHERE id=? AND firmId=? AND isActive=1').get(nextItemId,firmId) as any:oldItem;
      if(!item) throw new Error('Selected item was not found or is inactive in this firm');
      const nextQty=quantity===undefined?Number(line.quantity||0):Number(quantity);
      if(!Number.isFinite(nextQty)||nextQty<=0) throw new Error('Quantity must be greater than zero');
      const nextRateSource=rateSource===undefined?(itemChanged?'default':String(line.rateSource||'default')):(['default','mrp','purchase','sale','manual'].includes(String(rateSource))?String(rateSource):'default');
      const nextPrice=price===undefined?(itemChanged?Number(item.salePrice||0):Number(line.price||0)):Number(price);
      const nextDiscount=discountPercentage===undefined?(itemChanged?0:Number(line.discountPercentage||0)):Number(discountPercentage);
      if(!Number.isFinite(nextPrice)||nextPrice<0) throw new Error('Rate must be zero or greater');
      if(!Number.isFinite(nextDiscount)||nextDiscount<0||nextDiscount>100) throw new Error('Discount must be between 0% and 100%');
      const serviceItem=isServiceItem(item);
      const oldServiceItem=isServiceItem(oldItem);
      const oldBase=Number(line.baseQuantity||line.quantity||0);
      const nextSecondary=serviceItem?0:(itemChanged?0:(secondaryQuantity===undefined?Number(line.secondaryQuantity||0):Number(secondaryQuantity)));
      if(!Number.isFinite(nextSecondary)||nextSecondary<0) throw new Error('Unit 2 quantity must be zero or greater');
      const baseQuantity=resolveBaseQty(firmId,item,{quantity:nextQty,secondaryQuantity:nextSecondary,isSecondaryUnit:itemChanged?false:line.isSecondaryUnit});
      const delta=baseQuantity-oldBase;
      const nextBatchId=serviceItem?'':(batchId===undefined?(itemChanged?'':String(line.batchId||'')):String(batchId||''));
      const activeBatchCount=serviceItem?0:Number((db.prepare('SELECT COUNT(*) n FROM inventory_batches WHERE firmId=? AND itemId=? AND quantity>0').get(firmId,item.id) as any)?.n||0);
      let nextBatch:any=null;
      if(nextBatchId){
        nextBatch=db.prepare('SELECT * FROM inventory_batches WHERE id=? AND firmId=? AND itemId=?').get(nextBatchId,firmId,item.id) as any;
        if(!nextBatch) throw new Error('Selected batch does not belong to this item or is no longer available');
      } else if(activeBatchCount>0) {
        throw new Error(`Please select an available batch for ${item.name}`);
      }
      const oldBatchId=String(line.batchId||'');
      const stockReserved=Number(row.stockReserved||0)===1;
      const allowNegative=isNegativeStockAllowed(firmId);
      if(itemChanged && !stockReserved && !serviceItem && !allowNegative && Number(item.currentStock||0)-baseQuantity < -0.0001){
        throw new Error(`Insufficient stock for ${item.name}. Available: ${Number(item.currentStock||0)}, Required: ${baseQuantity}`);
      }
      if(itemChanged && !stockReserved && nextBatch && !allowNegative && Number(nextBatch.quantity||0)-baseQuantity < -0.0001){
        throw new Error(`Insufficient batch stock for ${item.name}. Available: ${Number(nextBatch.quantity||0)}, Required: ${baseQuantity}`);
      }
      const needsStockContext=stockReserved && (!oldServiceItem || !serviceItem);
      const oldGodownId=String(line.godownId||(needsStockContext?resolveDefaultGodown(firmId).id:''));
      const nextGodownId=oldGodownId||null;
      if(!serviceItem && stockReserved && nextBatchId && (itemChanged || nextBatchId!==oldBatchId) && !allowNegative && Number(nextBatch.quantity||0)<baseQuantity-0.0001){
        throw new Error(`Insufficient stock in selected batch ${nextBatch.batchNumber||''}. Available: ${Number(nextBatch.quantity||0)}, Required: ${baseQuantity}`);
      }
      if(stockReserved && itemChanged){
        // Item replacement is a stock transfer, not a text-only edit: restore the
        // old reserved item/batch/godown and reserve the newly selected item/batch
        // inside this same SQLite transaction.
        const nowStock=new Date().toISOString();
        if(!oldServiceItem && oldBase>0){
          db.prepare('UPDATE items SET currentStock=currentStock+?,updatedAt=? WHERE id=? AND firmId=?').run(oldBase,nowStock,oldItem.id,firmId);
          if(oldBatchId) db.prepare('UPDATE inventory_batches SET quantity=quantity+?,updatedAt=? WHERE id=? AND firmId=?').run(oldBase,nowStock,oldBatchId,firmId);
          applyStoreStockForCounter(firmId,oldItem.id,oldGodownId,oldBase,line.name||oldItem.name,true,nowStock);
        }
        if(!serviceItem && baseQuantity>0){
          if(!allowNegative && Number(item.currentStock||0)-baseQuantity < -0.0001) throw new Error(`Insufficient stock for ${item.name}. Available: ${Number(item.currentStock||0)}, Required: ${baseQuantity}`);
          if(nextBatchId && !allowNegative && Number(nextBatch.quantity||0)-baseQuantity < -0.0001) throw new Error(`Insufficient batch stock for ${item.name}. Available: ${Number(nextBatch.quantity||0)}, Required: ${baseQuantity}`);
          db.prepare('UPDATE items SET currentStock=currentStock-?,updatedAt=? WHERE id=? AND firmId=?').run(baseQuantity,nowStock,item.id,firmId);
          if(nextBatchId) db.prepare('UPDATE inventory_batches SET quantity=quantity-?,updatedAt=? WHERE id=? AND firmId=?').run(baseQuantity,nowStock,nextBatchId,firmId);
          applyStoreStockForCounter(firmId,item.id,String(nextGodownId||resolveDefaultGodown(firmId).id),-baseQuantity,item.name,allowNegative,nowStock);
        }
      } else if(!serviceItem && stockReserved){
        if(delta>0 && !allowNegative && Number(item.currentStock||0)-delta < -0.0001) throw new Error(`Insufficient stock for ${item.name}. Available: ${Number(item.currentStock||0)}, Required: ${delta}`);
        if(delta!==0){
          const nowStock=new Date().toISOString();
          db.prepare('UPDATE items SET currentStock=currentStock-?,updatedAt=? WHERE id=? AND firmId=?').run(delta,nowStock,item.id,firmId);
          if(oldBatchId && nextBatchId===oldBatchId){
            const b=db.prepare('SELECT quantity FROM inventory_batches WHERE id=? AND firmId=?').get(oldBatchId,firmId) as any;
            if(!b) throw new Error('Selected batch not found');
            if(delta>0 && !allowNegative && Number(b.quantity||0)-delta < -0.0001) throw new Error(`Insufficient batch stock for ${item.name}`);
            db.prepare('UPDATE inventory_batches SET quantity=quantity-?,updatedAt=? WHERE id=? AND firmId=?').run(delta,nowStock,oldBatchId,firmId);
          }
          applyStoreStockForCounter(firmId,item.id,String(nextGodownId||resolveDefaultGodown(firmId).id),-delta,item.name,allowNegative,nowStock);
        }
        if(nextBatchId!==oldBatchId){
          const nowBatch=new Date().toISOString();
          if(oldBatchId) db.prepare('UPDATE inventory_batches SET quantity=quantity+?,updatedAt=? WHERE id=? AND firmId=?').run(oldBase,nowBatch,oldBatchId,firmId);
          if(nextBatchId){
            if(!allowNegative && Number(nextBatch.quantity||0)-baseQuantity < -0.0001) throw new Error(`Insufficient batch stock for ${item.name}`);
            db.prepare('UPDATE inventory_batches SET quantity=quantity-?,updatedAt=? WHERE id=? AND firmId=?').run(baseQuantity,nowBatch,nextBatchId,firmId);
          }
        }
      }
      const nextGstPriceMode=(gstPriceMode===undefined?(line.gstPriceMode==='inclusive'?'inclusive':'exclusive'):(gstPriceMode==='inclusive'?'inclusive':'exclusive'));
      const nextTaxRate=itemChanged?Number(item.taxRate||0):Number(line.taxRate??item.taxRate??0);
      const discountAmountOverride=discountAmount===undefined?undefined:Number(discountAmount);
      const calc=calculateLine(nextPrice,baseQuantity,nextDiscount,nextTaxRate,discountAmountOverride,nextGstPriceMode);
      const now=new Date().toISOString();
      const nextUnitId=item.unitId||null;
      const nextSecondaryUnitId=serviceItem?null:(item.secondaryUnitId||null);
      const nextUnit=item.unitShortName||item.unitName||line.unit||'';
      const nextPriceUnitId=serviceItem?nextUnitId:(item.priceUnitId||item.unitId||null);
      const nextBatchNumber=nextBatch?.batchNumber||((!itemChanged && nextBatchId===oldBatchId)?line.batchNumber:null);
      const nextMrp=Number(nextBatch?.mrp||item.mrp||(!itemChanged?line.mrp:0)||0)||0;
      const nextPurchaseRate=Number(nextBatch?.purchaseRate||item.purchasePrice||(!itemChanged?line.purchaseRate:0)||0)||0;
      const nextSellingRate=Number(nextBatch?.sellingRate||item.salePrice||(!itemChanged?line.sellingRate:0)||nextPrice||0)||0;
      db.prepare('UPDATE counter_sale_items SET itemId=?,name=?,quantity=?,unit=?,unitId=?,isSecondaryUnit=?,baseQuantity=?,secondaryQuantity=?,secondaryUnitId=?,priceUnitId=?,price=?,discountPercentage=?,discountAmount=?,taxRate=?,gstPriceMode=?,taxAmount=?,amount=?,batchId=?,batchNumber=?,mrp=?,purchaseRate=?,sellingRate=?,rateSource=?,godownId=?,updatedAt=? WHERE id=? AND firmId=?').run(item.id,item.name,nextQty,nextUnit,nextUnitId,0,baseQuantity,nextSecondary,nextSecondaryUnitId,nextPriceUnitId,nextPrice,calc.discountPercentage,calc.discount,nextTaxRate,nextGstPriceMode,calc.taxAmount,calc.amount,nextBatchId||null,nextBatchNumber||null,nextMrp,nextPurchaseRate,nextSellingRate,nextRateSource,nextGodownId,now,line.id,firmId);
      db.prepare('UPDATE counter_sales SET total=?,roundOff=0,updatedAt=? WHERE id=? AND firmId=?').run(calc.total,now,id,firmId);
      return {id,itemId:item.id,name:item.name,displayName:item.name,unit:nextUnit,unitId:nextUnitId,secondaryUnitId:nextSecondaryUnitId,priceUnitId:nextPriceUnitId,quantity:nextQty,baseQuantity,secondaryQuantity:nextSecondary,price:nextPrice,discountPercentage:calc.discountPercentage,discountAmount:calc.discount,mrp:nextMrp,purchaseRate:nextPurchaseRate,sellingRate:nextSellingRate,rateSource:nextRateSource,taxRate:calc.taxRate,taxAmount:calc.taxAmount,amount:calc.amount,gstPriceMode:nextGstPriceMode,batchId:nextBatchId||null,batchNumber:nextBatchNumber||null,total:calc.total};
    });
    res.json({success:true,data:result});
  } catch(e:any) { res.status(400).json({error:e.message}); }
});

router.delete('/:id', (req:Request,res:Response)=>{
  try{
    const {firmId}=req.query as any;
    const id=String(req.params.id||'');
    if(!firmId || !id) return res.status(400).json({error:'firmId and counter sale id are required'});
    const result=db.transaction(()=>{
      const row=db.prepare("SELECT * FROM counter_sales WHERE id=? AND firmId=? AND status='open'").get(id,firmId) as any;
      if(!row) throw new Error('Open counter sale not found');
      const items=db.prepare('SELECT * FROM counter_sale_items WHERE counterSaleId=? AND firmId=?').all(id,firmId) as any[];
      const now=new Date().toISOString();
      if(Number(row.stockReserved||0)===1){
        for(const it of items){
          if(isServiceItem(db.prepare('SELECT type FROM items WHERE id=? AND firmId=?').get(it.itemId,firmId))) continue;
          const qty=Number(it.baseQuantity||0);
          if(qty>0){
            db.prepare('UPDATE items SET currentStock=currentStock+?,updatedAt=? WHERE id=? AND firmId=?').run(qty,now,it.itemId,firmId);
            if(it.batchId){
              db.prepare('UPDATE inventory_batches SET quantity=quantity+?,updatedAt=? WHERE id=? AND firmId=?').run(qty,now,it.batchId,firmId);
            }
            const godownId=it.godownId||resolveDefaultGodown(firmId).id;
            applyStoreStockForCounter(firmId,it.itemId,String(godownId),qty,it.name,true,now);
          }
        }
      }
      // Never physically delete a counter-sale transaction. A user-initiated
      // delete only changes its lifecycle state after stock restoration, so
      // the original transaction and audit trail remain recoverable.
      db.prepare("UPDATE counter_sales SET status='deleted',updatedAt=? WHERE id=? AND firmId=? AND status='open'").run(now,id,firmId);
      return {id,restoredItems:items.length,status:'deleted'};
    });
    res.json({success:true,data:result});
  }catch(e:any){res.status(400).json({error:e.message})}
});

router.post('/convert', (req:Request,res:Response)=>{
  try{
    const {firmId,ids=[]}=req.body;
    if(!firmId || !Array.isArray(ids) || !ids.length) return res.status(400).json({error:'firmId and at least one counter sale are required'});
    const now=new Date().toISOString(), documentId=uuidv4();
    const result=db.transaction(()=>{
      const placeholders=ids.map(()=>'?').join(',');
      const rows=db.prepare(`SELECT * FROM counter_sales WHERE firmId=? AND status='open' AND id IN (${placeholders}) ORDER BY createdAt`).all(firmId,...ids) as any[];
      if(!rows.length) throw new Error('No open counter sales selected');
      if(rows.length !== ids.length) throw new Error('One or more selected counter sales are no longer open or belong to another company');
      const itemRows=db.prepare(`SELECT * FROM counter_sale_items WHERE firmId=? AND counterSaleId IN (${placeholders}) ORDER BY createdAt`).all(firmId,...ids) as any[];
      if(!itemRows.length) throw new Error('Selected counter sales have no items');
      // Conversion never posts stock a second time. Any unreserved row is reserved
      // exactly once as part of conversion so Convert All remains safe.
      const unreserved=rows.filter(r=>Number(r.stockReserved||0)!==1);
      if(unreserved.length){
        const allowNegative=isNegativeStockAllowed(firmId);
        const godown=resolveDefaultGodown(firmId);
        for(const r of unreserved){
          const its=itemRows.filter(it=>it.counterSaleId===r.id);
          for(const it of its){
            const qty=Number(it.baseQuantity||it.quantity||0);
            const item=db.prepare('SELECT * FROM items WHERE id=? AND firmId=? AND isActive=1').get(it.itemId,firmId) as any;
            if(!item) throw new Error(`Item not found or inactive: ${it.name}`);
            if(qty<=0) throw new Error(`Invalid quantity for ${it.name}`);
            if(!isServiceItem(item) && !allowNegative && Number(item.currentStock||0)-qty < -0.0001) throw new Error(`Insufficient stock for ${item.name}. Available: ${Number(item.currentStock||0)}, Required: ${qty}`);
            if(!isServiceItem(item) && it.batchId){ const b=db.prepare('SELECT quantity FROM inventory_batches WHERE id=? AND firmId=?').get(it.batchId,firmId) as any; if(!b) throw new Error(`Selected batch not found for ${it.name}`); if(!allowNegative && Number(b.quantity||0)-qty < -0.0001) throw new Error(`Insufficient batch stock for ${it.name}`); }
          }
          const nowReserve=new Date().toISOString();
          for(const it of its){
            const itemForMovement=db.prepare('SELECT type FROM items WHERE id=? AND firmId=?').get(it.itemId,firmId);
            if(isServiceItem(itemForMovement)) continue;
            const qty=Number(it.baseQuantity||it.quantity||0);
            db.prepare('UPDATE items SET currentStock=currentStock-?,updatedAt=? WHERE id=? AND firmId=?').run(qty,nowReserve,it.itemId,firmId);
            if(it.batchId) db.prepare('UPDATE inventory_batches SET quantity=quantity-?,updatedAt=? WHERE id=? AND firmId=?').run(qty,nowReserve,it.batchId,firmId);
            applyStoreStockForCounter(firmId,it.itemId,String(it.godownId||godown.id),-qty,it.name,allowNegative,nowReserve);
            if(!it.godownId) db.prepare('UPDATE counter_sale_items SET godownId=?,updatedAt=? WHERE id=? AND firmId=?').run(godown.id,nowReserve,it.id,firmId);
          }
          db.prepare('UPDATE counter_sales SET stockReserved=1,stockReservedAt=?,updatedAt=? WHERE id=? AND firmId=?').run(nowReserve,nowReserve,r.id,firmId);
        }
      }
      const total=rows.reduce((s,r)=>s+Number(r.total||0),0); const roundOff=rows.reduce((s,r)=>s+Number(r.roundOff||0),0);
      const taxTotal=itemRows.reduce((s,it)=>s+Number(it.taxAmount||0),0);
      const discountTotal=itemRows.reduce((s,it)=>{const d=Number(it.discountAmount ?? ((Number(it.price||0)*Number(it.quantity||0))-(Number(it.amount||0))));return s+(it.gstPriceMode==='inclusive'&&Number(it.taxRate||0)>0?d/(1+Number(it.taxRate||0)/100):d);},0);
      const seriesSetting=getModuleSettings(firmId,'sale_invoice');
      let docNumber=''; let seriesId:any=null;
      if(seriesSetting.multiSeriesEnabled){ const ds=db.prepare('SELECT id FROM series WHERE firmId=? AND transactionType=? AND isActive=1 AND isDefault=1 LIMIT 1').get(firmId,'sale_invoice') as any; if(ds){const g=generateSeriesNumber(ds.id);docNumber=g.documentNumber;seriesId=g.seriesId;} }
      if(!docNumber){const firm=db.prepare('SELECT invoicePrefix,invoiceNumber FROM firms WHERE id=?').get(firmId) as any;docNumber=`${firm?.invoicePrefix||'INV'}-${String(firm?.invoiceNumber||1).padStart(4,'0')}`;db.prepare('UPDATE firms SET invoiceNumber=invoiceNumber+1 WHERE id=?').run(firmId)}
      const cols=new Set((db.prepare('PRAGMA table_info(documents)').all() as any[]).map(c=>c.name));
      const vals:any={id:documentId,firmId,documentType:'sale_invoice',documentNumber:docNumber,seriesId,documentDate:new Date().toISOString().slice(0,10),documentTime:new Date().toTimeString().slice(0,8),partyId:null,partyName:'Counter Sale / Walk-in',partyType:'customer',phone:'',billingAddress:'',shippingAddress:'',transactionType:'cash',status:'active',subtotal:total-taxTotal+discountTotal,discountAmount:discountTotal,discountPercentage:0,taxAmount:taxTotal,shippingCharges:0,packagingCharges:0,adjustment:0,roundOff,total,paidAmount:total,balanceAmount:0,paymentType:'cash',description:`Converted from Counter Sale: ${rows.map(r=>`#${r.counterNo}`).join(', ')}`,createdAt:now,updatedAt:now};
      const dc=Object.keys(vals).filter(k=>cols.has(k)); db.prepare(`INSERT INTO documents (${dc.join(',')}) VALUES (${dc.map(()=>'?').join(',')})`).run(...dc.map(k=>vals[k]));
      const icols=new Set((db.prepare('PRAGMA table_info(document_items)').all() as any[]).map(c=>c.name));
      for(const it of itemRows){const v:any={id:uuidv4(),documentId,firmId,itemId:it.itemId,name:it.name,description:'',hsnCode:null,quantity:it.quantity,unit:it.unit,unitId:it.unitId,isSecondaryUnit:it.isSecondaryUnit,baseQuantity:it.baseQuantity,secondaryQuantity:isServiceItem(db.prepare('SELECT type FROM items WHERE id=? AND firmId=?').get(it.itemId,firmId))?0:it.secondaryQuantity,secondaryUnitId:isServiceItem(db.prepare('SELECT type FROM items WHERE id=? AND firmId=?').get(it.itemId,firmId))?null:it.secondaryUnitId,price:it.price,discount:Number(it.discountPercentage||0),discountType:'percentage',discountPercentage:Number(it.discountPercentage||0),discountAmount:(Number(it.discountAmount ?? ((Number(it.price||0)*Number(it.quantity||0))-(Number(it.amount||0))))/(it.gstPriceMode==='inclusive'&&Number(it.taxRate||0)>0?(1+Number(it.taxRate||0)/100):1)),taxRate:Number(it.taxRate)||0,taxAmount:Number(it.taxAmount)||0,amount:it.amount,batchId:isServiceItem(db.prepare('SELECT type FROM items WHERE id=? AND firmId=?').get(it.itemId,firmId))?null:it.batchId,batchNumber:isServiceItem(db.prepare('SELECT type FROM items WHERE id=? AND firmId=?').get(it.itemId,firmId))?null:it.batchNumber,batchBarcode:null,expiryDate:null,expiryMonth:it.expiryMonth,expiryYear:it.expiryYear,mfgDate:it.mfgDate,packing:it.packing,freeQuantity:Number(it.freeQuantity||0),mrp:it.mrp,sellingRate:it.sellingRate||it.price,markup:0,manufacturingRate:0,schemeBuyQty:Number(it.schemeBuyQty||0),schemeFreeQty:Number(it.schemeFreeQty||0),createdAt:now,updatedAt:now};const c=Object.keys(v).filter(k=>icols.has(k));db.prepare(`INSERT INTO document_items (${c.join(',')}) VALUES (${c.map(()=>'?').join(',')})`).run(...c.map(k=>v[k]));}
      db.prepare(`UPDATE counter_sales SET status='converted',convertedDocumentId=?,updatedAt=? WHERE id IN (${placeholders}) AND firmId=?`).run(documentId,now,...ids,firmId);
      return {documentId,documentNumber:docNumber,convertedCount:rows.length,total,roundOff};
    });
    res.json({success:true,data:result});
  }catch(e:any){res.status(400).json({error:e.message})}
});

export default router;



