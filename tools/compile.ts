// Prints the compiled form of rule texts: node tools/compile.ts "<text>" ... | --night <file>
import fs from 'node:fs';
import { parseRuleText } from '../src/compiler.ts';
const args = process.argv.slice(2);
let texts: string[] = args;
if (args[0] === '--night') {
  const n = JSON.parse(fs.readFileSync(args[1], 'utf8'));
  texts = [];
  for (const d of n.deliveries) {
    const rs = d.event?.config?.rules ?? d.event?.rules;
    if (rs) for (const r of rs.rules) texts.push(r.text);
  }
}
for (const t of texts) console.log(JSON.stringify(parseRuleText(t)), '\n');
