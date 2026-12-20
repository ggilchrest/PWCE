import {generateActionEvidence} from './lib/generate-action-evidence.mjs';
await generateActionEvidence({kind:'invocation',version:'1.0.1',
 dependencies:[['requiredAdmissionBundle','contracts/action-admission/bundle-manifest.json'],['requiredCapabilityBundle','contracts/capabilities/bundle-manifest.json'],['requiredDispatchBundle','contracts/gateway-dispatch/bundle-manifest.json']],
 embedded:[['OriginalAdmission','contracts/action-admission/evidence.schema.json'],['ProducerResult','contracts/capabilities/light-set-level/result.schema.json']]});
