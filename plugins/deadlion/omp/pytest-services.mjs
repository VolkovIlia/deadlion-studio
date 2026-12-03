import {randomUUID} from 'node:crypto';
import {chmod,readFile,mkdtemp,rm,stat} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {execute} from './process.mjs';

// Read image identities only. Never run compose or honour its mounts, ports,
// command, environment, credentials or initialization scripts.
const manifests=['compose.test.yml','docker-compose.test.yml','deployment/docker-compose.test.yml'];
const trusted=/^docker\.io\/(pgvector\/pgvector|library\/postgres|library\/redis)(?::[\w.-]+)?@(sha256:[0-9a-f]{64})$/;
const sockets='/run/deadlion-services';
const databaseUrl='postgresql://deadlion@/deadlion?host='+sockets;
const redisUrl='unix://'+sockets+'/redis.sock?db=0';

export async function testImages(root){
  for(const file of manifests){
    const path=join(root,file);
    const meta=await stat(path).catch(error=>{if(error.code!=='ENOENT')throw error;});
    if(!meta)continue;
    if(meta.size>256*1024)throw new Error('Test service manifest too large');
    const images={};
    for(const m of (await readFile(path,'utf8')).matchAll(/^\s*image:\s*([^\s#]+)\s*(?:#.*)?$/gm)){
      const ref=m[1].replace(/^(['"])(.*)\1$/,'$2'), match=trusted.exec(ref);
      if(!match){if(/(?:^|\/)(?:pgvector|postgres|redis)(?:[:@]|$)/.test(ref))throw new Error('Test service needs an approved Docker Hub identity pinned by digest');continue;}
      const key=match[1]==='library/redis'?'redis':'postgres';
      if(images[key])throw new Error('Ambiguous test service: '+key);
      images[key]=`docker.io/${match[1]}@${match[2]}`;
    }
    return images;
  }
  return {};
}

const pgEnv=['-e','PGDATA=/var/lib/postgresql/data/cluster','-e','POSTGRES_USER=deadlion','-e','POSTGRES_DB=deadlion','-e','POSTGRES_HOST_AUTH_METHOD=trust'];
function argsFor(kind,image){
  if(kind==='redis')return ['--user','redis',image,'redis-server','--port','0','--unixsocket',sockets+'/redis.sock','--unixsocketperm','777','--save','','--databases','64'];
  return ['--user','postgres','--tmpfs','/var/lib/postgresql/data:rw,size=256m,mode=1777','--tmpfs','/var/run/postgresql:rw,size=2m,mode=1777',...pgEnv,image,
    'postgres','-c','listen_addresses=','-c','unix_socket_directories=/var/run/postgresql,'+sockets,'-c','fsync=off','-c','max_locks_per_transaction=512'];
}

async function start(kind,image,dir,options,ids){
  const name='deadlion-test-'+randomUUID(), limit=Math.min(600,Math.ceil(options.timeout/1000));
  const base=['--rm','--name',name,'--pull=never','--network=none','--cap-drop=ALL','--security-opt=no-new-privileges','--image-volume=ignore',
    '--read-only','--cpus=1','--memory=448m','--memory-swap=448m','--pids-limit=96','--timeout='+limit,'--log-driver=none','--volume',dir+':'+sockets+':rw,z'];
  ids.push(name);
  const ready=await execute(['podman','--remote=false','run','-d',...base,...argsFor(kind,image)],options);
  if(ready.code!==0)throw new Error(`Private ${kind} start failed: `+ready.stderr.slice(-1600));
  const extension=image.startsWith('docker.io/pgvector/')?'CREATE EXTENSION IF NOT EXISTS vector; ':'';
  const probe=kind==='redis'?['redis-cli','-s',sockets+'/redis.sock','ping']:
    ['sh','-ec','test \"$(cat /proc/1/comm)\" = postgres && exec \"$@\"','probe','psql','-h',sockets,'-U','deadlion','-d','deadlion','-v','ON_ERROR_STOP=1','-c',extension+'CREATE EXTENSION IF NOT EXISTS pgcrypto'];
  const end=Date.now()+Math.min(options.timeout,20000);
  let last;
  do {
    last=await execute(['podman','--remote=false','exec',name,...probe],{...options,timeout:Math.min(5000,end-Date.now())});
    if(last.code===0)return;
    if(/no container|not running/i.test(last.stderr))break;
    await delay(200,undefined,{signal:options.signal});
  } while(Date.now()<end);
  throw new Error(`Private ${kind} not ready: `+last.stderr.slice(-1000));
}

export async function withTestServices(images,work,options,run){
  if(!Object.keys(images).length)return run();
  const dir=await mkdtemp(join(dirname(work),'sockets-')), ids=[];
  try {
    // The scratch parent is mode 0700. Only this trial's unprivileged service users write here.
    await chmod(dir,0o777);
    for(const [kind,image] of Object.entries(images))await start(kind,image,dir,options(),ids);
    return await run({sockets:dir,...(images.postgres&&{databaseUrl}),...(images.redis&&{redisUrl})});
  } finally {
    try {
      if(ids.length){const cleaned=await execute(['podman','--remote=false','rm','--force','--ignore',...ids],{timeout:15000});
        if(cleaned.code!==0)throw new Error('Private service cleanup failed: '+cleaned.stderr.slice(-500));}
    } finally {await rm(dir,{recursive:true,force:true});}
  }
}
