import type { InboxGroup } from '@contentops/contracts'
import { Button } from '@contentops/ui/components/button'
import { Popover, PopoverContent, PopoverTrigger } from '@contentops/ui/components/popover'
import { type Ref, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useUploads } from '@/shell/upload/upload-context'
import type { IntakeActions } from '../shared/use-intake-actions'
import {
  draftActionsOf,
  type PlaceModel,
  type PrimaryKind,
  placeModelOf,
  type SecondaryKind,
} from './draft-actions'
import { ExtendPopover } from './extend-popover'
import { RejectPopover } from './reject-popover'
import { TypeButtons } from './type-buttons'

/**
 * Откуда открыли всплывашку: клавишей из списка — туда и вернётся фокус после неё, чтобы
 * цифры, стрелки и `Space` снова работали (§3.12); иначе — на кнопку, как обычно (§7.8).
 */
export type PopoverOrigin = 'list' | 'panel'

/** Что панель умеет по команде извне: клавиши `1` `2` `3`, `Enter` и меню группы. */
export interface ActionBarHandle {
  primary: () => void
  /** Второй вариант: «Дополнить…» или «Оставить в каталоге». */
  second: (origin?: PopoverOrigin) => void
  extend: (origin?: PopoverOrigin) => void
  reject: (origin?: PopoverOrigin) => void
  /** Клавиша `3`: третья кнопка — «Не контент» у готовой группы, иначе «Отклонить…». */
  third: (origin?: PopoverOrigin) => void
  focus: () => void
}

interface DraftActionBarProps {
  group: InboxGroup
  actions: IntakeActions
  /** «Ждать» у пропавшей с Я.Диска: группа остаётся, фокус идёт дальше. */
  onSkip: () => void
  /** Вернуть фокус в список групп — после всплывашки, открытой клавишей оттуда. */
  onReturnToList: () => void
  /** Вторая дорога выбрана: дополнение или исправление принимается новым объектом. */
  separate: boolean
  onSeparateChange: (separate: boolean) => void
  /** «Сначала посмотрите видео · 2 из 8»: пока не все видео группы включены. */
  watchReason?: string | null
  handleRef: Ref<ActionBarHandle>
}

type OpenPopover = 'extend' | 'reject' | 'type' | null

/**
 * Кнопки сверху панели, всегда в видимой зоне (DESIGN §4.8): главная синяя, под ней
 * «Дополнить…» и «Отклонить…», ниже одна строка — причина или вторая дорога.
 */
export function DraftActionBar({
  group,
  actions,
  onSkip,
  onReturnToList,
  separate,
  onSeparateChange,
  watchReason = null,
  handleRef,
}: DraftActionBarProps) {
  const model = draftActionsOf(group, separate)
  const place = placeModelOf(group, separate, watchReason)
  const { openUploadDialog } = useUploads()
  const [popover, setPopover] = useState<OpenPopover>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)
  const origin = useRef<PopoverOrigin>('panel')

  useEffect(() => {
    setPopover(null)
  }, [group.id])

  const openPopover = (kind: Exclude<OpenPopover, null>, from: PopoverOrigin) => {
    origin.current = from
    setPopover(kind)
  }
  // Всплывашка, открытая из списка, отдаёт фокус списку, а не своей кнопке.
  const onCloseAutoFocus = (event: Event) => {
    if (origin.current === 'list') {
      event.preventDefault()
      onReturnToList()
    }
    origin.current = 'panel'
  }

  const runPrimary: Record<PrimaryKind, () => void> = {
    accept: () => actions.accept(group, model.primary.command),
    retry: () => actions.retry(group.id),
    wait: onSkip,
    reupload: () => openUploadDialog(),
    substitute: () => actions.decide(group, { decision: 'substitute_montage', substitute: true }),
  }
  const runSecondary: Record<SecondaryKind, (from: PopoverOrigin) => void> = {
    extend: (from) => openPopover('extend', from),
    reject: (from) => openPopover('reject', from),
    keep_in_catalog: () =>
      actions.decide(group, { decision: 'substitute_montage', substitute: false }),
  }
  const primary = () => {
    if (model.primary.enabled) {
      runPrimary[model.primary.kind]()
    }
  }
  const [second] = model.secondary

  const remove = () => actions.reject([group.id], place?.removeReason ?? null, 'Убрано')
  const runPlace = (run: 'accept' | 'remove') =>
    run === 'remove' ? remove() : actions.accept(group, model.primary.command)

  useImperativeHandle(handleRef, () => ({
    primary: () => {
      if (!place) {
        primary()
      } else if (place.primary.enabled) {
        runPlace(place.primary.run)
      }
    },
    second: (from = 'panel') => {
      if (place) {
        openPopover('type', from)
      } else if (second && second !== 'reject') {
        runSecondary[second](from)
      }
    },
    third: (from = 'panel') => {
      if (place?.third && (place.third.run === 'remove' || place.placeable)) {
        runPlace(place.third.run)
      } else if (!place && model.secondary.includes('reject')) {
        openPopover('reject', from)
      }
    },
    extend: (from = 'panel') => {
      if (model.secondary.includes('extend')) {
        openPopover('extend', from)
      }
    },
    reject: (from = 'panel') => {
      if (model.secondary.includes('reject')) {
        openPopover('reject', from)
      }
    },
    focus: () => primaryRef.current?.focus(),
  }))

  const pending =
    (model.primary.kind === 'accept' && actions.accepting) ||
    (model.primary.kind === 'retry' && actions.retrying) ||
    (model.primary.kind === 'substitute' && actions.deciding)

  if (place) {
    return (
      <PlaceBar
        group={group}
        place={place}
        actions={actions}
        popover={popover}
        onPopoverChange={(next) => (next ? openPopover(next, 'panel') : setPopover(null))}
        onCloseAutoFocus={onCloseAutoFocus}
        onRun={runPlace}
        primaryRef={primaryRef}
        pending={actions.accepting || actions.rejecting}
      />
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <Button
        ref={primaryRef}
        disabled={!model.primary.enabled}
        pending={pending}
        onClick={primary}
        className="w-full"
      >
        {model.primary.label}
      </Button>
      <div className="flex gap-2">
        {model.secondary.map((kind) => (
          <SecondaryButton
            key={kind}
            kind={kind}
            group={group}
            open={popover === kind}
            onOpenChange={(open) => {
              if (open && kind !== 'keep_in_catalog') {
                openPopover(kind, 'panel')
              } else {
                setPopover(null)
              }
            }}
            onSelect={() => runSecondary[kind]('panel')}
            onCloseAutoFocus={onCloseAutoFocus}
            actions={actions}
          />
        ))}
      </div>
      <div className="flex min-h-4.5 items-center text-sm">
        {model.note?.kind === 'reason' ? (
          <span className="text-muted-foreground">{model.note.text}</span>
        ) : null}
        {model.note?.kind === 'switch' ? (
          <AlternativeLink
            label={model.note.label}
            onSelect={() => {
              if (model.note?.kind === 'switch') {
                onSeparateChange(model.note.separate)
              }
            }}
          />
        ) : null}
      </div>
    </div>
  )
}

/**
 * Кнопки готовой группы (DESIGN §4.8): главная, под ней «Другое…» и третья. «Дополнить…» и
 * «Отклонить…» открываются из «⋯» и держатся за ряд кнопок.
 */
function PlaceBar({
  group,
  place,
  actions,
  popover,
  onPopoverChange,
  onCloseAutoFocus,
  onRun,
  primaryRef,
  pending,
}: {
  group: InboxGroup
  place: PlaceModel
  actions: IntakeActions
  popover: OpenPopover
  onPopoverChange: (popover: Exclude<OpenPopover, null> | null) => void
  onCloseAutoFocus: (event: Event) => void
  onRun: (run: 'accept' | 'remove') => void
  primaryRef: Ref<HTMLButtonElement>
  pending: boolean
}) {
  const third = place.third
  return (
    <div className="flex flex-col gap-2">
      <Button
        ref={primaryRef}
        disabled={!place.primary.enabled}
        pending={pending}
        onClick={() => onRun(place.primary.run)}
        className="w-full"
      >
        {place.primary.label}
      </Button>
      <ExtendPopover
        group={group}
        open={popover === 'extend'}
        onOpenChange={(open) => onPopoverChange(open ? 'extend' : null)}
        onCloseAutoFocus={onCloseAutoFocus}
        onExtend={(itemId, role) =>
          actions.accept(group, { as: 'default', extend: { item_id: itemId, role } })
        }
        anchorOnly
      >
        <div className="flex gap-2">
          <Popover
            open={popover === 'type'}
            onOpenChange={(open) => onPopoverChange(open ? 'type' : null)}
          >
            <PopoverTrigger asChild>
              <Button variant="outline" className="min-w-0 flex-1">
                Другое…
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              className="w-90 gap-2"
              onCloseAutoFocus={onCloseAutoFocus}
            >
              <p className="text-ink-3 text-sm">Что это?</p>
              <TypeButtons
                label="Что это?"
                value={group.markup?.not_content ? null : group.fields.type}
                onChange={(type) => {
                  onPopoverChange(null)
                  actions.setType([group.id], type)
                }}
              />
            </PopoverContent>
          </Popover>
          {third ? (
            <Button
              variant="outline"
              className="min-w-0 flex-1"
              disabled={third.run === 'accept' && !place.placeable}
              onClick={() => onRun(third.run)}
            >
              {third.label}
            </Button>
          ) : null}
        </div>
      </ExtendPopover>
      <RejectPopover
        open={popover === 'reject'}
        onOpenChange={(open) => onPopoverChange(open ? 'reject' : null)}
        onCloseAutoFocus={onCloseAutoFocus}
        onReject={(reason) => actions.reject([group.id], reason)}
        align="end"
        anchorOnly
      >
        <div className="flex min-h-4.5 items-center text-muted-foreground text-sm">
          {place.reason}
        </div>
      </RejectPopover>
    </div>
  )
}

function AlternativeLink({ label, onSelect }: { label: string; onSelect: () => void }) {
  return (
    <Button variant="link" size="inline" onClick={onSelect} className="text-sm">
      {label}
    </Button>
  )
}

const SECONDARY_LABEL: Record<SecondaryKind, string> = {
  extend: 'Дополнить…',
  reject: 'Отклонить…',
  keep_in_catalog: 'Оставить в каталоге',
}

function SecondaryButton({
  kind,
  group,
  open,
  onOpenChange,
  onSelect,
  onCloseAutoFocus,
  actions,
}: {
  kind: SecondaryKind
  group: InboxGroup
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: () => void
  onCloseAutoFocus: (event: Event) => void
  actions: IntakeActions
}) {
  const button = (
    <Button
      variant="outline"
      className="min-w-0 flex-1"
      onClick={kind === 'keep_in_catalog' ? onSelect : undefined}
    >
      {SECONDARY_LABEL[kind]}
    </Button>
  )
  if (kind === 'extend') {
    return (
      <ExtendPopover
        group={group}
        open={open}
        onOpenChange={onOpenChange}
        onCloseAutoFocus={onCloseAutoFocus}
        onExtend={(itemId, role) =>
          actions.accept(group, { as: 'default', extend: { item_id: itemId, role } })
        }
      >
        {button}
      </ExtendPopover>
    )
  }
  if (kind === 'reject') {
    return (
      <RejectPopover
        open={open}
        onOpenChange={onOpenChange}
        onCloseAutoFocus={onCloseAutoFocus}
        onReject={(reason) => actions.reject([group.id], reason)}
        align="end"
      >
        {button}
      </RejectPopover>
    )
  }
  return button
}
