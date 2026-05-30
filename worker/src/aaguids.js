export const ZERO_AAGUID = '00000000-0000-0000-0000-000000000000'

/**
 * Verified AAGUID provider names from passkeydeveloper/passkey-authenticator-aaguids.
 * Used strictly as UX hints in PassKey management views.
 */
const AAGUID_PROVIDERS = {
  'd548826e-79b4-db40-a3d8-11116f7e8349': { name: 'Bitwarden', kind: 'bitwarden' },
  'bada5566-a7aa-401f-bd96-45619a55120d': { name: '1Password', kind: '1password' },
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': { name: 'Google 密码管理器', kind: 'google' },
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': { name: 'Apple 密码', kind: 'apple' },
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': { name: 'iCloud 钥匙串', kind: 'apple' },
}

export function resolveProviderFromAaguid(aaguid) {
  if (!aaguid || aaguid === ZERO_AAGUID) {
    return { name: '', kind: 'generic' }
  }
  const normalized = String(aaguid).toLowerCase()
  return AAGUID_PROVIDERS[normalized] || { name: '', kind: 'generic' }
}
