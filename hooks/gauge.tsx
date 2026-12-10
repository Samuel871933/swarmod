// Context gauge above the prompt (VS Code / desktop draw no statusLine). UI only: adds nothing to the model's context.
import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

const ctx = atom({ plugin: 'swarmod', key: 'ctx' } as const, { tokens: 0 }, { shape: 'ctx-2' })

export const register: Register = on => {
  let limit = 110_000 // same threshold as the guard hook (swarmod.mjs)

  on('session.start', async ($, e, next) => {
    limit = Number(await $.env.get('SWARMOD_HANDOFF_TOKENS')) || limit
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    if (e.context.tokens !== undefined) await update($, ctx, () => ({ tokens: e.context.tokens ?? 0 }))
    return next(e)
  })

  // Above the chat input, full width, like the ponytail band; other mods share this slot and draw below ours.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { tokens } = await read($, ctx)
    if (e.props.hasSurvey || !tokens) return next(e)
    const below = await next(e).catch(() => undefined) // next(e) rejects when nothing answers beneath
    const percent = Math.round((tokens / limit) * 100)
    const color = percent >= 100 ? '#f87171' : percent >= 70 ? '#fbbf24' : '#4ade80'
    const { Box, Text } = $.ui.resolve(e)
    const mine = (
      <Box flexDirection="row" width={e.props.bodyColumns}>
        <Text color={color}>● context {percent}% of the handoff limit ({Math.round(tokens / 1000)}k/{Math.round(limit / 1000)}k)</Text>
      </Box>
    )
    return below ? <Box flexDirection="column">{mine}{below}</Box> : mine
  }).catch(($, e, next) => next(e))
}
