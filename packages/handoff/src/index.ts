import { Plugin } from "@opencode/plugin"
import { register } from "./handoff.ts"
import { parseOptions } from "./idle.ts"

export default Plugin.define({
  id: "handoff",
  async setup(ctx) {
    const { stop } = await register(ctx, Date.now, parseOptions(ctx.options))

    return stop
  },
})
