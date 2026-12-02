import {lstat} from 'node:fs/promises';
import {join} from 'node:path';

export async function validateArtifactTargets(entry,current,tree,required=false){
  if(entry.type!=='artifact')return;
  for(const path of entry.scope){
    if(path==='.' || path.split('/').includes('.git'))throw new Error('Expected an exact project artifact path: '+path);
    const exists=await regularPath(current.root,path);
    if(exists && Number.isInteger(tree.files[path]?.[1]?.[0]))continue;
    if(exists || required || !entry.milestones?.every(id=>current.steps[id]?.scope.includes(path)))
      throw new Error('Catalog artifact unavailable in the verified checkout: '+path);
  }
}

// A prospective output may have absent parents, but never an existing symlink,
// directory target, special file, or non-directory parent.
async function regularPath(root,path){
  const parts=path.split('/');
  let parent=root;
  for(const [i,part] of parts.entries()){
    parent=join(parent,part);
    let info;
    try {info=await lstat(parent);}
    catch(error){if(error.code==='ENOENT')return false;throw error;}
    if(i===parts.length-1 ? !info.isFile() : !info.isDirectory())
      throw new Error('Catalog artifact is not an exact regular checkout path: '+path);
  }
  return true;
}
