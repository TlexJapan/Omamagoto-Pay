const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const crypto = require("crypto");
initializeApp();
const db = getFirestore();
const PAYMENT_SECRET = defineSecret("PAYMENT_SECRET");
const REGION = "asia-northeast1";
const TEAM_WEBHOOK = "https://asia-northeast1-team-asahi.cloudfunctions.net/paymentWebhook";
const hmac = value => crypto.createHmac("sha256", PAYMENT_SECRET.value()).update(value).digest("hex");
const safeEqual = (a,b) => { const x=Buffer.from(String(a||""),"hex"),y=Buffer.from(String(b||""),"hex"); return x.length===y.length&&x.length>0&&crypto.timingSafeEqual(x,y); };
function validInvoice(id,amount,expiresAt,token){
 if(typeof id!=="string"||!/^[A-Za-z0-9_-]{10,100}$/.test(id))return false;
 if(!Number.isSafeInteger(amount)||amount<=0||amount>1000000)return false;
 if(!Number.isSafeInteger(expiresAt)||expiresAt<=Date.now()||expiresAt>Date.now()+25*60*60*1000)return false;
 return safeEqual(token,hmac(id+"."+amount+"."+expiresAt));
}
exports.prepareFacilityInvoice=onCall({region:REGION,secrets:[PAYMENT_SECRET]},async request=>{
 if(!request.auth)throw new HttpsError("unauthenticated","おままごとPayにログインしてください。");
 const {invoiceId,amount,expiresAt,token}=request.data||{};
 if(!validInvoice(invoiceId,amount,expiresAt,token))throw new HttpsError("permission-denied","請求情報が正しくないか、有効期限が切れています。");
 const ref=db.collection("facilityInvoices").doc(invoiceId);
 await db.runTransaction(async tx=>{
  const snap=await tx.get(ref);
  if(snap.exists){const old=snap.data();if(old.amount!==amount||old.expiresAt!==expiresAt)throw new HttpsError("already-exists","請求情報が一致しません。");if(old.payerUid&&old.payerUid!==request.auth.uid)throw new HttpsError("permission-denied","この請求は別のアカウントに紐づいています。");if(!old.payerUid)tx.update(ref,{payerUid:request.auth.uid});}
  else tx.set(ref,{invoiceId,amount,expiresAt,payerUid:request.auth.uid,payeeName:"共同会社TEAM ASAHI",facilityName:"施設利用料",status:"unpaid",createdAt:FieldValue.serverTimestamp()});
 });
 const snap=await ref.get();return {amount:snap.data().amount,payeeName:snap.data().payeeName,facilityName:snap.data().facilityName,status:snap.data().status};
});
exports.payFacilityInvoice=onCall({region:REGION},async request=>{
 if(!request.auth)throw new HttpsError("unauthenticated","ログインしてください。");
 const invoiceId=String(request.data&&request.data.invoiceId||"");if(!/^[A-Za-z0-9_-]{10,100}$/.test(invoiceId))throw new HttpsError("invalid-argument","請求番号が正しくありません。");
 const uid=request.auth.uid,invoiceRef=db.collection("facilityInvoices").doc(invoiceId),userRef=db.collection("users").doc(uid),companyRef=db.collection("companyAccounts").doc("teamAsahi"),txRef=db.collection("transactions").doc(),paymentRef=db.collection("facilityPayments").doc(txRef.id);
 return db.runTransaction(async tx=>{
  const inv=await tx.get(invoiceRef);if(!inv.exists)throw new HttpsError("not-found","請求情報が見つかりません。");
  const invoice=inv.data();if(invoice.payerUid!==uid)throw new HttpsError("permission-denied","この請求は別のアカウントのものです。");
  if(invoice.status==="paid")return {alreadyPaid:true,transactionId:invoice.transactionId,amount:invoice.amount};
  if(invoice.status!=="unpaid"||invoice.expiresAt<=Date.now())throw new HttpsError("failed-precondition","この請求は支払いできません。");
  const [us,cs]=await Promise.all([tx.get(userRef),tx.get(companyRef)]);if(!us.exists)throw new HttpsError("failed-precondition","おままごとPayアカウントが見つかりません。");
  const user=us.data(),amount=invoice.amount,companyBalance=cs.exists?cs.data().balance:0;
  if(!Number.isSafeInteger(user.balance)||user.balance<amount)throw new HttpsError("failed-precondition","残高が足りません。");
  if(!Number.isSafeInteger(companyBalance)||companyBalance<0)throw new HttpsError("internal","会社口座の残高情報が正しくありません。");
  tx.update(userRef,{balance:user.balance-amount,lastTransactionId:txRef.id});
  tx.set(companyRef,{name:"共同会社TEAM ASAHI",balance:companyBalance+amount,updatedAt:FieldValue.serverTimestamp()},{merge:true});
  tx.set(txRef,{fromUid:uid,toUid:"team-asahi-company",fromId:user.id||"----",toId:"TEAM",amount,memo:invoice.facilityName+" 利用料",payeeName:"共同会社TEAM ASAHI",facilityPayment:true,invoiceId,createdAt:FieldValue.serverTimestamp()});
  tx.set(paymentRef,{invoiceId,amount,facilityName:invoice.facilityName,payeeName:"共同会社TEAM ASAHI",transactionId:txRef.id,payerUid:uid,status:"paid",paidAt:FieldValue.serverTimestamp()});
  tx.update(invoiceRef,{status:"paid",transactionId:txRef.id,paidAt:FieldValue.serverTimestamp()});
  return {alreadyPaid:false,transactionId:txRef.id,amount};
 });
});
exports.syncFacilityPayment=onDocumentUpdated({document:"facilityInvoices/{invoiceId}",region:REGION,secrets:[PAYMENT_SECRET],retry:true},async event=>{
 const before=event.data.before.data(),after=event.data.after.data();if(!before||!after||before.status==="paid"||after.status!=="paid")return;
 const payload={invoiceId:event.params.invoiceId,amount:after.amount,transactionId:after.transactionId};
 const signature=hmac("paid|"+payload.invoiceId+"|"+payload.amount+"|"+payload.transactionId);
 const response=await fetch(TEAM_WEBHOOK,{method:"POST",headers:{"content-type":"application/json","x-team-payment-signature":signature},body:JSON.stringify(payload)});
 if(!response.ok)throw new Error("TEAM ASAHIへの決済通知に失敗: "+response.status);
});
exports.ensureCompanyAccount = onCall({ region: REGION }, async request => {
  if (!request.auth) throw new HttpsError("unauthenticated", "ログインしてください。");
  const ref = db.collection("companyAccounts").doc("teamAsahi");
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    if (!snap.exists) tx.set(ref, {
      name: "共同会社TEAM ASAHI", balance: 0,
      createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()
    });
  });
  return { ok: true };
});