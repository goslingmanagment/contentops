import { formatNumber, type HubOrder } from '@contentops/contracts'
import { Button } from '@contentops/ui/components/button'
import { FieldHeader, HeaderAction } from '@contentops/ui/components/field-header'
import { IntegrationLine } from '@contentops/ui/components/integration-line'
import { EmptyState, ErrorLine } from '@contentops/ui/components/state-lines'
import { UiLink } from '@contentops/ui/components/ui-link'
import { ExternalLinkIcon, PlusIcon, RefreshCwIcon } from 'lucide-react'
import { type ReactNode, useMemo } from 'react'
import { useHref } from '@/app/use-href'
import { useClock } from '@/data/api-session'
import { useHubOrderList } from '@/data/hub-orders'
import { useRole } from '@/data/session'
import { useKeyboardShortcut } from '@/lib/use-keyboard-shortcut'
import { useMediaQuery } from '@/lib/use-media-query'
import { CustomsViewSwitch } from '@/screens/library/shared/customs-view-switch'
import { ShootingTabs } from '@/screens/shooting/shooting-tabs'
import { FieldLayout } from '@/shell/field/field-layout'
import { QueryErrorLine } from '@/shell/field/query-error-line'
import { RefreshStrip } from '@/shell/field/refresh-strip'
import { useCurrentModel } from '@/shell/model/model-context'
import { useCustomsCount, useCustomsCrumbs } from '../customs-crumbs'
import { OrdersSkeleton } from '../orders-skeleton'
import { HubOrderPanel } from './hub-order-panel'
import { HubOrderRow } from './hub-order-row'
import {
  HUB_GROUP_ORDER,
  type HubOrderGroup,
  hubGroupLabel,
  hubGroupOf,
  readLine,
} from './hub-order-text'
import { useHubOrderActions } from './use-hub-order-actions'

/**
 * Где стоит список: в Библиотеке — «Кастомы › Заказы» с крошкой «Библиотека» и вкладками видов
 * Кастомов; в «Съёмке» — её заголовок и вкладки «Кастомы · ТЗ». Остальное одно.
 */
export type HubOrdersPlace = 'library' | 'shooting'

interface HubOrdersViewProps {
  place: HubOrdersPlace
  /** Заказ в панели; `null` — панель закрыта. */
  selectedCode: string | null
  onSelect: (code: string) => void
  onClosePanel: () => void
}

/**
 * «Кастомы › Заказы» в Библиотеке (пакет N) и «Съёмка › Кастомы» (пакет C3): дом заказа — Hub. Здесь
 * заказы Hub от «Проверен» до «Снят» — передать модели, у модели, правка, просрочено, снято, —
 * по коду Hub, со сроком, пожеланием фана и файлами, что держит ContentOps. Шаги съёмки
 * пишутся в Hub от имени человека; новый заказ записывают в Workboard; заказы ContentOps до Hub
 * — в «Архиве заказов». Hub недоступен — экран показывает последнее чтение и время.
 */
export function HubOrdersView({ place, selectedCode, onSelect, onClosePanel }: HubOrdersViewProps) {
  const model = useCurrentModel()
  const role = useRole()
  const editable = role === 'owner' || role === 'manager'
  const list = useHubOrderList(model.code)
  const actions = useHubOrderActions()
  const narrow = useMediaQuery('(max-width: 1319px)')
  // На телефоне панель заказа закрывает список: кнопки шапки под ней не нужны (и не лезут поверх).
  const phone = useMediaQuery('(max-width: 639px)')
  const now = useClock().now()
  const href = useHref()
  useKeyboardShortcut({ code: 'Escape', enabled: selectedCode !== null }, onClosePanel)

  const data = list.data
  const groups = useMemo(() => {
    const byGroup = new Map<HubOrderGroup, HubOrder[]>()
    for (const order of data?.items ?? []) {
      const group = hubGroupOf(order)
      byGroup.set(group, [...(byGroup.get(group) ?? []), order])
    }
    return HUB_GROUP_ORDER.flatMap((group) => {
      const orders = byGroup.get(group)
      return orders ? [{ group, orders }] : []
    })
  }, [data])
  const line = data ? readLine(data, now) : null
  const archiveHref = href({
    to: '/$model/library/customs',
    params: { model: model.code },
    search: { view: 'archive' },
  })

  const headerActions = (
    <>
      {editable ? (
        <HeaderAction
          icon={<RefreshCwIcon />}
          label="Обновить"
          pending={actions.refreshing}
          onClick={() => actions.refresh()}
        />
      ) : null}
      {data?.board_url ? (
        <Button variant="secondary" asChild>
          <a href={data.board_url} target="_blank" rel="noreferrer">
            <PlusIcon />
            Записать кастом
            <ExternalLinkIcon aria-hidden />
          </a>
        </Button>
      ) : null}
    </>
  )

  return (
    <FieldLayout
      aside={
        selectedCode ? (
          <HubOrderPanel
            code={selectedCode}
            accounts={model.accounts}
            width={narrow ? 'narrow' : 'wide'}
            actions={actions}
            onClose={onClosePanel}
          />
        ) : null
      }
    >
      {place === 'library' ? (
        <LibraryOrdersHeader actions={phone && selectedCode ? null : headerActions} />
      ) : (
        <FieldHeader
          title="Съёмка"
          count={data?.items.length}
          nav={<ShootingTabs value="customs" />}
          actions={phone && selectedCode ? null : headerActions}
        />
      )}
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-6 gap-y-1 pb-1">
        {line ? <IntegrationLine state={line.state}>{line.text}</IntegrationLine> : <span />}
        <UiLink
          href={archiveHref}
          className="shrink-0 text-ink-3 text-sm underline-offset-4 hover:underline"
        >
          Архив заказов ContentOps
        </UiLink>
      </div>
      <RefreshStrip active={list.isFetching && data !== undefined} />
      <div className="@container -mx-7 flex min-h-0 flex-1 flex-col overflow-y-auto px-7 pt-2 pb-8">
        <QueryErrorLine query={list} hasData={data !== undefined} />
        {list.isPending ? <OrdersSkeleton /> : null}
        {data && groups.length === 0 && data.read_error ? (
          // The read failed or was refused: said as it is, never «Заказов в съёмке нет».
          <ErrorLine message="Заказы не загрузились" onRetry={() => void list.refetch()} />
        ) : null}
        {data && groups.length === 0 && !data.read_error ? (
          <EmptyState>
            {data.read_at
              ? 'Заказов в съёмке нет: новые появятся, когда их проверят в Workboard'
              : 'Заказы ещё не загружены'}
          </EmptyState>
        ) : null}
        {groups.map(({ group, orders }) => (
          <section key={group} aria-label={hubGroupLabel(group, model.name_genitive)}>
            <div className="flex h-11 items-end px-2 pb-2">
              <h2 className="flex items-baseline gap-2 text-lg">
                {hubGroupLabel(group, model.name_genitive)}
                <span className="font-normal text-ink-3 text-sm tabular-nums">
                  {formatNumber(orders.length)}
                </span>
              </h2>
            </div>
            <ul className="-mx-2 flex flex-col">
              {orders.map((order) => (
                <li key={order.code}>
                  <HubOrderRow
                    order={order}
                    accounts={model.accounts}
                    selected={order.code === selectedCode}
                    onOpen={() => onSelect(order.code)}
                  />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </FieldLayout>
  )
}

/**
 * Шапка Кастомов в Библиотеке, как у архива и «Переделки в PPV»: крошка «Библиотека», «Кастомы 197»,
 * вкладки видов. Число кастомов — из индекса каталога: у «Только кастомы» Библиотеки нет, и в «Съёмке»
 * индекс не запрашивается.
 */
function LibraryOrdersHeader({ actions }: { actions: ReactNode }) {
  const crumbs = useCustomsCrumbs()
  const customsCount = useCustomsCount()
  return (
    <FieldHeader
      crumbs={crumbs}
      title="Кастомы"
      count={customsCount}
      nav={<CustomsViewSwitch value="orders" />}
      actions={actions}
    />
  )
}
