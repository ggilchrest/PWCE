import {createIncidentBackup,restoreIncidentBackup} from '../src/incidents/recovery.js';
const [operation,source,...args]=process.argv.slice(2);
if(['snapshot','paired-snapshot'].includes(operation)&&args.length===1)
 console.log(JSON.stringify(await createIncidentBackup(source,args[0],{paired:operation==='paired-snapshot'})));
else if(operation==='restore'&&args.length===2)console.log(JSON.stringify(await restoreIncidentBackup(source,args[0],args[1])));
else throw Error('Use snapshot SOURCE NEW_DESTINATION, or restore SNAPSHOT CURRENT_CUSTODY NEW_DESTINATION');
