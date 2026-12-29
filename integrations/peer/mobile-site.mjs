// Offline adapter for the owner's existing private Mobile Worker. Never edits or deploys the input.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { peerTools } from './contract.mjs';

export function extendMobile(source) {
  if (source.includes('orchestra_peer_list')) throw Error('The Mobile Worker already contains peer tools');
  function replace(anchor, change) {
    if (source.split(anchor).length !== 2) throw Error('Mobile Worker has changed; review the local adapter');
    source = source.replace(anchor, () => change);
  }
  const definitions = JSON.stringify(peerTools);
  // The existing Worker supplies its own device enumeration. Scope stays pinned on every call, including reads.
  replace(
    'const tools=[',
    [
      'const peerTools=' + definitions + ';',
      'for(const t of peerTools){',
      ' t.inputSchema.properties.device_ref=basic.device_ref;',
      ' t.inputSchema.required=[...(t.inputSchema.required??[]),"device_ref"];',
      ' if(t.name==="orchestra_peer_inbox")t.inputSchema.properties.limit.maximum=3;',
      ' t.outputSchema.properties.error={anyOf:[{type:"string"},{type:"null"}]};',
      '}',
      'const tools=[...peerTools,',
    ].join('\n')
  );
  const writes = 'if(!tool.annotations.readOnlyHint)check(';
  replace(
    writes,
    "if(name.startsWith('orchestra_peer_'))check(args.device_ref===basic.device_ref.enum[0]);\n else " + writes
  );
  const returnResult = "return result({isError:!output.ok,content:[{type:'text',text:JSON.stringify(output)}]});";
  // Mobile transport timeouts refer to a pending job, never a delivered peer message.
  replace(
    returnResult,
    [
      "if(params.name?.startsWith('orchestra_peer_')){",
      " if(!output.ok&&output.error==='RECEIPT_PENDING')output={...output,data:null,next:'check_status_with_same_request_id'};",
      " return result({isError:!output.ok,structuredContent:output,content:[{type:'text',text:JSON.stringify(output)}]});",
      '}',
      returnResult,
    ].join('\n')
  );
  return source;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, destination] = process.argv.slice(2);
  if (!source || !destination) throw Error('Supply the source Worker and a fresh output file');
  const text = extendMobile(readFileSync(source, 'utf8'));
  writeFileSync(destination, text, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ added: peerTools.length, deployed: false }));
}
