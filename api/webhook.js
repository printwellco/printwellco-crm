// Print Well Co — Kiara pipeline v13 + CRM message ingestion (best-effort).
// Every WhatsApp event is also recorded in crm_chats/crm_messages so the CRM
// chat view and the Mark Done gate have a real writer:
//   inbound customer message  -> sender='customer', agent=assigned agent
//   Kiara bot reply (API send)-> sender='kiara',    agent='' (never unlocks Mark Done)
//   agent reply echo          -> sender='agent',    agent=assigned agent
//     (WhatsApp coexistence 'smb_message_echoes': replies typed in the shared
//      WhatsApp Business inbox; the echo carries no agent identity, so the
//      customer's assigned agent is credited — see REPORT blockers.)
// Recording NEVER breaks Kiara: every DB step is isolated, time-boxed, and a
// failure only skips the CRM row. Dedupe: wa_message_id UNIQUE (sql/004) with
// ignore-duplicates; before 004 runs, inserts fall back to core columns.
// Human handoff (bulk 30+/discount/urgent/design/complaint/unknown): Kiara
// sends ONE acknowledgement, then stays silent. The state is persisted in
// the existing crm_chats.status column as 'Needs Human' (no schema change),
// so it survives cold starts / other instances and the CRM inbox shows it
// next to the assigned agent. An agent reply echo keeps the handoff (the
// human is handling it); Kiara resumes only when an admin sets the chat
// status back to 'Open' in the CRM. If the DB is unreachable the in-memory
// session still stops Kiara on this instance, and persistence is retried on
// the customer's next message.
import crypto from 'node:crypto';
import { sb, dbConfig, whatsappEnv, kiaraEnabled, handoffResumeMs } from './_lib.js';
export { kiaraEnabled, handoffResumeMs };
export const HANDOFF_STATUS = 'Needs Human';
// Kiara ON-by-default + handoff auto-resume window: see _lib.js
// (kiaraEnabled / handoffResumeMs). Handoff clock = last outbound reply.
export function handoffExpired(updatedAt,nowMs=Date.now()){
 const t=Date.parse(updatedAt||'');
 return Number.isFinite(t)&&(nowMs-t)>=handoffResumeMs();
}
import { pickAgent, fetchGraphLead, importMetaLead } from './_lead.js';
import { handleMyOperatorWebhook } from './_myoperator.js';
import { sendMyOperatorWhatsApp, myOperatorWhatsAppConfig }
  from './_myoperator-whatsapp.js';
// Stage 1 Samajhne wala | Stage 2 Training wala | Stage 3 Chhota/Human/Verify | Stage 4 Final reply
const CATALOG_URL='https://www.printwellco.in/products.json?limit=250';
const sessions={}; let catalogCache={at:0,products:[]};
async function getCatalog(){ if(Date.now()-catalogCache.at<600000&&catalogCache.products.length) return catalogCache.products;
 try{ const r=await fetch(CATALOG_URL,{signal:AbortSignal.timeout(5000)}); const d=await r.json();
  const products=(d.products||[]).map(p=>({title:p.title,price:p.variants&&p.variants[0]?Number(p.variants[0].price):null,url:'https://www.printwellco.in/products/'+p.handle})).filter(p=>p.price);
  catalogCache={at:Date.now(),products}; return products; }catch{ return catalogCache.products; } }

// ---------- STAGE 1: SAMAJHNE WALA ----------
export function understand(raw, sess){
 raw=String(raw||'').replace(/[०-९]/g,d=>'०१२३४५६७८९'.indexOf(d)); // Devanagari digits -> ASCII
 const t=' '+raw.toLowerCase()+' ';
 const u={raw,t,lang:/[\u0900-\u097F]/.test(raw)?'hi':(/\b(bhai|chahiye|kya|hai|mujhe|kaise|kitna|batao|wala|liye|karna|ho|ji)\b/.test(t)?'hinglish':'en')};
 const has=(...ws)=>ws.some(w=>t.includes(w)); u.has=has;
 const cats=[['badge',['magnetic badge','badge','बैज']],['fridge',['fridge magnet']],['hoodie',['hoodie','हुडी']],['polo',['polo']],['tshirt',['tshirt','t-shirt','t shirt','टीशर्ट','tee']],['mug',['mug','मग','cup']],['trophy',['trophy','trophies','award','memento','momento','plaque','medal','ट्रॉफी']],['signage',['led','neon','signage','name plate','nameplate','board','3d letter','glow']],['printing',['booklet','pamphlet','brochure','visiting card','letterhead','bill book','menu card','catalogue']],['apron',['apron','cape sheet','cutting sheet']],['sticker',['sticker','logo plate']],['frame',['frame','फ्रेम']],['lamp',['lamp','लैंप']],['gift',['gift','गिफ्ट','birthday','anniversary','wedding','shaadi']],['cap',['cap','कैप']],['keychain',['keychain','key chain']],['cushion',['cushion','pillow']],['bottle',['bottle','flask','बोतल']]];
 u.category=null; for(const [c,ws] of cats){ if(has(...ws)){u.category=c;break;} }
 if(!u.category && sess.topic) u.category=sess.topic; // pichli baat se context
 // Quantity: ignore money amounts (₹500 / 500 rupees) and badge sizes in mm,
 // otherwise a price the customer mentions reads as a bulk quantity.
 const qtyText=t.replace(/(₹|rs\.?|inr)\s*\d[\d,]*/g,' ').replace(/\b\d[\d,]*\s*(rupees?|rupaye|रुपये)\b/g,' ')
  .replace(/\b(56|60|75)\s*mm\b/g,' ');
 const qm=qtyText.match(/\b(\d{1,4})\s*(ps|pcs|piece|pieces|pc)?\b/); u.qty=qm?parseInt(qm[1]):null;
 if(u.qty>=1900&&u.qty<=2100&&!/\b(ps|pcs|piece|pieces|pc)\b/.test(qtyText))u.qty=null; // a year, not a quantity
 if(u.category==='badge'&&[56,60,75].includes(u.qty)&&raw.trim().length<=4){u.size=u.qty+'mm';u.qty=null;}
 const colors={red:['red','laal','लाल'],black:['black','kala','काला'],white:['white','safed','सफेद'],blue:['blue','neela','नीला'],green:['green','hara','हरा'],yellow:['yellow','peela','पीला'],orange:['orange'],maroon:['maroon'],beige:['beige'],grey:['grey','gray'],brown:['brown']};
 u.color=null; for(const [c,ws] of Object.entries(colors)) if(has(...ws)) u.color=c;
 u.logo=has('logo','लोगो'); u.photo=has('photo','फोटो','tasveer');
 u.urgent=has('urgent','jaldi','kal chahiye','aaj chahiye','turant','जल्दी','कल चाहिए','kal tak','by tomorrow');
 u.ask=null;
 // Complaint first: a refund/damage message that also mentions price or
 // payment is a complaint for a human, not a price/payment question.
 if(has('complaint','shikayat','refund','damage','खराब','toota','peeling','sticker nikal','शिकायत')) u.ask='complaint';
 else if(has('discount','mehenga','mahenga','sasta','kam karo','offer','महंगा','सस्ता','rate kam','price drop')) u.ask='discount';
 else if(has('payment','advance','upi','cod','cash on delivery','pay kaise','qr','पेमेंट')) u.ask='payment';
 else if(has('delivery','deliver','kitne din','kab milega','shipping','porter','courier','डिलीवरी')) u.ask='delivery';
 else if(has('order status','tracking','mera order','dispatch','parcel','order kahan')) u.ask='status';
 else if(has('price','kitna','kitne ka','rate','cost','दाम','कीमत','charge','kitne me')) u.ask='price';
 else if(has('address','location','kahan hai','shop','store','पता')) u.ask='address';
 else if(has('who is this','who are you','kaun ho','kaun hai','kiska number','कौन')) u.ask='who';
 // Design help a human must judge (not merely "logo ke saath print" / sending
 // a logo, which is the normal order flow Kiara can collect).
 u.designAsk=has('design bana','design banwa','logo bana','logo banwa','logo design','design chahiye',
  'artwork change','design change','design me change','custom design','डिजाइन बना','लोगो बना');
 u.greet=/^\s*(hi|hello|hey|hii+|namaste|नमस्ते|good morning|good evening)\b/.test(t)&&raw.length<35&&!u.category;
 // Thanks ONLY as a closing: a thanks that also asks something (category or
 // a question) must get that question answered, not a goodbye.
 u.thanks=/^\s*(thank|thanks|shukriya|dhanyavaad|धन्यवाद|bye)\b/.test(t)&&raw.length<40&&!u.category&&!u.ask&&!u.designAsk;
 u.ack=/^(ok|okay|haan|ha|yes|theek hai|thik hai|sure|ji|hmm+|acha|accha|achha|ठीक है|हाँ|अच्छा)(\s+ji)?[.! ]*$/.test(t.trim())&&raw.length<25;
 // Emoji/punctuation-only (👍 🙏 ?) is an acknowledgement, never an
 // 'unknown' handoff that silences Kiara for the whole chat.
 if(!u.ack&&raw.trim()&&!/[\p{L}\p{N}]/u.test(raw))u.ack=true;
 u.bareNumber=/^\s*\d{1,4}\s*(ps|pcs|piece|pieces)?\s*$/i.test(raw);
 return u;
}

// Human-handoff triggers (Kiara standard): bulk 30+, discount, urgent,
// design, complaint, unknown. Returns the reason or null. Pure: unit-tested
// offline in tests/kiara.test.mjs.
export function detectHandoff(u, sess){
 const q=u.qty||(sess&&sess.qty)||null;
 if(u.ask==='complaint')return 'complaint';
 if(u.ask==='discount')return 'discount';
 if(q>=30)return 'bulk';
 if(u.designAsk)return 'design';
 if(u.urgent)return 'urgent';
 if(!u.category&&!u.ask&&!u.greet&&!u.thanks&&!u.ack&&!u.bareNumber)return 'unknown';
 return null;
}
// Reply in the customer's language for the core/handoff lines: English,
// Hindi (Devanagari), else Hinglish (the house style for Roman Hindi).
function L(u,en,hi,hinglish){return u.lang==='en'?en:u.lang==='hi'?hi:hinglish;}

// ---------- STAGE 2: TRAINING WALA (real chats se seekha) ----------
function trainingReply(u, sess, products, name){
 const first=name?(' '+name.split(' ')[0]):'';
 const find=(re,n=3)=>products.filter(p=>re.test(p.title)).slice(0,n);
 const priceLine=(p,q)=>p.title+' — ₹'+p.price+' per piece'+(q?', '+q+' piece approx ₹'+(p.price*q):'');
 // Human already handling this chat (persisted 'Needs Human' or in-memory):
 // Kiara stays silent — no repeated "team check kar rahi hai" on every msg.
 // Opt-out first, even during a handoff: STOP/unsubscribe gets one
 // confirmation, then the chat is parked for a human (status Needs Human)
 // so no auto-reply or follow-up template goes to this customer again
 // until an admin deliberately resumes. WhatsApp policy requirement.
 if(/^\s*(stop|unsubscribe|band karo|message mat karo|msg mat karo)\b/i.test(u.raw))
  return {handoff:'optout',text:L(u,
   'Done 👍 You will not receive further messages from us. If you ever need custom printing, just message here again.',
   'ठीक है 👍 अब आपको हमारी तरफ से message नहीं आएगा। कभी कस्टम प्रिंटिंग चाहिए हो तो यहीं message कर दीजिएगा।',
   'Theek hai ji 👍 Ab aapko hamari taraf se message nahi aayega. Kabhi custom printing chahiye ho to yahin message kar dijiyega.')};
 if(sess.human) return {text:'',silent:true,handoff:sess.humanReason||'human'};
 // Media without a caption (voice note/photo/document/video/location):
 // acknowledge + ask for detail in text. Never an 'unknown' handoff —
 // customers send voice notes all day and Kiara must not go silent.
 if(/^(voice note|photo|document|video|location|sticker|contact|order|message) (bheja hai|bhej di hai|bheji hai)$/.test(u.raw.trim()))
  return {text:L(u,
   'Got it 👍 Please also type what you need and how many pieces, so I can share the correct price. Our team will check the file/photo you sent.',
   'मिल गया 👍 कृपया type करके भी बता दीजिए क्या चाहिए और कितने piece, ताकि सही price बता सकूँ। आपने जो भेजा है वो टीम check करेगी।',
   'Mil gaya ji 👍 Type karke bhi bata dijiye kya chahiye aur kitne piece, taaki sahi price bata sakoon. Aapne jo bheja hai wo team check karegi.')} ;
 // sawaal pehle, category baad me — jo poocha wahi jawab
 if(u.ask==='who') return {text:L(u,
  `Hello${first}! I am Kiara from Print Well Co 😊 We do custom printing and gifting — T-shirts, hoodies, mugs, trophies, badges, LED boards and more. Tell me, what would you like to make?`,
  `नमस्ते${first}! मैं कियारा, Print Well Co से 😊 हम कस्टम प्रिंटिंग और गिफ्टिंग करते हैं — टी-शर्ट, हुडी, मग, ट्रॉफी, बैज, LED बोर्ड सब। बताइए, आपको क्या बनाना है?`,
  `Namaste${first}! Main Kiara, Print Well Co se 😊 Hum custom printing aur gifting karte hain — T-shirt, hoodie, mug, trophy, badge, LED board sab. Bataiye, aapko kya banana hai?`)};
 if(u.greet) return {text:L(u,
  `Hello${first}! 👋 I am Kiara from Print Well Co. Tell me, what would you like to make — a gift, a T-shirt, or something for your business?`,
  `नमस्ते${first}! 👋 मैं कियारा, Print Well Co से। बताइए, क्या बनाना है — गिफ्ट, टी-शर्ट, या बिज़नेस के लिए कुछ?`,
  `Namaste${first}! 👋 Main Kiara, Print Well Co se. Bataiye, kya banana hai — gift, T-shirt, ya business ke liye kuch?`)};
 if(u.thanks) return {text:L(u,
  'Thank you so much 😊 If you need anything else, just message here.',
  'बहुत धन्यवाद 😊 और कुछ चाहिए हो तो बस यहीं message कर दीजिएगा।',
  'Bahut dhanyavaad ji 😊 Aur kuch chahiye ho to bas message kar dijiyega.')};
 if(u.ack) return {text:L(u,
  sess.topic?'Perfect 👍 Please share the logo/photo and quantity, I will get the preview ready for your approval.':'Perfect 👍 Tell me what you would like to make — T-shirt, mug, badge, trophy?',
  sess.topic?'ठीक है 👍 लोगो/फोटो और quantity भेज दीजिए, मैं preview बनवाकर check करने भेज दूँगी।':'ठीक है 👍 बताइए क्या बनाना है — टी-शर्ट, मग, बैज, ट्रॉफी?',
  sess.topic?'Theek hai ji 👍 Logo/photo aur quantity bhej dijiye, main preview banwakar check karne bhej dungi.':'Theek hai ji 👍 Bataiye kya banana hai — T-shirt, mug, badge, trophy?')};
 // --- Handoff triggers: one acknowledgement, then silence (see header) ---
 if(u.ask==='complaint') return {handoff:'complaint',text:L(u,
  'I am sorry about this 🙏 I have passed this to our team — an agent will reply here with a solution. If you have the order number or a photo, please share it, that will help us resolve it faster.',
  'माफ़ी चाहती हूँ 🙏 आपकी बात मैंने टीम को भेज दी है, एजेंट यहीं reply करके solution देगा। Order number या फोटो हो तो भेज दीजिए, उससे जल्दी होगा।',
  'Maafi chahti hoon ji 🙏 Aapki baat maine team ko bhej di hai, agent yahin reply karke solution degi. Order number ya photo ho to bhej dijiye, usse jaldi hoga.')};
 // Discount: price clarity first (per piece + total), never a discount
 // promise from Kiara — a human decides. Handoff either way.
 if(u.ask==='discount'){
   const lp=sess.lastProduct,q=sess.qty||u.qty||1;
   const price=lp?L(u,' Let me first make the price clear — ',' पहले price clear कर देती हूँ — ',' Pehle price clear kar deti hoon — ')+priceLine(lp,q)+'.':'';
   return {handoff:'discount',text:L(u,
    'I understand 😊'+price+' The rate is kept fair for the quality and custom print. I have asked our team to check the best possible rate for you — an agent will reply here. Please share the quantity and what you would like to make, if you have not already.',
    'समझ सकती हूँ 😊'+price+' Quality और custom print के हिसाब से rate सही रखा है। मैंने टीम से आपके लिए best possible rate check करने को कहा है — एजेंट यहीं reply करेगा। Quantity और क्या बनाना है, बता दीजिए।',
    'Samajh sakti hoon ji 😊'+price+' Quality aur custom print ke hisaab se rate sahi rakha hai. Maine team se aapke liye best possible rate check karne ko kaha hai — agent yahin reply karega. Kitne piece aur kya banana hai, bata dijiye.')};
 }
 // Bulk 30+: rate/date are a human call. Give per-piece + total first when
 // the product is already known, promise neither rate nor date.
 if(u.qty>=30){
   if(u.category)sess.topic=u.category; sess.qty=u.qty;
   const price=sess.lastProduct?' '+priceLine(sess.lastProduct,u.qty)+'.':'';
   return {handoff:'bulk',text:L(u,
    'Noted, '+u.qty+' pieces 🙏'+price+' For this quantity our team will confirm the final rate and ready date — an agent will reply here shortly. Please share your logo/design and city meanwhile.',
    'नोट कर लिया, '+u.qty+' piece 🙏'+price+' इतनी quantity पर final rate और ready date टीम confirm करेगी — एजेंट यहीं reply करेगा। तब तक लोगो/design और शहर भेज दीजिए।',
    'Ok ji, '+u.qty+' piece note kar liye 🙏'+price+' Itni quantity par final rate aur ready date team confirm karegi — agent yahin reply karega. Tab tak logo/design aur sheher bhej dijiye.')};
 }
 if(u.designAsk) return {handoff:'design',text:L(u,
  'Sure 😊 Design help is handled by our team — an agent will reply here. Please share your logo/photo and what you have in mind, so they can start from that.',
  'ज़रूर 😊 Design में हमारी टीम help करेगी — एजेंट यहीं reply करेगा। अपना लोगो/फोटो और जो सोचा है वो भेज दीजिए, उसी से शुरुआत होगी।',
  'Zaroor ji 😊 Design me hamari team help karegi — agent yahin reply karega. Apna logo/photo aur jo socha hai wo bhej dijiye, usi se shuruaat hogi.')};
 // Urgent delivery/status: never promise a date Kiara cannot verify.
 if(u.urgent&&(u.ask==='delivery'||u.ask==='status')) return {handoff:'urgent',text:L(u,
  'I understand it is urgent 🙏 I will not promise a date without checking — our team will confirm here whether it is possible. Please share your city and order details, if any.',
  'समझ सकती हूँ, urgent है 🙏 बिना check किए date का promise नहीं करूँगी — टीम यहीं confirm करेगी कि possible है या नहीं। अपना शहर और order detail भेज दीजिए।',
  'Samajh sakti hoon ji, urgent hai 🙏 Bina check kiye date ka promise nahi karungi — team yahin confirm karegi ki possible hai ya nahi. Apna sheher aur order detail bhej dijiye.')};
 if(u.ask==='payment') return {text:'Payment aise hota hai ji 😊 Pehle advance, baaki dispatch ke time. UPI/QR main yahin bhej dungi, payment karke screenshot bhej dijiyega. Company se payment hai to bank details aur GST bill bhi mil jayega.'+(sess.topic?'':' Pehle order final kar lete hain — kya banana hai?')};
 if(u.ask==='delivery') return {text:'Design approve hone ke baad print hota hai ji, ready hone par photo/video bhejti hoon 😊 Delhi ke aas-paas Porter (charges aapke, pehle clear kar dungi), bahar courier tracking ke saath. Sunday shop band rehti hai. Aapka sheher kaunsa hai?'};
 if(u.ask==='status') return {text:'Main check karke batati hoon ji 👍 Order number ya order wala mobile number bhej dijiye, team yahin update degi.'};
 if(u.ask==='address') return {text:'Hum Delhi aur Mumbai me hain ji, delivery poore India me hoti hai 😊 Order yahin WhatsApp par ho jayega — bataiye kya banana hai?'};
 // bare number = pichli cheez ki quantity (ya badge size)
 if(u.bareNumber){
   if(sess.topic==='badge'&&u.size) return {text:'Theek hai ji, '+u.size+' size note kar liya 👍 Ab logo bhej dijiye, artwork banwakar check karne bhej dungi. Naam/designation ki list Excel me bhej dijiyega taaki spelling galti na ho.'};
   if(sess.lastProduct&&u.qty){sess.qty=u.qty;return {text:'Ok ji, '+u.qty+' piece ke hisaab se — '+priceLine(sess.lastProduct,u.qty)+' padega 👍 Final rate team se confirm karke bata dungi. Kab tak chahiye aapko?'};}
   if(sess.topic&&u.qty){sess.qty=u.qty;return {text:'Ok ji, '+u.qty+' piece note kar liye 👍 Ab '+(u.color?'':'color aur ')+'logo/design bhej dijiye, main artwork check karne bhej dungi aur rate clear bata dungi.'};}
   return {text:'Samajh gayi ji, '+u.qty+' piece chahiye 👍 Bas ye bata dijiye kaunsi cheez ke — T-shirt, mug, badge, trophy?'};
 }
 const q=u.qty||sess.qty;
 switch(u.category){
  case 'badge': sess.topic='badge'; if(q)sess.qty=q; {const m=find(/magnetic.*badge|name badge|badge/i,1); if(m[0])sess.lastProduct=m[0];
    const price=m.length?' '+priceLine(m[0],q)+'.':'';
    return {text:L(u,
     'Yes 👍 '+(q?q+' ':'')+'magnetic name badges can be made.'+price+' 56mm is the standard size, 60mm is slightly bigger — which would you prefer? Please share your logo, I will get the artwork ready for your approval. For names/designations, please send the list in Excel so spellings stay correct.',
     'हाँ जी 👍 '+(q?q+' ':'')+'magnetic name badge बन जाएगा।'+price+' Size 56mm standard है, 60mm थोड़ा बड़ा — कौनसा चाहिए? लोगो भेज दीजिए, artwork बनवाकर check करने भेज दूँगी। नाम/designation की list Excel में भेज दीजिएगा, spelling गलती नहीं होगी।',
     'Ok ji 👍 '+(q?q+' ':'')+'magnetic name badge ban jayega.'+price+' Size 56mm standard hai, 60mm thoda bada — kaunsa chahiye? Logo bhej dijiye, artwork banwakar check karne bhej dungi. Naam/designation wale hain to list Excel me bhej dijiyega, spelling galti nahi hogi.')};}
  case 'hoodie': sess.topic='hoodie'; if(q)sess.qty=q; {const m=find(/hoodie/i,1); if(m[0])sess.lastProduct=m[0];
    const price=m.length?' '+priceLine(m[0],q)+'.':'';
    return {text:'Haan ji, hoodie ban jayegi 😊'+price+' Zipper wali chahiye ya bina zipper? '+(q?'':'Kitne piece aur ')+'kis color me? Main size chart, color options aur material ki photo/video bhej dungi. Logo bhej dijiye, artwork demo check karne ke baad hi print hoga.'};}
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
 if(u.ask==='price') return {text:L(u,
  'The rate depends on the item and quantity 😊 Tell me what you would like to make and how many pieces, I will clearly share both the per-piece price and the total.',
  'Rate चीज़ और quantity पर depend करता है 😊 बताइए क्या बनाना है और कितने piece, मैं per piece और total दोनों clear बता दूँगी।',
  'Rate cheez aur quantity par depend karta hai ji 😊 Bataiye kya banana hai aur kitne piece, main per piece aur total dono clear bata dungi.')};
 // Short follow-up inside a known topic is context, not 'unknown':
 // keep the conversation moving instead of handing off + going silent.
 if(sess.topic) return {text:L(u,
  'Noted 👍 Please share the quantity and colour, and your logo/photo if you have it — I will take it forward from there 😊',
  'नोट कर लिया 👍 आप quantity और color बता दीजिए, लोगो/फोटो हो तो वो भी भेज दीजिए — मैं आगे बढ़ाती हूँ 😊',
  'Ji, note kar liya 👍 Aap quantity aur color bata dijiye, logo/photo ho to wo bhi bhej dijiye — main aage badhati hoon 😊')};
 // Unknown: Kiara does not guess. One acknowledgement, human takes over.
 return {handoff:'unknown',text:L(u,
  'I have noted this 👍 I have passed it to our team so you get the correct answer — an agent will reply here. Please share a little more detail meanwhile: what exactly you need, how many pieces, and by when.',
  'नोट कर लिया 👍 सही जवाब मिले इसलिए मैंने ये टीम को भेज दिया है — एजेंट यहीं reply करेगा। तब तक थोड़ा detail भेज दीजिए: exactly क्या चाहिए, कितने piece, और कब तक।',
  'Note kar liya ji 👍 Sahi jawab mile isliye maine ye team ko bhej diya hai — agent yahin reply karega. Tab tak thoda detail bhej dijiye: exactly kya chahiye, kitne piece, aur kab tak.')};
}

// ---------- STAGE 3: CHHOTA + HUMAN + VERIFY ----------
function humanizeVerify(draft, u, sess){
 let s=String(draft.text||'').replace(/\s+\n/g,'\n').trim();
 if(!s)return '';
 // verify: discount ka vaada kabhi nahi, delivery date ka vaada kabhi nahi
 s=s.replace(/discount (de dungi|milega|pakka)/gi,'team se check karke bata dungi');
 s=s.replace(/\b(kal|tomorrow) (pakka|confirm) (mil|ready|ho)/gi,'team se confirm karke bata dungi');
 // repeated line hatao
 const lines=[...new Set(s.split('\n'))]; s=lines.join('\n');
 // bahut lamba ho to pehle 5 line
 const ls=s.split('\n'); if(ls.length>6) s=ls.slice(0,6).join('\n');
 // Pichle jawab jaisa hi hai to wahi reply dobara mat bhejo: ek chhota
 // follow-up, aur wo bhi repeat ho to chup (silent) — spam nahi.
 if(sess.lastReply===s||sess.followUpFor===s){
  if(sess.followUpFor===s)return ''; // follow-up already sent for this reply
  sess.followUpFor=s;
  s=L(u,'Noted 👍 Please share the colour/quantity, I will take it forward from there 😊',
   'नोट कर लिया 👍 आप बस color/quantity बता दीजिए, मैं आगे बढ़ाती हूँ 😊',
   'Ji, note kar liya 👍 Aap bas color/quantity bata dijiye, main aage badhati hoon 😊');
 } else sess.followUpFor=null;
 sess.lastReply=s; return s;
}

// ---------- STAGE 4: FINAL ----------
// Returns {text, handoff} — text '' means Kiara stays silent (a human is
// handling the chat, or a reply would be a verbatim repeat).
// opts.handoff seeds the session from the persisted crm_chats.status so a
// cold start / new instance still honours an earlier handoff.
export function replyFor(raw, products, name, from, opts={}){
 const sess=sessions[from]||(sessions[from]={history:[],topic:null,lastProduct:null,qty:null,lastReply:null,lastRaw:null,human:false,humanReason:null});
 // opts.handoff is tri-state: true = persisted 'Needs Human' (stay silent),
 // false = DB says Open (admin pressed Resume Assistant, or handoff
 // auto-expired — MUST clear the in-memory flag too, otherwise a warm
 // instance stays silent forever even after Resume), undefined = DB
 // unreachable (keep in-memory state; a brand-new chat defaults to ON).
 if(opts.handoff===true&&!sess.human){sess.human=true;sess.humanReason=opts.reason||'human';}
 if(opts.handoff===false&&sess.human){sess.human=false;sess.humanReason=null;sess.lastReply=null;sess.followUpFor=null;}
 sess.history.push(raw); if(sess.history.length>20)sess.history.shift();
 const u=understand(raw,sess);                 // 1 samjho
 // A repeated question never gets the same reply verbatim: humanizeVerify
 // swaps in one short follow-up, then silence (see Stage 3). The customer
 // is not ignored outright — the first send may have failed on our side.
 const draft=trainingReply(u,sess,products,name); // 2 training se jawab
 // Urgent with a normal category/price answer: answer first, then hand
 // over — with the no-date-promise line if the branch did not add one.
 let handoff=draft.handoff||null;
 if(!handoff&&u.urgent&&!u.greet&&!u.thanks){
  handoff='urgent';
  if(draft.text&&!/team se|our team|टीम/.test(draft.text))
   draft.text+=' '+L(u,'Since it is urgent, our team will confirm the date here before payment — I will not promise a date without checking.',
    'Urgent है इसलिए date टीम payment से पहले यहीं confirm करेगी — बिना check किए promise नहीं करूँगी।',
    'Urgent hai to date team payment se pehle yahin confirm karegi, bina check kiye promise nahi karungi.');
 }
 if(handoff){sess.human=true;sess.humanReason=handoff;}
 const text=humanizeVerify(draft,u,sess);       // 3 chhota/human/verify -> 4 final
 return {text,handoff};
}
// Test-only: clear in-memory sessions to simulate a cold start.
export const resetPriyaSessions = (...a) => resetKiaraSessions(...a); // legacy alias
export function resetKiaraSessions(){for(const k of Object.keys(sessions))delete sessions[k];}
// Returns {id} on Meta acceptance or {id:null,errorCode} on failure.
// Failure is NEVER silent: the Graph error code is logged (190 = token
// expired/invalid, 131047 = 24h window closed, 131030 = recipient not on
// the test number's allow-list, 131051 = unsupported type) and the caller
// records the reply as NOT delivered + flags the chat for a human, instead
// of showing a Kiara reply in the CRM that the customer never received.
export async function sendWhatsApp(to,body){const {token,phoneNumberId:phoneId}=whatsappEnv();
 if(!token||!phoneId){console.error('kiara: WhatsApp send skipped, token/phoneNumberId not configured');return {id:null,errorCode:'not_configured'};}
 try{const r=await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},signal:AbortSignal.timeout(8000),body:JSON.stringify({messaging_product:'whatsapp',to,type:'text',text:{body}})});
  const d=await r.json().catch(()=>null);
  const id=(d&&d.messages&&d.messages[0]&&d.messages[0].id)||null;
  if(id)return {id};
  const code=(d&&d.error&&(d.error.code||d.error.error_subcode))||('http_'+r.status);
  console.error('kiara: WhatsApp send failed, graph error',String(code));
  return {id:null,errorCode:String(code)};}catch(e){console.error('kiara: WhatsApp send failed, network/timeout');return {id:null,errorCode:'network'};}}
// ---------- CRM INGESTION (best-effort, never throws) ----------
const last10=(v)=>String(v||'').replace(/\D/g,'').slice(-10);
function withTimeout(promise,ms){return Promise.race([promise,new Promise(r=>setTimeout(()=>r(null),ms))]);}
// Chat context for a WhatsApp customer: assigned agent + persisted handoff
// status. Status comes ONLY from the existing crm_chats row (agents cannot
// write chats), never from the customer payload.
async function chatContext(digits){
 let status='';let statusKnown=false;let updatedAt=null;
 try{const r=await withTimeout(sb('crm_chats?select=agent,phone,status,updated_at&phone=ilike.*'+digits+'*&order=id.desc&limit=5'),3000);
  if(r&&r.ok&&Array.isArray(r.body)){statusKnown=true;
   const rows=r.body.filter(x=>last10(x.phone)===digits);
   // A 'Needs Human' row wins over a duplicate Open row: duplicates must
   // not resurrect Kiara into a chat a human is handling (or vice versa
   // hide the handoff from the inbox).
   const chat=rows.find(x=>x.status===HANDOFF_STATUS)||rows.find(x=>x.agent)||rows[0]||null;
   if(chat){status=chat.status||'';updatedAt=chat.updated_at||null;
    if(chat.agent)return {agent:await nonAdminAgent(chat.agent),status,statusKnown,updatedAt};}}}catch{}
 const agent=await nonAdminAgent(await assignedAgentFromLead(digits));
 return {agent,status,statusKnown,updatedAt};
}
async function nonAdminAgent(name){
 if(!name)return '';
 try{const r=await withTimeout(sb('crm_users?select=name,role&limit=200'),3000);
  const u=Array.isArray(r&&r.body)?r.body.find(x=>String(x.name||'').trim()===String(name).trim()):null;
  return (u&&u.role==='Admin')?'':name;}catch{return name;}
}
async function assignedAgent(digits){return nonAdminAgent((await chatContext(digits)).agent);}
// Last outbound (Kiara ack or agent reply) time for a chat. The handoff
// auto-resume clock runs from THIS, not from crm_chats.updated_at: a
// customer repeatedly asking 'hello?' must not reset the clock and keep
// Kiara silent forever, while an agent actively replying must keep it.
async function lastOutboundAt(digits){
 try{const r=await withTimeout(sb('crm_messages?select=sender,created_at&phone=eq.'+
   encodeURIComponent('+91'+digits)+'&sender=in.(kiara,priya,agent)&order=created_at.desc&limit=1'),3000);
  const row=Array.isArray(r&&r.body)?r.body[0]:null;
  return row?row.created_at||null:null;}catch{return null;}
}
async function assignedAgentFromLead(digits){
 // Existing chat is checked first in chatContext (agents cannot write
 // chats, so this cannot be gamed). Lead fallback ONLY for Meta/admin-created leads: an agent-created lead
 // (created_by='agent', source forced 'Manual' in api/db.js) must never make
 // its creator the credited agent for that phone — otherwise an agent could
 // plant a lead with another customer's number and steal echo credit plus
 // agent-scoped chat/message visibility. Agent lead identity (phone/source/
 // source_lead_id) is also immutable in api/db.js, and created_by is
 // server-set only, so eligibility cannot be forged. Legacy Meta leads
 // (source='Meta' + source_lead_id, pre-created_by) still qualify; legacy
 // manual leads with no creator marker fail closed (no credit).
 try{const r=await withTimeout(sb('crm_leads?select=agent,phone,source,source_lead_id,created_by&phone=ilike.*'+digits+'*&order=id.desc&limit=20'),3000);
  const eligible=(x)=>x.created_by==='meta'||x.created_by==='admin'||x.created_by==='system'||
   (x.source==='Meta'&&!!String(x.source_lead_id||'').trim());
  const row=Array.isArray(r&&r.body)?r.body.find(x=>last10(x.phone)===digits&&x.agent&&eligible(x)):null;
  if(row)return row.agent;}catch{}
 return '';
}
async function upsertChat(digits,name,agent,lastMessage,nowIso,status,reopen){
 try{
  const r=await withTimeout(sb('crm_chats?select=id,phone,agent,status&phone=ilike.*'+digits+'*&limit=5'),3000);
  const chat=Array.isArray(r&&r.body)?r.body.find(x=>last10(x.phone)===digits):null;
  if(chat){
   const patch={last_message:lastMessage,updated_at:nowIso};
   if(!chat.agent&&agent)patch.agent=agent;
   if(name)patch.name=name;
   // Explicit status (handoff) wins; otherwise preserve the existing status
   // (a 'Needs Human' chat must not flip back to Open on the next inbound),
   // except a Closed chat reopened by a fresh customer message.
   if(status)patch.status=status;
   else if(reopen&&chat.status==='Closed')patch.status='Open';
   const u=await withTimeout(sb('crm_chats?id=eq.'+chat.id,{method:'PATCH',body:JSON.stringify(patch)}),3000);
   if(u&&u.ok)return chat.id;
   return chat.id;
  }
  const row={name:name||('+91'+digits),phone:'+91'+digits,agent:agent||'',status:status||'Open',last_message:lastMessage,updated_at:nowIso};
  let ins=await withTimeout(sb('crm_chats',{method:'POST',body:JSON.stringify(row)}),3000);
  if(!ins||!ins.ok){ // pre-004 / missing optional columns: core fields only
   ins=await withTimeout(sb('crm_chats',{method:'POST',body:JSON.stringify({name:row.name,phone:row.phone,agent:row.agent,status:row.status})}),3000);}
  return ins&&Array.isArray(ins.body)&&ins.body[0]?ins.body[0].id:null;
 }catch{return null;}
}
async function historyChatId(digits,name,agent){
 try{
  const r=await withTimeout(sb('crm_chats?select=id,phone&phone=ilike.*'+digits+'*&limit=5'),3000);
  const chat=Array.isArray(r&&r.body)?r.body.find(x=>last10(x.phone)===digits):null;
  if(chat)return chat.id;
  const ins=await withTimeout(sb('crm_chats',{method:'POST',body:JSON.stringify(
   {name:name||('+91'+digits),phone:'+91'+digits,agent:agent||'',status:'Open'})}),3000);
  return ins&&Array.isArray(ins.body)&&ins.body[0]?ins.body[0].id:null;
 }catch{return null;}
}
async function recordMessage({digits,name,sender,agent,body,waId,tsSec,chatStatus,history}){
 if(!dbConfig()||digits.length<10)return;
 try{
  const createdAt=tsSec?new Date(Number(tsSec)*1000).toISOString():new Date().toISOString();
  // History sync (coexistence backfill) must not look like live activity:
  // no last_message/updated_at bump (that would corrupt the inbox order
  // and the handoff auto-resume clock), no status change, no lead. The
  // wa_message_id unique index dedupes against live-recorded messages.
  const chatId=history
   ? await historyChatId(digits,name,agent)
   : await upsertChat(digits,name,agent,body,createdAt,chatStatus,sender==='customer');
  const core={phone:'+91'+digits,sender,body,agent:agent||''};
  const ext={...core,text:body,direction:sender==='customer'?'inbound':'outbound',
   created_at:createdAt,...(chatId?{chat_id:chatId}:{}),...(waId?{wa_message_id:String(waId)}:{})};
  // Extended insert dedupes on wa_message_id (unique index, sql/004).
  const path=waId?'crm_messages?on_conflict=wa_message_id':'crm_messages';
  const headers=waId?{Prefer:'return=representation,resolution=ignore-duplicates'}:undefined;
  let ins=await withTimeout(sb(path,{method:'POST',headers,body:JSON.stringify(ext)}),3000);
  if((!ins||!ins.ok)&&!history){ // schema not migrated yet: core only.
   // History NEVER falls back: core rows get timestamp=now and no dedupe
   // id, which would reset the handoff clock and duplicate on re-sync.
   ins=await withTimeout(sb('crm_messages',{method:'POST',body:JSON.stringify(core)}),3000);}
 }catch{/* CRM recording must never break Kiara */}
}
function msgText(m){
 if(m.text&&m.text.body)return m.text.body;
 if(m.image&&m.image.caption)return '[image] '+m.image.caption;
 if(m.video&&m.video.caption)return '[video] '+m.video.caption;
 if(m.document&&m.document.caption)return '[document] '+m.document.caption;
 if(m.interactive){const i=m.interactive;return (i.button_reply&&i.button_reply.title)||(i.list_reply&&i.list_reply.title)||'[interactive reply]';}
 if(m.button&&m.button.text)return m.button.text;
 if(m.location)return '[location] '+(m.location.name||m.location.address||'');
 if(m.contacts)return '[contact shared]';
 if(m.reaction)return '[reaction '+(m.reaction.emoji||'')+']';
 return '['+(m.type||'message')+']';
}
// ---------- Lead creation from chats (WhatsApp / Facebook / Instagram) ----------
// One lead per customer identity, deduped: WhatsApp by existing lead phone,
// Facebook/Instagram by source_lead_id 'fb:<psid>' / 'ig:<igsid>' (unique).
async function ensureLead({identity,name,source,platform,requirement,agent}){
 if(!dbConfig())return;
 try{
  if(source==='WhatsApp'){
   const digits=last10(identity);
   const r=await withTimeout(sb('crm_leads?select=id,phone&phone=ilike.*'+digits+'*&limit=20'),3000);
   if(Array.isArray(r&&r.body)&&r.body.some(x=>last10(x.phone)===digits))return;
  }
  const row={name:name||(source+' customer'),phone:identity,email:'',address:'',
   platform:platform||'',campaign:'',form:'',requirement:String(requirement||'').slice(0,500),
   notes:source+' chat lead',source,created_by:'meta',status:'New',
   agent:agent||'',lead_date:new Date().toISOString().slice(0,10),
   source_lead_id:source==='WhatsApp'?'wa:'+identity:identity};
  const ins=await withTimeout(sb('crm_leads?on_conflict=source_lead_id',
   {method:'POST',headers:{Prefer:'return=representation,resolution=ignore-duplicates'},
    body:JSON.stringify(row)}),3000);
  const inserted=ins&&Array.isArray(ins.body)&&ins.body.length>0;
  if(inserted&&row.agent){
   await withTimeout(sb('crm_followups',{method:'POST',body:JSON.stringify({
    name:row.name+' ('+identity+')',phone:identity, // fb:/ig: identity so agent reply can unlock Mark Done
    agent:row.agent,time:new Date(Date.now()+15*60*1000).toISOString(),done:false,
    note:'New '+source+' lead: '+(row.requirement||'first message received')})}),3000);
  }
 }catch{/* lead creation must never break messaging */}
}
async function assignedAgentIdentity(identity){
 try{const r=await withTimeout(sb('crm_chats?select=agent,phone&phone=eq.'+encodeURIComponent(identity)+'&limit=1'),3000);
  const chat=Array.isArray(r&&r.body)?r.body[0]:null;
  if(chat&&chat.agent)return nonAdminAgent(chat.agent);}catch{}
 try{const r=await withTimeout(sb('crm_leads?select=agent,phone&phone=eq.'+encodeURIComponent(identity)+'&limit=1'),3000);
  const lead=Array.isArray(r&&r.body)?r.body[0]:null;
  if(lead&&lead.agent)return nonAdminAgent(lead.agent);}catch{}
 return '';
}
async function upsertChatIdentity(identity,name,agent,lastMessage,nowIso){
 try{
  const r=await withTimeout(sb('crm_chats?select=id,phone,agent&phone=eq.'+encodeURIComponent(identity)+'&limit=1'),3000);
  const chat=Array.isArray(r&&r.body)?r.body[0]:null;
  if(chat){
   const patch={last_message:lastMessage,updated_at:nowIso};
   if(!chat.agent&&agent)patch.agent=agent;
   if(name)patch.name=name;
   await withTimeout(sb('crm_chats?id=eq.'+chat.id,{method:'PATCH',body:JSON.stringify(patch)}),3000);
   return chat.id;
  }
  const row={name:name||identity,phone:identity,agent:agent||'',status:'Open',last_message:lastMessage,updated_at:nowIso};
  let ins=await withTimeout(sb('crm_chats',{method:'POST',body:JSON.stringify(row)}),3000);
  if(!ins||!ins.ok)ins=await withTimeout(sb('crm_chats',{method:'POST',
   body:JSON.stringify({name:row.name,phone:row.phone,agent:row.agent,status:row.status})}),3000);
  return ins&&Array.isArray(ins.body)&&ins.body[0]?ins.body[0].id:null;
 }catch{return null;}
}
async function recordIdentityMessage({identity,name,sender,agent,body,waId,tsMs}){
 if(!dbConfig()||!identity)return;
 try{
  const createdAt=tsMs?new Date(Number(tsMs)).toISOString():new Date().toISOString();
  const chatId=await upsertChatIdentity(identity,name,agent,body,createdAt);
  const core={phone:identity,sender,body,agent:agent||''};
  const ext={...core,text:body,direction:sender==='customer'?'inbound':'outbound',
   created_at:createdAt,...(chatId?{chat_id:chatId}:{}),...(waId?{wa_message_id:String(waId)}:{})};
  const path=waId?'crm_messages?on_conflict=wa_message_id':'crm_messages';
  const headers=waId?{Prefer:'return=representation,resolution=ignore-duplicates'}:undefined;
  let ins=await withTimeout(sb(path,{method:'POST',headers,body:JSON.stringify(ext)}),3000);
  if(!ins||!ins.ok)ins=await withTimeout(sb('crm_messages',{method:'POST',body:JSON.stringify(core)}),3000);
 }catch{}
}
async function profileName(id,channel){
 const token=process.env.PAGE_ACCESS_TOKEN;
 if(!token||!id)return '';
 try{
  const fields=channel==='Instagram'?'name,username':'first_name,last_name,name';
  const r=await withTimeout(fetch('https://graph.facebook.com/v21.0/'+encodeURIComponent(id)+
   '?fields='+fields,{headers:{Authorization:'Bearer '+token}}),3000);
  if(!r||!r.ok)return '';
  const j=await r.json().catch(()=>({}));
  return j.name||j.username||[j.first_name,j.last_name].filter(Boolean).join(' ')||'';
 }catch{return '';}
}
export const config={api:{bodyParser:false}};
function readRaw(req){return new Promise((resolve,reject)=>{const c=[];req.on('data',x=>c.push(x));req.on('end',()=>resolve(Buffer.concat(c)));req.on('error',reject);});}
export default async function handler(req,res){
 // MyOperator/Heyo calls + WhatsApp routing shares this function via
 // vercel.json rewrite /api/myoperator-webhook -> ?source=myoperator
 // (12-function cap). Fail-closed secret auth inside _myoperator.js;
 // the Meta/Kiara flow below is untouched.
 if(req.query&&req.query.source==='myoperator'){
  if(req.method!=='POST')return res.status(405).json({error:'Method not allowed.'});
  const raw=await readRaw(req);
  // Kiara via MyOperator: dormant until this webhook actually delivers
  // an event AND MYOPERATOR_WHATSAPP_KIARA_ENABLED=1 (never run Meta
  // coexistence sending and MyOperator sending on the same number).
  // Customer-initiated only (ingest gate), STOP confirmation once,
  // handoff state honoured with the same auto-resume clock as Meta.
  const myopCfg=myOperatorWhatsAppConfig();
  const kiaraReply=(myopCfg.configured&&myopCfg.kiaraEnabled&&kiaraEnabled())
   ? async ({msg,chat,optOut})=>{
      const digits=last10(msg.customer_phone);
      let handoffOpt;
      if(chat&&chat.status===HANDOFF_STATUS){
       const lastOut=await lastOutboundAt(digits);
       handoffOpt=!handoffExpired(lastOut||chat.updated_at);
      } else if(chat) handoffOpt=false;
      const products=await getCatalog();
      const reply=replyFor(msg.text,products,msg.customer_name,
        'myop:'+digits,{handoff:handoffOpt});
      if(!reply.text)return {text:'',handoff:reply.handoff||null};
      const sent=await sendMyOperatorWhatsApp(
        {to:msg.customer_phone,text:reply.text,
         conversationId:msg.conversation_id});
      return {text:reply.text,handoff:reply.handoff||null,
        sentId:sent.ok?sent.id:null,
        errorCode:sent.ok?null:sent.errorCode};
     }
   : undefined;
  return handleMyOperatorWebhook(req,res,raw,{kiaraReply});
 }
 if(req.method==='GET'){const mode=req.query['hub.mode'],token=req.query['hub.verify_token'],challenge=req.query['hub.challenge'];
  const verifyToken=whatsappEnv().verifyToken; // WHATSAPP_VERIFY_TOKEN or VERIFY_TOKEN
  if(mode==='subscribe'&&verifyToken&&token===verifyToken)return res.status(200).send(challenge);return res.status(403).send('Forbidden');}
 if(req.method==='POST'){try{
  const raw=await readRaw(req);
  // Fail closed: a configured app secret is required (WhatsApp and Page/IG
  // events may be signed by the same Meta app, so accept either secret).
  const secrets=[process.env.WHATSAPP_APP_SECRET,process.env.META_APP_SECRET].filter(Boolean);
  if(!secrets.length)return res.status(503).json({error:'webhook not configured'});
  const given=String(req.headers['x-hub-signature-256']||'');
  const sigOk=secrets.some(secret=>{
   const expected='sha256='+crypto.createHmac('sha256',secret).update(raw).digest('hex');
   const a=Buffer.from(given),b=Buffer.from(expected);
   return a.length===b.length&&crypto.timingSafeEqual(a,b);});
  if(!sigOk){console.error('kiara: webhook signature rejected — app secret in Vercel does not match the Meta app sending events; check WHATSAPP_APP_SECRET/META_APP_SECRET against app 1191997236955467');
   return res.status(401).json({error:'bad signature'});}
  let parsed={};try{parsed=JSON.parse(raw.toString('utf8'));}catch{}
  const entries=parsed?.entry||[];
  const changes=entries.flatMap(e=>e.changes||[]);
  // One reply per SENDER per webhook post (Meta batches several customers
  // into one post; the old single global flag silently ignored every
  // customer after the first — Kiara looked 'off' to them).
  const repliedTo=new Set();
  for(const change of changes){
   const value=change?.value||{};
   // Lead Ads events arriving on this callback too (same app subscription).
   if(change.field==='leadgen'&&value.leadgen_id){
    const lead=await fetchGraphLead(value.leadgen_id);
    if(lead)await importMetaLead(lead);
    continue;
   }
   // Delivery statuses: a failed delivery (expired token, closed 24h
   // window, test-number allow-list) must be visible in logs, not silent.
   for(const st of value.statuses||[]){
    if(st.status==='failed')console.error('kiara: WhatsApp delivery failed, graph error',
     String((st.errors&&st.errors[0]&&st.errors[0].code)||'unknown'));
   }
   // --- Coexistence sync/account fields: record or log safely, NEVER
   // reply. Sync payloads are not customer activity: no Kiara reply, no
   // lead creation, no handoff change, no inbox bump (history mode). ---
   if(change.field==='history'){
    let recorded=0;
    for(const h of value.history||[]){
     for(const thread of h.threads||[]){
      // Group/other thread ids are not a customer wa_id — skip them
      // instead of inventing a customer from their last 10 digits.
      if(String(thread.id||'').replace(/\D/g,'').length>13)continue;
      const custDigits=last10(thread.id);
      if(custDigits.length<10)continue;
      const agent=await assignedAgent(custDigits);
      for(const m of thread.messages||[]){
       // from == customer id -> inbound; otherwise the business sent it
       // from the app (agent credit, same rule as live echoes).
       const fromCust=last10(m.from)===custDigits;
       // No agent credit on backfilled business messages: history must
       // never unlock the Mark Done gate for a current follow-up.
       await recordMessage({digits:custDigits,name:'',history:true,
        sender:fromCust?'customer':'agent',agent:fromCust?agent:'',
        body:msgText(m),waId:m.id,tsSec:m.timestamp});
       recorded++;
      }
     }
    }
    console.error('kiara: history sync chunk recorded (deduped), messages',recorded);
    continue;
   }
   if(change.field==='smb_app_state_sync'){
    // Contacts sync only: count and log. Contacts are NOT leads and must
    // never create chats/leads or trigger any message.
    console.error('kiara: smb_app_state_sync received, entries',
     (value.state_sync||[]).length);
    continue;
   }
   if(change.field==='account_update'){
    // e.g. PARTNER_REMOVED / ACCOUNT_OFFBOARDED: log the event name only
    // (no ids/numbers) so a disconnect is visible in server logs.
    console.error('kiara: account_update event',
     String(value.event||'unknown').slice(0,60));
    continue;
   }
   // Agent replies typed in the shared inbox (coexistence echoes).
   // Loop guard: echoes are recorded as sender='agent' and NEVER reach
   // the Kiara reply path below (only value.messages does), so Kiara
   // cannot reply to her own or an agent's app-sent message.
   for(const echo of value.message_echoes||[]){
    const digits=last10(echo.to);const agent=await assignedAgent(digits);
    await recordMessage({digits,name:'',sender:'agent',agent,body:msgText(echo),waId:echo.id,tsSec:echo.timestamp});
   }
   // Number mismatch guard: the website WhatsApp button routes to the
   // shared inbox number, while Kiara sends from the number whose
   // Phone Number ID is in Vercel env. If Meta delivers an event for a
   // DIFFERENT phone_number_id than env, recording still happens (the
   // customer must appear in the inbox) but Kiara must not reply from
   // the wrong number — flag Needs Human and log both id tails so the
   // admin can align env/subscription in one sitting.
   const metaPhoneId=String((value.metadata&&value.metadata.phone_number_id)||'');
   const envPhoneId=String(whatsappEnv().phoneNumberId||'');
   const phoneMismatch=!!(metaPhoneId&&envPhoneId&&metaPhoneId!==envPhoneId);
   if(phoneMismatch)console.error('kiara: webhook phone_number_id mismatch, event id ends',
    metaPhoneId.slice(-4),'env id ends',envPhoneId.slice(-4),
    '— inbound recorded, auto-reply held, chat flagged Needs Human');
   const contactName=(from)=>{const c=(value.contacts||[]).find(x=>x.wa_id===from)||(value.contacts||[])[0];
    return (c&&c.profile&&c.profile.name)||'';};
   const allMsgs=value.messages||[];
   const lastIdx={};allMsgs.forEach((m,ix)=>{if(m.type!=='reaction')lastIdx[m.from]=ix;});
   for(let mix=0;mix<allMsgs.length;mix++){const msg=allMsgs[mix];
    const name=contactName(msg.from);
    const digits=last10(msg.from);
    // Capture handoff state BEFORE recording the inbound (recording bumps
    // crm_chats.updated_at, which is the inactivity clock for auto-resume).
    const ctx=await chatContext(digits);
    let agent=ctx.agent;
    if(!agent){try{agent=await pickAgent();}catch{agent='';}}
    await recordMessage({digits,name,sender:'customer',agent,body:msgText(msg),waId:msg.id,tsSec:msg.timestamp,
     chatStatus:phoneMismatch?HANDOFF_STATUS:undefined});
    await ensureLead({identity:'+91'+digits,name,source:'WhatsApp',platform:'WhatsApp',
     requirement:msgText(msg),agent});
    if(phoneMismatch)continue; // recorded + flagged; never reply from the wrong number
    if(msg.type==='reaction')continue; // a reaction needs no reply/handoff, never blocks the real message
    if(repliedTo.has(msg.from))continue;
    if(lastIdx[msg.from]!==mix)continue; // batched same-sender: reply to the last message, not the first
    repliedTo.add(msg.from);
    if(!kiaraEnabled()){console.error('kiara: auto-reply skipped, KIARA_ENABLED kill switch is off');continue;}
    // Every message type gets a sensible text for Kiara — previously only
    // text/image were mapped, so a voice note/document/sticker arrived as
    // '' -> 'unknown' handoff -> Kiara silent for the rest of the chat.
    const text=msg.text?.body
     ||(msg.interactive&&((msg.interactive.button_reply&&msg.interactive.button_reply.title)||(msg.interactive.list_reply&&msg.interactive.list_reply.title)))
     ||(msg.button&&msg.button.text)
     ||(msg.type==='image'?'photo bhej di hai':msg.type==='audio'?'voice note bheja hai'
        :msg.type==='document'?'document bheja hai':msg.type==='video'?'video bheja hai'
        :msg.type==='location'?'location bheji hai':msg.type==='sticker'?'sticker bheja hai'
        :msg.type==='contacts'?'contact bheja hai':msg.type==='order'?'order bheja hai'
        :'message bheja hai');
    const products=await getCatalog();
    // Handoff state: persisted 'Needs Human' survives cold starts, BUT
    // auto-resumes after KIARA_HANDOFF_RESUME_HOURS of inactivity so Kiara
    // is never off forever; DB Open (admin Resume) clears in-memory too;
    // DB unreachable keeps in-memory state and new chats default ON.
    let handoffOpt;
    if(ctx.statusKnown){
     const lastOut=ctx.status===HANDOFF_STATUS?await lastOutboundAt(digits):null;
     const expired=ctx.status===HANDOFF_STATUS&&handoffExpired(lastOut||ctx.updatedAt);
     if(expired)console.error('kiara: handoff auto-resumed after inactivity');
     handoffOpt=(ctx.status===HANDOFF_STATUS&&!expired);
    }
    const reply=replyFor(text,products,name,msg.from,{handoff:handoffOpt});
    if(reply.text){
     const sent=await sendWhatsApp(msg.from,reply.text);
     if(sent.id){
      await recordMessage({digits,name,sender:'kiara',agent:'',body:reply.text,waId:sent.id,tsSec:null,
       chatStatus:reply.handoff==='optout'?'Closed':reply.handoff?HANDOFF_STATUS:undefined});
     }else{
      // Not delivered: say so in the CRM (never fake a sent reply) and
      // flag Needs Human so an agent/admin sees it; auto-resume retries
      // Kiara later once the cause (e.g. token) is fixed.
      await recordMessage({digits,name,sender:'kiara',agent:'',
       body:'[Kiara reply NOT delivered — WhatsApp error '+sent.errorCode+'] '+reply.text,
       waId:null,tsSec:null,chatStatus:HANDOFF_STATUS});
     }
    }else if(reply.handoff&&ctx.status!==HANDOFF_STATUS){
     // Silent handoff (e.g. persistence failed earlier): retry persisting
     // the status so the agent inbox shows it; send nothing to customer.
     await upsertChat(digits,name,agent,msgText(msg),new Date().toISOString(),reply.handoff==='optout'?'Closed':HANDOFF_STATUS);
    }
   }
  }
  // Facebook Messenger (object=page) + Instagram (object=instagram):
  // entry.messaging events — messages, echoes (agent replies) and postbacks.
  const channel=parsed?.object==='instagram'?'Instagram':'Facebook';
  const prefix=channel==='Instagram'?'ig:':'fb:';
  for(const entry of entries){
   for(const ev of entry.messaging||[]){
    const isEcho=!!(ev.message&&ev.message.is_echo);
    const customerId=isEcho?(ev.recipient&&ev.recipient.id):(ev.sender&&ev.sender.id);
    if(!customerId)continue;
    const identity=prefix+customerId;
    let body='';
    if(ev.message)body=ev.message.text||(ev.message.attachments?'[attachment]':'[message]');
    else if(ev.postback)body=ev.postback.title||ev.postback.payload||'[postback]';
    else continue; // delivery/read receipts: nothing to record
    const waId=(ev.message&&ev.message.mid)||(ev.postback&&ev.postback.mid)||null;
    let agent=await assignedAgentIdentity(identity);
    if(isEcho){
     await recordIdentityMessage({identity,name:'',sender:'agent',agent,body,waId,tsMs:ev.timestamp});
    }else{
     if(!agent){try{agent=await pickAgent();}catch{agent='';}}
     const name=await profileName(customerId,channel);
     await recordIdentityMessage({identity,name,sender:'customer',agent,body,waId,tsMs:ev.timestamp});
     await ensureLead({identity,name,source:channel,platform:channel,requirement:body,agent});
    }
   }
  }
  }catch(e){console.error('kiara: webhook processing error',String(e&&e.message||e).slice(0,200));}
  // Always 200 after a valid signature: non-200 makes Meta retry then
  // disable the webhook subscription, which turns Kiara fully off.
  return res.status(200).json({received:true});}
 return res.status(405).send('Method not allowed');
}
