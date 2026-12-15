'use server'

import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { getSetupOwner } from '@/lib/setup/access'
import { readSetupCompany } from '@/lib/setup/company'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'

export async function saveSetupCompany(version: string, _state: {error:string}, form: FormData): Promise<{error:string}> {
  const owner = await getSetupOwner()
  if (!owner || form.get('organizationId') !== owner.organizationId) return {error:'Votre espace a changé. Rouvrez cette page avant de continuer.'}
  const data = await readSetupCompany(form)
  if (data.error !== undefined) return {error:data.error}
  let logoUrl: string | null = null
  let uploadedPath: string | null = null
  if (data.upload) {
    const {file,ext} = data.upload
    const bucket = (await createClient()).storage.from('logos')
    const path = `${owner.userId}/${owner.organizationId}/${crypto.randomUUID()}.${ext}`
    const uploaded = await bucket.upload(path,file,{contentType:file.type,upsert:false})
    if (uploaded.error) return {error:'Le logo n’a pas été enregistré. Réessayez ou continuez sans logo.'}
    uploadedPath = path
    logoUrl = bucket.getPublicUrl(path).data.publicUrl
  }
  const {error} = await createAdminClient().rpc('finish_setup_company', {
    p_actor: owner.userId, p_org: owner.organizationId, p_name: data.name, p_logo: logoUrl,
    p_activity: data.activity, p_details: data.details, p_version: version,
  })
  if (error) {
    // Only expected, definitive database refusals authorize deleting this attempt.
    // Timeouts, lost replies and unknown transaction outcomes leave it intact.
    if (uploadedPath && ['42501','22023','23503','23514','P0001','40001'].includes(error.code)) await createAdminClient().storage.from('logos').remove([uploadedPath])
    if (error.code === '40001') return {error:'Vos informations ont changé. Rechargez la page pour les retrouver.'}
    return {error:'Les informations de votre entreprise n’ont pas pu être enregistrées. Rouvrez cette page et réessayez.'}
  }
  revalidatePath('/', 'layout')
  redirect('/cle-en-main/sarah')
}
