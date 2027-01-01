import sharp from 'sharp'
import {publicDomain,siteClient,pageIcons,readLimited} from './discovery.js'
import {imageInput} from './image-input.js'

export const imageSources=['dashboard-icons','google-favicon','duckduckgo','website','website-preview','chrome-favicon','brave','serpapi']

// Chrome embeds small PNGs in its export. Ignore malformed icons without
// failing the bookmark, and never follow ICON_URI or any other supplied URL.
export async function chromeFavicon(value){
  if(typeof value!=='string' || value.length>131072 || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(value)) return
  try{
    const png=Buffer.from(value.split(',')[1],'base64')
    const buffer=await sharp(png,{limitInputPixels:512*512,failOn:'warning'})
      .resize(128,128,{fit:'inside',withoutEnlargement:true}).webp({quality:95}).toBuffer()
    return 'data:image/webp;base64,'+buffer.toString('base64')
  }catch{return}
}

function google(domain){
  const url=new URL('https://t2.gstatic.com/faviconV2')
  url.search=new URLSearchParams({
    client:'SOCIAL',type:'FAVICON',fallback_opts:'TYPE,SIZE,URL',url:'https://'+domain,size:'256'
  })
  return url.href
}

async function thumbnail(res){
  const type=res.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if(!res.ok || (!type?.startsWith('image/') && type!=='application/octet-stream')){
    await res.body?.cancel()
    return {reason:res.ok?'invalid_image':'http_error',httpStatus:res.status}
  }
  const input=imageInput(await readLimited(res,1024*1024),type)
  if(!input) return {reason:'invalid_image'}
  const {width,height,format}=await input.metadata()
  if(format!=='svg' && Math.min(width,height)<32) return {reason:'too_small'}
  if(Math.max(width,height)>8*Math.min(width,height)) return {reason:'too_wide'}

  const pixels=await input.clone().resize(32,32,{fit:'contain',background:'#0000'}).toColourspace('srgb').ensureAlpha().raw().toBuffer()
  let visible=0,colour=0,white=0
  for(let i=0;i<pixels.length;i+=4){
    if(pixels[i+3]<64) continue
    visible++
    const min=Math.min(pixels[i],pixels[i+1],pixels[i+2])
    if(Math.max(pixels[i],pixels[i+1],pixels[i+2])-min>32) colour++
    if(min>230) white++
  }
  if(visible<10 || white===32*32) return {reason:'blank'}
  if(white>visible*0.95) input.flatten({background:'#18395d'})
  const buffer=await input.resize(256,256,{fit:'inside',withoutEnlargement:format!=='svg'}).webp({quality:92}).toBuffer()
  return {image:'data:image/webp;base64,'+buffer.toString('base64'),pixels,width,height,
    transparent:visible<900,colour:colour>visible*0.02}
}

function similar(a,b){
  let difference=0
  for(let i=0;i<a.length;i++) difference+=Math.abs(a[i]-b[i])
  return difference/a.length<5
}

export function searchProviders(){
  const available=[]
  if(process.env.BRAVE_SEARCH_API_KEY?.trim()) available.push('brave')
  if(process.env.SERPAPI_API_KEY?.trim()) available.push('serpapi')
  return available
}

// Only fetch provider-hosted thumbnails. Original result URLs are untrusted.
async function searchThumbnails(provider,query,signal){
  const brave=provider==='brave'
  const endpoint=new URL(brave?'https://api.search.brave.com/res/v1/images/search':'https://serpapi.com/search.json')
  const headers={Accept:'application/json'}
  if(brave) headers['X-Subscription-Token']=process.env.BRAVE_SEARCH_API_KEY.trim()
  endpoint.search=new URLSearchParams(brave?{q:query,count:10,safesearch:'strict'}:
    {engine:'google_images',q:query,safe:'active',api_key:process.env.SERPAPI_API_KEY.trim()})
  const response=await fetch(endpoint.href,{headers,signal,redirect:'error'})
  if(!response.ok){
    await response.body?.cancel()
    throw Error(response.status===429?'rate_limited':'search_failed')
  }
  const data=JSON.parse(await readLimited(response,2*1024*1024))
  const results=brave?data.results:(data.images_results??data.image_results)
  if(!Array.isArray(results)) throw Error('search_failed')
  const urls=new Set()
  for(const item of results){
    const value=brave?item?.thumbnail?.src:item?.thumbnail
    if(typeof value!=='string' || value.length>4096 || !URL.canParse(value)) continue
    const url=new URL(value)
    if(url.protocol!=='https:' || url.port || url.username || url.password) continue
    const google=/^encrypted-tbn[0-9]\.gstatic\.com$/.test(url.hostname) ||
      (url.hostname==='serpapi.com' && /^\/searches\/[a-f0-9]+\/images\/[a-f0-9]+\.(jpe?g|png|webp)$/i.test(url.pathname))
    if(brave?url.hostname==='imgs.search.brave.com':google){
      urls.add(url.href)
    }
    if(urls.size===6) break
  }
  return [...urls]
}

const reasons=new Set(['non_public_address','blocked_url','blocked_redirect','too_large','unsafe_svg'])
export async function findArtwork({logoSlug,domain},log,signal,bookmarkDomain,{searchProvider,searchTerm,allowSearch}={}){
  const timeout=AbortSignal.timeout(5000)
  const lookupSignal=signal?AbortSignal.any([signal,timeout]):timeout
  function failed(source,error){
    const reason=signal?.aborted?'cancelled':timeout.aborted?'timeout':
      reasons.has(error.message)?error.message:'fetch_or_decode_failed'
    log({source,success:false,reason})
  }
  async function load(source,request,bonus=0){
    try{
      const {image,pixels,...details}=await thumbnail(await request())
      log({source,...details,success:Boolean(image)})
      if(!image) return null
      const score=bonus+(details.colour?300:0)+(details.transparent?40:0)+Math.min(256,details.width,details.height)
      return {image,imageSource:source,pixels,score}
    }catch(error){failed(source,error);return null}
  }
  const remote=(source,url,bonus)=>load(source,()=>fetch(url,{redirect:'error',signal:lookupSignal}),bonus)
  const jobs=[]
  if(typeof logoSlug==='string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(logoSlug)){
    jobs.push(remote('dashboard-icons','https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons@main/png/'+logoSlug+'.png',80))
  }
  let resolved=false
  const site=publicDomain(bookmarkDomain)
  const suggested=publicDomain(domain)
  if(suggested && suggested===domain.toLowerCase() && suggested!==site){
    jobs.push(remote('google-favicon',google(suggested),site?-70:0))
  }
  if(site){
    // Only the registered domain from the bookmark can trigger direct requests.
    const client=siteClient(site,lookupSignal)
    const root=new URL('https://'+site+'/')
    const icon=url=>load('website',async()=>(await client.get(url)).response,100)
    async function discover(){
      const {url,response}=await client.get(root)
      if(!response.ok || !/^text\/html\b/i.test(response.headers.get('content-type'))){
        await response.body?.cancel()
        log({source:'homepage',success:false,reason:'no_html',httpStatus:response.status})
        return []
      }
      const html=await readLimited(response,1024*1024)
      const links=pageIcons(html.toString('utf8'),url,site)
      log({source:'homepage',success:true,candidates:links.length})
      return Promise.all(links.filter(link=>link.url.href!==root.href+'favicon.ico').map(link=>
        link.priority===100?load('website-preview',async()=>(await client.get(link.url)).response,-620):icon(link.url)))
    }
    jobs.push(client.resolve(site).then(()=>{
      resolved=true
      return Promise.all([
        remote('google-favicon',google(site),40),
        remote('duckduckgo','https://icons.duckduckgo.com/ip3/'+site+'.ico',20),
        icon(new URL('/favicon.ico',root)),
        discover().catch(error=>{failed('homepage',error);return []})
      ])
    }).catch(error=>{failed('homepage',error);return []}))
  }
  if(!jobs.length) log({success:false,reason:'no_valid_lookup_terms'})
  const matches=(await Promise.all(jobs)).flat(2).filter(Boolean)
  const unique=[]
  function rank(){
    unique.length=0
    matches.sort((a,b)=>b.score-a.score)
    for(const match of matches){
      if(!unique.some(item=>similar(item.pixels,match.pixels))) unique.push(match)
      if(unique.length===6) break
    }
  }
  rank()
  if(searchProvider && !signal?.aborted){
    let status='skipped'
    if(!resolved) status='private'
    else if(!searchProviders().includes(searchProvider)) status='missing_key'
    else if(searchTerm || unique.filter(item=>item.imageSource!=='website-preview').length<2){
      const deadline=AbortSignal.timeout(6500)
      const searchSignal=signal?AbortSignal.any([signal,deadline]):deadline
      try{
        // Image search may use paid quota; the caller gates it through the
        // same limit as AI calls. Denial looks like provider rate limiting.
        const paid=allowSearch?.()
        if(paid && !paid.ok) throw Error('rate_limited')
        const urls=await searchThumbnails(searchProvider,(searchTerm || site)+' official logo',searchSignal)
        const extra=await Promise.all(urls.map(url=>load(searchProvider,
          ()=>fetch(url,{signal:searchSignal,redirect:'error'}),searchTerm?160:-90)))
        matches.push(...extra.filter(Boolean))
        rank()
        status=unique.some(item=>item.imageSource===searchProvider)?'found':'no_new_images'
      }catch(error){
        status=deadline.aborted?'timeout':error.message==='rate_limited'?'rate_limited':'search_failed'
      }
    }
    log({source:'image-search',provider:searchProvider,status})
  }
  if(matches.length) log({source:'gallery',success:true,matches:matches.length,choices:unique.length})
  return unique.map(({image,imageSource})=>({image,imageSource}))
}
