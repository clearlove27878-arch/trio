// Additional native-tool containment. This is not an OS read sandbox.
import fs from 'node:fs';
import path from 'node:path';
export const name = 'codex-deepseek-workspace-guard';
export const inject = ['tools'];
const inside = (root, target) => { const r=path.relative(root,target); return r==='' || (!r.startsWith('..'+path.sep)&&r!=='..'&&!path.isAbsolute(r)); };
export function checkedNativePath(input, root, {write=false, scope=[], readOnly=false}={}) {
  if(write&&readOnly)throw Error('BRIDGE_READ_ONLY_DENIED: write/edit is disabled in plan mode.');
  if(typeof input!=='string'||!path.isAbsolute(input)||/^[\\/]{2}|[\0\r\n]/.test(input))throw Error('Use an absolute local path inside the authorized workspace.');
  const segments=input.replace(/^[A-Za-z]:[\\/]/,'').split(/[\\/]/);
  if(segments.some(s=>s==='..'||s.includes(':')||/[. ]$/.test(s)))throw Error('Path traversal, ADS and ambiguous Windows paths are disabled.');
  const target=path.resolve(input);
  if(!inside(root,target))throw Error('BRIDGE_WORKSPACE_DENIED: native tools cannot access outside this workspace.');
  const rel=path.relative(root,target).replaceAll('\\','/');
  if(rel.split('/').some(s=>/^(\.git|\.codex|\.ssh|\.credentials(?:\.yaml)?|auth\.json|\.env(?:\..*)?)$/i.test(s)))throw Error('BRIDGE_SENSITIVE_PATH_DENIED');
  let current=root;
  for(const segment of rel.split('/').filter(Boolean)){
    current=path.join(current,segment);
    try{const st=fs.lstatSync(current);if(st.isSymbolicLink()||(!st.isDirectory()&&st.nlink>1))throw Error('BRIDGE_LINK_DENIED');if(!inside(root,fs.realpathSync(current)))throw Error('BRIDGE_WORKSPACE_DENIED');}catch(e){if(e.code==='ENOENT')break;throw e;}
  }
  if(write&&!scope.some(e=>{const base=typeof e==='string'?e:e.path;const isDir=typeof e==='object'&&(e.isDir||e.isDirectory);return rel.toLowerCase()===base.toLowerCase()||(isDir&&rel.toLowerCase().startsWith(base.toLowerCase().replace(/\/$/,'')+'/'));}))throw Error('BRIDGE_SCOPE_DENIED: write/edit is outside allowFiles.');
  return target;
}
export function apply(ctx) {
  const root=fs.realpathSync(process.cwd());
  const readOnly = process.env.BRIDGE_READ_ONLY === '1' || process.env.BRIDGE_MODE === 'plan';
  const scope = readOnly ? [] : JSON.parse(process.env.BRIDGE_FILE_SCOPE||'[]');
  const allowed = readOnly
    ? new Set(['read','glob','grep','todo_write'])
    : new Set(['read','write','edit','glob','grep','pwsh','todo_write','jobs','job_status','job_stop','job_list','job_output','job_kill']);
  ctx.tools.guard(exec=>{
    try{
      const a=exec.arguments||{};
      if(exec.name==='read_image')return 'BRIDGE_VISION_DENIED: the supervising Codex model performs visual interpretation and review.';
      if(exec.name==='read' && /\.(png|jpe?g|gif|webp|avif|bmp|tiff?|heic)$/i.test(a.file_path||''))return 'BRIDGE_VISION_DENIED';
      if(readOnly && ['write','edit','apply_patch','pwsh','jobs','job_status','job_stop','job_list','job_output','job_kill'].includes(exec.name))return 'BRIDGE_READ_ONLY_DENIED: plan mode is strictly read-only; writes and shell commands are disabled.';
      if(!allowed.has(exec.name))return 'BRIDGE_TOOL_DENIED: tool is not enabled for bounded coding tasks.';
      if(a.sandbox_permissions&&!['use_default','default'].includes(a.sandbox_permissions))return 'BRIDGE_ESCALATION_DENIED';
      if(['read','read_image','write','edit'].includes(exec.name))checkedNativePath(a.file_path,root,{write:['write','edit'].includes(exec.name),scope,readOnly});
      if(['grep','glob'].includes(exec.name))checkedNativePath(a.path,root);
      if(exec.name==='pwsh'&&/\bgit\b[^\r\n;&|]*\b(reset|clean|checkout|restore|commit|push)\b/i.test(a.command||''))return 'BRIDGE_DESTRUCTIVE_GIT_DENIED';
    }catch(e){return e.message;}
  });
}
export default {name,inject,apply};
