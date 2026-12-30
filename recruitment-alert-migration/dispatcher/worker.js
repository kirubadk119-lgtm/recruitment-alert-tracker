const CATEGORY_NAMES = new Set(["Admit Cards", "Interview", "Results", "Corrigendum", "Recruitment"]);
function json(data, status=200) { return new Response(JSON.stringify(data), {status, headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}}); }
function b64url(input) { const bytes=input instanceof Uint8Array?input:new TextEncoder().encode(input); let binary=""; for(const b of bytes) binary+=String.fromCharCode(b); return btoa(binary).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,""); }
function pemToBytes(pem) { const body=pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,""); const raw=atob(body); return Uint8Array.from(raw,c=>c.charCodeAt(0)); }
async function getAccessToken(account) {
  const now=Math.floor(Date.now()/1000);
  const header=b64url(JSON.stringify({alg:"RS256",typ:"JWT"}));
  const claims=b64url(JSON.stringify({iss:account.client_email,scope:"https://www.googleapis.com/auth/firebase.messaging",aud:account.token_uri,iat:now,exp:now+3600}));
  const unsigned=header+"."+claims;
  const key=await crypto.subtle.importKey("pkcs8",pemToBytes(account.private_key),{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["sign"]);
  const sig=new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5",key,new TextEncoder().encode(unsigned)));
  const response=await fetch(account.token_uri,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({grant_type:"urn:ietf:params:oauth:grant-type:jwt-bearer",assertion:unsigned+"."+b64url(sig)})});
  if(!response.ok) throw new Error("Firebase authentication failed: HTTP "+response.status);
  return (await response.json()).access_token;
}
export default {
  async fetch(request, env) {
    if(request.method!=="POST" || new URL(request.url).pathname!=="/notify") return new Response("Not found",{status:404});
    try {
      const body=await request.json();
      const items=(Array.isArray(body.items)?body.items:[]).filter(x=>x && CATEGORY_NAMES.has(x.category) && x.url && x.title).slice(0,5);
      if(!items.length) return json({ok:true,sent:0});
      if(!env.FIREBASE_SERVICE_ACCOUNT) throw new Error("FIREBASE_SERVICE_ACCOUNT secret missing on dispatcher");
      const account=JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
      const rows=await env.DB.prepare("SELECT fcm_token FROM subscriptions").all();
      if(!rows.results?.length) return json({ok:true,sent:0,devices:0});
      const token=await getAccessToken(account);
      const endpoint="https://fcm.googleapis.com/v1/projects/"+account.project_id+"/messages:send";
      let sent=0, failed=0;
      for(const item of items) for(const row of rows.results) {
        const resp=await fetch(endpoint,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify({message:{token:row.fcm_token,notification:{title:item.organization+" — "+item.category,body:item.title},data:{url:item.url,organization:item.organization,category:item.category},webpush:{fcm_options:{link:item.url}}}})});
        if(resp.ok) sent++; else { failed++; console.error("FCM send failed",resp.status,(await resp.text()).slice(0,200)); }
      }
      return json({ok:failed===0,sent,failed,devices:rows.results.length});
    } catch(error) { console.error("Dispatcher error",String(error)); return json({ok:false,error:String(error?.message||error)},500); }
  }
};
