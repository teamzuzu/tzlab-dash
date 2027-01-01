// Use the same duplicate and empty-folder rules for the preview and the write.
export function planImport(entries,existing,skipDuplicates){
  const seen=new Set(existing.filter(item=>item.url).map(item=>new URL(item.url).href))
  const counts={links:0,folders:0,duplicates:0}
  function visit(nodes){
    const result=[]
    for(const entry of nodes){
      if(entry.children){
        const children=visit(entry.children)
        if(!children.length) continue
        result.push({name:entry.name,children})
        counts.folders++
      }else{
        const key=new URL(entry.url).href
        if(skipDuplicates && seen.has(key)){
          counts.duplicates++
          continue
        }
        seen.add(key)
        result.push(entry)
        counts.links++
      }
    }
    return result
  }
  return {entries:visit(entries),counts}
}

export function parseBookmarks(html){
  // Template contents stay inert. Never attach imported markup to the page.
  const template=document.createElement('template')
  template.innerHTML=html
  const root=template.content.querySelector('dl')
  if(!root) throw Error('Choose an HTML bookmark export from Chrome.')
  const entries=[]
  const lists=new Map([[root,{entries,depth:0}]])
  let ignored=0,total=0
  const title=(node,fallback)=>(node.textContent.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,' ').trim() || fallback).slice(0,100).replace(/[\uD800-\uDBFF]$/,'').trim()
  // Chrome leaves DT and P tags open. Associate headings and nested lists
  // by their enclosing DL regardless of how the HTML parser closes those tags.
  for(const node of root.querySelectorAll('h3,dl,a')){
    const list=lists.get(node.parentElement.closest('dl'))
    if(!list) continue
    if(node.localName==='h3'){
      list.heading=title(node,'Untitled folder')
      continue
    }
    if(++total>5000) throw Error('Choose an export with at most 5,000 bookmarks and folders.')
    if(node.localName==='dl'){
      if(list.depth>=32) throw Error('Folders can be nested up to 32 levels deep.')
      const children=[]
      list.entries.push({name:list.heading || 'Untitled folder',children})
      list.heading=null
      lists.set(node,{entries:children,depth:list.depth+1})
    }else{
      const url=node.getAttribute('href')?.trim()
      if(!url || url.length>4096 || !/^https?:\/\//i.test(url) || !URL.canParse(url) ||
        new URL(url).username || new URL(url).password){
        // Credentialled addresses are ignored rather than stored in SQLite
        // and backups. The preview reports them as unsupported links.
        ignored++
        continue
      }
      const entry={name:title(node,new URL(url).hostname),url}
      const icon=node.getAttribute('icon')
      if(icon?.startsWith('data:image/png;base64,') && icon.length<=131072) entry.favicon=icon
      list.entries.push(entry)
    }
  }
  const parsed=planImport(entries,[],false)
  if(!parsed.counts.links) throw Error('No valid HTTP or HTTPS bookmarks found in this file.')
  return {entries:parsed.entries,ignored}
}
