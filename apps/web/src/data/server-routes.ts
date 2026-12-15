import { type ApiRoutes, apiRoutes, type Route } from '@contentops/contracts'

type ServerRoutes = { [Area in keyof ApiRoutes]?: 'all' | readonly (keyof ApiRoutes[Area])[] }

/**
 * Пути API, на которые уже отвечает сервер: область таблицы маршрутов целиком (`'all'`) или
 * её пути по именам, например `{ auth: 'all', settings: 'all', plan: ['norm', 'updateNorm'] }`.
 * Экраны переходят на сервер по областям — дописыванием сюда. Остальное в разработке
 * отвечает заглушка (`@contentops/mock-api`); в сборке продукта заглушки нет и все запросы
 * идут на сервер.
 */
export const SERVER_ROUTES: ServerRoutes = {
  auth: 'all',
  admin: [
    'me',
    'models',
    'people',
    'agents',
    'issueToken',
    'revokeToken',
    'integrations',
    'updateIntegration',
    'thresholds',
    'updateThreshold',
    'removeThreshold',
    'state',
    'counters',
    'tags',
    'operation',
    'verifyBlobs',
  ],
  settings: [
    'addPerson',
    'updatePerson',
    'addAgent',
    'updateAgent',
    'revokePersonSessions',
    'revokeAccess',
    'modelPeople',
    'personGrants',
    'mySessions',
    'revokeMySession',
    'updateProfile',
    'changePassword',
    'closeFirstDay',
    'addModel',
    'addAccount',
    'connectIntegration',
    'ai',
    'pauseQueue',
    'updateTag',
    'mergeTag',
    'addContractor',
    'updateContractor',
  ],
  // План и задачи (4а); «Сверить» — этап 5.
  plan: 'all',
  check: 'all',
  journal: 'all',
  // Каталог (2а); скачивания, кадры мастера, обложка и версии фупа — медиаконвейер (2б).
  objects: [
    'catalogIndex',
    'pageSummaries',
    'list',
    'recent',
    'deleted',
    'resolve',
    'search',
    'searchFile',
    'notUploaded',
    'alreadyUploaded',
    'get',
    'updateField',
    'confirmMarkup',
    'setFlags',
    'saveFrameCheck',
    'addLink',
    'confirmLink',
    'removeLink',
    'uploadNow',
    'makePpv',
    'changeType',
    'remove',
    'restore',
    'download',
  ],
  objectFiles: [
    'reorder',
    'pick',
    'assign',
    'remove',
    'setPurpose',
    'extractShoot',
    'merge',
    'move',
    'copyOf',
    'notContent',
    'masterVersion',
    'makeMaster',
    'download',
    'makePhotos',
    'makeCover',
    'buildFypVersions',
  ],
  operations: 'all',
  media: 'all',
  objectBatch: 'all',
  markup: 'all',
  // Заказы кастомов (4б): с 12.11.2026 — архив; заказы живут в Hub (пакет N).
  orders: 'all',
  hubOrders: 'all',
  shootingTasks: 'all',
  waiting: 'all',
  publications: 'all',
  stats: 'all',
  inbox: [
    'list',
    'get',
    'update',
    // Разметка агента (SPEC §6.1).
    'mark',
    'files',
    'decide',
    'accept',
    'acceptMany',
    'setType',
    'merge',
    'split',
    'reject',
    'retry',
    'restore',
    // Веб-загрузка (2в): байты по tus, последний шаг — эта команда.
    'upload',
    'download',
    'source',
    // «Копии кастомов» (SPEC §6.2).
    'alerts',
    'dismissAlert',
  ],
  // Промо (4в): папки каналов, подборки, передачи и подрядчики.
  promo: 'all',
  // «Разбор старого» и импорт легаси (этап 3).
  legacy: 'all',
}

/** План и задачи — на сервере: экраны берут «сегодня» по настоящим часам, а не заглушки. */
export const SERVER_CLOCK = SERVER_ROUTES.plan === 'all'

const onServer = new Set<Route>(
  Object.entries(SERVER_ROUTES).flatMap(([area, names]) => {
    const routes: Record<string, Route> = apiRoutes[area as keyof ApiRoutes]
    const picked: readonly string[] = names === 'all' ? Object.keys(routes) : (names ?? [])
    return picked.flatMap((name) => routes[name] ?? [])
  }),
)

/** Путь из списка `SERVER_ROUTES`: в разработке он идёт на сервер, а не в заглушку. */
export function isServerRoute(route: Route): boolean {
  return onServer.has(route)
}
