/** WebM d'abord (éprouvé sur Chrome et Android) ; MP4 pour les Safari qui n'enregistrent que ça. */
export const SARAH_RECORDING_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
] as const

export function selectSarahRecordingMimeType(isSupported: (mimeType: string) => boolean): string | null {
  return SARAH_RECORDING_MIME_TYPES.find(isSupported) ?? null
}
