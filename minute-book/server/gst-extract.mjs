import { spawn } from 'node:child_process'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const workerPath = fileURLToPath(new URL('./gst-extract.py', import.meta.url))

export async function extractGstDocuments({ path, name, relativePath }, { signal, onProgress, python, temporaryRoot } = {}) {
  const abortError = () => Object.assign(new Error('GST document extraction cancelled.'), { name: 'AbortError' })
  if (signal?.aborted) throw abortError()
  const scratchRoot = await mkdtemp(join(temporaryRoot || tmpdir(), 'gst-extract-job-'))
  try {
    await chmod(scratchRoot, 0o700)
    if (signal?.aborted) throw abortError()
    return await new Promise((resolve, reject) => {
      const worker = spawn(python || process.env.OPENTIN_GST_PYTHON || process.env.OPENTIN_PYTHON || 'python3', [workerPath], {
        stdio: ['pipe', 'pipe', 'ignore'], shell: false, detached: process.platform !== 'win32',
    })
    let pending = ''
    let result
    let failure
    let bytes = 0
    let killTimer
    const kill = signal => {
      try {
        if (process.platform !== 'win32') process.kill(-worker.pid, signal)
        else worker.kill(signal)
      } catch {}
    }
    const stop = error => {
      failure ||= error
      kill('SIGTERM')
      killTimer ||= setTimeout(() => kill('SIGKILL'), 500)
      killTimer.unref()
    }
    const abort = () => stop(abortError())
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const configuredTimeout = Number(process.env.OPENTIN_GST_WORKER_TIMEOUT_MS)
    const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? Math.min(configuredTimeout, 3600000) : 600000
    const timer = setTimeout(() => stop(new Error('GST document extraction timed out.')), timeoutMs)
    worker.stdout.setEncoding('utf8')
    worker.stdout.on('data', chunk => {
      if (failure) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > 32 * 1024 * 1024) return stop(new Error('GST extraction output limit exceeded.'))
      pending += chunk
      let newline
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        try {
          const event = JSON.parse(line)
          if (event.type === 'progress') {
            const progress = { type: 'progress' }
            for (const key of ['documents', 'pages']) if (Number.isSafeInteger(event[key]) && event[key] >= 0) progress[key] = event[key]
            onProgress?.(progress)
          } else if (event.type === 'result' && !result && Array.isArray(event.result?.documents)) result = event.result
          else stop(new Error('GST document extraction failed.'))
        } catch { stop(new Error('GST document extraction failed.')) }
      }
    })
    worker.on('error', () => { failure = new Error('GST document extraction could not start.') })
    worker.on('close', code => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', abort)
      if (code !== 0 || failure) kill('SIGKILL')
      if (code === 0 && result && !pending.trim() && !failure) resolve(result)
      else reject(failure || new Error('GST document extraction failed.'))
    })
    worker.stdin.on('error', () => {})
    worker.stdin.end(JSON.stringify({ path, name, relativePath, scratchRoot }))
    })
  } finally {
    await rm(scratchRoot, { recursive: true, force: true })
  }
}
