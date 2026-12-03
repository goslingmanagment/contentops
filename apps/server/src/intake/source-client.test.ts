import { startFakeDropbox } from '@contentops/sources/testing'
import { afterAll, describe, expect, it } from 'vitest'
import { envSourceFactory, type SourceRow } from './source-client'

/**
 * The clients of the cloud folders (SPEC §8): a client is made per work — a fetch per file — and
 * the access token of a Dropbox refresh token lives per source, not per client.
 */

const dropbox = await startFakeDropbox({ refresh: { refreshToken: 'refresh-1', appKey: 'app' } })
afterAll(() => dropbox.close())

const source = (id: string): SourceRow => ({
  id,
  modelId: 'm',
  modelCode: 'ari',
  modelTimezone: 'Europe/Moscow',
  kind: 'dropbox',
  label: 'Dropbox',
  rootPath: '',
  credentialsRef: 'DROPBOX_REFRESH_TOKEN_ARI',
})

describe('a Dropbox refresh token', () => {
  it('is exchanged once per source, not once per client', async () => {
    const factory = envSourceFactory({
      DROPBOX_REFRESH_TOKEN_ARI: 'refresh-1',
      DROPBOX_APP_KEY: 'app',
      DROPBOX_API_BASE: dropbox.url,
      DROPBOX_CONTENT_BASE: dropbox.url,
    })
    for (let file = 0; file < 3; file += 1) await factory(source('ari'))?.space()
    expect(dropbox.calls('oauth2/token')).toHaveLength(1)
    // Another source has a token of its own.
    await factory(source('other'))?.space()
    expect(dropbox.calls('oauth2/token')).toHaveLength(2)
  })
})
