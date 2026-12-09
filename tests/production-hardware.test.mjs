import assert from "node:assert/strict";
import { test } from "node:test";
import { productionWriteGranted } from "../production-write-gate.js";
import { createHardwareVerificationOptions, createHardwareWriteOptions } from "../production-hardware.js";
import { createWorker } from "../worker.js";

const owner = {githubLogin:"loperkin"}, env = {GENIUSLINK_PRODUCTION_WRITE_ENABLED:"true"};
const scopes = (scope, props=owner) => ({props,auth:{scope}});
const reads = createHardwareVerificationOptions(), writes = createHardwareWriteOptions();
test("production create/edit require the owner, both scopes, and explicit worker enablement", () => {
  for (const ctx of [{},scopes(["mcp:read"]),scopes(["mcp:write"]),scopes(["mcp:read","mcp:write"],{githubLogin:"other"})]) {
    assert.equal(productionWriteGranted(ctx,env),false);
  }
  assert.equal(productionWriteGranted(scopes(["mcp:read","mcp:write"]),{}),false);
  assert.equal(productionWriteGranted(scopes(["mcp:read","mcp:write"]),env),true);
  assert.deepEqual(reads.tools.map(t=>t.name),["geniuslink_verify_amazon_us_hardware_link"]);
  assert.deepEqual(writes.tools.map(t=>t.name),["geniuslink_verify_amazon_us_hardware_link","geniuslink_create_amazon_us_link","geniuslink_edit_hardware_link"]);
});
test("read token cannot invoke writes; a write token gets no mutation without an operator policy", async t => {
  t.mock.method(globalThis,"fetch",()=>assert.fail("No vendor request allowed"));
  const enabled={...env,MCP_AUTH_TOKEN:"test"};
  const req = name => new Request("https://example.com/mcp",{method:"POST",headers:{Authorization:"Bearer test"},
    body:JSON.stringify({jsonrpc:"2.0",method:"tools/call",id:1,params:{name,arguments:name.includes("edit")?
      {shortCode:"pip"+"a".repeat(20),expectedAsin:"B0FYRHZH88",asin:"B07JGPZ9J9"}:{asin:"B07JGPZ9J9"}}})});
  for(const name of ["geniuslink_create_amazon_us_link","geniuslink_edit_hardware_link","geniuslink_apply_simple_link"]){
    const read = await (await createWorker(reads).fetch(req(name),enabled)).json();
    const write = await (await createWorker(writes).fetch(req(name),enabled)).json();
    assert.equal(read.result.isError,true);
    assert.equal(write.result.isError,true);
    assert.match(write.result.content[0].text, /policy unavailable|Unknown tool/);
  }
});

test("valid production verifier reads exact inventory and checks one fixed US preview", async t => {
  const asin = "B0FYRHZH88", product = "https://www.amazon.com/dp/"+asin, requests=[];
  t.mock.method(globalThis,"fetch",async (url, request)=>{
    requests.push([url.origin,request.method]);
    if(url.origin==="https://api.geni.us") {
      assert.equal(url.pathname,"/v1/links/list");
      return Response.json({Username:"example",Results:[{ShortUrlCode:"Example1", Domain:"geni.us", Tsid:449810,
        ProductUrl:product+"?linkCode=ogi&th=1", DestinationUrl:"https://geni.us/Proxy.ashx?TSID=449810&GR_URL="+encodeURIComponent(product),
        HasOverride:false, LinkCreatorSetting:"Simple", SkipAffiliateRedirect:false, IsArchived:0}]});
    }
    assert.equal(String(url),"https://geni.us/Example1/iso2/us");
    assert.equal(request.redirect,"manual");
    assert.equal(request.headers,undefined);
    return new Response(null,{status:302,headers:{Location:product+"?tag=expected-20"}});
  });
  const got=await reads.call("geniuslink_verify_amazon_us_hardware_link",{asin},{
    GENIUSLINK_API_KEY:"test",GENIUSLINK_API_SECRET:"test",GENIUSLINK_HARDWARE_VERIFY_ACCOUNT:"example",
    GENIUSLINK_HARDWARE_VERIFY_GROUP:"449810",GENIUSLINK_HARDWARE_AMAZON_US_TAG:"expected-20"});
  assert.equal(got.status,"verified_existing");
  assert.deepEqual(requests,[["https://api.geni.us","GET"],["https://geni.us","HEAD"]]);
});
