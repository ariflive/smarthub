import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import express from 'express'

const trustedImageHosts = new Set(['f.nooncdn.com', 'z.nooncdn.com'])
const maxImageBytes = 5 * 1024 * 1024
const imageRoute = '/api/noon/cached-images/'
const cacheKeyPattern = /^[a-f0-9]{64}$/
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function trustedImageUrl(value: string) {
  const url = URL.parse(value)
  return url && url.protocol === 'https:' && trustedImageHosts.has(url.hostname) && !url.port &&
    !url.username && !url.password && !url.hash ? url : null
}

function cacheKey(url: URL) {
  return createHash('sha256').update(url.href).digest('hex')
}

function imageType(bytes: Buffer) {
  if (bytes.length >= 12 && bytes.subarray(0, 8).equals(pngSignature)) return 'image/png'
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

export function openNoonImageCache(dataDirectory: string) {
  const directory = join(dataDirectory, 'noon-images')
  const pathFor = (key: string) => join(directory, key)
  return {
    urlFor(value: string | null) {
      const url = value ? trustedImageUrl(value) : null
      if (!url) return null
      const key = cacheKey(url)
      return existsSync(pathFor(key)) ? imageRoute + key : null
    },
    async read(key: string) {
      if (!cacheKeyPattern.test(key)) return null
      const file = await open(pathFor(key), 'r')
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.size > maxImageBytes) return null
        const bytes = await file.readFile()
        const type = imageType(bytes)
        return type && bytes.length <= maxImageBytes ? { bytes, type } : null
      } finally {
        await file.close()
      }
    },
    async store(value: string, request: typeof fetch = fetch, diagnose?: (reason: string, rejectedHost?: string) => void) {
      const url = trustedImageUrl(value)
      if (!url) {
        const parsed = URL.parse(value)
        if (!parsed) diagnose?.('invalid-url')
        else if (!trustedImageHosts.has(parsed.hostname)) {
          const host = parsed.hostname
          diagnose?.('untrusted-host', host.length <= 253 && /^[a-z0-9.-]+$/.test(host) ? host : undefined)
        } else diagnose?.('unsafe-url')
        return 'unsupported' as const
      }
      function fail(reason: string) {
        diagnose?.(reason)
        return 'failed' as const
      }
      const path = pathFor(cacheKey(url))
      if (existsSync(path)) return 'cached' as const
      let temporary: string | undefined
      let stage = 'cdn-request'
      try {
        const response = await request(url, {
          redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer',
          signal: AbortSignal.timeout(10_000),
        })
        if (response.status !== 200 || !response.body ||
            Number(response.headers.get('content-length')) > maxImageBytes) {
          await response.body?.cancel().catch(() => {})
          return fail(response.status !== 200 ? 'cdn-http-' + response.status : !response.body ? 'empty-body' : 'image-too-large')
        }
        stage = 'cdn-read'
        const chunks: Uint8Array[] = []
        let size = 0
        const reader = response.body.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            size += value.length
            if (size > maxImageBytes) return fail('image-too-large')
            chunks.push(value)
          }
        } finally {
          await reader.cancel().catch(() => {})
          reader.releaseLock()
        }
        const bytes = Buffer.concat(chunks, size)
        if (!imageType(bytes)) return fail(size ? 'unsupported-image-bytes' : 'empty-body')
        stage = 'cache-write'
        await mkdir(directory, { recursive: true, mode: 0o700 })
        temporary = pathFor(randomUUID() + '.tmp')
        await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
        await rename(temporary, path)
        return 'downloaded' as const
      } catch (error) {
        return fail(error instanceof Error && error.name === 'TimeoutError' ? 'cdn-timeout' : stage)
      } finally {
        if (temporary) await unlink(temporary).catch(() => {})
      }
    },
  }
}

export function createNoonImageRouter(cache: ReturnType<typeof openNoonImageCache>) {
  const router = express.Router()
  router.get(`${imageRoute}:key`, async (request, response) => {
    const image = await cache.read(request.params.key).catch(() => null)
    if (!image) {
      response.sendStatus(404)
      return
    }
    response.set('X-Content-Type-Options', 'nosniff').type(image.type).send(image.bytes)
  })
  return router
}
