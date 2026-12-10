import http from 'http';
import { WebSocket, WebSocketServer } from 'ws';

type Peer = { socket: WebSocket; firmId: string; deviceId: string; email: string; accountSessionToken: string };
const peers = new Set<Peer>();
const MAX_AUTH_MS = 8000;
const MAX_CONNECTIONS_PER_FIRM_DEVICE = 4;

function cloudConfig() {
  const endpoint=String(process.env.BMAX_PHP_ACCOUNT_API_URL||'').trim();
  const token=String(process.env.BMAX_PHP_ACCOUNT_API_TOKEN||'').trim();
  if(!/^https:\/\//i.test(endpoint)||!token) throw new Error('Cloud sync is not configured.');
  return {endpoint,token};
}
async function validateSession(email:string,accountSessionToken:string,firmId:string,deviceId:string) {
  const {endpoint,token}=cloudConfig();
  const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json','x-bmax-api-token':token},body:JSON.stringify({action:'sync_exchange',email,accountSessionToken,firmId,deviceId,cursor:0,baselineCursor:0,changes:[]}),signal:AbortSignal.timeout(12000)});
  const result:any=await response.json().catch(()=>({}));
  if(!response.ok||result?.success!==true) throw new Error('Cloud session or company authorization failed.');
}
async function persistAcknowledgement(peer:Peer,changeId:string) {
  const {endpoint,token}=cloudConfig();
  const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json','x-bmax-api-token':token},body:JSON.stringify({action:'sync_ack',email:peer.email,accountSessionToken:peer.accountSessionToken,firmId:peer.firmId,deviceId:peer.deviceId,changeIds:[changeId]}),signal:AbortSignal.timeout(10000)});
  const result:any=await response.json().catch(()=>({}));
  if(!response.ok||result?.success!==true) throw new Error('Cloud acknowledgement was not persisted.');
}
export function attachRealtimeSync(server:http.Server) {
  const wss=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:16*1024});
  server.on('upgrade',(request,socket,head)=>{
    const pathname=String(request.url||'').split('?')[0];
    if(pathname!=='/api/v1/sync/realtime'){socket.destroy();return;}
    const origin=String(request.headers.origin||'');
    const forwardedProto=String(request.headers['x-forwarded-proto']||'').split(',')[0].trim().toLowerCase();
    if ((process.env.RENDER==='true'||Boolean(process.env.RENDER_SERVICE_ID)) && forwardedProto!=='https') { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');socket.destroy();return; }
    if(origin && origin!=='null' && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');socket.destroy();return; }
    wss.handleUpgrade(request,socket,head,ws=>wss.emit('connection',ws,request));
  });
  wss.on('connection',(ws:WebSocket)=>{
    let peer:Peer|null=null;
    const authTimer=setTimeout(()=>{if(!peer)ws.close(4401,'Authentication timeout');},MAX_AUTH_MS);
    ws.on('message',async raw=>{
      let message:any;try{message=JSON.parse(raw.toString());}catch{ws.close(4400,'Invalid message');return;}
      if(!peer){
        if(message?.type!=='auth'){ws.close(4401,'Authentication required');return;}
        const email=String(message.email||'').trim().toLowerCase();
        const accountSessionToken=String(message.accountSessionToken||'').trim();
        const firmId=String(message.firmId||'').trim();
        const deviceId=String(message.deviceId||'').trim();
        if(!/^\S+@\S+\.\S+$/.test(email)||! /^[a-f0-9]{64}$/i.test(accountSessionToken)||! /^[a-zA-Z0-9._:-]{1,100}$/.test(firmId)||! /^(?:BMAX-[A-Za-z0-9][A-Za-z0-9._:-]{11,123}|[A-Za-z0-9][A-Za-z0-9._:-]{19,127})$/i.test(deviceId)){ws.close(4401,'Invalid identity');return;}
        try{
          await validateSession(email,accountSessionToken,firmId,deviceId);
          const same=Array.from(peers).filter(p=>p.firmId===firmId&&p.deviceId===deviceId);
          if(same.length>=MAX_CONNECTIONS_PER_FIRM_DEVICE) same[0].socket.close(4429,'Connection replaced');
          peer={socket:ws,firmId,deviceId,email,accountSessionToken};peers.add(peer);clearTimeout(authTimer);
          ws.send(JSON.stringify({type:'sync.ready',firmId,deviceId,serverTime:new Date().toISOString()}));
        }catch{ws.close(4403,'Company authorization failed');}
        return;
      }
      if(message?.type==='ping') ws.send(JSON.stringify({type:'pong',serverTime:new Date().toISOString()}));
      // Client acknowledgements are telemetry only; local SQLite checkpoints remain authoritative.
      if(message?.type==='sync.ack' && message.firmId===peer.firmId && message.deviceId===peer.deviceId && typeof message.changeId==='string' && message.changeId.length<=128) {
        try{await persistAcknowledgement(peer,message.changeId);ws.send(JSON.stringify({type:'sync.ack.received',changeId:message.changeId,persisted:true}));}
        catch{ws.send(JSON.stringify({type:'sync.ack.failed',changeId:message.changeId}));}
      }
    });
    ws.on('close',()=>{clearTimeout(authTimer);if(peer)peers.delete(peer);});
    ws.on('error',()=>{clearTimeout(authTimer);if(peer)peers.delete(peer);});
  });
  const heartbeat=setInterval(()=>{for(const peer of peers){if(peer.socket.readyState===WebSocket.OPEN)peer.socket.ping();}},25000);
  wss.on('close',()=>clearInterval(heartbeat));
  return wss;
}
export function publishSyncAvailable(firmId:string,sourceDeviceId:string,changeIds:string[],cursor?:number) {
  if(!firmId||!changeIds.length)return 0;
  const payload=JSON.stringify({type:'sync.available',firmId,sourceDeviceId,changeIds:changeIds.slice(0,100),cursor:Number.isFinite(Number(cursor))?Number(cursor):undefined,serverTime:new Date().toISOString()});
  let delivered=0;
  for(const peer of peers){if(peer.firmId!==firmId||peer.deviceId===sourceDeviceId||peer.socket.readyState!==WebSocket.OPEN)continue;peer.socket.send(payload);delivered++;}
  return delivered;
}
