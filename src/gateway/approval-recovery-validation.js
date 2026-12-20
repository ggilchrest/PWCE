import requestSchema from '../../contracts/approval-recovery/request.schema.json' with {type:'json'};
import {approvalRecoveryContracts} from './approval-recovery-contracts.js';
const invalid=()=>Object.assign(new Error('approval recovery request does not match its published contract'),{code:'invalid_request'});
import {validateRecoveryRequest} from './recovery-request-validation.js';
export function validateApprovalRecoveryRequest(payload){
 return validateRecoveryRequest(payload,requestSchema,approvalRecoveryContracts.maximumRequestBytes,invalid);
}
