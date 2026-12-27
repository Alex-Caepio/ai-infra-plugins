import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { providerActions } from './catalog.mjs'

function outsideProject(root, path) {
  const part = relative(root, path)
  if (part !== '..' && !part.startsWith('../')) throw new Error('Configuration directory inside project')
}

async function settingsFile(root, name, provider, create = false) {
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  if (!isAbsolute(config)) throw new Error('Invalid configuration directory')
  const directory = join(config, 'ai-infra-langgraph')
  outsideProject(root, directory)
  if (create) await mkdir(config, { recursive: true, mode: 0o700 })
  outsideProject(root, join(await realpath(config), 'ai-infra-langgraph'))
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await lstat(directory)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('Expected private configuration directory')
  }
  // The generated Python client computes the same digest from its own path.
  const id = name === null ? 'default' : createHash('sha256').update(join(root, 'agents', name)).digest('hex')
  // Keep the original OpenAI filename, including for previously generated agents.
  return join(directory, id + (provider === 'openai' ? '' : '.' + provider) + '.json')
}

function validName(name) {
  return typeof name === 'string' && name.length <= 64 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)
}

function validModel(model, models) {
  return typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(model) &&
    (!models || models.includes(model))
}

function validKey(key) {
  return typeof key === 'string' && /^[!-~]{1,4096}$/.test(key)
}

async function readSettings(root, name, provider) {
  const path = await settingsFile(root, name, provider.id)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 16384) {
      throw new Error('Expected private key file')
    }
    let settings
    try {
      settings = JSON.parse(await file.readFile('utf8'))
    } catch {
      // SyntaxError messages can quote the damaged key file.
      throw new Error('Invalid settings')
    }
    const { api_key, model_id } = settings ?? {}
    if (!validKey(api_key) || !validModel(model_id, provider.models)) throw new Error('Invalid settings')
    return { api_key, model_id, source: name === null ? 'default' : 'agent' }
  } finally {
    await file.close()
  }
}

// Never switch billing accounts on a damaged or inaccessible override.
// Only an absent file can select the default. Do not copy it into projects.
export async function readProvider(root, name, id) {
  const provider = providerActions.get('save-' + id)?.provider
  if (!provider || provider.id !== id || !validName(name)) throw new Error('Invalid settings')
  try {
    return await readSettings(root, name, provider)
  } catch (error) {
    if (id !== 'deepseek' || error.code !== 'ENOENT') throw error
    return readSettings(root, null, provider)
  }
}

// Native Python applications use the shared DeepSeek credential. Unlike
// agents/<name>, their directory does not identify a generated-agent override.
export async function readDefaultDeepSeek(root) {
  return readSettings(root, null, providerActions.get('save-deepseek').provider)
}

// The shared form deliberately ignores individual overrides. Only return
// public metadata, including when a key is replaced or removed.
export async function defaultDeepSeekStatus(root) {
  try {
    const { model_id } = await readSettings(root, null, providerActions.get('save-deepseek').provider)
    return { configured: true, model_id }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { configured: false }
  }
}

export async function updateOpenAI(root, action, inputs) {
  if (providerActions.get(action)?.provider.id !== 'openai') return { error: 'Invalid OpenAI action.' }
  return updateProvider(root, action, inputs)
}

export async function updateProvider(root, action, inputs) {
  const operation = providerActions.get(action)
  if (!operation) return { error: 'Invalid provider action.' }
  const { id, title, models } = operation.provider
  const name = operation.shared ? null : inputs?.name
  if (operation.shared) {
    const allowed = operation.remove ? ['confirmed'] : ['model_id', 'api_key']
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
        Object.keys(inputs).some(field => !allowed.includes(field)) ||
        (operation.remove && inputs.confirmed !== true)) {
      return { error: 'Проверьте параметры общего ключа DeepSeek.' }
    }
  } else if (!validName(name)) {
    return { error: 'Enter the agent name in lowercase kebab-case.' }
  }
  if (operation.remove) {
    try {
      await unlink(await settingsFile(root, name, id))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (!operation.shared) return { data: { message: `No local ${title} key found for this agent.` } }
    }
    if (operation.shared) return { data: { configured: false } }
    return { data: { message: `Local ${title} settings removed. Restart any running workers.` } }
  }
  const { model_id, api_key } = inputs
  if (!validModel(model_id, models)) {
    return { error: `Enter a valid ${title} model ID.` }
  }
  if (!validKey(api_key)) {
    return { error: 'Enter an API key without spaces.' }
  }
  const file = await settingsFile(root, name, id, true)
  const temp = file + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify({ model_id, api_key }), { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  if (operation.shared) return { data: { configured: true, model_id } }
  return { data: { message: `${title} key saved locally. Restart any running workers to apply the change.` } }
}

// Connection settings are stored beside the shared provider settings, outside
// the workspace. The public configuration status never contains the URL.
export async function readApplicationDatabase(root) {
  const configured = process.env.AI_INFRA_APPLICATION_DATABASE_URL || process.env.AGENT_DATABASE_URL
  if (configured) return configured
  try {
    const path = await settingsFile(root, null, 'postgres')
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 16384) throw new Error('Invalid settings')
      const {url} = JSON.parse(await file.readFile('utf8'))
      if (!validDatabaseUrl(url)) throw new Error('Invalid settings')
      return url
    } finally { await file.close() }
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error('Invalid PostgreSQL settings')
  }
}
function validDatabaseUrl(url) {
  return typeof url === 'string' && url.length <= 8192 && /^postgres(?:ql)?:\/\/[^\s]+$/.test(url)
}
export async function saveApplicationDatabase(root, url) {
  if (process.env.AI_INFRA_APPLICATION_DATABASE_URL || process.env.AGENT_DATABASE_URL) throw new Error('Connection configured by environment')
  if (!validDatabaseUrl(url)) throw new Error('Invalid PostgreSQL connection')
  const file=await settingsFile(root,null,'postgres',true)
  const temp=file+'.'+randomUUID()
  try {
    await writeFile(temp,JSON.stringify({url}),{mode:0o600,flag:'wx'})
    await rename(temp,file)
  } finally {await unlink(temp).catch(error=>{if(error.code!=='ENOENT')throw error})}
}
