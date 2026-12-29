const preference = 'atelier:microphone'
let inMemory = ''

// Only the opaque input identifier is kept on this device. Never save a label or audio sample.
export function selectedInput() {
  try { return localStorage.getItem(preference) ?? '' } catch { return inMemory }
}

export function chooseInput(id: string) {
  inMemory = id
  try {
    if (id) localStorage.setItem(preference, id)
    else localStorage.removeItem(preference)
  } catch { /* Private browsing: retain the choice until the tab closes. */ }
}

export function openMicrophone(id = selectedInput()) {
  if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('Audio', 'NotSupportedError')
  return navigator.mediaDevices.getUserMedia({ audio: id ? { deviceId: { exact: id } } : true })
}

export function microphoneError(error: unknown) {
  const name = error && typeof error === 'object' && 'name' in error ? error.name : ''
  if (name === 'OverconstrainedError' || name === 'NotFoundError') return 'Micro introuvable. Choisis une autre entrée dans les réglages du micro.'
  if (name === 'NotAllowedError') return 'Autorise le micro dans ton navigateur, puis réessaie.'
  if (name === 'NotReadableError') return 'Ce micro est occupé. Ferme l’autre application ou change de micro.'
  return 'Micro indisponible. Vérifie ton appareil ou écris ta demande.'
}
