import requestSchema from '../../contracts/admission-recovery/request.schema.json' with {type:'json'};
import {admissionRecoveryContracts} from './admission-recovery-contracts.js';
const invalid=()=>Object.assign(new Error('admission recovery request does not match its published contract'),{code:'invalid_request'});
import {validateRecoveryRequest} from './recovery-request-validation.js';
export function validateAdmissionRecoveryRequest(payload){
 return validateRecoveryRequest(payload,requestSchema,admissionRecoveryContracts.maximumRequestBytes,invalid);
}
