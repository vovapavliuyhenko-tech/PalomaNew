// Локальная интеграционная проверка с @electric-sql/pglite, без банковских запросов.
const { PGlite } = require("@electric-sql/pglite");
const assert = require("node:assert/strict");
const Module = require("node:module");
const load = Module._load;
const offline = new Set(["catalog"]);
class Pool {
  constructor({connectionString}) {
    this.name = connectionString;
    if (this.name !== "catalog") this.db = new PGlite();
  }
  on() {}
  release() {}
  async connect() {
    if (offline.has(this.name)) throw new Error("offline");
    return this;
  }
  async query(sql,args) {
    await this.connect();
    return this.db.query(sql,args || []);
  }
}
Module._load = function(id,...args) {
  return id === "pg" ? {Pool} : load.call(this,id,...args);
};
Object.assign(process.env,{DATABASE_URL:"catalog",ORDERS_DATABASE_URL:"main",
  STANDBY_DATABASE_URL:"reserve",PK_USER:"test",PK_PASSWORD:"test",
  PK_SECRET:"test",TG_BOT_TOKEN:"",TG_CHAT_ID:""});
let invoices = 0;
global.fetch = async url => {
  if (String(url).includes("preview")) invoices++;
  return Response.json({token:"test",invoice_id:"mock"});
};
const api = require("./index");
delete global.window;
async function post(orderId, price=10587) {
  const response = await api.handler({httpMethod:"POST",headers:{origin:"https://paloma.website",
    "content-type":"application/json","x-forwarded-for":"127.0.0.1"},queryStringParameters:{a:"create"},
    body:JSON.stringify({orderId,items:[{id:"ny-paloma-circus-one",name:"Время волшебства",price,qty:1}],
      delivery:0,deliveryInfo:{date:"2026-12-29"}})});
  const d = JSON.parse(response.body);
  console.log(response.statusCode,d);
  return d;
}
(async()=>{
  assert.ok((await post("ORD-TEST00",1)).error);
  assert.equal((await post("ORD-TEST01")).total,10587);
  assert.ok((await post("ORD-TEST01")).paymentUrl);
  assert.equal(invoices,1);
  offline.add("main");
  assert.equal((await post("ORD-TEST02")).retryStandby,true);
  const orderid="ORD-TEST02-R1";
  assert.equal((await post(orderid)).total,10587);
  assert.equal((await require("./crm").list()).partial,true);
  offline.delete("main");
  const sum="10587.00",clientid="Test",id="9876";
  const key=require("crypto").createHash("md5").update(id+sum+clientid+orderid+"test").digest("hex");
  for(let i=0;i<2;i++){
    const r=await api._handleWebhook({body:new URLSearchParams({sum,orderid,clientid,id,key}).toString()});
    assert.equal(r.statusCode,200);
  }
  const list=await require("./crm").list();
  assert.equal(list.orders.length,2);
  assert.ok(list.orders.some(x=>x.kind==="online_paid"));
  let tokens = 0;
  global.fetch = async url => {
    if (url.includes("preview")) {
      invoices++;
      throw new Error("lost response");
    }
    if (!tokens++) throw new Error("connection reset");
    return Response.json({token:"test"});
  };
  assert.ok((await post("ORD-TEST04")).invoiceUnknown);
  assert.ok((await post("ORD-TEST04")).error);
  assert.equal(tokens,2);
  offline.add("reserve");
  assert.equal((await post("ORD-TEST03-R1")).retryStandby,false);
  assert.equal(invoices,3);
  console.log("OK");
})().catch(err=>{console.error(err);process.exitCode=1;});
