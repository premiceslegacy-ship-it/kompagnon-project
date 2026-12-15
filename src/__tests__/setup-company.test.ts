import { describe,it,expect } from 'vitest'
import { MAX_LOGO_BYTES, readSetupCompany } from '@/lib/setup/company'

function form(name=' Le bon artisan ',activity='',logo?:File) { const f=new FormData();f.set('name',name);f.set('activity',activity);if(logo)f.set('logo',logo);return f }
describe('identité du démarrage clé en main',()=>{
  it('conserve les champs facultatifs absents',async()=>{expect(await readSetupCompany(form())).toEqual({name:'Le bon artisan',activity:null,upload:null,details:{}})})
  it('prépare les champs des documents au format des réglages', async () => {
    const f = form()
    f.set('siret', '73282932000074'); f.set('iban', 'fr7630006000011234567890189')
    f.set('is_vat_subject', 'false'); f.set('vat_number', 'ancien')
    f.set('city', ' Paris '); f.set('email', 'CONTACT@example.test'); f.set('is_admin', 'true')
    expect((await readSetupCompany(f)).details).toEqual({
      siret:'732 829 320 00074', siren:'732 829 320', iban:'FR76 3000 6000 0112 3456 7890 189',
      is_vat_subject:'false', vat_number:null, city:'Paris', email:'contact@example.test',
    })
  })
  it.each([['iban','FR7630006000011234567890188'],['siret','123'],['email','a@'],['postal_code','123456'],['vat_number','FR123'],['is_vat_subject','no']])('refuse %s invalide', async (key,value) => {
    const f = form(); f.set(key,value)
    expect((await readSetupCompany(f)).error).toBeTruthy()
  })
  it('applique le vocabulaire du métier choisi',async()=>{const v=await readSetupCompany(form('Durand','plomberie'));expect(v.activity).toMatchObject({id:'plomberie',profile:'btp'})})
  it.each([[' ',''],['x'.repeat(121),''],['Dupont','bogus']])('refuse une identité invalide',async(n,a)=>{expect((await readSetupCompany(form(n,a))).error).toBeTruthy()})
  it('refuse une fausse image et un fichier trop grand',async()=>{for(const fake of [new File(['<svg/>'],'logo.png',{type:'image/png'}),new File([new Uint8Array(MAX_LOGO_BYTES+1)],'photo.jpg',{type:'image/jpeg'})])expect((await readSetupCompany(form('Entreprise','',fake))).error).toBeTruthy()})
  it('décode les pixels PNG et JPEG sans publier les métadonnées source',async()=>{
    const { PNG }=await import('pngjs');const jpeg=await import('jpeg-js')
    const img=new PNG({width:1,height:1});img.data.fill(255)
    const bytes=PNG.sync.write(img), jpg=jpeg.encode({width:1,height:1,data:img.data,comments:['confidentiel']}).data
    for (const [type,b] of [['image/png',bytes],['image/jpeg',jpg]] as const) {
      const {upload}=await readSetupCompany(form('Maison','',new File([Uint8Array.from(b)],'logo',{type})))
      expect(upload?.file.type).toBe(type);expect(await upload!.file.text()).not.toContain('confidentiel')
    }
    bytes.writeUInt32BE(5000000,16)
    for(const b of [bytes,bytes.subarray(0,8)])expect((await readSetupCompany(form('Maison','',new File([Uint8Array.from(b)],'logo.png',{type:'image/png'})))).error).toBeTruthy()
  })
})
