export default async function handler(req,res){
  const token=process.env.WHATSAPP_TOKEN; const phoneId=process.env.PHONE_NUMBER_ID;
  if(!token||!phoneId) return res.status(200).json({ok:false,reason:'env missing',hasToken:!!token,hasPhoneId:!!phoneId});
  try{
    const r=await fetch(`https://graph.facebook.com/v21.0/${phoneId}`,{headers:{Authorization:`Bearer ${token}`}});
    const data=await r.json();
    return res.status(200).json({ok:r.ok,status:r.status,display:data.display_phone_number||null,verified_name:data.verified_name||null,error:data.error?{code:data.error.code,message:data.error.message}:null});
  }catch(e){ return res.status(200).json({ok:false,reason:String(e)}); }
}
