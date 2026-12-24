import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

type RiderTestClient = {
  loginRider: (identifier: string, password: string, persist: boolean) => Promise<unknown>
  loadRiderOrders: () => Promise<Array<{ number: string }>>
  loadRiderOrder: (number: string) => Promise<{ number: string; parcelCustody?: { state: string } | null }>
  verifyRiderPickup: (number: string, code: string, options: {
    itemQuantities: Array<{ sku: string; actualQuantity: number }>
  }) => Promise<{ ok: boolean }>
  pickupRiderOrder: (number: string) => Promise<{ number: string }>
  deliverRiderOrder: (number: string, options: { collectedAmount: number }) => Promise<{ number: string }>
  initiateReturnToPharmacy: (number: string, note?: string) => Promise<{ ok: boolean }>
  requestHandover: (number: string, riderId: string, reason: string) => Promise<{ handover: { id: string } }>
  acceptHandover: (id: string) => Promise<unknown>
}

// Execute the actual Rider TypeScript client against the local HTTP server.
// Only native platform storage and API host configuration are replaced.
export function loadRiderTestClient(base: string): RiderTestClient {
  const url = new URL(base)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
    throw new Error('Rider integration requires a local test server')
  }
  const root = fileURLToPath(new URL('../../../Rider-App/src/lib/api.ts', import.meta.url))
  const cache = new Map<string, { exports: unknown }>()
  function load(filename: string): unknown {
    const cached = cache.get(filename)
    if (cached) return cached.exports
    const module = { exports: {} as unknown }
    cache.set(filename, module)
    const requireFromFile = createRequire(pathToFileURL(filename))
    const localRequire = (specifier: string): unknown => {
      if (specifier === 'react-native') return { Platform: { OS: 'test' } }
      if (specifier === 'react-native-keychain') return { resetGenericPassword: async () => true }
      if (specifier === '../config/apiConfig') return { getApiCandidates: () => [base] }
      if (!specifier.startsWith('.')) return requireFromFile(specifier)
      const stem = resolve(dirname(filename), specifier)
      const target = [stem, stem + '.ts', stem + '.tsx', resolve(stem, 'index.ts')].find(existsSync)
      if (!target) throw new Error('Cannot resolve Rider client module')
      return load(target)
    }
    const code = ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText
    new Function('require', 'module', 'exports', code)(localRequire, module, module.exports)
    return module.exports
  }
  return load(root) as RiderTestClient
}
