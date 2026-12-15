import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {NextRequest} from 'next/server'
import {randomUUID} from 'node:crypto'
import { POST as checkout } from '@/app/api/operator/stripe/setup-checkout-session/route'
import { POST as claim } from '@/app/api/operator/stripe/setup-claim/route'
import {deriveInstanceSecret,OPERATOR_TIMESTAMP_HEADER,signOperatorRequest} from '@/lib/operator'
const identity={source_instance:'atelier-app',organization_id:randomUUID(),account_id:randomUUID(),app_url:'https://atelier.example.test'}
const order={...identity,id:randomUUID(),offer_key:'setup_2500',price_id:'price_setup',consent_version:'setup_2500_v1',status:'creating',checkout_session_id:null,idempotency_key:'one-order-abc'}
const master='synthetic-integration-test-only'
function relay(body:object){const raw=JSON.stringify(body);const stamp=signOperatorRequest(raw,deriveInstanceSecret(master,'atelier-app'));return new NextRequest('https://cockpit.example.test/api/operator/stripe/setup',{method:'POST',headers:{'content-type':'application/json','x-operator-signature':stamp.signature,[OPERATOR_TIMESTAMP_HEADER]:stamp.timestamp},body:raw})}
beforeEach(()=>{for(const [k,v] of Object.entries({OPERATOR_MODE:'true',OPERATOR_MASTER_SECRET:master,OPERATOR_SUPABASE_URL:'https://db.example.test',OPERATOR_SUPABASE_SERVICE_ROLE_KEY:'synthetic-fixture',STRIPE_SECRET_KEY:'sk_test_fixture',STRIPE_PRICE_SETUP:'price_setup',STRIPE_WEBHOOK_SECRET:'whsec_fixture',STRIPE_SETUP_CHECKOUT_ENABLED:'true'}))vi.stubEnv(k,v)})
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals()})
describe('passage app signée → cockpit → caisse unique',()=>{
 it('réserve la commande, demande une seule prestation au bon prix et confirme le rattachement avant de retourner la caisse',async()=>{
  const queue:string[]=[];let session:URLSearchParams|undefined
  vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{const u=new URL(input instanceof Request?input.url:input.toString());const step=u.pathname.split('/').pop()!;queue.push(step);switch(step){
   case 'price_setup':return Response.json({id:'price_setup',active:true,currency:'eur',unit_amount:250000,type:'one_time',recurring:null,tax_behavior:'exclusive',livemode:false});
   case 'reserve_stripe_setup_order':return Response.json({result:'reserved',order_id:order.id});
   case 'operator_setup_orders':return Response.json([order]);
   case 'sessions':
    session=new URLSearchParams(String(init?.body))
    return Response.json({
      id:'cs_test_fixture', url:'https://checkout.stripe.com/c/pay/fixture', livemode:false,
      currency:'eur', amount_subtotal:250000, amount_total:250000,
      automatic_tax:{enabled:false,status:null}, total_details:{amount_tax:0,amount_shipping:0,amount_discount:0},
    })
   case 'attach_stripe_setup_checkout':return Response.json(true);
   default:throw Error('unexpected request')
  }})
  const res=await checkout(relay({...identity,account_email:'artisan@example.test'}));expect(await res.json()).toEqual({outcome:'checkout',url:'https://checkout.stripe.com/c/pay/fixture'});expect(queue).toEqual(['price_setup','reserve_stripe_setup_order','operator_setup_orders','sessions','attach_stripe_setup_checkout']);expect(session?.get('mode')).toBe('payment');expect(session?.get('line_items[0][price]')).toBe('price_setup');expect(session?.get('success_url')).toBe(identity.app_url+'/cle-en-main/acces?checkout=success');expect(session?.get('metadata[organization_id]')).toBe(identity.organization_id)
  expect(session?.get('invoice_creation[invoice_data][metadata][setup_order_id]')).toBe(order.id)
  expect(session?.get('automatic_tax[enabled]')).toBe('false')
  expect(session?.get('invoice_creation[invoice_data][footer]')).toContain('TVA non applicable, article 293 B du CGI')
  expect(session?.get('consent_collection[terms_of_service]')).toBe('required')
  expect(session?.get('custom_text[terms_of_service_acceptance][message]')).toContain('](https://www.atelier-btp.fr/cgv)')
  expect(session?.get('invoice_creation[invoice_data][metadata][offer_key]')).toBe(order.offer_key)
  expect(session?.get('adaptive_pricing[enabled]')).toBe('false')
 });
 it('ne crée pas de session si le prix Stripe vaut encore 3000 euros',async()=>{const f=vi.fn(async()=>Response.json({id:'price_setup',active:true,currency:'eur',unit_amount:300000,type:'one_time',recurring:null,tax_behavior:'exclusive',livemode:false}));vi.stubGlobal('fetch',f);expect((await checkout(relay({...identity,account_email:'artisan@example.test'}))).status).toBe(503);expect(f).toHaveBeenCalledTimes(1)});
 it('ne donne aucun accès sans commande au moment de la récupération',async()=>{const f=vi.fn(async()=>Response.json([]));vi.stubGlobal('fetch',f);expect(await (await claim(relay(identity))).json()).toEqual({outcome:'not-found'});expect(f).toHaveBeenCalledTimes(1)})
})