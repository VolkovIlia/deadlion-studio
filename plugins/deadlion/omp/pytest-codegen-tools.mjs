import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdir,open,realpath,writeFile} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';

// Reproduce from official PyPI wheels (wheel SHA256, not the mutable local RECORD):
// datamodel_code_generator-0.56.0-py3-none-any.whl: a0559683fbe90cdf2ce9b6637e3adae3e3a8056a8d0516df581d486e2834ead2
// ruff-0.16.2-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl: ab3d62dde0b19facdd632008cc4827fc28ada7736c6bd35ab6f1050f0bfed53f
// unzip -p "$gen" '*/RECORD' | tr -d '\r' | grep '^datamodel_code_generator/' | LC_ALL=C sort | sha256sum
// unzip -p "$ruff" '*/scripts/ruff' | sha256sum
// unzip -p "$gen" '*/entry_points.txt' (console script datamodel_code_generator.__main__:main).
const entryPoint = 'from datamodel_code_generator.__main__ import main';
const launcher = `#!/venv/bin/python -I\n${entryPoint}\nraise SystemExit(main())\n`;

// Installers synthesize this wrapper, not the wheel. Refuse substitution
// even when local RECORD agrees, and never copy host wrapper code to the guest.
const uvBody = `# -*- coding: utf-8 -*-
import sys
${entryPoint}
if __name__ == "__main__":
    if sys.argv[0].endswith("-script.pyw"):
        sys.argv[0] = sys.argv[0][:-11]
    elif sys.argv[0].endswith(".exe"):
        sys.argv[0] = sys.argv[0][:-4]
    sys.exit(main())
`;
// Exact wrappers emitted by pip/distlib, not arbitrary host code.
const pipBodies = ["# -*- coding: utf-8 -*-\nimport re\nimport sys\nfrom datamodel_code_generator.__main__ import main\nif __name__ == '__main__':\n    sys.argv[0] = re.sub(r'(-script\\.pyw|\\.exe)? 'fc7c04958b31455b53dc9daf2ff2394e722a0abc07562b5a10414c34403f3a2d';
const packageHash = 'eb823c96d2fe8c8ae398431fc0e2253aa7269a163e4a06804aea62fbfffe6f02';
const packageName = 'datamodel_code_generator';
const hash = (bytes,format='hex') => createHash('sha256').update(bytes).digest(format);
const mount = (src,dest) => ['--ro-bind',src,dest];

async function bytes(path, max, executable=false) {
  if (await realpath(path) !== path) throw new Error('Unexpected package tool symlink: '+path);
  const handle = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > max || (executable && !(st.mode & 0o111))) throw new Error('Invalid package tool: '+path);
    return await handle.readFile();
  } finally { await handle.close(); }
}

async function record(site,dist) {
  return (await bytes(join(site,dist+'.dist-info','RECORD'),128<<10)).toString().trimEnd().split(/\r?\n/);
}

async function executable(prefix,name,rows,max) {
  const contents = await bytes(join(prefix,'bin',name),max,true);
  const expected = `../../../bin/${name},sha256=${hash(contents,'base64url')},${contents.length}`;
  if (!rows.includes(expected)) throw new Error('Package RECORD mismatch: '+name);
  return contents;
}

async function freezePackage(rows,site,scratch) {
  const files = rows.filter(row=>row.startsWith(packageName+'/')).sort();
  if (hash(files.join('\n')+'\n') !== packageHash) throw new Error('Unreviewed generator package inventory');
  for (const row of files) {
    const [path,digest,size] = row.split(',');
    const contents = await bytes(join(site,path),Number(size));
    if (contents.length !== Number(size) || 'sha256='+hash(contents,'base64url') !== digest)
      throw new Error('Generator package substitution: '+path);
    const target = join(scratch,path);
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,contents,{flag:'wx',mode:0o400});
  }
}

export async function codegenMounts(python,site,destination,scratch) {
  const prefix = dirname(dirname(python));
  const records = await record(site,packageName+'-0.56.0');
  const installed = await executable(prefix,'datamodel-codegen',records,4096);
  if (!await approvedGeneratorLauncher(installed.toString(),python))
    throw new Error('Unapproved generator entry point or interpreter');
  const ruff = await executable(prefix,'ruff',await record(site,'ruff-0.16.2'),32<<20);
  if (hash(ruff) !== ruffHash) throw new Error('Unapproved Ruff executable');
  await freezePackage(records,site,scratch);
  const cli = join(scratch,'datamodel-codegen'), binary = join(scratch,'ruff');
  await writeFile(cli,launcher,{flag:'wx',mode:0o500});
  await writeFile(binary,ruff,{flag:'wx',mode:0o500});
  return [...mount(join(scratch,packageName),join(destination,packageName)),
    ...mount(cli,'/venv/bin/datamodel-codegen'),...mount(binary,'/venv/bin/ruff')];
}
, '', sys.argv[0])\n    sys.exit(main())\n","# -*- coding: utf-8 -*-\nimport sys\nfrom datamodel_code_generator.__main__ import main\nif __name__ == '__main__':\n    if sys.argv[0].endswith('.exe'):\n        sys.argv[0] = sys.argv[0][:-4]\n    sys.exit(main())\n"];
// Only a versioned alias in the same approved bin resolving to the same binary is valid.
export async function approvedGeneratorLauncher(installed,python) {
  const newline=installed.indexOf('\n');
  const interpreter=installed.slice(2,newline);
  if(!installed.startsWith('#!') || newline<0 || ![uvBody,...pipBodies].includes(installed.slice(newline+1)))return false;
  if(interpreter===python)return true;
  if(dirname(interpreter)!==dirname(python) || !/^python3(?:\.\d+t?)?$/.test(basename(interpreter)))return false;
  try{return await realpath(interpreter)===await realpath(python);}catch{return false;}
}
const ruffHash = 'fc7c04958b31455b53dc9daf2ff2394e722a0abc07562b5a10414c34403f3a2d';
const packageHash = 'eb823c96d2fe8c8ae398431fc0e2253aa7269a163e4a06804aea62fbfffe6f02';
const packageName = 'datamodel_code_generator';
const hash = (bytes,format='hex') => createHash('sha256').update(bytes).digest(format);
const mount = (src,dest) => ['--ro-bind',src,dest];

async function bytes(path, max, executable=false) {
  if (await realpath(path) !== path) throw new Error('Unexpected package tool symlink: '+path);
  const handle = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > max || (executable && !(st.mode & 0o111))) throw new Error('Invalid package tool: '+path);
    return await handle.readFile();
  } finally { await handle.close(); }
}

async function record(site,dist) {
  return (await bytes(join(site,dist+'.dist-info','RECORD'),128<<10)).toString().trimEnd().split(/\r?\n/);
}

async function executable(prefix,name,rows,max) {
  const contents = await bytes(join(prefix,'bin',name),max,true);
  const expected = `../../../bin/${name},sha256=${hash(contents,'base64url')},${contents.length}`;
  if (!rows.includes(expected)) throw new Error('Package RECORD mismatch: '+name);
  return contents;
}

async function freezePackage(rows,site,scratch) {
  const files = rows.filter(row=>row.startsWith(packageName+'/')).sort();
  if (hash(files.join('\n')+'\n') !== packageHash) throw new Error('Unreviewed generator package inventory');
  for (const row of files) {
    const [path,digest,size] = row.split(',');
    const contents = await bytes(join(site,path),Number(size));
    if (contents.length !== Number(size) || 'sha256='+hash(contents,'base64url') !== digest)
      throw new Error('Generator package substitution: '+path);
    const target = join(scratch,path);
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,contents,{flag:'wx',mode:0o400});
  }
}

export async function codegenMounts(python,site,destination,scratch) {
  const prefix = dirname(dirname(python));
  const records = await record(site,packageName+'-0.56.0');
  const installed = await executable(prefix,'datamodel-codegen',records,4096);
  if (installed.toString() !== `#!${python}\n${uvBody}`)
    throw new Error('Unapproved generator entry point or interpreter');
  const ruff = await executable(prefix,'ruff',await record(site,'ruff-0.16.2'),32<<20);
  if (hash(ruff) !== ruffHash) throw new Error('Unapproved Ruff executable');
  await freezePackage(records,site,scratch);
  const cli = join(scratch,'datamodel-codegen'), binary = join(scratch,'ruff');
  await writeFile(cli,launcher,{flag:'wx',mode:0o500});
  await writeFile(binary,ruff,{flag:'wx',mode:0o500});
  return [...mount(join(scratch,packageName),join(destination,packageName)),
    ...mount(cli,'/venv/bin/datamodel-codegen'),...mount(binary,'/venv/bin/ruff')];
}
