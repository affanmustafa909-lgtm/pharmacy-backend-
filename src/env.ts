import 'dotenv/config'

const DEFAULT_JWT_SECRET = 'dev-only-hera-secret-change-me'

function required(name: string, fallback?: string) {
  const value = process.env[name] ?? fallback
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

const nodeEnv = process.env.NODE_ENV ?? 'development'
const isProd = nodeEnv === 'production'

const weakSecrets = new Set([
  'replace-with-a-long-random-string',
  'dev-only-hera-secret-change-me',
  'secret',
  'changeme',
])

function resolveJwtSecret() {
  const value = process.env.JWT_SECRET

  if (isProd) {
    if (!value || weakSecrets.has(value) || value.length < 32) {
      throw new Error(
        'JWT_SECRET must be set to a strong secret (32+ chars) when NODE_ENV=production',
      )
    }
    return value
  }

  return required('JWT_SECRET', DEFAULT_JWT_SECRET)
}

export const env = {
  nodeEnv,
  databaseUrl: required('DATABASE_URL', 'postgresql://hera:hera@localhost:5436/hera'),
  jwtSecret: resolveJwtSecret(),
  port: Number(process.env.PORT ?? 4000),
  isProd,
  corsOrigins: (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
  enforceOutOfCity:
    process.env.ENFORCE_OUT_OF_CITY === 'true' ||
    process.env.ENFORCE_OUT_OF_CITY === '1' ||
    (isProd &&
      process.env.ENFORCE_OUT_OF_CITY !== 'false' &&
      process.env.ENFORCE_OUT_OF_CITY !== '0'),
}
