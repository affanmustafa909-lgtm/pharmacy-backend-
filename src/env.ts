import 'dotenv/config'

const DEFAULT_JWT_SECRET = 'dev-only-hera-secret-change-me'

function required(name: string, fallback?: string) {
  const value = process.env[name] ?? fallback
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

const nodeEnv = process.env.NODE_ENV ?? 'development'
const jwtSecret = required('JWT_SECRET', DEFAULT_JWT_SECRET)

if (nodeEnv === 'production' && (!process.env.JWT_SECRET || jwtSecret === DEFAULT_JWT_SECRET)) {
  throw new Error('JWT_SECRET must be set to a strong non-default value in production')
}

export const env = {
  nodeEnv,
  databaseUrl: required('DATABASE_URL', 'postgresql://hera:hera@localhost:5436/hera'),
  jwtSecret,
  port: Number(process.env.PORT ?? 4000),
}
