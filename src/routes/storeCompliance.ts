import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'

/**
 * Store onboarding details: owner, licence and tax numbers plus private documents and photos.
 * Only the main admin can use these routes because the data includes CNIC copies.
 */
export const storeComplianceRouter = Router()
storeComplianceRouter.use(requireAuth, requireRole('ADMIN'))

/** Kept outside /uploads so the public static handler can never serve these files. */
const documentDir = path.resolve('private-uploads/store-documents')
fs.mkdirSync(documentDir, { recursive: true })

const MAX_FILE_BYTES = 5 * 1024 * 1024
const ALLOWED_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
}

/** Document kinds. Single-file kinds replace the previous upload; the others accumulate. */
export const DOCUMENT_KINDS = {
  drug_sale_license: { label: 'Drug sale licence', required: true, multiple: false },
  ntn_certificate: { label: 'NTN certificate', required: true, multiple: false },
  shop_registration: { label: 'Shop or business registration', required: false, multiple: false },
  storefront_photo: { label: 'Storefront photo', required: true, multiple: false },
} as const

type DocumentKind = keyof typeof DOCUMENT_KINDS
const kindKeys = Object.keys(DOCUMENT_KINDS) as DocumentKind[]

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, documentDir),
    filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${ALLOWED_MIME[file.mimetype] ?? ''}`),
  }),
  limits: { fileSize: MAX_FILE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIME[file.mimetype]) return cb(new HttpError(400, 'Upload a JPG, PNG, WebP or PDF file'))
    return cb(null, true)
  },
})

const CNIC_PATTERN = /^\d{5}-?\d{7}-?\d$/
const optionalText = (max: number) => z.string().trim().max(max).optional()

const complianceInput = z.object({
  city: optionalText(80),
  country: optionalText(60),
  ownerName: optionalText(120),
  ownerCnic: z
    .union([z.literal(''), z.string().trim().regex(CNIC_PATTERN, 'CNIC must be 13 digits, e.g. 42101-1234567-1')])
    .optional(),
  ownerPhone: z
    .union([z.literal(''), z.string().trim().regex(/^[+()\d\s-]{7,40}$/, 'Enter a valid owner phone number')])
    .optional(),
  ownerEmail: z.union([z.literal(''), z.string().trim().email('Enter a valid email address')]).optional(),
  licenseNumber: optionalText(60),
  licenseAuthority: optionalText(120),
  licenseExpiry: z
    .union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Licence expiry must be a date')])
    .optional(),
  ntn: z
    .union([z.literal(''), z.string().trim().regex(/^[\d-]{7,15}$/, 'NTN must be 7 to 13 digits')])
    .optional(),
  strn: optionalText(30),
  shopRegistrationNo: optionalText(60),
  pharmacistRegNo: optionalText(60),
  mapLat: z.union([z.number().min(-90).max(90), z.null()]).optional(),
  mapLng: z.union([z.number().min(-180).max(180), z.null()]).optional(),
  deliveryCities: z.array(z.string().trim().min(1).max(60)).max(60).optional(),
  acceptingOrders: z.boolean().optional(),
  verificationStatus: z.enum(['pending', 'verified', 'rejected']).optional(),
  verificationNote: optionalText(300),
})

function formatCnic(value: string) {
  const digits = value.replace(/\D/g, '')
  return digits.length === 13 ? `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}` : value
}

async function loadStore(id: string) {
  const store = await prisma.store.findUnique({ where: { id }, include: { documents: { orderBy: { createdAt: 'asc' } } } })
  if (!store) throw new HttpError(404, 'Store not found')
  return store
}

function mapStore(store: Awaited<ReturnType<typeof loadStore>>) {
  const uploadedKinds = new Set(store.documents.map((doc) => doc.kind))
  const missingRequired = kindKeys
    .filter((kind) => DOCUMENT_KINDS[kind].required && !uploadedKinds.has(kind))
    .map((kind) => DOCUMENT_KINDS[kind].label)
  if (!store.licenseNumber) missingRequired.push('Licence number')
  if (!store.ntn) missingRequired.push('NTN')
  if (!store.ownerName) missingRequired.push('Owner name')
  if (!store.ownerCnic) missingRequired.push('Owner CNIC')
  const licenseExpired = Boolean(store.licenseExpiry && store.licenseExpiry.getTime() < Date.now())
  return {
    storeId: store.id,
    name: store.name,
    city: store.city,
    country: store.country,
    mapLat: store.mapLat,
    mapLng: store.mapLng,
    deliveryCities: Array.isArray(store.deliveryCities) ? (store.deliveryCities as unknown[]).map(String) : [],
    acceptingOrders: store.acceptingOrders,
    ownerName: store.ownerName,
    ownerCnic: store.ownerCnic,
    ownerPhone: store.ownerPhone,
    ownerEmail: store.ownerEmail,
    licenseNumber: store.licenseNumber,
    licenseAuthority: store.licenseAuthority,
    licenseExpiry: store.licenseExpiry ? store.licenseExpiry.toISOString().slice(0, 10) : '',
    licenseExpired,
    ntn: store.ntn,
    strn: store.strn,
    shopRegistrationNo: store.shopRegistrationNo,
    pharmacistRegNo: store.pharmacistRegNo,
    verificationStatus: store.verificationStatus,
    verificationNote: store.verificationNote,
    missingRequired,
    kinds: kindKeys.map((kind) => ({ kind, ...DOCUMENT_KINDS[kind] })),
    documents: store.documents.map((doc) => ({
      id: doc.id,
      kind: doc.kind,
      fileName: doc.fileName,
      mimeType: doc.mimeType,
      sizeBytes: doc.sizeBytes,
      createdAt: doc.createdAt.toISOString(),
    })),
  }
}

storeComplianceRouter.get('/:storeId', async (req, res, next) => {
  try {
    res.json(mapStore(await loadStore(req.params.storeId)))
  } catch (error) {
    next(error)
  }
})

storeComplianceRouter.put('/:storeId', async (req, res, next) => {
  try {
    const store = await loadStore(req.params.storeId)
    const body = complianceInput.parse(req.body)
    const verificationChanged = body.verificationStatus && body.verificationStatus !== store.verificationStatus
    await prisma.store.update({
      where: { id: store.id },
      data: {
        city: body.city,
        country: body.country,
        mapLat: body.mapLat,
        mapLng: body.mapLng,
        deliveryCities: body.deliveryCities ? [...new Set(body.deliveryCities)] : undefined,
        acceptingOrders: body.acceptingOrders,
        ownerName: body.ownerName,
        ownerCnic: body.ownerCnic === undefined ? undefined : formatCnic(body.ownerCnic),
        ownerPhone: body.ownerPhone,
        ownerEmail: body.ownerEmail,
        licenseNumber: body.licenseNumber,
        licenseAuthority: body.licenseAuthority,
        licenseExpiry:
          body.licenseExpiry === undefined ? undefined : body.licenseExpiry ? new Date(`${body.licenseExpiry}T00:00:00Z`) : null,
        ntn: body.ntn,
        strn: body.strn,
        shopRegistrationNo: body.shopRegistrationNo,
        pharmacistRegNo: body.pharmacistRegNo,
        verificationStatus: body.verificationStatus,
        verificationNote: body.verificationNote,
        verifiedAt: verificationChanged ? (body.verificationStatus === 'verified' ? new Date() : null) : undefined,
      },
    })
    await prisma.auditLog.create({
      data: {
        actorId: req.user!.id,
        storeId: store.id,
        action: 'store.compliance',
        detail: verificationChanged ? `Verification set to ${body.verificationStatus}` : 'Updated licence and owner details',
      },
    })
    res.json(mapStore(await loadStore(store.id)))
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message ?? 'Invalid details') : error)
  }
})

storeComplianceRouter.post('/:storeId/documents', (req, res, next) => {
  upload.single('file')(req, res, async (uploadError) => {
    const file = req.file
    try {
      if (uploadError) {
        throw uploadError instanceof multer.MulterError
          ? new HttpError(400, uploadError.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 5 MB)' : uploadError.message)
          : uploadError
      }
      if (!file) throw new HttpError(400, 'Choose a file to upload')
      const store = await loadStore(req.params.storeId)
      const kind = String(req.body?.kind ?? '')
      if (!kindKeys.includes(kind as DocumentKind)) throw new HttpError(400, 'Unknown document type')

      const replaced = DOCUMENT_KINDS[kind as DocumentKind].multiple
        ? []
        : store.documents.filter((doc) => doc.kind === kind)

      const created = await prisma.storeDocument.create({
        data: {
          storeId: store.id,
          kind,
          fileName: path.basename(file.originalname).slice(0, 160),
          storedName: file.filename,
          mimeType: file.mimetype,
          sizeBytes: file.size,
          uploadedById: req.user!.id,
        },
      })
      if (replaced.length) {
        await prisma.storeDocument.deleteMany({ where: { id: { in: replaced.map((doc) => doc.id) } } })
        for (const doc of replaced) fs.promises.unlink(path.join(documentDir, doc.storedName)).catch(() => undefined)
      }
      res.status(201).json({ id: created.id, kind: created.kind })
    } catch (error) {
      if (file) fs.promises.unlink(file.path).catch(() => undefined)
      next(error)
    }
  })
})

storeComplianceRouter.get('/:storeId/documents/:docId/file', async (req, res, next) => {
  try {
    const doc = await prisma.storeDocument.findFirst({ where: { id: req.params.docId, storeId: req.params.storeId } })
    if (!doc) throw new HttpError(404, 'Document not found')
    const filePath = path.join(documentDir, path.basename(doc.storedName))
    if (!fs.existsSync(filePath)) throw new HttpError(404, 'File is missing on the server')
    res.setHeader('Content-Type', doc.mimeType)
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Robots-Tag', 'noindex')
    fs.createReadStream(filePath).pipe(res)
  } catch (error) {
    next(error)
  }
})

storeComplianceRouter.delete('/:storeId/documents/:docId', async (req, res, next) => {
  try {
    const doc = await prisma.storeDocument.findFirst({ where: { id: req.params.docId, storeId: req.params.storeId } })
    if (!doc) throw new HttpError(404, 'Document not found')
    await prisma.storeDocument.delete({ where: { id: doc.id } })
    fs.promises.unlink(path.join(documentDir, path.basename(doc.storedName))).catch(() => undefined)
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})
