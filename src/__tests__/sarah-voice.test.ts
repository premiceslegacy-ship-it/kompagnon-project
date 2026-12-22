import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SARAH_VOICE_REMINDER, formatSarahVoiceRules } from '@/lib/ai/sarah-voice'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

describe('voix de Sarah', () => {
  it('tutoie l\'équipe, parle chantier, mais vouvoie les clients', () => {
    const rules = formatSarahVoiceRules()
    expect(rules).toContain('tutoies toujours')
    expect(rules).toContain('chantier')
    expect(rules).toContain('vouvoie ce client')
    expect(rules).toContain('assistante IA')
    const spoken = formatSarahVoiceRules({ spoken: true })
    expect(spoken).toContain('À l\'oral')
    expect(spoken).toContain('tu redis en une phrase')
    expect(spoken).toContain('comme on les dit')
    expect(rules).not.toContain('À l\'oral')
    expect(rules).toContain('Une idée par phrase')
    expect(`${spoken}${SARAH_VOICE_REMINDER}`).not.toMatch(/[\u2013\u2014\u2026]/)
    expect(SARAH_VOICE_REMINDER).toContain('tutoies')
    expect(rules).toContain('Aucun markdown')
    expect(rules).toContain('Réponds d\'abord à ce qu\'on te demande')
    expect(SARAH_VOICE_REMINDER).toContain('pas d\'astérisques')
    expect(SARAH_VOICE_REMINDER).toContain('DERNIÈRE question')
    expect(SARAH_VOICE_REMINDER).toContain('Au passage')
  })

  it('est appliquée au chat, à la voix et au brief du matin, avec le rappel final dans le chat', () => {
    const chat = read('src/app/api/ai/sarah-secretary/route.ts')
    expect(chat).toContain('${formatSarahVoiceRules()}')
    expect(chat).toContain('${SARAH_VOICE_REMINDER}')
    expect(chat).not.toMatch(/Tu vouvois/)
    expect(chat).toContain('Pour toute autre question, réponds directement')
    expect(read('src/app/api/ai/elevenlabs/signed-url/route.ts')).toContain('formatSarahVoiceRules({ spoken: true })')
    expect(read('src/app/api/cron/sarah-daily-brief/route.ts')).toContain('formatSarahVoiceRules()')
  })

  it('laisse le texte envoyé aux clients vouvoyé (e-mail et relances)', () => {
    expect(read('src/app/api/ai/email-draft/route.ts')).toContain('Vouvoie le destinataire')
    expect(read('src/app/api/cron/sarah-proactive/route.ts')).toContain('Je me permets de vous relancer')
  })

})
