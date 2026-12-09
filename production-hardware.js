// Production hardware-link repository. No scratch or generic mutation tools.
const API = "https://api.geni.us";
const codePattern = /^[A-Za-z0-9_-]{1,80}$/;
const schema = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });

function identity(value) {
  try {
    const url = new URL(value);
    const embedded = url.hostname === "target.georiot.com" ? url.searchParams.get("GR_URL") :
      url.hostname === "www.awin1.com" ? url.searchParams.get("ued") : null;
    if (embedded) {
      const target = new URL(embedded);
      if (["target.georiot.com", "www.awin1.com"].includes(target.hostname)) return null;
      return identity(target.href);
    }
    const host = url.hostname.replace(/^www\./, "");
    const asin = url.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/i);
    if (host === "amazon.com" && asin) return "amazon.com/dp/" + asin[1].toUpperCase();
    for (const key of [...url.searchParams.keys()]) {
      if (/^utm_|^(gclid|fbclid)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return host + url.pathname.replace(/\/$/, "") + url.search;
  } catch { return null; }
}

async function digest(value) {
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));
  return Array.from(hash, byte => byte.toString(16).padStart(2, "0")).join("");
}

// Fixed labels only: no upstream strings, URLs or headers are exposed.
const validationCodes = new Set([
  "ArgumentException", "ArgumentNullException", "ArgumentOutOfRangeException",
  "ValidationException", "BadRequest", "InvalidArgument", "InvalidParameter",
  "MissingArgument", "MissingParameter", "InvalidUrl", "InvalidGroupId",
  "InvalidVanityCode", "VanityCodeAlreadyExists", "AlreadyExists",
  "NotEmpty", "NotNull", "Length", "MaximumLength", "RegularExpression"
]);
const validationFields = new Map([["url","url"], ["groupid","groupId"], ["vanitycode","vanityCode"]]);

async function createValidationSummary(response) {
  const limit = 8192;
  if (!response.body || Number(response.headers.get("content-length")) > limit) return "unavailable";
  const reader = response.body.getReader(), decoder = new TextDecoder();
  try {
    let size = 0, raw = "";
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return "unavailable";
      raw += decoder.decode(value, {stream:true});
    }
    const data = JSON.parse(raw + decoder.decode());
    const status = data?.ResponseStatus ?? data?.responseStatus ?? data;
    const entries = status?.Errors ?? status?.errors;
    const code = status?.ErrorCode ?? status?.errorCode;
    const known = new Set(), fields = new Set();
    if (validationCodes.has(code)) known.add(code);
    for (const item of Array.isArray(entries) ? entries.slice(0, 10) : []) {
      const c = item?.ErrorCode ?? item?.errorCode;
      const name = item?.FieldName ?? item?.fieldName;
      if (validationCodes.has(c)) known.add(c);
      if (typeof name === "string" && validationFields.has(name.toLowerCase())) fields.add(validationFields.get(name.toLowerCase()));
    }
    return [known.size ? [...known].sort().join(", ") : "unrecognized or missing code",
      ...(fields.size ? ["fields: " + [...fields].sort().join(", ")] : [])].join("; ");
  } catch { return "unavailable"; }
  finally { void reader.cancel().catch(() => {}); }
}

class GeniuslinkHttpError extends Error {
  constructor(status, validation = null) {
    super("Geniuslink API returned HTTP " + status);
    this.status = status;
    this.validation = validation;
  }
}

async function api(path, env, options = {}) {
  const { method = "GET", data, query, diagnoseCreate = false, fetcher = fetch } = options;
  if (!env.GENIUSLINK_API_KEY || !env.GENIUSLINK_API_SECRET) throw new Error("Geniuslink credentials unavailable");
  const url = new URL(path, API);
  for (const [name, value] of Object.entries(query || {})) url.searchParams.set(name, String(value));
  const headers = {
    "X-Api-Key": env.GENIUSLINK_API_KEY, "X-Api-Secret": env.GENIUSLINK_API_SECRET,
    "Accept": "application/json"
  };
  if (data) headers["Content-Type"] = "application/json";
  const response = await fetcher(url, {
    method, headers, redirect: "manual", signal: AbortSignal.timeout(15000),
    body: data ? JSON.stringify(data) : undefined
  });
  if (!response.ok) {
    const validation = diagnoseCreate && path === "/v3/shorturls" && method === "POST" && response.status === 400
      ? await createValidationSummary(response) : null;
    throw new GeniuslinkHttpError(response.status, validation);
  }
  if (Number(response.headers.get("content-length") || 0) > 1048576) throw new Error("Geniuslink response too large");
  const raw = await response.text();
  if (raw.length > 1048576) throw new Error("Geniuslink response too large");
  let result;
  try { result = JSON.parse(raw); }
  catch { throw new Error("Geniuslink returned invalid JSON"); }
  if (!result || typeof result !== "object" || result.errorMessage || result.ErrorMessage ||
      result.responseStatus?.errorCode || result.ResponseStatus?.ErrorCode) {
    throw new Error("Geniuslink reported a request failure");
  }
  return result;
}

function field(row, name) {
  return row[name] ?? row[name[0].toUpperCase() + name.slice(1)];
}

function link(row) {
  const shortCode = field(row, "shortUrlCode");
  const domain = field(row, "domain");
  if (typeof shortCode !== "string" || !codePattern.test(shortCode) || typeof domain !== "string") {
    throw new Error("Unrecognized existing link record");
  }
  return {
    shortCode, domain,
    productUrl: field(row, "productUrl") ?? null,
    destinationUrl: field(row, "destinationUrl") ?? null,
    groupId: field(row, "tsid") ?? null,
    mode: field(row, "linkCreatorSetting") ?? null,
    hasOverride: field(row, "hasOverride") ?? null,
    trackingCode: field(row, "trackingCode") ?? null,
    affiliationDisabled: field(row, "affiliationDisabled") ?? null,
    skipAffiliateRedirect: field(row, "skipAffiliateRedirect") ?? null,
    notes: field(row, "notes") ?? null,
    applePreference: field(row, "applePreference") ?? null,
    trackingPixels: field(row, "trackingPixels") ?? null,
    postProcessing: field(row, "jsonPostProcessingRules") ?? null,
    archived: Boolean(field(row, "isArchived"))
  };
}

async function inventory(env, account) {
  const rows = [];
  const seen = new Set();
  const take = 50;
  for (let skip = 0; skip < 1500; skip += take) {
    const response = await api("/v1/links/list", env, { query: { take, skip, includeArchived: true } });
    if (account && field(response, "username") !== account) {
      throw new Error("Configured Geniuslink account identity could not be verified");
    }
    const page = field(response, "results");
    if (!Array.isArray(page) || page.length > take) throw new Error("Unexpected Geniuslink inventory response");
    for (const row of page.map(link)) {
      const key = row.domain + "/" + row.shortCode;
      if (seen.has(key)) throw new Error("Inventory paging was inconsistent");
      seen.add(key);
      rows.push(row);
    }
    if (page.length < take) return rows;
  }
  throw new Error("Duplicate check did not cover the full inventory");
}

function sameProduct(row, url) {
  const key = identity(url);
  return key && [row.productUrl, row.destinationUrl].some(candidate => candidate && identity(candidate) === key);
}

function findCode(rows, shortCode) {
  return rows.find(row => row.shortCode === shortCode && row.domain === "geni.us");
}

function candidate(row) {
  return { shortCode: row.shortCode, domain: row.domain, archived: row.archived, mode: row.mode };
}

function editMetadata(row) {
  const { productUrl, destinationUrl, ...metadata } = row;
  return metadata;
}

function routesTo(actual, expected) {
  try {
    const url = new URL(actual);
    const target = new URL(expected);
    if (target.hostname === "www.awin1.com") {
      // Preserve the full affiliate deep link, even when Geniuslink wraps it.
      const routed = url.hostname === "target.georiot.com" ? new URL(url.searchParams.get("GR_URL")) : url;
      return routed.href === target.href;
    }
    const expectedTag = target.searchParams.get("tag");
    if (target.hostname.replace(/^www\./, "") === "amazon.com" && expectedTag) {
      const routed = url.hostname === "target.georiot.com" ? new URL(url.searchParams.get("GR_URL")) : url;
      if (routed.searchParams.get("tag") !== expectedTag) return false;
    }
    return identity(actual) === identity(expected);
  } catch {
    return false;
  }
}

function hardwareEditMetadata(row) {
  const metadata = editMetadata(row);
  // Live Geniuslink changes an absent Notes field to "" after a retarget.
  // Treat only those two no-note representations as equivalent on readback.
  // The pre-write exact approved state hash is intentionally unchanged.
  return {...metadata, notes: metadata.notes === "" ? null : metadata.notes};
}

async function apply(plan, env, account, original, verify = () => true, priorInventory = null, hardwareEdit = false) {
  const { action, groupId, shortCode, url } = plan;
  const generated = action === "create" && priorInventory !== null;
  let upstreamStatus = null, validation = null;
  try {
    if (action === "create") {
      if (!generated) throw new Error("Generated code is required");
      await api("/v3/shorturls", env, { method: "POST", diagnoseCreate: true, query: { url, groupId } });
    } else {
      await api("/v1/links/update", env, {
        method: "POST", query: { ShortUrlCode: shortCode, Domain: "geni.us", Tsid: groupId, NewUrl: url }
      });
    }
  } catch (error) {
    // A timeout or conflict may follow a successful write. Reconcile once;
    // Report only HTTP status and fixed validation labels after readback.
    if (error instanceof GeniuslinkHttpError) { upstreamStatus = error.status; validation = error.validation; }
  }
  const savedRows = await inventory(env, account);
  let row;
  if (generated) {
    const matches = savedRows.filter(saved => sameHardwareProduct(saved, url));
    if (matches.length > 1) throw new Error("Multiple links match the exact product after create; do not retry");
    row = matches[0];
    if (row && (!/^[A-Za-z0-9]{1,80}$/.test(row.shortCode) ||
        priorInventory.some(prior => prior.domain === row.domain && prior.shortCode === row.shortCode))) {
      throw new Error("Write outcome unverified: product matched an ineligible or pre-existing short code; do not retry");
    }
  } else row = findCode(savedRows, shortCode);
  if (!row && upstreamStatus !== null) {
    throw new Error("Geniuslink " + action + " returned HTTP " + upstreamStatus +
      (generated ? "; no exact product link in inventory. Do not retry blindly" :
        "; no matching short code in inventory. Do not retry blindly") +
      (validation ? ". Validation: " + validation : ""));
  }
  if (generated) {
    if (!await verify(row)) throw new Error("Write outcome unverified; do not retry the create");
    return { status: "readback_verified", scope: "saved_configuration_and_affiliate_redirect", ...candidate(row) };
  }
  if (hardwareEdit) {
    if (!row || !original || savedRows.some(saved => saved !== row && sameHardwareProduct(saved, url)) ||
        await digest(hardwareEditMetadata(row)) !== await digest(hardwareEditMetadata(original)) || !await verify(row)) {
      throw new Error("Edit outcome unverified; do not retry");
    }
    return { status: "readback_verified", scope: "saved_configuration_and_affiliate_redirect", ...candidate(row) };
  }
  if (!row || row.groupId !== groupId || row.archived || row.productUrl !== url ||
      row.mode?.toLowerCase() !== "simple" || row.hasOverride !== false ||
      !routesTo(row.destinationUrl, url) || !verify(row) ||
      (original && await digest(editMetadata(row)) !== await digest(editMetadata(original)))) {
    throw new Error("Write outcome unverified. Inspect the dashboard before any further write");
  }
  return { status: "readback_verified", scope: "saved_link_configuration", ...candidate(row) };
}

const asinPattern = /^[A-Z0-9]{10}$/;
const exactCodePattern = /^[A-Za-z0-9]{1,80}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const asinField = { type: "string", pattern: asinPattern.source };
const exactCodeField = { type: "string", pattern: exactCodePattern.source };
const createHardware = "geniuslink_create_amazon_us_link";
const editHardware = "geniuslink_edit_hardware_link";
const hardwareTools = [
  { name: createHardware, description: "Reuse or create an exact Amazon US Simple link permitted by the current hardware-guide policy.",
    inputSchema: schema({ asin: asinField }, ["asin"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false } },
  { name: editHardware, description: "Retarget a dedicated hardware-guide Simple link only when the exact old destination and state match the operator policy.",
    inputSchema: schema({ shortCode: exactCodeField, expectedAsin: asinField, asin: asinField }, ["shortCode", "expectedAsin", "asin"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false } }
];

function matches(value, pattern) { return typeof value === "string" && pattern.test(value); }

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function hardwarePolicy(env) {
  const raw = env.GENIUSLINK_HARDWARE_WRITE_POLICY;
  if (!raw || raw.length > 16384 || !env.GENIUSLINK_HARDWARE_APPROVAL_LEDGER) throw new Error("Hardware write policy unavailable");
  let policy;
  try { policy = JSON.parse(raw); } catch { throw new Error("Invalid hardware write policy"); }
  const now = Date.now();
  if (!exactKeys(policy, ["version", "account", "groupId", "expiresAt", "createAsins", "edits"]) ||
      policy.version !== 1 || !matches(policy.account, /^[A-Za-z0-9_-]{1,80}$/) ||
      !Number.isSafeInteger(policy.groupId) || policy.groupId < 1 ||
      typeof policy.expiresAt !== "string" || !Number.isFinite(Date.parse(policy.expiresAt)) ||
      Date.parse(policy.expiresAt) <= now || Date.parse(policy.expiresAt) > now + 8 * 86400_000 ||
      !Array.isArray(policy.createAsins) || policy.createAsins.length > 20 ||
      !policy.createAsins.every(asin => matches(asin, asinPattern)) ||
      new Set(policy.createAsins).size !== policy.createAsins.length ||
      !Array.isArray(policy.edits) || policy.edits.length > 20 ||
      !policy.edits.every(edit => exactKeys(edit, ["shortCode", "fromAsin", "toAsin", "prior", "placement"]) &&
        matches(edit.shortCode, exactCodePattern) && matches(edit.fromAsin, asinPattern) &&
        matches(edit.toAsin, asinPattern) && edit.fromAsin !== edit.toAsin &&
        matches(edit.prior, shaPattern) && edit.placement === "hardware-guide-only") ||
      new Set(policy.edits.map(edit => edit.shortCode)).size !== policy.edits.length ||
      new Set(policy.edits.map(edit => edit.toAsin)).size !== policy.edits.length ||
      policy.edits.some(edit => policy.createAsins.includes(edit.toAsin))) {
    throw new Error("Invalid or expired hardware write policy");
  }
  return policy;
}

function cleanHardwareUrl(asin) { return "https://www.amazon.com/dp/" + asin; }

// The vendor's saved Amazon listing can have display parameters, and the
// saved destination can be a Geniuslink proxy rather than a direct URL.
const productParams = new Set(["linkCode", "th", "psc", "language"]);
function secureUrl(value) {
  if (typeof value !== "string" || value.length > 2000 || !/^https:\/\//.test(value) ||
      /[\\\x00-\x20\x7f]/.test(value)) return null;
  try {
    const u = new URL(value);
    return u.username || u.password || u.port || value.includes("#") ? null : u;
  } catch { return null; }
}

function amazonProduct(value, expected, redirect = false) {
  const u = secureUrl(value);
  const path = new URL(expected).pathname;
  return u && ["www.amazon.com", "amazon.com"].includes(u.hostname) &&
    (u.pathname === path || (redirect && (u.pathname === path + "/" ||
      (u.pathname.startsWith(path + "/ref=") && /^[A-Za-z0-9_-]+$/.test(u.pathname.slice(path.length + 5))))))
    ? u : null;
}

function uniqueAllowed(params, allowed) {
  const keys = [...params.keys()];
  return new Set(keys).size === keys.length && keys.every(key => allowed.has(key));
}

function hardwareProxy(value) {
  const u = secureUrl(value);
  if (!u || u.hostname !== "geni.us" || u.pathname !== "/Proxy.ashx" ||
      [...u.searchParams.keys()].length !== 2 ||
      !uniqueAllowed(u.searchParams, new Set(["TSID", "GR_URL"]))) return null;
  const tsid = u.searchParams.get("TSID"), destination = u.searchParams.get("GR_URL");
  return tsid && destination ? { tsid, destination } : null;
}

function sameHardwareProduct(row, url) {
  const proxy = hardwareProxy(row.destinationUrl);
  return sameProduct(row, url) || Boolean(proxy && amazonProduct(proxy.destination, url));
}

function hardwareAffiliateTag(env) {
  const tag = env.GENIUSLINK_HARDWARE_AMAZON_US_TAG;
  if (!matches(tag, /^[A-Za-z0-9-]{1,64}-20$/)) throw new Error("Expected Amazon US affiliate tag is not configured");
  return tag;
}

async function verifyHardwareCreate(row, url, groupId, tag, failure = () => false) {
  if (!row || row.domain !== "geni.us" || !matches(row.shortCode, /^[A-Za-z0-9]{1,80}$/) ||
      row.groupId !== groupId || row.archived || row.mode?.toLowerCase() !== "simple" ||
      row.hasOverride !== false || ![false, null].includes(row.affiliationDisabled) ||
      row.skipAffiliateRedirect !== false) return failure("saved link settings mismatch");
  const product = amazonProduct(row.productUrl, url);
  const proxy = hardwareProxy(row.destinationUrl);
  if (!product || !uniqueAllowed(product.searchParams, productParams) ||
      (row.destinationUrl !== url && (!proxy || proxy.tsid !== String(groupId) ||
        proxy.destination !== url))) return failure("saved target mismatch");
  // Use Geniuslink's documented country preview, independent of Worker egress.
  // Do not follow redirects, forward API credentials, or expose Location.
  try {
    const response = await fetch(new URL("/" + row.shortCode + "/iso2/us", "https://geni.us"), {
      method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(6000)
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return failure("public short link did not redirect (HTTP " + response.status + ")");
    const target = amazonProduct(response.headers.get("Location"), url, true);
    if (!target) return failure("redirect is not the exact Amazon US listing");
    const tags = target.searchParams.getAll("tag");
    return tags.length === 1 && tags[0] === tag ? true : failure("expected affiliate tag was not confirmed");
  } catch { return failure("public redirect lookup failed"); }
}

async function hardwareMutation(name, args, env) {
  const isCreate = name === createHardware;
  if (!exactKeys(args, isCreate ? ["asin"] : ["shortCode", "expectedAsin", "asin"]) ||
      !matches(args.asin, asinPattern) || (!isCreate &&
        (!matches(args.shortCode, exactCodePattern) || !matches(args.expectedAsin, asinPattern)))) {
    throw new Error("Invalid exact hardware link request");
  }
  const policy = hardwarePolicy(env);
  const { account, groupId } = policy;
  const grant = isCreate ? null : policy.edits.find(edit => edit.shortCode === args.shortCode &&
    edit.fromAsin === args.expectedAsin && edit.toAsin === args.asin);
  if (isCreate ? !policy.createAsins.includes(args.asin) : !grant) throw new Error("Not permitted by the active hardware policy");

  const url = cleanHardwareUrl(args.asin);
  const tag = hardwareAffiliateTag(env);
  const rows = await inventory(env, account);
  const shortCode = isCreate ? null : args.shortCode;
  const original = isCreate ? null : findCode(rows, shortCode);
  const duplicates = rows.filter(row => sameHardwareProduct(row, url) && (isCreate || row !== original));
  if (duplicates.length) {
    if (!isCreate) throw new Error("Another link already targets the requested product; no edit");
    const existing = duplicates[0];
    if (duplicates.length !== 1 || !await verifyHardwareCreate(existing, url, groupId, tag)) {
      throw new Error("Existing destination needs manual verification; do not duplicate");
    }
    return { status: "reuse_existing", ...candidate(existing) };
  }
  if (!isCreate && await verifyHardwareCreate(original, url, groupId, tag)) {
    return { status: "already_current", ...candidate(original) };
  }
  if (!isCreate && (!original || original.trackingCode || original.notes || original.applePreference ||
      original.trackingPixels || original.postProcessing || await digest(original) !== grant.prior ||
      !await verifyHardwareCreate(original, cleanHardwareUrl(args.expectedAsin), groupId, tag))) {
    throw new Error("Existing link is not dedicated, not plain, or changed since approval");
  }

  // Serialize both operations at the durable admission boundary; a conflicting
  // or uncertain attempt is reconciled by readback, not another vendor POST.
  if (Date.now() >= Date.parse(policy.expiresAt)) throw new Error("Hardware write policy expired");
  // Preserve the old claim digest exactly so a vanity-code attempt cannot be replayed after upgrade.
  const claimAlias = isCreate ? "pip" + (await digest(["home-assistant-hardware", groupId, args.asin])).slice(0, 20) : shortCode;
  const claimKey = await digest({ scope: "hardware-guide", account, groupId, shortCode: claimAlias,
    prior: grant?.prior ?? null, target: isCreate ? args.asin : null });
  const claim = await env.GENIUSLINK_HARDWARE_APPROVAL_LEDGER.getByName(account)
    .fetch("https://approval.internal/consume", { method: "POST", body: claimKey });
  if (claim.status !== 201 || Date.now() >= Date.parse(policy.expiresAt)) {
    throw new Error("Hardware operation consumed, expired, or unavailable; read back before retrying");
  }
  return apply({ action: isCreate ? "create" : "edit", groupId, shortCode, url }, env, account, original,
    saved => verifyHardwareCreate(saved, url, groupId, tag), isCreate ? rows : null, !isCreate);
}

export function createHardwareWriteOptions() {
  const read = createHardwareVerificationOptions();
  return {
    tools: [...read.tools, ...hardwareTools],
    getMode(env) {
      try { hardwarePolicy(env); return "production-hardware-create-edit"; }
      catch { return "production-hardware-policy-unavailable"; }
    },
    async call(name, args, env) {
      if (read.tools.some(tool => tool.name === name)) return read.call(name, args, env);
      if (!hardwareTools.some(tool => tool.name === name)) throw new Error("Unsupported hardware operation");
      return hardwareMutation(name, args, env);
    }
  };
}

export function createHardwareVerificationOptions() {
  const name = "geniuslink_verify_amazon_us_hardware_link";
  return {
    tools: [{
      name, description: "Read and verify an existing Amazon US hardware link without creating or editing it.",
      inputSchema: schema({asin: asinField}, ["asin"]), annotations: {readOnlyHint: true}
    }],
    async call(operation, args, env) {
      if (operation !== name) throw new Error("Unsupported hardware operation");
      if (!exactKeys(args, ["asin"]) || !matches(args.asin, asinPattern)) throw new Error("Invalid exact hardware link request");
      const account = env.GENIUSLINK_HARDWARE_VERIFY_ACCOUNT;
      const group = env.GENIUSLINK_HARDWARE_VERIFY_GROUP;
      const groupId = Number(group);
      if (!matches(account, /^[A-Za-z0-9_-]{1,80}$/) || !matches(group, /^[1-9][0-9]{0,14}$/) ||
          !Number.isSafeInteger(groupId)) throw new Error("Hardware readback account or group not configured");
      const tag = hardwareAffiliateTag(env);
      const url = cleanHardwareUrl(args.asin);
      const matching = (await inventory(env, account)).filter(row => sameHardwareProduct(row, url));
      if (matching.length !== 1) throw new Error("No unique exact product in inventory");
      let reason;
      if (!await verifyHardwareCreate(matching[0], url, groupId, tag, value => {reason = value; return false;})) {
        throw new Error("Existing link not verified: " + reason);
      }
      return {status: "verified_existing", ...candidate(matching[0])};
    }
  };
}
