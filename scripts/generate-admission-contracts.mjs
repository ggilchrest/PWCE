import {generateActionEvidence} from './lib/generate-action-evidence.mjs';
await generateActionEvidence({kind:'admission',version:'1.0.0',orderedDependencies:true,logVersion:true,
 dependencies:[['requiredDispatchBundle','contracts/gateway-dispatch/bundle-manifest.json'],['requiredCapabilityBundle','contracts/capabilities/bundle-manifest.json']]});
