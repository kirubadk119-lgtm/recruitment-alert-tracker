const SCANNERS = [
  { id: "SBI", binding: "SCAN_SBI" },
  { id: "IBPS", binding: "SCAN_IBPS" },
  { id: "RBI", binding: "SCAN_RBI" },
  { id: "NABARD", binding: "SCAN_NABARD" },
  { id: "NIACL", binding: "SCAN_NIACL" },
  { id: "NICL", binding: "SCAN_NICL" },
  { id: "OICL", binding: "SCAN_OICL" },
  { id: "UIIC", binding: "SCAN_UIIC" },
  { id: "GIC", binding: "SCAN_GIC" },
  { id: "LIC", binding: "SCAN_LIC" },
  { id: "IRDAI", binding: "SCAN_IRDAI" },
  { id: "AIC", binding: "SCAN_AIC" },
  { id: "ECGC", binding: "SCAN_ECGC" }];
async function runOne(item, env) {
  try { const response = await env[item.binding].fetch("https://scanner.internal/_scan", { method: "POST" }); const body = await response.json().catch(()=>({})); console.log("scanner", item.id, response.status, JSON.stringify(body)); return {site:item.id, httpStatus:response.status, ...body}; }
  catch(error) { console.error("scanner service failed", item.id, String(error)); return {site:item.id, ok:false, error:String(error?.message||error)}; }
}
async function runAll(env) {
  const results=[]; let cursor=0;
  const workers=Array.from({length:5},async()=>{ while(true){ const i=cursor++; if(i>=SCANNERS.length) return; results[i]=await runOne(SCANNERS[i],env); } });
  await Promise.all(workers);
  const ok=results.filter(x=>x?.ok).length; console.log("scan cycle complete", ok+"/"+SCANNERS.length, JSON.stringify(results));
}
export default { async scheduled(controller,env,ctx) { ctx.waitUntil(runAll(env)); }, async fetch() { return new Response("Scheduler is private; use its Cron Trigger.",{status:404}); } };
