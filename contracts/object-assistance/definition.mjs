// Authoring source for the optional PWCE object profile. The generated
// files, not this module, are consumed by other repositories.
const closed=(properties,optional=[])=>({type:'object',additionalProperties:false,
 required:Object.keys(properties).filter(k=>!optional.includes(k)),properties});
const one=(...items)=>({oneOf:items});
const any=(...items)=>({anyOf:items});
const array=(items,maxItems=8,minItems=0)=>({type:'array',items,minItems,maxItems,uniqueItems:true});
const word=(type='string',maxLength=128)=>({type,minLength:1,maxLength,pattern:'^[^\\u0000-\\u001F\\u007F]+$'});
const integer=(minimum=1,maximum=Number.MAX_SAFE_INTEGER)=>({type:'integer',minimum,maximum});
const bool={type:'boolean'},iso={type:'string',format:'date-time',maxLength:35},uuid={type:'string',format:'uuid'};
const digest={type:'string',pattern:'^[0-9a-f]{64}$'};
const choice=(...values)=>({type:'string',enum:values});
const key={type:'string',pattern:'^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$'};
const opaque=kind=>({type:'string',pattern:'^pwce:'+kind+':[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'});
const optional=value=>any(value,{type:'null'});
const label=word('string',80),notes=array(word('string',180),8);
const itemRef=opaque('item'),watchRef=opaque('watch'),mediaRef=opaque('frame');
const mediaPurpose=choice('enrollment','identification');
const capabilities={
 'camera.captureFrame':{effect:'capture',approval:'exact',offline:'unavailable',reconcile:'statusOnly',retention:'ephemeral'},
 'vision.identifySubject':{effect:'interpretation',approval:'exact',offline:'unavailable',reconcile:'statusOnly',retention:'ephemeral'},
 'world.enrollItem':{effect:'enrollment',approval:'exact',offline:'unavailable',reconcile:'originalIdentity',retention:'physicalObservation'},
 'world.searchForObject':{effect:'search',approval:'exact',offline:'reportCoverage',reconcile:'statusOnly',retention:'resultOnly'}
};
const capability=choice(...Object.keys(capabilities));
const grant=choice('context.watch','item.lookup',...Object.keys(capabilities));
const descriptor=closed({siteRef:key,sourceRef:key,spaceRef:key,resourceRef:key,topologyRevision:integer(),sourceRevision:integer(),
 status:choice('available','offline','busy','denied')});
const selection=closed({siteRef:key,itemRef,label,revision:integer()});
const sighting=closed({siteRef:key,spaceRef:key,sourceRef:key,evidenceRef:key,occurredAt:iso,recordedAt:iso,
 basis:choice('observed','humanCorrected','derived'),uncertainty:choice('reported','unconfirmed','conflicting')});
const candidate=closed({itemRef,label,score:{type:'number',minimum:0,maximum:1},evidenceRefs:array(key,4,1)});
const findings=closed({candidates:array(candidate),providerRef:key,disclosure:choice('localOnly'),scoreMeaning:word('string',120),
 uncertainty:choice('noneDetected','candidate','ambiguous'),coverage:array(key),limitations:notes});
const use=closed({classification:{const:'private'},recipientRef:key,retention:{const:'ephemeral'}});
const lease=closed({resourceRef:key,topologyRevision:integer(),sourceRevision:integer()});
const selectors=closed({externalEntityId:key,property:key,maxAgeMs:integer(1,600000),
 purpose:choice('currentReading','roomFollowing')});
const watched=closed({watchRef,selectorRevision:digest,ownerBinding:digest,expiresAt:iso,purpose:selectors.properties.purpose,
 state:choice('active','invalidated','released'),remainingEvents:integer(0,64)});
const frame=closed({mediaRef,siteRef:key,sourceRef:key,spaceRef:key,purpose:mediaPurpose,use,ownerBinding:digest,
 acquiredAt:iso,expiresAt:iso,integrity:digest,limitations:notes});
const inputs={
 'camera.captureFrame':closed({sourceRef:key,spaceRef:key,lease,purpose:mediaPurpose,use,durationMs:integer(100,5000),frameBudget:{const:1}}),
 'vision.identifySubject':closed({mediaRef,purpose:{const:'identification'},use}),
 'world.enrollItem':closed({label,itemRef:optional(itemRef),expectedRevision:integer(0),basis:one(
  closed({mediaRef,purpose:{const:'enrollment'},use}),closed({evidenceRef:key})),
  createDistinct:bool}),
 'world.searchForObject':closed({itemRef,revision:integer(),siteRefs:array(key,4,1),spaceRefs:array(key,8,1),
  sourceRefs:array(key,8,1),maxAgeMs:integer(1,60000),durationMs:integer(100,20000),sourceBudget:integer(1,8),
  frameBudget:integer(1,24),use})
};
const proposed=one(...Object.entries(inputs).map(([capability,parameters])=>closed({capability:{const:capability},parameters})));
const effectInput=closed({actionRef:uuid,snapshotRef:uuid,snapshotDigest:digest,effect:proposed});
const review=closed({actionRef:uuid,reviewRef:uuid,snapshotRef:uuid,snapshotDigest:digest,requestDigest:digest,
 capability,grantRevision:integer(),expiresAt:iso,targets:array(descriptor,8),candidates:array(selection),
 disposition:choice('approvalRequired','clarify')});
const coverage=closed({siteRef:key,spaceRef:key,sourceRef:key,state:choice('searched','unavailable','excluded'),
 reason:choice('measured','budget','offline','busy','denied','scope','expired','stale','provider','cancelled','completed'),
 frames:integer(0,24)});
const outcome=choice('found','ambiguous','notDetected','unavailable','timedOut','outcomeUnknown');
const search=closed({outcome,coverage:array(coverage,8),candidates:array(candidate),providerRef:key,
 disclosure:{const:'localOnly'},scoreMeaning:word('string',120),terminatedAt:iso,limitations:notes});
const enrolled=closed({item:selection,sighting});
const outputs={
 'camera.captureFrame':frame,'vision.identifySubject':findings,'world.enrollItem':enrolled,'world.searchForObject':search
};
const effectResult=one(...Object.entries(outputs).map(([capability,result])=>closed({capability:{const:capability},result})));
const receipt=closed({actionRef:uuid,capability,requestDigest:digest,state:choice('running','completed','cancelled','timedOut','unavailable','outcomeUnknown'),
 approvalRef:uuid,progress:closed({frames:integer(0,24),sources:integer(0,8)}),
 reason:choice('started','complete','declined','cancelled','expired','interrupted','accessChanged','providerUnavailable','sourceUnavailable','unconfirmed'),
 startedAt:iso,endedAt:optional(iso),output:optional(effectResult)});
const snapshot=closed({snapshotRef:uuid,snapshotDigest:digest,expiresAt:iso,grantRevision:integer(),permitted:array(grant,6),
 sources:array(descriptor,32),recipientRef:key,ownerBinding:digest,profileRef:key});
const lookup=closed({siteRef:key,itemRef,revision:integer(),state:choice('current','lastKnown','conflicted','unavailable'),
 evaluatedAt:iso,validUntil:iso,sightings:array(sighting),limitations:notes});
const definitions={
 'capabilities.snapshot':[closed({}),snapshot,'read'],
 'item.match':[closed({label}),closed({candidates:array(selection),more:bool}),'read'],
 'item.locate':[closed({itemRef,maxAgeMs:integer(1,86400000)}),lookup,'read'],
 'watch.create':[closed({selector:selectors,lifetimeMs:integer(250,60000),eventBudget:integer(1,64)}),watched,'register'],
 'watch.check':[closed({watchRef,selectorRevision:digest}),watched,'read'],
 'watch.renew':[closed({watchRef,selectorRevision:digest,lifetimeMs:integer(250,60000)}),watched,'register'],
 'watch.release':[closed({watchRef}),closed({watchRef,state:{const:'released'}}),'release'],
 'media.check':[closed({mediaRef,purpose:mediaPurpose,use}),frame,'read'],
 'media.release':[closed({mediaRef}),closed({mediaRef,state:{const:'released'}}),'release'],
 'effect.propose':[effectInput,review,'review'],
 'effect.decline':[closed({actionRef:uuid,reviewRef:uuid,requestDigest:digest}),closed({actionRef:uuid,state:{const:'declined'}}),'release'],
 'effect.dispatch':[closed({actionRef:uuid,reviewRef:uuid,requestDigest:digest,approvalRef:uuid,approvedBy:key}),receipt,'effect'],
 'effect.status':[closed({actionRef:uuid,requestDigest:digest}),receipt,'read'],
 'effect.cancel':[closed({actionRef:uuid,requestDigest:digest}),receipt,'release']
};
const id=name=>({$schema:'https://json-schema.org/draft/2020-12/schema',$id:'https://pwce.local/contracts/objects/'+name+'-1.0.1.json'});
const name='pwce-object-assistance.v1';
export const profile={
 profileId:name,profileVersion:'1.0.1',bundleId:'pwce-object-assistance.bundle.v1',bundleVersion:'1.0.1',
 requires:{bundleId:'pwce-agent-gateway.bundle.v1',bundleDigest:'32c555ba675b61b4c1ec82245e314a8f6ca537484defbeb48b9fe1b6bdf4e2e2'},
 routes:{bundle:'/gateway/v1/objects/bundle',request:'/gateway/v1/objects',dispatch:'/gateway/v1/objects/dispatch'},
 authentication:{agentBearerRequired:true,authorityContextRequired:true,contractHeader:'X-PWCE-Object-Contract',
   dispatcherHeader:'X-PWCE-Dispatcher-Token',separateDispatcher:true,browserDispatch:false},
 maximumRequestBytes:16384,maximumResponseBytes:65536,maximumWatches:16,maximumTemporaryFrames:8,
 maximumMediaLifetimeMs:30000,maximumFrameBytes:2097152,maximumReviewMs:30000,
 semantics:{
  default:'Disabled. Use an explicitly configured integration and the current private principal, Assistant, single participant, endpoint, audience, World, environment and site.',
  digest:'Use SHA-256 over UTF-8 JSON with recursively sorted UTF-16 object keys, original array order and JSON.stringify primitives. The snapshot digest omits only snapshotDigest. The request digest covers [ownerBinding, proposalInput, targets, candidates, disposition]. The producer separately compares the original evidence before admission and at enrollment commit.',
  viewer:'Opaque references require current authorization. A watch is only a hint to repeat an authorized read. No image, path or token is returned.',
  identity:'Approval must match the original scope, snapshot and action digest. Use the trusted dispatcher once and check the original action after uncertainty.',
  interpretation:'A visual candidate is unconfirmed. It cannot authenticate a person or select a memory owner. Interpret locally only for the declared purpose.',
  search:'Search only permitted spaces and sources within the approved budgets. A missed detection never proves absence.'
 }
};
const operation=choice(...Object.keys(definitions));
const common={profileId:{const:name},profileVersion:{const:profile.profileVersion},requestId:uuid,operation,worldRef:key,
 executionEnvironmentRef:{const:'normal'},siteRef:key,authorityContextRef:key,assistantRef:key,endpointRef:key,
 participantRefs:array(key,1,1),audienceRef:key};
export const schemas={
 request:{...id('request'),...closed({...common,deadline:iso,input:{type:'object'}})},
 response:{...id('response'),...closed({...common,evaluatedAt:iso,result:{type:'object'}})}
};
export const catalog={operations:{},capabilities:{}};
for(const [op,[input,result,kind]] of Object.entries(definitions)){
 const entry={kind,transport:kind==='effect'?'trusted':'agent',input:op+'.input',result:op+'.result'};
 catalog.operations[op]=entry;
 for(const [field,value] of Object.entries({input,result}))schemas[entry[field]]={...id(entry[field]),...value};
}
for(const [capability,descriptor] of Object.entries(capabilities)){
 const entry={...descriptor,version:'1.0.0',input:capability+'.parameters',result:capability+'.output',
   idempotency:'actionRef',grant:'explicit',availability:'selectedProfile'};
 catalog.capabilities[capability]=entry;
 schemas[entry.input]={...id(entry.input),...inputs[capability]};
 schemas[entry.result]={...id(entry.result),...outputs[capability]};
}

const stamp='2027-01-07T21:55:00.000Z';
const uid='ff111111-1111-4111-8111-111111111111',hash='1'.repeat(64);
const siteRef='home.one',spaceRef='shop',sourceRef='cam.fixture',resourceRef='fixture.input',recipientRef='provider.fixture';
const proposedItem={itemRef:'pwce:item:'+uid,label:'blue caliper',siteRef,revision:1};
const source={siteRef,sourceRef,spaceRef,resourceRef,sourceRevision:1,topologyRevision:1,status:'available'};
const selected={snapshotRef:uid,snapshotDigest:hash};
const watch={watchRef:'pwce:watch:'+uid,selectorRevision:hash};
const watching={...watch,ownerBinding:hash,expiresAt:stamp,purpose:'currentReading',state:'active',remainingEvents:4};
const approvedUse={classification:'private',recipientRef,retention:'ephemeral'};
const frameRequest={sourceRef,spaceRef,lease:{resourceRef,sourceRevision:1,topologyRevision:1},purpose:'enrollment',
 use:approvedUse,durationMs:1000,frameBudget:1};
const read={mediaRef:'pwce:frame:'+uid,purpose:'enrollment',use:approvedUse};
const approvedFrame={...read,siteRef,sourceRef,spaceRef,ownerBinding:hash,acquiredAt:'2027-01-07T21:54:45.000Z',expiresAt:stamp,
 integrity:hash,limitations:['Generated frame only.']};
const decision={actionRef:uid,reviewRef:uid,requestDigest:hash};
const effect={capability:'camera.captureFrame',parameters:frameRequest};
const status={actionRef:uid,requestDigest:hash};
const saved={...status,capability:effect.capability,state:'completed',approvalRef:uid,progress:{frames:1,sources:1},reason:'complete',
 startedAt:'2027-01-07T21:54:44.000Z',endedAt:'2027-01-07T21:54:45.000Z',output:{capability:effect.capability,result:approvedFrame}};
const cases={
 'capabilities.snapshot':[{}, {...selected,expiresAt:stamp,grantRevision:1,permitted:Object.keys(capabilities),sources:[source],
   recipientRef,ownerBinding:hash,profileRef:'fixture.local'}],
 'item.match':[{label:'blue caliper'},{candidates:[proposedItem],more:false}],
 'item.locate':[{itemRef:proposedItem.itemRef,maxAgeMs:60000},{siteRef,itemRef:proposedItem.itemRef,revision:1,
  state:'lastKnown',evaluatedAt:stamp,validUntil:stamp,sightings:[{siteRef,spaceRef,sourceRef,evidenceRef:uid,
    occurredAt:'2027-01-06T10:20:00.000Z',recordedAt:'2027-01-06T10:20:01.000Z',basis:'observed',uncertainty:'unconfirmed'}],
  limitations:['Historical sighting only.']}],
 'watch.create':[{selector:{externalEntityId:'sensor.fixture',property:'state',maxAgeMs:60000,purpose:'currentReading'},
   lifetimeMs:30000,eventBudget:4},watching],
 'watch.check':[watch,watching],
 'watch.renew':[{...watch,lifetimeMs:30000},watching],
 'watch.release':[{watchRef:watch.watchRef},{watchRef:watch.watchRef,state:'released'}],
 'media.check':[read,approvedFrame],
 'media.release':[{mediaRef:read.mediaRef},{mediaRef:read.mediaRef,state:'released'}],
 'effect.propose':[{actionRef:uid,...selected,effect},{...decision,...selected,capability:effect.capability,
  grantRevision:1,expiresAt:stamp,targets:[source],candidates:[],disposition:'approvalRequired'}],
 'effect.decline':[decision,{actionRef:uid,state:'declined'}],
 'effect.dispatch':[{...decision,approvedBy:'owner.fixture',approvalRef:uid},saved],
 'effect.status':[status,saved],
 'effect.cancel':[status,{...saved,state:'cancelled',output:null,reason:'cancelled'}]
};
const parameters={
 'camera.captureFrame':frameRequest,
 'vision.identifySubject':{...read,purpose:'identification'},
 'world.enrollItem':{itemRef:null,label:proposedItem.label,expectedRevision:0,createDistinct:false,basis:read},
 'world.searchForObject':{itemRef:proposedItem.itemRef,revision:1,siteRefs:[siteRef],spaceRefs:[spaceRef],sourceRefs:[sourceRef],
  maxAgeMs:2000,durationMs:3000,sourceBudget:1,frameBudget:2,use:approvedUse}
};
export const fixtures={
 source:'synthetic-only',cases:Object.fromEntries(Object.entries(cases).map(([op,[input,result]])=>[op,{input,result}])),parameters,
 refusals:[
 {operation:'effect.propose',input:{...cases['effect.propose'][0],effect:{...effect,parameters:{...frameRequest,frameBudget:0}}}},
 {operation:'watch.create',input:{...cases['watch.create'][0],eventBudget:65}},
 {operation:'media.check',input:{...read,purpose:'authentication'}},
 {operation:'effect.dispatch',input:{...decision,approval:true}},
 {operation:'item.locate',input:{...cases['item.locate'][0],capture:true}}
 ]
};
