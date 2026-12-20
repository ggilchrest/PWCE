import {generateRecoveryContracts} from './lib/generate-recovery-contracts.mjs';
await generateRecoveryContracts({kind:'admission',schemaNames:['request','response'],
 dependencies:[['requiredGatewayBundle','contracts/gateway/bundle-manifest.json'],['requiredAdmissionBundle','contracts/action-admission/bundle-manifest.json']],
 original:'OriginalAdmission',evidencePath:'contracts/action-admission/evidence.schema.json',exportPrefix:'admission'});
