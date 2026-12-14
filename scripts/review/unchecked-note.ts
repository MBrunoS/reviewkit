import type { UncheckedReason } from './evidence'

/** What each recorded reason means to the person reading the report. The stage that recorded it doesn't. */
const REASON_TEXT: Record<UncheckedReason, string> = {
  limit: 'stopped by a limit',
  budget: 'stopped by the token budget',
  blocked: 'blocked',
  headless: 'needs the running app or a person',
}

/** The report's "Not checked" note: one line for one item, a list for more, in words and with no stage names or settings. */
export function uncheckedNote(items: { what: string; reason: UncheckedReason }[], text: (value: string) => string): string {
  const line = (item: { what: string; reason: UncheckedReason }) => `${text(item.what)} (${REASON_TEXT[item.reason]})`
  if (!items.length) return ''
  return items.length === 1 ? `Not checked: ${line(items[0])}` : `Not checked:\n${items.map((item) => `- ${line(item)}`).join('\n')}`
}
