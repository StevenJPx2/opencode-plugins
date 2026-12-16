import { Plugin } from "@opencode/plugin"
import { register } from "./handoff.ts"

export default Plugin.define({
  id: "handoff",
  async setup(ctx) {
    const { stop } = await register(ctx, Date.now)

    return stop
  },
})
