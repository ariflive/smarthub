function identifier(value: string | undefined) {
  return value && value.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(value) ? value : undefined
}

export function noonUaeScope(env = process.env) {
  const project = identifier(env.SMARTHUB_NOON_UAE_PROJECT)
  const warehouse = identifier(env.SMARTHUB_NOON_UAE_WAREHOUSE)
  return project && warehouse ? { project, warehouse } : undefined
}

export function noonKsaProject(env = process.env) {
  return identifier(env.SMARTHUB_NOON_KSA_PROJECT)
}
