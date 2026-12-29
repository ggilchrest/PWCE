import {objectBundle} from '../../src/gateway/object-contracts.js';

// Versioned value carried by a normal Context response. No new operation, authority or identity.
export const profile={
 bundleId:'pwce-person-location.bundle.v1',bundleVersion:'1.0.0',profileId:'pwce-person-location.v1',profileVersion:'1.0.0',
 requires:{bundleId:objectBundle.bundleId,bundleVersion:objectBundle.bundleVersion,bundleDigest:objectBundle.bundleDigest},
 property:'person.currentLocation',purpose:'roomFollowing',maxAgeMs:60000,
 operations:['context.query','watch.create','watch.check','watch.renew','watch.release'],
 confidenceMeaning:'associationProbability',sourceLease:'liveGeneration',requiresProjectionRevision:true
};
const base={profileId:{const:profile.profileId},profileVersion:{const:profile.profileVersion},
 bundleDigest:{type:'string',pattern:'^[0-9a-f]{64}$'}};
const variant=fields=>({type:'object',additionalProperties:false,properties:{...base,...fields},required:Object.keys({...base,...fields})});
const current={state:{const:'qualified'},spaceRef:{type:'string',pattern:'^[a-z0-9][a-z0-9._-]{0,63}$'}};
export const schema={oneOf:[
 variant(current),
 variant({...current,confidence:{type:'number',minimum:0,maximum:1},confidenceMeaning:{const:profile.confidenceMeaning}}),
 variant({state:{enum:['ambiguous','unavailable']}})
]};
export const fixtures={values:[
 {state:'qualified',spaceRef:'hall'},
 {state:'qualified',spaceRef:'shop',confidence:0.91,confidenceMeaning:profile.confidenceMeaning},
 {state:'ambiguous'},{state:'unavailable'}],invalid:[
 {state:'ambiguous',spaceRef:'hall'},{state:'qualified',spaceRef:'hall',confidence:1},
 {state:'qualified',spaceRef:'shop',confidence:1.5,confidenceMeaning:profile.confidenceMeaning},
 {state:'qualified',spaceRef:'shop',confidence:1,confidenceMeaning:'unspecified'}]};
