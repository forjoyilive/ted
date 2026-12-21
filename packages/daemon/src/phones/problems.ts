import {
  type Banner,
  bannerOrder,
  type DaemonEvent,
  isShowing,
  type PhoneProblem,
  type PhoneProblemsBody,
  phoneProblemFactoryMax,
  phoneProblemsMax,
  phoneProblemTextMax,
} from '@ted/protocol'
import { redactSecrets } from '../redact.ts'
import { fillPage, pageRows } from './fit.ts'

export interface PhoneProblemSource {
  banners(): Banner[]
  factoryName(factoryId: string): string | undefined
  subscribe(listener: (event: DaemonEvent) => void): () => void
}

export const everyFactoryTitle = 'Ted'

function cutChars(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

export function stopsWork(source: Pick<PhoneProblemSource, 'banners'>): Banner[] {
  return source.banners().filter((banner) => banner.severity === 'stops-work')
}

export function phoneProblems(
  source: Pick<PhoneProblemSource, 'banners' | 'factoryName'>,
): PhoneProblemsBody {
  const banners = stopsWork(source)
    .filter((banner) => isShowing(banner))
    .sort(bannerOrder)
    .slice(0, phoneProblemsMax)
  const rows = pageRows(banners, (banner): PhoneProblem => {
    const factory =
      banner.factoryId === undefined ? undefined : source.factoryName(banner.factoryId)
    return {
      id: banner.id,
      ...(banner.factoryId !== undefined && {
        factory: cutChars(factory ?? 'A removed Factory', phoneProblemFactoryMax),
      }),
      text: cutChars(redactSecrets(banner.text), phoneProblemTextMax),
      raisedAt: banner.raisedAt,
      dismissible: true,
    }
  })
  const { rows: problems } = fillPage(rows, { empty: { problems: [] } })
  return { problems }
}

export function problemNotificationKey(banner: Pick<Banner, 'id'>): string {
  return `problem:${banner.id}`
}
