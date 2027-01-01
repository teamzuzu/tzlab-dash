import {parseBookmarks,planImport} from './bookmarks.js'
import {sites} from './sites.js'
const $=selector=>document.querySelector(selector)
const el=(tag,cls='',text='')=>Object.assign(document.createElement(tag),{className:cls,textContent:text})
const dialog=$('#editor'), title=$('#title'), url=$('#url'), search=$('#search')
let items=[],editing,folder,image,imageSource,backgroundColor=null,version=0
const sourceNames={brave:'Brave Images',serpapi:'Google Images','chrome-favicon':'Chrome export','dashboard-icons':'Dashboard Icons','google-favicon':'Google favicon',
  duckduckgo:'DuckDuckGo favicon',website:'Website logo','website-preview':'Website preview',library:'Icon library'}
const providerNames={gemini:'Google Gemini',openai:'OpenAI'}
const localHint='Matching runs locally.'
let folderHint='Suggestions may send the folder name and any upload to the configured AI provider.'
let matchingHint='Suggestions may send the registered domain, name and thumbnail to the configured AI provider.'
const byId=id=>items.find(i=>i.id===id)
const children=id=>items.filter(i=>i.parent===id)
const current=()=>byId(Number(location.hash.slice(1)))?.id??null
async function api(path,method='GET',body){
  const options={method}
  if(body!==undefined){
    options.headers={'Content-Type':'application/json'}
    options.body=JSON.stringify(body)
  }
  const res=await fetch('/api/'+path,options)
  let data=null
  try{data=await res.json()}catch{}
  if(!res.ok) throw Error(data?.error || 'Request failed (HTTP '+res.status+').')
  if(data===null) throw Error('Unexpected server response.')
  return data
}
async function refresh(){
  try{
    items=await api('items')
    render()
    return true
  }catch(e){$('#message').textContent=e.message}
}
function darkBackground(hex){
  const [r,g,b]=hex.slice(1).match(/../g).map(pair=>{
    const n=parseInt(pair,16)/255
    return n<=.04045?n/12.92:((n+.055)/1.055)**2.4
  })
  return .2126*r+.7152*g+.0722*b<.179
}
function artwork(item,face){
  const colour=item.backgroundColor
  const dark=colour && darkBackground(colour)
  const site=sites.find(([name,host])=>item.url && new URL(item.url).hostname.replace(/^www\./,'')===host)
  const preset=site && '/icons/'+site[0].toLowerCase()+'.svg'
  const src=(!item.image && preset) || item.matchedImage || item.image
  if(src?.startsWith('data:') && !item.imageSource){
    const img=el('img')
    img.className='uploaded'
    img.src=src
    face.append(img)
  }else if((item.imageSource && !item.matchedImage) || src?.startsWith('/icons/local-')){
    const img=el('img','artwork')
    img.alt=''
    img.src=src
    if(dark && src.startsWith('/icons/') && !src.startsWith('/icons/local-')) img.style.filter='invert(1)'
    if(src.startsWith('/icons/local-light-')) face.style.background='#18395d'
    face.append(img)
  }else if(src){
    const logo=el('div','logo')
    const branded=src===preset
    const neutral=!branded || site[2]==='#fff'
    face.style.background=neutral?'var(--neutral-tile,#fff)':site[2]
    logo.style.setProperty('--icon','url("'+src+'")')
    const ink=branded?site[3]||'white':'#18395d'
    const monochrome=neutral && (!branded || ink==='#111' || ink==='#222')
    const autoInk=monochrome?'var(--neutral-ink,'+ink+')':ink
    logo.style.setProperty('--color',colour?(dark?'white':'black'):autoInk)
    if(src==='/icons/google.svg') logo.style.background='conic-gradient(from -44deg,#ea4335 0 24%,#4285f4 24% 50%,#34a853 50% 78%,#fbbc05 78% 95%,#ea4335 95%)'
    if(src==='/icons/figma.svg') logo.style.background='linear-gradient(#ff6350 33%,#9280ff 33% 66%,#15cd99 66%)'
    face.append(logo)
  }else if(!item.url){
    face.classList.add('collection')
    const mini=el('section','mini')
    for(const child of children(item.id).slice(0,4)){
      const box=el('div')
      if(child.url || child.image) artwork(child,box)
      else{
        box.textContent='📁'
        if(child.backgroundColor) box.style.background=child.backgroundColor
      }
      mini.append(box)
    }
    face.append(mini.childElementCount?mini:el('span','','📁'))
  }else{
    face.style.background='hsl('+item.id*137+' 53% 43%)'
    const letter=el('strong','',Array.from(item.name)[0].toUpperCase())
    letter.style.color=colour && !dark?'black':'white'
    letter.style.fontSize='2.5em'
    face.append(letter)
  }
  if(colour){
    face.classList.add('custom-bg')
    face.style.background=colour
  }
}
const grid=$('#grid')
let dragging, dropTarget, savingOrder=false
function clearDrop(){
  dropTarget?.classList.remove('drop-before','drop-after','drop-inside')
  dropTarget=null
}
function endDrag(){
  clearDrop()
  dragging?.classList.remove('dragging')
  dragging=null
}
grid.ondragstart=e=>{
  const card=e.target.closest('article[data-slot]')
  if(!card || savingOrder)return e.preventDefault()
  dragging=card
  e.dataTransfer.effectAllowed='move'
  e.dataTransfer.setData('text/plain',card.querySelector('.caption').textContent)
  card.classList.add('dragging')
}
function dropAction(target,x){
  if(!target || target===dragging)return
  if(target.dataset.folder){
    const {left,width}=target.getBoundingClientRect()
    if(x>left+width*.2 && x<left+width*.8) return 'drop-inside'
  }
  const before=Number(target.dataset.slot)<Number(dragging.dataset.slot) || target.tagName==='BUTTON'
  return before?'drop-before':'drop-after'
}
grid.ondragover=e=>{
  if(!dragging)return
  e.preventDefault()
  const target=e.target.closest('[data-slot]')
  const action=dropAction(target,e.clientX)
  e.dataTransfer.dropEffect=action?'move':'none'
  if(target===dropTarget && target?.classList.contains(action))return
  clearDrop()
  if(!action)return
  dropTarget=target
  target.classList.add(action)
}
grid.ondragleave=e=>{
  if(!grid.contains(e.relatedTarget)) clearDrop()
}
grid.ondragend=endDrag
grid.ondrop=async e=>{
  if(!dragging)return
  e.preventDefault()
  const target=e.target.closest('[data-slot]')
  const id=dragging.dataset.id
  const action=dropAction(target,e.clientX)
  const from=dragging.dataset.slot
  endDrag()
  if(!action || target.dataset.slot===from)return
  const change=action==='drop-inside'?{destination:Number(target.dataset.id)}:{position:Number(target.dataset.slot)}
  savingOrder=true
  try{
    await api('items/'+id,'PATCH',{parent:current(),...change})
    await refresh()
  }catch(error){$('#message').textContent=error.message}
  finally{savingOrder=false}
}
function render(){
  endDrag()
  const nav=$('nav'), query=search.value.trim().toLowerCase()
  grid.replaceChildren()
  nav.replaceChildren()
  if(current() && !query){
    for(let i=byId(current());i;i=byId(i.parent)){
      nav.prepend(' / ',Object.assign(el('a','',i.name),{href:'#'+i.id}))
    }
    nav.prepend(Object.assign(el('a','','Home'),{href:'#'}))
  }
  const visible=query?items.filter(i=>(i.name+' '+(i.url||'')).toLowerCase().includes(query)):children(current())
  $('#message').textContent=query&&!visible.length?'No matching bookmarks or folders.':''
  for(const [index,item] of visible.entries()){
    const card=el('article'), a=el('a','tile'), face=el('div','face')
    a.href=item.url||'#'+item.id
    if(item.url && savedAppearance.linkTarget==='new'){
      a.target='_blank'
      a.rel='noopener noreferrer'
    }
    if(!item.url) a.onclick=()=>{search.value='';render()}
    artwork(item,face)
    const caption=el('div','caption')
    if(!item.url) caption.append('📁')
    caption.append(el('span','',item.name))
    a.append(face,caption)
    const edit=el('button','edit','•••')
    edit.setAttribute('aria-label','Edit '+item.name)
    edit.onclick=()=>openForm(item)
    card.append(a,edit)
    if(!query && visible.length>1){
      if(!item.url) card.dataset.folder=true
      card.dataset.id=item.id
      card.dataset.slot=index+1
      card.draggable=true
      a.draggable=false
      for(const img of a.querySelectorAll('img')) img.draggable=false
    }
    grid.append(card)
  }
  if(!query){
    const add=el('button','tile')
    add.dataset.slot=visible.length
    add.append(el('div','face plus','＋'),el('span','caption','Add new'))
    add.onclick=()=>openForm()
    grid.append(add)
  }
}
const colourPicker=$('#tile-colour')
const presets={White:'#ffffff',Navy:'#18395d',Blue:'#3478dc',Purple:'#7554c7',Teal:'#087b71',Coral:'#f58a70'}
for(const [name,hex] of Object.entries(presets)){
  const button=el('button','swatch')
  button.type='button'
  button.title=name
  button.setAttribute('aria-label',name)
  button.value=hex
  button.style.backgroundColor=hex
  button.onclick=()=>setColour(hex)
  $('#custom-colour').before(button)
}
function previewTile(){
  const preview=$('#tile-preview')
  preview.replaceChildren()
  preview.hidden=!image && !backgroundColor
  if(preview.hidden)return
  if(folder && image && !backgroundColor){
    const img=el('img')
    img.src=image
    preview.append(img)
  }else{
    const face=el('div','face')
    const link=address()
    artwork({id:editing?.id || 0,name:title.value.trim() || '?',url:link && URL.canParse(link)?link:null,
      image,imageSource,backgroundColor},face)
    preview.append(face)
  }
  const img=preview.querySelector('img')
  if(img) img.id='preview'
}
function setColour(colour){
  backgroundColor=colour?.toLowerCase() || null
  if(backgroundColor) colourPicker.value=backgroundColor
  $('#colour-value').textContent=backgroundColor?.toUpperCase() || ''
  for(const button of $('#swatches').querySelectorAll('button')){
    button.setAttribute('aria-pressed',String((button.value || null)===backgroundColor))
  }
  const custom=backgroundColor && !Object.values(presets).includes(backgroundColor)
  $('#custom-colour').classList.toggle('selected',!!custom)
  $('#custom-colour').style.background=custom?backgroundColor:''
  previewTile()
}
$('#auto-colour').onclick=()=>setColour(null)
colourPicker.oninput=()=>setColour(colourPicker.value)
const searchProvider=$('#search-provider'), verification=$('#verify-logos')
const preferenceKey='tzlab.logoPreferences'
let preferences={},availableSearch=[],canVerify=false
try{preferences=JSON.parse(localStorage.getItem(preferenceKey)) || {}}catch{}
function logoOptions(){
  return {searchProvider:availableSearch.includes(preferences.searchProvider)?preferences.searchProvider:'',
    verify:canVerify && preferences.verify===true}
}
function resetLogoSettings(){
  const options=logoOptions()
  searchProvider.value=options.searchProvider
  verification.disabled=!canVerify
  verification.checked=options.verify
  $('#logo-error').textContent=''
}
$('#logo-settings').onsubmit=e=>{
  e.preventDefault()
  const value={searchProvider:searchProvider.value,verify:verification.checked}
  try{localStorage.setItem(preferenceKey,JSON.stringify(value))}
  catch{return $('#logo-error').textContent='Enable browser storage to save these preferences.'}
  preferences=value
  settings.close()
}
$('#cancel-logos').onclick=()=>settings.close()
const cutout=$('#cutout')
let originalLogo
function updateLogoTools(){
  originalLogo=null
  cutout.textContent='Remove background'
  cutout.hidden=!image?.startsWith('data:image/')
  const provider=logoOptions().searchProvider
  $('#more-logos').hidden=folder || !provider || (image && !imageSource && image.startsWith('data:'))
  $('#search-disclosure').textContent=provider?'Sends this name to '+sourceNames[provider]+'. Do not enter private details.':''
}

// Remove a uniform matte only where it touches an edge. Preserve enclosed lettering.
function clearMatte({data,width,height}){
  const last=width*height-1
  const corners=[0,width-1,last-width+1,last].map(i=>data.slice(i*4,i*4+4))
  const near=(p,q)=>Math.abs(p[0]-q[0])<=32 && Math.abs(p[1]-q[1])<=32 && Math.abs(p[2]-q[2])<=32
  const colour=corners.find(p=>p[3]>240 && corners.filter(q=>q[3]>240 && near(p,q)).length>=3)
  if(!colour)return false
  const queue=[]
  function add(i){
    const n=i*4
    if(data[n+3] && near(data.subarray(n,n+3),colour)){
      data[n+3]=0
      queue.push(i)
    }
  }
  for(let x=0;x<width;x++){add(x);add(last-x)}
  for(let y=0;y<height;y++){add(y*width);add((y+1)*width-1)}
  for(let n=0;n<queue.length;n++){
    const i=queue[n]
    if(i%width)add(i-1)
    if((i+1)%width)add(i+1)
    if(i>=width)add(i-width)
    if(i+width<=last)add(i+width)
  }
  return queue.length>0 && data.some((v,i)=>i%4===3 && v>128)
}
cutout.onclick=async()=>{
  invalidate()
  if(originalLogo){
    image=originalLogo.image
    imageSource=originalLogo.imageSource
    updateLogoTools()
    previewTile()
    return
  }
  const token=version
  const img=new Image()
  img.src=image
  try{
    await img.decode()
    if(token!==version)return
    const canvas=el('canvas')
    const scale=Math.min(1,256/Math.max(img.naturalWidth,img.naturalHeight))
    canvas.width=Math.max(1,Math.round(img.naturalWidth*scale))
    canvas.height=Math.max(1,Math.round(img.naturalHeight*scale))
    const ctx=canvas.getContext('2d')
    ctx.drawImage(img,0,0,canvas.width,canvas.height)
    const pixels=ctx.getImageData(0,0,canvas.width,canvas.height)
    if(!clearMatte(pixels))return $('#hint').textContent='No solid background detected. Original kept.'
    ctx.putImageData(pixels,0,0)
    originalLogo={image,imageSource}
    image=canvas.toDataURL('image/webp',.96)
    if(imageSource==='chrome-favicon' || (imageSource && !image.startsWith('data:image/webp'))) imageSource=null
    cutout.textContent='Undo removal'
    previewTile()
    $('#hint').textContent='Check the edges before saving. Undo restores the original.'
  }catch{if(token===version) $('#hint').textContent='Unable to process this image.'}
}
const gallery=$('#logo-gallery')
function showImage(value,source=null,choices=[]){
  image=value
  imageSource=source
  updateLogoTools()
  $('#clear').hidden=!image
  previewTile()
  gallery.replaceChildren()
  gallery.hidden=choices.length<2
  if(gallery.hidden)return
  for(const [index,choice] of choices.entries()){
    const button=el('button')
    button.type='button'
    button.title=(index===0?'Best match · ':'')+sourceNames[choice.imageSource]
    button.setAttribute('aria-label',button.title+' ('+(index+1)+' of '+choices.length+')')
    button.setAttribute('aria-pressed',String(choice.image===value))
    const img=el('img')
    img.alt=''
    img.src=choice.image
    button.append(img)
    button.onclick=()=>{
      invalidate()
      image=choice.image
      imageSource=choice.imageSource
      updateLogoTools()
      for(const option of gallery.children) option.setAttribute('aria-pressed',String(option===button))
      previewTile()
      $('#hint').textContent=button.title
    }
    gallery.append(button)
  }
}
function setType(value){
  if(Boolean(folder)!==Boolean(value)){
    if(imageSource==='library') showImage(image,imageSource)
    else if(imageSource || image?.startsWith('/icons/')) showImage(null)
  }
  folder=Boolean(value)
  updateLogoTools()
  $('#suggest').textContent=folder?'✦ Suggest folder icon':'✦ Find logo and suggest name'
  title.placeholder=folder?'Folder name':'Bookmark name'
  $('#folder').classList.toggle('active',folder)
  $('#link').classList.toggle('active',!folder)
  $('#address').hidden=folder
  previewTile()
  $('#editor h2').textContent=(editing?'Edit ':'Add ')+(folder?'folder':'link')
}
function folderPath(item){
  const names=[item.name]
  while(item.parent){
    item=byId(item.parent)
    names.unshift(item.name)
  }
  return names.join(' / ')
}
function invalidate(){
  version++
  $('#search-again').disabled=$('#save').disabled=$('#suggest').disabled=false
  $('#hint').textContent=folder?folderHint:matchingHint
  $('#error').textContent=''
}
function updatePosition(){
  const parent=Number($('#parent').value)||null
  const siblings=children(parent)
  const sameFolder=parent===editing.parent
  const count=siblings.length+(sameFolder?0:1)
  const initial=sameFolder?siblings.indexOf(editing)+1:count
  $('#placement').hidden=count<2
  $('#position').replaceChildren(...Array.from({length:count},(_,i)=>new Option((i+1)+' of '+count,i+1)))
  $('#position').value=initial
}
$('#parent').onchange=()=>{if(editing)updatePosition()}
function insideFolder(candidate,folder){
  if(!folder || folder.url)return false
  for(let i=candidate;i;i=byId(i.parent)){
    if(i.id===folder.id)return true
  }
  return false
}
function openForm(item){
  editing=item
  $('#editor form').reset()
  $('#more-logos').open=false
  const folders=items.filter(i=>!i.url && !insideFolder(i,item)).map(i=>new Option(folderPath(i),i.id))
  $('#parent').replaceChildren(new Option('Home',''),...folders)
  $('#parent').value=(item?item.parent:current()) ?? ''
  $('#tabs').hidden=!!item
  $('#remove').hidden=!item
  setType(item && !item.url)
  $('#placement').hidden=true
  if(editing) updatePosition()
  invalidate()
  title.value=item?.name||''
  url.value=item?.url||''
  setColour(item?.backgroundColor)
  showImage(item?.matchedImage||item?.image||null,item?.matchedImage?null:item?.imageSource)
  dialog.showModal()
  const first=folder?title:url
  first.focus()
}
function address(){
  const v=url.value.trim()
  return folder||!v?null:/^https?:\/\//i.test(v)?v:'https://'+v
}
async function suggest(filename='',online=false,refresh=false,searchTerm=''){
  invalidate()
  const token=version
  $('#search-again').disabled=$('#suggest').disabled=$('#save').disabled=true
  $('#hint').textContent='Finding a match…'
  const upload=!imageSource && image?.startsWith('data:')?image:null
  try{
    const options=online && !folder && !upload?logoOptions():{}
    const result=await api('suggest','POST',{...options,searchTerm,kind:folder?'folder':'link',name:title.value,url:address(),image:upload,online,refresh})
    if(token!==version)return
    if(!title.value.trim()) title.value=result.name||filename
    const provider=providerNames[result.provider]
    if(result.image && !upload){
      const choices=[{image:result.image,imageSource:result.imageSource},...(result.alternatives||[])]
      if(result.icon!=='local-tzlab-dash' && result.icon.startsWith('local-') && choices.length<6){
        choices.push({image:'/icons/'+result.icon+'.svg',imageSource:'library'})
      }
      showImage(result.image,result.imageSource,choices)
      const status=result.rateLimited?'Paid lookup limit reached':result.status==='unavailable'?provider+' unavailable':result.cached?'Cached result':'Best match'
      $('#hint').textContent=status+' · '+sourceNames[result.imageSource]+(choices.length>1?' · Select a logo to preview.':'')
    }else if(upload){
      $('#hint').textContent=result.status==='ai'?provider+' suggestion · Kept your upload.':'Kept your upload. Used local matching.'
    }else if(folder){
      showImage('/icons/'+result.icon+'.svg')
      $('#hint').textContent=result.rateLimited?'Paid lookup limit reached. Used a local folder icon.':result.status==='unavailable'?provider+' unavailable. Used a local folder icon.':'Folder icon suggested.'
    }else if(editing && !image && result.icon==='local-tzlab-dash'){
      $('#hint').textContent='No matching logo found. Keeping the current tile.'
    }else if(imageSource){
      $('#hint').textContent='No new logo found. Kept the existing image.'
    }else{
      showImage('/icons/'+result.icon+'.svg')
      $('#hint').textContent=result.icon==='local-tzlab-dash'?'No matching logo found. Showing the TZLab Dash logo.':{
        direct:'No online logo found. Showing a local match.',
        ai:provider+' found no usable online logo. Showing a local icon.',
        offline:'Local match',
        unavailable:result.rateLimited?'Paid lookup limit reached. Used local matching.':provider+' unavailable. Used local matching.'
      }[result.status]
    }
    const searchMessages={missing_key:'Search key unavailable.',private:'Search needs a public website.',
      search_failed:'Image search failed.',rate_limited:'Image search quota reached.',timeout:'Image search timed out.',
      no_new_images:'No additional logos found.',found:'Image search added choices.'}
    const verificationMessages={matched:'AI selected the first logo.',uncertain:'AI could not confirm a match.',failed:'AI check failed. Original ranking kept.'}
    for(const note of [searchMessages[result.searchStatus],verificationMessages[result.verification]]){
      if(note) $('#hint').textContent+=' '+note
    }
    if(result.lookupReason){
      const detail={timeout:'Lookup timed out.',non_public_address:'Website lookup skipped for a private address.',
        too_small:'Icons were too small.',invalid_image:'The returned image was unusable.',
        http_error:'No image was available from the requested sources.',fetch_or_decode_failed:'Could not download or read the logo.',
        too_large:'The file exceeded the size limit.',unsafe_svg:'Unsupported SVG features.'}
      $('#hint').textContent+=' '+detail[result.lookupReason]
    }
  }catch(e){
    if(token===version) $('#hint').textContent=e.message
  }finally{
    if(token===version) $('#search-again').disabled=$('#suggest').disabled=$('#save').disabled=false
  }
}
$('#upload').onclick=()=>$('#file').click()
$('#file').onchange=async e=>{
  const file=e.target.files[0]
  if(!file)return
  invalidate()
  const token=version
  $('#search-again').disabled=$('#save').disabled=$('#suggest').disabled=true
  try{
    const bitmap=await createImageBitmap(file)
    if(token!==version)return
    const canvas=el('canvas')
    const scale=Math.min(1,480/Math.max(bitmap.width,bitmap.height))
    canvas.width=Math.max(1,bitmap.width*scale)
    canvas.height=Math.max(1,bitmap.height*scale)
    canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height)
    bitmap.close()
    showImage(canvas.toDataURL('image/webp',.88))
    if(!title.value.trim()){
      await suggest(file.name.replace(/\.[^.]+$/,'').replace(/[-_]+/g,' ').slice(0,100))
    }
  }catch{ $('#error').textContent='Choose a valid raster image.' }
  finally{if(token===version) $('#search-again').disabled=$('#save').disabled=$('#suggest').disabled=false}
}
$('#clear').onclick=()=>{invalidate();showImage(null);$('#file').value=''}
$('#link').onclick=()=>{setType(false);invalidate()}
$('#folder').onclick=()=>{setType(true);invalidate()}
$('#search-again').onclick=()=>{
  const term=$('#search-brand').value.trim()
  if(!term || !address())return $('#error').textContent='Enter a website and a public brand name.'
  suggest('',true,true,term)
}
$('#search-brand').onkeydown=e=>{
  if(e.key==='Enter'){e.preventDefault();$('#search-again').click()}
}
$('#suggest').onclick=()=>suggest('',true,Boolean(imageSource && imageSource!=='library'))
dialog.onclose=invalidate
$('#close').onclick=()=>dialog.close()
$('#add').onclick=()=>openForm()
title.oninput=()=>{invalidate();previewTile()}
url.oninput=()=>{
  invalidate()
  if(!editing && imageSource && imageSource!=='library') showImage(null)
  else if(!originalLogo)showImage(image,imageSource)
  else previewTile()
}
$('#editor form').onsubmit=async e=>{
  e.preventDefault()
  if(!folder&&!address())return $('#error').textContent='Enter a website.'
  if(!folder && !editing && !image){
    const pending=suggest()
    const token=version
    await pending
    if(token!==version || !dialog.open || !image)return
  }
  $('#save').disabled=true
  try{
    const originalParent=editing?editing.parent:current()
    const parent=Number($('#parent').value)||null
    const position=editing?Number($('#position').value):undefined
    const reposition=editing && (parent!==originalParent || position!==children(parent).indexOf(editing)+1)
    // A display-only match shouldn't replace the stored artwork during a move.
    const keepImage=editing?.matchedImage && image===editing.matchedImage && !imageSource &&
      (editing.imageSource==='chrome-favicon' || (title.value===editing.name && address()===editing.url))
    await api(editing?'items/'+editing.id:'items',editing?'PUT':'POST',{
      name:title.value,url:address(),parent,image:keepImage?editing.image:image,imageSource:keepImage?editing.imageSource:imageSource,
      position:reposition?position:undefined,backgroundColor
    })
    dialog.close()
    search.value=''
    if(parent!==originalParent) location.hash=parent || ''
    await refresh()
  }catch(e){$('#error').textContent=e.message}
  finally{$('#save').disabled=false}
}
const removal=$('#folder-removal')
const cancelRemoval=$('#cancel-removal')
cancelRemoval.onclick=()=>removal.close()
removal.oncancel=e=>{if(cancelRemoval.disabled)e.preventDefault()}

async function reviewFolder(id){
  const path='folders/'+id+'/removal'
  const {name,parentName,links,folders,token}=await api(path)
  if(!dialog.open || editing?.id!==id)return
  const contents=links+(links===1?' bookmark':' bookmarks')+' and '+folders+(folders===1?' subfolder':' subfolders')
  const empty=!links && !folders
  $('#removal-title').textContent='Delete “'+name+'”?'
  $('#removal-summary').textContent=empty?'This folder is empty.':'This folder contains '+contents+', including nested items.'
  $('#keep-option').hidden=empty
  const destination=parentName===null?'Home':'“'+parentName+'”'
  $('#keep-description').textContent='Keep everything inside by moving it to '+destination+'. Subfolders stay intact.'
  $('#removal-warning').textContent=empty?'Deleting this folder cannot be undone.':
    'Permanently deleting this folder also deletes '+contents+'. This cannot be undone.'
  async function submit(action){
    const buttons=removal.querySelectorAll('button')
    for(const button of buttons) button.disabled=true
    try{
      await api(path,'POST',{action,token})
      removal.close()
      dialog.close()
      await refresh()
    }catch(e){
      removal.close()
      $('#error').textContent=e.message
    }finally{for(const button of buttons) button.disabled=false}
  }
  $('#keep-contents').onclick=()=>submit('keep')
  $('#delete-contents').onclick=()=>submit('delete')
  removal.showModal()
}
$('#remove').onclick=async()=>{
  if(folder){
    $('#remove').disabled=true
    try{await reviewFolder(editing.id)}
    catch(e){$('#error').textContent=e.message}
    finally{$('#remove').disabled=false}
    return
  }
  if(!confirm('Delete “'+editing.name+'”?'))return
  try{
    await api('items/'+editing.id,'DELETE')
    dialog.close()
    await refresh()
  }catch(e){$('#error').textContent=e.message}
}
search.oninput=render
window.onhashchange=render
api('suggest').then(({provider,directLookup,searchProviders=[]})=>{
  canVerify=provider!=='local'
  availableSearch=canVerify || directLookup?searchProviders:[]
  for(const option of searchProvider.options){
    if(option.value) option.disabled=!availableSearch.includes(option.value)
  }
  const missing=[]
  if(!availableSearch.includes('brave')) missing.push('BRAVE_SEARCH_API_KEY')
  if(!availableSearch.includes('serpapi')) missing.push('SERPAPI_API_KEY')
  $('#search-config').textContent=!canVerify && !directLookup?'Online matching is disabled on this server.':
    missing.length?'To enable unavailable providers, configure '+missing.join(' or ')+' on the server.':'Both providers are configured.'
  $('#verify-hint').textContent=canVerify?'Send up to six logo thumbnails to '+providerNames[provider]+' in an extra request to select the best match.':'Configure Gemini or OpenAI on the server to enable visual checks.'
  resetLogoSettings()
  if(!originalLogo) updateLogoTools()
  const hint=$('#hint')
  const previous=folder?folderHint:matchingHint
  folderHint=provider==='local'?localHint:providerNames[provider]+' can suggest a category from the folder name or upload when needed.'
  matchingHint=directLookup?'Find logo checks the public website, Google, DuckDuckGo and jsDelivr using the registered domain.':provider==='local'?localHint:
    providerNames[provider]+' receives the registered domain, name and any upload. Logos come from the public site, Google, DuckDuckGo and jsDelivr.'
  if(hint.textContent===previous) hint.textContent=folder?folderHint:matchingHint
}).catch(()=>{}) // Keep the generic disclosure if the provider lookup fails.

// Open a draft on the dashboard's own origin. The fragment stays out of HTTP requests.
const draftBase=location.origin+'/#add?'
const target=JSON.stringify(draftBase)
const browserChoice=$('#browser-choice')
const toolbarHelp={
  chromium:'Drag the shortcut below to the bookmarks or favourites bar. Show the bar with ⌘ + Shift + B on Mac or Ctrl + Shift + B on Windows and Linux.',
  safari:'In Safari, choose View → Show Favourites Bar, then drag the shortcut below to the bar.',
  firefox:'In Firefox, right-click the toolbar and choose Bookmarks Toolbar → Always Show. Drag the shortcut below to that toolbar.'
}
function detectedBrowser(){
  const ua=navigator.userAgent
  // iPadOS can use a desktop Mac user agent.
  if(/iPhone|iPad|iPod/.test(ua) || (navigator.platform==='MacIntel' && navigator.maxTouchPoints>1)) return 'ios'
  if(ua.includes('Firefox/')) return 'firefox'
  if(ua.includes('Safari/') && !/Chrome|Chromium|Edg\//.test(ua)) return 'safari'
  return 'chromium'
}
function showBrowserSetup(){
  const mobile=browserChoice.value==='ios'
  $('#desktop-setup').hidden=mobile
  $('#ios-setup').hidden=!mobile
  $('#toolbar-help').textContent=toolbarHelp[browserChoice.value] || ''
}
browserChoice.value=detectedBrowser()
browserChoice.onchange=showBrowserSetup
showBrowserSetup()
$('#shortcut-template').textContent=draftBase+'url=[EncodedURL]&title=[EncodedTitle]'
$('#local-warning').hidden=!/^(localhost|127\..*|\[::1\])$/.test(location.hostname)
$('#bookmarklet').href=`javascript:void(window.open(${target}+new URLSearchParams({url:location.href,title:document.title}),"_blank","noopener,noreferrer"))`
$('#bookmarklet').onclick=e=>e.preventDefault()
const draft=location.hash.startsWith('#add?')?new URLSearchParams(location.hash.slice(5)):null
if(draft) history.replaceState(null,'',location.pathname)
refresh().then(()=>{
  if(!draft || !items)return
  const link=draft.get('url') || ''
  if(link.length>url.maxLength || !/^https?:\/\//i.test(link) || !URL.canParse(link)){
    $('#message').textContent='Choose a web page with a valid HTTP or HTTPS address of up to 4,096 characters.'
    return
  }
  const page=new URL(link)
  if(page.username || page.password){
    $('#message').textContent='Remove credentials from the page address before bookmarking.'
    return
  }
  openForm()
  url.value=link
  title.value=(draft.get('title')?.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,' ').trim() || page.hostname).slice(0,title.maxLength).replace(/[\uD800-\uDBFF]$/,'')
  title.focus()
  title.select()
})

const library=$('#library'), iconSearch=$('#icon-search'), collection=$('#collection')
const iconGrid=$('#icon-grid'), pageSize=30
const collectionNames={dashboard:'Dashboard',simple:'Simple Icons',lucide:'Lucide'}
let catalog, page=0
const searchKey=value=>value.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
function iconChoice(entry){
  const src='/icons/'+entry.slug+'.svg'
  const button=el('button','icon-choice')
  button.title=entry.name+' · '+collectionNames[entry.collection]
  button.setAttribute('aria-pressed',String(image===src))
  const img=el('img')
  img.alt=''
  img.loading='lazy'
  img.src=src
  button.append(img,el('span','',entry.name))
  button.onclick=()=>{
    invalidate()
    $('#file').value=''
    showImage(src,'library')
    $('#hint').textContent=button.title
    library.close()
  }
  return button
}

function renderIcons(){
  if(!catalog)return
  const query=iconSearch.value.trim().replace(/\.svg$/i,'')
  const terms=query.split(/\s+/).map(searchKey).filter(Boolean)
  const matches=catalog.filter(entry=>
    (!collection.value || entry.collection===collection.value) &&
    terms.every(term=>entry.words.some(word=>word.includes(term))))
  if(terms.length){
    const key=terms.join('')
    const rank=entry=>entry.words.includes(key)?0:entry.words.some(word=>word.startsWith(key))?1:2
    matches.sort((a,b)=>rank(a)-rank(b))
  }
  const pages=Math.ceil(matches.length/pageSize)
  const start=page*pageSize
  const visible=matches.slice(start,start+pageSize)
  iconGrid.replaceChildren(...visible.map(iconChoice))
  if(!visible.length) iconGrid.append(el('p','','No matching icons. Try another search or collection.'))
  iconGrid.scrollTop=0
  $('#icon-count').textContent=matches.length.toLocaleString()+(matches.length===1?' icon':' icons')
  $('#page').value=pages?page+1:''
  $('#page').max=pages
  $('#page').disabled=pages<2
  $('#pages').textContent='/ '+pages
  $('#previous').disabled=page===0
  $('#next').disabled=page+1>=pages
}
function filterIcons(){
  page=0
  renderIcons()
}
iconSearch.oninput=collection.onchange=filterIcons
$('#page').onchange=e=>{
  if(e.target.value && e.target.validity.valid) page=e.target.valueAsNumber-1
  renderIcons()
}
$('#previous').onclick=()=>{page--;renderIcons()}
$('#next').onclick=()=>{page++;renderIcons()}
$('#dismiss').onclick=()=>library.close()
$('#browse').onclick=async()=>{
  invalidate()
  iconSearch.value=collection.value=''
  library.showModal()
  if(!catalog){
    iconGrid.replaceChildren(el('p','','Loading icons…'))
    $('#previous').disabled=$('#next').disabled=true
    try{
      catalog=(await api('icons')).map(entry=>{
        const slug=entry.slug.replace(/^(local-light-|local-|topic-)/,'')
        const words=[entry.name,slug,...(entry.keywords||[])]
        return {...entry,words:words.map(searchKey)}
      })
    }catch{
      iconGrid.replaceChildren(el('p','','Could not load icons. Close and reopen to retry.'))
      return
    }
  }
  filterIcons()
}

const settings=$('#settings-panel'), backupFile=$('#backup-file'), review=$('#backup-review')
const appearance=$('#appearance'), dashboardTitle=$('#dashboard-title')
let savedAppearance={linkTarget:document.documentElement.dataset.linkTarget,title:$('#brand-title').textContent,theme:document.documentElement.dataset.theme,
  tilesPerRow:Number(document.documentElement.style.getPropertyValue('--columns'))}
function applyAppearance({title,theme,tilesPerRow}){
  document.documentElement.style.setProperty('--columns',tilesPerRow)
  document.documentElement.dataset.theme=theme
  document.title=title
  $('#brand-title').textContent=title
  $('.brand').title=title
  $('#shortcut-name').textContent=$('#bookmarklet').textContent='Save to '+(title==='TZLab Dash'?'TZLab':title)
}
function resetAppearance(){
  dashboardTitle.value=savedAppearance.title
  appearance.elements.theme.value=savedAppearance.theme
  appearance.elements.tilesPerRow.value=savedAppearance.tilesPerRow
  appearance.elements.newTab.checked=savedAppearance.linkTarget==='new'
  $('#appearance-error').textContent=''
  applyAppearance(savedAppearance)
}
function previewAppearance(){
  const count=appearance.elements.tilesPerRow
  applyAppearance({title:dashboardTitle.value.trim() || savedAppearance.title,theme:appearance.elements.theme.value,
    tilesPerRow:count.validity.valid?count.valueAsNumber:savedAppearance.tilesPerRow})
}
const sectionButtons=settings.querySelectorAll('.settings-switch button')
function showSettingsSection(id){
  for(const button of sectionButtons){
    const section=document.getElementById(button.getAttribute('aria-controls'))
    section.hidden=section.id!==id
    button.setAttribute('aria-pressed',String(!section.hidden))
  }
  if(appearance.hidden) applyAppearance(savedAppearance)
  else previewAppearance()
}
applyAppearance(savedAppearance)
for(const button of sectionButtons){
  button.onclick=()=>showSettingsSection(button.getAttribute('aria-controls'))
}
$('#cancel-appearance').onclick=$('#settings-close').onclick=()=>{
  applyAppearance(savedAppearance)
  settings.close()
}
appearance.oninput=()=>{
  $('#appearance-error').textContent=''
  previewAppearance()
}
appearance.onsubmit=async e=>{
  e.preventDefault()
  busySettings(true)
  try{
    savedAppearance=await api('settings','PUT',{title:dashboardTitle.value,theme:appearance.elements.theme.value,
      tilesPerRow:appearance.elements.tilesPerRow.valueAsNumber,
      linkTarget:appearance.elements.newTab.checked?'new':'same'})
    render()
    applyAppearance(savedAppearance)
    settings.close()
  }catch(e){$('#appearance-error').textContent=e.message}
  finally{busySettings(false)}
}

let backupToken
function counts({links,folders}){
  return links+(links===1?' link':' links')+' · '+folders+(folders===1?' folder':' folders')
}
function backupStatus(message,error=false){
  $('#backup-status').textContent=message
  $('#backup-status').classList.toggle('error',error)
}
function resetReview(){
  backupToken=null
  backupFile.value=''
  review.hidden=true
  backupStatus('')
}
function busySettings(busy){
  for(const control of settings.querySelectorAll('button,input,select')) control.disabled=busy
  verification.disabled=busy || !canVerify
  if(!busy && !importPreview.hidden) previewImport()
}
$('#settings').onclick=()=>{
  resetAppearance()
  resetLogoSettings()
  showSettingsSection('appearance')
  resetReview()
  const links=items?.filter(item=>item.url).length
  $('#database-count').textContent=items?counts({links,folders:items.length-links}):'Counts unavailable'
  settings.showModal()
}
settings.oncancel=e=>{
  if($('#restore').disabled) e.preventDefault()
  else applyAppearance(savedAppearance)
}
$('#cancel-restore').onclick=()=>{
  resetReview()
  $('#choose-backup').focus()
}
$('#export-backup').onclick=async()=>{
  busySettings(true)
  backupStatus('Preparing backup…')
  try{
    const response=await fetch('/api/database/export')
    if(!response.ok) throw Error('Could not export the database. Try again.')
    const link=el('a')
    link.href=URL.createObjectURL(await response.blob())
    link.download=response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'dashboard.sqlite'
    link.click()
    setTimeout(()=>URL.revokeObjectURL(link.href),60000)
    backupStatus('Backup download started.')
  }catch(e){backupStatus(e.message,true)}
  finally{busySettings(false)}
}
async function sendBackup(action){
  const file=backupFile.files[0]
  if(file.size>128*1024*1024) throw Error('Choose a backup of 128 MiB or less.')
  const headers={'Content-Type':'application/octet-stream'}
  if(action==='import') headers['X-Backup-Token']=backupToken
  const response=await fetch('/api/database/'+action,{method:'POST',headers,body:file})
  if(response.status===413) throw Error('This backup exceeds the server’s upload limit.')
  const data=await response.json()
  if(!response.ok) throw Error(data.error)
  return data
}
$('#choose-backup').onclick=()=>{
  resetReview()
  backupFile.click()
}
backupFile.onchange=async()=>{
  const file=backupFile.files[0]
  if(!file)return
  busySettings(true)
  backupStatus('Checking backup…')
  try{
    const preview=await sendBackup('preview')
    backupToken=preview.token
    $('#database-count').textContent=counts(preview.current)
    $('#backup-name').textContent=file.name
    $('#backup-count').textContent=counts(preview)
    $('#backup-warning').textContent=preview.appearance
      ?'This will replace all links, folders, images and appearance settings for everyone.'
      :'This will replace all links, folders and images. Your current appearance settings will stay the same.'
    backupStatus('')
    review.hidden=false
    review.scrollIntoView({block:'nearest'})
  }catch(e){backupStatus(e.message,true)}
  finally{busySettings(false)}
}
$('#restore').onclick=async()=>{
  if(!backupToken)return
  busySettings(true)
  backupStatus('Restoring dashboard…')
  try{
    const restored=await sendBackup('import')
    resetImport()
    savedAppearance=restored.appearance
    resetAppearance()
    resetReview()
    search.value=''
    history.replaceState(null,'',location.pathname)
    const updated=await refresh()
    $('#database-count').textContent=counts(restored)
    backupStatus(updated?'Dashboard restored.':'Database restored. Reload this page to see the changes.',!updated)
  }catch(e){
    resetReview()
    backupStatus(e.message,true)
  }finally{busySettings(false)}
}

const importFile=$('#import-file'), importPreview=$('#import-preview'), importTree=$('#import-tree')
const importParent=$('#import-parent'), importFolder=$('#import-folder'), importSkip=$('#import-skip')
const importSave=$('#import-save'), importStatus=$('#import-status')
let importRows=[],ignoredLinks=0
function resetImport(){
  importRows=[]
  importFile.value=importFolder.value=importStatus.textContent=''
  importSkip.checked=true
  importPreview.hidden=true
  importTree.replaceChildren()
}
settings.onclose=resetImport

function selectRows(rows,checked){
  for(const row of rows){
    row.box.checked=checked
    if(row.children) selectRows(row.children,checked)
  }
  previewImport()
}
function drawRows(entries,container){
  return entries.map(entry=>{
    const box=el('input'), label=el('label'), row={box,entry}
    box.type='checkbox'
    box.checked=true
    label.append(box,el('span','',entry.name))
    if(entry.children){
      const details=el('details'), summary=el('summary'), group=el('div')
      details.open=container===importTree
      summary.append(label)
      details.append(summary,group)
      container.append(details)
      row.children=drawRows(entry.children,group)
      box.onchange=()=>selectRows(row.children,box.checked)
    }else{
      label.title=entry.url
      label.lastChild.append(el('small','',entry.url))
      container.append(label)
      box.onchange=previewImport
    }
    return row
  })
}
function selectedRows(rows){
  const entries=[]
  for(const {box,entry,children} of rows){
    if(children){
      const selected=selectedRows(children)
      box.checked=children.every(row=>row.box.checked)
      box.indeterminate=selected.length>0 && !box.checked
      if(selected.length) entries.push({name:entry.name,children:selected})
    }else if(box.checked) entries.push(entry)
  }
  return entries
}
function importRequest(){
  let entries=selectedRows(importRows)
  const name=importFolder.value.trim()
  if(name && entries.length) entries=[{name,children:entries}]
  return {entries,parent:Number(importParent.value)||null,skipDuplicates:importSkip.checked}
}
function importSummary(result){
  const parts=[counts(result)]
  if(result.duplicates) parts.push(result.duplicates+(result.duplicates===1?' duplicate skipped':' duplicates skipped'))
  if(ignoredLinks) parts.push(ignoredLinks+(ignoredLinks===1?' unsupported link ignored':' unsupported links ignored'))
  return parts.join(' · ')
}
function previewImport(){
  const {entries,skipDuplicates}=importRequest()
  const plan=planImport(entries,items,skipDuplicates)
  $('#import-count').textContent=importSummary(plan.counts)
  importSave.disabled=!plan.counts.links
}
function importBusy(busy,message=''){
  $('#import-progress').hidden=!busy
  if(busy) importStatus.textContent=message
  busySettings(busy)
}
$('#import-select').onclick=()=>selectRows(importRows,true)
$('#import-clear').onclick=()=>selectRows(importRows,false)
importSkip.onchange=importFolder.oninput=previewImport
importFile.onchange=async()=>{
  const file=importFile.files[0]
  if(!file) return resetImport()
  importRows=[]
  importPreview.hidden=true
  importTree.replaceChildren()
  importBusy(true,'Reading bookmarks…')
  try{
    if(file.size>32*1024*1024) throw Error('Choose an HTML file up to 32 MiB.')
    const parsed=parseBookmarks(await file.text())
    ignoredLinks=parsed.ignored
    importRows=drawRows(parsed.entries,importTree)
    const folders=items.filter(i=>!i.url).map(i=>new Option(folderPath(i),i.id))
    importParent.replaceChildren(new Option('Home',''),...folders)
    importParent.value=current()??''
    importPreview.hidden=false
    importStatus.textContent=''
  }catch(e){
    importFile.value=''
    importStatus.textContent=e.message
  }finally{importBusy(false)}
}
importSave.onclick=async()=>{
  const request=importRequest()
  importBusy(true,'Saving bookmarks…')
  try{
    const result=await api('bookmarks/import','POST',request)
    resetImport()
    resetReview()
    importStatus.textContent='Imported '+importSummary(result)+'.'
    if(await refresh()){
      const links=items.filter(item=>item.url).length
      $('#database-count').textContent=counts({links,folders:items.length-links})
    }else importStatus.textContent+=' Reload to see your bookmarks.'
  }catch(e){importStatus.textContent=e.message}
  finally{importBusy(false)}
}
