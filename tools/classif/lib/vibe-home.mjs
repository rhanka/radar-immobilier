// Per-effort vibe configurations (L0 open point): one private VIBE_HOME per thinking level under
// $CLASSIF_HOME/vibe/<level>/, selected per call with the VIBE_HOME environment variable. Each is
// the user's ~/.vibe/config.toml without its MCP servers, plus classification aliases whose
// `thinking` is the level: glm-5-3-classif (zai-glm-5-3), mistral-large-4-classif
// (mistral-large-4), glm-5-3-flash-classif (zai-glm-5-3-flash), deepseek-4-1-flash-classif
// (deepseek-v4-1-flash-1017), mistral-5-flash-classif (mistral-5-flash) and mistral-5-nano-classif
// (mistral-5-nano). GLM prices from the vibe catalog ($1.4/M in, $4.4/M out); Mistral Large 4,
// the flash models and Mistral 5 Flash/Nano carry no price in ~/.vibe/config.toml (left at 0 = cost
// not computed). Provider keys stay in the system keyring (never copied, never read).
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { privateDir, testOnlyEnv } from './paths.mjs';

export const LEVELS = ['low', 'medium', 'high'];
export const ALIASES = {
  glm: 'glm-5-3-classif',
  mistral: 'mistral-large-4-classif',
  glmFlash: 'glm-5-3-flash-classif',
  deepseekFlash: 'deepseek-4-1-flash-classif',
  mistral5Flash: 'mistral-5-flash-classif',
  mistral5Nano: 'mistral-5-nano-classif',
};

export function vibeConfig(base, level) {
  const cut = base.indexOf('\n[[mcp_servers]]');
  const head = (cut >= 0 ? base.slice(0, cut) : base).replace(/^active_model\s*=.*$/m, 'active_model = ""');
  return `${head.trimEnd()}

# --- classification pilot aliases (thinking = ${level}) ---
[[models]]
name = "zai-glm-5-3"
provider = "mistral"
alias = "${ALIASES.glm}"
temperature = 1.0
input_price = 1.4
output_price = 4.4
thinking = "${level}"
supports_images = false

[[models]]
name = "mistral-large-4"
provider = "mistral"
alias = "${ALIASES.mistral}"
temperature = 0.7
thinking = "${level}"
supports_images = false

[[models]]
name = "zai-glm-5-3-flash"
provider = "mistral"
alias = "${ALIASES.glmFlash}"
thinking = "${level}"
supports_images = false

[[models]]
name = "deepseek-v4-1-flash-1017"
provider = "mistral"
alias = "${ALIASES.deepseekFlash}"
thinking = "${level}"
supports_images = false

[[models]]
name = "mistral-5-flash"
provider = "mistral"
alias = "${ALIASES.mistral5Flash}"
thinking = "${level}"
supports_images = false

[[models]]
name = "mistral-5-nano"
provider = "mistral"
alias = "${ALIASES.mistral5Nano}"
thinking = "${level}"
supports_images = false
`;
}

const hasAllAliases = (text) => Object.values(ALIASES).every((a) => text.includes(`alias = "${a}"`));

/** Writes (once, or refreshes when new catalogue aliases are missing) and returns the VIBE_HOME directory for `level`. */
export function vibeHome(home, level, { source } = {}) {
  if (!LEVELS.includes(level)) throw new Error(`vibe level ${level} not in ${LEVELS.join('|')}`);
  // Review D1/D2: hermetic tests point CLASSIF_VIBE_CONFIG_SRC at a fake config in
  // test mode — production refuses the hook, the real ~/.vibe/config.toml is
  // never read in tests.
  const src = source ?? testOnlyEnv(process.env, 'CLASSIF_VIBE_CONFIG_SRC') ?? path.join(os.homedir(), '.vibe', 'config.toml');
  const dir = privateDir(path.join(home, 'vibe', level));
  const file = path.join(dir, 'config.toml');
  if (!existsSync(file) || !hasAllAliases(readFileSync(file, 'utf8'))) {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    writeFileSync(tmp, vibeConfig(readFileSync(src, 'utf8'), level), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  }
  return dir;
}
