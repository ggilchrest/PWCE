// Generated from the public PWCE object profile. Keep operation and envelope checks together.
import profile from '../../contracts/object-assistance/bundle-manifest.json' with {type:'json'};
import catalog from '../../contracts/object-assistance/operations.json' with {type:'json'};
import schemas from '../../contracts/object-assistance/schemas.json' with {type:'json'};
function freeze(value){if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}
export const objectBundle=freeze(profile),operations=freeze(catalog.operations),objectCapabilities=freeze(catalog.capabilities),objectSchemas=freeze(schemas);
