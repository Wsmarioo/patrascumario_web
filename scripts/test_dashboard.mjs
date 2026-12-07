// Run with a local Chromium executable. All requests use synthetic fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const browser=process.env.CHROMIUM_BIN || "chromium";
const dir=mkdtempSync(join(tmpdir(),"studio-dashboard-"));
const script=readFileSync("public/dashboard_script.js","utf8");
const html=readFileSync("public/_admin/dashboard.html","utf8")
  .replace(/<link[^>]*>/g,"").replace(/<script defer[^]*?<\/script>/,"").replace(/src="\/assets\/pm_logo.webp"/,"");
function exercise() {
  const rows=Array.from({length:125},(_,id)=>({id:id+1,business_name:"Shop "+id,created_at:"2026-01-01",
    status:"New",qualification_reasons:"[]",contact_method:"Email",contact_value:"one@example.test",notes:""}));
  globalThis.fetch=async input=>{
    const url=new URL(input,"https://fixture.test");
    const start=Number(url.searchParams.get("offset"));
    const filtered=rows.filter(row=>row.business_name.includes(url.searchParams.get("q")||""));
    const page=filtered.slice(start,start+100);
    return Response.json({leads:page,inquiries:page,total:filtered.length,
      counts:{total:125,new:125,progress:0,won:0,qualified:0,eligible:0,contacted:0,converted:0}});
  };
  window.onload=async()=>{
    const wait=()=>new Promise(resolve=>setTimeout(resolve,30));
    const el=id=>document.getElementById(id);
    await wait();
    if(el("total").textContent!=="125") return;
    el("inquiry-next").click();await wait();
    if(el("inquiries").children.length!==25 || !el("inquiry-next").disabled) return;
    el("search").value="Shop 124";el("search").dispatchEvent(new Event("input"));await wait();
    if(el("inquiries").children.length!==1) return;
    document.querySelector("[data-tab=leads]").click();await wait();
    el("crm-next").click();await wait();
    if(el("crm-leads").children.length!==25) return;
    el("crm-prev").click();await wait();
    if(el("crm-leads").children.length===100) document.body.dataset.audit="passed";
  };
}
try {
  const file=join(dir,"dashboard.html");
  writeFileSync(file,html.replace("</body>",()=>'<script>('+exercise.toString()+')()</script><script>'+script+'</script></body>'));
  const dom=execFileSync(browser,["--headless","--disable-gpu","--disable-background-networking","--no-sandbox",
    "--host-resolver-rules=MAP * ~NOTFOUND","--user-data-dir="+join(dir,"profile"),"--virtual-time-budget=3000",
    "--dump-dom",pathToFileURL(file).href],{maxBuffer:12_000_000,encoding:"utf8",timeout:30000});
  assert.match(dom.slice(0,2000),/data-audit="passed"/);
  console.log("Dashboard pagination, totals and search passed in Chromium.");
} finally { rmSync(dir,{recursive:true,force:true}); }
