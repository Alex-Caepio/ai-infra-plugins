import { gzip,gunzip } from 'node:zlib'
import { createHash } from 'node:crypto'
import { reviewInstructions,reviewers } from './review-model.mjs'
import { promisify } from 'node:util'
import { digest } from './review-analysis.mjs'

const zip=promisify(gzip),unzip=promisify(gunzip)
const VERSION='dependency-review-v1',maxEntry=12*1024*1024,maxCache=96*1024*1024
const indexes=new WeakMap()

export const reviewCacheSchema=`CREATE TABLE IF NOT EXISTS review_analysis_cache(kind TEXT,key TEXT,updated INTEGER,size INTEGER,body BLOB,PRIMARY KEY(kind,key));
  CREATE INDEX IF NOT EXISTS review_cache_age ON review_analysis_cache(updated);`

function graphIndex(graph) {
  if(indexes.has(graph))return indexes.get(graph)
  const incoming=new Map(),outgoing=new Map(),symbols=new Map(),references=new Map()
  function add(map,path,item){if(!map.has(path))map.set(path,[]);map.get(path).push(item)}
  for(const link of graph.links??[]){add(incoming,link.target,link.source);add(outgoing,link.source,link.target);add(references,link.source,link);if(link.target!==link.source)add(references,link.target,link)}
  for(const site of graph.sites??[]){add(references,site.source,site);if(site.target!==site.source)add(references,site.target,site)}
  for(const symbol of graph.symbols??[])add(symbols,symbol.path,symbol)
  const index={incoming,outgoing,symbols,references};indexes.set(graph,index);return index
}

// Source and topology identity of every file in each independently traversed
// dependency chain, including its boundary references. No cross-phase paths.
export function dependencyFingerprint(review,file,rows) {
  if(!review.versions?.before||!review.versions?.after)return null
  const hash=createHash('sha256');hash.update(JSON.stringify([VERSION,file.path,file.status,file.symbols,rows,review.complete]))
  for(const phase of ['before','after']) {
    const graph=review[phase],index=graphIndex(graph),paths=new Set([file.path])
    for(const direction of [index.incoming,index.outgoing]) {
      const queue=[file.path],seen=new Set(queue)
      for(let i=0;i<queue.length;i++)for(const path of direction.get(queue[i])??[])if(!seen.has(path)){seen.add(path);queue.push(path);paths.add(path)}
    }
    hash.update(JSON.stringify([phase,graph.complete,paths.size]))
    for(const path of [...paths].sort())hash.update(JSON.stringify({path,entry:review.versions[phase].get(path)??null,symbols:index.symbols.get(path)??[],references:index.references.get(path)??[]}))
  }
  return hash.digest('hex')
}

function knownModel(selection) {
  return selection?.provider && selection.model && !(selection.provider==='codex' && selection.model==='default')
}

export function reviewerFingerprint({evidence,role,selection}) {
  if(!evidence.dependencyCache?.key||!evidence.dependencyContext.stats.complete||!knownModel(selection))return null
  return digest([VERSION,role,reviewInstructions(reviewers[role]),selection,evidence.dependencyCache.key,evidence.requirements,evidence.coverage,evidence.cycles,evidence.repairValidation?.fingerprint??null,
    (evidence.previousFindings??[]).map(({path,side,line,title,explanation,fix,verification,state,role,related})=>({path,side,line,title,explanation,fix,verification,state,role,related}))])
}

// A note describes local method behavior, not a review verdict. Reuse it only
// for identical source and direct graph neighborhoods under the same model
// and role. A changed downstream method still participates in the full review.
export function methodFingerprints(context,role,selection) {
  const result=new Map()
  if(!knownModel(selection))return result
  const unchanged=context.sources.filter(block=>block.phases.includes('before')&&block.phases.includes('after'))
  const candidates=new Set(unchanged.map(block=>block.id)),neighborhood=new Map(unchanged.map(block=>[block.id,[]]))
  for(const phase of context.phases){
    const nodes=new Map(phase.nodes.map(node=>[node.id,node]))
    for(const node of phase.nodes)if(candidates.has(node.source?.id))neighborhood.get(node.source.id).push({phase:phase.phase,node:{id:node.id,symbolId:node.symbolId,name:node.name,signature:node.signature,kind:node.kind}})
    for(const edge of phase.edges){const from=nodes.get(edge.from),to=nodes.get(edge.to)
      for(const id of new Set([from?.source?.id,to?.source?.id]))if(candidates.has(id))neighborhood.get(id).push({phase:phase.phase,edge,fromSource:from?.source?.id??null,toSource:to?.source?.id??null})
    }
  }
  for(const block of unchanged)result.set(block.id,digest([VERSION,'method-note-v1',role,selection,block.id,neighborhood.get(block.id)]))
  return result
}
export function createReviewCache() {
  async function get(db,kind,key) {
    if(!key)return null
    const row=db.prepare('SELECT body FROM review_analysis_cache WHERE kind=? AND key=?').get(kind,key)
    if(!row)return null
    try {
      const value=JSON.parse((await unzip(row.body,{maxOutputLength:128*1024*1024})).toString())
      db.prepare('UPDATE review_analysis_cache SET updated=? WHERE kind=? AND key=?').run(Date.now(),kind,key)
      return value
    }catch{db.prepare('DELETE FROM review_analysis_cache WHERE kind=? AND key=?').run(kind,key);return null}
  }
  async function put(db,kind,key,value) {
    if(!key)return
    const body=await zip(JSON.stringify(value),{level:3})
    if(body.length>maxEntry)return
    db.prepare('INSERT OR REPLACE INTO review_analysis_cache VALUES(?,?,?,?,?)').run(kind,key,Date.now(),body.length,body)
    let total=db.prepare('SELECT coalesce(sum(size),0) AS total FROM review_analysis_cache').get().total
    if(total<=maxCache)return
    const remove=db.prepare('DELETE FROM review_analysis_cache WHERE kind=? AND key=?')
    for(const row of db.prepare('SELECT kind,key,size FROM review_analysis_cache ORDER BY updated,rowid').all()){
      if(total<=maxCache)break
      remove.run(row.kind,row.key);total-=row.size
    }
  }
  return {get,put}
}
