// Print Well Co — Priya pipeline v13 + CRM message ingestion (best-effort).
// Every WhatsApp event is also recorded in crm_chats/crm_messages so the CRM
// chat view and the Mark Done gate have a real writer:
//   inbound customer message  -> sender='customer', agent=assigned agent
//   Priya bot reply (API send)-> sender='priya',    agent='' (never unlocks Mark Done)
//   agent reply echo          -> sender='agent',    agent=assigned agent
//     (WhatsApp coexistence 'smb_message_echoes': replies typed in the shared
//      WhatsApp Business inbox; the echo carries no agent identity, so the
//      customer's assigned agent is credited — see REPORT blockers.)
// Recording NEVER breaks Priya: every DB step is isolated, time-boxed, and a
// failure only skips the CRM row. Dedupe: wa_message_id UNIQUE (sql/004) with
// ignore-duplicates; before 004 runs, inserts fall back to core columns.
import crypto from 'node:crypto';
import { sb, dbConfig } from './_lib.js';
// Stage 1 Samajhne wala | Stage 2 Training wala | Stage 3 Chhota/Human/Verify | Stage 4 Final reply
const CATALOG_URL='https://www.printwellco.in/products.json?limit=250';
const sessions={}; let catalogCache={at:0,products:[]};
async function getCatalog(){ if(Date.now()-catalogCache.at<600000&&catalogCache.products.length) return catalogCache.products;
 try{ const r=await fetch(CATALOG_URL); const d=await r.json();
  const products=(d.products||[]).map(p=>({title:p.title,price:p.variants&&p.variants[0]?Number(p.variants[0].price):null,url:'https://www.printwellco.in/products/'+p.handle})).filter(p=>p.price);
  catalogCache={at:Date.now(),products}; return products; }catch{ return catalogCache.products; } }

// ---------- STAGE 1: SAMAJHNE WALA ----------
function understand(raw, sess){
 const t=' '+raw.toLowerCase()+' ';
 const u={raw,t,lang:/[\u0900-\u097F]/.test(raw)?'hi':(/\b(bhai|chahiye|kya|hai|mujhe|kaise|kitna|batao|wala|liye|karna|ho|ji)\b/.test(t)?'hinglish':'en')};
 const has=(...ws)=>ws.some(w=>t.includes(w)); u.has=has;
 const cats=[['badge',['magnetic badge','badge','बैज']],['fridge',['fridge magnet']],['hoodie',['hoodie','हुडी']],['polo',['polo']],['tshirt',['tshirt','t-shirt','t shirt','टीशर्ट','tee']],['mug',['mug','मग','cup']],['trophy',['trophy','trophies','award','memento','momento','plaque','medal','ट्रॉफी']],['signage',['led','neon','signage','name plate','nameplate','board','3d letter','glow']],['printing',['booklet','pamphlet','brochure','visiting card','letterhead','bill book','menu card','catalogue']],['apron',['apron','cape sheet','cutting sheet']],['sticker',['sticker','logo plate']],['frame',['frame','फ्रेम']],['lamp',['lamp','लैंप']],['gift',['gift','गिफ्ट','birthday','anniversary','wedding','shaadi']],['cap',['cap','कैप']],['keychain',['keychain','key chain']],['cushion',['cushion','pillow']],['bottle',['bottle','flask','बोतल']]];
 u.category=null; for(const [c,ws] of cats){ if(has(...ws)){u.category=c;break;} }
 if(!u.category && sess.topic) u.category=sess.topic; // pichli baat se context
 const qm=t.match(/\b(\d{1,4})\s*(ps|pcs|piece|pieces|pc)?\b/); u.qty=qm?parseInt(qm[1]):null;
 if(u.category==='badge'&&[56,60,75].includes(u.qty)&&raw.trim().length<=4){u.size=u.qty+'mm';u.qty=null;}
 const colors={red:['red','laal','लाल'],black:['black','kala','काला'],white:['white','safed','सफेद'],blue:['blue','neela','नीला'],green:['green','hara','हरा'],yellow:['yellow','peela','पीला'],orange:['orange'],maroon:['maroon'],beige:['beige'],grey:['grey','gray'],brown:['brown']};
 u.color=null; for(const [c,ws] of Object.entries(colors)) if(has(...ws)) u.color=c;
 u.logo=has('logo','लोगो'); u.photo=has('photo','फोटो','tasveer');
 u.urgent=has('urgent','jaldi','kal chahiye','aaj chahiye','turant','जल्दी','कल चाहिए','kal tak','by tomorrow');
 u.ask=null;
 if(has('discount','mehenga','mahenga','sasta','kam karo','offer','महंगा','सस्ता','rate kam','price drop')) u.ask='discount';
 else if(has('payment','advance','upi','cod','cash on delivery','pay kaise','qr','पेमेंट')) u.ask='payment';
 else if(has('delivery','deliver','kitne din','kab milega','shipping','porter','courier','डिलीवरी')) u.ask='delivery';
 else if(has('order status','tracking','mera order','dispatch','parcel','order kahan')) u.ask='status';
 else if(has('price','kitna','kitne ka','rate','cost','दाम','कीमत','charge','kitne me')) u.ask='price';
 else if(has('address','location','kahan hai','shop','store','पता')) u.ask='address';
 else if(has('complaint','shikayat','refund','damage','खराब','toota','peeling','sticker nikal')) u.ask='complaint';
 else if(has('who is this','who are you','kaun ho','kaun hai','kiska number','कौन')) u.ask='who';
 u.greet=/^\s*(hi|hello|hey|hii+|namaste|नमस्ते|good morning|good evening)\b/.test(t)&&raw.length<35&&!u.category;
 u.thanks=/^\s*(thank|thanks|shukriya|dhanyavaad|धन्यवाद|bye)\b/.test(t)&&raw.length<40;
 u.bareNumber=/^\s*\d{1,4}\s*(ps|pcs|piece|pieces)?\s*$/i.test(raw);
 return u;
}

// ---------- STAGE 2: TRAINING WALA (real chats se seekha) ----------
function trainingReply(u, sess, products, name){
 const first=name?(' '+name.split(' ')[0]):'';
 const find=(re,n=3)=>products.filter(p=>re.test(p.title)).slice(0,n);
 const priceLine=(p,q)=>p.title+' — ₹'+p.price+' per piece'+(q?', '+q+' piece approx ₹'+(p.price*q):'');
 // sawaal pehle, category baad me — jo poocha wahi jawab
 if(u.ask==='who') return {text:`Namaste${first}! Main Priya, Print Well Co se 😊 Hum custom printing aur gifting karte hain — T-shirt, hoodie, mug, trophy, badge, LED board sab. Bataiye, aapko kya banana hai?`};
 if(u.greet) return {text:`Namaste${first}! 👋 Main Priya, Print Well Co se. Bataiye, kya banana hai — gift, T-shirt, ya business ke liye kuch?`};
 if(u.thanks) return {text:'Bahut dhanyavaad ji 😊 Aur kuch chahiye ho to bas message kar dijiyega.'};
 if(sess.human) return {text:'Ji, team check kar rahi hai 🙏 Agent yahin reply karega, bas thoda sa wait kijiye.'};
 if(u.ask==='complaint') return {text:'Maafi chahti hoon ji 🙏 Aapki baat maine team ko bhej di hai, agent yahin reply karke solution degi. Order number ya photo ho to bhej dijiye, usse jaldi hoga.'};
 if(u.ask==='payment') return {text:'Payment aise hota hai ji 😊 Pehle advance, baaki dispatch ke time. UPI/QR main yahin bhej dungi, payment karke screenshot bhej dijiyega. Company se payment hai to bank details aur GST bill bhi mil jayega.'+(sess.topic?'':' Pehle order final kar lete hain — kya banana hai?')};
 if(u.ask==='delivery') return {text:'Design approve hone ke baad print hota hai ji, ready hone par photo/video bhejti hoon 😊 Delhi ke aas-paas Porter (charges aapke, pehle clear kar dungi), bahar courier tracking ke saath. Sunday shop band rehti hai. Aapka sheher kaunsa hai?'};
 if(u.ask==='status') return {text:'Main check karke batati hoon ji 👍 Order number ya order wala mobile number bhej dijiye, team yahin update degi.'};
 if(u.ask==='address') return {text:'Hum Delhi aur Mumbai me hain ji, delivery poore India me hoti hai 😊 Order yahin WhatsApp par ho jayega — bataiye kya banana hai?'};
 if(u.ask==='discount'){
   if(sess.lastProduct){const lp=sess.lastProduct,q=sess.qty||u.qty||1;
     return {text:'Samajh sakti hoon ji 😊 Pehle price clear kar deti hoon — '+priceLine(lp,q)+' padega. Quality aur custom print ke hisaab se rate sahi rakha hai. Aapke liye team se baat karke dekhti hoon, kuch better hua to yahin bata dungi.'};}
   return {text:'Samajh sakti hoon ji 😊 Quality ke hisaab se price pehle se sahi rakha hai. Pieces zyada hain to team better rate check kar sakti hai — kitne piece aur kya banana hai, bataiye main check karke batati hoon.'};
 }
 // bare number = pichli cheez ki quantity (ya badge size)
 if(u.bareNumber){
   if(sess.topic==='badge'&&u.size) return {text:'Theek hai ji, '+u.size+' size note kar liya 👍 Ab logo bhej dijiye, artwork banwakar check karne bhej dungi. Naam/designation ki list Excel me bhej dijiyega taaki spelling galti na ho.'};
   if(sess.lastProduct&&u.qty){sess.qty=u.qty;return {text:'Ok ji, '+u.qty+' piece ke hisaab se — '+priceLine(sess.lastProduct,u.qty)+' padega 👍 Final rate team se confirm karke bata dungi. Kab tak chahiye aapko?'};}
   if(sess.topic&&u.qty){sess.qty=u.qty;return {text:'Ok ji, '+u.qty+' piece note kar liye 👍 Ab '+(u.color?'':'color aur ')+'logo/design bhej dijiye, main artwork check karne bhej dungi aur rate clear bata dungi.'};}
   return {text:'Samajh gayi ji, '+u.qty+' piece chahiye 👍 Bas ye bata dijiye kaunsi cheez ke — T-shirt, mug, badge, trophy?'};
 }
 const q=u.qty||sess.qty;
 // Bada order = human agent trigger (training rule: 30+ apparel me print time lagta hai)
 if(q>=30 && ['tshirt','polo','hoodie'].includes(u.category)){
   sess.human=true; sess.topic=u.category; sess.qty=q;
   return {text:'Ok ji, '+q+' piece print karne me time lagta hai 🙏 Plz thoda wait kijiye, main team se check karke batati hoon ki kab tak ready ho jayega. Hamari team ka agent bhi yahin aapse baat karega.'};
 }
 switch(u.category){
  case 'badge': sess.topic='badge'; if(q)sess.qty=q;
    return {text:'Ok ji 👍 '+(q?q+' ':'')+'magnetic badge ban jayega. Size 56mm standard hai, 60mm thoda bada — kaunsa chahiye? Logo bhej dijiye, artwork banwakar check karne bhej dungi. Naam/designation wale hain to list Excel me bhej dijiyega, spelling galti nahi hogi.'};
  case 'hoodie': sess.topic='hoodie'; if(q)sess.qty=q;
    return {text:'Haan ji, hoodie ban jayegi 😊 Zipper wali chahiye ya bina zipper? '+(q?'':'Kitne piece aur ')+'kis color me? Main size chart, color options aur material ki photo/video bhej dungi. Logo bhej dijiye, artwork demo check karne ke baad hi print hoga.'};
  case 'polo': case 'tshirt': {
    sess.topic=u.category; if(q)sess.qty=q;
    const isPolo=u.category==='polo'||u.has('event','staff','team','company','restaurant');
    if(u.color){ const m=products.find(p=>p.title.toLowerCase().includes(u.color)&&/t-shirt/i.test(p.title));
      if(m){sess.lastProduct=m; return {text:'Perfect ji 👍 '+(q?q+' piece ':'')+u.color+' T-shirt'+(u.logo?' logo ke saath':'')+' — '+priceLine(m,q)+(q?' padega':'')+'. Logo bhej dijiye aur sizes bata dijiye (M, L, XL, XXL kitne-kitne), main preview banwa deti hoon.'+(u.urgent?' Urgent hai to main team se kal ki date confirm karke payment se pehle bata dungi, jhootha promise nahi karungi.':'')};}}
    if(isPolo) return {text:'Haan ji, polo T-shirt ban jayegi 😊 190 GSM cotton-spun breathable fabric, sizes M se XXL (XXXL nahi aata, pehle clear kar deti hoon), minimum 10 piece. '+(q?q+' piece note kar liye. ':'Kitne piece chahiye? ')+'Color bata dijiye aur logo bhej dijiye — artwork check karne bhej dungi, front-back print size confirm karke rate clear bata dungi.'+(u.urgent?' Kal tak chahiye to team se date confirm karke pehle bata dungi.':'')};
    return {text:'Haan ji, T-shirt ban jayegi 😊 '+(q?q+' piece note kar liye. ':'')+'Kis color me chahiye aur logo/photo print hoga? Logo bhej dijiye, main preview banwakar rate clear bata dungi.'+(u.urgent?' Urgent hai to date team se confirm karke payment se pehle bata dungi.':'')};
  }
  case 'mug': sess.topic='mug'; if(q)sess.qty=q; {const m=find(/mug/i); if(m[0])sess.lastProduct=m[0];
    return {text:'Haan ji, custom mug ban jayega 😊 '+(m.length?m.map(p=>priceLine(p,q)).join('\n'):'')+'\nPhoto/logo bhej dijiye, print se pehle preview check karne bhej dungi.'+(q?'':' Kitne mug chahiye?')};}
  case 'trophy': sess.topic='trophy'; if(q)sess.qty=q; {const m=find(/trophy|award|memento|plaque/i); if(m[0])sess.lastProduct=m[0];
    return {text:'Haan ji, trophies mil jayengi 😊 '+(m.length?m.map(p=>priceLine(p,q)).join('\n'):'')+'\nKis occasion ke liye hain — school, office ya sports? Naam/logo bhej dijiye, artwork check karne bhej dungi.'+(q?'':' Kitne piece chahiye?')};}
  case 'signage': sess.topic='signage';
    return {text:'Haan ji, LED/signage ban jayega 😊 Jahan lagana hai uska size bata dijiye (width-height inch/feet me), logo/name bhej dijiye. Light white chahiye ya warm white? Design check karne bhej dungi, spelling print se pehle aapse confirm karungi.'};
  case 'printing': sess.topic='printing';
    return {text:'Haan ji, printing ho jayegi 😊 Kitne page aur kitni copy chahiye? Paper quality (GSM) socha hai to bata dijiye, nahi to main options dungi. Design/PDF bhej dijiye, extra charge pehle clear karke hi shuru karungi.'};
  case 'apron': sess.topic='apron';
    return {text:'Haan ji, apron/cape sheet par front printing ho jayegi 😊 Kitne piece chahiye? Logo bhej dijiye, design check karne bhej dungi.'};
  case 'sticker': sess.topic='sticker';
    return {text:'Haan ji, logo sticker/plate ban jayegi 😊 Size inch me bata dijiye aur logo bhej dijiye. Chhota size ho to ek design ke minimum 100 piece bante hain, pehle clear kar deti hoon.'};
  case 'fridge': sess.topic='fridge'; {const m=find(/fridge magnet/i); if(m[0])sess.lastProduct=m[0];
    return {text:'Haan ji, fridge magnet ban jayega 😊 '+(m.length?m.map(p=>priceLine(p,q)).join('\n'):'')+'\nPhoto bhej dijiye, preview check karne bhej dungi.'};}
  case 'frame': case 'lamp': case 'gift': case 'cap': case 'keychain': case 'cushion': case 'bottle': {
    sess.topic=u.category; if(q)sess.qty=q;
    const re={frame:/frame/i,lamp:/lamp/i,cap:/cap/i,keychain:/keychain|key chain/i,cushion:/cushion|pillow/i,bottle:/bottle|flask/i,gift:/gift|frame|lamp/i}[u.category];
    const m=find(re); if(m[0])sess.lastProduct=m[0];
    return {text:'Bahut badhiya ji 😊 '+(m.length?m.map(p=>priceLine(p,q)+' — '+p.url).join('\n'):'')+'\nPhoto bhej dijiye, preview banwakar check karne bhej dungi. Kaunsa pasand aaya?'};
  }
 }
 if(u.ask==='price') return {text:'Rate cheez aur quantity par depend karta hai ji 😊 Bataiye kya banana hai aur kitne piece, main per piece aur total dono clear bata dungi.'};
 return {text:'Samajh gayi ji 👍 Thoda aur bata dijiye — exactly kya banana hai, kitne piece, aur kab tak chahiye? Main sahi options aur rate bata dungi.'};
}

// ---------- STAGE 3: CHHOTA + HUMAN + VERIFY ----------
function humanizeVerify(draft, u, sess){
 let s=draft.text.replace(/\s+\n/g,'\n').trim();
 // verify: discount ka vaada kabhi nahi, delivery date ka vaada kabhi nahi
 s=s.replace(/discount (de dungi|milega|pakka)/gi,'team se check karke bata dungi');
 // repeated line hatao
 const lines=[...new Set(s.split('\n'))]; s=lines.join('\n');
 // bahut lamba ho to pehle 5 line
 const ls=s.split('\n'); if(ls.length>6) s=ls.slice(0,6).join('\n');
 // pichle jawab jaisa hi hai to chhota follow-up
 if(sess.lastReply===s) s='Ji, wahi wala confirm kar dun? Aap bas color/quantity bata dijiye, main aage badhati hoon 😊';
 sess.lastReply=s; return s;
}

// ---------- STAGE 4: FINAL ----------
function replyFor(raw, products, name, from){
 const sess=sessions[from]||(sessions[from]={history:[],topic:null,lastProduct:null,qty:null,lastReply:null});
 sess.history.push(raw); if(sess.history.length>20)sess.history.shift();
 const u=understand(raw,sess);                 // 1 samjho
 const draft=trainingReply(u,sess,products,name); // 2 training se jawab
 return humanizeVerify(draft,u,sess);            // 3 chhota/human/verify -> 4 final
}
async function sendWhatsApp(to,body){const token=process.env.WHATSAPP_TOKEN,phoneId=process.env.PHONE_NUMBER_ID;if(!token||!phoneId)return null;
 try{const r=await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',to,type:'text',text:{body}})});
  const d=await r.json().catch(()=>null);return (d&&d.messages&&d.messages[0]&&d.messages[0].id)||null;}catch{return null;}}
// ---------- CRM INGESTION (best-effort, never throws) ----------
const last10=(v)=>String(v||'').replace(/\D/g,'').slice(-10);
function withTimeout(promise,ms){return Promise.race([promise,new Promise(r=>setTimeout(()=>r(null),ms))]);}
async function assignedAgent(digits){
 // Existing chat first (agents cannot write chats, so this cannot be gamed).
 // Lead fallback ONLY for Meta/admin-created leads: an agent-created lead
 // (created_by='agent', source forced 'Manual' in api/db.js) must never make
 // its creator the credited agent for that phone — otherwise an agent could
 // plant a lead with another customer's number and steal echo credit plus
 // agent-scoped chat/message visibility. Agent lead identity (phone/source/
 // source_lead_id) is also immutable in api/db.js, and created_by is
 // server-set only, so eligibility cannot be forged. Legacy Meta leads
 // (source='Meta' + source_lead_id, pre-created_by) still qualify; legacy
 // manual leads with no creator marker fail closed (no credit).
 try{const r=await withTimeout(sb('crm_chats?select=agent,phone&phone=ilike.*'+digits+'*&order=id.desc&limit=5'),3000);
  const chat=Array.isArray(r&&r.body)?r.body.find(x=>last10(x.phone)===digits&&x.agent):null;
  if(chat)return chat.agent;}catch{}
 try{const r=await withTimeout(sb('crm_leads?select=agent,phone,source,source_lead_id,created_by&phone=ilike.*'+digits+'*&order=id.desc&limit=20'),3000);
  const eligible=(x)=>x.created_by==='meta'||x.created_by==='admin'||
   (x.source==='Meta'&&!!String(x.source_lead_id||'').trim());
  const row=Array.isArray(r&&r.body)?r.body.find(x=>last10(x.phone)===digits&&x.agent&&eligible(x)):null;
  if(row)return row.agent;}catch{}
 return '';
}
async function upsertChat(digits,name,agent,lastMessage,nowIso){
 try{
  const r=await withTimeout(sb('crm_chats?select=id,phone,agent&phone=ilike.*'+digits+'*&limit=5'),3000);
  const chat=Array.isArray(r&&r.body)?r.body.find(x=>last10(x.phone)===digits):null;
  if(chat){
   const patch={last_message:lastMessage,updated_at:nowIso};
   if(!chat.agent&&agent)patch.agent=agent;
   if(name)patch.name=name;
   const u=await withTimeout(sb('crm_chats?id=eq.'+chat.id,{method:'PATCH',body:JSON.stringify(patch)}),3000);
   if(u&&u.ok)return chat.id;
   return chat.id;
  }
  const row={name:name||('+91'+digits),phone:'+91'+digits,agent:agent||'',status:'Open',last_message:lastMessage,updated_at:nowIso};
  let ins=await withTimeout(sb('crm_chats',{method:'POST',body:JSON.stringify(row)}),3000);
  if(!ins||!ins.ok){ // pre-004 / missing optional columns: core fields only
   ins=await withTimeout(sb('crm_chats',{method:'POST',body:JSON.stringify({name:row.name,phone:row.phone,agent:row.agent,status:row.status})}),3000);}
  return ins&&Array.isArray(ins.body)&&ins.body[0]?ins.body[0].id:null;
 }catch{return null;}
}
async function recordMessage({digits,name,sender,agent,body,waId,tsSec}){
 if(!dbConfig()||digits.length<10)return;
 try{
  const createdAt=tsSec?new Date(Number(tsSec)*1000).toISOString():new Date().toISOString();
  const chatId=await upsertChat(digits,name,agent,body,createdAt);
  const core={phone:'+91'+digits,sender,body,agent:agent||''};
  const ext={...core,text:body,direction:sender==='customer'?'inbound':'outbound',
   created_at:createdAt,...(chatId?{chat_id:chatId}:{}),...(waId?{wa_message_id:String(waId)}:{})};
  // Extended insert dedupes on wa_message_id (unique index, sql/004).
  const path=waId?'crm_messages?on_conflict=wa_message_id':'crm_messages';
  const headers=waId?{Prefer:'return=representation,resolution=ignore-duplicates'}:undefined;
  let ins=await withTimeout(sb(path,{method:'POST',headers,body:JSON.stringify(ext)}),3000);
  if(!ins||!ins.ok){ // schema not migrated yet: core columns only, still recorded
   ins=await withTimeout(sb('crm_messages',{method:'POST',body:JSON.stringify(core)}),3000);}
 }catch{/* CRM recording must never break Priya */}
}
function msgText(m){return (m.text&&m.text.body)||(m.type==='image'?'[image]':m.type==='document'?'[document]':m.type==='audio'?'[audio]':m.type==='video'?'[video]':'['+(m.type||'message')+']');}
export const config={api:{bodyParser:false}};
function readRaw(req){return new Promise((resolve,reject)=>{const c=[];req.on('data',x=>c.push(x));req.on('end',()=>resolve(Buffer.concat(c)));req.on('error',reject);});}
export default async function handler(req,res){
 if(req.method==='GET'){const mode=req.query['hub.mode'],token=req.query['hub.verify_token'],challenge=req.query['hub.challenge'];
  if(mode==='subscribe'&&token===process.env.VERIFY_TOKEN)return res.status(200).send(challenge);return res.status(403).send('Forbidden');}
 if(req.method==='POST'){try{
  const raw=await readRaw(req);
  // Signature enforced when WHATSAPP_APP_SECRET is set in Vercel (set it, then
  // forged webhook posts are rejected). Unset = legacy behaviour, no breakage.
  const secret=process.env.WHATSAPP_APP_SECRET;
  // Preview deployments share the real DB via service-role: never accept
  // unsigned webhook posts there (forged echoes would pollute real data).
  if(!secret&&process.env.VERCEL_ENV==='preview')return res.status(503).json({error:'webhook disabled in preview'});
  if(secret){const expected='sha256='+crypto.createHmac('sha256',secret).update(raw).digest('hex');
   const given=String(req.headers['x-hub-signature-256']||'');
   const a=Buffer.from(given),b=Buffer.from(expected);
   if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.status(401).json({error:'bad signature'});}
  let parsed={};try{parsed=JSON.parse(raw.toString('utf8'));}catch{}
  const changes=(parsed?.entry||[]).flatMap(e=>e.changes||[]);
  let replied=false; // Priya behaviour unchanged: one reply per webhook post
  for(const change of changes){
   const value=change?.value||{};
   // Agent replies typed in the shared inbox (coexistence echoes).
   for(const echo of value.message_echoes||[]){
    const digits=last10(echo.to);const agent=await assignedAgent(digits);
    await recordMessage({digits,name:'',sender:'agent',agent,body:msgText(echo),waId:echo.id,tsSec:echo.timestamp});
   }
   const name=value?.contacts?.[0]?.profile?.name||'';
   for(const msg of value.messages||[]){
    const digits=last10(msg.from);const agent=await assignedAgent(digits);
    await recordMessage({digits,name,sender:'customer',agent,body:msgText(msg),waId:msg.id,tsSec:msg.timestamp});
    if(!replied){replied=true;
     const text=msg.text?.body||(msg.type==='image'?'photo bhej di hai':'');
     const products=await getCatalog();
     const reply=replyFor(text,products,name,msg.from);
     const waId=await sendWhatsApp(msg.from,reply);
     await recordMessage({digits,name,sender:'priya',agent:'',body:reply,waId,tsSec:null});
    }
   }
  }}catch(e){}
  return res.status(200).json({received:true});}
 return res.status(405).send('Method not allowed');
}
