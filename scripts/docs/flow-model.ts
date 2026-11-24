// Payment flow scenarios and layout for the README diagrams rendered by diagrams.ts.

export type NodeId = 'fetch' | 'challenge' | 'policy' | 'fund' | 'sign' | 'ok' | 'limit'

export type FlowNode = { id: NodeId; title: string; sub: string; kind?: 'error' | 'success' }

export const NODES: readonly FlowNode[] = [
  { id: 'fetch', title: 'fetch()', sub: 'your code' },
  { id: 'challenge', title: '402', sub: 'challenge' },
  { id: 'policy', title: 'policy', sub: 'maxPayment' },
  { id: 'fund', title: 'funder', sub: 'swap · bridge' },
  { id: 'sign', title: 'sign', sub: 'credential' },
  { id: 'ok', title: '200', sub: 'response', kind: 'success' },
  { id: 'limit', title: 'LimitExceededError', sub: 'nothing signed', kind: 'error' },
]

export type Edge = {
  id: string
  from: NodeId
  to: NodeId
  kind?: 'bypass' | 'error'
  label?: string
}

export const EDGES: readonly Edge[] = [
  { id: 'fetch-challenge', from: 'fetch', to: 'challenge' },
  { id: 'challenge-policy', from: 'challenge', to: 'policy' },
  { id: 'policy-fund', from: 'policy', to: 'fund' },
  { id: 'fund-sign', from: 'fund', to: 'sign' },
  { id: 'sign-ok', from: 'sign', to: 'ok' },
  { id: 'policy-sign', from: 'policy', to: 'sign', kind: 'bypass', label: 'already holds token' },
  { id: 'policy-limit', from: 'policy', to: 'limit', kind: 'error', label: 'over limit' },
]

export type Step = {
  node: NodeId
  title: string
  body: string
  log: string
  tone?: 'ok' | 'err'
}

export type Scenario = { id: string; label: string; steps: readonly Step[] }

const fetchStep: Step = {
  node: 'fetch',
  title: 'Request',
  body: 'Call the wrapped client exactly like fetch. Free endpoints pass straight through.',
  log: '→ GET /data',
}

const challengeStep = (amount: string, token: string): Step => ({
  node: 'challenge',
  title: 'Challenge',
  body: 'The server answers 402 with an MPP or x402 payment requirement.',
  log: `← 402  ${amount} ${token}`,
})

export const SCENARIOS: readonly Scenario[] = [
  {
    id: 'swap',
    label: 'Swap needed',
    steps: [
      fetchStep,
      challengeStep('0.10', 'USDC'),
      {
        node: 'policy',
        title: 'Policy',
        body: 'The amount is checked against maxPayment before anything is signed.',
        log: '  policy ok  0.10 ≤ 0.25 USD',
      },
      {
        node: 'fund',
        title: 'Fund',
        body: 'The wallet only holds pathUSD, so mppx autoSwap swaps into USDC atomically with the payment, within its slippage.',
        log: '  autoSwap  pathUSD → USDC',
      },
      {
        node: 'sign',
        title: 'Sign',
        body: 'The underlying Mppx or x402 client signs the payment credential.',
        log: '  payment.ready',
      },
      {
        node: 'ok',
        title: 'Response',
        body: 'The request is retried with the credential and resolves like any other Response.',
        log: '← 200 OK',
        tone: 'ok',
      },
    ],
  },
  {
    id: 'direct',
    label: 'Already funded',
    steps: [
      fetchStep,
      challengeStep('0.10', 'USDC'),
      {
        node: 'policy',
        title: 'Policy',
        body: 'The amount is within the limit, and the wallet already holds USDC.',
        log: '  policy ok  0.10 ≤ 0.25 USD',
      },
      {
        node: 'sign',
        title: 'Sign',
        body: 'No funder runs. The client signs the credential directly.',
        log: '  payment.ready',
      },
      {
        node: 'ok',
        title: 'Response',
        body: 'The request is retried with the credential.',
        log: '← 200 OK',
        tone: 'ok',
      },
    ],
  },
  {
    id: 'reject',
    label: 'Over limit',
    steps: [
      fetchStep,
      challengeStep('0.40', 'USDC'),
      {
        node: 'limit',
        title: 'Rejected',
        body: 'The payment exceeds maxPayment. machine-fetch throws a typed error before any funds move or anything is signed.',
        log: '  LimitExceededError  0.40 > 0.25 USD',
        tone: 'err',
      },
    ],
  },
]

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export type Box = { x: number; y: number; w: number; h: number }

export type Layout = {
  width: number
  height: number
  boxes: Record<NodeId, Box>
  paths: Record<
    string,
    { d: string; label?: { x: number; y: number; anchor: 'start' | 'middle' | 'end' } }
  >
}

export const MAIN: readonly NodeId[] = ['fetch', 'challenge', 'policy', 'fund', 'sign', 'ok']

export function horizontal(): Layout {
  const w = 108
  const h = 50
  const gap = 34
  const top = 44
  const boxes = {} as Record<NodeId, Box>
  MAIN.forEach((id, i) => {
    boxes[id] = { x: i * (w + gap), y: top, w, h }
  })
  const policy = boxes.policy
  boxes.limit = { x: policy.x + policy.w / 2 - 85, y: top + h + 62, w: 170, h }
  const width = MAIN.length * w + (MAIN.length - 1) * gap

  const paths: Layout['paths'] = {}
  for (const e of EDGES) {
    const a = boxes[e.from]
    const b = boxes[e.to]
    if (e.kind === 'bypass') {
      const x1 = a.x + a.w / 2 + 18
      const x2 = b.x + b.w / 2 - 18
      const y = a.y
      paths[e.id] = {
        d: `M ${x1} ${y} C ${x1} ${y - 40}, ${x2} ${y - 40}, ${x2} ${y - 4}`,
        label: { x: (x1 + x2) / 2, y: y - 34, anchor: 'middle' },
      }
    } else if (e.kind === 'error') {
      const x = a.x + a.w / 2
      paths[e.id] = {
        d: `M ${x} ${a.y + a.h} L ${x} ${b.y - 4}`,
        label: { x: x + 8, y: (a.y + a.h + b.y) / 2 + 4, anchor: 'start' },
      }
    } else {
      const y = a.y + a.h / 2
      paths[e.id] = { d: `M ${a.x + a.w} ${y} L ${b.x - 4} ${y}` }
    }
  }
  return { width, height: top + h + 62 + h, boxes, paths }
}

export function vertical(): Layout {
  const w = 140
  const h = 46
  const gap = 28
  const left = 10
  const boxes = {} as Record<NodeId, Box>
  MAIN.forEach((id, i) => {
    boxes[id] = { x: left, y: i * (h + gap), w, h }
  })
  const policy = boxes.policy
  boxes.limit = { x: 214, y: policy.y, w: 122, h }

  const paths: Layout['paths'] = {}
  for (const e of EDGES) {
    const a = boxes[e.from]
    const b = boxes[e.to]
    if (e.kind === 'bypass') {
      const x = a.x + a.w
      const y1 = a.y + a.h - 10
      const y2 = b.y + 10
      paths[e.id] = {
        d: `M ${x} ${y1} C ${x + 46} ${y1}, ${x + 46} ${y2}, ${x + 4} ${y2}`,
        label: { x: x + 44, y: (y1 + y2) / 2 + 4, anchor: 'start' },
      }
    } else if (e.kind === 'error') {
      const y = a.y + a.h / 2
      paths[e.id] = {
        d: `M ${a.x + a.w} ${y} L ${b.x - 4} ${y}`,
        label: { x: (a.x + a.w + b.x) / 2, y: y - 7, anchor: 'middle' },
      }
    } else {
      const x = a.x + a.w / 2
      paths[e.id] = { d: `M ${x} ${a.y + a.h} L ${x} ${b.y - 4}` }
    }
  }
  const last = boxes.ok
  return { width: 336, height: last.y + last.h, boxes, paths }
}
