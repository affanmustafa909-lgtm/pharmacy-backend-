import fs from 'node:fs'
import path from 'node:path'
import type { Response } from 'express'
import { HttpError } from './http.js'

/** Resolve a stored upload URL/filename under an allowed directory (basename only). */
export function resolveUploadPath(storedUrl: string, allowedRoot: string) {
  const base = path.basename((storedUrl || '').trim())
  if (!base || base === '.' || base === '..') {
    throw new HttpError(404, 'File not found')
  }
  const root = path.resolve(allowedRoot)
  const absolute = path.resolve(root, base)
  if (!absolute.startsWith(root + path.sep)) {
    throw new HttpError(404, 'File not found')
  }
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    throw new HttpError(404, 'File not found')
  }
  return absolute
}

export function sendPrivateFile(res: Response, absolutePath: string, downloadName?: string) {
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('X-Robots-Tag', 'noindex')
  if (downloadName) {
    res.setHeader('Content-Disposition', `inline; filename="${downloadName.replace(/"/g, '')}"`)
  }
  res.sendFile(absolutePath)
}
