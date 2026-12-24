export default async function handler(req,res){
  const token=process.env.WHATSAPP_TOKEN; const phoneId=process.env.PHONE_NUMBER_ID;
  if(!token||!phoneId) return res.status(200).json({ok:false,reason:'env missing'});
  try{
    const r=await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',to:'919891773857',type:'text',text:{body:'Namaste Tarun ji, main Priya, Print Well Co se 😊 Bot test chal raha hai, reply aa gaya to bata dijiye.'}})});
    const data=await r.json();
    return res.status(200).json({ok:r.ok,status:r.status,messages:data.messages||null,error:data.error?{code:data.error.code,message:data.error.message,details:data.error.error_data||null}:null});
  }catch(e){ return res.status(200).json({ok:false,reason:String(e)}); }
}
