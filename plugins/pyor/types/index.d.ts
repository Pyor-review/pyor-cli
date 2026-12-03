export type ReviewStatus =
  | { isRepo: false; error?: string }
  | {
      isRepo: true
      head: string
      base: string
      session: string
      exists: boolean
      reviewId: string | null
      title: string | null
      archivedAt: string | null
      listening: boolean
      appRunning: boolean | null
    }

declare module 'claude-code' {
  interface PluginState {
    pyor: { status: Shaped<ReviewStatus | null>; pending: 'archive' | 'start' | null }
  }
}
