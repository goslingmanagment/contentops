import { type Model, mskDate } from '@contentops/contracts'
import { NavItem } from '@contentops/ui/components/nav-item'
import { useLocation } from '@tanstack/react-router'
import {
  BellIcon,
  CalendarDaysIcon,
  ClapperboardIcon,
  FolderIcon,
  HistoryIcon,
  InboxIcon,
} from 'lucide-react'
import { useHref } from '@/app/use-href'
import { useClock } from '@/data/api-session'
import { useModelCounters } from '@/data/counters'
import { useRole } from '@/data/session'
import { useWaiting } from '@/data/waiting'
import { sectionOfPath } from '../section-of-path'

interface SectionNavProps {
  model: Model
  collapsed: boolean
}

/** Счётчик пункта: у пункта либо число, либо ничего (DESIGN §2.2). */
function countOrNothing(value: number | undefined): number | undefined {
  return value !== undefined && value > 0 ? value : undefined
}

/** Раздел, который подсвечен: только у адресов своей модели. */
function useActiveSection(model: Model) {
  const pathname = useLocation({ select: (location) => location.pathname })
  return pathname.split('/')[1] === model.code ? sectionOfPath(pathname) : null
}

/**
 * Четыре раздела образца 1б (DESIGN §2.2); у читателя нет «Приехало». У «Только кастомы» —
 * своё короткое меню. Экраны вне меню (DESIGN §2.4а) открываются по адресу.
 */
export function SectionNav(props: SectionNavProps) {
  const role = useRole()
  return role === 'customs' ? <CustomsNav {...props} /> : <StaffNav {...props} />
}

function StaffNav({ model, collapsed }: SectionNavProps) {
  const href = useHref()
  const role = useRole()
  const counters = useModelCounters(model.code)
  const today = mskDate(useClock().now())
  const active = useActiveSection(model)
  const params = { model: model.code }

  return (
    <nav aria-label="Разделы" className="flex flex-col gap-0.5">
      {role === 'reader' ? null : (
        <NavItem
          href={href({ to: '/$model/inbox', params })}
          icon={InboxIcon}
          label="Приехало"
          count={countOrNothing(counters?.inbox)}
          active={active === 'inbox'}
          collapsed={collapsed}
        />
      )}
      <NavItem
        href={href({ to: '/$model/library', params })}
        icon={FolderIcon}
        label="Библиотека"
        active={active === 'library'}
        collapsed={collapsed}
      />
      <NavItem
        href={href({ to: '/$model/plan/$date', params: { ...params, date: today } })}
        icon={CalendarDaysIcon}
        label="План"
        count={countOrNothing(counters?.plan)}
        countTone={counters?.plan_missed ? 'danger' : 'muted'}
        active={active === 'plan'}
        collapsed={collapsed}
      />
      <NavItem
        href={href({ to: '/$model/journal', params })}
        icon={HistoryIcon}
        label="Журнал"
        active={active === 'journal'}
        collapsed={collapsed}
      />
    </nav>
  )
}

/** «Только кастомы»: «Съёмка · Ждут вас»; счётчик дел — из списка Hub. */
function CustomsNav({ model, collapsed }: SectionNavProps) {
  const href = useHref()
  const role = useRole()
  const waiting = useWaiting(model.code, role)
  const active = useActiveSection(model)
  const params = { model: model.code }

  return (
    <nav aria-label="Разделы" className="flex flex-col gap-0.5">
      <NavItem
        href={href({ to: '/$model/shooting', params })}
        icon={ClapperboardIcon}
        label="Съёмка"
        active={active === 'shooting'}
        collapsed={collapsed}
      />
      <NavItem
        href={href({ to: '/$model/waiting', params })}
        icon={BellIcon}
        label="Ждут вас"
        count={countOrNothing(waiting.total)}
        active={active === 'waiting'}
        collapsed={collapsed}
      />
    </nav>
  )
}
