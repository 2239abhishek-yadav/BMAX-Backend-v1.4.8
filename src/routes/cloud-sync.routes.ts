import { Router, Request, Response } from 'express';
const router=Router();
// Public, non-sensitive deployment probe. It confirms that the currently
// deployed Render service has loaded this Cloud Sync router without exposing
// account, firm, pairing, or database information.
router.get('/health',(_req:Request,res:Response)=>res.json({success:true,service:'bmax-cloud-sync',route:'POST /exchange',version:'1.4.13'}));
function getConfig(){const endpoint=String(process.env.BMAX_PHP_ACCOUNT_API_URL||'').trim();const token=String(process.env.BMAX_PHP_ACCOUNT_API_TOKEN||'').trim();if(!/^https:\/\//i.test(endpoint)||!token){const e:any=new Error('Hostinger Cloud Sync is not configured.');e.status=503;throw e;}return {endpoint,token};}
function sessionDetails(req:Request){const accountSessionToken=String(req.headers['x-bmax-account-session']||'').trim();const email=String(req.headers['x-bmax-user-email']||'').trim().toLowerCase();const firmId=String(req.headers['x-bmax-firm-id']||'').trim();if(!/^[a-f0-9]{64}$/.test(accountSessionToken)||!/^\S+@\S+\.\S+$/.test(email)||!/^[a-zA-Z0-9._:-]{1,100}$/.test(firmId)){const e:any=new Error('Please sign in again and select a company before synchronizing.');e.status=401;throw e;}return {accountSessionToken,email,firmId};}
router.post('/exchange',async(req:Request,res:Response)=>{
  try{
    const session=sessionDetails(req);const changes=Array.isArray(req.body?.changes)?req.body.changes:[];if(changes.length>25)return res.status(413).json({success:false,error:'A maximum of 25 changes can be synchronized in one batch.'});
    const cursor=Math.max(0,Math.floor(Number(req.body?.cursor)||0));const baselineCursor=Math.max(0,Math.floor(Number(req.body?.baselineCursor)||0));const {endpoint,token}=getConfig();
    const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json','x-bmax-api-token':token},body:JSON.stringify({action:'sync_exchange',...session,cursor,baselineCursor,changes}),signal:AbortSignal.timeout(45000)});
    const result:any=await response.json().catch(()=>({}));if(!response.ok||result?.success!==true){const e:any=new Error(result?.error||`Cloud Sync returned HTTP ${response.status}`);e.status=response.status;e.code=String(result?.code||'HOSTINGER_SYNC_ERROR');e.requestId=String(result?.requestId||'');throw e;}
    return res.json({success:true,data:result.data});
  }catch(err:any){const status=Number(err?.status||502);console.error('[B-MAX Cloud Sync]',{status,error:String(err?.message||'Cloud Sync failed').slice(0,180)});return res.status(status>=400&&status<600?status:502).json({success:false,error:err?.message||'Cloud Sync failed.',code:String(err?.code||'CLOUD_SYNC_RELAY_ERROR'),requestId:String(err?.requestId||'')});}
});
export default router;
