import core from '../gateway/bundle-manifest.json' with {type:'json'};

export const profile={
 bundleId:'pwce-device-topology.bundle.v1',bundleVersion:'1.0.0',profileId:'pwce-device-topology.v1',profileVersion:'1.0.0',
 requires:{bundleId:core.bundleId,bundleVersion:core.bundleVersion,bundleDigest:core.bundleDigest},
 property:'device.topology',purpose:'physicalInventory',maxAgeMs:30000,operations:['context.query'],
 sourceLease:'liveGeneration',authority:'none',media:'none'
};
const key={type:'string',pattern:'^[a-z0-9][a-z0-9._-]{0,63}$'};
const closed=properties=>({type:'object',additionalProperties:false,properties,required:Object.keys(properties)});
const list=(items,maxItems)=>({type:'array',minItems:1,maxItems,items});
const resource=closed({resourceRef:key,kind:{enum:['microphone','speaker','camera','display']},status:{enum:['ready','unavailable']}});
const node=closed({nodeRef:key,resources:list(resource,8)});
export const schema=closed({profileId:{const:profile.profileId},profileVersion:{const:profile.profileVersion},
 bundleDigest:{type:'string',pattern:'^[a-f0-9]{64}$'},revision:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER},
 nodes:list(node,16)});
export const fixtures={nodes:[{nodeRef:'input',resources:[{resourceRef:'microphone',kind:'microphone',status:'ready'}]},
 {nodeRef:'output',resources:[{resourceRef:'speaker',kind:'speaker',status:'ready'}]},
 {nodeRef:'display',resources:[{resourceRef:'screen',kind:'display',status:'unavailable'}]}]};
