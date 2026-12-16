/**
 * Optional external medicine reference lookup (OpenFDA public drug NDC/label API).
 *
 * Note on DRAP (Drug Regulatory Authority of Pakistan):
 * DRAP does not publish an official public developer REST API. Never invent DRAP
 * endpoints or fabricate DRAP verification. DRAP references must be entered/verified
 * manually by authorized pharmacists via MedicineMonograph.
 *
 * When EXTERNAL_MEDICINE_LOOKUP=openfda is enabled, queries OpenFDA's public API
 * as an unverified external reference (`verifiedByHera: false`).
 */
export type ExternalMedicineReference = {
  sourceName: string
  sourceType: 'external_reference'
  verifiedByHera: false
  brandName: string
  genericName: string
  dosageForm: string
  strength: string
  manufacturer: string
  ndcCode?: string
}

export async function lookupExternalMedicineReference(query: string): Promise<ExternalMedicineReference[]> {
  if ((process.env.EXTERNAL_MEDICINE_LOOKUP || '').trim().toLowerCase() !== 'openfda') {
    return []
  }
  const q = query.trim().replace(/["\\]/g, '')
  if (q.length < 3) return []

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2500)
  try {
    const url = `https://api.fda.gov/drug/ndc.json?search=brand_name:${encodeURIComponent(q)}+OR+generic_name:${encodeURIComponent(q)}&limit=3`
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) return []
    const payload = (await res.json()) as {
      results?: Array<{
        brand_name?: string
        generic_name?: string
        dosage_form?: string
        labeler_name?: string
        product_ndc?: string
        active_ingredients?: Array<{ strength?: string }>
      }>
    }
    return (payload.results || []).map((item) => ({
      sourceName: 'OpenFDA (FDA NDC)',
      sourceType: 'external_reference',
      verifiedByHera: false,
      brandName: item.brand_name || '',
      genericName: item.generic_name || '',
      dosageForm: item.dosage_form || '',
      strength: item.active_ingredients?.map((a) => a.strength).filter(Boolean).join(' / ') || '',
      manufacturer: item.labeler_name || '',
      ndcCode: item.product_ndc,
    }))
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}
