/**
 * @local/moguya — Host half of the Moguya DSH bundle.
 *
 * Registers the bundled `moguya` skill on ctx.skills. The MCP connection to
 * the Moguya gateway is a separate configuration row in cordis.patch.yml.
 *
 * SKILL.md is the single source of truth for name, description, whenToUse and
 * body; this file only reads and registers it. The `skills` service is a soft
 * dependency so this plugin still activates when no skill provider is mounted.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SKILL_NAME = 'moguya'
/** Bundled skill directory: skills/moguya/ (included in package `files`). */
export const SKILL_DIR = fileURLToPath(new URL('./skills/moguya/', import.meta.url))

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/

const FALLBACK_DESCRIPTION =
  'Drive the local Moguya image editor through its MCP tools: inspect hardware, plugins and projects; generate, import and edit images; and author, validate and install image plugins.'

/**
 * Split SKILL.md frontmatter from the body. Handles a UTF-8 BOM and CRLF.
 * Only simple single-line `key: value` pairs are used by this bundle.
 * @param {string} text
 * @returns {{ meta: Record<string, string>, body: string }}
 */
export function parseSkillFile(text) {
  const source = String(text || '').replace(/^\uFEFF/, '')
  const match = FRONTMATTER.exec(source)
  const meta = {}
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const at = line.indexOf(':')
      if (at <= 0) continue
      const key = line.slice(0, at).trim()
      let value = line.slice(at + 1).trim()
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1)
      }
      if (key) meta[key] = value
    }
  }
  return { meta, body: match ? source.slice(match[0].length) : source }
}

/**
 * Build the runtime skill object accepted by ctx.skills.register().
 * @param {{ readFile?: (file: string, encoding: 'utf8') => string, dir?: string }} [opts]
 */
export function buildMoguyaSkill({ readFile = readFileSync, dir = SKILL_DIR } = {}) {
  const file = path.join(dir, 'SKILL.md')
  const { meta, body } = parseSkillFile(readFile(file, 'utf8'))
  const skill = {
    name: meta.name || SKILL_NAME,
    description: meta.description || FALLBACK_DESCRIPTION,
    source: 'bundled',
    path: file,
    content: body.trim(),
    resourceBase: { kind: 'directory', path: dir },
  }
  if (meta.whenToUse) skill.whenToUse = meta.whenToUse
  return skill
}

/**
 * Register the skill when the Host exposes a `skills` service.
 * @param {object} ctx
 * @param {{ build?: () => object, log?: { error: (...args: unknown[]) => void } }} [opts]
 */
export function setupSkill(ctx, { build = buildMoguyaSkill, log = console } = {}) {
  const register = (skillsCtx) => {
    try {
      skillsCtx.skills.register(build())
    } catch (err) {
      log.error(`[moguya] skill registration skipped: ${err?.message || err}`)
    }
  }
  try {
    if (typeof ctx?.inject === 'function') ctx.inject(['skills'], register)
    else if (typeof ctx?.get === 'function' && ctx.get('skills')) register(ctx)
  } catch (err) {
    log.error(`[moguya] skill registration skipped: ${err?.message || err}`)
  }
}

/**
 * Host plugin entry (see cordis.patch.yml row `moguya-agent-skill`).
 * @param {object} ctx
 */
export function apply(ctx) {
  setupSkill(ctx)
}
