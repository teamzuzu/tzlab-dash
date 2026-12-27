const $=selector=>document.querySelector(selector)
const element=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text})
const pretty=value=>JSON.stringify(value,null,2)
const groups=new Map()
$('#origin').textContent=location.origin

function field(container,name,description,control){
  const label=element('label',name)
  label.append(element('small',description),control)
  container.append(label)
  return control
}

function requestInputs(op,container){
  const params=[]
  for(const param of op.parameters || []){
    const input=document.createElement('input')
    input.required=param.required
    input.defaultValue=param.example || ''
    input.autocomplete='off'
    if(param.schema.type==='integer'){
      input.type='number'
      input.min=param.schema.minimum
    }else if(param.name==='slug') input.pattern='[a-z0-9_\\-]+'
    field(container,param.name+' · '+param.in,param.description,input)
    params.push({param,input})
  }
  let editor,file
  const content=op.requestBody?.content
  if(content?.['application/json']){
    const {example,schema}=content['application/json']
    const fields=element('dl','')
    for(const [name,property] of Object.entries(schema.properties)){
      fields.append(element('dt',name+(schema.required?.includes(name)?' *':'')),element('dd',property.description))
    }
    container.append(fields)
    editor=field(container,'Request body','application/json · * required',document.createElement('textarea'))
    editor.defaultValue=pretty(example)
    editor.rows=editor.defaultValue.split('\n').length
    editor.spellcheck=false
    editor.required=true
  }else if(content){
    file=field(container,'SQLite backup','application/octet-stream · up to 128 MiB',document.createElement('input'))
    file.type='file'
    file.accept='.sqlite,.db,.sqlite3'
    file.required=true
  }
  return path=>{
    const headers={}
    for(const {param,input} of params){
      if(param.in==='header') headers[param.name]=input.value.trim()
      else{
        const value=input.type==='number'?input.valueAsNumber:input.value
        if(input.type==='number' && !Number.isSafeInteger(value)) throw Error('Enter a valid item ID.')
        path=path.replace('{'+param.name+'}',encodeURIComponent(value))
      }
    }
    let body
    if(editor){
      try{ JSON.parse(editor.value) }catch{throw Error('Check the JSON syntax before sending.')}
      headers['Content-Type']='application/json'
      body=editor.value
    }else if(file){
      headers['Content-Type']='application/octet-stream'
      body=file.files[0]
      if(body.size>128*1024*1024)throw Error('Choose a backup of 128 MiB or less.')
    }
    return {path,headers,body}
  }
}

async function showResponse(response,result,start){
  const type=response.headers.get('Content-Type')?.split(';')[0]
  const status=element('h3','HTTP '+response.status+' · '+type+' · '+Math.round(performance.now()-start)+' ms')
  result.replaceChildren(status)
  result.classList.toggle('error',!response.ok)
  if(type==='application/vnd.sqlite3'){
    const link=element('a','Download SQLite backup')
    link.href=URL.createObjectURL(await response.blob())
    link.download=response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'dashboard.sqlite'
    result.append(link)
    link.click()
    return
  }
  let text=await response.text()
  if(type==='application/json') text=pretty(JSON.parse(text))
  if(text.length>50000) text=text.slice(0,50000)+'\n… Display limited to 50,000 characters.'
  result.append(element('pre',text))
}

function operation(method,path,op){
  const row=$('#endpoint').content.firstElementChild.cloneNode(true)
  const find=sel=>row.querySelector(sel)
  row.className=method
  find('strong').textContent=method.toUpperCase()
  find('code').textContent=path
  find('summary span').textContent=op.summary
  find('.description').textContent=op.description
  const build=requestInputs(op,find('.inputs'))
  const result=find('.result'), form=find('form'), send=find('[type=submit]')
  function clear(){
    const link=result.querySelector('a')
    if(link) URL.revokeObjectURL(link.href)
    result.replaceChildren()
    result.classList.remove('error')
  }
  form.onreset=clear
  form.onsubmit=async e=>{
    e.preventDefault()
    try{
      const request=build(path)
      if(op['x-confirm'] && !confirm(method.toUpperCase()+' '+request.path+'\n\n'+op['x-confirm']))return
      clear()
      result.textContent='Sending…'
      send.disabled=true
      const start=performance.now()
      const response=await fetch(request.path,{method:method.toUpperCase(),headers:request.headers,body:request.body})
      await showResponse(response,result,start)
    }catch(error){
      clear()
      result.classList.add('error')
      result.textContent=error.message
    }finally{send.disabled=false}
  }
  for(const [code,response] of Object.entries(op.responses)){
    if(code==='default') continue
    const line=element('p',response.description)
    line.prepend(element('code',code+'  '))
    find('.responses').append(line)
    const example=response.content?.['application/json']?.example
    if(code.startsWith('2') && example) find('.responses').append(element('pre',pretty(example)))
  }
  return row
}

function filter(){
  const terms=$('#filter').value.toLowerCase().trim().split(/\s+/)
  let total=0
  for(const group of groups.values()){
    let count=0
    for(const row of group.querySelectorAll('details')){
      row.hidden=!terms.every(term=>row.dataset.search.includes(term))
      if(!row.hidden) count++
    }
    group.hidden=!count
    group.querySelector('h2 span').textContent=count
    total+=count
  }
  $('#status').textContent=total?'':'No endpoints match your search.'
}

async function load(){
  const response=await fetch('/openapi.json')
  if(!response.ok) throw Error('Unable to load the API description.')
  const spec=await response.json()
  for(const [path,methods] of Object.entries(spec.paths)){
    for(const [method,op] of Object.entries(methods)){
      const tag=op.tags[0]
      if(!groups.has(tag)){
        const group=document.createElement('section')
        const heading=element('h2',tag)
        heading.append(element('span',''))
        group.append(heading)
        $('#endpoints').append(group)
        groups.set(tag,group)
      }
      const row=operation(method,path,op)
      row.dataset.search=[tag,method,path,op.summary,op.description].join(' ').toLowerCase()
      groups.get(tag).append(row)
    }
  }
  $('#filter').oninput=filter
  $('#collapse').onclick=()=>document.querySelectorAll('details[open]').forEach(row=>row.open=false)
  filter()
}
load().catch(error=>$('#status').textContent=error.message)
