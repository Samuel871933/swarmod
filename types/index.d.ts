export type Ctx = { tokens: number }

declare module 'claude-code' {
  interface PluginState {
    swarmod: { ctx: Shaped<Ctx> }
  }
}
