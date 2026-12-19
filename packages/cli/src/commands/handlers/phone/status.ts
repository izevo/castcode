import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { PhoneLink } from "../../../services/phone-link"

export default Runtime.handler(
  Commands.commands.phone.commands.status,
  Effect.fn("cli.phone.status")(function* () {
    process.stdout.write(yield* Effect.promise(() => PhoneLink.status()))
  }),
)
