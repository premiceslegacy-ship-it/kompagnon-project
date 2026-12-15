import {beforeEach,describe,it,expect,vi} from 'vitest'
const {rpc,remove,upload,decode,owner}=vi.hoisted(()=>({rpc:vi.fn(),remove:vi.fn(),upload:vi.fn(),decode:vi.fn(),owner:vi.fn()}))
vi.mock('@/lib/setup/access',()=>({getSetupOwner:owner}))
vi.mock('@/lib/setup/company',()=>({readSetupCompany:decode}))
vi.mock('@/lib/supabase/admin',()=>({createAdminClient:()=>({rpc,storage:{from:()=>({remove})}})}))
vi.mock('@/lib/supabase/server',()=>({createClient:()=>({storage:{from:()=>({upload,getPublicUrl:(path:string)=>({data:{publicUrl:'https://test.invalid/'+path}})})}})}))
vi.mock('next/cache',()=>({revalidatePath:vi.fn()}))
import {saveSetupCompany} from '@/app/cle-en-main/demarrer/actions'
describe('nettoyage après sauvegarde du logo',()=>{
 beforeEach(()=>{vi.clearAllMocks();owner.mockResolvedValue({userId:'owner',organizationId:'entreprise'});decode.mockResolvedValue({name:'Atelier',activity:null,upload:{file:new File(['test'],'test.png',{type:'image/png'}),ext:'png'}});upload.mockResolvedValue({error:null})})
 it.each([['42501',true],['08007',false],['40003',false],['',false]])('issue de transaction %s',async(code,clean)=>{
  const form=new FormData();form.set('organizationId','entreprise');rpc.mockResolvedValue({error:{code}})
  const {error}=await saveSetupCompany('2026-01-01T00:00:00Z',{error:''},form);expect(error).toBeTruthy();expect(upload).toHaveBeenCalledOnce();if(clean)expect(remove).toHaveBeenCalledWith([upload.mock.calls[0][0]]);else expect(remove).not.toHaveBeenCalled()
 })
})