// SPDX-License-Identifier: Apache-2.0
// PWCE-owned disposable synthetic incident fixture. No physical recorder is supplied.
import {writeFile,mkdir,rm,realpath,lstat,open} from 'node:fs/promises';
import {constants,existsSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {StateStore,emptyState} from './src/runtime/state-store.js';
import {RecordingPolicyService} from './src/incidents/recording-policy.js';
import {IncidentService} from './src/incidents/incident-service.js';
import {createRecordingStudio} from './recording-studio.mjs';

const siteRef='site.synthetic.review',sourceRef='source.synthetic.review',zoneRef='zone.synthetic.review';
const kind='synthetic-incident-review',quotaBytes=32*1024*1024;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const settings={siteRef,sourceRef,zoneRef,label:'SYNTHETIC review — no camera',cameraResourceRef:'synthetic.review/input',eventClasses:['synthetic.full','synthetic.partial','synthetic.failed','synthetic.expired'],quotaBytes,expectedRevision:0};
async function safeDirectory(directory) {
  if(typeof directory!=='string'||!directory)throw Error('Review directory is required.');
  const target=resolve(directory),parent=await realpath(dirname(target));
  if(parent!==dirname(target))throw Error('Review parent must be canonical.');
  for(let p=parent;;p=dirname(p)){if(existsSync(join(p,'.git')))throw Error('Review custody must be outside Git.');if(p===dirname(p))break;}
  if(existsSync(target)&&(await lstat(target)).isSymbolicLink())throw Error('Review directory cannot be a symlink.');
  return target;
}
async function prepare(directory,generateClip) {
  await mkdir(directory,{mode:0o700}); // Never replace an existing review or user data.
  let incidents,clip;
  try {
    const credentials={username:'synthetic-review',password:randomBytes(24).toString('base64url'),recoveryCodes:[randomBytes(24).toString('base64url')]};
    await writeFile(join(directory,'sign-in.json'),JSON.stringify(credentials,null,2)+'\n',{mode:0o600,flag:'wx'});
    const state=emptyState();state.sites[siteRef]={siteRef,name:'SYNTHETIC REVIEW — no physical camera'};state.sources[sourceRef]={siteRef,sourceRef,status:'configured'};
    const store=new StateStore({backend:'json',path:join(directory,'world.json'),state});await store.save();
    const policies=new RecordingPolicyService({store});await policies.save({input:settings,currentAuthority:()=>({principalRef:'synthetic.preparation',siteRefs:[siteRef]})});
    clip=await generateClip();
    if(clip?.mime!=='video/mp4'||clip.durationSeconds!==90||!Buffer.isBuffer(clip.bytes)||clip.bytes.length<12||clip.bytes.length>8*1024*1024||clip.bytes.toString('ascii',4,8)!=='ftyp')throw Error('Generated review clip is invalid.');
    let now=Date.now()-2*86400000,mode='full';const current=Date.now();
    const zone={...settings,enabled:true,observationAuthorized:true,recordingAuthorized:true,policy:{preRollSeconds:30,postRollSeconds:60,maxSegmentSeconds:300,retentionDays:1}};
    incidents=new IncidentService({directory:join(directory,'incidents'),zones:[zone],quotaBytes,now:()=>now,automatic:false,recorder:{async retain({from,to}) {
      if(mode==='failed')throw Error('Deliberate synthetic recorder outage.');
      return {bytes:Buffer.from(clip.bytes),mime:clip.mime,actualStart:mode==='partial'?new Date(Date.parse(from)+30000).toISOString():from,actualEnd:to};
    }}});
    const ids={};
    const seed=async(name,summary)=>{
      mode=name;const incident=incidents.trigger({eventRef:'synthetic.event.'+name,siteRef,zoneRef,eventClass:'synthetic.'+name,occurredAt:new Date(now).toISOString(),summary:'SYNTHETIC REVIEW — no camera. '+summary});
      now+=60000;await incidents.tick();ids[name]=incident.evidenceRef;
    };
    await seed('expired','Expired generated clip. Media must be unavailable.');
    now=current-240000;incidents.expire();
    // Keep active examples for 30 days. This changes future enrollment only.
    zone.policy.retentionDays=30;incidents.configureZones([zone]);
    await seed('full','Generated 90-second moving-shape clip, silent. No physical capture.');
    zone.policy.preRollSeconds=60;incidents.configureZones([zone]);
    await seed('partial','This generated clip covers 90 of the requested 120 seconds. It starts late.');
    await seed('failed','Deliberate recorder outage. Retry remains unavailable with capture disabled.');
    const sha256=hash(clip.bytes);clip.bytes.fill(0);incidents.close();incidents=null;
    await writeFile(join(directory,'review.json'),JSON.stringify({kind,version:1,createdAt:new Date().toISOString(),siteRef,sourceRef,zoneRef,incidents:ids,media:{sha256,mime:'video/mp4',durationSeconds:90},physicalCapture:false},null,2)+'\n',{mode:0o600,flag:'wx'});
  }catch(error){incidents?.close();await rm(directory,{recursive:true,force:true});throw error;}
  finally{clip?.bytes?.fill?.(0);}
}

async function fixtureMetadata(directory, name) {
  const file = join(directory, name);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) {
      throw new Error('Invalid synthetic review metadata');
    }
    const buffer = Buffer.alloc(16385);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new Error('Synthetic review metadata changed while reading');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** The caller supplies a synthetic clip. Only this fixture's own directory can
 * be opened again. The returned Studio is stopped and capture stays disabled.
 */
export async function createSyntheticIncidentReview({ directory, generateClip } = {}) {
  directory = await safeDirectory(directory);
  if (!existsSync(directory)) {
    if (typeof generateClip !== 'function') throw new TypeError('A synthetic clip generator is required');
    await prepare(directory, generateClip);
  }
  const marker = await fixtureMetadata(directory, 'review.json');
  if (marker.kind !== kind || marker.version !== 1 || marker.siteRef !== siteRef ||
      marker.sourceRef !== sourceRef || marker.zoneRef !== zoneRef || marker.physicalCapture !== false) {
    throw new Error('Directory is not a synthetic incident review');
  }
  const credentials = await fixtureMetadata(directory, 'sign-in.json');
  if (credentials.username !== 'synthetic-review' || typeof credentials.password !== 'string' ||
      !Array.isArray(credentials.recoveryCodes) || credentials.recoveryCodes.length !== 1 ||
      ![credentials.password, ...credentials.recoveryCodes].every(value => /^[a-zA-Z0-9_-]{32}$/.test(value))) {
    throw new Error('Invalid synthetic review credentials');
  }
  const store = new StateStore({ backend: 'json', path: join(directory, 'world.json') });
  const disabledHost = {
    async start() {},
    async close() {},
    async retain() { throw new Error('Synthetic review does not open capture'); },
    status() { return { enabled: false, policyAvailable: true, zones: [] }; }
  };
  const studio = await createRecordingStudio({
    store, directory: join(directory, 'incidents'), quotaBytes, automatic: false,
    connectRecorder: () => disabledHost,
    service: {siteRefs:[siteRef],siteRef,entityId:'synthetic.review'},
    incidentMediaPrincipals: ['principal.studio'],
    env: {
      PWCE_STUDIO_USERNAME: credentials.username,
      PWCE_STUDIO_PASSWORD: credentials.password,
      PWCE_STUDIO_RECOVERY_CODES: credentials.recoveryCodes.join(','),
      PWCE_STUDIO_LIVE_EVENTS: 'false',
      PWCE_STUDIO_SYNC_ON_START: 'false',
      PWCE_ENABLE_LIVE_EFFECTS: 'false'
    }
  });

  let started = false;
  let closed = false;
  const close = () => {
    closed = true;
    return studio.close();
  };
  return {
    directory, marker, studio, close,
    async start({ port = 0 } = {}) {
      if (closed || started || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('Review start configuration invalid');
      }
      started = true;
      const address = await studio.start({ port });
      return {
        mode: kind, base: 'http://127.0.0.1:' + address.port,
        credentialsFile: join(directory, 'sign-in.json'), physicalCapture: false, worldEffects: false
      };
    }
  };
}
