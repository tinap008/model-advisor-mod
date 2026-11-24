export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type Pick = { model: string; label: string; effort: Effort }

export type Rec = Pick & { reason: string; forText: string }

/** The model and effort the last main reply used, and how big the chat was then. */
export type Chat = { model: string; effort: Effort | null; tokens: number }

declare module 'claude-code' {
  interface PluginState {
    'model-advisor': {
      rec: Rec | null
      isThinking: boolean
      chat: Chat | null
    }
  }
}
