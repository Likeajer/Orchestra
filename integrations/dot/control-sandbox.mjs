import {execFile} from 'node:child_process';
import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,parse,relative} from 'node:path';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';

const execute=promisify(execFile);
const helper=fileURLToPath(new URL('./control-sandbox.py',import.meta.url));
import {python,sandboxEnv} from './control-local.mjs';
const templates=new Set(['node-test']);
const maxOutput=32768;
const refused=output=>({passed:false,exitCode:null,output});

// The caller supplies only a locally registered project directory and a fixed template.
// Python copies and validates the tree again, then launches only the pinned MXC helper.
export async function runTests(workspace,template){
  if(!templates.has(template))return refused('UNSUPPORTED_TEST_TEMPLATE');
  if(typeof workspace!=='string'||workspace.length>4096||!isAbsolute(workspace)||workspace.includes('\0'))return refused('INVALID_PROJECT');
  try{
    const directory=await realpath(workspace);
    if(relative(workspace,directory)!==''||relative(directory,parse(directory).root)===''||!(await lstat(workspace)).isDirectory())return refused('INVALID_PROJECT');
    const env=Object.fromEntries(['SystemRoot','SystemDrive','WINDIR','TEMP','TMP'].flatMap(key=>process.env[key]===undefined?[]:[[key,process.env[key]]]));
    const {stdout}=await execute(python,['-I','-B',helper,'--workspace',directory,'--template',template],{
      cwd:import.meta.dirname,env:{...env,...sandboxEnv},windowsHide:true,timeout:55000,maxBuffer:262144,encoding:'utf8',
    });
    const result=JSON.parse(stdout);
    if(!result||Object.keys(result).sort().join(',')!=='exitCode,output,passed'||typeof result.passed!=='boolean'||typeof result.output!=='string'||
      (result.exitCode!==null&&(!Number.isInteger(result.exitCode)||result.exitCode<0||result.exitCode>0xffffffff))||result.passed!==(result.exitCode===0))return refused('SANDBOX_RESULT_INVALID');
    if(Buffer.byteLength(result.output,'utf8')>maxOutput)return refused('OUTPUT_LIMIT');
    return result;
  }catch{return refused('SANDBOX_UNAVAILABLE');}
}
