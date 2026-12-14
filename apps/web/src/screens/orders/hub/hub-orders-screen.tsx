import { getRouteApi, Navigate, useNavigate } from '@tanstack/react-router'
import { z } from 'zod'
import { useRole } from '@/data/session'
import { useHistoryState } from '@/lib/use-history-state'
import { useCurrentModel } from '@/shell/model/model-context'
import { HubOrdersView } from './hub-orders-view'

const SelectedSchema = z.string().nullable()

/**
 * Кастомы › Заказы `/<модель>/library/customs?view=orders` (пакет N): заказы Hub в Библиотеке.
 * Открытый заказ — выделение в записи истории, как у архива заказов. У «Только кастомы»
 * Библиотеки нет: адрес ведёт в «Съёмку», там тот же список.
 */
export function HubOrdersScreen() {
  const role = useRole()
  const model = useCurrentModel().code
  if (role === 'customs') return <Navigate to="/$model/shooting" params={{ model }} replace />
  return <LibraryHubOrders />
}

function LibraryHubOrders() {
  const [selected, setSelected] = useHistoryState('hub-orders:selected', SelectedSchema, () => null)
  return (
    <HubOrdersView
      place="library"
      selectedCode={selected}
      onSelect={setSelected}
      onClosePanel={() => setSelected(null)}
    />
  )
}

const orderRoute = getRouteApi('/_shell/$model/library/customs/orders/$order')

/**
 * Заказ Hub по своему адресу `/<модель>/library/customs/orders/K-12`: список Заказов с этим
 * заказом в панели. У «Только кастомы» — «Съёмка» с открытым заказом.
 */
export function HubOrderScreen() {
  const { order } = orderRoute.useParams()
  const role = useRole()
  const model = useCurrentModel().code
  if (role === 'customs') {
    return <Navigate to="/$model/shooting" params={{ model }} search={{ order }} replace />
  }
  return <LibraryHubOrder order={order} />
}

function LibraryHubOrder({ order }: { order: string }) {
  const model = useCurrentModel().code
  const navigate = useNavigate()
  return (
    <HubOrdersView
      place="library"
      selectedCode={order}
      onSelect={(code) =>
        void navigate({
          to: '/$model/library/customs/orders/$order',
          params: { model, order: code },
          replace: true,
        })
      }
      onClosePanel={() =>
        void navigate({
          to: '/$model/library/customs',
          params: { model },
          search: { view: 'orders' as const },
          replace: true,
        })
      }
    />
  )
}
