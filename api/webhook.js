// Print Well Co WhatsApp Assistant v2 — human-like conversation
const CATALOG_URL = 'https://www.printwellco.in/products.json?limit=250';
const sessions={};
let catalogCache = { at: 0, products: [] };
async function getCatalog() {
  if (Date.now() - catalogCache.at < 600000 && catalogCache.products.length) return catalogCache.products;
  try {
    const r = await fetch(CATALOG_URL); const data = await r.json();
    const products = (data.products || []).map(p => ({ title: p.title, price: p.variants && p.variants[0] ? Number(p.variants[0].price) : null, url: 'https://www.printwellco.in/products/' + p.handle, tags: (p.tags || []).join(' ').toLowerCase(), type: (p.product_type || '').toLowerCase() })).filter(p => p.price);
    catalogCache = { at: Date.now(), products }; return products;
  } catch { return catalogCache.products; }
}
const KEYWORDS = { frame:['frame','फ्रेम'], lamp:['lamp','लैंप','light'], mug:['mug','मग','cup'], tshirt:['tshirt','t-shirt','टीशर्ट','tee'], hoodie:['hoodie','हुडी'], badge:['magnetic badge','badge','बैज'], magnet:['fridge magnet','magnet','मैग्नेट'], cushion:['cushion','pillow','कुशन'], bottle:['bottle','बोतल','flask'], calendar:['calendar','कैलेंडर'], standee:['standee','caricature','कैरिकेचर'], keychain:['keychain','key chain'], clock:['clock','घड़ी'], birthday:['birthday','जन्मदिन'], anniversary:['anniversary','सालगिरह'], corporate:['corporate','office','कॉर्पोरेट'], wedding:['wedding','शादी','shaadi'], gift:['gift','गिफ्ट','उपहार','tohfa'], photo:['photo','फोटो','tasveer'], trophy:['trophy','trophies','award','memento','momento','medal','plaque','ट्रॉफी'] };
function lang(t){ if(/[\u0900-\u097F]/.test(t)) return 'hi'; if(/\b(bhai|chahiye|kya|hai|mera|mujhe|kaise|kitna|batao|karna|wala|liye)\b/.test(t)) return 'hinglish'; return 'en'; }
function replyFor(text, products, name, from) {
  const sess = sessions[from] || (sessions[from]={history:[],lastProduct:null,qty:null});
  const prevText = sess.history.join(' | ').toLowerCase();
  const raw=(text||'').trim(); const t=raw.toLowerCase(); const L=lang(t); const first=name?(' '+name.split(' ')[0]):'';
  const has=(...ws)=>ws.some(w=>t.includes(w));
  sess.history.push(raw); if(sess.history.length>20) sess.history.shift();
  if(sess.topic==='badge' && /^(56|60|75)(mm)?$/.test(raw.trim())) return 'Theek hai, '+raw.trim()+' size note kar liya 👍 Ab logo bhej dijiye, main artwork banwakar check karne bhej dungi. Naam/designation wale badge hain to list Excel me bhej dijiyega, spelling galti nahi hogi. Kitne badge banane hain?';
  const onlyNum = raw.match(/^\s*(\d{1,4})\s*(pcs?|pieces?|piece)?\s*$/i);
  if(onlyNum && sess.lastProduct){ const q=parseInt(onlyNum[1]); sess.qty=q; const lp=sess.lastProduct; return 'Theek hai, '+q+' piece ke hisaab se bata rahi hoon 😊\n\n'+lp.title+' — ₹'+lp.price+' per piece\n'+q+' piece ka total approx ₹'+(lp.price*q)+' padega.\n\nFinal rate aur delivery main team se confirm karke yahin bata dungi. Aapko kab tak chahiye?'; }
  if(onlyNum && !sess.lastProduct){ return 'Samajh gayi, '+onlyNum[1]+' piece chahiye 👍 Bas ye bata dijiye, kaunsi cheez ke '+onlyNum[1]+' piece? Jaise T-shirt, mug, trophy ya kuch aur?'; }
  if(has('bulk','wholesale','थोक')||(/\b(50|100|200|500|1000)\b/.test(t)&&has('piece','pcs','quantity','order','mug','tshirt','gift','चाहिए')))
    return 'Ok ji 👍 Bulk order ho jayega. Rate quantity aur print par depend karta hai, isliye pehle ye clear kar lete hain — exactly kya banana hai, kitne piece, aur kis date tak chahiye? Logo/design ho to yahin bhej dijiye, main per piece rate aur total dono clear karke bata dungi, phir team se final confirm karwa dungi.';
  if(has('complaint','shikayat','refund','return','damage','खराब','शिकायत','toota','tuta'))
    return L==='en'?'I am really sorry about that 🙏 I have passed this to our team and an agent will reply here shortly with a solution. Please share your order number if you have it.':'Maafi chahte hain 🙏 Aapki baat team ko bhej di hai, agent jald yahin reply karke solution degi. Order number ho to bhej dijiye.';





  if(sess.topic==='badge' && has('56','60','75')) return 'Theek hai, '+raw+'mm size note kar liya 👍 Ab logo bhej dijiye, main artwork banwakar check karne bhej dungi. Naam/designation wale badge hain to list Excel me bhej dijiyega, spelling galti nahi hogi. Kitne badge banane hain?';
  if(sess.topic==='hoodie' && has('zipper','zip','bina')) return 'Ok ji, note kar liya 👍 Ab color aur kitne piece bata dijiye, aur logo bhej dijiye. Main size chart, color options aur material ki photo/video bhej dungi, artwork demo check karne ke baad hi print hoga.';
  if(has('led','neon','signage','name plate','nameplate','board','3d letter','glow sign')){
    sess.topic='signage';
    return 'Haan ji, LED/signage ban jayega 😊 Pehle size bata dijiye — jahan lagana hai uski width-height inch ya feet me. Logo/name bhej dijiye, main design banwakar check karne bhej dungi. Light white chahiye ya warm white, ye bhi bata dijiyega. Spelling print se pehle aapse confirm zaroor karungi.';
  }
  if(has('booklet','pamphlet','brochure','visiting card','letterhead','bill book','catalogue printing','menu card')){
    sess.topic='printing';
    return 'Haan ji, printing ho jayegi 😊 Kitne page hain aur kitni copy chahiye? Paper ki quality (GSM) kuch socha hai to bata dijiye, nahi to main options bata dungi. Design/PDF ho to yahin bhej dijiye, extra page ka charge pehle clear karke hi shuru karungi.';
  }
  if(has('apron','cape sheet','cutting sheet')){
    sess.topic='apron';
    return 'Haan ji, apron/cape sheet par front printing ho jayegi 😊 Kitne piece chahiye aur logo bhej dijiye, main design check karne bhej dungi aur rate clear bata dungi.';
  }
  if(has('sticker','logo plate','logo sticker')){
    sess.topic='sticker';
    return 'Haan ji, logo sticker/plate ban jayegi 😊 Size bata dijiye inch me, aur logo bhej dijiye. Chhota size ho to ek design ke minimum 100 piece bante hain, ye pehle clear kar deti hoon. Main sample design check karne bhej dungi, rate per piece aur total dono bata dungi.';
  }
  if(has('trophy','trophies','award','memento','momento','plaque','medal','ट्रॉफी')){
    sess.topic='trophy';
    const qm2=t.match(/(\d+)\s*(piece|pcs|trophy|award)/); const q2=qm2?parseInt(qm2[1]):null;
    const tm=products.filter(x=>/trophy|award|memento|plaque/i.test(x.title)).slice(0,3);
    const tl=tm.map((x,i)=>(i+1)+'. '+x.title+'\n   ₹'+x.price+' per piece'+(q2?', '+q2+' piece approx ₹'+(x.price*q2):'')+' — '+x.url).join('\n\n');
    return 'Haan ji, trophies/awards mil jayenge 😊 Kuch options:\n\n'+tl+'\n\nKitne piece chahiye aur kis occasion ke liye — school, office ya sports? Naam/logo print hoga to wo bhej dijiye, artwork check karne bhej dungi.';
  }
  if(has('mug','मग','cup') && !has('tshirt')){
    sess.topic='mug';
    const qm3=t.match(/(\d+)\s*(piece|pcs|mug)/); const q3=qm3?parseInt(qm3[1]):null;
    const mm=products.filter(x=>/mug/i.test(x.title)).slice(0,3);
    const ml=mm.map((x,i)=>(i+1)+'. '+x.title+'\n   ₹'+x.price+' per piece'+(q3?', '+q3+' piece approx ₹'+(x.price*q3):'')+' — '+x.url).join('\n\n');
    return 'Haan ji, custom mug ban jayega 😊 Options:\n\n'+ml+'\n\nPhoto/logo bhej dijiye, print se pehle preview check karne bhej dungi. Kitne mug chahiye?';
  }
  sess.topic='polo'; if(has('polo')||(has('tshirt','t-shirt')&&has('event','staff','team','company','restaurant','polo'))){
    return 'Haan ji, event/team ke liye polo T-shirt ban jayegi 😊 190 GSM cotton-spun breathable fabric hai, sizes M se XXL tak milte hain (XXXL nahi aata, ye pehle clear kar deti hoon). Minimum 10 piece ka order hota hai. Aap logo bhej dijiye aur bataiye kitne piece, kis color me — main artwork banwakar check karne bhej dungi, front-back print size confirm karke rate bhi clear bata dungi.';
  }
  if(has('hoodie','हुडी')){ sess.topic='hoodie';
    return 'Haan ji, hoodie ban jayegi 😊 Pehle ye bata dijiye — zipper wali chahiye ya bina zipper? Aur kitne piece, kis color me? Main size chart aur color options bhej dungi, material ki photo/video bhi. Logo bhej dijiyega, artwork demo banwakar check karne bhej dungi, print size inch me confirm karke hi print hoga.';
  }
  if(has('badge','बैज') && !has('fridge')){ sess.topic='badge';
    const qm=t.match(/(\d+)\s*(magnetic\s*)?(badge|piece|pcs)?/); const q=qm?parseInt(qm[1]):null;
    if(q) return 'Ok ji 👍 '+q+' magnetic badge ke liye pehle size confirm kar lete hain — 56mm standard size hai, 60mm thoda bada. Aapko kaunsa size chahiye? Aur logo bhej dijiye, main artwork banwakar check karne ke liye bhej dungi. Naam/designation ki list Excel me bhej dijiyega taaki spelling galti na ho.';
    return 'Haan ji, magnetic badge ban jayega 😊 Size 56mm standard hai, 60mm bhi milta hai. Aapko kitne badge chahiye aur logo bhej dijiye, main artwork banwakar aapko check karne bhej dungi. Print se pehle aapki approval zaroor legi.';
  }
  if(has('discount','mehenga','mahenga','sasta','kam karo','price drop','offer','महंगा','डिस्काउंट','सस्ता','kam price','rate kam')){
    if(sess.lastProduct){const lp=sess.lastProduct; const q=sess.qty||1; return 'Samajh sakti hoon 😊 Pehle price clear kar deti hoon — '+lp.title+' ₹'+lp.price+' per piece hai'+(q>1?(', '+q+' piece ka total approx ₹'+(lp.price*q)+' padega'):'')+'. Quality aur custom print ke hisaab se ye rate rakha hai. Aapke liye main team se baat karke dekhti hoon, kuch better ho sakta hai to yahin bata dungi.';}
    return L==='en'?'I understand 😊 Our prices are already kept fair for the quality and customisation. If you take more pieces, our team can check a better rate for you — how many pieces are you planning? I will get it checked right away.':'Samajh sakti hoon 😊 Quality aur customisation ke hisaab se price pehle se sahi rakha hai. Agar pieces zyada hain to team better rate check kar sakti hai — kitne piece ka plan hai? Main abhi check karke batati hoon.';}
  if(has('urgent','jaldi','kal chahiye','aaj chahiye','turant','जल्दी','कल चाहिए'))
    return L==='en'?'Understood, it is urgent 👍 Please tell me what you need and your city, I will ask our team to confirm the fastest possible date before you pay — no false promise from my side.':'Samajh gayi, urgent hai 👍 Bataiye kya chahiye aur aapka sheher kaunsa hai, main team se fastest date confirm karke batati hoon payment se pehle — jhootha promise nahi karungi.';
  if(has('cod','cash on delivery','upi','payment','advance','pay kaise','पेमेंट'))
    return 'Payment aise hota hai ji 😊 Pehle advance, baaki dispatch ke time. UPI/QR yahin bhej dungi, payment karke screenshot bhej dijiyega. Company account se payment hai to bank details aur GST bill bhi mil jayega. Pehle order final kar lete hain — kya banana hai?';
  if(has('order status','tracking','mera order','order kahan','dispatch','parcel'))
    return L==='en'?'Let me check that for you 👍 Please share your order number or the mobile number used for the order, our team will update you here shortly.':'Main check karke batati hoon 👍 Apna order number ya order wala mobile number bhej dijiye, team jald yahin update degi.';
  if(has('gussa','bekar','bakwas','fraud','scam','dhokha','बेकार','धोखा'))
    return L==='en'?'I am sorry you feel this way 🙏 I have informed our team and a human agent will reply here shortly to sort this out properly.':'Maafi chahte hain 🙏 Maine team ko bata diya hai, ek agent jald yahin reply karke baat sahi se suljhayegi.';
  if(has('design nahi','photo nahi','logo nahi','design bana','mere paas nahi'))
    return L==='en'?'No problem at all 😊 Our team can help with the design. Just tell me your idea in words — name, occasion, colours — and we will prepare options.':'Koi baat nahi 😊 Design mein team madad kar degi. Bas apna idea shabdon mein bata dijiye — naam, occasion, color — hum options bana denge.';
  if(has('who is this','who are you','kaun ho','kaun hai','kon ho','aap kaun','tum kaun','कौन हो','कौन है','ye kiska number','kiska number'))
    return L==='en'?`Hi${first}! 😊 This is Print Well Co — we make customised gifts and printing: photo frames, mugs, T-shirts, corporate gifting and more. Tell me, are you looking for a gift for someone, or printing for your business?`:`Namaste${first}! 😊 Ye Print Well Co hai — hum customised gifts aur printing karte hain: photo frame, mug, T-shirt, corporate gifting sab milta hai. Bataiye, kisi ke liye gift chahiye ya business ke liye printing?`;
  if(/^(hi|hello|hey|hii+|namaste|नमस्ते|namaskar|good morning|good evening|good afternoon)\b/.test(t)&&t.length<30)
    return L==='en'?`Hello${first}! 👋 Welcome to Print Well Co. How can I help you today — a gift for a birthday/anniversary, or something for your office/business?`:`Namaste${first}! 👋 Print Well Co mein swagat hai. Bataiye, aaj kaise madad karun — birthday/anniversary gift chahiye, ya office/business ke liye kuch?`;
  if(/^(thank|thanks|shukriya|dhanyavaad|धन्यवाद|शुक्रिया|bye|ok thanks|theek hai thanks)\b/.test(t)&&t.length<40)
    return L==='en'?'You are most welcome! 😊 Anything else I can help with?':'Bahut-bahut dhanyavaad! 😊 Aur kuch madad chahiye to bas bata dijiye.';
  if(has('price','kitna','kitne','rate','cost','दाम','कीमत','charge'))
    return L==='en'?'Prices depend on the product and quantity — most personalised gifts start around ₹250–₹699. Tell me what you have in mind (frame, mug, T-shirt?) and I will send exact options with prices.':'Price product aur quantity par depend karta hai — zyadatar personalised gifts ₹250–₹699 se shuru hote hain. Bataiye kya soch rahe hain (frame, mug, T-shirt?), main exact options price ke saath bhejti hoon.';
  if(has('delivery','deliver','kitne din','kab milega','shipping','डिलीवरी'))
    return 'Delivery aise hoti hai ji 😊 Design approve hone ke baad print hota hai, ready hone par photo/video bhejti hoon. Delhi ke aas-paas Porter se bhej dete hain (Porter charges aapke hote hain, pehle clear kar dungi), bahar courier se tracking number ke saath. Sunday shop band rehti hai. Aapka sheher kaunsa hai aur kya order karna hai?';
  if(has('address','location','kahan hai','kaha hai','shop','store','पता','कहाँ'))
    return L==='en'?'We are in Delhi and Mumbai, and we deliver across India. You can order right here on WhatsApp — just tell me what you need 😊':'Hum Delhi aur Mumbai mein hain, aur poore India mein delivery karte hain. Order yahin WhatsApp par ho jayega — bas bataiye kya chahiye 😊';
  if(has('order kaise','how to order','kaise order','book','buy','kharidna','lena hai'))
    return L==='en'?'Very simple 😊 1) Tell me what you want, 2) send your photo/design here, 3) we show you a preview, 4) you confirm and pay, we print and deliver. So, what would you like to make?':'Bahut easy hai 😊 1) Bataiye kya chahiye, 2) photo/design yahin bhej dijiye, 3) hum preview dikhayenge, 4) aap confirm karke payment karein, hum print karke bhej denge. To bataiye, kya banana hai?';
  if(has('photo bheji','photo bhej','image','tasveer bheji'))
    return L==='en'?'Got your photo, thank you! 📸 Our team will prepare a preview and share it here. Meanwhile, which product would you like it on — frame, mug, or something else?':'Photo mil gayi, dhanyavaad! 📸 Team preview bana kar yahin bhejegi. Tab tak bataiye, photo kis par chahiye — frame, mug, ya kuch aur?';
  const colors={red:['red','लाल','laal'],black:['black','काला','kala'],white:['white','सफेद','safed'],blue:['blue','नीला','neela'],green:['green','हरा','hara'],yellow:['yellow','पीला','peela'],orange:['orange','नारंगी'],maroon:['maroon'],beige:['beige'],grey:['grey','gray']};
  let color=null; for(const [c,ws] of Object.entries(colors)) if(ws.some(w=>t.includes(w))) color=c;
  const qtyMatch=t.match(/\b(\d{1,4})\s*(ps|pcs|piece|pieces|pc|qty|quantity)?\b/); const qty=qtyMatch?parseInt(qtyMatch[1]):null;
  const wantsLogo=has('logo','लोगो');
  if(color&&has('tshirt','t-shirt','टीशर्ट','tee')){
    const match=products.find(p=>p.title.toLowerCase().includes(color)&&p.title.toLowerCase().includes('t-shirt'));
    const price=match?match.price:550; if(match){sess.lastProduct=match;} if(qty) sess.qty=qty; sess.topic='tshirt'; const total=qty?price*qty:null;
    return L==='en'?`Perfect, understood 👍 ${qty?qty+' pieces of ':''}${color} T-shirts${wantsLogo?' with your company logo':''}.\n\n${match?match.title+'\n₹'+price+' per piece — '+match.url:''}${total?'\nEstimated total for '+qty+': ₹'+total+' (final rate our team will confirm)':''}\n\nPlease send your logo here, and tell me sizes and by what date you need them. I will get a preview made.`:`Perfect, samajh gayi 👍 ${qty?qty+' piece ':''}${color} color T-shirt${wantsLogo?' company logo ke saath':''}.\n\n${match?match.title+'\n₹'+price+' per piece — '+match.url:''}${total?'\n'+qty+' piece ka approx total: ₹'+total+' (final rate team confirm karegi)':''}\n\nApna logo yahin bhej dijiye, aur sizes aur kis date tak chahiye bata dijiye. Main preview banwa deti hoon.`;
  }
  const hits=new Set(); for(const [k,ws] of Object.entries(KEYWORDS)) if(ws.some(w=>t.includes(w))) hits.add(k);
  if(hits.has('badge')) hits.delete('magnet'); if(hits.size){
    const synonyms={tshirt:['t-shirt','tshirt'],frame:['frame'],mug:['mug'],lamp:['lamp'],hoodie:['hoodie'],badge:['badge'],magnet:['magnet'],cushion:['cushion','pillow'],bottle:['bottle','flask'],calendar:['calendar'],standee:['standee','caricature'],keychain:['keychain','key chain'],clock:['clock'],birthday:['birthday'],anniversary:['anniversary'],wedding:['wedding'],corporate:['corporate'],gift:['gift'],photo:['photo'],trophy:['trophy','award','memento','momento','plaque']};
    let matches=products.map(p=>{const title=p.title.toLowerCase(); let score=0; for(const h of hits){ for(const syn of (synonyms[h]||[h])) if(title.includes(syn)) score+=10; } return {p,score};}).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).map(x=>x.p);
    if(!matches.length){ return L==='en'?'I understood — let me check the exact options for you. Could you tell me a bit more, like for whom and your budget? Our team will also help here.':'Samajh gayi — main exact options check karke batata hoon. Thoda aur bataiye, kiske liye chahiye aur budget kitna hai? Team bhi yahin madad karegi.'; }
    const top=matches.slice(0,3); sess.lastProduct=top[0]; if(qty) sess.qty=qty; const lines=top.map((p,i)=>`${i+1}. ${p.title}\n   ₹${p.price}${qty?' per piece, '+qty+' piece approx ₹'+(p.price*qty):''} — ${p.url}`).join('\n\n');
    return L==='en'?`Great choice! 😊 Here are some options you may like:\n\n${lines}\n\nSend me your photo and I will get a preview made for you. Which one do you like?`:`Bahut badhiya! 😊 Aapke liye kuch options:\n\n${lines}\n\nApni photo bhej dijiye, main preview banwa deti hoon. Kaunsa pasand aaya?`;
  }
  return L==='en'?`Got it 👍 Tell me a little more so I show you the right thing — what exactly do you need, for whom/what occasion, and any colour or quantity in mind?`:`Samajh gayi 👍 Thoda aur bataiye taaki main sahi cheez dikhaun — exactly kya chahiye, kiske liye/kis occasion ke liye, aur color ya quantity kuch socha hai?`;
}
async function sendWhatsApp(to, body){ const token=process.env.WHATSAPP_TOKEN; const phoneId=process.env.PHONE_NUMBER_ID; if(!token||!phoneId) return; await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',to,type:'text',text:{body}})}); }
export default async function handler(req,res){
  if(req.method==='GET'){ const mode=req.query['hub.mode']; const token=req.query['hub.verify_token']; const challenge=req.query['hub.challenge']; if(mode==='subscribe'&&token===process.env.VERIFY_TOKEN) return res.status(200).send(challenge); return res.status(403).send('Forbidden'); }
  if(req.method==='POST'){ try{ const change=req.body?.entry?.[0]?.changes?.[0]?.value; const msg=change?.messages?.[0]; if(msg){ const name=change?.contacts?.[0]?.profile?.name||''; const text=msg.text?.body||(msg.type==='image'?'photo bheji hai':''); const products=await getCatalog(); await sendWhatsApp(msg.from, replyFor(text,products,name,msg.from)); } }catch(e){} return res.status(200).json({received:true}); }
  return res.status(405).send('Method not allowed');
}
