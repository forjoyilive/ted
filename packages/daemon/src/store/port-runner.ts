import type { MessagePort, TransferListItem } from 'node:worker_threads'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import { WorkerError, WorkerReceiveError } from 'effect/workers/WorkerError'
import * as WorkerRunner from 'effect/workers/WorkerRunner'

export function portRunnerLayer(port: MessagePort) {
  return Layer.succeed(WorkerRunner.WorkerRunnerPlatform)({
    start: <O, I>() =>
      Effect.sync(() => {
        const runner: WorkerRunner.WorkerRunner<O, I> = {
          sendUnsafe: (_portId, message, transfers) =>
            // SAFETY: Effect's RPC protocol passes only transferable objects it collected from the message.
            port.postMessage([1, message], transfers as readonly TransferListItem[] | undefined),
          send: (portId, message, transfers) =>
            Effect.sync(() => runner.sendUnsafe(portId, message, transfers)),
          run: <A, E, R>(handler: (portId: number, message: I) => Effect.Effect<A, E, R> | void) =>
            Effect.scopedWith(
              Effect.fnUntraced(function* (scope) {
                const closed = Deferred.makeUnsafe<void, WorkerError>()
                const trackFiber = Fiber.runIn(scope)
                const runFork = Effect.runForkWith(yield* Effect.context<R>())
                const onMessage = (message: WorkerRunner.PlatformMessage<I>) => {
                  if (message[0] === 1) {
                    port.close()
                    Deferred.doneUnsafe(closed, Exit.void)
                    return
                  }
                  const result = handler(0, message[1])
                  if (!Effect.isEffect(result)) return
                  const fiber = runFork(result)
                  fiber.addObserver((exit) => {
                    if (exit._tag === 'Failure' && !Cause.hasInterruptsOnly(exit.cause)) {
                      runFork(Effect.logError('unhandled error in worker', exit.cause))
                    }
                  })
                  trackFiber(fiber)
                }
                const onMessageError = (cause: Error) =>
                  Deferred.doneUnsafe(
                    closed,
                    new WorkerError({
                      reason: new WorkerReceiveError({
                        message: 'received messageerror event',
                        cause,
                      }),
                    }),
                  )
                port.on('message', onMessage)
                port.on('messageerror', onMessageError)
                yield* Scope.addFinalizer(
                  scope,
                  Effect.sync(() => {
                    port.off('message', onMessage)
                    port.off('messageerror', onMessageError)
                  }),
                )
                port.postMessage([0])
                return yield* Deferred.await(closed)
              }),
            ),
        }
        return runner
      }),
  })
}
