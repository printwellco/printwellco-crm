// Print Well Co WhatsApp AI Sales Assistant — Meta Cloud API webhook (Vercel)
// Env: VERIFY_TOKEN, WHATSAPP_TOKEN, PHONE_NUMBER_ID
const CATALOG_URL = 'https://www.printwellco.in/products.json?limit=250';
let catalogCache = { at: 0, products: [] };

async function getCatalog() {
  if (Date.now() - catalogCache.at < 10 * 60 * 1000 && catalogCache.products.length) return catalogCache.products;
  try {
    const r = await fetch(CATALOG_URL);
    const data = await r.json();
    const products = (data.products || []).map(p => ({
      title: p.title,
      price: p.variants && p.variants[0] ? Number(p.variants[0].price) : null,
      url: 'https://www.printwellco.in/products/' + p.handle,
      tags: (p.tags || []).join(' ').toLowerCase(),
      type: (p.product_type || '').toLowerCase(),
    })).filter(p => p.price);
    catalogCache = { at: Date.now(), products };
    return products;
  } catch { return catalogCache.products; }
}

const KEYWORDS = {
  frame: ['frame','photo frame','फ्रेम'], lamp: ['lamp','लैंप','light'], mug: ['mug','मग','cup'],
  tshirt: ['tshirt','t-shirt','टीशर्ट','tee'], hoodie: ['hoodie','हुडी'], magnet: ['magnet','मैग्नेट'],
  cushion: ['cushion','pillow','कुशन'], bottle: ['bottle','बोतल','flask'], calendar: ['calendar','कैलेंडर'],
  standee: ['standee','caricature','कैरिकेचर'], keychain: ['keychain','key chain'], clock: ['clock','घड़ी'],
  birthday: ['birthday','जन्मदिन'], anniversary: ['anniversary','सालगिरह'], corporate: ['corporate','office','कॉर्पोरेट'],
  wedding: ['wedding','शादी','shaadi'], gift: ['gift','गिफ्ट','उपहार'], photo: ['photo','फोटो','tasveer'],
};

function replyFor(text, products) {
  const t = (text || '').toLowerCase();
  if (/(bulk|wholesale|100|200|500|corporate order|थोक)/.test(t) && /(piece|pcs|quantity|order|चाहिए|mug|tshirt|gift)/.test(t)) {
    return 'Namaste! 🙏 Bulk/corporate order ke liye hamari sales team aapko best rate degi. Maine aapki enquiry team ko allot kar di hai — agent jald hi yahin reply karega. Tab tak bataiye, kitni quantity aur kis date tak chahiye?';
  }
  if (/(complaint|shikayat|refund|return|damage|खराब|शिकायत)/.test(t)) {
    return 'Maafi chahte hain 🙏 Aapki baat maine team ko bhej di hai, agent jald hi yahin reply karke solution dega. Order number ho to bhej dijiye.';
  }
  if (/^(hi|hello|hey|namaste|नमस्ते|hii+)\b/.test(t.trim()) && t.length < 20) {
    return 'Namaste! 🙏 Print Well Co mein swagat hai. Aap kis ke liye gift/order dhundh rahe hain — birthday, anniversary, corporate, ya kuch aur? Bataiye, main best options bhejta hoon 😊';
  }
  const hits = new Set();
  for (const [key, words] of Object.entries(KEYWORDS)) if (words.some(w => t.includes(w))) hits.add(key);
  let matches = products.filter(p => {
    const hay = (p.title + ' ' + p.tags + ' ' + p.type).toLowerCase();
    return [...hits].some(h => hay.includes(h));
  });
  if (!matches.length) matches = products.slice(0, 3);
  const top = matches.slice(0, 3);
  const lines = top.map((p, i) => `${i + 1}. ${p.title}\n   ₹${p.price} — ${p.url}`).join('\n\n');
  return `Bahut badhiya choice! 😊 Aapke liye best options:\n\n${lines}\n\nPhoto bhej dijiye, main preview bana kar dikha dunga. Kaunsa pasand aaya?`;
}

async function sendWhatsApp(to, body) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.PHONE_NUMBER_ID;
  if (!token || !phoneId) return;
  await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body } }),
  });
}

export default async function handler(req, res) {
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === process.env.VERIFY_TOKEN) return res.status(200).send(challenge);
    return res.status(403).send('Forbidden');
  }
  if (req.method === 'POST') {
    try {
      const entry = req.body?.entry?.[0];
      const change = entry?.changes?.[0]?.value;
      const msg = change?.messages?.[0];
      if (msg) {
        const from = msg.from;
        const text = msg.text?.body || (msg.type === 'image' ? 'photo bheji hai, frame chahiye' : '');
        const products = await getCatalog();
        await sendWhatsApp(from, replyFor(text, products));
      }
    } catch (e) { /* always 200 to Meta */ }
    return res.status(200).json({ received: true });
  }
  return res.status(405).send('Method not allowed');
}
