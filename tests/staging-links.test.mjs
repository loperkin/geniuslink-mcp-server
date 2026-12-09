import assert from "node:assert/strict";
import { test } from "node:test";
import { createHardwareWriteOptions, createHardwareVerificationOptions, createStagingOptions } from "../staging-links.js";
import { StagingApprovalLedger } from "../staging-approval-ledger.js";
import { createWorker } from "../worker.js";

const amazon = "https://www.amazon.com/dp/B0H6MDZC4R";
const govee = "https://us.govee.com/products/govee-cob-strip-light-2?variant=47772751298745";
const direct = "https://www.awin1.com/cread.php?awinmid=1&awinaffid=2&ued=" + encodeURIComponent(govee);
const env = {
  GENIUSLINK_API_KEY: "synthetic", GENIUSLINK_API_SECRET: "synthetic", MCP_AUTH_TOKEN: "local-test",
  GENIUSLINK_STAGING_RETAILER_HOSTS: "www.amazon.com,us.govee.com,www.awin1.com",
  GENIUSLINK_STAGING_SCRATCH_ACCOUNT: "scratch"
};
const previews = "geniuslink_preview_simple_link";
const writes = "geniuslink_apply_simple_link";
const choices = "geniuslink_prepare_choice_page";
const create = { action: "create", url: amazon, groupId: 3 };
const record = (url, code = "hwrU", extra = {}) => ({
  ProductUrl: url, DestinationUrl: url, ShortUrlCode: code, Domain: "geni.us", Tsid: 3,
  AffiliationDisabled: false, SkipAffiliateRedirect: false, HasOverride: false, LinkCreatorSetting: "Simple", ...extra
});

function fixture(t, startingRows, { timeout = false, editReadback = {}, username = "scratch", writeStatus = 200, onCreate, onHead, expectedGroup = 3, writeFailure = {errorMessage:"Provider details not for chat"} } = {}) {
  const rows = startingRows.slice();
  const mutations = [];
  const reads = [], redirects = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    if (request.method === "HEAD") {
      assert.equal(url.origin, "https://geni.us");
      assert.match(url.pathname, /^\/[A-Za-z0-9]{1,80}\/iso2\/us$/);
      assert.equal(url.search, "");
      assert.equal(request.redirect, "manual");
      assert.equal(request.headers, undefined);
      assert.ok(request.signal);
      redirects.push(url);
      if (onHead) return onHead(url);
      const target = rows.find(row => row.ShortUrlCode === url.pathname.split("/")[1])?.ProductUrl;
      assert.ok(target);
      return new Response(null, {status: 302, headers: {Location: target + "?tag=expected-20"}});
    }
    assert.equal(url.origin, "https://api.geni.us");
    assert.equal(request.redirect, "manual");
    if (request.method === "GET") {
      assert.equal(url.pathname, "/v1/links/list");
      assert.equal(url.searchParams.get("includeArchived"), "true");
      reads.push(url);
      return Response.json({ Username: username, ErrorMessage: "", Results: rows.slice(+url.searchParams.get("skip"), +url.searchParams.get("skip") + 50) });
    }
    assert.equal(request.method, "POST");
    mutations.push(url);
    if (writeStatus !== 200) return Response.json(writeFailure, {status:writeStatus});
    if (url.pathname === "/v3/shorturls") {
      assert.equal(request.body, undefined);
      assert.equal(new Headers(request.headers).has("Content-Type"), false);
      const vanity = url.searchParams.get("vanityCode");
      assert.deepEqual([...url.searchParams.keys()].sort(), vanity ? ["groupId", "url", "vanityCode"] : ["groupId", "url"]);
      assert.equal(url.searchParams.get("groupId"), String(expectedGroup));
      if (onCreate) onCreate(rows, url.searchParams.get("url"));
      else rows.push(record(url.searchParams.get("url"), vanity || "AutoZ17"));
    } else {
      assert.equal(url.pathname, "/v1/links/update");
      assert.equal(url.searchParams.get("Domain"), "geni.us");
      assert.equal(url.searchParams.get("Tsid"), "3");
      const target = rows.find(row => row.ShortUrlCode === url.searchParams.get("ShortUrlCode"));
      target.ProductUrl = url.searchParams.get("NewUrl");
      target.DestinationUrl = target.ProductUrl;
      Object.assign(target, editReadback);
    }
    if (timeout) throw new Error("Response interrupted");
    return Response.json({});
  });
  return { mutations, reads, rows, redirects };
}

function authorize(plan) {
  const kv = new Map();
  const ledger = new StagingApprovalLedger({ storage: { kv: {
    get: key => kv.get(key), put: (key, value) => kv.set(key, value)
  }, transactionSync: operation => operation() } });
  return {
    ...env, GENIUSLINK_STAGING_APPROVAL: plan.approval,
    GENIUSLINK_STAGING_SCRATCH_ACCOUNT: "scratch", GENIUSLINK_STAGING_SCRATCH_GROUP: "3",
    GENIUSLINK_STAGING_APPROVAL_EXPIRES: new Date(Date.now() + 60_000).toISOString(),
    GENIUSLINK_STAGING_APPROVAL_LEDGER: {
      getByName: () => ({ fetch: (url, options) => ledger.fetch(new Request(url, options)) })
    }
  };
}

test("production remains read-only; staging read scope exposes two previews", async () => {
  const request = () => new Request("https://example.com/mcp", {
    method: "POST", headers: { Authorization: "Bearer local-test" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  });
  const listed = async worker => (await (await worker.fetch(request(), env)).json()).result.tools.map(tool => tool.name);
  const prod = await listed(createWorker());
  assert.equal(prod.length, 7);
  assert.equal(prod.includes(writes), false);
  assert.deepEqual(await listed(createWorker(createStagingOptions(false))), [...prod, previews, choices]);
});

test("preserves existing product URL and disallows editing its Interstitial", async t => {
  const { mutations } = fixture(t, [record(amazon + "?linkCode=ogi&th=1", "hwrU", {
    HasOverride: true, LinkCreatorSetting: "Interstitial"
  })]);
  const options = createStagingOptions(false);
  const result = await options.call(previews, create, env);
  assert.equal(result.status, "reuse_existing");
  assert.equal(result.matchingLinks[0].shortCode, "hwrU");
  await assert.rejects(options.call(previews, { ...create, action: "edit", shortCode: "hwrU" }, env),
    /dashboard review/);
  await assert.rejects(options.call(writes, { ...create, approval: "a".repeat(64) }, env), /operator approval/);
  assert.equal(mutations.length, 0);
});

test("prepares a two-retailer page and rejects mismatched buttons", async t => {
  const { mutations } = fixture(t, [record(amazon)]);
  const options = createStagingOptions(false);
  const destinations = [
    { retailer: "Amazon", url: amazon + "?tag=example-20", productUrl: amazon },
    { retailer: "Govee", url: direct, productUrl: govee }
  ];
  const result = await options.call(choices, { title: "Cabinet lighting", destinations }, env);
  assert.equal(result.status, "dashboard_review_required");
  assert.equal(result.destinations[0].existingLinks[0].shortCode, "hwrU");
  assert.equal(result.destinations[1].url, direct);
  destinations[1].url = amazon;
  await assert.rejects(options.call(choices, { title: "Wrong SKU", destinations }, env), /does not match/);
  assert.equal(mutations.length, 0);
});

test("exact create approval, deterministic vacancy and ambiguous response readback", async t => {
  const { mutations } = fixture(t, [], { timeout: true });
  const options = createStagingOptions(true);
  const plan = await options.call(previews, create, env);
  assert.match(plan.plan.shortCode, /^pip[0-9a-f]{20}$/);
  assert.equal((await options.call(previews, { ...create, url: amazon + "?tag=other-20" }, env)).plan.shortCode, plan.plan.shortCode);
  await assert.rejects(options.call(writes, { ...create, approval: plan.approval }, env), /operator approval/);
  const enabled = authorize(plan);
  await assert.rejects(options.call(writes, { ...create, url: govee, approval: plan.approval }, enabled), /changed/);
  assert.equal((await options.call(writes, { ...create, approval: plan.approval }, enabled)).status, "readback_verified");
  assert.equal((await options.call(writes, { ...create, approval: plan.approval }, enabled)).status, "reuse_existing");
  assert.equal(mutations.length, 1);
});

test("edit approval binds prior metadata and only the chosen Simple link changes", async t => {
  const shortCode = "pip00000000000000000000";
  const { mutations, rows } = fixture(t, [record(amazon, shortCode), record(amazon + "/not-the-target", "stable")]);
  const options = createStagingOptions(true);
  const edit = { action: "edit", shortCode, url: govee, groupId: 3 };
  const plan = await options.call(previews, edit, env);
  const enabled = authorize(plan);
  rows[0].Notes = "changed";
  await assert.rejects(options.call(writes, { ...edit, approval: plan.approval }, enabled), /dashboard review/);
  delete rows[0].Notes;
  assert.equal((await options.call(writes, { ...edit, approval: plan.approval }, enabled)).status, "readback_verified");
  assert.equal(rows[1].ProductUrl, amazon + "/not-the-target");
  assert.equal(mutations.length, 1);
});

test("validates the embedded destination before returning a write plan", async t => {
  const { mutations } = fixture(t, []);
  const options = createStagingOptions(false);
  const prefix = direct.split("ued=")[0] + "ued=";
  for (const target of ["https://elsewhere.invalid/product", "http://us.govee.com/product", direct]) {
    await assert.rejects(options.call(previews, { ...create, url: prefix + encodeURIComponent(target) }, env),
      /allowlist|Nested/);
  }
  await assert.rejects(options.call(previews, { ...create, url: direct + "&ued=" + encodeURIComponent(govee) }, env),
    /Unsupported tracking wrapper/);
  assert.equal(mutations.length, 0);
});

test("edit readback rejects protected metadata changes and cannot replay approval", async t => {
  const shortCode = "pip00000000000000000000";
  const { mutations, rows } = fixture(t, [record(amazon, shortCode)],
    { editReadback: { AffiliationDisabled: true } });
  const options = createStagingOptions(true);
  const edit = { action: "edit", shortCode, url: govee, groupId: 3 };
  const plan = await options.call(previews, edit, env);
  const enabled = authorize(plan);
  const request = { ...edit, approval: plan.approval };
  await assert.rejects(options.call(writes, request, { ...enabled, GENIUSLINK_STAGING_SCRATCH_ACCOUNT: "wrong" }),
    /identity/);
  await assert.rejects(options.call(writes, request, enabled), /outcome unverified/);
  rows[0] = record(amazon, shortCode);
  await assert.rejects(options.call(writes, request, enabled), /already consumed/);
  assert.equal(mutations.length, 1);
});

test("one approval admits at most one concurrent scratch edit", async t => {
  const shortCode = "pip00000000000000000000";
  const { mutations } = fixture(t, [record(amazon, shortCode)]);
  const options = createStagingOptions(true);
  const edit = { action: "edit", shortCode, url: govee, groupId: 3 };
  const plan = await options.call(previews, edit, env);
  const enabled = authorize(plan);
  const request = { ...edit, approval: plan.approval };
  const results = await Promise.allSettled([
    options.call(writes, request, enabled),
    createStagingOptions(true).call(writes, request, enabled)
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.match(results.find(result => result.status === "rejected").reason.message, /already consumed/);
  assert.equal(mutations.length, 1);
});

test("approval digest differs between a shared preview and the verified scratch account", async t => {
  const { mutations } = fixture(t, []);
  const options = createStagingOptions(true);
  const shared = { ...env, GENIUSLINK_STAGING_SCRATCH_ACCOUNT: undefined };
  const publicPlan = await options.call(previews, create, shared);
  const scratchPlan = await options.call(previews, create, env);
  assert.notEqual(publicPlan.approval, scratchPlan.approval);
  await assert.rejects(options.call(writes, { ...create, approval: publicPlan.approval }, authorize(publicPlan)),
    /changed/);
  assert.equal(mutations.length, 0);
});

test("an explicitly supplied retailer tag must survive saved-route readback", async t => {
  const shortCode = "pip00000000000000000000";
  const tagged = amazon + "?tag=expected-20";
  fixture(t, [record(govee, shortCode)],
    { editReadback: { DestinationUrl: amazon + "?tag=other-20" } });
  const options = createStagingOptions(true);
  const edit = { action: "edit", shortCode, url: tagged, groupId: 3 };
  const plan = await options.call(previews, edit, env);
  await assert.rejects(options.call(writes, { ...edit, approval: plan.approval }, authorize(plan)),
    /outcome unverified/);
});

const hardwareCreate = "geniuslink_create_amazon_us_link";
const hardwareEdit = "geniuslink_edit_hardware_link";
const oldAsin = "B0H6MDZC4R", newAsin = "B08L9NB7RD";
const managed = "pip" + "c".repeat(20);
const nextUrl = "https://www.amazon.com/dp/" + newAsin;

function hardwareEnv(overrides = {}) {
  const store = new Map();
  const ledger = new StagingApprovalLedger({ storage: { kv: {
    get: key => store.get(key), put: (key, value) => store.set(key, value)
  }, transactionSync: operation => operation() } });
  return { ...env, GENIUSLINK_HARDWARE_AMAZON_US_TAG: "expected-20", GENIUSLINK_HARDWARE_WRITE_POLICY: JSON.stringify({
      version: 1, account: "scratch", groupId: 3,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createAsins: [oldAsin, newAsin], edits: [], ...overrides
    }),
    GENIUSLINK_STAGING_APPROVAL_LEDGER: { getByName: () => ({
      fetch: (url, options) => ledger.fetch(new Request(url, options))
    }) }
  };
}
const hardwareCall = async (worker, name, args, conf) => (await (await worker.fetch(new Request("https://example.com/mcp", {
  method: "POST", headers: { Authorization: "Bearer local-test" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
}), conf)).json()).result;
const parseHardware = result => JSON.parse(result.content[0].text);

test("approved exact ASIN is created once; other inputs and legacy operation are refused", async t => {
  const { mutations, rows } = fixture(t, [record(govee, "shared")], {timeout: true});
  const worker = createWorker(createHardwareWriteOptions());
  const conf = hardwareEnv();
  assert.equal(parseHardware(await hardwareCall(worker, "geniuslink_api_status", {}, conf)).mode, "staging-hardware-create-edit");
  for (const args of [{ asin: "B07JGPZ9J9" }, { asin: oldAsin, groupId: 4 }, { asin: oldAsin, url: govee }]) {
    assert.equal((await hardwareCall(worker, hardwareCreate, args, conf)).isError, true);
  }
  assert.equal((await hardwareCall(worker, writes, { ...create }, conf)).isError, true);
  assert.equal((await hardwareCall(worker, hardwareCreate, { asin: oldAsin }, env)).isError, true);
  assert.equal(mutations.length, 0);
  assert.equal(parseHardware(await hardwareCall(worker, hardwareCreate, { asin: oldAsin }, conf)).status, "readback_verified");
  assert.equal(parseHardware(await hardwareCall(worker, hardwareCreate, { asin: oldAsin }, conf)).status, "reuse_existing");
  assert.deepEqual(mutations.map(u => u.pathname), ["/v3/shorturls"]);
  assert.equal(mutations[0].searchParams.get("url"), amazon);
  assert.equal(mutations[0].searchParams.has("vanityCode"), false);
  assert.equal(rows[1].ShortUrlCode, "AutoZ17");
  assert.equal(rows[0].ProductUrl, govee);
});

test("edits only a verified dedicated link from its exact prior state", async t => {
  const { mutations, rows } = fixture(t, [record(amazon, managed), record(govee, "shared")]);
  const checked = await createStagingOptions(false).call(previews,
    { action: "edit", url: nextUrl, groupId: 3, shortCode: managed }, env);
  const grant = { shortCode: managed, fromAsin: oldAsin, toAsin: newAsin, prior: checked.plan.prior, placement: "hardware-guide-only" };
  const conf = hardwareEnv({ createAsins: [], edits: [grant] });
  const worker = createWorker(createHardwareWriteOptions());
  const edit = { shortCode: managed, expectedAsin: oldAsin, asin: newAsin };
  for (const args of [{ ...edit, shortCode: "shared" }, { ...edit, expectedAsin: newAsin }, { ...edit, asin: "B07JGPZ9J9" }]) {
    assert.equal((await hardwareCall(worker, hardwareEdit, args, conf)).isError, true);
  }
  assert.equal((await hardwareCall(worker, hardwareEdit, edit, hardwareEnv({ createAsins: [], edits: [{ ...grant, placement: "shared" }] }))).isError, true);
  rows[0].Notes = "State changed";
  assert.equal((await hardwareCall(worker, hardwareEdit, edit, conf)).isError, true);
  assert.equal(mutations.length, 0);
  delete rows[0].Notes;
  assert.equal(parseHardware(await hardwareCall(worker, hardwareEdit, edit, conf)).status, "readback_verified");
  assert.equal(parseHardware(await hardwareCall(worker, hardwareEdit, edit, conf)).status, "already_current");
  assert.deepEqual(mutations.map(u => u.pathname), ["/v1/links/update"]);
  assert.equal(rows[0].ProductUrl, nextUrl);
  assert.equal(rows[1].ProductUrl, govee);
});

test("expired policy, wrong account, and ambiguous existing links never mutate", async t => {
  const { mutations } = fixture(t, [record(amazon, "archived", {IsArchived: true})]);
  const worker = createWorker(createHardwareWriteOptions()), args = { asin: oldAsin };
  for (const conf of [hardwareEnv(), hardwareEnv({account: "wrong"}),
                      hardwareEnv({expiresAt: new Date(Date.now() - 1000).toISOString()})]) {
    assert.equal((await hardwareCall(worker, hardwareCreate, args, conf)).isError, true);
  }
  assert.equal(mutations.length, 0);
});

test("failed write reports only HTTP status after inventory reconciliation", async t => {
  const { mutations, reads } = fixture(t, [], { writeStatus: 403 });
  const worker = createWorker(createHardwareWriteOptions());
  const conf = hardwareEnv();
  const result = await hardwareCall(worker, hardwareCreate, {asin: oldAsin}, conf);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /create returned HTTP 403; no exact product link/);
  assert.doesNotMatch(result.content[0].text, /Provider details/);
  assert.equal(reads.length, 2);
  await hardwareCall(worker, hardwareCreate, {asin: oldAsin}, conf);
  assert.equal(mutations.length, 1);
});

test("staged 400 reports only known validation codes and fields after readback", async t => {
  const { mutations, reads } = fixture(t, [], {writeStatus: 400, writeFailure: {ResponseStatus: {
    ErrorCode: "ValidationException", Message: "private-secret", StackTrace: "internal details", Errors: [
      {FieldName: "VanityCode", ErrorCode: "MaximumLength", Message: "private-secret"},
      {FieldName: "private-secret", ErrorCode: "private-secret"}
    ]}}});
  const worker = createWorker(createHardwareWriteOptions()), conf = hardwareEnv();
  const result = await hardwareCall(worker, hardwareCreate, {asin: oldAsin}, conf);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /HTTP 400/);
  assert.match(result.content[0].text, /Validation: MaximumLength, ValidationException; fields: vanityCode/);
  assert.doesNotMatch(result.content[0].text, /private-secret|internal details/);
  assert.equal(reads.length, 2);
  await hardwareCall(worker, hardwareCreate, {asin: oldAsin}, conf);
  assert.equal(mutations.length, 1);
});

test("oversize validation payload is not surfaced", async t => {
  fixture(t, [], {writeStatus: 400, writeFailure: {ErrorCode: "ValidationException", Message: "x".repeat(9000)}});
  const result = await hardwareCall(createWorker(createHardwareWriteOptions()), hardwareCreate, {asin: oldAsin}, hardwareEnv());
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Validation: unavailable/);
});

test("unrecognized upstream error code cannot expose a secret", async t => {
  fixture(t, [], {writeStatus: 400, writeFailure: {errorCode: "UnrecognizedPrivateToken"}});
  const result = await hardwareCall(createWorker(createHardwareWriteOptions()), hardwareCreate, {asin: oldAsin}, hardwareEnv());
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Validation: unrecognized or missing code/);
  assert.doesNotMatch(result.content[0].text, /UnrecognizedPrivateToken/);
});

test("preserves the prior vanity create claim after switching code generation", async t => {
  const { mutations } = fixture(t, []);
  const env = hardwareEnv();
  const claim = {scope: "hardware-guide", account: "scratch", groupId: 3,
    shortCode: "pip9d0c8abd1d4d44a2f743", prior: null, target: oldAsin};
  const legacy = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(claim)))).toString("hex");
  assert.equal((await env.GENIUSLINK_STAGING_APPROVAL_LEDGER.getByName("scratch").fetch(
    "https://approval.internal/consume", { method: "POST", body: legacy })).status, 201);
  const result = await hardwareCall(createWorker(createHardwareWriteOptions()), hardwareCreate, {asin: oldAsin}, env);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /consumed/);
  assert.equal(mutations.length, 0);
});

test("refuses duplicate generated matches and never retries the POST", async t => {
  const { mutations } = fixture(t, [], {onCreate: (rows, url) => rows.push(record(url, "One1"), record(url, "Two2"))});
  const worker = createWorker(createHardwareWriteOptions()), conf = hardwareEnv();
  const result = await hardwareCall(worker, hardwareCreate, {asin: oldAsin}, conf);
  assert.match(result.content[0].text, /Multiple links/);
  assert.equal((await hardwareCall(worker, hardwareCreate, {asin: oldAsin}, conf)).isError, true);
  assert.equal(mutations.length, 1);
});

test("does not identify a retargeted pre-existing code as newly created", async t => {
  const { mutations } = fixture(t, [record(govee, "Old1")], {onCreate: (rows, url) => Object.assign(rows[0], record(url, "Old1"))});
  const result = await hardwareCall(createWorker(createHardwareWriteOptions()), hardwareCreate, {asin: oldAsin}, hardwareEnv());
  assert.match(result.content[0].text, /pre-existing short code/);
  assert.equal(mutations.length, 1);
});

const hpAsin = "B0FYRHZH88", hpUrl = "https://www.amazon.com/dp/" + hpAsin;
const hpProxy = "https://geni.us/Proxy.ashx?TSID=449810&GR_URL=" + encodeURIComponent(hpUrl);
const hpRecord = extra => {
  const row = record(hpUrl + "?linkCode=ogi&th=1&psc=1&language=en_US", "Sample1", {
    Tsid: 449810, DestinationUrl: hpProxy, RetailerId: "AMAZON", ...extra
  });
  if (!extra || !Object.hasOwn(extra, "AffiliationDisabled")) delete row.AffiliationDisabled;
  return row;
};
const hpEnv = () => hardwareEnv({groupId: 449810, createAsins: [hpAsin]});
const hpRequest = conf => hardwareCall(createWorker(createHardwareWriteOptions()), hardwareCreate, {asin: hpAsin}, conf);
const hop = location => new Response(null, {status: 302, headers: {Location: location}});

test("matches and reuses the HP provider readback format without a POST or ledger claim", async t => {
  const {mutations, redirects} = fixture(t, [hpRecord()], {
    onHead: () => hop(hpUrl + "/ref=nosim?tag=expected-20")
  });
  const conf = hpEnv();
  conf.GENIUSLINK_STAGING_APPROVAL_LEDGER = {getByName() { assert.fail("reuse must not claim"); }};
  const result = parseHardware(await hpRequest(conf));
  assert.equal(result.status, "reuse_existing");
  assert.equal(result.shortCode, "Sample1");
  assert.equal(mutations.length, 0);
  assert.equal(redirects.length, 1);
});

test("generated create verifies actual vendor-shaped inventory and tagged delivery", async t => {
  const {mutations, redirects} = fixture(t, [], {
    expectedGroup: 449810, onCreate: rows => rows.push(hpRecord()),
    onHead: () => hop(hpUrl + "?tag=expected-20")
  });
  assert.equal(parseHardware(await hpRequest(hpEnv())).scope, "saved_configuration_and_affiliate_redirect");
  assert.equal(mutations.length, 1);
  assert.equal(redirects.length, 1);
});

test("malformed, mismatched, or affiliate-disabled saved routes never verify or create duplicates", async t => {
  const {mutations, redirects, rows} = fixture(t, [hpRecord()]);
  for (const extra of [
    {DestinationUrl: hpProxy + "&GR_URL=" + encodeURIComponent(hpUrl)},
    {DestinationUrl: hpProxy + "&extra=1"},
    {DestinationUrl: hpProxy.replace("449810", "999999")},
    {DestinationUrl: hpProxy.replace("geni.us/", "geni.us.evil.example/")},
    {DestinationUrl: hpProxy.replace("geni.us/", "user@geni.us/")},
    {DestinationUrl: hpProxy.replace(encodeURIComponent(hpUrl), encodeURIComponent("https://www.amazon.ca/dp/" + hpAsin))},
    {ProductUrl: hpUrl + "?linkCode=a&linkCode=b"},
    {ProductUrl: hpUrl + "?unexpected=1"},
    {AffiliationDisabled: true}, {SkipAffiliateRedirect: true}, {HasOverride: true},
    {LinkCreatorSetting: "Choice"}, {IsArchived: true}, {Tsid: 10}
  ]) {
    rows[0] = hpRecord(extra);
    assert.equal((await hpRequest(hpEnv())).isError, true);
  }
  assert.equal(mutations.length, 0);
  assert.equal(redirects.length, 0);
});

test("wrong retailer, ASIN, affiliate tag, duplicate tag, or non-redirect fails reuse", async t => {
  let location;
  const {mutations} = fixture(t, [hpRecord()], {
    onHead: () => location ? hop(location) : new Response(null, {status: 200})
  });
  for (location of [null, hpUrl, hpUrl + "?tag=other-20", hpUrl + "?tag=expected-20&tag=expected-20",
       hpUrl.replace(hpAsin, oldAsin) + "?tag=expected-20",
       hpUrl.replace("amazon.com", "amazon.ca") + "?tag=expected-20",
       hpUrl.replace("amazon.com", "amazon.com.evil.example") + "?tag=expected-20"]) {
    assert.equal((await hpRequest(hpEnv())).isError, true);
  }
  assert.equal(mutations.length, 0);
});

test("missing affiliate-tag configuration prevents any create attempt", async t => {
  const {mutations, reads, redirects} = fixture(t, []);
  const conf = hpEnv();
  delete conf.GENIUSLINK_HARDWARE_AMAZON_US_TAG;
  assert.match((await hpRequest(conf)).content[0].text, /affiliate tag is not configured/);
  assert.deepEqual([mutations.length, reads.length, redirects.length], [0, 0, 0]);
});

test("an unverified post-write redirect cannot be retried or reused", async t => {
  const {mutations, redirects} = fixture(t, [], {
    expectedGroup: 449810, onCreate: rows => rows.push(hpRecord()),
    onHead: () => hop(hpUrl + "?tag=wrong-20")
  });
  const conf = hpEnv();
  assert.match((await hpRequest(conf)).content[0].text, /outcome unverified/);
  assert.match((await hpRequest(conf)).content[0].text, /do not duplicate/);
  assert.equal(mutations.length, 1);
  assert.equal(redirects.length, 2);
});

test("OAuth staging read backend verifies without a write option, ledger claim, or mutation", async t => {
  const {mutations, redirects} = fixture(t, [hpRecord()], {
    onHead: () => hop(hpUrl + "?tag=expected-20")
  });
  const verifyName = "geniuslink_verify_amazon_us_hardware_link";
  const options = createHardwareVerificationOptions();
  const worker = createWorker(options);
  const conf = {...env, GENIUSLINK_HARDWARE_VERIFY_ACCOUNT: "scratch",
    GENIUSLINK_HARDWARE_VERIFY_GROUP: "449810", GENIUSLINK_HARDWARE_AMAZON_US_TAG: "expected-20"};
  assert.ok(options.tools.every(tool => tool.annotations.readOnlyHint));
  assert.ok(!options.tools.some(tool => tool.name === hardwareCreate));
  const result = await hardwareCall(worker, verifyName, {asin: hpAsin}, conf);
  assert.equal(parseHardware(result).status, "verified_existing");
  assert.equal((await hardwareCall(worker, verifyName, {asin: oldAsin}, conf)).isError, true);
  assert.equal((await hardwareCall(worker, verifyName, {asin: hpAsin, url: govee}, conf)).isError, true);
  assert.equal((await hardwareCall(worker, verifyName, {asin: hpAsin}, {...conf, GENIUSLINK_HARDWARE_VERIFY_GROUP: "3"})).isError, true);
  assert.equal((await hardwareCall(worker, hardwareCreate, {asin: hpAsin}, conf)).isError, true);
  assert.equal((await hardwareCall(createWorker(), verifyName, {asin: hpAsin}, conf)).isError, true);
  assert.deepEqual([mutations.length, redirects.length], [0, 1]);
});

test("generated hardware code can only be retargeted under its exact grant and unchanged saved settings", async t => {
  const code="Sample1";
  const existing=record(amazon,code);
  const {mutations,rows,redirects}=fixture(t,[existing],{editReadback:{Notes:""}});
  // Exact server-normalized receipt of an owned, dedicated link; not derived from user input.
  const snapshot={shortCode:code,domain:"geni.us",productUrl:amazon,destinationUrl:amazon,groupId:3,mode:"Simple",
    hasOverride:false,trackingCode:null,affiliationDisabled:false,skipAffiliateRedirect:false,
    notes:null,applePreference:null,trackingPixels:null,postProcessing:null,archived:false};
  const prior=Buffer.from(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(snapshot)))).toString("hex");
  const grant={shortCode:code,fromAsin:oldAsin,toAsin:newAsin,prior,placement:"hardware-guide-only"};
  const edit={shortCode:code,expectedAsin:oldAsin,asin:newAsin};
  const worker=createWorker(createHardwareWriteOptions());
  const denied=await hardwareCall(worker,hardwareEdit,edit,hardwareEnv({createAsins:[],edits:[]}));
  assert.equal(denied.isError,true);
  assert.equal(mutations.length,0);
  existing.Notes="externally modified";
  const conf=hardwareEnv({createAsins:[],edits:[grant]});
  assert.equal((await hardwareCall(worker,hardwareEdit,edit,conf)).isError,true);
  assert.equal(mutations.length,0);
  delete existing.Notes;
  assert.equal(parseHardware(await hardwareCall(worker,hardwareEdit,edit,conf)).status,"readback_verified");
  assert.equal(rows[0].ShortUrlCode,code);
  assert.equal(rows[0].ProductUrl,nextUrl);
  assert.equal(rows[0].Notes,"");
  assert.equal(parseHardware(await hardwareCall(worker,hardwareEdit,edit,conf)).status,"already_current");
  assert.deepEqual(mutations.map(item=>item.pathname),["/v1/links/update"]);
  assert.equal(redirects.length,3);
});
