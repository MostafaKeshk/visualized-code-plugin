export type VcStatus = {
  url: string
  pendingPlan: { id: string; title: string; steps: number } | null
  toReview: { turn: number; count: number } | null
}

declare module 'claude-code' {
  interface PluginState {
    'visualized-code': { url: string; approved: boolean; status: VcStatus | null }
  }
}
