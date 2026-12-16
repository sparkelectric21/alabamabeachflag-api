import { describe, expect, it } from "vitest";
import { EVENT_PREFIX, SNAPSHOT_KEY, normalizedEvent } from "../src/beachEvents/store";
import { eventAdminRevision, handleBeachEventHistory, handleBeachEventsAdminUpdate } from "../src/routes/beachEvents";
import { authenticateAdminRequest } from "../src/services/admin/auth";
import type { BeachEvent, BeachEventsSnapshot, SourceFacts } from "../src/beachEvents/types";
import type { Env } from "../src/types";
import { CURRENT_KEY, defaultOperationalControl } from "../src/operationalControl/store";

const source="https://calendar.example.invalid/abf-synthetic";
const root="https://www.alabamabeachflag.com/admin/service/operations/admin";
const now=new Date("2027-01-10T12:00:00Z");
function harness(control?: "monitorOnly" | "disabled"){
  const values=new Map<string,string>();
  if(control){ const doc=defaultOperationalControl(now); doc.controls["domains.beachEvents"]={state:control}; values.set(CURRENT_KEY,JSON.stringify(doc)); }
  const kv={
    get: async (key:string,type?:string)=>{ const value=values.get(key); return value===undefined?null:type==="json"?JSON.parse(value):value; },
    put: async(key:string,value:string)=>{values.set(key,value);},
    delete: async(key:string)=>{values.delete(key);},
    list: async({prefix}:{prefix:string})=>({keys:[...values.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true}),
  };
  const env={BEACH_DATA:kv,APP_ENVIRONMENT:"production",VERIFICATION_ALERT_ENVIRONMENT:"production",HISTORICAL_DATA_ENVIRONMENT:"production",ACCESS_TEAM_DOMAIN:"https://access.example.invalid",ACCESS_AUD:"synthetic-audience",ACCESS_PRODUCTION_ROUTINE_EVENT_SERVICE_TOKENS:"synthetic-service",ACCESS_PRODUCTION_ROUTINE_EVENT_AUD:"synthetic-production-audience",ABF_PRODUCTION_ROUTINE_EVENT_READ_ENABLED:"true",ABF_PRODUCTION_ROUTINE_EVENT_WRITE_ENABLED:"true"} as unknown as Env;
  const fixture=(id:string)=>{
    const facts:SourceFacts={providerId:"gulfShoresCity",externalId:id,title:"Synthetic beach cleanup",venue:"Gulf Place Town Green",startAt:"2027-01-10T14:00:00.000Z",endAt:"2027-01-10T16:00:00.000Z",allDay:false,recurring:false,sourceName:"Synthetic calendar",sourceURL:source,sourceStatus:"confirmed"};
    const record=normalizedEvent(facts,now)!;
    expect(record).toMatchObject({status:"pendingReview",impactLevel:"informational",matchConfidence:"exact",location:{classification:"beachSpecific",exactAssignmentSupported:true}});
    values.set(EVENT_PREFIX+record.id,JSON.stringify(record));
    return record;
  };
  const read=(id:string):BeachEvent=>JSON.parse(values.get(EVENT_PREFIX+id)!);
  const verify=async(_token:string,_issuer:string,audience:string|string[])=>{ if(audience!=="synthetic-production-audience") throw new Error("wrong audience"); return {common_name:"synthetic-service",sub:"",aud:"synthetic-production-audience"}; };
  const patch=async(id:string,changes:Record<string,unknown>,minute=1,revision=eventAdminRevision(read(id)))=>{
    const request=new Request(root+"/beach-events/"+encodeURIComponent(id),{method:"PATCH",headers:{"Content-Type":"application/json","If-Match":revision,"cf-access-jwt-assertion":"synthetic-test-only"},body:JSON.stringify(changes)});
    const identity=await authenticateAdminRequest(request,env,verify);
    expect(identity).toEqual({method:"access",subject:"abf-ai-operations-production",role:"routine-event-operator"});
    return handleBeachEventsAdminUpdate(request,env,identity!,id,new Date(now.getTime()+minute*60000));
  };
  const history=async(id:string)=>{
    const request=new Request(root+"/beach-events/"+encodeURIComponent(id)+"/history",{headers:{"cf-access-jwt-assertion":"synthetic-test-only"}});
    expect((await authenticateAdminRequest(request,env,verify))?.role).toBe("routine-event-operator");
    const response=await handleBeachEventHistory(request,env,id);
    expect(response.status).toBe(200);
    return (await response.json() as {items:any[]}).items;
  };
  const snapshot=():BeachEventsSnapshot=>JSON.parse(values.get(SNAPSHOT_KEY)!);
  return {fixture,read,patch,history,snapshot};
}
const evidence=(note:string)=>({verificationSource:source,verificationNote:note});
describe("ABF production proposal isolated synthetic persistence and audit",()=>{
  it("corrects copy, approves, then separately publishes; records audit and preserves source",async()=>{
    const h=harness(), e=h.fixture("synthetic-approve");
    expect((await h.patch(e.id,{...evidence("Synthetic correction evidence"),title:"Synthetic corrected cleanup"},1)).status).toBe(200);
    expect(h.read(e.id)).toMatchObject({title:"Synthetic corrected cleanup",status:"pendingReview",sourceFacts:e.sourceFacts,sourceRevision:e.sourceRevision});
    expect(h.snapshot().beaches).toEqual({});
    expect((await h.patch(e.id,{...evidence("Synthetic premature publish"),status:"published"},2)).status).toBe(403);
    expect((await h.patch(e.id,{...evidence("Synthetic approval evidence"),status:"approved"},3)).status).toBe(200);
    expect(h.read(e.id)).toMatchObject({status:"approved",reviewedSourceRevision:e.sourceRevision});
    expect(h.snapshot().beaches).toEqual({});
    expect((await h.patch(e.id,{...evidence("Synthetic publication evidence"),status:"published"},4,eventAdminRevision(e))).status).toBe(412);
    expect((await h.patch(e.id,{...evidence("Synthetic publication evidence"),status:"published"},5)).status).toBe(200);
    expect(h.read(e.id)).toMatchObject({status:"published",sourceFacts:e.sourceFacts});
    expect(h.snapshot().beaches[e.beachId]).toEqual([expect.objectContaining({id:e.id,title:"Synthetic corrected cleanup"})]);
    const publicJson=JSON.stringify(h.snapshot());
    expect(publicJson).not.toContain("Synthetic publication evidence");
    expect(publicJson).not.toContain("internalNotes");
    const history=await h.history(e.id);
    expect(history).toHaveLength(3);
    expect(history).toEqual(expect.arrayContaining([
      expect.objectContaining({actor:"abf-ai-operations-production",authenticationMethod:"access",previousState:"pendingReview",newState:"pendingReview",changedFields:expect.arrayContaining(["title","internalNotes"]),publicOutputAffected:false}),
      expect.objectContaining({actor:"abf-ai-operations-production",previousState:"pendingReview",newState:"approved",sourceRevision:e.sourceRevision,publicOutputAffected:false}),
      expect.objectContaining({actor:"abf-ai-operations-production",previousState:"approved",newState:"published",sourceRevision:e.sourceRevision,publicOutputAffected:true})
    ]));
    expect(JSON.stringify(history)).toContain("Synthetic approval evidence");
    expect(JSON.stringify(history)).toContain("Synthetic publication evidence");
  });
  it("disregards a separate unpublished event and audits the reason",async()=>{
    const h=harness(),e=h.fixture("synthetic-disregard");
    expect((await h.patch(e.id,{...evidence("Synthetic duplicate review"),status:"disregarded"})).status).toBe(200);
    expect(h.read(e.id)).toMatchObject({status:"disregarded",sourceFacts:e.sourceFacts});
    expect(h.snapshot().beaches).toEqual({});
    const history=await h.history(e.id);
    expect(history).toEqual([expect.objectContaining({actor:"abf-ai-operations-production",previousState:"pendingReview",newState:"disregarded",publicOutputAffected:false})]);
    expect(JSON.stringify(history)).toContain("Synthetic duplicate review");
  });
});
describe("production routine operator respects operational hold",()=>{
  for(const state of ["monitorOnly","disabled"] as const) {
    it("blocks writes when beach event operational control is "+state,async()=>{
      const h=harness(state),e=h.fixture("synthetic-control-"+state);
      const result=await h.patch(e.id,{...evidence("Synthetic hold check"),status:"approved"});
      expect(result.status).toBe(403);
      expect(await result.json()).toEqual({error:"routine_event_control_not_enabled"});
      expect(h.read(e.id)).toEqual(e);
      expect(await h.history(e.id)).toEqual([]);
    });
  }
});