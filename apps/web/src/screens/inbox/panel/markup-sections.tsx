import {
  formatDuration,
  formatWhen,
  type InboxGroup,
  type InboxMarkup,
  type Instant,
} from '@contentops/contracts'
import { Badge } from '@contentops/ui/components/badge'
import { Button } from '@contentops/ui/components/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@contentops/ui/components/collapsible'
import { InfoSection } from '@contentops/ui/components/info-panel'
import { StatusSign } from '@contentops/ui/components/status-sign'
import { cn } from '@contentops/ui/lib/utils'
import { ChevronDownIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { OrderLine } from './order-line'

/**
 * «Разметка» (DESIGN §4.8): что агент понял о группе и что проверил — читается сверху вниз
 * за несколько секунд. Название, заказ, «В кадре» и теги — это поля группы: агент пишет их
 * так же, как человек, и с ними они уйдут в объект. Сомнения — со знаком ◆.
 */
export function MarkupSection({
  group,
  markup,
  now,
  onMoment,
}: {
  group: InboxGroup
  markup: InboxMarkup
  now: Instant
  /** «3:42» у проверки: включить это видео с этого места. */
  onMoment: (fileKey: string, seconds: number) => void
}) {
  const { fields } = group
  return (
    <InfoSection
      title="Разметка"
      aside={
        <span className="text-ink-3">
          {markup.by.name} · {formatWhen(markup.at, now)}
        </span>
      }
    >
      <dl className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-base">
        {fields.title ? <Row label="Название">{fields.title}</Row> : null}
        {fields.order_id ? (
          <Row label="Заказ">
            <OrderLine orderId={fields.order_id} />
          </Row>
        ) : null}
        {fields.description ? <Row label="В кадре">{fields.description}</Row> : null}
        {fields.tags.length > 0 ? (
          <Row label="Теги">
            <span className="flex flex-wrap gap-1">
              {fields.tags.map((tag) => (
                <Badge key={tag}>{tag}</Badge>
              ))}
            </span>
          </Row>
        ) : null}
      </dl>
      {markup.checks.length > 0 ? (
        <ul className="flex flex-col gap-1.5 pt-1 text-sm">
          {markup.checks.map((check) => (
            <li key={check.text} className="flex items-start gap-2">
              <StatusSign kind={check.ok ? 'done' : 'turn'} className="mt-0.5 shrink-0" />
              {/* Long checks (up to 320 characters) wrap; a long word breaks rather than overflows. */}
              <span
                className={cn(
                  'min-w-0 break-words',
                  check.ok ? 'text-muted-foreground' : 'text-attention-ink',
                )}
              >
                {check.text}
                {check.file_key && check.at_s !== undefined ? (
                  <>
                    {' · '}
                    <Button
                      variant="link"
                      size="inline"
                      className="text-sm tabular-nums"
                      onClick={() => onMoment(check.file_key as string, check.at_s as number)}
                    >
                      {formatDuration(check.at_s)}
                    </Button>
                  </>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </InfoSection>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground text-sm leading-6">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  )
}

/** «Из переписки»: сообщения, по которым агент решил, что это и куда; действия — серым. */
export function MarkupContext({ markup }: { markup: InboxMarkup }) {
  if (markup.context.length === 0) {
    return null
  }
  return (
    <InfoSection title="Из переписки">
      <ul className="flex flex-col gap-3">
        {markup.context.map((message, index) => (
          // Сообщения не меняют порядок: номер — устойчивый ключ.
          <li key={index} className="flex flex-col gap-0.5">
            <span className="flex items-baseline justify-between gap-3 text-sm">
              <span className="truncate text-muted-foreground">{message.author}</span>
              <span className="shrink-0 text-ink-3 tabular-nums">{message.at}</span>
            </span>
            <span className={message.action ? 'text-muted-foreground' : undefined}>
              {message.text}
            </span>
          </li>
        ))}
      </ul>
    </InfoSection>
  )
}

/** Поля для правки, пока человек с разметкой согласен, — свёрнуты под «Изменить разметку». */
export function MarkupFields({ children }: { children: ReactNode }) {
  return (
    <Collapsible className="border-border border-t pt-3">
      <CollapsibleTrigger className="group flex h-8 w-full items-center justify-between rounded-sm text-ink-3 text-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        Изменить разметку
        <ChevronDownIcon className="size-4 transition-transform duration-120 group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-3">{children}</CollapsibleContent>
    </Collapsible>
  )
}
