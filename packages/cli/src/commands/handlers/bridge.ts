import { Effect } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { PhoneBridge } from "../../services/phone-bridge"

export default Runtime.handler(
  Commands.commands.bridge,
  Effect.fn("cli.bridge")(function* () {
    yield* Effect.promise(() => PhoneBridge.run())
  }),
)
