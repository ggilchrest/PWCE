import {createHmac,randomBytes} from 'node:crypto';

// A revision is a comparison value. It grants no access. Recompute it from
// the authenticated request and current custody rather than accepting a
// cached permission or retaining a second copy of the reviewed material.
export function createIncidentReviewCheck() {
  const key=randomBytes(32);
  return function currentView({identity,cookie,siteRef,mediaPrincipals,incidents}) {
    const {items,validForMs}=incidents.reviewWindow(siteRef);
    const mediaAllowed=mediaPrincipals.includes(identity.principalRef);
    const sessionMs=identity.expiresAt===null?Infinity:Date.parse(identity.expiresAt)-Date.now();
    const revision=createHmac('sha256',key).update(JSON.stringify([
      identity.transport,identity.transport==='local_session'?cookie:null,
      siteRef,identity.principalRef,identity.siteRefs,identity.expiresAt,mediaAllowed,items
    ])).digest('hex');
    return {incidents:items,review:{revision,mediaAllowed,validForMs:Math.max(0,Math.min(sessionMs,validForMs))}};
  };
}
