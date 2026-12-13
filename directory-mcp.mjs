import http from 'node:http';
import {readFileSync} from 'node:fs';
const catalog = JSON.parse(readFileSync(new URL('./registry.json',import.meta.url),'utf8'));
const byId = new Map(catalog.listings.map(row=>[row.id,row]));
const allowedOrigins = new Set(['https://directory.lean.trading','https://lean-ecosystem-directory.onrender.com','https://lean-directory-mcp.onrender.com']);
const versions = ['2025-11-25','2025-06-18','2025-03-26'];
const categories = [...new Set(catalog.listings.map(row=>row.category))];
const properties = {
  query:{type:'string',maxLength:160,description:'Case-insensitive words matched across listing metadata.'},
  category:{type:'string',enum:categories},
  limit:{type:'integer',minimum:1,maximum:20,default:10},
  offset:{type:'integer',minimum:0,maximum:10000,default:0}
};
const annotations = {readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
const tools=[
  {name:'search_directory',description:'Search public Lean and Solana directory listings. Listings are not audits or certification.',annotations,inputSchema:{type:'object',properties,additionalProperties:false}},
  {name:'get_listing',description:'Return a public catalog entry by exact ID, with its links and source attribution when available.',annotations,inputSchema:{type:'object',properties:{id:{type:'string',minLength:1,maxLength:160}},required:['id'],additionalProperties:false}},
  {name:'directory_status',description:'Read the current catalog size, category counts, and public resource links.',annotations,inputSchema:{type:'object',properties:{},additionalProperties:false}}
];
const isObj=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const links={directory:'https://directory.lean.trading/',registry:'https://directory.lean.trading/registry.json',skill:'https://directory.lean.trading/SKILL.md'};
const toolResult=(value,isError=false)=>({content:[{type:'text',text:JSON.stringify(value)}],...(isError?{isError}:{structuredContent:value})});
function callTool(params) {
  const def=tools.find(t=>t.name===params?.name);
  if(!def)return null;
  const a=params.arguments===undefined?{}:params.arguments;
  if(!isObj(a)||Object.keys(a).some(k=>!Object.hasOwn(def.inputSchema.properties,k)))return toolResult({error:'Invalid arguments'},true);
  if(def.name==='get_listing'){
    if(typeof a.id!=='string'||!a.id.length||a.id.length>160)return toolResult({error:'Invalid listing ID'},true);
    const listing=byId.get(a.id);
    return listing?toolResult({listing}):toolResult({error:'Listing not found'},true);
  }
  if(def.name==='directory_status'){
    return toolResult({listings:catalog.listings.length,categories:Object.fromEntries(categories.map(c=>[c,catalog.listings.filter(x=>x.category===c).length])),...links});
  }
  const {limit=10,offset=0,category,query=''}=a;
  if((category!==undefined&&!categories.includes(category))||typeof query!=='string'||query.length>160||!Number.isInteger(limit)||limit<1||limit>20||!Number.isInteger(offset)||offset<0||offset>10000)return toolResult({error:'Invalid search arguments'},true);
  const words=query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched=catalog.listings.filter(r=>(!category||r.category===category)&&words.every(w=>Object.values(r).filter(v=>typeof v==='string').join(' ').toLowerCase().includes(w)));
  return toolResult({total:matched.length,offset,nextOffset:offset+limit<matched.length?offset+limit:null,listings:matched.slice(offset,offset+limit)});
}
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Content-Type':'application/json; charset=utf-8','Vary':'Origin'};
function respond(res,status,body,extra={}) {res.writeHead(status,{...headers,...extra});res.end(body===undefined?undefined:JSON.stringify(body));}
const rpcError=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
async function handler(req,res) {
  const path=req.url?.split('?')[0];
  if(path==='/healthz'&&req.method==='GET')return respond(res,200,{ok:true});
  if(path!=='/mcp')return respond(res,404,{error:'Not found'});
  const origin=req.headers.origin;
  if(origin!==undefined&&!allowedOrigins.has(origin))return respond(res,403,{error:'Origin not allowed'});
  const cors=origin?{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'Content-Type, MCP-Protocol-Version','Access-Control-Allow-Methods':'POST, OPTIONS'}:{};
  const send=(s,v,h)=>respond(res,s,v,{...cors,...h});
  if(req.method==='OPTIONS'&&origin)return send(204);
  if(req.method!=='POST')return send(405,{error:'This stateless MCP endpoint uses POST. See '+links.skill},{Allow:'POST, OPTIONS'});
  const version=req.headers['mcp-protocol-version'];
  if(version!==undefined&&!versions.includes(version))return send(400,rpcError(null,-32600,'Unsupported MCP protocol version'));
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??''))return send(415,rpcError(null,-32600,'Use Content-Type: application/json'));
  const max=8192;
  if(Number(req.headers['content-length'])>max) {req.resume();return send(413,{error:'Request too large'},{Connection:'close'});}
  let body;
  try{
    const chunks=[];let size=0;
    for await(const chunk of req){size+=chunk.length;if(size>max){send(413,{error:'Request too large'},{Connection:'close'});return;}chunks.push(chunk);}
    body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  }catch{if(!res.headersSent)send(400,rpcError(null,-32700,'Parse error'));return;}
  if(!isObj(body)||body.jsonrpc!=='2.0'||(body.id!==undefined&&typeof body.id!=='string'&&!(typeof body.id==='number'&&Number.isFinite(body.id))))return send(400,rpcError(null,-32600,'Invalid JSON-RPC message'));
  if(body.id===undefined&&(typeof body.method==='string'||Object.hasOwn(body,'result')||Object.hasOwn(body,'error')))return send(202);
  if(body.id===undefined||typeof body.method!=='string')return send(400,rpcError(null,-32600,'Invalid request'));
  const ok=result=>send(200,{jsonrpc:'2.0',id:body.id,result});
  const err=(code,message)=>send(200,rpcError(body.id,code,message));
  if(body.method==='initialize'){
    const p=body.params;
    if(!isObj(p)||typeof p.protocolVersion!=='string'||!isObj(p.capabilities)||!isObj(p.clientInfo))return err(-32602,'Invalid initialize parameters');
    return ok({protocolVersion:versions.includes(p.protocolVersion)?p.protocolVersion:versions[0],serverInfo:{name:'lean-directory',version:'1.0.0'},capabilities:{tools:{}},instructions:'Read-only public catalog. Source-reported evidence is not certification.'});
  }
  if(body.method==='ping')return ok({});
  if(body.method==='tools/list')return ok({tools});
  if(body.method==='tools/call'){
    const value=callTool(body.params);
    return value?ok(value):err(-32602,'Unknown tool');
  }
  return err(-32601,'Method not found');
}
const server=http.createServer({requestTimeout:10000,headersTimeout:8000,maxHeaderSize:8192},(req,res)=>handler(req,res).catch(()=>{if(!res.headersSent)respond(res,500,rpcError(null,-32603,'Internal error'));else res.end();}));
server.listen(Number(process.env.PORT||8080),process.env.HOST||'127.0.0.1');
