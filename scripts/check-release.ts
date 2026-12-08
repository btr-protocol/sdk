// Release lockstep: package.json, jsr.json, server.json (top + packages[0]) and the top CHANGELOG
// heading name one version; the heading is dated (`## X.Y.Z - YYYY-MM-DD`). With a tag argument
// (`v0.9.0`) it must match. Run by test.yml on every PR and by release.yml before any publish.
import { readFileSync } from 'node:fs';

const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const pkg = json('package.json');
const server = json('server.json');
const v: string = pkg.version;
const versions: Record<string, unknown> = {
  'package.json': v,
  'jsr.json': json('jsr.json').version,
  'server.json': server.version,
  'server.json packages[0]': server.packages?.[0]?.version,
};
const bad: string[] = [];
for (const [where, got] of Object.entries(versions)) if (got !== v) bad.push(`${where}=${String(got)}`);
const top = /^## (.+)$/m.exec(readFileSync('CHANGELOG.md', 'utf8'))?.[1] ?? '';
if (!new RegExp(`^${v.replaceAll('.', '\\.')} - \\d{4}-\\d{2}-\\d{2}$`).test(top))
  bad.push(`CHANGELOG top heading "${top}" (want "${v} - YYYY-MM-DD")`);
const tag = process.argv[2];
if (tag !== undefined && tag !== `v${v}`) bad.push(`tag ${tag} (want v${v})`);
if (bad.length) {
  console.error(`release check failed: ${bad.join('; ')}`);
  process.exit(1);
}
console.log(`release check ok: ${v}`);
