import { randomBytes, randomUUID } from 'node:crypto'
import { PlanRowSchema } from '@contentops/contracts/domain/plan'
import {
  PublicationCardSchema,
  PublicationsFeedSchema,
} from '@contentops/contracts/domain/publications-screen'
import { StatsMediaCardSchema, StatsScreenSchema } from '@contentops/contracts/domain/stats-screen'
import { SYSTEM_ACTOR, withActorTx } from '@contentops/db'
import {
  type HubCheck,
  HubError,
  type HubPublication,
  type HubPublicationQueue,
  type HubPublicationTargets,
  type HubRedeemed,
  type HubSignedIn,
  type HubSignin,
  type HubSigninUser,
  type PersonDoor,
  type PublicationListQuery,
} from '@contentops/hub'
import { sql } from 'drizzle-orm'
import type { LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setHubPage } from './hub/testing'
import { createCatalogItems } from './testing/catalog-factory'
import { call, newKey, OWNER, signIn, type TestServer, testServer } from './testing/server'

/**
 * «Публикации» AS THE SIGNED-IN PERSON (products plan §2.4, package C2): ContentOps reads Hub's publications only
 * through the person's door with the person's own grant — never with its own key — and shows the model's pages alone.
 * An own account (no grant) is told so in words and Hub is not asked; a refusal, an outage and a grant that is over
 * are each said. The screen asks Hub for the MODEL by Hub's slug (`HUB_MODEL_MAP` reversed), never through a page's
 * binding here: a model whose pages bind nothing and whose slug differs from its code (the test model) shows Hub's
 * pages and posts. Hub, its sign-in and its door are fakes; every name is made up.
 */

/** Hub's models of its pages. */
const MODEL_OF: Record<string, string> = { 'lora-1': 'lora', 'zoe-1': 'zoe', 'test-1': 'test' }
const ofModel = (pageLabel: string | null, modelSlug: string | undefined) =>
  modelSlug === undefined || MODEL_OF[pageLabel ?? ''] === modelSlug

const PUBLIC = 'contentops.example.test'

function publication(id: number, pageLabel: string, status = 'draft'): HubPublication {
  const now = new Date().toISOString()
  const raw = {
    id,
    pageLabel,
    platform: 'fansly',
    kind: 'subscriber_post',
    status,
    version: 1,
    text: `пост ${id}`,
    publishAt: now,
    expiresAt: null,
    priceMills: null,
    media: [
      {
        role: 'media',
        position: 0,
        source: 'vault',
        mediaRef: `m${id}`,
        fileId: null,
        attachment: 0,
        name: null,
      },
    ],
    findings: [],
    blocked: false,
    author: { kind: 'agent', userId: null, agentKeyId: 9 },
    platformPostRef: null,
    statusReason: null,
    withdrawal: null,
    deletion: null,
    updatedAt: now,
    statusChangedAt: now,
    events: [
      {
        fromStatus: null,
        toStatus: status,
        actorKind: 'agent',
        actorUserId: null,
        actorAgentKeyId: 9,
        reason: null,
        at: now,
      },
    ],
    revision: null,
  }
  return {
    id,
    pageLabel,
    platform: 'fansly',
    kind: 'subscriber_post',
    status,
    version: 1,
    publishAt: now,
    statusReason: null,
    platformPostRef: null,
    vaultAlbumRef: null,
    blocked: false,
    findings: [],
    updatedAt: now,
    statusChangedAt: now,
    raw,
  }
}

/** Hub: the sign-in of the people, and their door — each grant reads its own publications. */
class FakeHub implements HubSignin, PersonDoor {
  private readonly live = new Map<string, HubSigninUser>()
  private readonly codes = new Map<string, HubRedeemed>()
  readonly publicationsOf = new Map<string, HubPublication[]>()
  readonly grantsAsked: string[] = []
  refuse = false
  away = false

  mint(user: HubSigninUser): string {
    const code = randomBytes(32).toString('base64url')
    const grant = randomBytes(32).toString('base64url')
    this.codes.set(code, {
      user,
      owner: user.role === 'owner',
      expiresAt: new Date(Date.now() + 86_400_000),
      grant,
    })
    this.live.set(grant, user)
    return code
  }
  endAll() {
    this.live.clear()
  }
  startUrl({ state, next }: { state: string; next: string }): string {
    return `https://hub.example.test/api/v1/auth/sso?${new URLSearchParams({ to: 'contentops', state, next })}`
  }
  async answers() {
    return true
  }
  async redeem(code: string): Promise<HubRedeemed> {
    const found = this.codes.get(code)
    if (!found)
      throw new HubError('refused', 'HTTP 409', { endpoint: 'signin.redeem', status: 409 })
    return {
      ...found,
      person: {
        code: found.user.username,
        displayName: found.user.username,
        role: found.user.role,
        state: 'working',
        models: found.user.username === 'tkm' ? ['test'] : ['lora'],
        customsModels: [],
        products: ['contentops'],
      },
    }
  }
  async check(grant: string): Promise<HubCheck> {
    const user = this.live.get(grant)
    if (!user) return { active: false }
    return { active: true, user, owner: false, expiresAt: new Date(Date.now() + 86_400_000) }
  }
  async waiting() {
    return []
  }
  async signIn(): Promise<HubSignedIn> {
    return { kind: 'refused', reason: 'wrong', message: null }
  }
  async setPasswordByLink(): Promise<HubSignedIn> {
    return { kind: 'refused', reason: 'link_unknown', message: null }
  }
  async changePassword(): Promise<HubSignedIn> {
    return { kind: 'refused', reason: 'wrong', message: null }
  }
  async signOut() {
    return false
  }

  private who(grant: string): HubSigninUser {
    this.grantsAsked.push(grant)
    const user = this.live.get(grant)
    if (!user) throw new HubError('refused', 'HTTP 401', { endpoint: 'person', status: 401 })
    if (this.away)
      throw new HubError('transient', 'network: connect ECONNREFUSED', { endpoint: 'person' })
    if (this.refuse) throw new HubError('refused', 'HTTP 403', { endpoint: 'person', status: 403 })
    return user
  }
  async customOrders(): Promise<never> {
    throw new Error('not this test')
  }
  async customOrderStep(): Promise<never> {
    throw new Error('not this test')
  }
  readonly listsAsked: PublicationListQuery[] = []
  async publicationList(grant: string, query: PublicationListQuery) {
    const user = this.who(grant)
    this.listsAsked.push(query)
    return (this.publicationsOf.get(user.username) ?? []).filter(
      (one) =>
        (query.pageLabel === undefined || one.pageLabel === query.pageLabel) &&
        ofModel(one.pageLabel, query.modelSlug),
    )
  }
  async publicationGet(grant: string, id: number) {
    const user = this.who(grant)
    const found = (this.publicationsOf.get(user.username) ?? []).find((one) => one.id === id)
    if (!found) throw new HubError('refused', 'HTTP 404', { endpoint: 'person', status: 404 })
    return {
      publication: found,
      events: [],
      approvedAt: null,
      authorName: this.withNames ? 'Генгар' : null,
      approvedByName: this.withNames ? 'Диана' : null,
      album: null,
    }
  }
  /** The page's walls and tiers; null — a Hub without the row. */
  targets: HubPublicationTargets | null = null
  withNames = false
  async publicationTargets(grant: string) {
    this.who(grant)
    return this.targets
  }
  async publicationSettings(grant: string, modelSlug?: string) {
    const user = this.who(grant)
    const scope = user.username === 'tkm' ? ['test-1'] : ['lora-1', 'zoe-1']
    return {
      globalEnabled: true,
      pages: scope
        .filter((pageLabel) => ofModel(pageLabel, modelSlug))
        .map((pageLabel) => ({
          pageLabel,
          platform: 'fansly',
          enabled: true,
          autostopReason: null,
          paidPriceMinMills: 5000,
          paidPriceMaxMills: 40000,
          repostThresholdDays: 30,
          dailyLimit: null,
        })),
    }
  }
  /** The pages' schedules on the platform, as Hub last read them. */
  queues: HubPublicationQueue[] = []
  async publicationQueues(grant: string) {
    this.who(grant)
    return this.queues
  }
  readonly actions: string[] = []
  async publicationApprove(grant: string, items: { id: number; version: number }[]) {
    const user = this.who(grant)
    this.actions.push(`${user.username} approve ${items.map((one) => one.id).join(',')}`)
    return items.map((item) => {
      const found = (this.publicationsOf.get(user.username) ?? []).find((one) => one.id === item.id)
      if (!found)
        return {
          id: item.id,
          outcome: 'refused' as const,
          reason: 'not_found',
          approved: false,
          publication: null,
        }
      // Hub's own check: the version the person saw must still be the post's.
      if (item.version !== found.version) {
        return {
          id: item.id,
          outcome: 'refused' as const,
          reason: 'version_conflict',
          approved: false,
          publication: found,
          words: 'пост изменили, пока вы смотрели: проверьте ещё раз',
        }
      }
      if (found.blocked) {
        return {
          id: item.id,
          outcome: 'refused' as const,
          reason: 'blocking_findings',
          approved: false,
          publication: found,
          words: 'есть замечания, которые не дают утвердить',
        }
      }
      found.status = 'approved'
      return {
        id: item.id,
        outcome: 'approved' as const,
        reason: null,
        approved: true,
        publication: found,
      }
    })
  }
  async publicationCancel(grant: string, id: number) {
    const user = this.who(grant)
    this.actions.push(`${user.username} cancel ${id}`)
    const found = (this.publicationsOf.get(user.username) ?? []).find((one) => one.id === id)
    if (!found) throw new HubError('refused', 'HTTP 404', { endpoint: 'person', status: 404 })
    if (found.status === 'scheduled') {
      throw new HubError('refused', 'HTTP 409 publication_handed_to_platform', {
        endpoint: 'person',
        status: 409,
      })
    }
    found.status = 'cancelled'
    return found
  }
  /** What Hub's door does with the next «Убрать из расписания» instead of answering (the client's real errors). */
  withdrawFails: HubError | null = null
  /** Hub's answer to the next «Убрать из расписания» when it is not the test page's refusal. */
  withdrawAnswer: Array<{
    id: number
    outcome: string
    reason: string | null
    words: string | null
    check: string | null
    publication: null
  }> | null = null
  async publicationWithdraw(grant: string, id: number) {
    const user = this.who(grant)
    this.actions.push(`${user.username} withdraw ${id}`)
    const fails = this.withdrawFails
    this.withdrawFails = null
    if (fails) throw fails
    const answer = this.withdrawAnswer
    this.withdrawAnswer = null
    if (answer) return answer
    return [
      {
        id,
        outcome: 'refused',
        reason: 'тестовая страница: на площадку не отправляется',
        words: 'Не убран: тестовая страница: на площадку не отправляется',
        check: null,
        publication: null,
      },
    ]
  }
  /** «Заменить»: Hub drafts the post again, as the person's own. */
  async publicationReplace(grant: string, id: number) {
    const user = this.who(grant)
    this.actions.push(`${user.username} replace ${id}`)
    const list = this.publicationsOf.get(user.username) ?? []
    const found = list.find((one) => one.id === id)
    if (!found) throw new HubError('refused', 'HTTP 404', { endpoint: 'person', status: 404 })
    const draft = publication(id + 1000, found.pageLabel ?? '')
    list.push(draft)
    return draft
  }
  /** The answers «Проверить» sent, as Hub's door got them. */
  readonly resolved: Array<{ id: number; answer: unknown }> = []
  async publicationResolve(grant: string, id: number, answer: unknown) {
    const user = this.who(grant)
    const found = (this.publicationsOf.get(user.username) ?? []).find((one) => one.id === id)
    if (!found) throw new HubError('refused', 'HTTP 404', { endpoint: 'person', status: 404 })
    this.resolved.push({ id, answer })
    return { publication: { ...found, status: 'scheduled' }, replacementId: null }
  }
  publicationQueueRefresh(): never {
    throw new Error('not this test')
  }
  publicationSettingsUpdate(): never {
    throw new Error('not this test')
  }
  publicationDeletePost(): never {
    throw new Error('not this test')
  }
  publicationWithdrawPage(): never {
    throw new Error('not this test')
  }
  publicationSwitches(): never {
    throw new Error('not this test')
  }
  publicationSwitchSet(): never {
    throw new Error('not this test')
  }
  readonly statsAsked: string[] = []
  async statsContent(grant: string, pageLabel: string, days: number) {
    this.who(grant)
    this.statsAsked.push(`content ${pageLabel} ${days}`)
    const head = {
      mediaOfferId: `${pageLabel}-m1`.replace(/\D/g, '') || '1',
      mediaType: 2,
      durationMs: 61_000,
      postId: '77',
      postedAt: '2026-11-10T12:00:00.000Z',
      deletedAt: null,
      caption: `видео ${pageLabel}`,
    }
    return {
      window: { fromDay: '2026-10-16', toDay: '2026-11-14', days },
      walk: { visited: 3, queued: 4 },
      media: [
        {
          ...head,
          views: 120,
          forYouViews: 80,
          timelineViews: 40,
          otherViews: 0,
          videoViews: 100,
          completedViews: 25,
          watchMs: 1_000_000,
          watchPctSum: 400_000,
          likes: 9,
          allTimeViews: 300,
        },
      ],
      topSales: [
        {
          ...head,
          priceMills: 19_990,
          salesCount: 3,
          netMills: 47_976,
          grossMills: 59_970,
          windowViews: 120,
        },
      ],
      topSalesTotal: 1,
    }
  }
  async statsMedia(grant: string, pageLabel: string, mediaOfferId: string, days: number) {
    this.who(grant)
    this.statsAsked.push(`media ${pageLabel} ${mediaOfferId}`)
    return {
      mediaOfferId,
      window: { fromDay: '2026-10-16', toDay: '2026-11-14', days },
      daily: [{ day: '2026-11-10', source: 0, views: 80 }],
      hourly: [],
      retention: [{ source: 0, sampleSize: 40, points: [{ percent: 0, stillWatching: 1 }] }],
      tags: [{ tag: 'pool', source: 0, views: 12 }],
    }
  }
  async contentComments(grant: string, pageLabel: string, window: { from: string; to: string }) {
    this.who(grant)
    this.statsAsked.push(`comments ${pageLabel} ${window.from} ${window.to}`)
    return {
      perPost: [
        {
          postRef: '77',
          commentCount: 5,
          possiblyTruncatedCount: 0,
          missingCount: 1,
          caption: null,
          publishedAt: '2026-11-10T12:00:00.000Z',
        },
      ],
      repliesCoverage: [{ status: 'complete', newestCapturedAt: null }],
      mediaUpdatedAt: '2026-11-14T09:00:00.000Z',
    }
  }
  fanslyLoginPages(): never {
    throw new Error('not this test')
  }
}

const hub = new FakeHub()
let server: TestServer

function cookieOf(response: LightMyRequestResponse, name: string): string | undefined {
  const header = response.headers['set-cookie']
  for (const line of Array.isArray(header) ? header : header ? [header] : []) {
    const match = new RegExp(`^${name}=([^;]*)`).exec(line)
    if (match) return match[1]
  }
  return undefined
}

async function throughHub(user: HubSigninUser): Promise<string> {
  const start = await server.app.inject({
    method: 'GET',
    url: '/auth/hub/start?next=%2F',
    headers: { host: PUBLIC },
  })
  const state = cookieOf(start, 'co_hub_state') ?? ''
  const back = await server.app.inject({
    method: 'GET',
    url: `/auth/hub/callback?${new URLSearchParams({ code: hub.mint(user), state, next: '/' })}`,
    headers: { host: PUBLIC, cookie: `co_hub_state=${state}` },
  })
  const session = cookieOf(back, 'co_session')
  if (!session) throw new Error(`no session: ${back.statusCode} ${String(back.headers.location)}`)
  return session
}

const feed = async (as: string) => {
  const response = await call(server.app, {
    method: 'GET',
    url: '/api/v1/lora/publications?window=all',
    as,
  })
  expect(response.statusCode, response.body).toBe(200)
  return PublicationsFeedSchema.parse(response.json())
}

beforeAll(async () => {
  server = await testServer({
    secrets: { hub: true, hubBaseUrl: 'https://hub.example' },
    hubSignin: {
      hub,
      origin: `https://${PUBLIC}`,
      ownerLogin: OWNER.login,
      modelMap: { test: 'ari' },
    },
    personDoor: hub,
  })
  await setHubPage(server.db, 'lora-1', 'lora-1')
})
afterAll(() => server.close())

describe('«Публикации» as the signed-in person', () => {
  it("reads the person's publications with her own grant and shows the model's pages alone", async () => {
    hub.publicationsOf.set('kira', [publication(301, 'lora-1'), publication(302, 'zoe-1')])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const read = await feed(kira)
    expect(read.hub).toBe('ok')
    expect(read.publications.map((one) => one.id)).toEqual([301])
    expect(read.publications[0]).toMatchObject({
      hub_page: 'lora-1',
      account: 'lora-1',
      files: [{ name: 'm301' }],
    })
    expect(read.pages.map((page) => page.hub_page)).toEqual(['lora-1'])
    const card = await call(server.app, {
      method: 'GET',
      url: '/api/v1/lora/publications/301',
      as: kira,
    })
    expect(PublicationCardSchema.parse(card.json())).toMatchObject({
      hub: 'ok',
      publication: { id: 301 },
    })
    // Another model's post is not this model's: 404, as one that does not exist.
    const other = await call(server.app, {
      method: 'GET',
      url: '/api/v1/lora/publications/302',
      as: kira,
    })
    expect(other.statusCode).toBe(404)
  })

  it("asks Hub for the model by Hub's slug: a model whose pages bind nothing shows Hub's pages and posts", async () => {
    // `ari` here is Hub's `test` (HUB_MODEL_MAP), and its page `ari-1` is bound to no Hub page.
    hub.publicationsOf.set('tkm', [
      publication(401, 'test-1'),
      publication(402, 'test-1', 'published'),
    ])
    const tkm = await throughHub({ id: 601, username: 'tkm', role: 'content_manager' })
    const response = await call(server.app, {
      method: 'GET',
      url: '/api/v1/ari/publications?window=all',
      as: tkm,
    })
    expect(response.statusCode, response.body).toBe(200)
    const read = PublicationsFeedSchema.parse(response.json())
    expect(read.hub).toBe('ok')
    expect(read.pages).toMatchObject([{ hub_page: 'test-1', account: null, label: 'test-1' }])
    expect(read.publications.map((one) => [one.id, one.account])).toEqual([
      [401, null],
      [402, null],
    ])
    const card = await call(server.app, {
      method: 'GET',
      url: '/api/v1/ari/publications/402',
      as: tkm,
    })
    expect(PublicationCardSchema.parse(card.json())).toMatchObject({
      publication: { id: 402, status: 'published' },
    })
  })

  it('acts as the person: approve, cancel, «Снять»; a refusal is said in words; another model is not there', async () => {
    const draft = publication(311, 'lora-1')
    const blocked = { ...publication(312, 'lora-1'), blocked: true }
    const scheduled = publication(313, 'lora-1', 'scheduled')
    hub.publicationsOf.set('kira', [draft, blocked, scheduled, publication(314, 'zoe-1')])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const act = (id: number, verb: string, body: object = {}) =>
      call(server.app, {
        method: 'POST',
        url: `/api/v1/lora/publications/${id}:${verb}`,
        as: kira,
        body,
      })
    const approved = await act(311, 'approve', { version: 1 })
    expect(approved.json()).toMatchObject({ outcome: 'done', publication_id: 311 })
    expect((await act(312, 'approve', { version: 1 })).json()).toMatchObject({
      outcome: 'refused',
      words: 'Есть замечания, которые не дают утвердить',
    })
    expect((await act(311, 'cancel')).json()).toMatchObject({ outcome: 'done' })
    const handed = await act(313, 'cancel')
    expect(handed.statusCode).toBe(422)
    expect((await act(313, 'withdraw')).json()).toMatchObject({
      outcome: 'refused',
      words: 'Не убран: тестовая страница: на площадку не отправляется',
    })
    // A post of another model is not this model's: nothing is asked of Hub for it.
    const before = hub.actions.length
    expect((await act(314, 'approve', { version: 1 })).statusCode).toBe(404)
    expect(hub.actions.length).toBe(before)
    expect(hub.actions).toEqual([
      'kira approve 311',
      'kira approve 312',
      'kira cancel 311',
      'kira cancel 313',
      'kira withdraw 313',
    ])
  })

  it('asks Hub nothing for an own account without a grant, and says why', async () => {
    const asked = hub.grantsAsked.length
    const owner = await signIn(server.app, OWNER.login, OWNER.password)
    const read = await feed(owner)
    expect(read).toMatchObject({ hub: 'no_grant', publications: [], pages: [] })
    // An action without a grant is refused here, before Hub.
    const action = await call(server.app, {
      method: 'POST',
      url: '/api/v1/lora/publications/301:cancel',
      as: owner,
      body: {},
    })
    expect(action.statusCode).toBe(403)
    expect(hub.grantsAsked.length).toBe(asked)
  })

  it("says Hub's refusal and Hub's outage in words, and ends the session when the grant is over", async () => {
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    hub.refuse = true
    expect((await feed(kira)).hub).toBe('refused')
    hub.refuse = false
    hub.away = true
    expect((await feed(kira)).hub).toBe('unreachable')
    hub.away = false
    hub.endAll()
    const over = await call(server.app, {
      method: 'GET',
      url: '/api/v1/lora/publications',
      as: kira,
    })
    expect(over.statusCode).toBe(401)
    // The session over that grant ends at once, its cookie with it (audit 03.12.2026, W1-8): «войдите снова»
    // never loops over a cookie that still opens ContentOps.
    expect(cookieOf(over, 'co_session')).toBe('')
    const { rows } = await server.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM action_log
       WHERE action = 'auth.hubSessionEnded' AND after->>'Причина' = 'Hub: вход закончился'`)
    expect(rows[0]?.n).toBe(1)
    const again = await call(server.app, { method: 'GET', url: '/api/v1/admin/me', as: kira })
    expect(again.statusCode).toBe(401)
  })
})

describe('a draft of a plan row, acted on in «Публикации» (audit 03.12.2026, W1-4)', () => {
  beforeAll(async () => {
    await createCatalogItems(server.db, 'lora', [
      {
        type: 'ppv',
        number: 573,
        title: 'Вечеринка',
        ppvKind: 'bundle',
        secondPerson: false,
        files: [{ role: 'master', durationS: 60 }],
      },
    ])
  })

  /** A row of lora-1's plan holding Hub's draft `id`, as «Подготовить» leaves it. */
  async function rowOfDraft(as: string, id: number, status = 'draft') {
    const created = await call(server.app, {
      method: 'POST',
      url: '/api/v1/lora/plan/rows',
      as,
      key: newKey(),
      body: {
        rows: [
          {
            item_id: 'PPV-573',
            account: 'lora-1',
            surface: 'wall',
            date: '2026-12-20',
            time: '20:00',
            fyp_version: null,
            assignee: null,
            note: null,
            requires_new_upload: false,
            awaiting_montage: null,
            marked: null,
          },
        ],
      },
    })
    expect(created.statusCode, created.body).toBe(201)
    const row = PlanRowSchema.parse(created.json().rows[0])
    await withActorTx(
      server.db,
      { actor: SYSTEM_ACTOR('test'), action: 'test.prepare', requestId: randomUUID() },
      (tx) =>
        tx.execute(sql`
          UPDATE posting_plan_rows SET hub_publication_id = ${id}, hub_kind = 'subscriber_post',
                 hub_status = ${status}, hub_version = 1, hub_checks = '{}'::jsonb,
                 hub_updated_at = now() - interval '1 day', hub_status_at = now() - interval '1 day',
                 hub_content_hash = 'prepared', hub_prepared_at = now(),
                 hub_prepared_version = row_version
           WHERE id = ${row.id}::uuid`),
    )
    return row
  }
  const hubOf = async (rowId: string) => {
    const { rows } = await server.db.execute<{
      hub_publication_id: string
      hub_status: string
      hub_sent_by: string | null
      hub_content_hash: string | null
    }>(sql`
      SELECT hub_publication_id::text, hub_status, hub_sent_by::text, hub_content_hash
        FROM posting_plan_rows WHERE id = ${rowId}::uuid`)
    return rows[0]
  }

  it('refuses a draft whose row changed since «Подготовить» without asking Hub; an approved one is the row’s at once, once per key', async () => {
    hub.publicationsOf.set('kira', [publication(321, 'lora-1'), publication(322, 'lora-1')])
    const owner = await signIn(server.app, OWNER.login, OWNER.password)
    const standing = await rowOfDraft(owner, 321)
    const changed = await rowOfDraft(owner, 322)
    const patched = await call(server.app, {
      method: 'PATCH',
      url: `/api/v1/lora/plan/rows/${changed.id}`,
      as: owner,
      key: newKey(),
      ifMatch: changed.version,
      body: { note: 'другая подпись' },
    })
    expect(patched.statusCode, patched.body).toBe(200)
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const approve = (id: number, key = newKey()) =>
      call(server.app, {
        method: 'POST',
        url: `/api/v1/lora/publications/${id}:approve`,
        as: kira,
        key,
        body: { version: 1 },
      })
    const asked = hub.actions.length
    expect((await approve(322)).json()).toMatchObject({
      outcome: 'refused',
      words: 'Строку плана изменили после «Подготовить» — подготовьте заново',
    })
    expect(hub.actions.length).toBe(asked)

    const key = newKey()
    const first = await approve(321, key)
    expect(first.json()).toMatchObject({ outcome: 'done', publication_id: 321 })
    const row = await hubOf(standing.id)
    expect(row).toMatchObject({ hub_publication_id: '321', hub_status: 'approved' })
    expect(row?.hub_sent_by).not.toBeNull()
    // The same key again: the answer as it was, and Hub is not asked twice.
    expect((await approve(321, key)).json()).toEqual(first.json())
    expect(hub.actions.filter((one) => one === 'kira approve 321')).toHaveLength(1)
    const { rows: journal } = await server.db.execute<{ action: string; result: string }>(sql`
      SELECT action, result FROM action_log
       WHERE entry_kind = 'action' AND subject_kind = 'hub_publication'
         AND subject_label IN ('№ 321 · lora-1', '№ 322 · lora-1') ORDER BY id`)
    expect(journal).toEqual([
      { action: 'publications.approve', result: 'denied' },
      { action: 'publications.approve', result: 'ok' },
    ])
  })

  it('«Отметить выбранные» leaves a row going through Hub to Hub', async () => {
    const owner = await signIn(server.app, OWNER.login, OWNER.password)
    const row = await rowOfDraft(owner, 341, 'scheduled')
    const marked = await call(server.app, {
      method: 'POST',
      url: '/api/v1/lora/plan/rows:mark',
      as: owner,
      key: newKey(),
      body: { row_ids: [row.id], kind: 'posted' },
    })
    expect(marked.statusCode, marked.body).toBe(200)
    expect(marked.json().results).toEqual([{ id: row.id, ok: false, code: 'publication_refused' }])
  })

  it('«Заменить» moves the row to the new draft, marked as the person’s, not ContentOps’', async () => {
    hub.publicationsOf.set('kira', [publication(331, 'lora-1', 'withdrawn')])
    const owner = await signIn(server.app, OWNER.login, OWNER.password)
    const row = await rowOfDraft(owner, 331, 'withdrawn')
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const replaced = await call(server.app, {
      method: 'POST',
      url: '/api/v1/lora/publications/331:replace',
      as: kira,
      key: newKey(),
      body: {},
    })
    expect(replaced.json()).toMatchObject({ outcome: 'done', publication_id: 1331 })
    expect(await hubOf(row.id)).toMatchObject({
      hub_publication_id: '1331',
      hub_status: 'draft',
      hub_sent_by: null,
      hub_content_hash: null,
    })
  })
})

describe('the window of «Публикации»', () => {
  it('reads 30 days ahead by default; posts set on the platform by hand follow the window and the status', async () => {
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const ahead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
    const entry = (queueId: string, days: number, publicationId: number | null = null) => ({
      queueId,
      publishAt: ahead(days),
      text: queueId,
      mediaCount: 1,
      publicationId,
    })
    hub.queues = [
      {
        pageLabel: 'lora-1',
        platform: 'fansly',
        readAt: ahead(0),
        complete: true,
        stale: false,
        refreshRequestedAt: null,
        lastFailure: null,
        entries: [entry('soon', 2), entry('later', 20), entry('far', 45), entry('ours', 3, 301)],
      },
    ]
    const manual = async (query: string) => {
      const response = await call(server.app, {
        method: 'GET',
        url: `/api/v1/lora/publications${query}`,
        as: kira,
      })
      expect(response.statusCode, response.body).toBe(200)
      const read = PublicationsFeedSchema.parse(response.json())
      return read.pages[0]?.queue?.manual.map((one) => one.queue_id)
    }
    // No window asked: 30 days ahead, for Hub's posts and for the posts set by hand alike.
    expect(await manual('')).toEqual(['soon', 'later'])
    const asked = hub.listsAsked.at(-1)
    expect(Date.parse(asked?.to ?? '') - Date.parse(asked?.from ?? '')).toBe(30 * 86_400_000)
    expect(await manual('?window=next7')).toEqual(['soon'])
    expect(await manual('?window=all&status=scheduled')).toEqual(['soon', 'later', 'far'])
    // A post set by hand has no Hub status: it is not a draft, nor among «Не вышли».
    expect(await manual('?window=all&status=draft')).toEqual([])
    expect(await manual('?status=not_out&window=last7')).toEqual([])
    hub.queues = []
  })
})

describe('«Статистика» as the signed-in person', () => {
  it("reads one Fansly page of the model by Hub's slug, the comments over the same UTC days", async () => {
    const tkm = await throughHub({ id: 601, username: 'tkm', role: 'content_manager' })
    hub.statsAsked.length = 0
    const response = await call(server.app, {
      method: 'GET',
      url: '/api/v1/ari/stats?days=30',
      as: tkm,
    })
    expect(response.statusCode, response.body).toBe(200)
    const read = StatsScreenSchema.parse(response.json())
    expect(read).toMatchObject({
      hub: 'ok',
      pages: [{ hub_page: 'test-1', label: 'test-1' }],
      page: 'test-1',
      walk: { visited: 3, queued: 4 },
      top_sales_total: 1,
      comments: { state: 'ok', posts: [{ post_ref: '77', comment_count: 5, missing_count: 1 }] },
      updated_at: '2026-11-14T09:00:00.000Z',
    })
    expect(read.media[0]).toMatchObject({ views: 120, for_you_views: 80, watch_pct_sum: 400_000 })
    expect(read.top_sales[0]).toMatchObject({ net_mills: 47_976, gross_mills: 59_970 })
    expect(hub.statsAsked).toEqual([
      'content test-1 30',
      'comments test-1 2026-10-16T00:00:00.000Z 2026-11-15T00:00:00.000Z',
    ])
    // A page of another model is not asked: the first page of this model is shown instead.
    hub.statsAsked.length = 0
    const other = await call(server.app, {
      method: 'GET',
      url: '/api/v1/ari/stats?page=lora-1',
      as: tkm,
    })
    expect(StatsScreenSchema.parse(other.json()).page).toBe('test-1')
    expect(hub.statsAsked[0]).toBe('content test-1 30')
  })

  it("opens a media's card on the model's page only", async () => {
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const card = await call(server.app, {
      method: 'GET',
      url: '/api/v1/lora/stats/media/1?page=lora-1&days=7',
      as: kira,
    })
    expect(card.statusCode, card.body).toBe(200)
    expect(StatsMediaCardSchema.parse(card.json())).toMatchObject({
      media_offer_id: '1',
      retention: [{ sample_size: 40, points: [{ percent: 0, still_watching: 1 }] }],
    })
    const foreign = await call(server.app, {
      method: 'GET',
      url: '/api/v1/lora/stats/media/1?page=zoe-1',
      as: kira,
    })
    expect(foreign.statusCode).toBe(404)
  })

  it('an own account without a grant is told so, and Hub is not asked', async () => {
    hub.statsAsked.length = 0
    const owner = await signIn(server.app, OWNER.login, OWNER.password)
    const response = await call(server.app, { method: 'GET', url: '/api/v1/lora/stats', as: owner })
    expect(StatsScreenSchema.parse(response.json()).hub).toBe('no_grant')
    const card = await call(server.app, {
      method: 'GET',
      url: '/api/v1/lora/stats/media/1?page=lora-1',
      as: owner,
    })
    expect(card.statusCode).toBe(403)
    expect(hub.statsAsked).toEqual([])
  })
})

describe("Hub's old addresses", () => {
  it("the session carries Hub's slugs of the person's models where they differ", async () => {
    const tkm = await throughHub({ id: 601, username: 'tkm', role: 'content_manager' })
    const me = await call(server.app, { method: 'GET', url: '/api/v1/admin/me', as: tkm })
    expect(me.statusCode, me.body).toBe(200)
    expect(me.json()).toMatchObject({ models: ['ari'], hub_models: { test: 'ari' } })
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const other = await call(server.app, { method: 'GET', url: '/api/v1/admin/me', as: kira })
    expect(other.json().hub_models).toEqual({})
  })
})

describe('the card names who and where', () => {
  it("names the author, the approver and the post's wall and tiers, and goes without them on an older Hub", async () => {
    const post = publication(701, 'lora-1', 'approved')
    post.raw.tierRefs = ['t1', 't9']
    post.raw.pinWallRefs = ['w2']
    hub.publicationsOf.set('kira', [post])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const read = async () => {
      const card = await call(server.app, {
        method: 'GET',
        url: '/api/v1/lora/publications/701',
        as: kira,
      })
      expect(card.statusCode, card.body).toBe(200)
      return PublicationCardSchema.parse(card.json())
    }
    // An older Hub: no names, no targets — the card stays as it was.
    hub.withNames = false
    hub.targets = null
    expect(await read()).toMatchObject({ author_name: null, approved_by_name: null, targets: null })
    hub.withNames = true
    hub.targets = {
      walls: [
        { wallRef: 'w1', name: 'Posts', defaultWall: true },
        { wallRef: 'w2', name: 'Free', defaultWall: false },
      ],
      tiers: [{ tierRef: 't1', name: 'Gold' }],
    }
    expect(await read()).toMatchObject({
      author_name: 'Генгар',
      approved_by_name: 'Диана',
      // No wall named: the default one; a tier Hub cannot name is counted, never shown as its number.
      targets: { wall: 'Posts (основная)', pinned: 'Free', tiers: '2 уровня' },
    })
    hub.withNames = false
    hub.targets = null
  })
})

describe('«Вышел» on an unknown outcome', () => {
  it("sends Hub the post's number and where it is", async () => {
    hub.publicationsOf.set('kira', [publication(801, 'lora-1', 'unknown')])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const answer = await call(server.app, {
      method: 'POST',
      url: '/api/v1/lora/publications/801:resolve',
      as: kira,
      body: { outcome: 'went_out', state: 'scheduled', platform_post_ref: '851203394123456789' },
    })
    expect(answer.statusCode, answer.body).toBe(200)
    expect(answer.json()).toMatchObject({ outcome: 'done', publication_id: 801 })
    expect(hub.resolved.at(-1)).toEqual({
      id: 801,
      answer: { outcome: 'went_out', state: 'scheduled', platformPostRef: '851203394123456789' },
    })
  })
})

describe("Hub's answers to an action, as a person reads them", () => {
  const withdraw = (as: string) =>
    call(server.app, {
      method: 'POST',
      url: '/api/v1/lora/publications/901:withdraw',
      as,
      body: {},
    })

  it("says Hub's refusal in Hub's own sentence, without the operation or the status", async () => {
    hub.publicationsOf.set('kira', [publication(901, 'lora-1', 'scheduled')])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    // As the client builds it from Hub's 409 (packages/hub/src/http.ts).
    hub.withdrawFails = new HubError(
      'refused',
      'person.publications.withdraw: HTTP 409 publication_not_editable — Пост уже снят с расписания',
      {
        endpoint: 'person.publications.withdraw',
        status: 409,
        code: 'publication_not_editable',
        hubMessage: 'Пост уже снят с расписания',
      },
    )
    const answer = await withdraw(kira)
    expect(answer.statusCode, answer.body).toBe(422)
    expect(answer.json().message).toBe('Пост уже снят с расписания')
  })

  it('says Hub’s «unknown» outcome of «Убрать из расписания» as unknown, in Hub’s words — never «done»', async () => {
    hub.publicationsOf.set('kira', [publication(901, 'lora-1', 'scheduled')])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    // HTTP 200: the platform's answer did not come (Hub's post-commands, onlyfansOutcome); the post is `unknown`.
    hub.withdrawAnswer = [
      {
        id: 901,
        outcome: 'unknown',
        reason: null,
        words: 'Исход неизвестен: проверьте пост на площадке',
        check: 'Откройте страницу на площадке и посмотрите расписание',
        publication: null,
      },
    ]
    const answer = await withdraw(kira)
    expect(answer.statusCode, answer.body).toBe(502)
    expect(answer.json()).toMatchObject({
      code: 'outcome_unknown',
      message: 'Исход неизвестен: проверьте пост на площадке',
    })
  })

  it('says an action whose outcome is unknown is unknown — never «no connection» to retry', async () => {
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    hub.withdrawFails = new HubError(
      'transient',
      'person.publications.withdraw: network: socket hang up',
      {
        endpoint: 'person.publications.withdraw',
      },
    )
    const answer = await withdraw(kira)
    expect(answer.statusCode, answer.body).toBe(502)
    expect(answer.json()).toMatchObject({
      code: 'outcome_unknown',
      message: 'Ответа нет: неизвестно, сделано ли. Обновите и посмотрите',
    })
  })
})

describe("«Утвердить выбранные» and Hub's words", () => {
  it("approves the model's drafts in one press; a refusal is Hub's words; another model's draft is not there", async () => {
    const ok = publication(1101, 'lora-1')
    const blocked = { ...publication(1102, 'lora-1'), blocked: true }
    const other = publication(1103, 'zoe-1')
    hub.publicationsOf.set('kira', [ok, blocked, other])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const answer = await call(server.app, {
      method: 'POST',
      url: '/api/v1/lora/publications:approve-many',
      as: kira,
      body: { items: [1101, 1102, 1103].map((id) => ({ id, version: 1 })) },
    })
    expect(answer.statusCode, answer.body).toBe(200)
    expect(answer.json().results).toEqual([
      { id: 1101, outcome: 'approved', words: null },
      { id: 1102, outcome: 'refused', words: 'Есть замечания, которые не дают утвердить' },
      { id: 1103, outcome: 'refused', words: 'Такого черновика нет' },
    ])
    // Hub was asked about this model's drafts only.
    expect(hub.actions.at(-1)).toBe('kira approve 1101,1102')
  })

  it("shows a post's reason and checks in Hub's words, never the code", async () => {
    const post = publication(1201, 'lora-1', 'not_published')
    post.raw.statusReason = 'not_sent:upload_part_unknown'
    post.raw.findings = [{ code: 'media_not_on_page', severity: 'blocking' }]
    post.raw.words = {
      statusReason: 'запрос поста не уходил',
      statusReasonParts: null,
      findings: ['Файл 1 из медиатеки: его нет среди файлов этой страницы'],
    }
    const withCode = {
      ...post,
      statusReason: 'not_sent:upload_part_unknown',
      findings: [{ code: 'media_not_on_page', severity: 'blocking' }],
    }
    hub.publicationsOf.set('kira', [withCode as never])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const card = await call(server.app, {
      method: 'GET',
      url: '/api/v1/lora/publications/1201',
      as: kira,
    })
    expect(PublicationCardSchema.parse(card.json()).publication).toMatchObject({
      status_reason: 'not_sent:upload_part_unknown',
      status_reason_words: 'запрос поста не уходил',
      findings: [
        {
          code: 'media_not_on_page',
          words: 'Файл 1 из медиатеки: его нет среди файлов этой страницы',
        },
      ],
    })
  })
})

describe('«Утвердить выбранные» sends the version the person saw', () => {
  it('a draft changed after the tick is refused by Hub, in its words, never approved unread', async () => {
    // Ticked at version 1; an agent has changed it since: Hub holds version 2.
    const changed = { ...publication(1301, 'lora-1'), version: 2 }
    const same = publication(1302, 'lora-1')
    hub.publicationsOf.set('kira', [changed, same])
    const kira = await throughHub({ id: 501, username: 'kira', role: 'content_manager' })
    const answer = await call(server.app, {
      method: 'POST',
      url: '/api/v1/lora/publications:approve-many',
      as: kira,
      body: {
        items: [
          { id: 1301, version: 1 },
          { id: 1302, version: 1 },
        ],
      },
    })
    expect(answer.statusCode, answer.body).toBe(200)
    expect(answer.json().results).toEqual([
      { id: 1301, outcome: 'refused', words: 'Пост изменили, пока вы смотрели: проверьте ещё раз' },
      { id: 1302, outcome: 'approved', words: null },
    ])
    expect(changed.status).toBe('draft')
  })
})
