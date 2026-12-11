import {
  type Comment,
  type CommentAnswer,
  checkFailedChoice,
  checkRetryChoice,
  type Task,
} from '@ted/protocol'
import { RequestError } from '../errors.ts'
import type { StoredTask, TedStore } from '../store/index.ts'

export type CheckAnswer = 'retry' | 'failed' | 'interrupted'

export interface CheckQuestionDeps {
  store: Pick<TedStore, 'getComment' | 'persisted'>
  answerRequest(
    task: Task,
    comment: Comment,
    answer: CommentAnswer,
    lineComments?: readonly string[],
  ): Comment
  drafts(taskId: string): string[]
  find(taskId: string): StoredTask
  stopping: AbortSignal
}

export function createCheckQuestions(deps: CheckQuestionDeps) {
  const waiting = new Map<string, (choice: string | undefined) => void>()

  async function wait(question: Comment, signal: AbortSignal): Promise<CheckAnswer> {
    const choice = await chosen(question, signal)
    if (choice !== undefined) return choice === checkFailedChoice ? 'failed' : 'retry'
    return 'interrupted'
  }

  async function chosen(question: Comment, signal: AbortSignal): Promise<string | undefined> {
    const choice = await new Promise<string | undefined>((resolve) => {
      waiting.set(question.id, resolve)
      if (signal.aborted) resolve(undefined)
      else signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    waiting.delete(question.id)
    if (choice !== undefined) return choice
    const open = deps.store.getComment(question.id)
    if (open && !open.answer && !deps.stopping.aborted) {
      deps.answerRequest(deps.find(question.taskId), open, {
        kind: 'withdrawn',
        at: new Date().toISOString(),
        cancelled: true,
      })
      await deps.store.persisted()
    }
    return undefined
  }

  async function post(create: () => Comment, signal: AbortSignal): Promise<CheckAnswer> {
    const question = create()
    const answered = wait(question, signal)
    const settled = answered.then(
      () => undefined,
      () => undefined,
    )
    try {
      await deps.store.persisted()
    } catch (error) {
      waiting.get(question.id)?.(undefined)
      await settled
      throw error
    }
    return answered
  }

  async function answer(
    task: StoredTask,
    comment: Comment,
    choice: string | undefined,
    text: string,
    onlyWhileWaiting: boolean,
  ): Promise<Comment> {
    const choices = comment.choices ?? [checkRetryChoice, checkFailedChoice]
    if (choice === undefined || !choices.includes(choice))
      throw new RequestError(400, `answer with ${choices.join(' or ')}`)
    const open = deps.store.getComment(comment.id)
    if (open?.answer) throw new RequestError(409, 'this request has already been answered')
    if (onlyWhileWaiting && !waiting.has(comment.id))
      throw new RequestError(409, 'Ted is no longer waiting for this answer')
    const answered = deps.answerRequest(
      task,
      comment,
      { kind: 'answered', at: new Date().toISOString(), choice, ...(text !== '' && { text }) },
      deps.drafts(task.id),
    )
    await deps.store.persisted()
    waiting.get(comment.id)?.(choice)
    return deps.store.getComment(answered.id) ?? answered
  }

  return { wait, chosen, post, answer }
}
