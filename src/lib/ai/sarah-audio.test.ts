import { describe, expect, it } from 'vitest'
import { selectSarahRecordingMimeType } from './sarah-audio'

describe('Sarah recording MIME type', () => {
  it('keeps WebM when the browser records it and falls back to MP4 on Safari', () => {
    expect(selectSarahRecordingMimeType(() => true)).toBe('audio/webm;codecs=opus')
    expect(selectSarahRecordingMimeType(type => type === 'audio/mp4')).toBe('audio/mp4')
    expect(selectSarahRecordingMimeType(() => false)).toBeNull()
  })
})
