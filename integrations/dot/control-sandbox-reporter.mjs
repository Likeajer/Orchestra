import {basename,resolve} from 'node:path';
import {tap} from 'node:test/reporters';

// Node reports an empty test file as a synthetic passing test. Count actual
// executed, non-skipped test events rather than relying on the TAP total.
export default async function* reporter(source){
  let executed=0;
  async function* count(){
    for await(const event of source){
      const data=event.data;
      if(event.type==='test:pass'&&data.details?.type==='test'&&!data.skip&&!data.todo){
        const fileWrapper=data.nesting===0&&data.line===1&&data.column===1&&typeof data.file==='string'&&
          (data.name===basename(data.file)||resolve(data.name)===resolve(data.file));
        if(!fileWrapper)executed++;
      }
      yield event;
    }
  }
  yield* tap(count());
  yield `# dot-executed-tests ${executed}\n`;
}
