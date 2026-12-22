import { GoogleGenAI, Type } from '@google/genai'
import { extractMedicineFieldsFromOcr, type ExtractedMedicineFields } from './scanFields.js'

/**
 * Gemini / Vision image-recognition provider for Medicine Scanner.
 * Never invents recognition results. Runs exclusively on the backend.
 *
 * Env:
 *   GEMINI_API_KEY= (primary; also accepts GOOGLE_API_KEY or VISION_API_KEY when VISION_PROVIDER=gemini)
 *   GEMINI_MODEL=gemini-3.6-flash (default)
 *   GEMINI_TIMEOUT_MS=15000 (default)
 *   SCAN_CONFIDENCE_HIGH=0.8 (default)
 *   SCAN_CONFIDENCE_MEDIUM=0.45 (default)
 *   VISION_PROVIDER=gemini|openai|none
 */

export type ConfidenceLevel = 'high' | 'medium' | 'low'

export type VisionErrorCode =
  | 'invalid_api_key'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'timeout'
  | 'network_error'
  | 'unsupported_image'
  | 'empty_response'
  | 'invalid_response'
  | 'unavailable'

export type VisionRecognitionResult = {
  ok: boolean
  provider: string
  model: string
  text: string
  fields: Partial<ExtractedMedicineFields>
  expiryDate: string | null
  batchNumber: string | null
  barcode: string | null
  confidenceLevel: ConfidenceLevel
  confidenceScore: number
  uncertainFields: string[]
  uncertaintyReason: string
  errorCode?: VisionErrorCode
  errorMessage?: string
}

export type VisionProvider = {
  id: string
  model: string
  recognizeLabel(input: { imageBuffer: Buffer; mimeType?: string }): Promise<VisionRecognitionResult>
}

export type GeminiGenerateContentClient = {
  generateContent(params: {
    model: string
    contents: unknown
    config?: Record<string, unknown>
  }): Promise<{ text?: string | null }>
}

const SUPPORTED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])

export function getConfidenceThresholds() {
  const high = Number(process.env.SCAN_CONFIDENCE_HIGH ?? 0.8)
  const medium = Number(process.env.SCAN_CONFIDENCE_MEDIUM ?? 0.45)
  return {
    high: Number.isFinite(high) && high > 0 && high <= 1 ? high : 0.8,
    medium: Number.isFinite(medium) && medium >= 0 && medium < 1 ? medium : 0.45,
  }
}

export function classifyConfidence(score: number, rawLevel?: unknown): ConfidenceLevel {
  const { high, medium } = getConfidenceThresholds()
  if (rawLevel === 'low' && score < high) return 'low'
  if (score >= high) return 'high'
  if (score >= medium) return 'medium'
  return 'low'
}

function cleanNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  if (!trimmed || /^(null|none|n\/a|unknown|not visible)$/i.test(trimmed)) return null
  return trimmed
}

function classifyGeminiError(err: unknown): { code: VisionErrorCode; message: string; retryable: boolean } {
  const raw = err instanceof Error ? err.message : String(err || '')
  const lower = raw.toLowerCase()
  const status =
    err && typeof err === 'object' && 'status' in err ? Number((err as { status?: unknown }).status) : 0

  if (lower.includes('timeout') || lower.includes('aborted')) {
    return { code: 'timeout', message: 'AI vision request timed out.', retryable: true }
  }
  if (status === 401 || status === 403 || lower.includes('api_key_invalid') || lower.includes('invalid api key') || lower.includes('permission_denied')) {
    return { code: 'invalid_api_key', message: 'AI vision service authentication failed.', retryable: false }
  }
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    const isQuota = lower.includes('quota')
    return {
      code: isQuota ? 'quota_exhausted' : 'rate_limited',
      message: isQuota
        ? 'AI vision quota exhausted. OCR and barcode remain available.'
        : 'AI vision rate limit reached. OCR and barcode remain available.',
      retryable: !isQuota,
    }
  }
  if (status === 400 || lower.includes('unsupported') || lower.includes('invalid image')) {
    return { code: 'unsupported_image', message: 'Unsupported or unreadable image format.', retryable: false }
  }
  if (lower.includes('fetch') || lower.includes('network') || lower.includes('econn') || status >= 500) {
    return { code: 'network_error', message: 'AI vision network error. OCR and barcode remain available.', retryable: true }
  }
  return { code: 'unavailable', message: 'AI vision service is temporarily unavailable.', retryable: false }
}

const GEMINI_MEDICINE_PROMPT = [
  'Analyze this medicine packaging image carefully.',
  'Extract ONLY information that is clearly visible and readable in the image.',
  'NEVER invent, guess, or assume missing brand names, generic/active ingredients, strengths, dosage forms, expiry dates, batch numbers, or barcodes.',
  'If any field is not clearly readable or is absent, set it to null and add its field name to uncertainFields.',
  'Provide a realistic confidenceScore between 0.0 and 1.0 and confidenceLevel ("high", "medium", or "low").',
  'If the image is blurry, dark, obstructed, or not medicine packaging, set confidenceLevel to "low", confidenceScore below 0.4, and explain why in uncertaintyReason.',
].join(' ')

const GEMINI_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    text: { type: Type.STRING, description: 'All clearly visible text on the medicine packaging' },
    name: { type: Type.STRING, nullable: true, description: 'Brand or product name if clearly visible' },
    brand: { type: Type.STRING, nullable: true, description: 'Brand name if clearly visible' },
    genericName: { type: Type.STRING, nullable: true, description: 'Generic/active ingredient only if visibly stated' },
    strength: { type: Type.STRING, nullable: true, description: 'Strength (e.g. 500mg, 250mg/5ml) if visible' },
    dosageForm: { type: Type.STRING, nullable: true, description: 'Dosage form (tablet, capsule, syrup, injection, etc.) if visible' },
    manufacturer: { type: Type.STRING, nullable: true, description: 'Manufacturer name if clearly visible' },
    packSize: { type: Type.STRING, nullable: true, description: 'Pack size or quantity if clearly visible' },
    expiryDate: { type: Type.STRING, nullable: true, description: 'Expiry date only if clearly readable' },
    batchNumber: { type: Type.STRING, nullable: true, description: 'Batch/lot number only if clearly readable' },
    barcode: { type: Type.STRING, nullable: true, description: 'Numeric barcode/EAN/UPC digits if clearly readable' },
    confidenceLevel: { type: Type.STRING, enum: ['high', 'medium', 'low'] },
    confidenceScore: { type: Type.NUMBER, description: 'Confidence from 0.0 to 1.0' },
    uncertainFields: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'List of fields that were unreadable or uncertain',
    },
    uncertaintyReason: { type: Type.STRING, description: 'Short explanation of any uncertainty or missing details' },
  },
  required: ['text', 'confidenceLevel', 'confidenceScore', 'uncertainFields', 'uncertaintyReason'],
}

export function createGeminiVisionProvider(
  apiKey: string,
  options?: {
    model?: string
    timeoutMs?: number
    client?: GeminiGenerateContentClient
    retryDelayMs?: number
  },
): VisionProvider {
  const model = (options?.model || process.env.GEMINI_MODEL || 'gemini-3.6-flash').trim() || 'gemini-3.6-flash'
  const timeoutMs = options?.timeoutMs ?? Math.max(2000, Number(process.env.GEMINI_TIMEOUT_MS || 15000))
  const retryDelayMs = options?.retryDelayMs ?? 300
  const client: GeminiGenerateContentClient =
    options?.client ?? (new GoogleGenAI({ apiKey }).models as unknown as GeminiGenerateContentClient)

  return {
    id: 'gemini',
    model,
    async recognizeLabel({ imageBuffer, mimeType }) {
      const mime = (mimeType || 'image/jpeg').toLowerCase()
      const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime
      if (!imageBuffer?.length || !SUPPORTED_IMAGE_MIMES.has(normalizedMime)) {
        return {
          ok: false,
          provider: 'gemini',
          model,
          text: '',
          fields: {},
          expiryDate: null,
          batchNumber: null,
          barcode: null,
          confidenceLevel: 'low',
          confidenceScore: 0,
          uncertainFields: ['image'],
          uncertaintyReason: 'Unsupported or empty image provided.',
          errorCode: 'unsupported_image',
          errorMessage: 'Unsupported or empty image format.',
        }
      }

      const base64 = imageBuffer.toString('base64')
      const callOnce = async () => {
        const timeoutPromise = new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('Gemini request timeout')), timeoutMs)
          timer.unref?.()
        })
        return Promise.race([
          client.generateContent({
            model,
            contents: [
              {
                role: 'user',
                parts: [
                  { text: GEMINI_MEDICINE_PROMPT },
                  { inlineData: { mimeType: normalizedMime, data: base64 } },
                ],
              },
            ],
            config: {
              temperature: 0,
              maxOutputTokens: 700,
              responseMimeType: 'application/json',
              responseSchema: GEMINI_RESPONSE_SCHEMA,
            },
          }),
          timeoutPromise,
        ])
      }

      let response: { text?: string | null } | null = null
      let lastError: ReturnType<typeof classifyGeminiError> | null = null

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          response = await callOnce()
          lastError = null
          break
        } catch (err) {
          lastError = classifyGeminiError(err)
          if (!lastError.retryable || attempt === 1) break
          await new Promise((r) => setTimeout(r, retryDelayMs))
        }
      }

      if (lastError) {
        return {
          ok: false,
          provider: 'gemini',
          model,
          text: '',
          fields: {},
          expiryDate: null,
          batchNumber: null,
          barcode: null,
          confidenceLevel: 'low',
          confidenceScore: 0,
          uncertainFields: [],
          uncertaintyReason: lastError.message,
          errorCode: lastError.code,
          errorMessage: lastError.message,
        }
      }

      const rawText = response?.text?.trim() || ''
      if (!rawText) {
        return {
          ok: false,
          provider: 'gemini',
          model,
          text: '',
          fields: {},
          expiryDate: null,
          batchNumber: null,
          barcode: null,
          confidenceLevel: 'low',
          confidenceScore: 0,
          uncertainFields: [],
          uncertaintyReason: 'Gemini returned an empty response.',
          errorCode: 'empty_response',
          errorMessage: 'AI vision returned an empty response.',
        }
      }

      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>
      } catch {
        return {
          ok: false,
          provider: 'gemini',
          model,
          text: '',
          fields: {},
          expiryDate: null,
          batchNumber: null,
          barcode: null,
          confidenceLevel: 'low',
          confidenceScore: 0,
          uncertainFields: [],
          uncertaintyReason: 'Gemini returned invalid JSON.',
          errorCode: 'invalid_response',
          errorMessage: 'AI vision returned an invalid response format.',
        }
      }

      const visibleText = typeof parsed.text === 'string' ? parsed.text.trim() : ''
      const fallbackFields = extractMedicineFieldsFromOcr(visibleText)
      const name = cleanNullableString(parsed.name) ?? (fallbackFields.name || null)
      const brand = cleanNullableString(parsed.brand) ?? (fallbackFields.brand || null)
      const genericName = cleanNullableString(parsed.genericName) ?? (fallbackFields.genericName || null)
      const strength = cleanNullableString(parsed.strength) ?? (fallbackFields.strength || null)
      const dosageForm = cleanNullableString(parsed.dosageForm) ?? (fallbackFields.dosageForm || null)
      const manufacturer = cleanNullableString(parsed.manufacturer) ?? (fallbackFields.manufacturer || null)
      const packSize = cleanNullableString(parsed.packSize) ?? (fallbackFields.packSize || null)
      const expiryDate = cleanNullableString(parsed.expiryDate)
      const batchNumber = cleanNullableString(parsed.batchNumber)
      const barcode = cleanNullableString(parsed.barcode)

      const rawScore = Number(parsed.confidenceScore)
      const confidenceScore = Number.isFinite(rawScore) ? Math.min(1, Math.max(0, rawScore)) : 0
      const confidenceLevel = classifyConfidence(confidenceScore, parsed.confidenceLevel)
      const uncertainFields = Array.isArray(parsed.uncertainFields)
        ? parsed.uncertainFields.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : []
      const uncertaintyReason =
        typeof parsed.uncertaintyReason === 'string' ? parsed.uncertaintyReason.trim() : ''

      return {
        ok: true,
        provider: 'gemini',
        model,
        text: visibleText,
        fields: {
          name: name ?? '',
          brand: brand ?? '',
          genericName: genericName ?? '',
          strength: strength ?? '',
          dosageForm: dosageForm ?? '',
          manufacturer: manufacturer ?? '',
          packSize: packSize ?? '',
        },
        expiryDate,
        batchNumber,
        barcode,
        confidenceLevel,
        confidenceScore,
        uncertainFields,
        uncertaintyReason,
      }
    },
  }
}

export function resolveVisionProvider(): VisionProvider | null {
  const provider = (process.env.VISION_PROVIDER || '').trim().toLowerCase()
  if (provider === 'none') return null

  const geminiKey =
    (process.env.GEMINI_API_KEY || '').trim() ||
    (process.env.GOOGLE_API_KEY || '').trim() ||
    (provider === 'gemini' ? (process.env.VISION_API_KEY || '').trim() : '')

  if ((!provider || provider === 'gemini') && geminiKey) {
    return createGeminiVisionProvider(geminiKey)
  }

  return null
}

export function visionCapabilityStatus() {
  const provider = resolveVisionProvider()
  return {
    visionAvailable: Boolean(provider),
    visionProvider: provider?.id ?? null,
    visionModel: provider?.model ?? null,
    visionUnavailableReason: provider
      ? null
      : 'Gemini Vision is not configured on the server (set GEMINI_API_KEY). OCR text extraction and barcode scanning remain available.',
  }
}
