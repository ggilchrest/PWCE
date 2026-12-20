import {generateRecoveryContracts} from './lib/generate-recovery-contracts.mjs';
await generateRecoveryContracts({kind:'approval',schemaNames:['request','response','evidence'],
 dependencies:[['requiredGatewayBundle','contracts/gateway/bundle-manifest.json'],['requiredDispatchBundle','contracts/gateway-dispatch/bundle-manifest.json']],
 original:'OriginalApproval',evidencePath:'contracts/approval-recovery/evidence.schema.json',exportPrefix:'approval'});
