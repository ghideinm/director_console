import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(resolve(root, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));

const cargoToml = read('Cargo.toml');
const pkgSection = cargoToml.match(/\[package\]([\s\S]*?)(?:\n\[|$)/);
if (!pkgSection) {
  throw new Error('Could not find [package] section in Cargo.toml');
}
const cargoName = pkgSection[1].match(/^name\s*=\s*"([^"]+)"/m)?.[1];
const cargoVersion = pkgSection[1].match(/^version\s*=\s*"([^"]+)"/m)?.[1];
if (!cargoName || !cargoVersion) {
  throw new Error('Could not parse name/version from Cargo.toml');
}

const failures = [];
const expectEq = (label, actual, expected) => {
  if (actual !== expected) {
    failures.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

// 1. Name & version parity across manifests (Cargo.toml is SSOT)
for (const file of ['package.json', 'plugin.json', '.claude-plugin/plugin.json']) {
  const data = readJson(file);
  expectEq(`${file} name`, data.name, cargoName);
  expectEq(`${file} version`, data.version, cargoVersion);
}

// 2. MCP config parity between Antigravity (mcp_config.json) and Claude Code (.mcp.json)
const mcpA = readJson('mcp_config.json');
const mcpB = readJson('.mcp.json');
expectEq('mcp_config.json vs .mcp.json', JSON.stringify(mcpA), JSON.stringify(mcpB));
expectEq('mcp_config.json command', mcpA.mcpServers?.[cargoName]?.command, cargoName);

// 3. Skill frontmatter name matches canonical name
const skillPath = `skills/${cargoName}/SKILL.md`;
if (!existsSync(resolve(root, skillPath))) {
  failures.push(`Missing skill file: ${skillPath}`);
} else {
  const skillName = read(skillPath).match(/^name:\s*(\S+)/m)?.[1];
  expectEq(`${skillPath} name`, skillName, cargoName);
}

// 4. CHANGELOG.md version entry check (mandatory once CHANGELOG.md exists)
if (existsSync(resolve(root, 'CHANGELOG.md'))) {
  const changelog = read('CHANGELOG.md');
  const escaped = cargoVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^## \\[${escaped}\\]`, 'm');
  if (!pattern.test(changelog)) {
    failures.push(`CHANGELOG.md does not contain heading "## [${cargoVersion}]"`);
  }
}

// 5. Optional tag parity check (for release workflows: --tag vX.Y.Z or RELEASE_TAG env)
const tagArgIndex = process.argv.indexOf('--tag');
const tag = (tagArgIndex !== -1 ? process.argv[tagArgIndex + 1] : process.env.RELEASE_TAG)?.trim();
if (tag) {
  expectEq('release tag', tag, `v${cargoVersion}`);
}

if (failures.length > 0) {
  console.error('SSOT parity check failed:');
  for (const item of failures) console.error(`  - ${item}`);
  process.exit(1);
}

console.log(`SSOT check OK: ${cargoName} v${cargoVersion}`);
