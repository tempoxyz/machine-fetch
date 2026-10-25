// Renders the README images into docs/assets: the Geist wordmark, one animated payment-flow SVG
// per scenario (light and dark), and the static architecture and funding diagrams.
// GitHub serves README images as <img>, so each SVG is self-contained: no scripts, and fonts are
// subset and embedded as data URIs.
// Usage: pnpm docs:diagrams           write docs/assets
//        pnpm docs:diagrams --check   fail if docs/assets is stale
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import opentype from 'opentype.js'
import subsetFont from 'subset-font'
import {
  EDGES,
  type Edge,
  horizontal,
  NODES,
  type NodeId,
  SCENARIOS,
  type Scenario,
} from './flow-model.js'

const THEMES = {
  light: {
    bg: '#ffffff',
    surface: '#fafafa',
    soft: '#f2f3f5',
    fg: '#0a0a0a',
    muted: '#6f6f6f',
    faint: '#c9c9c9',
    border: '#e5e5e5',
    err: '#c5221f',
    errTint: '#fdeceb',
    ok: '#1a7f37',
    okTint: '#e9f7ee',
  },
  dark: {
    bg: '#0d1117',
    surface: '#151b23',
    soft: '#1d232c',
    fg: '#e6edf3',
    muted: '#8b949e',
    faint: '#3d444d',
    border: '#262c34',
    err: '#ff7b72',
    errTint: '#2d1517',
    ok: '#3fb950',
    okTint: '#12261a',
  },
} as const

const STEP_S = 1.5
const HOLD_S = 3.3
const MONO = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace"
const SANS =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif"

// ---------------------------------------------------------------------------
// Style: Geist Mono on hairline strokes. `t` is box titles, `l` is edge labels, and `c` is the
// caption line.
// ---------------------------------------------------------------------------

type Face = { family: 'geist-sans' | 'geist-mono'; weight: number }

const S = {
  t: { family: 'geist-mono', weight: 400 },
  l: { family: 'geist-mono', weight: 300 },
  c: { family: 'geist-sans', weight: 300 },
  stroke: 0.75,
  box: 0.75,
  radius: 2,
  arrow: 5,
  filled: false,
} as const satisfies Record<'t' | 'l' | 'c', Face> & Record<string, unknown>

const require = createRequire(import.meta.url)
const GLYPHS = `${Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('')}·→←≤…`
const faceCache = new Map<string, string>()

/** A subset @font-face for one face. */
async function fontFace(role: 't' | 'l' | 'c', face: Face) {
  const stack = face.family.endsWith('mono') ? MONO : SANS
  const key = `${face.family}-${face.weight}`
  if (!faceCache.has(key)) {
    const file = require.resolve(
      `@fontsource/${face.family}/files/${face.family}-latin-${face.weight}-normal.woff2`,
    )
    const subset = await subsetFont(readFileSync(file), GLYPHS, { targetFormat: 'woff2' })
    faceCache.set(key, subset.toString('base64'))
  }
  return `@font-face{font-family:'mf-${role}';font-weight:${face.weight};src:url(data:font/woff2;base64,${faceCache.get(key)}) format('woff2')}.${role}{font-family:'mf-${role}',${stack};font-weight:${face.weight}}`
}

const FONT_CSS = (
  await Promise.all([fontFace('t', S.t), fontFace('l', S.l), fontFace('c', S.c)])
).join('')

type State = 'off' | 'idle' | 'done' | 'active'

type Frame = {
  scenario: Scenario
  index: number
  step: Scenario['steps'][number]
  duration: number
}

/** One frame per scenario step, laid end to end on a single looping timeline. */
function timeline(scenarios: readonly Scenario[]) {
  const frames: Frame[] = scenarios.flatMap((scenario) =>
    scenario.steps.map((step, i) => ({
      scenario,
      index: i,
      step,
      duration: i === scenario.steps.length - 1 ? HOLD_S : STEP_S,
    })),
  )
  const total = frames.reduce((sum, f) => sum + f.duration, 0)
  const starts = frames.map((_, i) => frames.slice(0, i).reduce((sum, f) => sum + f.duration, 0))
  const pct = (t: number) => `${((t / total) * 100).toFixed(3)}%`

  /** Emits a step-end keyframe block; consecutive duplicate values are collapsed. */
  const keyframes = (name: string, values: string[]) => {
    const stops: string[] = []
    values.forEach((v, i) => {
      if (i === 0 || v !== values[i - 1])
        stops.push(`${i === 0 ? '0%' : pct(starts[i] ?? 0)}{${v}}`)
    })
    stops.push(`100%{${values[0]}}`)
    return `@keyframes ${name}{${stops.join('')}}`
  }
  return { frames, total, keyframes }
}

function nodeState(id: NodeId, frame: Frame): State {
  const nodes = frame.scenario.steps.map((s) => s.node)
  if (frame.step.node === id) return 'active'
  if (nodes.slice(0, frame.index).includes(id)) return 'done'
  return nodes.includes(id) ? 'idle' : 'off'
}

function edgeState(edge: Edge, frame: Frame): State {
  const nodes = frame.scenario.steps.map((s) => s.node)
  const i = nodes.indexOf(edge.from)
  if (i < 0 || nodes[i + 1] !== edge.to) return 'off'
  return i + 1 <= frame.index ? 'done' : 'idle'
}

function render(theme: keyof typeof THEMES, scenarios: readonly Scenario[]) {
  const c = THEMES[theme]
  const { frames, total, keyframes } = timeline(scenarios)
  const last = frames.at(-1)
  if (!last) throw new Error('a diagram needs at least one step')
  const layout = horizontal()
  const pad = 24
  const offset = 12 // layout reserves headroom above the nodes for the bypass arc
  const captionY = offset + layout.height + 46
  const width = layout.width + pad * 2
  const height = captionY + 34

  // Error and success nodes take their tone once reached; everything else is monochrome.
  const tone = (kind?: 'error' | 'success') =>
    kind === 'error'
      ? { line: c.err, tint: c.errTint }
      : kind === 'success'
        ? { line: c.ok, tint: c.okTint }
        : undefined
  const reached = (s: State) => s === 'active' || s === 'done'
  const nodeFill = (s: State, kind?: 'error' | 'success') => {
    const t = tone(kind)
    if (t && reached(s)) return t.tint
    return s === 'active' ? c.fg : S.filled ? c.soft : c.bg
  }
  const nodeStroke = (s: State, kind?: 'error' | 'success') => {
    const t = tone(kind)
    if (t && reached(s)) return t.line
    if (S.filled) return s === 'active' ? c.fg : s === 'done' ? c.muted : 'none'
    return reached(s) ? c.fg : c.faint
  }
  const titleFill = (s: State, kind?: 'error' | 'success') => {
    const t = tone(kind)
    if (t && reached(s)) return t.line
    return s === 'active' ? c.bg : c.fg
  }
  const opacity = (s: State) => (s === 'off' ? 0.3 : 1)

  const css: string[] = [
    FONT_CSS,
    `rect{stroke-width:${S.box}}`,
    `.n rect,.n text,.e,.cap{animation-duration:${total}s;animation-iteration-count:infinite;animation-timing-function:step-end}`,
    '@media (prefers-reduced-motion: reduce){*{animation:none!important}}',
  ]
  const body: string[] = []

  const g: string[] = []

  // Edges.
  for (const edge of EDGES) {
    const path = layout.paths[edge.id]
    if (!path) continue
    const states = frames.map((f) => edgeState(edge, f))
    const err = edge.kind === 'error'
    const win = edge.to === 'ok'
    const color = (s: State) => (s === 'done' ? (err ? c.err : win ? c.ok : c.fg) : c.faint)
    const id = `e-${edge.id}`
    css.push(
      keyframes(
        id,
        states.map((s) => `stroke:${color(s)};opacity:${opacity(s)}`),
      ),
    )
    css.push(`.${id}{animation-name:${id}}`)
    g.push(
      `<path class="e ${id}" d="${path.d}" fill="none" stroke="${c.faint}" stroke-width="${S.stroke}"${edge.kind ? ' stroke-dasharray="4 4"' : ''} marker-end="url(#arrow)"/>`,
    )
    if (edge.label && path.label) {
      g.push(
        `<text class="l" x="${path.label.x}" y="${path.label.y}" text-anchor="${path.label.anchor}" font-size="10.5" fill="${c.muted}">${edge.label}</text>`,
      )
    }
  }

  // Nodes.
  for (const node of NODES) {
    const b = layout.boxes[node.id]
    const states = frames.map((f) => nodeState(node.id, f))
    const id = `n-${node.id}`
    css.push(
      keyframes(
        `${id}r`,
        states.map(
          (s) =>
            `fill:${nodeFill(s, node.kind)};stroke:${nodeStroke(s, node.kind)};opacity:${opacity(s)}`,
        ),
      ),
    )
    css.push(
      keyframes(
        `${id}t`,
        states.map((s) => `fill:${titleFill(s, node.kind)};opacity:${opacity(s)}`),
      ),
    )
    css.push(`.${id} rect{animation-name:${id}r}.${id} .t{animation-name:${id}t}`)
    // Without animation, show the last frame.
    const fallback = nodeState(node.id, last)
    g.push(
      `<g class="n ${id}"><rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="${S.radius}" fill="${nodeFill(fallback, node.kind)}" stroke="${nodeStroke(fallback, node.kind)}"/>` +
        `<text class="t" x="${b.x + b.w / 2}" y="${b.y + b.h / 2 + 4.5}" text-anchor="middle" font-size="13" fill="${titleFill(fallback, node.kind)}">${node.title}</text></g>`,
    )
  }

  body.push(`<g transform="translate(${pad} ${offset})">${g.join('')}</g>`)

  // Captions: one per frame, shown only while its frame is current.
  body.push(
    `<line x1="0" y1="${captionY - 22}" x2="${width}" y2="${captionY - 22}" stroke="${c.border}"/>`,
  )
  frames.forEach((f, i) => {
    const id = `cap${i}`
    css.push(
      keyframes(
        id,
        frames.map((_, j) => `opacity:${i === j ? 1 : 0}`),
      ),
    )
    css.push(`.${id}{animation-name:${id};opacity:${i === frames.length - 1 ? 1 : 0}}`)
    body.push(
      `<text class="c cap ${id}" x="${pad}" y="${captionY}" font-size="13" fill="${c.fg}">${escapeXml(f.step.body)}</text>`,
    )
  })

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img"><title>machine-fetch payment flow: ${escapeXml(scenarios.map((sc) => sc.label).join(', '))}</title>`,
    `<style>${css.join('')}</style>`,
    `<defs><marker id="arrow" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="${S.arrow}" markerHeight="${S.arrow}" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="${c.muted}"/></marker></defs>`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="8" fill="${c.bg}" stroke="${c.border}"/>`,
    ...body,
    '</svg>',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Static diagrams: same boxes, type, and palette as the flow, without animation.
// ---------------------------------------------------------------------------

type StaticBox = {
  id: string
  x: number
  y: number
  w: number
  title: string
  dashed?: boolean
  muted?: boolean
}
type StaticEdge = { from: string; to: string; label?: string; dashed?: boolean }
type StaticGroup = { x: number; y: number; w: number; h: number; label: string }
type StaticSpec = {
  title: string
  width: number
  height: number
  boxes: StaticBox[]
  edges: StaticEdge[]
  groups?: StaticGroup[]
}

const BOX_H = 40

function renderStatic(theme: keyof typeof THEMES, spec: StaticSpec) {
  const c = THEMES[theme]
  const byId = new Map(spec.boxes.map((b) => [b.id, b]))
  const out: string[] = []

  for (const g of spec.groups ?? []) {
    out.push(
      `<rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="${S.radius + 2}" fill="${S.filled ? 'none' : c.surface}" stroke="${c.border}" stroke-dasharray="4 4"/>`,
    )
    out.push(
      `<text class="l" x="${g.x + 12}" y="${g.y + 20}" font-size="11" letter-spacing="0.5" fill="${c.muted}">${g.label.toUpperCase()}</text>`,
    )
  }

  for (const e of spec.edges) {
    const a = byId.get(e.from)
    const b = byId.get(e.to)
    if (!a || !b) throw new Error(`edge ${e.from} → ${e.to} names an unknown box`)
    let d: string
    let lx: number
    let ly: number
    // Stacked boxes connect vertically; everything else elbows out of the right edge.
    const below = b.y >= a.y + BOX_H && b.x < a.x + a.w && b.x + b.w > a.x
    if (below) {
      const x1 = a.x + a.w / 2
      if (Math.abs(b.x + b.w / 2 - x1) < 1) {
        d = `M ${x1} ${a.y + BOX_H} V ${b.y - 4}`
        lx = x1 + 8
        ly = (a.y + BOX_H + b.y) / 2 + 4
      } else {
        d = `M ${x1} ${a.y + BOX_H} V ${b.y + BOX_H / 2} H ${b.x - 4}`
        lx = x1 + 8
        ly = b.y + BOX_H / 2 - 8
      }
    } else {
      // Beside: leave the right edge, elbow at the midpoint.
      const x1 = a.x + a.w
      const y1 = a.y + BOX_H / 2
      const x2 = b.x
      const y2 = b.y + BOX_H / 2
      const mid = x1 + 24
      d = y1 === y2 ? `M ${x1} ${y1} H ${x2 - 4}` : `M ${x1} ${y1} H ${mid} V ${y2} H ${x2 - 4}`
      lx = y1 === y2 ? (x1 + x2) / 2 : (mid + x2) / 2
      ly = y2 - 8
    }
    out.push(
      `<path d="${d}" fill="none" stroke="${c.fg}" stroke-width="${S.stroke}"${e.dashed ? ' stroke-dasharray="4 4"' : ''} marker-end="url(#arrow)"/>`,
    )
    if (e.label) {
      out.push(
        `<text class="l" x="${lx}" y="${ly}" text-anchor="${below ? 'start' : 'middle'}" font-size="10.5" fill="${c.muted}">${escapeXml(e.label)}</text>`,
      )
    }
  }

  for (const b of spec.boxes) {
    const stroke = S.filled ? (b.dashed ? c.faint : 'none') : b.muted ? c.faint : c.fg
    out.push(
      `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${BOX_H}" rx="${S.radius}" fill="${S.filled ? c.soft : c.bg}" stroke="${stroke}"${b.dashed ? ' stroke-dasharray="4 4"' : ''}/>` +
        `<text class="t" x="${b.x + b.w / 2}" y="${b.y + BOX_H / 2 + 4.5}" text-anchor="middle" font-size="13" fill="${b.muted ? c.muted : c.fg}">${escapeXml(b.title)}</text>`,
    )
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${spec.width}" height="${spec.height}" viewBox="0 0 ${spec.width} ${spec.height}" role="img"><title>${escapeXml(spec.title)}</title>`,
    `<style>${FONT_CSS}rect{stroke-width:${S.box}}</style>`,
    `<defs><marker id="arrow" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="${S.arrow}" markerHeight="${S.arrow}" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="${c.fg}"/></marker></defs>`,
    `<rect x="0.5" y="0.5" width="${spec.width - 1}" height="${spec.height - 1}" rx="8" fill="${c.bg}" stroke="${c.border}"/>`,
    ...out,
    '</svg>',
  ].join('\n')
}

const ARCHITECTURE: StaticSpec = {
  title: 'How machine-fetch fits together',
  width: 866,
  height: 222,
  groups: [{ x: 214, y: 20, w: 432, h: 182, label: 'machine-fetch' }],
  boxes: [
    { id: 'app', x: 24, y: 52, w: 120, title: 'your app' },
    { id: 'adapter', x: 238, y: 52, w: 200, title: 'MachineFetch.create' },
    { id: 'api', x: 722, y: 52, w: 120, title: 'paid API' },
    { id: 'policy', x: 238, y: 140, w: 180, title: 'policy' },
    { id: 'funders', x: 506, y: 140, w: 120, title: 'funders' },
  ],
  edges: [
    { from: 'app', to: 'adapter', label: 'fetch()' },
    { from: 'adapter', to: 'api', label: 'MPP or x402' },
    { from: 'adapter', to: 'policy', label: 'check limit' },
    { from: 'policy', to: 'funders', label: 'if needed' },
  ],
}

const FUNDING: StaticSpec = {
  title: 'machine-fetch funders',
  width: 866,
  height: 288,
  boxes: [
    { id: 'funders', x: 24, y: 124, w: 120, title: 'funders' },
    { id: 'tempo', x: 300, y: 24, w: 190, title: 'Tempo auto-swap' },
    { id: 'evm', x: 300, y: 84, w: 190, title: 'EvmFunder' },
    { id: 'cross', x: 300, y: 184, w: 190, title: 'CrossChainFunder' },
    { id: 'relay', x: 620, y: 134, w: 222, title: 'RelayProtocolRoute' },
    { id: 'privy', x: 620, y: 184, w: 222, title: 'PrivyRoute.crossChain' },
    { id: 'store', x: 620, y: 234, w: 222, title: 'operation store', dashed: true },
  ],
  edges: [
    { from: 'funders', to: 'tempo', label: 'built in for Mppx' },
    { from: 'funders', to: 'evm', label: 'swap on EVM' },
    { from: 'funders', to: 'cross', label: 'bridge' },
    { from: 'cross', to: 'relay' },
    { from: 'cross', to: 'privy' },
    { from: 'cross', to: 'store', label: 'progress', dashed: true },
  ],
}

function escapeXml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** The README title in Geist, as outlined paths so it renders without the font. */
function wordmark(theme: keyof typeof THEMES) {
  const text = 'Machine Fetch'
  const buffer = readFileSync(
    require.resolve('@fontsource/geist-sans/files/geist-sans-latin-600-normal.woff'),
  )
  const font = opentype.parse(
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  )
  const size = 64
  const tracking = -0.04 * size
  let x = 0
  const paths: string[] = []
  for (const glyph of font.stringToGlyphs(text)) {
    paths.push(glyph.getPath(x, size, size).toPathData(2))
    x += ((glyph.advanceWidth ?? 0) / font.unitsPerEm) * size + tracking
  }
  const box = font.getPath(text, 0, size, size).getBoundingBox()
  const top = Math.floor(box.y1 - 2)
  const height = Math.ceil(box.y2 + 2) - top
  const width = Math.ceil(x - tracking)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 ${top} ${width} ${height}" role="img"><title>${text}</title><path fill="${THEMES[theme].fg}" d="${paths.join('')}"/></svg>\n`
}

function renderAll() {
  const files = new Map<string, string>()
  const flows = SCENARIOS.map((sc): [string, readonly Scenario[]] => [
    `payment-flow-${sc.id}`,
    [sc],
  ])
  for (const theme of Object.keys(THEMES) as (keyof typeof THEMES)[]) {
    files.set(`wordmark-${theme}.svg`, wordmark(theme))
    files.set(`architecture-${theme}.svg`, renderStatic(theme, ARCHITECTURE))
    files.set(`funding-${theme}.svg`, renderStatic(theme, FUNDING))
    for (const [name, scenarios] of flows)
      files.set(`${name}-${theme}.svg`, render(theme, scenarios))
  }
  return files
}

const outDir = resolve('docs/assets')
const files = renderAll()
if (process.argv.includes('--check')) {
  const stale = [...files].filter(([name, svg]) => {
    try {
      return readFileSync(join(outDir, name), 'utf8') !== svg
    } catch {
      return true
    }
  })
  if (stale.length) {
    console.error(
      `Stale README diagrams: ${stale.map(([name]) => name).join(', ')}. Run \`pnpm docs:diagrams\`.`,
    )
    process.exit(1)
  }
} else {
  mkdirSync(outDir, { recursive: true })
  for (const [name, svg] of files) writeFileSync(join(outDir, name), svg)
  console.log(`wrote ${files.size} files to docs/assets`)
}
