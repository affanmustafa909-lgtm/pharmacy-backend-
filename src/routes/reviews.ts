import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { Router, type Request } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { verifyToken } from '../lib/auth.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { assertCanModerateProductReviews } from '../services/permissions.js'
import { REVIEW_COMMENT_MAX, listMyStoreReviews, submitStoreReview } from '../services/storeReviews.js'
import {
  listMyRiderReviews,
  submitRiderReview,
} from '../services/riderReviews.js'
import {
  PRODUCT_REVIEW_MAX_PHOTOS,
  listMyProductReviews,
  listPublicProductReviews,
  submitProductReview,
  updateMyProductReview,
} from '../services/productReviews.js'

const reviewsDir = path.resolve('uploads', 'reviews')
fs.mkdirSync(reviewsDir, { recursive: true })

const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])
const ALLOWED_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp'])

function hasValidImageMagicBytes(filePath: string): boolean {
  let fd: number | null = null
  try {
    fd = fs.openSync(filePath, 'r')
    const buf = Buffer.alloc(12)
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0)
    if (bytesRead < 12) return false
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return true
    }
    // WebP: RIFF....WEBP
    if (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return true
    }
    return false
  } catch {
    return false
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

const reviewPhotoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, reviewsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase()
      const safeExt = ALLOWED_IMAGE_EXT.has(ext) ? ext : '.jpg'
      cb(null, `${Date.now()}-${randomBytes(8).toString('hex')}${safeExt}`)
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: PRODUCT_REVIEW_MAX_PHOTOS },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase()
    if (!ALLOWED_IMAGE_MIME.has(file.mimetype.toLowerCase()) || !ALLOWED_IMAGE_EXT.has(ext)) {
      cb(new HttpError(400, 'Upload JPG, JPEG, PNG, or WebP images only'))
      return
    }
    cb(null, true)
  },
})

function cleanupUploadedFiles(req: Request) {
  const files = (req.files as Express.Multer.File[] | undefined) ?? []
  for (const f of files) {
    fs.unlink(f.path, () => undefined)
  }
}

function maybeMultipartReviewUpload(
  req: Request,
  res: import('express').Response,
  next: import('express').NextFunction,
) {
  const ct = String(req.headers['content-type'] || '')
  if (ct.includes('multipart/form-data')) {
    reviewPhotoUpload.array('photos', PRODUCT_REVIEW_MAX_PHOTOS)(req, res, (err) => {
      if (err) {
        cleanupUploadedFiles(req)
        next(err instanceof multer.MulterError ? new HttpError(400, err.message) : err)
        return
      }
      const files = (req.files as Express.Multer.File[] | undefined) ?? []
      for (const f of files) {
        if (!hasValidImageMagicBytes(f.path)) {
          cleanupUploadedFiles(req)
          next(new HttpError(400, 'Uploaded file content must be a valid JPG, PNG, or WebP image'))
          return
        }
      }
      next()
    })
    return
  }
  next()
}

const submitSchema = z.object({
  rating: z.coerce
    .number({ invalid_type_error: 'Rating must be a number' })
    .int('Rating must be a whole number')
    .min(1, 'Rating must be between 1 and 5')
    .max(5, 'Rating must be between 1 and 5'),
  comment: z
    .string({ required_error: 'Write a review' })
    .trim()
    .min(1, 'Write a review')
    .max(REVIEW_COMMENT_MAX, `Review must be ${REVIEW_COMMENT_MAX} characters or fewer`),
})

function isValidReviewPhotoRef(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    (v.startsWith('/reviews/photos/') || v.startsWith('/uploads/reviews/')) &&
    !v.includes('..')
  )
}

function parseExistingPhotos(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter(isValidReviewPhotoRef)
  }
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        return parsed.filter(isValidReviewPhotoRef)
      }
    } catch {
      return []
    }
  }
  return []
}

export const reviewsRouter = Router()

// Public approved reviews & rating summary for a product
reviewsRouter.get('/products/:productId', async (req, res, next) => {
  try {
    const result = await listPublicProductReviews(
      String(req.params.productId),
      Number(req.query.page || 1),
      Number(req.query.limit || 20),
    )
    res.json(result)
  } catch (error) {
    next(error)
  }
})

// Secure review photo delivery:
// - Approved review photos are publicly accessible.
// - Pending/rejected review photos require owner Customer OR authorized Moderator/Admin.
reviewsRouter.get('/photos/:filename', async (req, res, next) => {
  try {
    const rawName = String(req.params.filename || '')
    const safeName = path.basename(rawName)
    if (!safeName || safeName !== rawName || safeName.includes('..')) {
      throw new HttpError(400, 'Invalid photo name')
    }
    const filePath = path.resolve(reviewsDir, safeName)
    if (!filePath.startsWith(reviewsDir + path.sep) || !fs.existsSync(filePath)) {
      throw new HttpError(404, 'Review photo not found')
    }

    const photoRouteRef = `/reviews/photos/${safeName}`
    const legacyRouteRef = `/uploads/reviews/${safeName}`
    const review = await prisma.productReview.findFirst({
      where: {
        OR: [
          { photos: { array_contains: [photoRouteRef] } },
          { photos: { array_contains: [legacyRouteRef] } },
        ],
      },
      select: { id: true, status: true, customerId: true },
    })
    if (!review) {
      throw new HttpError(404, 'Review photo not found')
    }

    if (review.status !== 'approved') {
      const header = req.headers.authorization
      if (!header?.startsWith('Bearer ')) {
        throw new HttpError(401, 'Authentication required')
      }
      let user
      try {
        user = verifyToken(header.slice(7))
      } catch {
        throw new HttpError(401, 'Session expired')
      }
      if (user.role === 'CUSTOMER') {
        if (review.customerId !== user.id) {
          throw new HttpError(403, 'You cannot view another customer pending review photo')
        }
      } else if (user.role === 'ADMIN' || user.role === 'STAFF') {
        await assertCanModerateProductReviews(user.id, user.role)
      } else {
        throw new HttpError(403, 'Not authorized to view this review photo')
      }
    }

    res.sendFile(filePath)
  } catch (error) {
    next(error)
  }
})

reviewsRouter.use(requireAuth, requireRole('CUSTOMER'))

reviewsRouter.get('/mine', async (req, res, next) => {
  try {
    const reviews = await listMyStoreReviews(req.user!.id)
    res.json({ reviews })
  } catch (error) {
    next(error)
  }
})

reviewsRouter.post('/rider/orders/:number', async (req, res, next) => {
  try {
    const body = z.object({
      rating: z.number().int().min(1).max(5),
      comment: z.string().trim().max(500).optional(),
    }).parse(req.body)
    const review = await submitRiderReview({
      customerId: req.user!.id,
      orderNumber: req.params.number,
      rating: body.rating,
      comment: body.comment,
    })
    res.status(201).json({ review })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check the rider review details')
      : error)
  }
})

reviewsRouter.get('/rider/mine', async (req, res, next) => {
  try {
    res.json({ reviews: await listMyRiderReviews(req.user!.id) })
  } catch (error) {
    next(error)
  }
})

reviewsRouter.post('/orders/:number', async (req, res, next) => {
  try {
    const body = submitSchema.parse(req.body)
    const result = await submitStoreReview({
      customerId: req.user!.id,
      orderNumber: req.params.number,
      rating: body.rating,
      comment: body.comment,
    })
    res.status(201).json(result)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the review details') : error)
  }
})

reviewsRouter.get('/product-reviews/mine', async (req, res, next) => {
  try {
    const result = await listMyProductReviews(
      req.user!.id,
      Number(req.query.page || 1),
      Number(req.query.limit || 20),
    )
    res.json(result)
  } catch (error) {
    next(error)
  }
})

reviewsRouter.post('/order-items/:orderItemId', maybeMultipartReviewUpload, async (req, res, next) => {
  try {
    const body = submitSchema.parse(req.body)
    const files = (req.files as Express.Multer.File[] | undefined) ?? []
    const uploadedPaths = files.map((f) => `/reviews/photos/${f.filename}`)
    const review = await submitProductReview({
      orderItemId: String(req.params.orderItemId),
      customerId: req.user!.id,
      rating: body.rating,
      comment: body.comment,
      photos: uploadedPaths,
    })
    res.status(201).json({ review })
  } catch (error) {
    cleanupUploadedFiles(req)
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the review details') : error)
  }
})

reviewsRouter.patch('/product-reviews/:id', maybeMultipartReviewUpload, async (req, res, next) => {
  try {
    const body = submitSchema.parse(req.body)
    const files = (req.files as Express.Multer.File[] | undefined) ?? []
    const uploadedPaths = files.map((f) => `/reviews/photos/${f.filename}`)
    const kept =
      req.body && 'existingPhotos' in req.body ? parseExistingPhotos(req.body.existingPhotos) : undefined
    const photos =
      kept !== undefined || uploadedPaths.length > 0
        ? [...(kept ?? []), ...uploadedPaths].slice(0, PRODUCT_REVIEW_MAX_PHOTOS)
        : undefined
    const review = await updateMyProductReview({
      id: String(req.params.id),
      customerId: req.user!.id,
      rating: body.rating,
      comment: body.comment,
      photos,
    })
    res.json({ review })
  } catch (error) {
    cleanupUploadedFiles(req)
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the review details') : error)
  }
})
