import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { crmApi, parseCsv } from "../src/crm.js";
import { dispatchNotificationByKey, retryPendingAndFailedNotifications } from "../src/notifications.js";
import { reserveActions } from "../src/automation.js";
import { createInquiry } from "../src/inquiries.js";

const migrations = readdirSync("migrations").sort().map(file => readFileSync("migrations/"+file,"utf8"));
function fixture(count=migrations.length) {
  const sql = new DatabaseSync(":memory:");
  for (const migration of migrations.slice(0,count)) sql.exec(migration);
  function prepare(query,args=[]) {
    const statement=sql.prepare(query);
    function run() {
      const result=statement.run(...args);
      return {meta:{changes:result.changes,last_row_id:result.lastInsertRowid}};
    }
    return {bind:(...values)=>prepare(query,values),run,first:()=>statement.get(...args),
      all:()=>({results:statement.all(...args)})};
  }
  const DB={prepare,batch(statements) {
    sql.exec("BEGIN");
    try { const results=statements.map(s=>s.run()); sql.exec("COMMIT"); return results; }
    catch(error) { sql.exec("ROLLBACK"); throw error; }
  }};
  return {sql,DB};
}
async function request(env,path,body,method="POST") {
  return crmApi(new Request("http://localhost"+path,{method,headers:{"content-type":"application/json"},body:JSON.stringify(body)}),env,path);
}
const leads="/api/admin/leads";
const approved={country:"GB",contact_method:"Email",status:"Qualified",outreach_eligible:true,
  eligibility_basis:"express_consent",approval_evidence:"Synthetic signed request #12"};

test("the full upgrade preserves every inquiry field and accepts the original intake insert", () => {
  const {sql} = fixture(1);
  const intake = `INSERT INTO inquiries(created_at,region,business_name,listing_url,contact_method,contact_value)
    VALUES ('2026-01-01','UK','Synthetic','https://example.test','Email','test@example.test')`;
  sql.exec(intake);
  sql.exec(`UPDATE inquiries SET id=42, country='RO', region='RO', business_name='Școala Test',
    notes='Line one' || char(10) || 'Line two', status='Contacted', admin_notes='Owner review'`);
  sql.exec(intake);
  const rows = () => sql.prepare("SELECT * FROM inquiries ORDER BY id").all();
  const before = rows();
  for (const migration of migrations.slice(1)) sql.exec(migration);
  assert.deepEqual(rows(), before);
  sql.exec(intake);
  assert.deepEqual(rows().slice(0, 2), before);
  assert.equal(rows()[2].id, 44);
  assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(sql.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  sql.close();
});

test("upgrade preserves duplicates, history and old opt-outs across both 0005 histories",()=>{
  for(const oldIndexes of [true,false]){
    const {sql}=fixture(4);
    const insert=sql.prepare("INSERT INTO leads(created_at,updated_at,business_name,normalized_key,contact_method,contact_value,status,outreach_eligible) VALUES('a','b','L',?,'Phone','40712345678','Qualified',1)");
    insert.run("same"); insert.run(oldIndexes?"other":"same");
    sql.exec("INSERT INTO inquiries(created_at,region,business_name,listing_url,contact_method,contact_value) VALUES('a','UK','I','','Phone','123')");
    sql.exec("INSERT INTO suppressions(created_at,channel,normalized_value,reason) VALUES('a','All','+40 712 345 678','opt_out')");
    sql.exec(migrations[4]);
    if(oldIndexes) sql.exec("CREATE UNIQUE INDEX idx_leads_identity ON leads(normalized_key,contact_method,contact_value); CREATE UNIQUE INDEX idx_leads_source_lead_id ON leads(source_lead_id) WHERE source_lead_id!=''");
    sql.exec(migrations[5]);
    const optOuts = () => sql.prepare("SELECT * FROM suppressions ORDER BY id").all();
    const preserved = optOuts();
    assert.ok(preserved.length);
    for (const migration of migrations.slice(6)) sql.exec(migration);
    assert.deepEqual(optOuts(), preserved);
    assert.deepEqual(sql.prepare("PRAGMA foreign_key_check").all(), []);
    assert.deepEqual(sql.prepare("SELECT id,status,outreach_eligible FROM leads ORDER BY id").all().map(Object.values),[[1,'Opted Out',0],[2,'Opted Out',0]]);
    assert.equal(sql.prepare("SELECT count(*) n FROM migration_review WHERE kind='identity'").get().n,oldIndexes?0:2);
    assert.equal(sql.prepare("SELECT id FROM inquiries").get().id,1);
    assert.equal(sql.prepare(reserveActions).run().changes,0);
    assert.equal(sql.prepare("pragma integrity_check").get().integrity_check,"ok");
  }
});

test("approval is explicit, recipient-bound and versioned, and suppression survives stale writes",async()=>{
  const env=fixture();
  const response=await request(env,leads,{...approved,business_name:"Shop",contact_value:"one@example.test"});
  assert.equal(response.status,201);
  const path=leads+"/1";
  assert.equal((await request(env,path,{notes:"stale"},"PATCH")).status,400);
  const edited=await request(env,path,{version:1,contact_method:"Phone",contact_value:"+40 712 345 678"},"PATCH");
  assert.equal((await edited.json()).lead.outreach_eligible,0);
  assert.equal((await request(env,path,{version:2,outreach_eligible:true},"PATCH")).status,400);
  assert.equal((await request(env,path,{version:2,outreach_eligible:true,approval_evidence:"Synthetic updated decision",eligibility_basis:"manual_verified"},"PATCH")).status,200);
  await request(env,"/api/admin/suppressions",{channel:"WhatsApp",value:"40712345678"});
  assert.equal((await request(env,path,{version:3,notes:"late"},"PATCH")).status,409);
  assert.throws(()=>env.sql.exec("UPDATE leads SET outreach_eligible=1"),/Invalid recipient/);
  assert.equal(env.sql.prepare(reserveActions).run().changes,0);
  assert.equal(env.sql.prepare("SELECT count(*) n FROM approval_history").get().n,4);
});

test("durable reservations alone consume quota, recover after abort and roll over in UTC",async()=>{
  const env=fixture();
  for(let i=0;i<16;i++) await request(env,leads,{...approved,business_name:"Shop"+i,contact_value:i+"@example.test"});
  const reserve=()=>env.sql.prepare(reserveActions).run().changes;
  env.sql.exec("CREATE TRIGGER interrupt BEFORE INSERT ON automation_actions WHEN NEW.target_ref='lead:3' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  assert.throws(reserve,/interrupted/);
  assert.equal(env.sql.prepare("SELECT count(*) n FROM automation_actions").get().n,0);
  env.sql.exec("DROP TRIGGER interrupt");
  assert.equal(reserve(),5);assert.equal(reserve(),5);assert.equal(reserve(),0);
  // Move the wall clock, preserving the action ledger and all idempotency keys.
  const tomorrow=reserveActions.replaceAll("'now'","'now','+1 day'");
  // SQLite's clock also guards direct inserts. Exercise the next day by advancing the fixture clock in both statements.
  const trigger=env.sql.prepare("SELECT sql FROM sqlite_master WHERE name='validate_reservation'").get().sql;
  env.sql.exec("DROP TRIGGER validate_reservation");
  env.sql.exec(trigger.replaceAll("'now'","'now','+1 day'"));
  assert.equal(env.sql.prepare(tomorrow).run().changes,5);
});

test("reserved attempts, definite rejection, ambiguity, expiration and held backlog",async t=>{
  const env=fixture();
  Object.assign(env,{RUNTIME_ENV:"production",ENABLE_PROVIDER_DELIVERY:"true",NOTIFY_WEBHOOK_URL:"https://ntfy.sh/synthetic"});
  const sql=env.sql;
  const insert=key=>sql.prepare("INSERT INTO notifications(created_at,updated_at,dedupe_key,event_type,channel,summary,status) VALUES('','',''||?,'test','pending','fixture','pending')").run(key);
  const row=key=>sql.prepare("SELECT * FROM notifications WHERE dedupe_key=?").get(key);
  let http=200,calls=0;
  t.mock.method(globalThis,"fetch",async(_url,opts)=>{calls++;assert.equal(opts.redirect,"error");return new Response("",{status:http})});
  insert("held");
  sql.exec("UPDATE automation_state SET value='true' WHERE key='owner_notifications_enabled'");
  await retryPendingAndFailedNotifications(env);
  assert.equal(row("held").status,"held");assert.equal(calls,0);
  insert("race");sql.exec("UPDATE notifications SET attempts=2 WHERE dedupe_key='race'");
  await Promise.all(Array.from({length:25},()=>dispatchNotificationByKey(env,"race")));
  assert.equal(calls,1);assert.equal(row("race").attempts,3);
  insert("expired");sql.exec("UPDATE notifications SET status='sending',lease_expires_at='2000' WHERE dedupe_key='expired'");
  await dispatchNotificationByKey(env,"expired");await retryPendingAndFailedNotifications(env);
  assert.equal(row("expired").status,"ambiguous");assert.equal(calls,1);
  insert("gateway");http=502;await dispatchNotificationByKey(env,"gateway");
  assert.equal(row("gateway").status,"ambiguous");
  insert("backoff");http=429;await dispatchNotificationByKey(env,"backoff");await retryPendingAndFailedNotifications(env);
  assert.equal(row("backoff").attempts,1);
  insert("local");env.LOCAL_DEV="true";await dispatchNotificationByKey(env,"local");
  assert.equal(row("local").status,"dry_run");assert.equal(calls,3);
});

test("same submission creates one inquiry and one outbox event, while edits and new tokens remain distinct", async () => {
  const env = fixture();
  env.LOCAL_DEV = "true";
  const body = { business: "Test", link: "https://example.test", contact_method: "Email",
    contact_value: "test@example.test", submission_id: crypto.randomUUID() };
  const post = changes => createInquiry(new Request("http://localhost", {
    method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify({...body,...changes})
  }), env, {}, "UK");
  const count = table => env.sql.prepare("SELECT count(*) AS n FROM " + table).get().n;
  const responses = await Promise.all([post(), post()]);
  assert.deepEqual(responses.map(r => r.status), [201, 201]);
  assert.equal(count("inquiries"), 1);
  assert.equal(count("notifications"), 1);
  await post({notes: "Corrected"});
  await post({submission_id: crypto.randomUUID()});
  assert.equal(count("inquiries"), 3);
  assert.equal(count("notifications"), 3);
  env.sql.close();
});

test("outbox failure rolls back intake and legacy contact ambiguity survives import",async()=>{
  const env=fixture();env.LOCAL_DEV="true";
  env.sql.exec("CREATE TRIGGER stop BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT,'outbox unavailable'); END");
  const intake=new Request("http://localhost",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
    business:"Sample",link:"https://example.test",contact_method:"Email",contact_value:"sample@example.test"})});
  await assert.rejects(createInquiry(intake,env,{},"UK"),/outbox unavailable/);
  assert.equal(env.sql.prepare("SELECT count(*) n FROM inquiries").get().n,0);
  const csv="lead_id,date_added,market,niche,business_name,city,maps_url,current_web_status,channel,contact_handle,status,demo_url,quote_amount,notes\n001,2025-01-01,UK,barber,Legacy,London,,social_only,email,+44 20 1234 5678,Contacted,,400,old";
  const result=await request(env,leads+"/import",{csv,dryRun:false});
  assert.equal((await result.json()).inserted,1);
  const lead=env.sql.prepare("SELECT * FROM leads").get();
  assert.equal(lead.status,"Contacted");assert.equal(lead.source_lead_id,"001");assert.equal(lead.outreach_eligible,0);
  assert.match(lead.notes,/\+44 20 1234 5678/);
  assert.ok(parseCsv('name,notes\nX,"a"z').error);
});

test("historical ambiguity blocks approvals until explicit review and same-ID histories survive",async()=>{
  const env=fixture(5);
  env.sql.exec("INSERT INTO suppressions(created_at,channel,normalized_value,reason) VALUES('','All','0733 456 789','opt_out')");
  env.sql.exec(migrations[5]);
  const result=await request(env,leads,{...approved,business_name:"Needs review",contact_value:"one@example.test"});
  assert.equal(result.status,409);
  const review=env.sql.prepare("SELECT evidence,resolution FROM migration_review WHERE kind='suppression'").get();
  assert.match(review.evidence,/0733/);assert.equal(review.resolution,"");
  const csv="business_name,lead_id,status,email\nShop A,001,Contacted,a@example.test\nShop B,001,Converted,b@example.test";
  await request(env,leads+"/import",{csv,dryRun:false});
  assert.equal(env.sql.prepare("SELECT count(*) n FROM legacy_import_evidence").get().n,2);
  assert.equal(env.sql.prepare("SELECT count(*) n FROM leads").get().n,1);
});

test("inquiry pagination and counts share persisted rows; malformed page values stay bounded",async()=>{
  const {adminApi} = await import("../src/inquiries.js");
  const env=fixture();
  const insert=env.sql.prepare("INSERT INTO inquiries(created_at,region,business_name,listing_url,contact_method,contact_value) VALUES('','UK',?,'','Phone','1')");
  for(let i=0;i<125;i++) insert.run("Shop "+i);
  for(const [query,size] of [["offset=100",25],["q=Shop%20124",1],["limit=1.5",1]]) {
    const response=await adminApi(new Request("http://localhost/api/admin/inquiries?"+query),env,"/api/admin/inquiries");
    const page=await response.json();assert.equal(page.inquiries.length,size);assert.equal(page.counts.total,125);
  }
});

test("committed reservations survive ordinary edits and cannot be refunded by deletion",async()=>{
  const env=fixture();
  await request(env,leads,{...approved,business_name:"Immutable",contact_value:"one@example.test"});
  assert.equal(env.sql.prepare(reserveActions).run().changes,1);
  assert.throws(()=>env.sql.exec("DELETE FROM automation_actions"),/immutable/);
  assert.throws(()=>env.sql.exec("UPDATE automation_actions SET created_at='2000'"),/immutable/);
});

test("CSV opt-outs require suppression even when a duplicate would be skipped", async () => {
  const env = fixture();
  const header = "business_name,city,country,contact_method,contact_value,status";
  const lead = "Test Salon,Leeds,GB,Email,desk@example.test,";
  const rows = [lead + "Qualified", lead + "Opted Out"];
  const send = (lines, dryRun) => request(env, leads + "/import", {
    csv: [header, ...lines].join("\n"), dryRun
  });
  for (const lines of [rows, [...rows].reverse()]) {
    for (const dryRun of [true, false]) {
      const response = await send(lines, dryRun);
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /Suppressions/);
    }
  }
  assert.equal(env.sql.prepare("SELECT count(*) n FROM leads").get().n, 0);
  assert.equal(env.sql.prepare("SELECT count(*) n FROM suppressions").get().n, 0);
  const optOut = await request(env, "/api/admin/suppressions", {channel:"Email", value:"desk@example.test"});
  assert.equal(optOut.status, 201);
  const result = await (await send(rows, false)).json();
  assert.deepEqual([result.inserted, result.duplicates, result.suppressed], [1, 1, 1]);
  const saved = env.sql.prepare("SELECT status,outreach_eligible FROM leads").get();
  assert.equal(saved.status, "Opted Out");
  assert.equal(saved.outreach_eligible, 0);
  env.sql.close();
});

test("an existing approved lead's CSV opt-out needs explicit reconciliation", async () => {
  const env = fixture();
  const lead = {...approved, business_name:"Salon", city:"Leeds", contact_value:"prior@example.test"};
  assert.equal((await request(env, leads, lead)).status, 201);
  const csv = "business_name,city,country,contact_method,contact_value,status\nSalon,Leeds,GB,Email,prior@example.test,Opted Out";
  const preview = () => request(env, leads + "/import", {csv, dryRun:true});
  assert.equal((await preview()).status, 409);
  assert.equal((await request(env, "/api/admin/suppressions", {channel:"Email", value:lead.contact_value})).status, 201);
  assert.equal((await (await preview()).json()).duplicates, 1);
  assert.equal(env.sql.prepare("SELECT outreach_eligible FROM leads").get().outreach_eligible, 0);
  env.sql.close();
});

test("CSV duplicates cannot bury contact history under a prospect status", async () => {
  const env = fixture();
  const header = "business_name,city,country,email,status";
  const shop = "Test Salon,Leeds,GB,desk@example.test,";
  const send = (rows, dryRun) => request(env, leads + "/import", {
    csv: [header, ...rows].join("\n"), dryRun
  });
  for (const dryRun of [true, false]) {
    const response = await send([shop + "Qualified", shop + "Contacted"], dryRun);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /row 2 is marked Contacted/);
  }
  assert.equal(env.sql.prepare("SELECT count(*) n FROM leads").get().n, 0);
  const reviewed = await (await send([shop + "Contacted", shop + "Qualified"], false)).json();
  assert.deepEqual([reviewed.inserted, reviewed.duplicates], [1, 1]);
  const row = env.sql.prepare("SELECT status,outreach_eligible FROM leads").get();
  assert.equal(row.status, "Contacted");
  assert.equal(row.outreach_eligible, 0);
  assert.equal((await send([shop + "Contacted"], false)).status, 200);
  env.sql.close();
});

test("CSV history conflict against a saved source ID stops the batch without changing the CRM", async () => {
  const env = fixture();
  const csv = "lead_id,business_name,email,status\n";
  const send = rows => request(env, leads + "/import", {csv:csv + rows,dryRun:false});
  assert.equal((await send("A,Test Salon,desk@example.test,Qualified")).status, 200);
  const snapshot = () => env.sql.prepare("SELECT * FROM leads").all();
  const before = snapshot();
  assert.equal((await send("B,Other,new@example.test,New\nA,Renamed,changed@example.test,In Discussion")).status, 409);
  assert.deepEqual(snapshot(), before);
  env.sql.close();
});
