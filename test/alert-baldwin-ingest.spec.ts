import assert from "node:assert/strict";
import { test } from "vitest";
import { sha256Hex } from "../src/services/alertBaldwin/auth";
import type { AlertBaldwinAuthPolicy, AlertBaldwinTrustedAttestation, AlertBaldwinTrustedVerifier } from "../src/services/alertBaldwin/auth";
import { ingestAlertBaldwinRawMail, MAX_ALERT_BALDWIN_RAW_BYTES } from "../src/services/alertBaldwin/ingest";
import type { AlertBaldwinIngestDependencies, AlertBaldwinRawMail, ParsedAlertBaldwinMime } from "../src/services/alertBaldwin/ingest";
import { parseAlertBaldwinHtml, parseAlertBaldwinPlainText, MAX_ALERT_BALDWIN_BODY_CHARS } from "../src/services/alertBaldwin/parser";

// All observations, transport fields and date values below are synthetic.
// The stub is a dependency test double, not a working general MIME parser.
const YELLOW = "Today's beach flags are Yellow Flag, Moderate Surf & Currents.";
const RED = "Today's beach flags are Single Red Flag, High Hazard & Strong Rip Currents.";
const INFO = "Click here for more info.";
const rawDate = "Sun, 20 Dec 2026 13:00:00 +0000 (GMT)";
const issuedAt = "2026-12-20T13:00:00.000Z";
const NOW = new Date("2026-12-20T13:05:00.000Z");
const POLICY = { mode: "synthetic-test-only", expectedRecipient: "shadow@alerts.test", expectedFrom: "noreply@everbridge.net", expectedSubject: "Today's Beach Flags", expectedOrganizationId: "SYNTHETIC-BALDWIN-COUNTY", expectedSignerDomain: "everbridge.net", maxAgeMs: 30 * 60_000 } as const satisfies AlertBaldwinAuthPolicy;
const envelopeFrom = "bounce@vendor.test";
const encoder = new TextEncoder();

function html(body: string): string {
  return '<div style="font-family: Arial;"><div style="font-family: Arial;">' + body.replace(/&/g, "&amp;") + '&nbsp;<a href="https://invalid.example/tracking" title="ALBEACHES/SAFE">' + INFO + '</a><br /></div><div><img src="https://invalid.example/legend" alt="Beach Flag Warning System" /></div></div>';
}
function fixture(overrides: Partial<ParsedAlertBaldwinMime> = {}): ParsedAlertBaldwinMime {
  return {
    from: {name:"AlertBaldwin",address:POLICY.expectedFrom}, to:[{address:POLICY.expectedRecipient}], subject:POLICY.expectedSubject, date:issuedAt,
    messageId:"<synthetic-message@alerts.test>", text:YELLOW,
    headers: [{key:"from",value:"AlertBaldwin <"+POLICY.expectedFrom+">"},{key:"to",value:POLICY.expectedRecipient},{key:"subject",value:POLICY.expectedSubject},{key:"date",value:rawDate},{key:"content-type",value:"text/plain; charset=utf-8"}],
    attachments: [], ...overrides,
  };
}
function rawFor(mime: ParsedAlertBaldwinMime): Uint8Array {
  return encoder.encode(mime.headers.map(h=>h.key+": "+h.value).join("\r\n")+"\r\n\r\n"+(mime.text??mime.html??""));
}
function streamFor(raw: Uint8Array, declared = raw.byteLength): AlertBaldwinRawMail {
  return {raw:new ReadableStream({start(controller){controller.enqueue(raw.slice(0,Math.max(1,raw.length>>1)));if(raw.length>1)controller.enqueue(raw.slice(Math.max(1,raw.length>>1)));controller.close()}}),rawSize:declared,envelopeFrom,envelopeTo:POLICY.expectedRecipient};
}
async function verifierFor(raw: Uint8Array, body: string, override: Partial<AlertBaldwinTrustedAttestation> = {}): Promise<AlertBaldwinTrustedVerifier> {
  const proof: AlertBaldwinTrustedAttestation = {
    provenance:"synthetic-trusted-verifier",directReceivingMxVerified:true,dkimVerified:true,dmarcAligned:true,allRequiredHeadersBound:true,fullBodyBound:true,mimeSelectionBound:true,tenantIdentityBound:true,
    signerDomain:POLICY.expectedSignerDomain,organizationId:POLICY.expectedOrganizationId,rawSha256:await sha256Hex(raw),bodySha256:await sha256Hex(body),
    signedFrom:POLICY.expectedFrom,signedTo:POLICY.expectedRecipient,signedSubject:POLICY.expectedSubject,signedDate:rawDate,envelopeFrom,envelopeTo:POLICY.expectedRecipient,...override
  };
  return async () => proof;
}
async function check(mime = fixture(), selectedBody = YELLOW, overrides: Partial<AlertBaldwinIngestDependencies> = {}, at = NOW) {
  const raw=rawFor(mime);
  const deps={policy:POLICY,parseMime:async () => mime,verifyAuth:await verifierFor(raw,selectedBody),...overrides};
  return ingestAlertBaldwinRawMail(streamFor(raw),deps,at);
}

for (const [text,flag] of [[YELLOW,"yellow"],[RED,"red"]] as const) {
  test("exact observed phrase "+flag+" is regional and purple unknown",async()=>{
    const parsed = parseAlertBaldwinPlainText(text);
    assert.equal(parsed?.primaryFlag,flag); assert.equal(parsed?.purpleFlag,null);
    const result=await check(fixture({text}),text); assert.ok(result.ok);
    assert.equal(result.observation.primaryFlag,flag); assert.equal(result.observation.purpleFlag,null);
    assert.equal(result.observation.coverage,"regional"); assert.equal(result.observation.issuedAt,issuedAt);
    assert.equal(result.observation.receivedAt,NOW.toISOString());
    assert.match(result.replayKey,/^[a-f0-9]{64}$/); assert.match(result.observation.messageDigest,/^[a-f0-9]{64}$/);
  });
  test("observed nested div/link/image structure "+flag+" is passive",async()=>{
    const markup=html(text);
    const parsed=parseAlertBaldwinHtml(markup);
    assert.equal(parsed?.primaryFlag,flag); assert.equal(parsed?.purpleFlag,null); assert.equal(parsed?.bodyText,text+" "+INFO);
    const mime=fixture({text:undefined,html:markup});
    const result=await check(mime,text+" "+INFO); assert.ok(result.ok);
    assert.equal(result.observation.primaryFlag,flag);
    const serialized=JSON.stringify(result);
    for (const forbidden of ["invalid.example","ALBEACHES","Beach Flag Warning System","@alerts.test","noreply@","Click here","<img","rawSha256"]) assert.ok(!serialized.includes(forbidden));
  });
}
test("mutually consistent MIME alternatives accepted, purple unknown",async()=>{
  assert.ok((await check(fixture({html:html(YELLOW)}))).ok);
});
test("MIME parser cannot mutate original raw bytes used for synthetic proof",async()=>{
  const mime=fixture(); const raw=rawFor(mime); const verifyAuth=await verifierFor(raw,YELLOW);
  const result=await ingestAlertBaldwinRawMail(streamFor(raw),{policy:POLICY,verifyAuth,parseMime:async copy=>{copy.fill(0);return mime}},NOW);
  assert.ok(result.ok);
});
test("two MIME alternatives disagree",async()=>assert.deepEqual(await check(fixture({html:html(RED)})),{ok:false,reason:"body_conflict"}));
test("valid plain alternative cannot bypass unknown HTML alternative",async()=>assert.deepEqual(await check(fixture({html:"<script>"+YELLOW+"</script>"})),{ok:false,reason:"body_conflict"}));
test("Unicode curly apostrophe and nonbreaking spaces normalized",()=>{
  assert.equal(parseAlertBaldwinPlainText(YELLOW.replace("Today's","Today’s").replace("Yellow Flag","Yellow\u00A0Flag"))?.primaryFlag,"yellow");
});
for (const [name, value] of [
  ["no marker","Beach Flag Warning System"],
  ["unsupported green","Today's beach flags are Green Flag, Low Hazard."],
  ["unsupported double red","Today's beach flags are Double Red Flags, Water Closed."],
  ["unsupported purple","Today's beach flags are Purple Flag, Dangerous Marine Life."],
  ["quoted","> "+YELLOW],["forwarded","-----Forwarded Message-----\n"+YELLOW],
  ["duplicate",YELLOW+"\n"+YELLOW],["contradiction",YELLOW+"\n"+RED],
  ["current closure claim",YELLOW+"\nDouble Red Flags. Beach closed."],
  ["additional purple claim",YELLOW+"\nPurple Flag is also flying."],
  ["locality qualifier",YELLOW+"\nOrange Beach only"],
  ["inline unsupported text",YELLOW+" No swimming."],
  ["control",YELLOW.replace("Yellow","Yel\u200Blow")],
  ["oversized",YELLOW+"\n"+"x".repeat(MAX_ALERT_BALDWIN_BODY_CHARS)]
] as const) test("rejects "+name,()=>assert.equal(parseAlertBaldwinPlainText(value),null));
for (const [name,value] of [
  ["script","<script>"+YELLOW+"</script>"],["style hiding",'<div style="display:none">'+YELLOW+"</div>"],
  ["hidden attribute","<div hidden>"+YELLOW+"</div>"],["aria hiding",'<div aria-hidden="true">'+YELLOW+"</div>"],
  ["zero geometry",'<div width="0">'+YELLOW+"</div>"],["active event attrs",'<div onclick="x">'+YELLOW+"</div>"],
  ["anchor candidate",'<a href="https://invalid.example">'+YELLOW+"</a>"],["legend alt",'<img alt="'+YELLOW+'">'],
  ["comment candidate","<!-- "+YELLOW+" -->"],["invalid nested element","<div><span>"+YELLOW+"</div></span>"],
  ["unknown template inline","<iframe>"+YELLOW+"</iframe>"],
  ["quoted html","<blockquote>"+YELLOW+"</blockquote>"],
] as const) test("holds HTML "+name,()=>assert.equal(parseAlertBaldwinHtml(value),null));
test("HTML entity decoding is narrow and exact",()=>assert.equal(parseAlertBaldwinHtml("<div>Today&rsquo;s beach flags are Single Red Flag, High Hazard &amp; Strong Rip Currents.</div>")?.primaryFlag,"red"));

test("disabled default and no trusted verifier never parse raw",async()=>{
  let parsed=false; const parseMime=async()=>{parsed=true;return fixture()};
  const raw=rawFor(fixture());
  assert.deepEqual(await ingestAlertBaldwinRawMail(streamFor(raw),{parseMime},NOW),{ok:false,reason:"authentication_failed",authReason:"auth_disabled"});
  assert.deepEqual(await ingestAlertBaldwinRawMail(streamFor(raw),{parseMime,policy:POLICY},NOW),{ok:false,reason:"authentication_failed",authReason:"auth_unavailable"});
  assert.equal(parsed,false);
});
test("no MIME parser installed",async()=>assert.deepEqual(await check(fixture(),YELLOW,{parseMime:undefined}),{ok:false,reason:"mime_parser_unavailable"}));
test("header-spoofed auth is never enough",async()=>{
  const mime=fixture(); mime.headers=[...mime.headers,{key:"authentication-results",value:"mx.cloudflare.net; dkim=pass; dmarc=pass"}];
  assert.deepEqual(await check(mime,YELLOW,{verifyAuth:async()=>null}),{ok:false,reason:"authentication_failed",authReason:"auth_proof_invalid"});
});
for(const [name, proof] of [["tenant",{organizationId:"WRONG-ORG"}],["raw digest",{rawSha256:"0".repeat(64)}],["body digest",{bodySha256:"0".repeat(64)}]] as const) {
  test("independently bound synthetic proof rejects wrong "+name,async()=>{
    const mime=fixture();assert.deepEqual(await check(mime,YELLOW,{verifyAuth:await verifierFor(rawFor(mime),YELLOW,proof)}),{ok:false,reason:"authentication_failed",authReason:"auth_proof_invalid"});
  });
}
for(const [name, override] of [
  ["attachments",{attachments:[{name:"synthetic.txt"}]}],["wrong origin display",{from:{name:"Other",address:POLICY.expectedFrom}}],
  ["wrong origin address",{from:{name:"AlertBaldwin",address:"noreply@other.example"}}],["wrong subject",{subject:"Fwd: Today's Beach Flags"}],
  ["multiple recipients",{to:[{address:POLICY.expectedRecipient},{address:"other@alerts.test"}]}],["wrong recipient",{to:[{address:"other@alerts.test"}]}],
  ["missing From",{headers:fixture().headers.filter(h=>h.key!=="from")}],
  ...["from","to","subject","date","content-type","content-transfer-encoding"].map(key=>[ "duplicate "+key, {headers:[...fixture().headers,{key,value:"synthetic conflicting"},{key,value:"synthetic conflicting"}]}] as const),
  ["resent",{headers:[...fixture().headers,{key:"Resent-From",value:"other@alerts.test"}]}],
] as [string,Partial<ParsedAlertBaldwinMime>][]) test("invalid MIME "+name,async()=>assert.deepEqual(await check(fixture(override)),{ok:false,reason:"mime_invalid"}));
test("absent body holds",async()=>assert.deepEqual(await check(fixture({text:undefined})),{ok:false,reason:"template_unrecognized"}));
test("future signed date holds",async()=>assert.deepEqual(await check(fixture(),YELLOW,{},new Date("2026-12-20T12:59:00.000Z")),{ok:false,reason:"authentication_failed",authReason:"auth_future"}));
test("stale signed date holds",async()=>assert.deepEqual(await check(fixture(),YELLOW,{},new Date("2026-12-20T14:00:00.000Z")),{ok:false,reason:"authentication_failed",authReason:"auth_stale"}));
test("noncanonical MIME date holds",async()=>assert.deepEqual(await check(fixture({date:"2026-12-20T13:00:00Z"})),{ok:false,reason:"authentication_failed",authReason:"auth_date_invalid"}));
test("invalid declared raw bounds and actual raw-size mismatch",async()=>{
  const mime=fixture(),raw=rawFor(mime);const deps={policy:POLICY,parseMime:async()=>mime,verifyAuth:await verifierFor(raw,YELLOW)};
  for(const size of [0,-1,NaN,Infinity,MAX_ALERT_BALDWIN_RAW_BYTES+1]) assert.deepEqual(await ingestAlertBaldwinRawMail(streamFor(raw,size),deps,NOW),{ok:false,reason:"raw_size_invalid"});
  for(const size of [raw.length-1,raw.length+1]) assert.deepEqual(await ingestAlertBaldwinRawMail(streamFor(raw,size),deps,NOW),{ok:false,reason:"raw_stream_invalid"});
});
test("unexpected raw-stream chunk type holds",async()=>{
  const mime=fixture(),raw=rawFor(mime);const deps={policy:POLICY,parseMime:async()=>mime,verifyAuth:await verifierFor(raw,YELLOW)};
  const broken={...streamFor(raw),raw:new ReadableStream({start(controller){controller.enqueue("bad");controller.close()}}) as unknown as ReadableStream<Uint8Array>};
  assert.deepEqual(await ingestAlertBaldwinRawMail(broken,deps,NOW),{ok:false,reason:"raw_stream_invalid"});
});
test("parser error never exposes details",async()=>{
  assert.deepEqual(await check(fixture(),YELLOW,{parseMime:async()=>{throw Error("sensitive content https://invalid.example")}}),{ok:false,reason:"mime_invalid"});
});
test("unsigned Message-ID changes do not create new authenticated issuance",async()=>{
  const original=fixture(), shifted=fixture({messageId:"<changed@alerts.test>",headers:[...original.headers,{key:"message-id",value:"<changed@alerts.test>"}]});
  const a=await check(original),b=await check(shifted); assert.ok(a.ok&&b.ok);
  assert.equal(a.replayKey,b.replayKey);assert.equal(a.observation.messageDigest,b.observation.messageDigest);
});
