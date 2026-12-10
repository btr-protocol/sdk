// Release lockstep: package.json, jsr.json, server.json (top + packages[0]) and the top CHANGELOG
// heading name one version; the heading is dated (`## X.Y.Z - YYYY-MM-DD`). package.json and jsr.json
// export maps must name the same files. With a tag argument (`v0.9.0`) it must match. Run by test.yml
// on every PR, by release.yml on tag push, and by hand before a local publish (RELEASING.md).
import { readFileSync } from 'node:fs';

const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const pkg = json('package.json');
const jsr = json('jsr.json');
const server = json('server.json');
const v: string = pkg.version;
const versions: Record<string, unknown> = {
  'package.json': v,
  'jsr.json': jsr.version,
  'server.json': server.version,
  'server.json packages[0]': server.packages?.[0]?.version,
};
const bad: string[] = [];
for (const [where, got] of Object.entries(versions)) if (got !== v) bad.push(`${where}=${String(got)}`);
const top = /^## (.+)$/m.exec(readFileSync('CHANGELOG.md', 'utf8'))?.[1] ?? '';
if (!new RegExp(`^${v.replaceAll('.', '\\.')} - \\d{4}-\\d{2}-\\d{2}$`).test(top))
  bad.push(`CHANGELOG top heading "${top}" (want "${v} - YYYY-MM-DD")`);
// package.json exports are conditional objects, jsr.json exports are strings: compare the files.
const target = (t: unknown) => (typeof t === 'object' && t !== null ? (t as { default?: unknown }).default : t);
const exportMap = (m: Record<string, unknown>) =>
  JSON.stringify(Object.entries(m).map(([k, t]) => [k, target(t)]).sort());
if (exportMap(pkg.exports) !== exportMap(jsr.exports)) bad.push('export maps differ (package.json vs jsr.json)');
const tag = process.argv[2];
if (tag !== undefined && tag !== `v${v}`) bad.push(`tag ${tag} (want v${v})`);
if (bad.length) {
  console.error(`release check failed: ${bad.join('; ')}`);
  process.exit(1);
}
console.log(`release check ok: ${v}`);
